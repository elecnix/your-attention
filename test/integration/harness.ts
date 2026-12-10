// Starts a real inbox in a temporary home for one test file.
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { Client } from '../../src/client.ts';
import type { AgentEvent, Card } from '../../src/core/types.ts';
import { serve, type RunningServer, type ServeOptions } from '../../src/node/server.ts';

// Every server a test file opens, so the file's end can name one it left listening. Such a server keeps the process
// alive, and `node --test` prints a file's results only when its process ends, in file order: on three Windows runs one
// file held every later report until the job limit cancelled the run. The integration tier runs with
// --test-force-exit, which ends that process anyway, so this check is what keeps the leak visible. It runs on exit
// rather than in an `after` hook, because the harness registers its hooks before the file does and node runs a file's
// hooks in that order, so an `after` hook here would see every server the file's own hooks have yet to close.
const opened = new Set<net.Server>();
const listen = net.Server.prototype.listen;
net.Server.prototype.listen = function (this: net.Server, ...args: unknown[]) {
  opened.add(this);
  return (listen as (...a: unknown[]) => net.Server).apply(this, args);
} as typeof net.Server.prototype.listen;

process.on('exit', () => {
  const file = path.basename(process.argv[1] ?? 'this test file');
  // Sockets, timers and file handles end with the process, so they are printed, and only a listening server fails.
  process.stderr.write(`${file} ends with these resources active: ${process.getActiveResourcesInfo().join(', ') || 'none'}\n`);
  for (const server of opened) {
    if (!server.listening) continue;
    const at = server.address();
    const where = typeof at === 'string' ? at : at === null ? 'an unknown address' : `${at.address}:${at.port}`;
    process.stderr.write(`${file} left a server listening at ${where}. Close it in the test or hook that opened it.\n`);
    process.exitCode = 1;
  }
});

export interface Harness {
  home: string;
  server: RunningServer;
  agentToken: string;
  /** Call the inbox as the owner, the way the page does. */
  owner(method: string, route: string, body?: unknown): Promise<Response>;
  /** The whole cards and answers, as the inbox stores them. GET /v1/state sends summaries, which a test of a card's content can't read. */
  stored(): Promise<ReturnType<RunningServer['inbox']['state']>>;
  /** One card as the inbox stores it, or undefined when the inbox has none by that id. */
  card(id: string): Promise<Card | undefined>;
  /** Post a card with this machine's agent token, as another session of the machine would. */
  postAsAgent(card: Record<string, unknown>): Promise<Response>;
  /** Receive one agent's events into a list. `stop` ends the stream, and so does stopping the inbox, even after a failed test:
   * a client stream retries a gone inbox forever, so one left open keeps the test process alive. */
  listen(client: Client, agent: string): { events: AgentEvent[]; stop(): void; ended: Promise<void> };
  /** How many streams of this harness are still open: a recorder that a failed wait forgot would show up here. */
  openStreams(): number;
  /** Add a stream's controller to the open set, or remove it. `stop()` aborts every one of them. */
  track(ctl: AbortController, open?: boolean): void;
  stop(): Promise<void>;
}

