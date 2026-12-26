// Spawners: clients that start sessions on the machines they serve. A spawner pairs for a list of hosts, dials
// `GET /v1/ws?spawner=<id>`, and takes the start requests the inbox stores. The inbox never starts a process and never
// reads a spawner's records: it stores what the person asked, sends it, and writes each step the spawner reports.
// docs/spawners.md is the design, and SPEC.md, "Spawners", is the protocol.
//
// This module owns the presence row of each spawner and every start request. Storage calls are synchronous, so a step
// is written before the `ack` that answers it goes out, and a request leaves the outbox only once a step is stored.
import { randomId } from './crypto.ts';
import { MACHINE_ID, type MachineId } from './machine-key.ts';
import type { Storage } from './storage.ts';
import type { Role, SpawnerHello, SpawnerRow, SpawnerStep, StartFrame, StartMiss, StartRequest, StartStep, Token } from './types.ts';

/** The most hosts a spawner pairs for. */
export const MAX_SPAWNER_HOSTS = 16;
/** The most harnesses and capabilities a hello names, each at most 32 characters, so a hello fits a socket attachment. */
const MAX_HELLO_ITEMS = 8;
const MAX_ITEM_CHARS = 32;
/** The most steps one request keeps, oldest dropped first. */
const MAX_STEPS = 20;
/** The protocol this inbox speaks to spawners. */
export const SPAWNER_PROTOCOL = 1;
/** A machine name as the protocol matches it: the name a Mac reports without its `.local` suffix, which is the short
 * name a spawner pairs for. A name with another domain stays whole, because a machine there could share its first
 * label, and the file route would then trust a card from that machine. */
export function shortHostName(name: unknown): string {
  return typeof name === 'string' ? name.trim().replace(/\.local$/i, '') : '';
}

/** A host as a card's `origin.host` gives it: the short name, up to the first dot. */
export const HOST = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
/** A spawner id, which the spawner makes once and keeps. */
const SPAWNER_ID = /^[\w-]{1,64}$/;
const WORD = /^[\w.-]{1,32}$/;
/** The steps a spawner reports, and the state each one leaves the request in. */
const STEP_STATE = { 'start-accepted': 'accepted', 'start-queued': 'queued', 'start-started': 'started', 'start-refused': 'refused', 'start-failed': 'failed' } as const;
/** The states a request that left the outbox may be sent again in, after its spawner says it no longer knows it. A
 * request that started, or ended, never goes again, so a spawner that lost its records cannot start a session twice. */
const RESEND_IF_FORGOTTEN = new Set(['accepted', 'queued']);

/** A refusal the inbox closes a spawner socket with. 4403: a host or a role the pairing does not allow. 4409: the id is
 * another connection's. 4400: the frame is not what the protocol expects. */
export class SpawnerRefusal extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

/** One open spawner socket. */
export interface SpawnerLink {
  send(frame: unknown): void;
  close(code: number, reason: string): void;
}

/** A spawner's hosts at pairing: 1 to 16 short host names, each once. Throws the sentence the client reads. */
export function pairingHosts(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new Error('a spawner pairs with hosts: the machines it may start sessions on');
  if (raw.length > MAX_SPAWNER_HOSTS) throw new Error(`a spawner pairs for at most ${MAX_SPAWNER_HOSTS} hosts`);
  const hosts = raw.map((h) => String(h ?? '').trim());
  const bad = hosts.find((h) => !HOST.test(h));
  if (bad !== undefined) throw new Error(`"${bad.slice(0, 80)}" is not a host: name a machine as uname -n prints it, up to its first dot`);
  return [...new Set(hosts)];
}

/**
 * The machine ids a spawner asks to serve at pairing: each an approved host
 * with the id its key gives it. A start whose card carries that id reaches
 * this spawner whatever the machine is called today, so a Bonjour name that
 * macOS changed never strands an answer.
 */
export function pairingMachines(raw: unknown, hosts: string[]): MachineId[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > MAX_SPAWNER_HOSTS) throw new Error(`machines, when given, lists at most ${MAX_SPAWNER_HOSTS} machines`);
  const out: MachineId[] = [];
  for (const entry of raw) {
    const one = (entry ?? {}) as Record<string, unknown>;
    const host = String(one['host'] ?? '').trim();
    const id = String(one['id'] ?? '').trim();
    if (!hosts.includes(host)) throw new Error(`machine ${id.slice(0, 40) || '(no id)'} names host "${host.slice(0, 60)}", which is not one of the hosts this spawner pairs for`);
    if (!MACHINE_ID.test(id)) throw new Error(`"${id.slice(0, 60)}" is not a machine id: 32 lowercase hex characters, the fingerprint of the machine's key`);
    // One machine may answer to two approved hosts, such as its name before
    // and after a rename; each pair is its own entry.
    if (!out.some((m) => m.host === host && m.id === id)) out.push({ host, id });
  }
  return out;
}

