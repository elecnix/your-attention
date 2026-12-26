// your-attention <command>. Run it with no command for the list.
import { execFile, spawn, spawnSync } from 'node:child_process';
import { machineOriginOrNone } from './node/machine-key.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client, describeAnswer, describeBundledGuidance, loadConfig, notOwnerAdvice, ownerConfig, ownerPairing, runningHere } from './client.ts';
import { herdrPlace } from './integrations/herdr/place.ts';
import { parseTagsFlag } from './integrations/tags.ts';
import { base32Encode, keyChecksum, readKey, verifyTotp } from './core/otp.ts';
import { sealValue } from './core/sealed.ts';
import { inboxFetch, isInboxKey, keyAddress, KeyMissing, KeyRefused, login, loginAddress, OPEN_SEALED, pairWithInbox, printedAddress, StillLocked } from './inbox-key.ts';
import type { Option, OutboxEntry, Priority, PublicSubscription } from './core/types.ts';
import type { ReassignInbox } from './integrations/bellwether/watch.ts';
import { homeDir, readHome, writePrivate } from './node/home.ts';
import { ensureKek, OTP_KEK_FILE, readKek } from './node/otp-keys.ts';
import { browserAddress, reachableAddress, selfAddress } from './node/addresses.ts';
import { choosePin, httpPinApi, offerPin, terminal } from './node/pin-prompt.ts';
import { HAND_OFF_ADVICE, handOff, REFUSED } from './node/open-handoff.ts';
import { NOTICE, askYesNo, queryUsage, summarize } from './node/telemetry.ts';
import { keepEvent, unackedNotice, watchLine } from './watch.ts';
import { versionLine } from './core/version.ts';
import { nodeBuild } from './node/build.ts';
import { commandHelp, commandUsage, helpText, parseCommand, usageError } from './cli-usage.ts';
import { expiryLine, parseQrStyle, qrPrint, QR_STYLES, type QrPrint, type QrStyle } from './qr.ts';

/** The list `your-attention help` prints, from the same table as each command's --help. */
const HELP = helpText(homeDir());

/** The options of serve, which start checks before it hands them to serve in the background. */
const SERVE_OPTIONS = { port: { type: 'string', default: '4815' }, host: { type: 'string', default: '::' }, 'no-mdns': { type: 'boolean', default: false }, relay: { type: 'string' }, 'relay-key-env': { type: 'string', default: 'YOUR_ATTENTION_RELAY_KEY' } } as const;

const [command, ...rest] = process.argv.slice(2);

// A sealed inbox that this machine cannot open is one sentence the person acts on, never a stack. Any other failure
// keeps the report Node prints for it.
process.on('uncaughtException', (e) => {
  if (e instanceof KeyMissing || e instanceof KeyRefused || e instanceof StillLocked) console.error(e.message);
  else console.error(e);
  process.exit(1);
});

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

/** One call to the inbox with the owner's token, as the owner commands make it: an agent token gets the advice to pair as
 * owner, and any other refusal prints the inbox's own reason. */
async function ownerCall<T>(route: string, method: 'GET' | 'POST', body?: unknown): Promise<T> {
  const target = ownerConfig() ?? fail('This machine runs no inbox and is not paired with one as owner. Pair it as owner with `your-attention pair <url> --role owner`, or start an inbox with `your-attention start`.');
  const headers: Record<string, string> = { authorization: `Bearer ${target.token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) };
  const res = await inboxFetch({ url: target.url, token: target.token }, route, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }).catch(() => undefined);
  if (!res) fail(`The inbox at ${target.url} did not answer.`);
  // A body of `null` or a number parses without an error, so only an object counts as the inbox's answer.
  const parsed: unknown = await res.json().catch(() => ({}));
  const read = (parsed && typeof parsed === 'object' ? parsed : {}) as T & { error?: string };
  if (res.status === 403) fail(notOwnerAdvice(target.url));
  if (!res.ok) fail(`The inbox refused: ${read.error ?? res.status}`);
  return read;
}

function client(): Client {
  const config = loadConfig();
  if (!config) fail('No inbox found. Start one with `your-attention serve`, or pair with `your-attention pair <url>`.');
  return new Client(config);
}

/** The address this machine's inbox wrote, when server.json holds one. Another program, or a file written halfway,
 * can leave anything there, and every row of the report is a string. */
function readServerInfo(): { url: string; pid?: number; host?: string } | undefined {
  try {
    const info = JSON.parse(fs.readFileSync(path.join(homeDir(), 'server.json'), 'utf8')) as { url?: unknown; pid?: unknown; host?: unknown } | null;
    if (typeof info?.url !== 'string' || !info.url) return undefined;
    return { url: info.url, ...(typeof info.pid === 'number' ? { pid: info.pid } : {}), ...(typeof info.host === 'string' ? { host: info.host } : {}) };
  } catch {
    return undefined;
  }
}

/** What a your-attention inbox says about itself at GET /v1/info. */
type InboxInfo = { name: string; id?: string; protocol?: number };

/** Why no usable answer came back in the two seconds a probe allows, in the words of what happened. A timeout, a refused
 * connection and a name that does not resolve are three different facts, and the first is not the negative of the probe.
 * `fetch` fails with a `TypeError` whose `cause` carries the socket error, and happy-eyeballs wraps both families in an
 * `AggregateError`, so the reason comes from the innermost failure. */
function whyNoAnswer(e: unknown): string {
  const named = (v: unknown, name: string) => typeof v === 'object' && v !== null && (v as { name?: unknown }).name === name;
  if (named(e, 'TimeoutError') || named(e, 'AbortError')) return 'timed out after 2 seconds';
  let cause: unknown = typeof e === 'object' && e !== null ? (e as { cause?: unknown }).cause : undefined;
  if (cause instanceof AggregateError && cause.errors.length) cause = cause.errors[0];
  const code = typeof cause === 'object' && cause !== null ? (cause as { code?: unknown }).code : undefined;
  if (code === 'ECONNREFUSED') return 'connection refused';
  if (code === 'ENOTFOUND') return 'no such host';
  if (code === 'ECONNRESET') return 'connection reset';
  if (cause instanceof Error && cause.message) return cause.message;
  if (e instanceof Error && e.message) return e.message;
  return String(e);
}

/** What a probe of one address found. An absence is a reading, and a probe that did not finish is not one: a timeout
 * leaves the question open, so no row may render it as an inbox that is gone. */
type Reach =
  | { kind: 'inbox'; info: InboxInfo }
  | { kind: 'absent'; sentence: string }
  | { kind: 'unknown'; sentence: string };

/** Probe GET /v1/info at this address within the two seconds the report allows. Another program on the address could
 * answer 200 with JSON of its own, so the name has to match and each field has to hold what the report can print. A
 * refused connection, a name that does not resolve, and an address `fetch` will not open prove that nothing answers
 * there: a timeout, a reset and any other failure leave the question open. */
async function probeReach(url: string): Promise<Reach> {
  // fetch builds no request for an address that is not a URL, nor for a port on its blocked list, so it connects to
  // neither: no inbox wrote such an address, and an address file another program left behind must not keep a start
  // blocked for ever. An inbox answers on http or https, so a string whose scheme is `localhost:` names no inbox either.
  let target: URL;
  try {
    target = new URL(`${url}/v1/info`);
  } catch {
    return { kind: 'absent', sentence: 'no answer: the address is not a URL this machine can open' };
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    return { kind: 'absent', sentence: `no answer: an inbox answers on http or https, not ${target.protocol}` };
  }
  try {
    const res = await fetch(target, { signal: AbortSignal.timeout(2000) });
    if (!res.ok) return { kind: 'absent', sentence: `answered ${res.status}` };
    // A body that arrived and is not JSON is an answer from something that is not an inbox. A body that did not arrive,
    // such as one the deadline stopped halfway, leaves the probe unfinished, and that is not an absence.
    const info = (await res.json().catch((e: unknown) => {
      if (e instanceof SyntaxError) return undefined;
      throw e;
    })) as { name?: unknown; id?: unknown; protocol?: unknown } | undefined;
    if (info?.name !== 'your-attention') return { kind: 'absent', sentence: 'answered, but not an inbox' };
    return {
      kind: 'inbox',
      info: {
        name: 'your-attention',
        ...(typeof info.id === 'string' ? { id: info.id } : {}),
        ...(typeof info.protocol === 'number' ? { protocol: info.protocol } : {}),
      },
    };
  } catch (e) {
    const reason = whyNoAnswer(e);
    const sentence = `no answer: ${reason}`;
    return reason === 'connection refused' || reason === 'no such host' || reason === 'bad port' ? { kind: 'absent', sentence } : { kind: 'unknown', sentence };
  }
}

/** What a your-attention inbox at this address says about itself, from GET /v1/info, or undefined when none answers there. */
async function infoOf(url: string): Promise<InboxInfo | undefined> {
  const reach = await probeReach(url);
  return reach.kind === 'inbox' ? reach.info : undefined;
}

/** Whether an inbox answers at this address right now. A probe that did not finish answers no, which is what a caller
 * waiting for an inbox to appear, or to go, wants to hear. */
const answers = async (url: string): Promise<boolean> => (await infoOf(url)) !== undefined;

/** Whether two paths name one directory, comparing the links a file system resolves rather than the spelling. */
const sameHome = (a: string, b: string): boolean => {
  const real = (p: string) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
  return real(a) === real(b);
};

/** What the address of a paired inbox does: `reachable`, or what the probe saw instead. It says nothing about the
 * pairing's token, which is a different question with its own call, so a timeout here never reads as a verdict on the
 * token. */
async function reachOf(url: string): Promise<string> {
  const reach = await probeReach(url);
  return reach.kind === 'inbox' ? 'reachable' : reach.sentence;
}

/** One read the report makes: the value it read, or the sentence that says what stopped it. A read that did not finish
 * is never a section with nothing in it, because the person reads an absence as a fact about the inbox. */
type Reading<T> = { value: T } | { stopped: string };

/** Run one read within the two seconds the report allows, and give its value or the sentence that says what stopped it.
 * A read may throw a sentence of its own, such as `answered 500`, which `whyNoAnswer` passes through unchanged. */
async function readWithin<T>(read: (signal: AbortSignal) => Promise<T>): Promise<Reading<T>> {
  try {
    return { value: await read(AbortSignal.timeout(2000)) };
  } catch (e) {
    return { stopped: whyNoAnswer(e) };
  }
}

/** What a read says when it answered 200 with a body that holds nothing the row can print. A body of `null` parses
 * without an error, so a read that only checked the status would hand the row `null` and a field of it would throw. */
const UNREADABLE = 'answered 200 with a body this report cannot read';

/** A GET of one route as JSON, with this machine's token. A status that is not 2xx stops the read in its own words, so a
 * refused token never reads as a section that has nothing to report. */
function readJson(url: string, route: string, token: string): Promise<Reading<unknown>> {
  return readWithin(async (signal) => {
    const res = await inboxFetch({ url, token }, route, { headers: { authorization: `Bearer ${token}` }, signal });
    if (!res.ok) throw new Error(`answered ${res.status}`);
    return await res.json().catch(() => { throw new Error(UNREADABLE); });
  });
}

/** The PIN state the inbox holds, read within the two seconds the report allows. An answer without a state the report can
 * print is a read that failed, not a PIN of none. */
function readPin(url: string, token: string): Promise<Reading<{ set: boolean; neverAsk: boolean; lockedUntil: number | null }>> {
  return readWithin(async (signal) => {
    const res = await inboxFetch({ url, token }, '/v1/pin', { headers: { authorization: `Bearer ${token}` }, signal });
    if (!res.ok) throw new Error(`answered ${res.status}`);
    const p = (await res.json().catch(() => undefined)) as { set?: unknown; neverAsk?: unknown; lockedUntil?: unknown } | null | undefined;
    if (!p || typeof p.set !== 'boolean' || typeof p.neverAsk !== 'boolean') throw new Error(UNREADABLE);
    return { set: p.set, neverAsk: p.neverAsk, lockedUntil: typeof p.lockedUntil === 'number' ? p.lockedUntil : null };
  });
}

/** What the token of a paired inbox does, from the authenticated GET /v1/unread an agent runs to ask for its answers:
 * `approved`, `rejected`, or `unknown` and why. Only a 401 or 403 means the operator has to act, and only a failed
 * connection or a slow answer turns the verdict into `unknown`, so a timeout can neither make an approved token look
 * rejected nor hide a rejection. */
async function approvalOf(url: string, token: string): Promise<string> {
  let res: Response;
  try {
    res = await inboxFetch({ url, token }, '/v1/unread', { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(2000) });
  } catch (e) {
    if (e instanceof KeyMissing) return 'unknown: the inbox is sealed and this machine has no key for it, so run `your-attention login` and paste its full address';
    return `unknown: ${whyNoAnswer(e)}`;
  }
  if (res.status === 401) return 'rejected: 401 unrecognised token';
  if (res.status === 403) return 'rejected: 403 the token may not read';
  if (res.status === 423) return 'unknown: the inbox is locked by its PIN';
  if (!res.ok) return `unknown: answered ${res.status}`;
  const body = (await res.json().catch(() => undefined)) as { unread?: unknown; cards?: unknown } | undefined;
  return typeof body?.unread === 'number' && Array.isArray(body?.cards) ? 'approved' : 'unknown: answered 200 without an unread count';
}

interface TelemetryStatus { enabled: boolean; notified: boolean; notice: boolean; blocked: string | null; destination: string; installId: string; next: unknown }

/** Read or change the usage setting of the inbox on this machine. */
async function telemetry(body?: { enabled?: boolean; notified?: boolean; resetId?: boolean }): Promise<TelemetryStatus> {
  const { url, owner } = localServer();
  const res = await inboxFetch({ url, token: owner }, '/v1/telemetry', { method: body ? 'PUT' : 'GET', headers: { authorization: `Bearer ${owner}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }).catch(() => undefined);
  if (!res) fail('No inbox runs on this machine. Start one with `your-attention serve`.');
  if (!res.ok) fail(`The inbox answered ${res.status}: ${((await res.json().catch(() => ({}))) as { error?: string }).error ?? ''}`);
  return (await res.json()) as TelemetryStatus;
}

