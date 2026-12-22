#!/usr/bin/env node
// A reference spawner: it pairs with an inbox for the hosts it serves, keeps a WebSocket open to it, and resumes a Claude
// Code or pi session in tmux when the inbox sends a start request. It is the second spawner docs/spawners.md asks for, so
// it follows SPEC.md, "Spawners", and nothing else: it reads no card, and it runs no command a request names.
//
//   node examples/spawner/spawner.ts pair <inbox url> [--hosts a,b] [--name <name>] [--carrier]
//   node examples/spawner/spawner.ts run
//   node examples/spawner/spawner.ts trust
//
// It keeps its pairing in spawner.json and the outcome of each key in starts.json, both under
// YOUR_ATTENTION_SPAWNER_HOME (default ~/.your-attention/spawner), mode 0600. YOUR_ATTENTION_SPAWNER_TMUX names the
// tmux to run, which the conformance tests replace with a stand-in.
//
// With --carrier it also pairs to type approved sentences (SPEC.md, "Enrolling a carrier"). carrier.json holds its
// private key and the passkey it believes, mode 0600. `run` keeps what the inbox offers, and only `trust` pins it.
// Once a passkey is pinned, `run` answers each `type` frame of the inbox (SPEC.md, "Delivering to a carrier"): it keeps
// typed.jsonl, the journal of what it typed, and nonces.jsonl, the nonces it took, both mode 0600 beside carrier.json.
// It types into a herdr pane through HERDR_BIN_PATH, and only a sentence that the pinned passkey signed for this carrier.
// `run` reads the pin when it connects, so restart `run` after `trust`.
//
// On a machine that runs herdr, `run` also focuses the herdr session a person opens from a card (SPEC.md, "Focusing a session").
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { promisify } from 'node:util';
import WebSocket from 'ws';
import type { CarrierPins } from '../../src/core/approval-payload.ts';
import { carrierFingerprint, confirmOffer, offerFingerprint, pageSigned, receiveOffer, type CarrierTrust } from '../../src/core/carrier-enroll.ts';
import { deliverer, parseTypeFrame, type Deliverer } from '../../src/core/delivery.ts';
import { importSealKey, newSealKeys } from '../../src/core/sealed.ts';
import type { StartFrame } from '../../src/core/types.ts';
import { claudeConfigDir } from '../../src/integrations/claude/config-dir.ts';
import { herdrTyper } from '../../src/integrations/herdr/approve.ts';
import { focusOwnSessionLink } from '../../src/integrations/herdr/focus.ts';
import { fileNonces } from '../../src/node/nonces.ts';
import { fileJournal } from '../../src/node/typing.ts';

const execFileP = promisify(execFile);

/** A step the spawner reports, as SPEC.md names it. */
export type Step = Record<string, unknown> & { type: string };

/** What a start needs from the machine. The conformance tests and the unit tests give stand-ins. */
export interface StartDeps {
  hosts: string[];
  self: string;
  harnesses: string[];
  /** The session's transcript, and the folder it ran in, or undefined when this machine has none. */
  transcript(harness: string, session: string): { cwd?: string } | undefined;
  /** Whether a copy of the session already runs here. */
  live(name: string): boolean | Promise<boolean>;
  /** Start the harness, and answer where it runs, as text for the card. */
  launch(name: string, cwd: string, argv: string[]): Promise<string>;
  recall(key: string): { id: string; steps: Step[] } | undefined;
  remember(key: string, id: string, steps: Step[]): void;
}

/** A session id the spawner passes to a harness: letters, digits, dashes and underscores, so it is never a path. */
const SESSION = /^[\w-]{1,128}$/;
/** How each harness resumes a session by its id. */
const RESUME: Record<string, (session: string) => string[]> = {
  claude: (s) => ['claude', '--resume', s],
  pi: (s) => ['pi', '--session', s],
};

/** The starts each machine runs now, by key, so a second frame of a key that arrives before the first step waits for
 * the first outcome instead of launching again. */
const running = new WeakMap<StartDeps, Map<string, Promise<Step[]>>>();

/** Handle one start request, sending each step as it happens, and answer every step it sent. A key seen before, or
 * running now, returns the steps of its first outcome under this request's id, and starts nothing. */