/** A list of short words from a hello, such as harnesses. */
function words(raw: unknown, what: string): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > MAX_HELLO_ITEMS || raw.some((w) => typeof w !== 'string' || !WORD.test(w))) {
    throw new SpawnerRefusal(4400, `${what} must be a list of at most ${MAX_HELLO_ITEMS} words of at most ${MAX_ITEM_CHARS} characters`);
  }
  return [...new Set(raw as string[])];
}

/** Read a hello, or refuse it. A hello may name fewer hosts than the pairing approved, never another. */
export function readHello(raw: unknown, approved: string[], approvedMachines: MachineId[] = []): SpawnerHello {
  const m = (raw ?? {}) as Record<string, unknown>;
  if (m['type'] !== 'spawner-hello') throw new SpawnerRefusal(4400, 'send {type: "spawner-hello"} first');
  if (m['protocol'] !== SPAWNER_PROTOCOL) throw new SpawnerRefusal(4400, `this inbox speaks spawner protocol ${SPAWNER_PROTOCOL}`);
  if (!Array.isArray(m['hosts']) || m['hosts'].length === 0 || m['hosts'].length > MAX_SPAWNER_HOSTS || m['hosts'].some((h) => typeof h !== 'string')) {
    throw new SpawnerRefusal(4400, `hosts must list 1 to ${MAX_SPAWNER_HOSTS} hosts`);
  }
  const hosts = [...new Set(m['hosts'] as string[])];
  const extra = hosts.find((h) => !approved.includes(h));
  if (extra !== undefined) throw new SpawnerRefusal(4403, `host ${extra.slice(0, 63)} was not approved for this spawner: pair again to serve it`);
  const listed = Array.isArray(m['machines']) ? (m['machines'] as unknown[]) : [];
  if (listed.length > MAX_SPAWNER_HOSTS) throw new SpawnerRefusal(4400, `machines, when given, lists at most ${MAX_SPAWNER_HOSTS} machines`);
  const machines: MachineId[] = [];
  for (const entry of listed) {
    const one = (entry ?? {}) as Record<string, unknown>;
    const host = typeof one['host'] === 'string' ? one['host'] : undefined;
    const id = typeof one['id'] === 'string' ? one['id'] : undefined;
    if (!host || !id) throw new SpawnerRefusal(4400, 'each machine must name a host and an id');
    if (!machines.some((m) => m.host === host && m.id === id)) machines.push({ host, id });
  }
  const unapproved = machines.find((one) => !approvedMachines.some((yes) => yes.host === one.host && yes.id === one.id));
  if (unapproved) throw new SpawnerRefusal(4403, `machine ${unapproved.id.slice(0, 40)} was not approved for this spawner: pair again to serve it`);
  const self = m['self'];
  if (typeof self !== 'string' || !hosts.includes(self)) throw new SpawnerRefusal(4400, 'self must name the spawner\'s own machine, which is one of its hosts');
  const instance = m['instance'];
  if (instance !== undefined && (typeof instance !== 'string' || !/^[\w-]{1,64}$/.test(instance))) throw new SpawnerRefusal(4400, 'instance must be at most 64 letters, digits, dashes or underscores');
  const passkey = m['passkey'];
  if (passkey !== undefined && (typeof passkey !== 'string' || !/^[\w-]{1,256}$/.test(passkey))) throw new SpawnerRefusal(4400, 'passkey must be the credential id of the passkey this carrier pinned');
  return {
    type: 'spawner-hello',
    protocol: SPAWNER_PROTOCOL,
    hosts,
    ...(machines.length ? { machines } : {}),
    harnesses: words(m['harnesses'], 'harnesses'),
    capabilities: words(m['capabilities'], 'capabilities'),
    self,
    ...(typeof instance === 'string' ? { instance } : {}),
    ...(typeof passkey === 'string' ? { passkey } : {}),
  };
}

/** Text from a frame, cut to a length the card can show. */
const text = (v: unknown, max = 200): string | undefined => (typeof v === 'string' ? v.slice(0, max) : undefined);

/** A spawner that may serve a card: a pairing, and the row of one of its ids once it has connected. */
export interface Candidate {
  token: Token;
  row?: SpawnerRow;
  connected: boolean;
}

/** What a request asks, before the inbox gives it an id, a key, a state and a spawner. */
export type StartInput = Omit<StartFrame, 'type' | 'id' | 'key'>;
/** The states in which a request has ended, after which the person's next act on the card makes a request of its own. */
const ENDED = new Set<StartRequest['state']>(['refused', 'failed', 'expired', 'unconnected', 'connected']);
/** Whether a request has ended: a spawner refused it or failed it, a bound expired it, or its session connected. */
export const startEnded = (r: StartRequest): boolean => ENDED.has(r.state) || r.connectedAt !== undefined;