function describeTelemetry(t: TelemetryStatus): string {
  if (t.blocked) return `This machine sends no usage counts: ${t.blocked}.`;
  if (!t.enabled) return `Usage counts are off.\n\n${NOTICE}`;
  return `Usage counts are on. One anonymous report a day goes to ${t.destination}.\nInstall id: ${t.installId}\n\n${NOTICE}`;
}

/** The same setting as one line, for `status`. */
function telemetryLine(t: Pick<TelemetryStatus, 'enabled' | 'blocked' | 'destination'>): string {
  if (t.blocked) return `off: this machine sends none (${t.blocked})`;
  if (!t.enabled) return 'off; turn them on with `your-attention telemetry on`';
  return `on: one anonymous report a day goes to ${t.destination}`;
}

/** The usage setting of a body, when the body holds the three fields the row prints. A body of `null`, or one whose
 * fields hold another type, is a read that failed rather than a setting of none. */
function telemetryOf(body: unknown): Pick<TelemetryStatus, 'enabled' | 'blocked' | 'destination'> | undefined {
  if (typeof body !== 'object' || body === null) return undefined;
  const t = body as Record<string, unknown>;
  const blocked = t['blocked'];
  if (typeof t['enabled'] !== 'boolean' || typeof t['destination'] !== 'string') return undefined;
  if (blocked !== null && blocked !== undefined && typeof blocked !== 'string') return undefined;
  return { enabled: t['enabled'], destination: t['destination'], blocked: typeof blocked === 'string' ? blocked : null };
}

/** The rows of `status`, in two indented columns under a title. */
function section(title: string, rows: [string, string][]): string {
  const width = Math.max(...rows.map(([label]) => label.length));
  const indent = ' '.repeat(width + 4);
  return [title, ...rows.map(([label, value]) => `  ${label.padEnd(width)}  ${value.split('\n').join(`\n${indent}`)}`)].join('\n');
}

/** The inbox and token agents on this machine use, for `status`, which reports a pairing file it cannot read rather than failing on it. */
function agentPairing(): { url: string; token: string } | undefined {
  try {
    const c = loadConfig();
    return typeof c?.url === 'string' && typeof c.token === 'string' ? { url: c.url, token: c.token } : undefined;
  } catch {
    return undefined;
  }
}

/** One answer webhook, for `status`. */
function describeHook(h: PublicSubscription): string {
  // The paired address may answer with anything, and the report still prints.
  let host: string;
  try { host = new URL(h.url).host; } catch { return 'an entry this report cannot read'; }
  if (!Array.isArray(h.headers) || !h.headers.every((n) => typeof n === 'string')) return 'an entry this report cannot read';
  const parts = [h.status === 'approved' ? `approved, ${h.delivered} sent` : 'waiting for your approval on its card'];
  if (h.headers.length) parts.push(`headers ${h.headers.join(', ')}`);
  if (h.waiting) parts.push(`${h.waiting} waiting to send`);
  if (h.lastError) parts.push(`last failure: ${h.lastError.reason}`);
  return `${host} (${parts.join('; ')})`;
}