export async function handleStart(f: StartFrame, d: StartDeps, send: (s: Step) => void): Promise<Step[]> {
  const again = (steps: Step[]): Step[] => {
    const out = steps.map((s) => ({ ...s, id: f.id }));
    out.forEach(send);
    return out;
  };
  const kept = d.recall(f.key);
  if (kept) return again(kept.steps);
  const now = running.get(d) ?? new Map<string, Promise<Step[]>>();
  running.set(d, now);
  const first = now.get(f.key);
  if (first) return again(await first);
  const run = startOnce(f, d, send);
  now.set(f.key, run);
  try { return await run; } finally { now.delete(f.key); }
}

async function startOnce(f: StartFrame, d: StartDeps, send: (s: Step) => void): Promise<Step[]> {
  const steps: Step[] = [];
  const step = (s: Step): void => { steps.push(s); send(s); d.remember(f.key, f.id, steps); };
  const refuse = (reason: string, detail: string): Step[] => { step({ type: 'start-refused', id: f.id, reason, detail }); return steps; };
  if (f.by !== 'person') return refuse('not allowed', 'this spawner starts a session only when the person asks');
  if (!d.hosts.includes(f.host)) return refuse('not allowed', `this spawner does not serve ${f.host}`);
  if (!SESSION.test(f.session)) return refuse('not allowed', 'the session id is not one a harness takes');
  const argv = Object.hasOwn(RESUME, f.harness) ? RESUME[f.harness]?.(f.session) : undefined;
  if (!argv || !d.harnesses.includes(f.harness)) return refuse('harness missing', `${f.harness} is not installed on ${d.self}`);
  const transcript = d.transcript(f.harness, f.session);
  if (!transcript) return refuse('no such agent', `no ${f.harness} transcript of ${f.session} on ${d.self}`);
  const name = `ya-${f.session.slice(0, 12)}`;
  if (await d.live(name)) return refuse('already live', `${name} already runs on ${d.self}`);
  step({ type: 'start-accepted', id: f.id });
  const cwd = [f.origin.cwd, transcript.cwd].find((dir) => dir && fs.existsSync(dir)) ?? os.homedir();
  try {
    step({ type: 'start-started', id: f.id, host: d.self, place: await d.launch(name, cwd, argv) });
  } catch (e) {
    step({ type: 'start-failed', id: f.id, reason: 'harness exited', detail: (e as Error).message.slice(0, 300) });
  }
  return steps;
}

/** The folder a transcript records it ran in: the first `cwd` field of its first lines. */
function transcriptCwd(file: string): string | undefined {
  const head = fs.readFileSync(file, 'utf8').slice(0, 64 * 1024);
  return /"cwd":"((?:[^"\\]|\\.)*)"/.exec(head)?.[1]?.replace(/\\(.)/g, '$1');
}

/** Find a session's transcript where each harness keeps it. */
export function findTranscript(harness: string, session: string, home = os.homedir()): { cwd?: string } | undefined {
  const dirs = harness === 'claude' ? path.join(claudeConfigDir(home), 'projects') : harness === 'pi' ? path.join(home, '.pi', 'agent', 'sessions') : undefined;
  if (!dirs || !fs.existsSync(dirs)) return undefined;
  for (const project of fs.readdirSync(dirs)) {
    const folder = path.join(dirs, project);
    if (!fs.statSync(folder).isDirectory()) continue;
    const file = fs.readdirSync(folder).find((n) => (harness === 'claude' ? n === `${session}.jsonl` : n.endsWith(`_${session}.jsonl`)));
    if (file) return { cwd: transcriptCwd(path.join(folder, file)) };
  }
  return undefined;
}

/** The file `bin` names on PATH, or undefined. Windows has no execute bit: there a command is the name with one of the
 * extensions PATHEXT lists, and a file that exists is enough. */