/** The bounds the platform alarm puts on a start request (docs/spawners.md, "Failure"). The first frame must come within
 * START_ACK_MS of the send, a start must report within START_ACCEPT_MS of the latest `start-accepted`, the session must
 * connect within START_CONNECT_MS of `start-started`, and a request that waits for an offline spawner or in its queue
 * expires after START_WAIT_MS. */
export const START_ACK_MS = 30_000;
export const START_ACCEPT_MS = 5 * 60_000;
export const START_CONNECT_MS = 3 * 60_000;
export const START_WAIT_MS = 24 * 60 * 60_000;

/** How long the inbox keeps a page's focus request open for the spawner's result. */
export const FOCUS_WAIT_MS = 5_000;

/** What came of a focus: the spawner's own result, `silent` after FOCUS_WAIT_MS, or why no spawner got it. No spawner is
 * paired for the machine (`unpaired`), none of those is connected (`offline`), or none connected lists `focus` (`unable`). */
export type FocusResult = { state: 'done' | 'silent' | 'unpaired' | 'offline' | 'unable' } | { state: 'failed'; reason: string };

export class Spawners {
  private readonly store: Storage;
  private readonly now: () => number;
  /** Tells the pages that a card's start request changed. */
  private readonly changed: (card: string) => void;
  /** The open socket of each spawner id. Memory holds only connections, and the rows hold everything else. */
  private readonly links = new Map<string, { token: string; link: SpawnerLink }>();
  /** Each focus a page's request waits on, by its id. Memory only: a focus goes out once, and none outlives its request. */
  private readonly focuses = new Map<string, { spawner: string; settle(result: FocusResult): void }>();
  /** The sealed approvals that wait for a carrier, which this module hands its hellos, its frames and its removals. */
  deliveries: { hello(id: string): void; report(id: string, link: SpawnerLink, msg: Record<string, unknown>): void; dropped(id: string): void } | undefined;

  constructor(store: Storage, now: () => number, changed: (card: string) => void = () => {}) {
    this.store = store;
    this.now = now;
    this.changed = changed;
  }

  /** Every spawner row, in the order the spawners first connected. */
  list(): SpawnerRow[] {
    return this.store.list<SpawnerRow>('spawners');
  }

  /** The rows as the owner reads them: no token id, with the pairing's time, its approved hosts and its approved machine ids. */
  publicList(): (Omit<SpawnerRow, 'token'> & { pairedAt: number; approvedHosts: string[]; approvedMachines: MachineId[]; carrierKey?: JsonWebKey })[] {
    return this.list().map(({ token, ...row }) => {
      const t = this.store.get<Token>('tokens', token);
      return { ...row, pairedAt: t?.createdAt ?? 0, approvedHosts: t?.hosts ?? [], approvedMachines: t?.machines ?? [], ...(t?.carrierKey ? { carrierKey: t.carrierKey } : {}) };
    });
  }

  /** Send the passkey offer to a spawner that pairs as a carrier. Nothing is stored: the carrier holds the offer, and
   * only its `trust` command pins it (SPEC.md, "Enrolling a carrier"). */
  offerPasskey(id: string, offer: unknown): 'sent' | 'unknown' | 'no carrier' | 'offline' {
    const row = this.store.get<SpawnerRow>('spawners', id);
    if (!row) return 'unknown';
    if (!this.store.get<Token>('tokens', row.token)?.carrierKey) return 'no carrier';
    const open = this.links.get(id);
    if (!open) return 'offline';
    open.link.send(offer);
    return 'sent';
  }

  /** Put a frame on a spawner's open socket, and say whether one was open. */
  sendTo(id: string, frame: unknown): boolean {
    const open = this.links.get(id);
    if (!open) return false;
    open.link.send(frame);
    return true;
  }

  /** The carriers that may type for a card from `origin`: paired with a carrier key, and saying `type` in their last
   * hello, for a host or a machine id the person approved. Connected or not, since a record waits for one that is away. */
  carriers(origin: { host?: unknown; machine?: unknown } | undefined): { row: SpawnerRow; connected: boolean }[] {
    const host = shortHostName(origin?.host);
    const machine = typeof origin?.machine === 'string' && origin.machine ? origin.machine : undefined;
    const out: { row: SpawnerRow; connected: boolean }[] = [];
    for (const row of this.list()) {
      const token = this.store.get<Token>('tokens', row.token);
      if (!token?.carrierKey || !row.capabilities.includes('type')) continue;
      // A pairing that approved machine ids decides by the card's machine id, whatever its host, as the built-in client does.
      // A pairing with none, and a card without an id, go by host.
      const byMachine = machine !== undefined && !!token.machines?.length;
      const serves = byMachine ? !!token.machines?.some((m) => m.id === machine) : host !== '' && !!token.hosts?.includes(host);
      // Connected means the last hello announced the card's machine id or its host, as candidates() does for a start request.
      const announced = (byMachine && !!row.machines?.some((m) => m.id === machine)) || row.hosts.includes(host);
      if (serves) out.push({ row, connected: row.connected && this.links.has(row.id) && announced });
    }
    return out;
  }