/** A file size in a short unit, for `status`. */
function bytes(n: number): string {
  if (n < 1024) return `${n} bytes`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/** Whether a PIN protects the inbox, and any lockout that wrong PINs started. */
function describePin(pin: { set: boolean; neverAsk: boolean; lockedUntil: number | null }): string {
  const how = pin.set ? 'set: each new browser tab types it' : pin.neverAsk ? 'none, and the page never asks for one' : 'none; set one with `your-attention pin set`';
  return pin.lockedUntil && pin.lockedUntil > Date.now() ? `${how}\nwrong PINs lock the page until ${new Date(pin.lockedUntil).toLocaleTimeString()}` : how;
}

/** A one-time link that signs a browser in, so the owner token stays out of the address bar and the browser history.
 * It signs in to the inbox this machine runs, or else to the inbox this machine paired with, such as a cloud inbox. */
async function signInLink(): Promise<{ link: string; own: string; key?: string; sealed: boolean; short?: string; expiresAt?: number }> {
  const local = runningHere();
  const paired = local ? undefined : ownerPairing();
  const target = local ?? paired ?? fail('No inbox runs on this machine. Start one with `your-attention start`, or pair this machine with your inbox as owner: `your-attention pair <url> --role owner`.');
  const res = await inboxFetch(target, '/v1/sign-in-codes', { method: 'POST', headers: { authorization: `Bearer ${target.token}`, 'content-type': 'application/json', 'x-your-attention': '1' }, body: '{}' }).catch((e: unknown) => {
    if (e instanceof KeyMissing || e instanceof KeyRefused || e instanceof StillLocked) fail(e.message);
    if (e instanceof Error && 'status' in e) fail(e.message);
    return undefined;
  });
  if (!res) fail(local ? 'No inbox runs on this machine. Start one with `your-attention start`.' : `The inbox this machine paired with, ${target.url}, did not answer.`);
  // An agent token cannot sign a browser in: only the owner's can.
  if (res.status === 403 && !local) fail(notOwnerAdvice(target.url));
  const { code, short, expiresAt, error } = (await res.json().catch(() => ({}))) as { code?: string; short?: unknown; expiresAt?: unknown; error?: string };
  if (!res.ok || !code) fail(`Could not make a sign-in code: ${error ?? res.status}`);
  // This machine's browser opens the inbox at its loopback name, which is a secure context: a page served from the
  // network address has no crypto.subtle, and the secret field could not seal an answer there.
  const own = `${local ? browserAddress(target.url, readServerInfo()?.host) : target.url}/#signin=${encodeURIComponent(code)}`;
  // A phone cannot open an address that names this computer itself, so the link a command prints, and the code a terminal
  // draws of it, name the first network address the inbox offers. A hosted inbox, and a paired one, keep their own
  // address. `own` stays the address this machine reaches, which is what `open` hands the browser here.
  const link = reachableAddress(own, await networkFor(target, local !== undefined));
  // A sealed inbox's address carries its key after the #, so the browser that signs in can open the inbox. Only a
  // pairing holds one: the inbox this machine runs is not sealed.
  const key = paired && isInboxKey(paired.key) ? paired.key : undefined;
  return {
    link,
    own,
    ...(key ? { key } : {}),
    // Whether the inbox is sealed, from its info, which needs no token; the inbox this machine runs is not.
    sealed: paired ? await fetch(`${target.url}/v1/info`, { signal: AbortSignal.timeout(5000) }).then((r) => r.json() as Promise<{ sealed?: unknown } | null>).then((i) => i?.sealed === true, () => false) : false,
    // An inbox from before short codes answers without one, so the command prints the link alone.
    ...(typeof short === 'string' && short.length === 8 ? { short } : {}),
    ...(typeof expiresAt === 'number' ? { expiresAt } : {}),
  };
}

/** The addresses a phone on this network reaches the inbox at `url`, from the inbox's own list. It asks the owner token
 * only, and answers none when the address is already one a phone opens, as a cloud inbox's is. */
async function networkFor(target: { url: string; token: string }, local: boolean): Promise<string[]> {
  // Only the inbox this machine runs offers addresses a phone here can open. A paired or relayed inbox may answer a
  // list of its own, and one of those addresses belongs to a network the phone is not on.
  if (!local) return [];
  try {
    new URL(target.url);
  } catch {
    return [];
  }
  const res = await inboxFetch(target, '/v1/addresses', { headers: { authorization: `Bearer ${target.token}` }, signal: AbortSignal.timeout(2000) }).catch(() => undefined);
  if (!res?.ok) return [];
  const { addresses } = (await res.json().catch(() => ({}))) as { addresses?: unknown };
  return Array.isArray(addresses) ? addresses.filter((a): a is string => typeof a === 'string' && a !== '') : [];
}

/** The style a --style value names, or a usage mistake. */
function qrStyle(command: string, value: unknown): QrStyle {
  const style = parseQrStyle(String(value ?? 'half'));
  if (!style) usageError(command, `--style is ${QR_STYLES.join(', ')}, not ${String(value)}`);
  return style;
}

/** The sign-in link a command prints: with the key of a sealed inbox to a terminal, or with --with-key, and without it
 * to a pipe or a file, which says so on stderr. A drawn code goes to a terminal only, so it keeps the key. */
function shownLink(signIn: { link: string; key?: string }, withKey: boolean | undefined): string {
  return printedAddress(signIn.link, signIn.key, { tty: Boolean(process.stdout.isTTY), withKey: Boolean(withKey), note: (l) => console.error(l) });
}

/** Draw the code of a link, or say on stderr why this stdout gets the link instead. */
function drawQr(link: string, style: QrStyle): QrPrint {
  const printed = qrPrint(link, style, Boolean(process.stdout.isTTY));
  if (printed.note) console.error(printed.note);
  return printed;
}

/** The inbox the PIN commands change: the one this machine runs, or else the one this machine paired with as owner. */
function pinTarget(): { url: string; token: string } {
  return ownerConfig() ?? fail('No inbox runs on this machine. Start one with `your-attention serve`, or pair as owner with `your-attention pair <url> --role owner`.');
}

function localServer(): { url: string; owner: string } {
  try {
    const { url } = JSON.parse(fs.readFileSync(path.join(homeDir(), 'server.json'), 'utf8')) as { url: string };
    return { url, owner: fs.readFileSync(path.join(homeDir(), 'owner-token'), 'utf8').trim() };
  } catch {
    fail('No inbox runs on this machine. Start one with `your-attention serve`.');
  }
}

switch (command) {
  case 'serve': {
    const { values } = parseCommand(command, { args: rest, options: SERVE_OPTIONS });
    const relayKey = values.relay ? process.env[String(values['relay-key-env'])] ?? fail(`--relay needs the relay key in $${values['relay-key-env']}`) : '';
    const stop = async (): Promise<void> => { await server.close(); secretSources.close(); process.exit(0); };
    const { serve } = await import('./node/server.ts');
    // The secret sources of this computer, as its home configures them: the inbox routes each lookup and each release to them.
    const { instanceName, loadSecretSources } = await import('./secrets/registry.ts');
    const secretSources = loadSecretSources({ home: homeDir(), instance: instanceName() });
    // Link previews read GitHub with this computer's gh, and Linear with its key.
    const { builtinPreviews } = await import('./node/previews.ts');
    const previews = builtinPreviews({ home: homeDir(), log: (line) => console.error('[your-attention]', line) });
    // A start that fails, such as on a port another process holds, closes the sources it loaded before it exits.
    const server = await serve({ port: Number(values.port), host: String(values.host), mdns: !values['no-mdns'], relay: values.relay ? { url: values.relay, key: relayKey } : undefined, onShutdown: () => void stop(), secretSources, previews, ...(process.stdin.isTTY && process.stderr.isTTY ? { ask: askYesNo } : {}) })
      .catch((e: unknown) => { secretSources.close(); throw e; });
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    // In a terminal, the inbox asks for a PIN until it has one or the person says never. A service has no terminal and never waits here.
    if (process.stdin.isTTY && process.stderr.isTTY) {
      const pin = server.inbox.pin;
      const t = terminal();
      await offerPin(t, { status: async () => pin.status(), set: (p) => pin.set(p), clear: async () => pin.clear(), neverAsk: async () => pin.setNeverAsk(true) });
      t.close();
    }
    break;
  }
  case 'start': {
    // `serve` in the background, with the same options. The shell gets its prompt back once the inbox answers.
    parseCommand(command, { args: rest, options: SERVE_OPTIONS });
    const home = homeDir();
    const here = readServerInfo();
    if (here) {
      const reach = await probeReach(here.url);
      if (reach.kind === 'inbox') { console.log(`The inbox already runs on ${here.url}.`); break; }
      // A probe that did not finish leaves the question open. Starting now could put a second inbox on this home, which
      // is the one thing `start` must never do, so it says it cannot tell and starts nothing.
      if (reach.kind === 'unknown') fail(`Could not tell whether an inbox already runs on ${here.url}: ${reach.sentence}. A second inbox would take the same home, so this starts none.`);
    }
    const log = path.join(home, 'serve.log');
    fs.mkdirSync(home, { recursive: true, mode: 0o700 });
    const out = fs.openSync(log, 'a', 0o600);
    const from = fs.statSync(log).size;
    const child = spawn(process.execPath, [...process.execArgv, process.argv[1] ?? '', 'serve', ...rest], { detached: true, stdio: ['ignore', out, out], windowsHide: true });
    child.unref();
    const end = Date.now() + 15_000;
    for (;;) {
      const info = readServerInfo();
      if (info && info.pid === child.pid && (await answers(info.url))) {
        console.log(`Started the inbox on ${info.url}. Its log is ${log}. Stop it with: your-attention stop`);
        // The first start in a terminal offers usage counts. They stay off unless the person says yes.
        if (process.stdin.isTTY && process.stdout.isTTY) {
          const t = await telemetry();
          if (t.notice) { console.log(`\n${NOTICE}`); await telemetry({ enabled: await askYesNo('Send anonymous usage counts?') }); }
        }
        if (process.stdin.isTTY && process.stdout.isTTY) {
          const t = terminal(process.stdin, process.stdout);
          await offerPin(t, httpPinApi(info.url, localServer().owner));
          t.close();
        }
        break;
      }
      const tail = () => fs.readFileSync(log, 'utf8').slice(from).trim().split('\n').slice(-10).join('\n');
      if (child.exitCode !== null || child.signalCode !== null) fail(`The inbox did not start:\n${tail()}`);
      if (Date.now() > end) fail(`The inbox did not answer within 15 seconds. Its log is ${log}:\n${tail()}`);
      await new Promise((r) => setTimeout(r, 100));
    }
    process.exit(0);
  }
  case 'stop': {
    parseCommand(command, { args: rest });
    // A service restarts the inbox when it exits, so stop the service itself when there is one.
    if (process.platform === 'darwin' || process.platform === 'linux') {
      const { serviceFile, serviceHome } = await import('./node/service.ts');
      const unit = serviceFile('serve', []);
      const sh = (cmd: string) => spawnSync('sh', ['-c', cmd], { stdio: 'ignore' }).status === 0;
      // Only the service that starts this home's inbox may be stopped. A second inbox under its own
      // YOUR_ATTENTION_HOME stops through its own address, and never by taking the login service down with it.
      if (fs.existsSync(unit.path) && sh(unit.running) && sameHome(serviceHome(fs.readFileSync(unit.path, 'utf8')), homeDir())) {
        if (!sh(unit.stop)) fail(`The inbox service runs, and \`${unit.stop}\` did not stop it.`);
        console.log(`Stopped the inbox service. It starts again at login, or now with: ${unit.start}`);
        break;
      }
    }
    const { url, owner } = localServer();
    const res = await inboxFetch({ url, token: owner }, '/v1/shutdown', { method: 'POST', headers: { authorization: `Bearer ${owner}` } }).catch(() => undefined);
    if (!res) {
      fs.rmSync(path.join(homeDir(), 'server.json'), { force: true });
      fail('No inbox runs on this machine. Start one with `your-attention serve`.');
    }
    if (res.status !== 202) fail(`The inbox on ${url} refused to stop: ${((await res.json().catch(() => ({}))) as { error?: string }).error ?? res.status}`);
    // The inbox stops answering before it closes its database, and removes its address file after.
    const before = readServerInfo()?.pid;
    const end = Date.now() + 10_000;
    while ((await answers(url)) || (before !== undefined && readServerInfo()?.pid === before)) {
      if (Date.now() > end) fail(`The inbox on ${url} is still running after 10 seconds.`);
      await new Promise((r) => setTimeout(r, 100));
    }
    console.log(`Stopped the inbox on ${url}.`);
    break;
  }
  case 'status': {
    parseCommand(command, { args: rest });
    const home = homeDir();
    const serverFile = path.join(home, 'server.json');
    const here = readServerInfo();
    // One probe answers both questions the top of the report asks: what the address does, and whether its inbox runs.
    const reach = here ? await probeReach(here.url) : undefined;
    const info = reach?.kind === 'inbox' ? reach.info : undefined;
    const ownerToken = readHome('owner-token', home);

    // The inbox this machine runs, and what it says about itself. The address row is the reading, and the state row is
    // the verdict: a probe that did not finish leaves the verdict open rather than claiming the inbox is gone.
    const inbox: [string, string][] = [];
    if (here && reach && info) {
      inbox.push(['state', 'running']);
      inbox.push(['address', `${here.url}, reachable`]);
      if (here.pid !== undefined) inbox.push(['pid', String(here.pid)]);
      if (info.id) inbox.push(['inbox id', info.id]);
      if (info.protocol !== undefined) inbox.push(['protocol', String(info.protocol)]);
      if (ownerToken) {
        const pin = await readPin(here.url, ownerToken);
        inbox.push(['PIN', 'value' in pin ? describePin(pin.value) : `unknown: ${pin.stopped}`]);
        // The usage setting lives in the inbox, and only its owner may read it.
        const usage = await readJson(here.url, '/v1/telemetry', ownerToken);
        const setting = 'value' in usage ? telemetryOf(usage.value) : undefined;
        inbox.push(['usage counts', setting ? telemetryLine(setting) : `unknown: ${'value' in usage ? UNREADABLE : usage.stopped}`]);
      }
    } else if (here && reach && reach.kind === 'unknown') {
      // The probe did not finish, so nothing here says whether the inbox runs. There is no `start it` row: an inbox may
      // already hold this home, and the person is told which command cannot tell either.
      inbox.push(['state', 'could not tell whether it is running']);
      inbox.push(['address', `${here.url}, ${reach.sentence}`]);
    } else if (here) {
      inbox.push(['state', `not running; ${serverFile} is left from an earlier run`]);
      inbox.push(['address', `${here.url}, ${reach?.kind === 'absent' ? reach.sentence : 'no answer'}`]);
      inbox.push(['start it', 'your-attention start']);
    } else if (fs.existsSync(serverFile)) {
      inbox.push(['state', `not running; ${serverFile} holds no address`]);
      inbox.push(['start it', 'your-attention start']);
    } else {
      inbox.push(['state', 'none on this machine']);
      inbox.push(['start it', 'your-attention start, or pair with an inbox: your-attention pair <url>']);
    }
    // A service starts the inbox at login, and `stop` stops the service itself.
    if (process.platform === 'darwin' || process.platform === 'linux') {
      const { serviceFile } = await import('./node/service.ts');
      const unit = serviceFile('serve', []);
      const installed = fs.existsSync(unit.path);
      const running = installed && spawnSync('sh', ['-c', unit.running], { stdio: 'ignore' }).status === 0;
      inbox.push(['service', running ? `running (${unit.path})` : installed ? `installed, not running (${unit.path})` : 'not installed']);
    }
    if (fs.existsSync(path.join(home, 'serve.log'))) inbox.push(['log', path.join(home, 'serve.log')]);

    // The files this machine keeps, and the secrets they hold.
    const tokens = ['owner-token', 'agent-token', 'extension-token'].filter((f) => fs.existsSync(path.join(home, f)));
    const db = path.join(home, 'inbox.sqlite');
    const files: [string, string][] = [['home', home]];
    if (fs.existsSync(db)) files.push(['database', `${db}, ${bytes(fs.statSync(db).size)}`]);
    files.push(['tokens', tokens.length ? tokens.join(', ') : 'none yet']);

    // The inboxes this machine paired with: what each address does, and what each pairing's token does.
    const pairings: [string, string][] = [];
    for (const [role, file] of [['agent', 'client.json'], ['owner', 'owner.json']] as const) {
      const text = readHome(file, home);
      // No such file means no such pairing. An empty file is there, and the person should see that it is.
      if (text === undefined) continue;
      if (!text) { pairings.push([role, `${file} is empty`]); continue; }
      let pairing: unknown;
      try { pairing = JSON.parse(text); } catch { pairings.push([role, `${file} is unreadable`]); continue; }
      // The file parses to anything at all: `null` and a bare number parse without an error.
      const url = typeof pairing === 'object' && pairing !== null ? (pairing as { url?: unknown }).url : undefined;
      if (!url || typeof url !== 'string') { pairings.push([role, `${file} holds no address`]); continue; }
      // A pairing writes its address and its token together, so an address without one is a file that needs pairing again.
      const token = (pairing as { token?: unknown }).token;
      if (typeof token !== 'string' || !token) { pairings.push([role, `${url} (${file} holds no token)`]); continue; }
      // The two probes answer different questions, so they run beside each other and neither stands in for the other.
      const [reach, approval] = await Promise.all([reachOf(url), approvalOf(url, token)]);
      pairings.push([role, `${url}, ${reach} (${file}, ${approval})`]);
    }
    if (!pairings.length) pairings.push(['none', 'pair with `your-attention pair <url>`']);

    // What the agent this machine resolves to was given and never acknowledged. This is the command an agent runs when
    // it wonders whether an answer arrived while it was away.
    // `client.json` can parse to anything at all, and `loadConfig` trusts it: a file holding `null` or `{"url":42}` is a
    // pairing this machine cannot use, and `status` reports that below rather than failing on it.
    const mine = loadConfig();
    const usable = mine && typeof mine.url === 'string' && typeof mine.token === 'string' ? mine : undefined;
    // The section an agent runs the command to see, so it keeps its row and says what stopped the read.
    const left = usable ? await readWithin((signal) => new Client(usable).unread(undefined, { signal })) : undefined;
    if (left) {
      let line: string;
      if ('stopped' in left) line = `unknown: ${left.stopped}`;
      else {
        const more = left.value.unread - left.value.cards.length;
        line = left.value.unread
          ? `${left.value.unread}: your-attention ack ${left.value.cards.join(' ')}${more > 0 ? ` (and ${more} more)` : ''}`
          : 'none';
      }
      console.log(`${section('Answers this machine has not read', [['not read', line]])}\n`);
    }
    // The answer webhooks: every one with the owner token of the inbox here, or the agent pairing's own.
    const hookTarget = info && here && ownerToken ? { url: here.url, token: ownerToken } : agentPairing();
    const hooks = hookTarget ? await readJson(hookTarget.url.replace(/\/$/, ''), '/v1/subscriptions', hookTarget.token) : undefined;

    console.log(section('Inbox on this machine', inbox));
    console.log(`\n${section('Files on this machine', files)}`);
    console.log(`\n${section('Paired inboxes', pairings)}`);
    // The host only, since a webhook address can carry a secret in its path, as the header values do. A read that did not
    // finish keeps the section and says what stopped it, rather than dropping a row the person would read as "none".
    if (hooks !== undefined) {
      const listed = 'value' in hooks && Array.isArray(hooks.value)
        ? (hooks.value as unknown[]).filter((h): h is PublicSubscription => typeof h === 'object' && h !== null)
        : undefined;
      const rows: [string, string][] = 'stopped' in hooks
        ? [['not read', `unknown: ${hooks.stopped}`]]
        : listed === undefined
          ? [['not read', `unknown: ${UNREADABLE}`]]
          : listed.length
            ? listed.map((h) => [String(h.agent ?? 'unknown agent'), describeHook(h)])
            : [['none', 'add one with `your-attention subscribe --agent ID --webhook URL`']];
      console.log(`\n${section('Answer webhooks', rows)}`);
    }
    // Environment variables win over the files, so an agent uses them before its pairing.
    const url = process.env['YOUR_ATTENTION_URL'];
    const token = process.env['YOUR_ATTENTION_TOKEN'];
    if (url || token) {
      const line = url && token ? `${url}, with YOUR_ATTENTION_TOKEN, before the files above` : `${url ? 'YOUR_ATTENTION_URL' : 'YOUR_ATTENTION_TOKEN'} is set alone, so agents ignore it`;
      console.log(`\n${section('Environment', [['agents use', line]])}`);
    }
    break;
  }
  case 'version': {
    parseCommand(command, { args: rest, options: {} });
    console.log(versionLine(nodeBuild()));
    break;
  }
  case 'footer': {
    // One status-line segment, for Claude Code's `statusLine.command`. The line runs on a timer and must never break,
    // so a stopped, unpaired or slow inbox prints nothing and the command still exits 0. Only a usage mistake fails.
    const { values } = parseCommand(command, { args: rest, options: { max: { type: 'string', default: '5' }, agent: { type: 'string' } } });
    const raw = String(values.max).trim();
    const max = raw === '' ? NaN : Number(raw);
    if (!Number.isInteger(max) || max < 0) usageError(command, `--max takes a whole number of links, 0 or more, not ${values.max}`);
    const agent = typeof values.agent === 'string' && values.agent.trim() !== '' ? values.agent.trim() : undefined;
    const { footerSegment, footerState, footerTarget } = await import('./footer.ts');
    const target = footerTarget();
    if (!target) break;
    const state = await footerState(target);
    if (!state) break;
    const segment = footerSegment(state, target.url, max, agent);
    if (segment) console.log(segment);
    break;
  }
  case 'login-url': {
    const { values } = parseCommand(command, { args: rest, options: { qr: { type: 'boolean', default: false }, style: { type: 'string', default: 'half' }, 'with-key': { type: 'boolean', default: false } } });
    const style = qrStyle(command, values.style);
    const signIn = await signInLink();
    const { expiresAt } = signIn;
    const link = shownLink(signIn, values['with-key']);
    // Without --qr the link prints alone on its line, so a script takes it as it is.
    if (!values.qr) { console.log(link); break; }
    // The code, then the address it encodes, then when the link stops working. A pipe gets the link instead of the code.
    const printed = drawQr(link, style);
    console.log(printed.out);
    // A drawn code carries no address of its own, so the link follows it. In a pipe the first line is the link already.
    if (!printed.note) console.log(link);
    if (expiresAt !== undefined) console.log(expiryLine(expiresAt));
    break;
  }
  case 'login': {
    const { positionals } = parseCommand(command, { args: rest, allowPositionals: true });
    const t = terminal();
    const address = await loginAddress(positionals[0], t).catch((e: Error) => fail(e.message)).finally(() => t.close());
    if (!address) usageError(command, "needs the inbox's full address, which ends with #k= and its key, on its standard input");
    const r = await login(address).catch((e: Error) => fail(e.message));
    console.log(`Saved the key for ${r.url} in ${r.files.join(' and ')}.`);
    break;
  }
  case 'qr': {
    // The code alone, so a wrapper or a script puts it wherever it belongs, and nothing follows that could be reused.
    const { values } = parseCommand(command, { args: rest, options: { style: { type: 'string', default: 'half' }, 'with-key': { type: 'boolean', default: false } } });
    const style = qrStyle(command, values.style);
    console.log(drawQr(shownLink(await signInLink(), values['with-key']), style).out);
    break;
  }
  case 'pin': {
    const { positionals } = parseCommand(command, { args: rest, allowPositionals: true });
    const [sub = 'status', extra] = positionals;
    if (!['status', 'set', 'reset', 'clear'].includes(sub)) usageError(command, `unknown subcommand ${sub}`);
    if (extra !== undefined) usageError(command, `unexpected argument ${extra}`);
    const { url, token } = pinTarget();
    const api = httpPinApi(url, token);
    const s = await api.status().catch((e: Error) => fail(`Could not read the PIN of the inbox on ${url}: ${e.message}`));
    const t = terminal(process.stdin, process.stdout);
    try {
      if (sub === 'status') {
        console.log(s.set ? 'This inbox has a PIN. Each new browser tab types it before it opens the inbox.' : s.neverAsk ? 'This inbox has no PIN, and it does not ask for one. Set one with: your-attention pin set' : 'This inbox has no PIN. Set one with: your-attention pin set');
        // A passkey sits beside the PIN, so the count says what else opens a tab, and says where one comes from.
        const n = s.passkeys ?? 0;
        if (n) console.log(`${n} ${n === 1 ? 'passkey opens' : 'passkeys open'} a tab here too, after the fingerprint or face of the device that holds one. Remove one on the page, below the card list.`);
        if (s.lockedUntil) console.log(`Wrong PINs locked the page until ${new Date(s.lockedUntil).toLocaleTimeString()}. \`your-attention pin reset\` lifts it.`);
      } else if (sub === 'set' || sub === 'reset') {
        if (sub === 'set' && s.set) fail('This inbox has a PIN. Replace it with `your-attention pin reset`, which needs no current PIN.');
        const pin = await choosePin(t);
        if (!pin && sub === 'set') fail('No PIN set.');
        if (pin) await api.set(pin); else await api.clear();
        console.log(pin ? `PIN ${sub === 'set' ? 'set' : 'reset'}. Every open tab types it again.` : 'The PIN is gone, and so are its passkeys and its lockout. The page asks for a new PIN when it opens.');
      } else if (sub === 'clear') {
        await api.clear();
        console.log('The PIN is gone, and every passkey with it. The inbox page opens without one.');
      }
    } catch (e) {
      fail(`The inbox refused: ${(e as Error).message}`);
    } finally {
      t.close();
    }
    break;
  }
  case 'otp': {
    // The owner's keys for one-time codes. The key and the enrollment code are read from the terminal without echo, or
    // one per line from a pipe, so neither goes in argv or the shell history. The opening secret of a hosted inbox is a
    // file only this user reads, and this command never sends it except inside the call that needs it.
    const { values, positionals } = parseCommand(command, { args: rest, allowPositionals: true, options: { allow: { type: 'string', multiple: true } } });
    const [sub = 'list', label, ...sessions] = positionals;
    if (!['list', 'kek', 'enroll', 'allow', 'disallow', 'remove'].includes(sub)) usageError(command, `unknown subcommand ${sub}`);
    if ((sub === 'list' || sub === 'kek') && label) usageError(command, `unexpected argument ${label}: otp ${sub} takes none`);
    if (sub !== 'list' && sub !== 'kek' && !label) usageError(command, `otp ${sub} needs the key's label, such as npm`);
    if ((sub === 'allow' || sub === 'disallow') && !sessions.length) usageError(command, `otp ${sub} needs one session id or more`);
    if (sub !== 'allow' && sub !== 'disallow' && sessions.length) usageError(command, `unexpected argument ${sessions[0]}`);
    const inbox = new Client(pinTarget());
    const allowed = (allow: string[]) => (allow.length ? `Sessions that may ask for it: ${allow.join(', ')}.` : 'No session may ask for it yet. Add one with `your-attention otp allow <label> <session id>`.');
    try {
      if (sub === 'list') {
        const { mode, holder, keys } = await inbox.otpKeys();
        console.log(`Keys kept by ${holder}:`);
        if (!keys.length) console.log('  none. Enroll one with `your-attention otp enroll <label> --allow <session id>`.');
        for (const k of keys) {
          const state = k.legacy ? 'under the Worker-secret scheme this inbox no longer opens: enroll it again' : mode === 'sealed' ? 'sealed under the opening secret your clients hold' : '';
          console.log(`  ${k.label}: enrolled ${new Date(k.enrolledAt).toISOString().slice(0, 16).replace('T', ' ')} UTC, ${k.lastIssuedAt ? `last code issued ${new Date(k.lastIssuedAt).toISOString().slice(0, 19).replace('T', ' ')} UTC` : 'no code issued yet'}${state ? `, ${state}` : ''}. ${allowed(k.allow)}`);
        }
        break;
      }
      if (sub === 'kek') {
        // One opening secret per client. The page asks for the same words, and a client that holds it supplies it for a
        // mint, so the inbox never keeps it.
        const { kek, made } = ensureKek(homeDir());
        console.log(`${OTP_KEK_FILE} ${made ? 'made in' : 'read from'} ${path.join(homeDir(), OTP_KEK_FILE)}. Paste it into the page of each client that should supply it, with \`your-attention tui\` or the page's one-time codes panel. The inbox keeps no copy of it: it seals every key under it and reads it only while it mints one code.\n\n${kek}`);
        break;
      }
      if (sub === 'enroll') {
        // What this inbox takes, read before the person types anything. A hosted inbox seals a key under an opening
        // secret and its key list says so with `mode: sealed`. One deployed before that answers no mode, and it seals a
        // plain key under the Worker secret the opening secret replaced: refusing here costs the person no typing.
        const { mode } = await inbox.otpKeys();
        if (mode !== 'sealed' && (await inbox.inboxKind()) === 'hosted') {
          fail(`The inbox at ${inbox.url} is a hosted inbox deployed before it sealed one-time code keys under an opening secret: its GET /v1/otp/keys answers no mode, so redeploy it before you enroll a key here. Nothing was enrolled.`);
        }
        // A hosted inbox receives the key only under this client's opening secret. That file is read before the
        // questions too, since a machine without it cannot enroll anything.
        const sealed = mode === 'sealed';
        const kek = sealed ? readKek(homeDir()) : undefined;
        if (sealed && !kek) fail(`No opening secret on this computer. Run \`your-attention otp kek\` to make one, or paste the one another client holds with \`your-attention otp kek --from\`; then enroll again. Nothing was enrolled.`);
        const t = terminal();
        let key: string;
        let code: string;
        try {
          t.say(`Enroll the key ${label}. First add the key to your authenticator app, as the service's setup asks, so the app and the inbox give the same codes. Then paste the same key here: the base32 text the service showed, or its otpauth:// address.`);
          key = await t.askHidden('Key (hidden): ');
          code = await t.askHidden('The code your authenticator shows now (hidden): ');
        } finally {
          t.close();
        }
        // Without --allow, enrolling an existing label again keeps the sessions it allowed.
        if (!sealed) {
          const k = await inbox.otpEnroll(label!, { key, code, ...(values.allow ? { allow: values.allow } : {}) });
          console.log(`Enrolled ${k.label}. The inbox checked your code against it. ${allowed(k.allow)}`);
          break;
        }
        // The inbox checks the code again and stores ciphertext it cannot open. A code then needs a client that holds
        // the same secret, with the page open at that mint.
        const bytes = readKey(key);
        const at = Date.now();
        if (!(await verifyTotp(bytes, code.replace(/\s/g, ''), at))) fail(`The code does not match the key at ${new Date(at).toISOString().slice(11, 19)} UTC: check that you copied the whole key, then type the code your authenticator shows now. Nothing was enrolled.`);
        const k = await inbox.otpEnroll(label!, { key: base32Encode(bytes), code, kek, ...(values.allow ? { allow: values.allow } : {}) });
        console.log(`Enrolled ${k.label}. Your code matched it, and the key is sealed under this computer's opening secret, which the inbox reads for one code and never keeps. ${allowed(k.allow)}`);
      } else if (sub === 'allow' || sub === 'disallow') {
        const k = await inbox.otpAllow(label!, sub === 'allow' ? { add: sessions } : { remove: sessions });
        console.log(`${k.label}: ${allowed(k.allow)}`);
      } else {
        await inbox.otpRemove(label!);
        console.log(`Removed ${label}. Remove it from your authenticator app too if nothing else uses it.`);
      }
    } catch (e) {
      fail(`The inbox refused: ${(e as Error).message}`);
    }
    break;
  }

  case 'archive': {
    // The owner clears the cards of the states it names. `held` closes the answers no session will read as cleared, and
    // takes the owner's token, so an agent that coordinates on the person's machine clears them with that credential.
    const { values } = parseCommand(command, { args: rest, options: { states: { type: 'string' } } });
    const states = values.states?.split(',').map((s) => s.trim()).filter(Boolean);
    if (!states?.length) usageError(command, '--states takes a comma-separated list, such as --states held or --states read,closed,held');
    const body = await ownerCall<{ archived?: number }>('/v1/archive', 'POST', { states });
    console.log(`Cleared ${body.archived} card${body.archived === 1 ? '' : 's'}. Search still finds them.`);
    break;
  }
  case 'outbox': {
    // The owner's outbox: what the person sent that no session acknowledged. The owner lists it, forwards an entry to a
    // live agent, or records what became of one, all with the owner's token, so a session never reads another's messages.
    const { values, positionals } = parseCommand(command, { args: rest, allowPositionals: true, options: { to: { type: 'string' }, note: { type: 'string' }, outcome: { type: 'string' }, json: { type: 'boolean', default: false } } });
    const [sub = 'list', id, ...extra] = positionals;
    if (!['list', 'forward', 'handle'].includes(sub)) usageError(command, `unknown subcommand ${sub}: outbox takes list, forward or handle`);
    if (extra.length || (sub === 'list' && id)) usageError(command, `unexpected argument ${extra[0] ?? id}`);
    if (sub !== 'list' && !id) usageError(command, `outbox ${sub} needs the id of the entry, which \`your-attention outbox\` lists`);
    if (sub === 'forward' && !values.to) usageError(command, 'outbox forward needs --to, the agent the entry goes to');
    if (sub === 'handle' && !values.outcome?.trim()) usageError(command, 'outbox handle needs --outcome, what became of the entry');
    if (sub === 'list') {
      const { entries } = await ownerCall<{ entries?: OutboxEntry[] }>('/v1/outbox', 'GET');
      // A proxy or a sign-in portal can answer 200 with a page of its own, which lists no entries.
      const entry = (e: unknown): boolean => !!e && typeof e === 'object' && ['kind', 'id', 'agent', 'title', 'liveness'].every((k) => typeof (e as Record<string, unknown>)[k] === 'string');
      if (!Array.isArray(entries) || !entries.every(entry)) fail('The inbox answered without a list of outbox entries. Check that the address in owner.json is your inbox, with `your-attention status`.');
      if (values.json) { console.log(JSON.stringify(entries, null, 2)); break; }
      if (!entries.length) { console.log('The outbox is empty: a session acknowledged everything you sent.'); break; }
      // Each column is as wide as its widest value, so the titles line up.
      const target = (e: OutboxEntry) => `${e.agent}${e.series ? ` (${e.series})` : ''}`;
      const width = (f: (e: OutboxEntry) => string) => Math.max(...entries.map((e) => f(e).length));
      const [idW, kindW, liveW, targetW] = [width((e) => e.id), width((e) => e.kind), width((e) => e.liveness), width(target)];
      for (const e of entries) console.log(`${e.id.padEnd(idW)}  ${e.kind.padEnd(kindW)}  ${e.liveness.padEnd(liveW)}  ${target(e).padEnd(targetW)}  ${e.title}`);
      break;
    }
    if (sub === 'forward') {
      const copy = await ownerCall<{ id: string; agent: string }>(`/v1/outbox/${encodeURIComponent(id ?? '')}/forward`, 'POST', { to: values.to, ...(values.note ? { note: values.note } : {}) });
      console.log(`Forwarded ${id} to ${copy.agent} as ${copy.id}, and closed ${id} as forwarded.`);
      break;
    }
    await ownerCall(`/v1/outbox/${encodeURIComponent(id ?? '')}/handle`, 'POST', { outcome: values.outcome });
    console.log(`Marked ${id} handled. It moves from Outbox to Sent with your outcome.`);
    break;
  }
  case 'clear':
  case 'reset': {
    parseCommand(command, { args: rest, options: command === 'reset' ? { yes: { type: 'boolean' } } : {} });
    if (command === 'reset' && !rest.includes('--yes')) fail('reset removes every card, answer and file, and cannot be undone. Run `your-attention reset --yes` to confirm, or `your-attention clear` to clear only the cards you dealt with.');
    const { url, owner } = localServer();
    const res = await inboxFetch({ url, token: owner }, `/v1/${command === 'clear' ? 'archive' : 'reset'}`, { method: 'POST', headers: { authorization: `Bearer ${owner}`, 'content-type': 'application/json' }, body: JSON.stringify(command === 'reset' ? { confirm: 'reset' } : {}) }).catch(() => undefined);
    if (!res) fail('No inbox runs on this machine. Start one with `your-attention start`.');
    const body = (await res.json().catch(() => ({}))) as { archived?: number; removed?: number; error?: string };
    if (!res.ok) fail(`The inbox refused: ${body.error ?? res.status}`);
    console.log(command === 'clear' ? `Cleared ${body.archived} cards. Search still finds them.` : `Removed ${body.removed} cards and their answers.`);
    break;
  }
  case 'open': {
    const { values } = parseCommand(command, { args: rest, options: { link: { type: 'boolean', default: false }, qr: { type: 'boolean', default: false }, style: { type: 'string', default: 'half' }, 'with-key': { type: 'boolean', default: false } } });
    const style = qrStyle(command, values.style);
    if (values.qr && !values.link) usageError(command, '--qr draws the code of the link, so it goes with --link');
    if (values['with-key'] && !values.link) usageError(command, '--with-key puts the key in the printed link, so it goes with --link');
    const signIn = await signInLink();
    const { short } = signIn;
    // The browser's launch leaves the key out, since the process list shows a child's arguments; the page uses the
    // key it keeps, or asks for it.
    const own = signIn.own;
    const link = values.link ? shownLink(signIn, values['with-key']) : signIn.link;
    if (values.link) {
      // The code above the link. On a pipe the link is in the message below already, so stderr carries only the reason.
      if (values.qr) {
        const printed = drawQr(link, style);
        if (!printed.note) console.log(`${printed.out}\n`);
      }
      console.log(`Open this link in the browser to sign in. It works once, within 5 minutes:\n${link}`);
      // A Home Screen app has no address bar, so its sign-in page takes the same sign-in as a code.
      if (short) console.log(`Or type this code on the sign-in page: ${short.slice(0, 4)}-${short.slice(4)}`);
      break;
    }
    // This machine opens its own address: a browser on it reaches the inbox at the loopback name even where the
    // computer's `.local` name does not resolve.
    const opener = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
    if (signIn.sealed) console.log(OPEN_SEALED);
    // A server.json written before the file recorded its host cannot say whether the page is a secure context. The
    // command says so, because a secret field is often why the person came. A machine that runs no inbox has no such
    // file, and the page it opened belongs to the inbox it paired with, so the note is for this file alone.
    const written = readServerInfo();
    if (written && written.host === undefined) {
      try {
        if (!selfAddress(new URL(own).hostname)) console.error('The inbox records no host, because it started before that record existed, so the page opens at its network address and cannot seal a secret. Run `your-attention stop` and then `your-attention start`: an inbox bound to every interface then opens a page that can, while one bound to a single interface keeps this address.');
      } catch { /* an address the opener still takes, and no note to give about it */ }
    }
    const byHand = 'Run `your-attention open --link` and open the link it prints.';
    // The opener gets a one-time address on this computer, which leads to `own`: every user can read its arguments.
    const handed = await handOff(own, (address, failed) => execFile(opener, [address], (err) => {
      // explorer ends with status 1 after it opened the address, so there only a failure to start counts.
      if (err && (process.platform !== 'win32' || typeof err.code === 'string')) failed();
    }), { onRefused: () => console.error(REFUSED) });
    if (handed !== 'sent') fail(`${HAND_OFF_ADVICE[handed]} ${byHand}`);
    // Not "your browser": inside WSL, whose the connection is goes unchecked.
    console.log('A browser took the sign-in link.');
    break;
  }
  case 'tui': {
    const { values } = parseCommand(command, { args: rest, options: { mono: { type: 'boolean', default: false }, ascii: { type: 'boolean', default: false } } });
    if ((!process.stdin.isTTY || !process.stdout.isTTY) && !process.env['YOUR_ATTENTION_TUI_SIZE']) fail('your-attention tui needs a terminal for its input and its output.');
    const { runTui } = await import('./tui/app.ts');
    process.exit(await runTui({ env: process.env, io: { input: process.stdin, output: process.stdout }, mono: values.mono, ascii: values.ascii }));
  }
  case 'install': {
    // An agent reads this, so nothing here prompts: every line it needs to run comes out as one command.
    // `--help` takes a harness name. Alone, or before another flag, it asks for this command's help.
    const { values } = parseCommand(command, { args: rest, options: { help: { type: 'string' }, 'from-source': { type: 'string' } } });
    const { HARNESSES, detect, installHelp, installReport, which } = await import('./node/install.ts');
    const pathEnv = process.env['PATH'];
    const facts = {
      found: detect(pathEnv),
      brew: which('brew', pathEnv) !== undefined,
      self: which('your-attention', pathEnv),
      ...(values['from-source'] ? { fromSource: values['from-source'] } : {}),
    };
    if (values.help !== undefined) {
      const lines = installHelp(values.help, facts);
      if (!lines) fail(`Unknown harness: ${values.help}. Known ones: ${HARNESSES.map((h) => h.name).join(', ')}.`);
      console.log(lines.join('\n'));
      break;
    }
    console.log(installReport(facts).join('\n'));
    break;
  }
  case 'discover': {
    const { values } = parseCommand(command, { args: rest, options: { seconds: { type: 'string', default: '3' } } });
    const { discover } = await import('./adapters/mdns.ts');
    const found = await discover(Number(values.seconds) * 1000);
    if (!found.length) console.log('No inbox found on this network.');
    for (const f of found) console.log(`${f.name}\thttp://${f.addresses.find((a) => !a.includes(':')) ?? f.host}:${f.port}\tid=${f.txt['id'] ?? '?'}`);
    break;
  }
  case 'pair': {
    const { values, positionals } = parseCommand(command, { args: rest, allowPositionals: true, options: { name: { type: 'string', default: `${os.userInfo().username}@${os.hostname()}` }, role: { type: 'string', default: 'agent' } } });
    const url = (positionals[0] ?? usageError(command, 'needs the address of the inbox')).replace(/\/$/, '');
    const stop = new AbortController();
    process.once('SIGINT', () => stop.abort());
    // An owner pairing gets a file of its own, so it never replaces the agent pairing the agents on this machine use.
    const file = path.join(homeDir(), values.role === 'owner' ? 'owner.json' : 'client.json');
    // The token and the key go to disk in one write, before the pairing counts as done. An approval that brings no key
    // keeps the one this file already held for the same inbox: a new token does not change the inbox's key.
    const save = (p: { token: string; id?: string; key?: string }): void => {
      let held: string | undefined;
      try {
        const before = JSON.parse(fs.readFileSync(file, 'utf8')) as { url?: unknown; key?: unknown };
        if (typeof before.url === 'string' && before.url.replace(/\/$/, '') === url && isInboxKey(before.key)) held = before.key;
      } catch { /* no pairing yet */ }
      const key = p.key ?? held;
      writePrivate(file, JSON.stringify({ url, token: p.token, id: p.id, ...(key ? { key } : {}) }));
    };
    const p = await pairWithInbox(url, { name: values.name, role: values.role }, { say: (line) => console.log(line), save, signal: stop.signal }).catch((e: Error) => fail(stop.signal.aborted ? 'Stopped before the pairing finished.' : e.message));
    console.log(p.key ? `Paired. The token and the inbox's key are in ${file}.` : `Paired. The token is in ${file}.`);
    if (p.sealed && !p.key) console.log('This inbox is sealed and its approval sent no key, so run `your-attention login` and paste the inbox\'s full address from a device that has it.');
    break;
  }
  case 'post': {
    const { values } = parseCommand(command, { args: rest, options: { agent: { type: 'string' }, title: { type: 'string' }, text: { type: 'string' }, option: { type: 'string', multiple: true }, priority: { type: 'string', default: 'soon' }, wait: { type: 'boolean', default: false } } });
    if (!values.agent || !values.title) usageError(command, 'needs --agent and --title');
    const c = client();
    const options: Option[] | undefined = values.option?.map((label, i) => ({ id: `o${i + 1}`, label }));
    const card = await c.post({ agent: values.agent, title: values.title, text: values.text, options, priority: values.priority as Priority, origin: { harness: 'cli', host: os.hostname(), ...machineOriginOrNone(), cwd: process.cwd() } });
    console.log(card.id);
    if (!values.wait) break;
    const stop = new AbortController();
    await c.stream(values.agent, async (ev) => {
      if (ev.type !== 'answer' || ev.card.id !== card.id) return;
      console.log(`${describeAnswer(ev.card, ev.answer)}${describeBundledGuidance(ev.guidance)}`);
      await c.ack(card.id);
      stop.abort();
    }, stop.signal);
    break;
  }
  case 'ack': {
    // A script that takes an answer out of band, as one reading `watch` does, marks it read with this. Without the ack
    // the card waits in the page's outbox, and the person cannot tell what the agent consumed. It takes every id it is
    // given, because the watcher's own advice names them all on one line.
    const { positionals: ids } = parseCommand(command, { args: rest, allowPositionals: true });
    if (!ids.length) usageError(command, 'needs the id of a card');
    const c = client();
    for (const id of ids) {
      const answer = await c.ack(id).catch((e: Error) => fail(`The inbox refused ${id}: ${e.message}`));
      if (!answer.readAt) fail(`The inbox did not mark ${id} read`);
      console.log(`Card ${id} is read.`);
    }
    break;
  }
  case 'watch': {
    const { values } = parseCommand(command, { args: rest, options: {
      role: { type: 'string', default: 'agent' },
      agent: { type: 'string' },
      type: { type: 'string' },
      'no-card': { type: 'boolean', default: false },
      select: { type: 'string' },
      ack: { type: 'boolean', default: false },
    } });
    if (values.role !== 'agent' && values.role !== 'owner') usageError(command, `--role is agent or owner, not ${values.role}`);
    const owner = values.role === 'owner';
    if (values['no-card'] && values.select !== undefined) fail('Choose --no-card or --select, not both: one leaves the card out, and the other picks the fields to keep.');
    const fields = values.select?.split(',').map((f) => f.trim()).filter(Boolean);
    if (fields?.length === 0) fail('--select takes a comma-separated list of card fields, such as --select=id,title. Without it, each line carries the whole card.');
    const types = values.type?.split(',').map((f) => f.trim()).filter(Boolean);
    if (types?.length === 0) fail(`--type takes a comma-separated list of event types, such as --type=${owner ? 'change,presence' : 'answer,returned'}. Without it, the watcher prints every type.`);
    // Only the token that posted a card may acknowledge its answer, so an owner watcher has nothing it could mark read.
    if (owner && values.ack) fail('--ack marks an answer read for the agent that posted the card, and only that agent\'s token may. An owner watcher can\'t: drop --ack, or watch as the agent with --agent ID.');
    const stop = new AbortController();
    // What a watcher cannot see from its side: printing an answer does not acknowledge it, and its card waits in the
    // person's outbox as unread until something does. Say so when the watch ends, rather than leaving it silent.
    const unacked: string[] = [];
    let said = false;
    const say = (): void => {
      if (said || values.ack || !unacked.length) return;
      said = true;
      // The ids come from the event, not from the printed line: `--no-card` and `--select` leave the card out of that
      // line, so advice naming `<card>` would be advice the reader cannot follow.
      console.error(unackedNotice(unacked));
    };
    const end = (): void => {
      say();
      stop.abort();
      // Closing a socket waits for the far end's answer, which a quiet inbox may never send, and the watch has nothing
      // left to write. So the signal ends the watch on its own, and a stream that returns first ends it sooner.
      setTimeout(() => process.exit(0), 500).unref();
    };
    for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, end);
    // A reader that stops reading, as `watch | head -1` does, ends the watch: it is not an error.
    process.stdout.on('error', (e: NodeJS.ErrnoException) => {
      if (e.code !== 'EPIPE') return;
      say();
      process.exit(0);
    });
    const options = { noCard: values['no-card'], fields };
    if (owner) {
      // The owner token of the inbox this machine runs, or else the owner pairing, as for `login-url`.
      const { checkOwner, watchOwner } = await import('./owner-watch.ts');
      const { ApiError } = await import('./tui/api.ts');
      const target = ownerConfig() ?? fail('This machine runs no inbox and is not paired with one as owner. Pair it as owner with `your-attention pair <url> --role owner`, or start an inbox with `your-attention start`.');
      await checkOwner(target).catch((e: unknown) => {
        if (e instanceof ApiError && e.status === 403) fail(notOwnerAdvice(target.url));
        if (e instanceof ApiError && e.status === 401) fail(`The inbox at ${target.url} refused this machine's owner token. Pair it again with \`your-attention pair ${target.url} --role owner\`.`);
        fail(`The inbox at ${target.url} did not answer: ${(e as Error).message}`);
      });
      console.error(`Watching ${target.url} as the owner${values.agent ? ` for the cards of ${values.agent}` : ', for every card'}, one line of JSON each.`);
      await watchOwner(target, { options, filter: { types, agent: values.agent }, write: (line) => process.stdout.write(`${JSON.stringify(line)}\n`), signal: stop.signal });
      break;
    }
    const c = client();
    const agent = values.agent ?? 'cli:watch';
    console.error(`Watching ${c.url} for the answers to cards posted as ${agent}, one line of JSON each.`);
    await c.stream(agent, async (ev) => {
      if (!keepEvent(ev, { types })) return;
      process.stdout.write(`${JSON.stringify(watchLine(ev, options, Date.now()))}\n`);
      // Only when asked: a watcher that acknowledged every answer would mark read what the agent waiting for it has not seen.
      if (ev.type !== 'answer') return;
      if (!values.ack) {
        unacked.push(ev.card.id);
        return;
      }
      await c.ack(ev.card.id).catch((e: Error) => console.error(`Could not mark card ${ev.card.id} read: ${e.message}`));
    }, stop.signal);
    say();
    // The notice above covers what this process printed. A watcher that was down, or that started after an answer
    // landed, learns the rest from the inbox: the count, and the cards to acknowledge.
    // Every run asks, `--ack` or not: with `--ack` the stream acks what it prints, so anything still unread is an answer
    // that arrived while nothing was listening, which is the case this line exists for.
    const left = await c.unread(agent).catch(() => undefined);
    if (left && left.unread > 0) console.error(`The inbox holds ${left.unread} unread answer${left.unread === 1 ? '' : 's'} for ${agent}: your-attention ack ${left.cards.join(' ')}${left.unread > left.cards.length ? ` (and ${left.unread - left.cards.length} more)` : ''}`);
    break;
  }
  case 'subscribe': {
    const { values } = parseCommand(command, { args: rest, options: { agent: { type: 'string' }, webhook: { type: 'string' }, 'webhook-file': { type: 'string' }, header: { type: 'string', multiple: true }, 'header-file': { type: 'string' } } });
    if (!values.agent) usageError(command, 'needs --agent');
    if ((values.webhook === undefined) === (values['webhook-file'] === undefined)) usageError(command, 'needs one of --webhook and --webhook-file');
    // A secret goes in a file or on stdin: an argument shows in `ps` to every user of this machine, and in the shell history.
    const readText = (file: string, what: string): string => {
      try { return file === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(file, 'utf8'); } catch (e) { return fail(`Could not read the ${what} in ${file === '-' ? 'stdin' : file}: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}.`); }
    };
    const webhook = values.webhook ?? readText(values['webhook-file'] ?? '', 'webhook address').trim();
    const file = values['header-file'];
    const lines = file === undefined ? [] : readText(file, 'headers').split(/\r?\n/).filter((l) => l.trim());
    const headers: Record<string, string> = {};
    for (const [i, h] of [...(values.header ?? []), ...lines].entries()) {
      const at = h.indexOf(':');
      // The line may be a bare token, so the message never quotes it.
      if (at < 0 || !h.slice(0, at).trim()) fail(`Header ${i + 1} has no name: each --header, and each line of --header-file, takes 'NAME: VALUE', such as 'Authorization: Bearer <token>'.`);
      headers[h.slice(0, at).trim()] = h.slice(at + 1).trim();
    }
    // The card names the shell that asked, as an agent's own card names its session, and opens its herdr pane.
    const pane = process.env['HERDR_PANE_ID'];
    const origin = { harness: 'cli', host: os.hostname(), ...machineOriginOrNone(), cwd: process.cwd(), ...(pane ? { herdrPane: pane, ...(await herdrPlace(pane)) } : {}) };
    const r = await client().subscribe(values.agent, { url: webhook, headers }, origin).catch((e: Error) => fail(`The inbox refused the webhook: ${e.message}`));
    console.error(`Asked the inbox to send the answers for ${values.agent} to ${new URL(r.subscription.url).host}. Nothing goes out until you approve the card "${r.card.title}" in the inbox.`);
    console.error('Each call carries x-your-attention-signature, an HMAC-SHA256 of the body keyed with the secret below. The inbox shows it only this once.');
    console.log(JSON.stringify({ id: r.subscription.id, status: r.subscription.status, card: r.card.id, secret: r.secret }));
    break;
  }
  case 'unsubscribe': {
    const { values } = parseCommand(command, { args: rest, options: { agent: { type: 'string' } } });
    if (!values.agent) usageError(command, 'needs --agent');
    const { removed } = await client().unsubscribe(values.agent).catch((e: Error) => fail(`The inbox refused: ${e.message}`));
    console.log(removed ? `Stopped sending the answers for ${values.agent} to its webhook.` : `${values.agent} had no webhook for this token.`);
    break;
  }
  case 'triage': {
    if (rest[0] === 'feedback') {
      const { values } = parseCommand(command, { args: rest.slice(1), options: { verdict: { type: 'string' } } });
      const verdict = values.verdict;
      if (verdict !== undefined && !['any', 'agree', 'disagree', 'partly'].includes(verdict)) usageError(command, `--verdict is any, agree, disagree or partly, not ${verdict}`);
      const target = runningHere() ?? ownerPairing() ?? fail('This machine runs no inbox and is not paired with one as owner. Pair it as owner with `your-attention pair <url> --role owner`, or start an inbox with `your-attention start`.');
      const records = await new Client(target).triageFeedbackRecords(verdict as 'any' | undefined).catch((e: Error) => {
        // An agent pairing reaches the route, and the inbox answers that only the owner exports.
        fail(/: 403 /.test(e.message) ? notOwnerAdvice(target.url) : `The inbox at ${target.url} refused: ${e.message}`);
      });
      for (const r of records) process.stdout.write(`${JSON.stringify(r)}\n`);
      break;
    }
    const triage = await import('./extensions/triage.ts');
    if (rest[0] === 'login') {
      parseCommand(command, { args: rest.slice(1) });
      const opener = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
      await triage.openRouterLogin((u) => { console.log(`Opening ${u}`); execFile(opener, [u]); });
      console.log(`Signed in. The key is in ${triage.OPENROUTER_KEY_FILE()}.`);
      break;
    }
    const { values } = parseCommand(command, { args: rest, options: { 'judge-cmd': { type: 'string' }, 'judge-url': { type: 'string' }, 'judge-model': { type: 'string' }, 'judge-key-env': { type: 'string' }, 'screen-open': { type: 'boolean', default: false }, name: { type: 'string', default: 'triage' } } });
    const { loadExtensionConfig } = await import('./client.ts');
    const config = loadExtensionConfig() ?? fail('No inbox found: start one, or set YOUR_ATTENTION_URL and YOUR_ATTENTION_TOKEN to an extension token.');
    const judge = values['judge-cmd'] ? triage.commandJudge(values['judge-cmd'])
      : values['judge-url'] ? triage.chatJudge({ baseUrl: values['judge-url'], model: values['judge-model'] ?? fail('--judge-model is required with --judge-url'), apiKey: process.env[values['judge-key-env'] ?? ''] ?? '' })
      : triage.defaultJudge(values['judge-model']);
    const stop = new AbortController();
    process.on('SIGTERM', () => stop.abort());
    process.on('SIGINT', () => stop.abort());
    await triage.runTriage({ ...config, judge, name: values.name, screen: values['screen-open'] ? 'open' : 'new' }, stop.signal);
    break;
  }
  case 'pr-watch': {
    const { values } = parseCommand(command, { args: rest, options: { name: { type: 'string', default: 'pr-watch' }, gh: { type: 'string' } } });
    const { loadExtensionConfig } = await import('./client.ts');
    const config = loadExtensionConfig() ?? fail('No inbox found: start one, or set YOUR_ATTENTION_URL and YOUR_ATTENTION_TOKEN to an extension token.');
    const stop = new AbortController();
    process.on('SIGTERM', () => stop.abort());
    process.on('SIGINT', () => stop.abort());
    const { runPrWatch } = await import('./extensions/pr-watch.ts');
    await runPrWatch({ ...config, name: values.name, ...(values.gh ? { gh: [values.gh] } : {}) }, stop.signal);
    break;
  }
  case 'bellwether': {
    const { values } = parseCommand(command, { args: rest, options: { once: { type: 'boolean', default: false } } });
    const target = ownerConfig() ?? fail('This machine runs no inbox and is not paired with one as owner. Pair it as owner with `your-attention pair <url> --role owner`, or start an inbox with `your-attention start`.');
    const { InboxApi, ApiError } = await import('./tui/api.ts');
    const api = new InboxApi(target);
    const bw = await import('./integrations/bellwether/watch.ts');
    const inbox: ReassignInbox = {
      state: () => api.call('GET', '/v1/state'),
      reassign: (id: string, input: { to: string | null; why: string; from: string }) => api.call('POST', `/v1/cards/${encodeURIComponent(id)}/reassign`, input),
    };
    // A pairing as agent reaches the routes, and the inbox answers that only the owner reads the state.
    await inbox.state().catch((e: unknown) => fail(e instanceof ApiError && e.status === 403 ? notOwnerAdvice(target.url) : `The inbox at ${target.url} refused: ${(e as Error).message}`));
    const stop = new AbortController();
    process.on('SIGTERM', () => stop.abort());
    process.on('SIGINT', () => stop.abort());
    if (!values.once) console.error('[bellwether] asking `bellwether ancestry <agent> --json` about each waiting card whose agent is offline');
    await bw.runWatch({ inbox, ancestry: bw.bellwetherAncestry, signal: stop.signal, once: values.once, log: (line) => console.log(line) });
    break;
  }
  case 'service': {
    // The options after the name go to the service as they were typed, without --write.
    // Strict parsing would refuse those options, so this one only answers --help.
    parseCommand(command, { args: rest, strict: false, allowPositionals: true });
    const [name, ...given] = rest;
    const write = given.includes('--write');
    const args = given.filter((a) => a !== '--write');
    if (name !== 'serve' && name !== 'triage' && name !== 'pr-watch' && name !== 'bellwether') usageError(command, name === undefined ? 'needs serve, triage, pr-watch or bellwether' : `the unit runs serve, triage, pr-watch or bellwether, not ${name}`);
    const { serviceFile } = await import('./node/service.ts');
    const unit = serviceFile(name, [name, ...args]);
    if (!write) { console.log(`# ${unit.path}\n${unit.content}\n# then: ${unit.start}`); break; }
    fs.mkdirSync(path.dirname(unit.path), { recursive: true });
    fs.writeFileSync(unit.path, unit.content);
    console.log(`Wrote ${unit.path}. Start it with: ${unit.start}`);
    break;
  }
  case 'bridge': {
    const { values } = parseCommand(command, { args: rest, options: { upstream: { type: 'string' }, port: { type: 'string', default: '4815' }, host: { type: 'string', default: '127.0.0.1' }, mdns: { type: 'boolean', default: false } } });
    const upstream = values.upstream ?? loadConfig()?.url ?? ownerPairing()?.url ?? fail('Give the inbox with --upstream <url>, or pair this machine first.');
    const b = await (await import('./node/links.ts')).bridge({ upstream, port: Number(values.port), host: values.host, mdns: values.mdns });
    console.error(`[bridge] ${b.url} leads to ${upstream}`);
    break;
  }
  case 'offer': {
    const { values, positionals } = parseCommand(command, { args: rest, allowPositionals: true, options: { 'remote-port': { type: 'string', default: '4815' } } });
    if (positionals[0] !== 'ssh') usageError(command, positionals[0] === undefined ? 'needs ssh <host>' : `offers over ssh, not ${positionals[0]}`);
    if (!positionals[1]) usageError(command, 'needs the host to offer the inbox on');
    if (positionals[2] !== undefined) usageError(command, `unexpected argument ${positionals[2]}`);
    const { url } = localServer();
    (await import('./node/links.ts')).offerOverSsh({ host: positionals[1], localPort: Number(new URL(url).port), remotePort: Number(values['remote-port']) });
    break;
  }
  case 'relay': {
    const { values } = parseCommand(command, { args: rest, options: { port: { type: 'string', default: '4900' }, host: { type: 'string', default: '0.0.0.0' }, 'key-env': { type: 'string', default: 'YOUR_ATTENTION_RELAY_KEY' } } });
    const key = process.env[String(values['key-env'])] ?? fail(`The relay needs its key in $${values['key-env']}.`);
    const r = await (await import('./node/links.ts')).relayServer({ port: Number(values.port), host: values.host, key });
    console.error(`[relay] listening on ${r.url}; inboxes are at /i/<inbox id>/`);
    break;
  }
  case 'pi': {
    // pi rejects a flag it does not know, such as --tags, so this launcher takes the flag and hands pi the rest.
    const sep = rest.indexOf('--');
    const own = sep === -1 ? rest : rest.slice(0, sep);
    const piArgs = sep === -1 ? [] : rest.slice(sep + 1);
    const { values } = parseCommand(command, { args: own, options: { tags: { type: 'string' } } });
    const env: NodeJS.ProcessEnv = { ...process.env };
    if (values.tags !== undefined) {
      parseTagsFlag(values.tags);
      env['YOUR_ATTENTION_TAGS'] = values.tags;
    }
    // pi draws in the terminal, so it inherits this one's input, output and errors, and it gets every argument after
    // -- unchanged.
    // Windows runs a `.cmd` only through the shell it belongs to.
    const win = process.platform === 'win32';
    const child = win
      ? spawnSync(process.env['COMSPEC'] ?? 'cmd.exe', ['/d', '/s', '/c', 'pi', ...piArgs], { stdio: 'inherit', env })
      : spawnSync('pi', piArgs, { stdio: 'inherit', env });
    if (child.error) fail(`Could not run pi: ${child.error.message}`);
    process.exit(child.status ?? 1);
  }
  case 'claude-channel':
    parseCommand(command, { args: rest });
    await import('./integrations/claude/channel.ts');
    break;
  case 'claude-hook': {
    const { positionals } = parseCommand(command, { args: rest, allowPositionals: true });
    if (!['ask-pre', 'ask-post', 'ask-cancel', 'turn-end', 'secret-pre', 'secret-post'].includes(positionals[0] ?? '')) usageError(command, positionals[0] === undefined ? 'needs the hook to run' : `unknown hook ${positionals[0]}`);
    if (rest[0] === 'turn-end') await (await import('./integrations/claude/turn-end-hook.ts')).main();
    else if (rest[0] === 'secret-pre' || rest[0] === 'secret-post') await (await import('./integrations/claude/secret-hook.ts')).main(rest[0]);
    else await (await import('./integrations/claude/ask-hook.ts')).main(rest[0] ?? '');
    break;
  }
  case 'opencode-plugin': {
    const { values } = parseCommand(command, { args: rest, options: { write: { type: 'boolean', default: false } } });
    const { pluginFile, pluginSource } = await import('./integrations/opencode/install.ts');
    const file = pluginFile();
    if (!values.write) { console.log(`# ${file}\n${pluginSource()}`); break; }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, pluginSource());
    console.log(`Wrote ${file}. OpenCode loads it at its next start.`);
    break;
  }
  case 'herdr-blocked':
    parseCommand(command, { args: rest });
    await (await import('./integrations/herdr/blocked.ts')).main();
    break;
  case 'telemetry': {
    const { values, positionals } = parseCommand(command, { args: rest, allowPositionals: true, options: { days: { type: 'string' }, invites: { type: 'string' } } });
    const [sub, extra] = positionals;
    if (extra !== undefined) usageError(command, `unexpected argument ${extra}`);
    if (sub !== 'report' && (values.days !== undefined || values.invites !== undefined)) usageError(command, '--days and --invites go with report');
    const days = values.days ?? '30';
    if (sub === 'report') {
      // For the operator of the hosted service. Invite codes stay in the file: the report prints the label beside each one.
      const account = process.env['CLOUDFLARE_ACCOUNT_ID'];
      const token = process.env['CLOUDFLARE_API_TOKEN'];
      if (!account || !token) fail('Set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN, a token with Account Analytics Read.');
      const labels = new Map<string, string>();
      if (values.invites) {
        const { inviteId } = await import('./core/telemetry.ts');
        const lines = fs.readFileSync(values.invites, 'utf8').split(/\r?\n/);
        for (const [i, line] of lines.entries()) {
          const [code, ...label] = line.trim().split(/\s+/);
          if (code && !code.startsWith('#')) labels.set(await inviteId(code), label.join(' ') || `line ${i + 1}`);
        }
      }
      const rows = summarize(await queryUsage(account, token, Number(days)), labels);
      if (!rows.length) { console.log(`No usage reports in the last ${days} days.`); break; }
      const cols = ['invite', 'inboxes', 'days', 'cards', 'answers', 'pairings', 'pages', 'peakAgents', 'peakInstances', 'peakTokens', 'flag'] as const;
      const table = [cols.map(String), ...rows.map((r) => cols.map((c) => String(r[c])))];
      const widths = cols.map((_, i) => Math.max(...table.map((row) => (row[i] ?? '').length)));
      for (const row of table) console.log(row.map((cell, i) => cell.padEnd(widths[i] ?? 0)).join('  ').trimEnd());
      break;
    }
    if (sub === undefined || sub === 'status') {
      const t = await telemetry();
      console.log(describeTelemetry(t));
      if (t.notice) await telemetry({ notified: true });
      break;
    }
    if (sub === 'on' || sub === 'off') {
      const t = await telemetry({ enabled: sub === 'on' });
      console.log(sub === 'on' ? describeTelemetry(t) : 'Usage counts are off. This inbox stops counting and deleted the days not yet sent.');
      break;
    }
    if (sub === 'show') { console.log(JSON.stringify((await telemetry()).next, null, 2)); break; }
    if (sub === 'reset-id') { console.log(`New install id: ${(await telemetry({ resetId: true })).installId}`); break; }
    usageError(command, `unknown subcommand ${sub}`);
  }
  case 'machines': {
    // The machines of machines.jsonl, which `serve` reads when it starts, and the sudoers rule each one needs.
    const [sub = 'list', name, extra] = parseCommand(command, { args: rest, allowPositionals: true }).positionals;
    if (extra !== undefined) usageError(command, `unexpected argument ${extra}`);
    const { loadMachines, MACHINES_FILE } = await import('./node/privileged.ts');
    const { sudoersRule } = await import('./core/privileged.ts');
    const { instanceName } = await import('./secrets/registry.ts');
    const { machines, problems } = loadMachines(homeDir(), instanceName());
    for (const p of problems) console.error(`${p}. A card for that machine is refused.`);
    if (sub === 'list') {
      if (!machines.length) { console.log(`No machine is in ${path.join(homeDir(), MACHINES_FILE)}, so privileged actions run on ${instanceName()} only.`); break; }
      for (const m of machines) console.log(`${m.name}: ssh ${m.user}@${m.host}${m.port ? `:${m.port}` : ''}, sudo by ${m.sudo}, ${m.allow.length} allowed ${m.allow.length === 1 ? 'command' : 'commands'}\n${m.allow.map((a) => `  ${a}`).join('\n')}`);
      break;
    }
    if (sub !== 'sudoers') usageError(command, `unknown subcommand ${sub}`);
    if (!name) usageError(command, 'sudoers needs the name of a machine');
    const m = machines.find((x) => x.name === name) ?? fail(`No machine named ${name} is in ${path.join(homeDir(), MACHINES_FILE)}.`);
    process.stdout.write(sudoersRule(m));
    break;
  }
  case 'secret': {
    const { secretCommand } = await import('./secrets/cli.ts');
    await secretCommand(rest, homeDir());
    break;
  }
  default: {
    if (command === undefined || command === '--help' || command === '-h') { console.log(HELP); break; }
    if (command === '--version') {
      if (rest.length) usageError('version', `unexpected argument ${rest[0]}`);
      console.log(versionLine(nodeBuild()));
      break;
    }
    if (command === 'help') {
      const [name, extra] = rest;
      if (name === undefined) { console.log(HELP); break; }
      const c = commandUsage(name) ?? usageError(command, `unknown command ${name}`);
      if (extra !== undefined) usageError(command, `unexpected argument ${extra}`);
      console.log(commandHelp(c));
      break;
    }
    process.stderr.write(`your-attention: unknown command ${command}\n${HELP}\n`);
    process.exit(2);
  }
}