export async function start(extra: Partial<ServeOptions> = {}): Promise<Harness> {
  const streams = new Set<AbortController>();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'your-attention-'));
  const server = await serve({ port: 0, host: '127.0.0.1', home, mdns: false, watch: false, log: () => {}, telemetry: { url: 'http://127.0.0.1:9/v1/report', blocked: 'a test inbox sends nothing' }, ...extra });
  const h: Harness = {
    home,
    server,
    agentToken: fs.readFileSync(path.join(home, 'agent-token'), 'utf8').trim(),
    owner: (method, route, body) => fetch(`${h.server.url}${route}`, {
      method,
      headers: { authorization: `Bearer ${h.server.ownerToken}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    stored: async () => h.server.inbox.state(),
    card: async (id) => (h.server.inbox.state() as { cards: Card[] }).cards.find((c) => c.id === id),
    postAsAgent: (card) => fetch(`${h.server.url}/v1/cards`, { method: 'POST', headers: { authorization: `Bearer ${h.agentToken}`, 'content-type': 'application/json' }, body: JSON.stringify(card) }),
    openStreams: () => streams.size,
    track(ctl, open = true) { if (open) streams.add(ctl); else streams.delete(ctl); },
    listen(client, agent) {
      const events: AgentEvent[] = [];
      const ctl = new AbortController();
      h.track(ctl);
      const ended = client.stream(agent, (e) => { events.push(e); }, ctl.signal);
      return { events, stop: () => { ctl.abort(); h.track(ctl, false); }, ended };
    },
    async stop() {
      for (const ctl of streams) ctl.abort();
      streams.clear();
      await h.server.close();
      fs.rmSync(home, { recursive: true, force: true });
    },
  };
  return h;
}

/** A card.created extension on its own connection, which answers the hook for one card as triage does. Each turn of the
 * stream gives the next hook call, and `verdict` answers it, so a test reads or returns one card at a time. */
export async function triage(h: Harness, name = 'triage'): Promise<{ verdict(verdict: 'pass' | 'return' | 'hold', reason: string): Promise<void>; verdictOn(card: string, verdict: 'pass' | 'return' | 'hold', reason: string, ms?: number, advice?: string): Promise<void>; close(): void }> {
  const token = fs.readFileSync(path.join(h.home, 'extension-token'), 'utf8').trim();
  const ctl = new AbortController();
  const res = await fetch(`${h.server.url}/v1/extensions/stream?name=${name}&hooks=card.created&policy=fail-open&timeoutMs=120000&screen=new`, { headers: { authorization: `Bearer ${token}` }, signal: ctl.signal });
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = '';
  // One read is in flight at most, and it survives a deadline: a caller that gave up on this read leaves it running, so the
  // chunk it brings still reaches `buf` for the next call. Without that, a timed-out read would take the next frame and throw
  // it away, and a call that arrived just after the deadline would be lost to every later wait.
  let ended: Error | null = null;
  let reading: Promise<void> | null = null;
  const fill = (): Promise<void> => {
    if (!reading) {
      reading = reader.read().then(({ value, done }) => {
        reading = null;
        if (done) ended = new Error('the extension stream ended');
        else buf += dec.decode(value, { stream: true });
      }, (e: unknown) => { reading = null; ended = e instanceof Error ? e : new Error(String(e)); });
    }
    const now = reading;
    return now.then(() => { if (ended) throw ended; });
  };
  // One chunk can carry several frames, so a look at what already arrived comes before a read: reading first leaves the
  // second frame of a chunk in `buf`, and the next call blocks on a socket with nothing more to give. A hook call that
  // arrives goes into `calls`, which outlives a deadline: a wait that gave up leaves the frame it reads where the next
  // call finds it, so a verdict that lands just after a timeout is not lost.
  const calls: { request: string; card: Card }[] = [];
  const pump = (): void => {
    for (let frame = takeFrame(buf); frame; frame = takeFrame(buf)) {
      buf = frame.rest;
      const ev = JSON.parse(frame.data) as { type: string; hook?: string; id?: string; card?: Card };
      if (ev.type === 'hook' && ev.hook === 'card.created') calls.push({ request: ev.id!, card: ev.card! });
    }
  };
  // `waitCall` waits for a call to be queued and never takes it, so a caller that gave up on its deadline leaves the call
  // where the next wait finds it. Taking it is the caller's step, once its own deadline has passed.
  const waitCall = async (ms?: number, what = 'a hook call'): Promise<void> => {
    const loop = (async () => {
      for (;;) {
        pump();
        if (calls.length) return;
        await fill();
      }
    })();
    if (ms === undefined) return loop;
    await within(loop, ms, what);
  };
  const next = async (): Promise<{ request: string; card: Card }> => {
    await waitCall();
    return calls.shift()!;
  };
  const nextBy = async (ms: number, what: string): Promise<{ request: string; card: Card }> => {
    await waitCall(ms, what);
    return calls.shift()!;
  };
  // A pass can carry advice, which the inbox gives the card's agent once the card reaches the person.
  const answer = async (ev: { request: string }, v: string, reason: string, advice?: string): Promise<void> => {
    const r = await fetch(`${h.server.url}/v1/hooks/${ev.request}`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ verdict: v, reason, ...(advice === undefined ? {} : { advice }) }) });
    if (r.status !== 200) throw new Error(`the hook answered ${r.status}`);
  };
  return {
    async verdict(v, reason) { await answer(await next(), v, reason); },
    // The stream can carry calls for cards another test posted, so a caller that names its card answers that call and
    // leaves the others pending: a verdict sent to the wrong card closes a card the test never meant to return.
    // A call for another card can always be pending, so the wait for the one this caller names has a deadline of its own:
    // a card id no hook call carries fails here, rather than waiting on a socket until the runner gives up.
    async verdictOn(card, v, reason, ms = 5000, advice) {
      // Only the call this card carries leaves `calls`: a wait that gave up on its deadline wakes once more when a
      // later frame arrives, and must not spend a call another wait is still to read.
      let live = true;
      const mine = async () => {
        for (;;) {
          pump();
          if (!live) return undefined as never;
          const found = calls.findIndex((c) => c.card.id === card);
          if (found >= 0) return calls.splice(found, 1)[0]!;
          await fill();
        }
      };
      const ev = await within(mine(), ms, `a hook call for card ${card}`, () => { live = false; });
      await answer(ev, v, reason, advice);
    },
    close: () => ctl.abort(),
  };
}

/** A promise, or a rejection once `ms` passes. The timer is cleared when the promise settles, so a wait that answers
 * leaves nothing armed. */
function within<T>(p: Promise<T>, ms: number, what: string, late?: () => void): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { late?.(); reject(new Error(`timed out after ${ms} ms waiting for ${what}`)); }, ms);
  });
  return Promise.race([p, deadline]).finally(() => { if (timer) clearTimeout(timer); });
}

/** One connection and the events it received, in an array nothing else writes. `waitFor` waits on that array alone, so a
 * test that means "on this connection" cannot be satisfied by an event another connection carried. */
export function record(h: Harness, client: Client, agent: string, signal?: AbortSignal): {
  events: AgentEvent[];
  waitFor<T extends AgentEvent['type']>(type: T, ms?: number): Promise<Extract<AgentEvent, { type: T }>>;
  stop(): void;
} {
  const events: AgentEvent[] = [];
  const ctl = new AbortController();
  h.track(ctl);
  const stop = () => { ctl.abort(); h.track(ctl, false); };
  const all = signal ? AbortSignal.any([signal, ctl.signal]) : ctl.signal;
  void client.stream(agent, (e) => { events.push(e); }, all).catch(() => {});
  return {
    events,
    // A wait that fails closes the connection before it reports, so a case whose event never arrives leaves nothing open.
    waitFor: <T extends AgentEvent['type']>(type: T, ms = 5000) =>
      until(() => events.find((e): e is Extract<AgentEvent, { type: T }> => e.type === type), ms, `a ${type} event on this connection`)
        .catch((err: unknown) => { stop(); throw err; }),
    stop,
  };
}

/** One complete server-sent event out of a buffer, and what follows it, or undefined while none has arrived whole. A chunk
 * of a stream can carry several frames, so a reader takes what it holds before it reads again. `data` is undefined for a
 * frame that carries no value, such as a keepalive comment or an empty one, which a reader skips. */
export function takeFrame(buf: string): { data: string; rest: string } | undefined {
  // A keepalive comment or an empty frame carries no event. A reader skips those and looks at the next one, so a chunk
  // that starts with one still yields the event behind it.
  for (;;) {
    const end = buf.indexOf('\n\n');
    if (end < 0) return undefined;
    const line = buf.slice(0, end).split('\n').find((l) => l.startsWith('data: '));
    const data = line === undefined ? '' : line.slice(6);
    const rest = buf.slice(end + 2);
    if (data) return { data, rest };
    buf = rest;
  }
}

/** Wait until `check` returns a value, or fail after `ms`, saying what it waited for. A wait names its condition with
 * `what` when a test's reader would not recognize it from the check alone, and the check's own source stands in when it
 * does, so a bare "timed out" never names nothing. When `what` is a function, the timeout calls it, so it can quote a log
 * that filled while the wait ran. */
export async function until<T>(check: () => T | undefined | Promise<T | undefined>, ms = 5000, what: string | (() => string) = source(check)): Promise<T> {
  const started = Date.now();
  for (;;) {
    const v = await check();
    if (v !== undefined && v !== false) return v;
    const waited = Date.now() - started;
    if (waited > ms) throw new Error(`timed out after ${waited} ms of ${ms} ms waiting for ${typeof what === 'function' ? what() : what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** Resolve with 'still running' after `ms`, and clear the timer as soon as the race is decided, so a wait that answers
 * leaves nothing armed. */
export function orStillRunning<T>(work: Promise<T>, ms: number): Promise<T | 'still running'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const later = new Promise<'still running'>((r) => { timer = setTimeout(() => r('still running'), ms); });
  return Promise.race([work, later]).finally(() => clearTimeout(timer));
}

/** One check's source on one line, short enough for an error message. */
function source(check: () => unknown): string {
  const text = check.toString().replace(/\s+/g, ' ').trim();
  return text.length > 200 ? `${text.slice(0, 200)}…` : text;
}

export const ROOT = path.resolve(import.meta.dirname, '..', '..');

/** Run one Claude Code hook as its own process, as Claude Code runs it, and give its exit code and one captured stream.
 * The inbox lives in the test process, so the spawn must not block. `capture` defaults to stdout, where a PreToolUse
 * deny is written; `stderr` reads a hook that logs, and the other stream is inherited. */
export function runHook(h: Harness, mode: string, input: Record<string, unknown>, opts: { env?: Record<string, string>; capture?: 'stdout' | 'stderr' } = {}): Promise<{ status: number | null; out: string }> {
  const capture = opts.capture ?? 'stdout';
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(ROOT, 'src/cli.ts'), 'claude-hook', mode], {
      env: { ...process.env, YOUR_ATTENTION_HOME: h.home, YOUR_ATTENTION_URL: h.server.url, YOUR_ATTENTION_TOKEN: h.agentToken, ...opts.env },
      stdio: ['pipe', capture === 'stdout' ? 'pipe' : 'ignore', capture === 'stderr' ? 'pipe' : 'inherit'],
    });
    let out = '';
    const stream = capture === 'stdout' ? child.stdout! : child.stderr!;
    stream.on('data', (d) => { out += String(d); });
    // A spawn that fails, such as EAGAIN on a loaded box, rejects this test instead of throwing out of the whole file.
    child.on('error', reject);
    // A hook can exit before it reads stdin, which closes the pipe; this keeps that write from throwing out of the test.
    child.stdin!.on('error', () => {});
    // `close` follows the exit and the closed stdio streams, so the last chunk of a hook's output is in `out`.
    child.on('close', (status) => resolve({ status, out }));
    child.stdin!.end(JSON.stringify(input));
  });
}