  /** The key a carrier paired with, which each approval signed for it names. */
  carrierKey(id: string): JsonWebKey | undefined {
    const row = this.store.get<SpawnerRow>('spawners', id);
    return row && this.store.get<Token>('tokens', row.token)?.carrierKey;
  }

  /** Ask the spawner that a start request for this machine would go to, among those that list `focus`, to focus a herdr
   * link. The harness plays no part, since herdr focuses a tab whatever runs in it. Nothing is stored or sent again. */
  focus(host: string, machine: string | undefined, href: string): Promise<FocusResult> {
    const all = this.candidates(host, undefined, [], machine);
    const live = all.filter((c) => c.connected);
    const spawner = live.find((c) => c.row?.capabilities.includes('focus'))?.row?.id;
    if (spawner === undefined) return Promise.resolve({ state: live.length ? 'unable' : all.length ? 'offline' : 'unpaired' });
    const id = `f_${randomId(8)}`;
    return new Promise((resolve) => {
      const settle = (result: FocusResult): void => { clearTimeout(timer); this.focuses.delete(id); resolve(result); };
      const timer = setTimeout(() => settle({ state: 'silent' }), FOCUS_WAIT_MS);
      this.focuses.set(id, { spawner, settle });
      this.sendTo(spawner, { type: 'focus', id, href });
    });
  }

  start(id: string): StartRequest | undefined {
    return this.store.get<StartRequest>('starts', id);
  }

  /** The start requests, every one or those of one card, oldest first. */
  starts(card?: string): StartRequest[] {
    const all = this.store.list<StartRequest>('starts');
    return card === undefined ? all : all.filter((r) => r.card === card);
  }

  /** On your own inbox, no socket outlives the process, so no spawner is connected at start. */
  disconnectAll(): void {
    for (const row of this.list()) if (row.connected) this.store.put<SpawnerRow>('spawners', row.id, { ...row, connected: false, leftAt: this.now() });
  }

  /** The spawners that may serve a card on `host` in `harness`, connected or not: every paired spawner whose approved
   * hosts include the host, unless its last hello left out the harness. Without a harness, every one of them counts. A pairing that never connected counts as one
   * offline candidate without an id. A connected spawner whose last hello left out both the host and the card's
   * machine id ranks with the offline ones, so a request waits for it rather than
   * being refused. Connected spawners that serve the host come first. Within each group, a spawner whose
   * `self` is the host comes first, then the earliest pairing, and the id breaks a tie. `skip` names the spawner ids
   * that already answered `no such agent`. */
  candidates(host: string, harness: string | undefined, skip: string[] = [], machine?: string): Candidate[] {
    // A client may record the full name, such as a `.local` Bonjour name, and
    // the pairing holds the short one: both sides are compared short.
    host = shortHostName(host);
    const out: Candidate[] = [];
    const rows = this.list();
    const servesId = (token: Token): boolean => Boolean(machine && token.machines?.some((m) => m.id === machine));
    const rowServesId = (row: SpawnerRow): boolean => Boolean(machine && row.machines?.some((m) => m.id === machine));
    for (const token of this.store.list<Token>('tokens')) {
      if (token.role !== 'spawner') continue;
      const byId = servesId(token);
      // A card that carries a machine id reaches a spawner that approved that
      // id whatever the host is called today; a card with none falls back to
      // the host, as every card posted before ids did.
      if (!byId && !token.hosts?.includes(host)) continue;
      const mine = rows.filter((r) => r.token === token.id);
      if (!mine.length) out.push({ token, connected: false });
      for (const row of mine) {
        if (skip.includes(row.id) || (harness !== undefined && !row.harnesses.includes(harness))) continue;
        out.push({ token, row, connected: row.connected && this.links.has(row.id) && (rowServesId(row) || row.hosts.includes(host)) });
      }
    }
    const rank = (c: Candidate): [number, number, number, number, string] => [
      machine !== undefined && c.token.machines?.some((m) => m.id === machine) ? 0 : 1,
      c.connected ? 0 : 1,
      c.row?.self === host ? 0 : 1,
      c.token.createdAt,
      c.row?.id ?? '',
    ];
    return out.sort((a, b) => {
      const x = rank(a);
      const y = rank(b);
      return x[0] - y[0] || x[1] - y[1] || x[2] - y[2] || x[3] - y[3] || (x[4] < y[4] ? -1 : x[4] > y[4] ? 1 : 0);
    });
  }

  /**
   * Whether a paired spawner serves `host` or `machine`, whatever harnesses it
   * starts. A card posted before a rename names the old host and the machine
   * id, and the spawner that serves its id answers for it.
   */
  listsHost(host: string, machine?: string): boolean {
    const short = shortHostName(host);
    return this.store.list<Token>('tokens').some((t) => t.role === 'spawner' && (!!t.hosts?.includes(short) || Boolean(machine && t.machines?.some((m) => m.id === machine))));
  }