export function which(bin: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | undefined {
  const dirs = (env['PATH'] ?? env['Path'] ?? '').split(platform === 'win32' ? ';' : ':').filter(Boolean);
  if (platform === 'win32') {
    const exts = (env['PATHEXT'] ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
    for (const dir of dirs) {
      for (const ext of exts) {
        const file = path.join(dir, bin + ext.toLowerCase());
        try { if (fs.statSync(file).isFile()) return file; } catch { /* not here */ }
      }
    }
    return undefined;
  }
  for (const dir of dirs) {
    const file = path.join(dir, bin);
    try { fs.accessSync(file, fs.constants.X_OK); if (fs.statSync(file).isFile()) return file; } catch { /* not here */ }
  }
  return undefined;
}

/** Run a command found on PATH. On Windows a .cmd or .bat file runs only through cmd.exe, so each argument goes in
 * double quotes, and an argument that cmd.exe would still read, a quote or a percent sign, is refused. */
async function run(bin: string, args: string[]): Promise<void> {
  const file = which(bin) ?? bin;
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(file)) {
    if (args.some((a) => /["%\r\n]/.test(a))) throw new Error(`an argument for ${bin} holds a character cmd.exe would read`);
    const q = (a: string): string => `"${a}"`;
    await execFileP(q(file), args.map(q), { shell: true });
    return;
  }
  await execFileP(file, args);
}

const HOME = process.env['YOUR_ATTENTION_SPAWNER_HOME'] ?? path.join(os.homedir(), '.your-attention', 'spawner');
const TMUX = process.env['YOUR_ATTENTION_SPAWNER_TMUX'] ?? 'tmux';
const shortHost = (): string => os.hostname().split('.')[0] ?? 'localhost';

interface Config { url: string; token: string; id: string; hosts: string[]; self?: string }

function writePrivate(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  // Renamed into place, so a reader in another process never sees half a file.
  const next = `${file}.${process.pid}`;
  fs.writeFileSync(next, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(next, file);
}

function readJson<T>(file: string, fallback: T): T {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) as T; } catch { return fallback; }
}

interface Carrier { key: { publicKey: JsonWebKey; privateKey: JsonWebKey }; trust: CarrierTrust }
const CARRIER = path.join(HOME, 'carrier.json');
const carrier = (): Carrier | undefined => readJson<Carrier | undefined>(CARRIER, undefined);

/** Keep the passkey the inbox offers. Read and written each time, since `trust` runs in another process. */
function offered(frame: unknown): void {
  const kept = carrier();
  if (!kept) { console.error('ignored a passkey offer: this spawner did not pair with --carrier'); return; }
  // A write that fails costs this offer, which the person sends again, and not the spawner.
  try { writePrivate(CARRIER, { ...kept, trust: receiveOffer(kept.trust, frame, (line) => console.error(line)) }); } catch (e) { console.error(`could not keep a passkey offer: ${(e as Error).message}`); }
}

const CLAIM_LIFE_MS = 15 * 60_000;

/** What this carrier does with a `type` frame. The pins are read each time, since `trust` pins in another process, and
 * the private key is imported once. Both journal and nonces are files, so a restart forgets neither. The journal is never
 * pruned here: a line stays as long as the inbox may send the id again, and a reference carrier keeps them all. */
function typing(): Deliverer {
  let key: CryptoKey | undefined;
  const journal = fileJournal(path.join(HOME, 'typed.jsonl'));
  // The inbox sends an id again only within the five minutes after its answer, so a line older than the longest claim
  // life is never read again. The carrier does not know which claims the inbox still holds, so it keeps none by id.
  journal.prune(new Set(), CLAIM_LIFE_MS);
  return deliverer({
    pins: async (): Promise<CarrierPins | undefined> => {
      const kept = carrier();
      if (!kept?.trust.pinned) return undefined;
      key ??= await importSealKey(kept.key.privateKey);
      return { privateKey: key, publicKey: kept.key.publicKey, passkey: kept.trust.pinned };
    },
    nonces: fileNonces(path.join(HOME, 'nonces.jsonl')),
    typer: herdrTyper(),
    journal,
    log: (line) => console.error(line),
  });
}

/** Show the offered passkey's fingerprint, and pin it once the person says the page shows the same one. */
async function trust(): Promise<void> {
  const kept = carrier();
  const offer = kept?.trust.offered;
  if (!kept || !offer) throw new Error('no passkey waits for a confirmation: send one from the Passkeys panel of the page, while `run` is connected');
  // Checked first, so the terminal shows no fingerprint of a record the passkey never signed.
  if (!await pageSigned(offer, kept.key.publicKey)) throw new Error('your passkey did not sign this offer for this carrier, so nothing is pinned');
  const fingerprint = await offerFingerprint(offer, kept.key.publicKey);
  console.log(`The inbox offers a passkey of ${offer.origin}${kept.trust.pinned ? ', in place of the one pinned here' : ''}.\nIts fingerprint here: ${fingerprint}`);
  const lines = createInterface({ input: process.stdin, output: process.stdout });
  // A closed input answers nothing, which is a no.
  const closed = new Promise<string>((r) => lines.once('close', () => r('')));
  const answer = await Promise.race([lines.question('Does the page show the same fingerprint? Type yes to pin it: '), closed]);
  lines.close();
  if (answer.trim() !== 'yes') throw new Error('nothing is pinned');
  const confirmed = await confirmOffer(kept.trust, fingerprint, kept.key.publicKey);
  // `run` may have kept another offer while the question waited, so take what waits now against the new pin.
  const { proof, ...passkey } = carrier()?.trust.offered ?? offer;
  writePrivate(CARRIER, { ...kept, trust: receiveOffer(confirmed, { passkey, proof }, (line) => console.error(line)) });
  console.log('Pinned.');
}

/** The machine's side of a start: tmux sessions named for the agent session, and the record of each key. */
function machine(config: Config): StartDeps {
  const file = path.join(HOME, 'starts.json');
  const records = readJson<Record<string, { id: string; steps: Step[] }>>(file, {});
  return {
    hosts: config.hosts,
    // The hello's self is one of its hosts: this machine when it serves it, or else the first host it serves.
    self: config.self ?? (config.hosts.includes(shortHost()) ? shortHost() : config.hosts[0] ?? shortHost()),
    harnesses: Object.keys(RESUME).filter((bin) => which(bin) !== undefined),
    transcript: (harness, session) => findTranscript(harness, session),
    live: async (name) => run(TMUX, ['has-session', '-t', `=${name}`]).then(() => true, () => false),
    launch: async (name, cwd, argv) => {
      await run(TMUX, ['new-session', '-d', '-s', name, '-c', cwd, ...argv]);
      return `tmux:${name}`;
    },
    recall: (key) => records[key],
    remember: (key, id, steps) => { records[key] = { id, steps }; writePrivate(file, records); },
  };
}

/** Whether this machine has herdr, and is the only one this spawner serves. A focus frame names no host, so a spawner
 * for several machines could focus the wrong one's herdr. */
function focuses(d: StartDeps): boolean {
  const bin = process.env['HERDR_BIN_PATH'];
  return d.hosts.every((host) => host === d.self) && (bin ? fs.existsSync(bin) : which('herdr') !== undefined);
}

/** Keep a socket open to the inbox, and serve each start request on it. Reconnects with a growing wait. */
function serve(config: Config): void {
  const deps = machine(config);
  const instance = randomBytes(8).toString('hex');
  let deliveries: Deliverer | undefined;
  let wait = 1000;
  const connect = (): void => {
    const url = `${config.url.replace(/^http/, 'ws').replace(/\/$/, '')}/v1/ws?spawner=${encodeURIComponent(config.id)}`;
    const ws = new WebSocket(url, { headers: { authorization: `Bearer ${config.token}` } });
    let beat: ReturnType<typeof setInterval> | undefined;
    const send = (s: unknown): void => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(s)); };
    ws.on('open', () => {
      wait = 1000;
      // A carrier says `type`, and which passkey it pinned, once it has pinned one, so the page asks only for that one.
      const kept = carrier();
      send({ type: 'spawner-hello', protocol: 1, self: deps.self, hosts: deps.hosts, harnesses: deps.harnesses, capabilities: ['resume', ...(kept?.trust.pinned ? ['type'] : []), ...(focuses(deps) ? ['focus'] : [])], ...(kept?.trust.pinned ? { passkey: kept.trust.pinned.credential } : {}), instance });
      // The requests this spawner has on record, so the inbox sends again only the ones it no longer knows.
      const records = readJson<Record<string, { id: string; steps: Step[] }>>(path.join(HOME, 'starts.json'), {});
      const requests = Object.values(records).slice(-500).map((r) => ({ id: r.id, state: String(r.steps.at(-1)?.type ?? '').replace(/^start-/, '') }));
      send({ type: 'start-state', requests });
      beat = setInterval(() => send({ type: 'ping' }), 20_000);
      console.error(`spawner ${config.id} connected to ${config.url} for ${deps.hosts.join(', ')}`);
    });
    ws.on('message', (data) => {
      let frame: { type?: string } & Partial<Omit<StartFrame, 'type'>>;
      try { frame = JSON.parse(String(data)) as typeof frame; } catch { return; }
      if (frame.type === 'passkey-offer') offered(frame);
      else if (frame.type === 'type') {
        const request = parseTypeFrame(frame);
        if (!request) { console.error('ignored a type frame that lacks a field'); return; }
        // The id is reported by the outcome, which a carrier that never paired as one still gives.
        (carrier() ? Promise.resolve().then(() => (deliveries ??= typing()).handle(request)) : Promise.resolve({ type: 'type-failed' as const, id: request.id, reason: 'refused' as const, detail: 'this spawner did not pair with --carrier' }))
          .then(send, (e: unknown) => send({ type: 'type-failed', id: request.id, reason: 'error', detail: (e as Error).message.slice(0, 300) }));
      }
      else if (frame.type === 'focus') {
        const { id, href } = frame as { id?: string; href?: unknown };
        focusOwnSessionLink(String(href)).then(() => send({ type: 'focus-done', id }), (e: unknown) => send({ type: 'focus-failed', id, reason: (e as Error).message.slice(0, 200) }));
      }
      else if (frame.type === 'start') handleStart(frame as StartFrame, deps, send).catch((e: unknown) => console.error(`start ${String(frame.id)}: ${(e as Error).message}`));
      else if (frame.type === 'error') console.error(`inbox: ${String((frame as { error?: unknown }).error)}`);
    });
    ws.on('close', (code, reason) => {
      if (beat) clearInterval(beat);
      console.error(`socket closed ${code} ${String(reason)}; trying again in ${wait / 1000} s`);
      // A refused hello or a revoked token does not heal by retrying fast.
      setTimeout(connect, code === 4403 || code === 4401 ? Math.max(wait, 60_000) : wait);
      wait = Math.min(wait * 2, 30_000);
    });
    ws.on('error', () => {});
  };
  connect();
}

/** Ask the inbox to pair this spawner for `hosts`, print the code the card shows, and keep the token once approved. */
async function pair(url: string, hosts: string[], name: string, asCarrier: boolean): Promise<void> {
  const keys = asCarrier ? await newSealKeys() : undefined;
  const res = await fetch(`${url.replace(/\/$/, '')}/v1/pair`, { method: 'POST', body: JSON.stringify({ name, role: 'spawner', hosts, carrierKey: keys?.publicKey }) });
  const body = (await res.json()) as { id?: string; code?: string; error?: string };
  if (!res.ok || !body.id) throw new Error(body.error ?? `pairing answered ${res.status}`);
  console.log(`Approve the pairing card in your inbox if it shows ${body.code}${keys ? ` and the key fingerprint ${await carrierFingerprint(keys.publicKey)}` : ''}.`);
  for (;;) {
    await new Promise((r) => setTimeout(r, 2000));
    const got = (await (await fetch(`${url.replace(/\/$/, '')}/v1/pair/${body.id}`)).json()) as { status: string; token?: string };
    if (got.status === 'denied') throw new Error('the person denied the pairing');
    if (got.token) {
      writePrivate(path.join(HOME, 'spawner.json'), { url, token: got.token, id: `spawner-${randomBytes(6).toString('hex')}`, hosts } satisfies Config);
      if (keys) writePrivate(CARRIER, { key: { publicKey: keys.publicKey, privateKey: await crypto.subtle.exportKey('jwk', keys.privateKey) }, trust: {} } satisfies Carrier);
      console.log(`Paired. Run: node ${path.relative(process.cwd(), import.meta.filename)} run`);
      return;
    }
  }
}

if (process.argv[1] === import.meta.filename) {
  const [command, ...rest] = process.argv.slice(2);
  const flag = (name: string): string | undefined => { const i = rest.indexOf(name); return i >= 0 ? rest[i + 1] : undefined; };
  if (command === 'pair' && rest[0]) {
    await pair(rest[0], (flag('--hosts') ?? shortHost()).split(',').map((h) => h.trim()).filter(Boolean), flag('--name') ?? `reference spawner on ${shortHost()}`, rest.includes('--carrier'));
  } else if (command === 'trust') {
    await trust().catch((e: unknown) => { console.error((e as Error).message); process.exit(1); });
  } else if (command === 'run') {
    const config = readJson<Config | undefined>(path.join(HOME, 'spawner.json'), undefined);
    if (!config) { console.error('pair first: spawner.ts pair <inbox url> --hosts <host,...>'); process.exit(1); }
    serve(config);
  } else {
    console.error('usage: spawner.ts pair <inbox url> [--hosts a,b] [--name <name>] [--carrier] | spawner.ts run | spawner.ts trust');
    process.exit(2);
  }
}