/** Stop a process this test spawned, and remove its home once the process has let go of the files in it. A Windows
 * process holds its SQLite file until it exits, so a delete right after the kill fails with EBUSY. */
export async function stopAndRemove(child: ChildProcess, home: string): Promise<void> {
  const exited = new Promise<void>((r) => { if (child.exitCode !== null || child.signalCode !== null) r(); else child.once('exit', () => r()); });
  // The timer goes when the exit comes: a timer left behind holds the run's event loop, and the suite would linger.
  const wait = (ms: number): Promise<boolean> => new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    void exited.then(() => { clearTimeout(timer); resolve(true); });
  });
  child.kill();
  // A process that ignores the first signal, or never reaches its handlers, would otherwise hold the run for good: the
  // kill that cannot be caught follows, and the home goes once that process has let go of it.
  if (!(await wait(2000))) child.kill('SIGKILL');
  await wait(5000);
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

/** The last of what a process printed, for the error of a start that failed. */
function tail(lines: string[], limit = 2000): string {
  const text = lines.join('').trim();
  return text ? (text.length > limit ? `…${text.slice(-limit)}` : text) : '(nothing)';
}

/** Call one route of a test inbox as the token's owner or agent. */
export function callAt(url: string, token: string, method: string, route: string, body?: unknown): Promise<Response> {
  // A body is sent whenever one is given: `0`, `''`, `false` and `null` are bodies a route may want, not absences.
  return fetch(`${url}${route}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}

export interface CliServer {
  home: string;
  url: string;
  /** The environment a CLI run in this home needs, so the command talks to this inbox. */
  env: NodeJS.ProcessEnv;
  /** A file the inbox wrote in its home, trimmed. */
  read(file: string): string;
  call(token: string, method: string, route: string, body?: unknown): Promise<Response>;
  close(): Promise<void>;
}

export const CLI_ARGS = [path.join(ROOT, 'src', 'cli.ts')];

/** Run the CLI once to its end in `env`, and give its exit code with what it printed. A failure resolves too, so a test
 * asserts on the code. */
export function runCli(env: NodeJS.ProcessEnv, ...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return promisify(execFile)(process.execPath, ['--disable-warning=ExperimentalWarning', ...CLI_ARGS, ...args], { env, encoding: 'utf8' })
    .then((r) => ({ code: 0, ...r }), (e: { code: number; stdout: string; stderr: string }) => e);
}

/** Run the CLI with this text on stdin, as a pipe answers its questions. A child that fails to start resolves with the
 * reason in `stderr`, so one test fails rather than the whole file. */
export function runCliWithInput(env: NodeJS.ProcessEnv, input: string, ...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', ...CLI_ARGS, ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.on('error', (e) => resolve({ code: 1, stdout, stderr: `${stderr}the CLI did not start: ${e.message}` }));
    child.stdout.on('data', (c: Buffer) => { stdout += c.toString(); });
    child.stderr.on('data', (c: Buffer) => { stderr += c.toString(); });
    child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

/** How long a spawned inbox gets to write its address, and why. Decide it here, once, so every test that starts a
 * server shares one rule: a CI runner is shared and slower to start an inbox, and a laptop keeps the tight wait so a
 * real hang is reported in seconds. A test that exercises a deadline of its own passes `startMs`, which wins. */
export function startDeadline(startMs?: number, env: NodeJS.ProcessEnv = process.env): { ms: number; why: string } {
  if (startMs !== undefined) return { ms: startMs, why: 'the test asked for this deadline with startMs' };
  const ci = env['CI'];
  // The variable is set to something other than the strings a run uses to say it is not one.
  if (ci !== undefined && ci !== '' && ci !== '0' && ci !== 'false') {
    return { ms: 60_000, why: `CI is set to ${JSON.stringify(ci)}, and a shared runner starts an inbox more slowly than a laptop` };
  }
  return { ms: 5000, why: 'no CI is set, so this is the wait a laptop gets, and a real hang is reported in seconds' };
}

/** Start `your-attention serve` as its own process whose inbox lives in `env.YOUR_ATTENTION_HOME`, and wait for the
 * address it writes. Both a process that ends first and a start that misses its deadline fail with a message that says
 * what happened, and a missed deadline stops the child and removes `home` before it throws, so neither is left behind. */
export async function startServe(env: NodeJS.ProcessEnv, home: string, opts: { output?: string[]; startMs?: number; stdin?: 'ignore' | 'pipe'; host?: string } = {}): Promise<{ child: ChildProcess; url: string; ms: number }> {
  const yaHome = String(env['YOUR_ATTENTION_HOME']);
  const file = path.join(yaHome, 'server.json');
  const { ms, why } = startDeadline(opts.startMs, env);
  const serve: ChildProcess = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', ...CLI_ARGS, 'serve', '--port', '0', '--host', opts.host ?? '127.0.0.1', '--no-mdns'], { env, stdio: [opts.stdin ?? 'ignore', 'pipe', 'pipe'] });
  // Everything the inbox prints is kept, because a start that fails has to say why. A test that searches what the inbox
  // printed, such as for a leaked secret, collects the same lines in its own list, whole.
  const printed: string[] = [];
  const sink = opts.output ?? printed;
  for (const s of [serve.stdout, serve.stderr]) s?.on('data', (b: Buffer) => {
    sink.push(b.toString('utf8'));
    // Only the tail reaches an error message, so the copy kept for one holds the tail too.
    if (sink === printed && printed.length > 400) printed.splice(0, printed.length - 400);
  });
  // Right after the spawn: a failed spawn emits `error` on the next tick, which would otherwise kill the test process
  // before the cleanup below exists. The same event, and the exit, are what tells a slow start from one that ended.
  let ended: string | undefined;
  serve.on('error', (e: Error) => { ended ??= `the process did not start: ${e.message}`; });
  serve.on('close', (code, signal) => { ended ??= signal ? `signal ${signal}` : `code ${code}`; });
  let url = '';
  // The error a start throws when the process ends first, which is the one message a wait must not rewrite.
  let exited: Error | undefined;
  try {
    // A server that fails to boot leaves no address, and this waits for one. Either way the child and its home must go,
    // or a failed start leaks both for the rest of the run.
    ({ url } = await until(() => {
      // A process that has ended never writes the file, so waiting out the deadline would only hide what it said.
      if (ended) throw (exited ??= new Error(`your-attention serve exited with ${ended} before it wrote ${file}. It printed: ${tail(sink)}`));
      if (!fs.existsSync(file)) return undefined;
      // The server writes the file by a rename, so a reader sees it whole or not at all. A read that fails anyway is a
      // fact about that moment, and the next poll reads the file again.
      try {
        return JSON.parse(fs.readFileSync(file, 'utf8')) as { url: string };
      } catch {
        return undefined;
      }
    }, ms, `an inbox that writes ${file}`));
  } catch (e) {
    // What the home holds says which step the inbox reached: a token file is a store and a token made, a .tmp file is a
    // write that never landed. A process that ended during the last poll reports its code here, not one rewritten wait.
    const left = fs.existsSync(yaHome) ? fs.readdirSync(yaHome).sort() : undefined;
    const homeSays = left === undefined ? `The inbox's home ${yaHome} does not exist` : left.length ? `Its home holds: ${left.join(', ')}` : 'Its home holds nothing';
    const state = ended ? `it ended with ${ended}` : `it is still running as pid ${serve.pid}`;
    await stopAndRemove(serve, home);
    if (e === exited) throw e;
    throw new Error(`your-attention serve wrote no ${file} in ${ms} ms (${why}), and ${state}. ${homeSays}. It printed: ${tail(sink)}`, { cause: e });
  }
  return { child: serve, url, ms };
}