  /** The spawner id a request goes to now: the first connected candidate, or none while every candidate sleeps. */
  private target(host: string, harness: string, skip: string[] = [], machine?: string): { any: boolean; id?: string } {
    const all = this.candidates(host, harness, skip, machine);
    const live = all.find((c) => c.connected)?.row?.id;
    return live ? { any: true, id: live } : { any: all.length > 0 };
  }

  /** A spawner socket sent its hello. The inbox checks the role, the hosts and the id, writes the row, closes an older
   * socket of the same spawner, and sends the requests that wait for this spawner. `resumed` rebuilds a socket the
   * platform kept open across hibernation: its row and its requests were written when it first said hello. */
  join(caller: { token: string; role: Role }, id: string, raw: unknown, link: SpawnerLink, opts: { resumed?: boolean } = {}): SpawnerHello {
    if (caller.role !== 'spawner') throw new SpawnerRefusal(4403, 'only a spawner token opens a spawner socket: pair with role spawner');
    if (!SPAWNER_ID.test(id)) throw new SpawnerRefusal(4400, 'spawner must be 1 to 64 letters, digits, dashes or underscores');
    const token = this.store.get<Token>('tokens', caller.token);
    if (!token) throw new SpawnerRefusal(4401, 'this token was revoked');
    const hello = readHello(raw, token.hosts ?? [], token.machines ?? []);
    const before = this.store.get<SpawnerRow>('spawners', id);
    if (before && before.token !== caller.token) throw new SpawnerRefusal(4409, 'this spawner id belongs to another pairing');
    const open = this.links.get(id);
    if (open && open.link !== link) {
      this.links.delete(id);
      open.link.close(4409, 'another connection of this spawner opened');
    }
    this.links.set(id, { token: caller.token, link });
    if (opts.resumed && before) {
      // A socket the platform kept open may hold a record that was stored while this object had no link to it.
      this.deliveries?.hello(id);
      return hello;
    }
    const row: SpawnerRow = {
      id, token: caller.token, name: token.name, connected: true, connectedAt: this.now(),
      hosts: hello.hosts, ...(hello.machines?.length ? { machines: hello.machines } : {}), harnesses: hello.harnesses, capabilities: hello.capabilities, protocol: hello.protocol, self: hello.self,
      ...(hello.instance ? { instance: hello.instance } : {}),
      ...(hello.passkey ? { passkey: hello.passkey } : {}),
    };
    this.store.put<SpawnerRow>('spawners', id, row);
    this.candidacyChanged(token, row);
    // A request that waits for any candidate to connect goes to the first one that does.
    for (const r of this.starts()) {
      if (r.spawner === undefined && r.state === 'stored' && this.candidates(r.host, r.harness, r.tried, r.machine).some((c) => c.connected && c.row?.id === id)) this.hold(r, id);
    }
    for (const r of this.starts()) if (r.spawner === id && (r.state === 'stored' || r.state === 'sent')) this.send(r);
    // A sealed approval that waits for this carrier goes now, and one it was sent before goes again: the carrier's journal
    // says whether it typed it.
    this.deliveries?.hello(id);
    return hello;
  }

  /** A spawner socket closed. Only the socket that holds the id changes the row, so an older socket that a newer one
   * replaced closes without marking the spawner gone. */
  leave(id: string, link: SpawnerLink): void {
    if (this.links.get(id)?.link !== link) return;
    this.links.delete(id);
    const row = this.store.get<SpawnerRow>('spawners', id);
    if (row) this.store.put<SpawnerRow>('spawners', id, { ...row, connected: false, leftAt: this.now() });
    // Each card whose open request this spawner holds now says that the start waits for it.
    for (const r of this.starts()) if (r.spawner === id && !startEnded(r)) this.put(r);
  }

  /** The owner revoked a token: its sockets close, and its rows go. A request one of them held but never received
   * passes to the next candidate, or waits for one, and a request it received ends. */
  dropToken(token: string, gone?: Token): void {
    this.candidacyChanged(gone);
    for (const row of this.list().filter((r) => r.token === token)) {
      // A sealed approval this carrier held may have been typed, and its token is gone, so no report can come.
      this.deliveries?.dropped(row.id);
      this.links.get(row.id)?.link.close(4401, 'the owner removed this spawner');
      this.links.delete(row.id);
      this.store.delete('spawners', row.id);
      for (const r of this.starts()) {
        if (r.spawner !== row.id) continue;
        // A spawner that received a request can report nothing more once its token is gone, and it may have begun the
        // start, so the inbox ends the request instead of passing its key to a spawner that never saw it: the person's
        // next act opens a new key. Only a request the inbox never sent moves on.
        if (r.state === 'sent' || r.state === 'accepted' || r.state === 'queued') {
          const step: StartStep = { type: 'start-failed', at: this.now(), spawner: row.id, reason: 'spawner removed', detail: 'the owner removed the spawner that held this request' };
          this.put({ ...withoutMiss(r), state: 'failed', frames: [...r.frames, step].slice(-MAX_STEPS), last: step });
          continue;
        }
        if (r.state !== 'stored') continue;
        const next = this.target(r.host, r.harness, r.tried, r.machine).id;
        if (next) this.send(this.hold(r, next));
        else this.put({ ...withoutMiss(withoutSpawner(r)), state: 'stored' });
      }
    }
  }

  /** A spawner's pairing, hello or removal changes the candidates of a card, and so what its start view reads. Tell
   * the pages of each card whose latest request every candidate refused as `no such agent` and whose host or machine id
   * the token approved or the row announced: the cards that read `resumeGone`, a small set, and no other card. The request is written again as it stands, because a
   * write to a request is what gives the card's summary a new rev, and the page fetches the card again on a new rev. */
  candidacyChanged(token: Token | undefined, row?: SpawnerRow): void {
    const hosts = [...(token?.hosts ?? []), ...(row?.hosts ?? [])].map(shortHostName);
    const ids = [...(token?.machines ?? []), ...(row?.machines ?? [])].map((m) => m.id);
    const latest = new Map<string, StartRequest>();
    for (const r of this.starts()) latest.set(r.card, r);
    for (const r of latest.values()) {
      if (r.state !== 'refused' || r.last?.reason !== 'no such agent') continue;
      if (hosts.includes(shortHostName(r.host)) || (r.machine !== undefined && ids.includes(r.machine))) this.put(r);
    }
  }

  /** The person's act asks for a start. The card's open request answers a second act unchanged, so two answers start
   * one session. Otherwise the inbox stores a request under the card id and its next number, which moves on only after
   * a request ended, and sends it to the first connected candidate. While every candidate sleeps, it waits for the first
   * one that connects. Answers undefined, and stores nothing, when no paired spawner lists the host. */
  request(input: StartInput): StartRequest | undefined {
    const mine = this.starts(input.card);
    const open = mine.find((r) => !startEnded(r));
    if (open) return open;
    const to = this.target(input.host, input.harness, [], input.machine);
    if (!to.any) return undefined;
    const seq = Math.max(0, ...mine.map((r) => r.seq)) + 1;
    const r: StartRequest = { ...input, host: shortHostName(input.host), id: `s_${randomId(8)}`, key: `${input.card}:${seq}`, seq, state: 'stored', ...(to.id ? { spawner: to.id } : {}), tried: [], frames: [] };
    this.put(r);
    this.send(r);
    return this.start(r.id) ?? r;
  }

  /** A frame from a joined spawner, other than its hello and pings. A step is written before its `ack` goes out. */
  frame(id: string, link: SpawnerLink, msg: Record<string, unknown>): void {
    if (msg['type'] === 'start-state') return this.state(id, msg['requests']);
    if ((msg['type'] === 'type-sent' || msg['type'] === 'type-failed') && this.deliveries) return this.deliveries.report(id, link, msg);
    if (msg['type'] === 'focus-done' || msg['type'] === 'focus-failed') {
      // A result that comes after its request ended, or from a spawner the inbox did not ask, changes nothing.
      const waiting = this.focuses.get(String(msg['id'] ?? ''));
      if (waiting?.spawner === id) waiting.settle(msg['type'] === 'focus-done' ? { state: 'done' } : { state: 'failed', reason: text(msg['reason'])?.trim() || 'it gave no reason' });
      return;
    }
    const type = String(msg['type'] ?? '') as SpawnerStep['type'];
    if (!Object.hasOwn(STEP_STATE, type)) return link.send({ type: 'error', error: `unknown frame type ${type.slice(0, 40)}` });
    const rid = String(msg['id'] ?? '');
    const r = this.start(rid);
    if (!r || r.spawner !== id) return link.send({ type: 'error', id: rid, error: 'no start request of this spawner has this id' });
    // A request that ended stays ended: a step that arrives after its bound, its refusal or its connection changes
    // nothing, so the card keeps at most one open request and the person's next act asks under the next number.
    if (startEnded(r)) return link.send({ type: 'ack', id: rid });
    const step: StartStep = { type, at: this.now(), spawner: id };
    const reason = text(msg['reason']);
    const detail = text(msg['detail'], 500);
    if (typeof msg['position'] === 'number' && Number.isSafeInteger(msg['position'])) step.position = msg['position'];
    if (reason !== undefined) step.reason = reason;
    if (detail !== undefined) step.detail = detail;
    const host = text(msg['host'], 63);
    const place = text(msg['place']);
    if (host !== undefined) step.host = host;
    if (place !== undefined) step.place = place;
    const frames = [...r.frames, step].slice(-MAX_STEPS);
    let next: StartRequest = { ...r, state: STEP_STATE[type], frames, last: step };
    // A spawner that answers after the alarm marked it silent has spoken after all.
    if (next.miss?.reason === 'unacknowledged') delete next.miss;
    // A spawner on the parent's machine may hold the record of a child that ran elsewhere, so `no such agent` passes the
    // request to the next candidate in the same pass, or leaves it waiting for one that sleeps. Any other refusal ends
    // the pass, and so does a `no such agent` from the last candidate.
    if (type === 'start-refused' && reason === 'no such agent') {
      const tried = [...r.tried, id];
      const after = this.target(r.host, r.harness, tried, r.machine);
      next = after.id ? { ...next, tried, state: 'stored', spawner: after.id } : after.any ? { ...withoutSpawner(next), tried, state: 'stored' } : { ...next, tried };
    }
    this.put(next);
    link.send({ type: 'ack', id: rid });
    if (next.state === 'stored') this.send(next);
  }