/** Start `your-attention serve` as its own process in a temporary home, which is what tests of the CLI itself need.
 * `setup` runs in that home before the inbox starts, for state the inbox reads once at start, such as its secret sources;
 * it may await, and a setup that only writes a file returns nothing. `startMs` overrides the deadline that
 * `startDeadline` decides, for a test that exercises one. */
export async function serveForTest(prefix = 'ya-cli-', setup?: (env: NodeJS.ProcessEnv, yaHome: string) => void | Promise<void>, opts: { output?: string[]; startMs?: number } = {}): Promise<CliServer> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const yaHome = path.join(home, '.your-attention');
  const env = { ...process.env, HOME: home, USERPROFILE: home, YOUR_ATTENTION_HOME: yaHome };
  // The environment wins over every file, so a developer's own variables would send these commands at their real inbox
  // instead of the one this test started.
  delete (env as Record<string, string | undefined>)['YOUR_ATTENTION_URL'];
  delete (env as Record<string, string | undefined>)['YOUR_ATTENTION_TOKEN'];
  // A test inbox takes its place from the home it is given, never from the herdr session that runs the tests: a card
  // posted here must not ask herdr about the developer's own pane.
  for (const k of Object.keys(env)) if (k.startsWith('HERDR_')) delete (env as Record<string, string | undefined>)[k];
  if (setup) {
    try { await setup(env, yaHome); } catch (e) { fs.rmSync(home, { recursive: true, force: true }); throw e; }
  }
  const { child: serve, url } = await startServe(env, home, opts);
  return {
    home,
    url,
    env,
    read: (f) => fs.readFileSync(path.join(yaHome, f), 'utf8').trim(),
    call: (token, method, route, body) => callAt(url, token, method, route, body),
    close: () => stopAndRemove(serve, home),
  };
}