  /** A spawner listed the requests it has on record. The inbox keeps what it said, and sends again each request of this
   * spawner that left the outbox but is not on the list, under the same key, unless it already started or ended. */
  private state(id: string, raw: unknown): void {
    const listed = new Map<string, string>();
    if (Array.isArray(raw)) for (const e of raw.slice(0, 1000)) if (e && typeof e === 'object') listed.set(String((e as Record<string, unknown>)['id']), String((e as Record<string, unknown>)['state'] ?? '').slice(0, 40));
    const at = this.now();
    for (const r of this.starts()) {
      if (r.spawner !== id) continue;
      const said = listed.get(r.id);
      if (said !== undefined) this.put({ ...r, reported: { state: said, at } });
      else if (RESEND_IF_FORGOTTEN.has(r.state)) this.send(r);
    }
  }

  /** Give a request to a spawner, as one it has not been sent yet. */
  private hold(r: StartRequest, spawner: string): StartRequest {
    const next: StartRequest = { ...r, spawner, state: 'stored' };
    this.put(next);
    return next;
  }

  /** When the platform alarm must next look at each open request, for the bound that runs on it now. */
  deadlines(): number[] {
    const out: number[] = [];
    for (const r of this.starts()) {
      const at = this.bound(r)?.at;
      if (at !== undefined) out.push(at);
    }
    return out;
  }

  /** The bound that runs on a request now, and the moment it is missed, or none for a request that ended. */
  private bound(r: StartRequest): { reason: StartMiss; at: number } | undefined {
    if (startEnded(r)) return undefined;
    const wait = { reason: 'expired' as const, at: r.at + START_WAIT_MS };
    const last = r.last?.at ?? r.at;
    switch (r.state) {
      case 'sent':
        // Once the alarm marked the spawner silent, the request waits for it under the day's bound.
        return r.miss ? wait : { reason: 'unacknowledged', at: Math.min((r.sentAt ?? r.at) + START_ACK_MS, wait.at) };
      case 'accepted': {
        // A start-state that still holds the request, sent after the step, says the spawner still works on it.
        const since = r.reported && r.reported.at > last ? r.reported.at : last;
        return { reason: 'stalled', at: since + START_ACCEPT_MS };
      }
      case 'started':
        return { reason: 'unconnected', at: last + START_CONNECT_MS };
      case 'queued':
        // A spawner that queued the start and sent nothing after it for a day.
        return { reason: 'expired', at: last + START_WAIT_MS };
      default:
        // Stored for an offline spawner, or queued by a busy one.
        return wait;
    }
  }

  /** The platform alarm: mark each request whose bound passed. A miss of the first frame keeps the request to send again
   * when the spawner reconnects. Every other miss expires it, so the person's next act asks for a new start. `online`
   * says whether the session has a connection, for a start whose connection the inbox did not see open. */
  sweep(online: (agent: string) => boolean): void {
    const now = this.now();
    for (const r of this.starts()) {
      const due = this.bound(r);
      if (!due || due.at > now) continue;
      if (due.reason === 'unconnected' && online(r.agent)) { this.put(asConnected(r, now)); continue; }
      if (due.reason === 'unacknowledged') this.put({ ...r, miss: { reason: due.reason, at: now } });
      else this.put({ ...r, state: due.reason === 'unconnected' ? 'unconnected' : 'expired', miss: { reason: due.reason, at: now } });
    }
  }

  /** A connection of `agent` opened: each request still open for it ends as `connected`, because its session came back,
   * whether the spawner started it or it came back another way. A request that waited for a sleeping spawner is then
   * never sent. */
  connected(agent: string): void {
    for (const r of this.starts()) if (r.agent === agent && !startEnded(r)) this.put(asConnected(r, this.now()));
  }

  /** Send a request on its spawner's socket when one is open. A request still in the outbox moves to `sent`, and one the
   * alarm marked silent starts its 30 seconds again. */
  private send(r: StartRequest): void {
    const open = r.spawner === undefined ? undefined : this.links.get(r.spawner);
    if (!open) return;
    if (r.miss?.reason === 'unacknowledged') {
      const { miss: _miss, ...rest } = r;
      r = { ...rest, sentAt: this.now() };
      this.put(r);
    }
    const { id, key, card, agent, harness, session, host, machine, origin, by, why, at } = r;
    const frame: StartFrame = { type: 'start', id, key, card, agent, harness, session, host, ...(machine ? { machine } : {}), origin, by, why, at };
    if (r.state === 'stored') this.put({ ...r, state: 'sent', sentAt: this.now() });
    open.link.send(frame);
  }

  private put(r: StartRequest): void {
    this.store.put('starts', r.id, r);
    this.changed(r.card);
  }
}

/** A request without a spawner, for one whose spawner was unpaired. */
function withoutSpawner(r: StartRequest): StartRequest {
  const { spawner: _spawner, ...rest } = r;
  return rest;
}

/** A request whose session connected at `at`. It ends as `connected`, and a silent-spawner miss leaves with it, so the
 * card reads the connection and not a failure. */
function asConnected(r: StartRequest, at: number): StartRequest {
  return { ...withoutMiss(r), state: 'connected', connectedAt: at };
}

/** A request without the alarm's verdict on its spawner, for one that a later fact explains: its session connected, or
 * the owner removed that spawner. */
function withoutMiss(r: StartRequest): StartRequest {
  const { miss: _miss, ...rest } = r;
  return rest;
}

/** The platform's side of a spawner socket: `message` for each text frame, `close` when the socket closes. */
export interface SpawnerSocket {
  message(text: string): Promise<void>;
  close(): void;
  readonly caller: { token: string; role: Role } | undefined;
  /** The hello this socket joined with, which a platform keeps with a hibernating socket. */
  readonly hello: SpawnerHello | undefined;
}

/** The part of the inbox a spawner socket uses. */
export interface SpawnerHost {
  readonly spawners: Spawners;
  authenticate(secret: string | null | undefined): Promise<{ id: string; role: Role } | undefined>;
}

/** A WebSocket close reason holds at most 123 bytes of UTF-8, so a longer one is cut at a whole character. */
export function closeReason(text: string): string {
  const enc = new TextEncoder();
  if (enc.encode(text).byteLength <= 123) return text;
  let out = '';
  for (const ch of text) {
    if (enc.encode(out + ch).byteLength > 120) break;
    out += ch;
  }
  return `${out}…`;
}

/** One spawner connection over a WebSocket, for any platform. A client that cannot send an Authorization header sends
 * `{type: "auth", token}` first. Then `spawner-hello`, then steps and `start-state`, and `{"type":"ping"}` at any time.
 * `resumed` rebuilds a socket the platform kept open, with the hello it joined with. */
export function spawnerSocket(
  inbox: SpawnerHost,
  id: string,
  ws: { send(text: string): void; close(code?: number, reason?: string): void },
  caller?: { token: string; role: Role },
  opts: { resumed?: SpawnerHello; allow?: () => boolean } = {},
): SpawnerSocket {
  let me = caller;
  let hello: SpawnerHello | undefined;
  const link: SpawnerLink = { send: (f) => ws.send(JSON.stringify(f)), close: (c, r) => ws.close(c, r) };
  const refuse = (e: unknown): void => {
    if (!(e instanceof SpawnerRefusal)) throw e;
    link.send({ type: 'error', error: e.message });
    ws.close(e.code, closeReason(e.message));
  };
  if (me && opts.resumed) {
    try { hello = inbox.spawners.join(me, id, opts.resumed, link, { resumed: true }); } catch (e) { refuse(e); }
  }
  // Frames are handled one at a time, in order: a hello sent right after an auth frame waits for that sign-in.
  let queue: Promise<void> = Promise.resolve();
  const handle = async (raw: string): Promise<void> => {
    if (opts.allow && !opts.allow()) return ws.close(4429, 'too many frames a minute');
    let msg: Record<string, unknown> | null;
    try { msg = JSON.parse(raw) as Record<string, unknown> | null; } catch { return ws.close(1003, 'frames must be JSON'); }
    if (!msg || typeof msg !== 'object') return ws.close(1003, 'frames must be JSON objects');
    if (msg['type'] === 'ping') return ws.send('{"type":"pong"}');
    if (!me) {
      const token = msg['type'] === 'auth' ? await inbox.authenticate(String(msg['token'] ?? '')) : undefined;
      if (!token) return ws.close(4401, 'send {type: "auth", token} first');
      me = { token: token.id, role: token.role };
      return;
    }
    if (!hello) {
      try { hello = inbox.spawners.join(me, id, msg, link); } catch (e) { refuse(e); }
      return;
    }
    inbox.spawners.frame(id, link, msg);
  };
  return {
    message(raw) {
      const run = queue.then(() => handle(raw));
      queue = run.catch(() => undefined);
      return run;
    },
    close() {
      if (hello) inbox.spawners.leave(id, link);
    },
    get caller() { return me; },
    get hello() { return hello; },
  };
}
