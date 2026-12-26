// The HTTP protocol, with fetch Request and Response only, so the same handler
// runs on Node, Bun, Deno and Workers. SPEC.md lists each route.
import { carrierFingerprint } from './carrier-enroll.ts';
import { randomId, sha256 } from './crypto.ts';
import { shortHostName } from './spawners.ts';
import { fileLinkPaths, folderFilePath } from './file-links.ts';
import { parseSessionLink } from './session-link.ts';
import type { FailurePolicy, HookName, ScreenMode, Verdict } from './hooks.ts';
import { attachmentType } from './attachments.ts';
import { seriesOf } from './series.ts';
import { Inbox, InboxError, MAX_ATTACHMENT_BYTES, publicCard, publicPresence, type Caller, type PushInput, type SearchFilters } from './inbox.ts';
import { UNLOCK_HEADER, UNLOCK_IDLE_MS, pinKeyError, validKey, type PinKey } from './pin.ts';
import { PasskeyError, type Registration } from './passkey.ts';
import { INBOX_KEY_ERROR, KeyNeeded, parseInboxKey } from './store-seal.ts';
import type { Source } from './telemetry.ts';
import type { AgentEvent, AnchoredComment, Card, CloseKind, Delivery, GuidanceEdit, NewCard, PriorityLevel, PullRequest, Role, Settings, Token } from './types.ts';
import { PROTOCOL_VERSION } from './types.ts';

export const COOKIE = 'ya_token';
/** Cookie-authenticated writes must carry this header, which a cross-site form cannot set. */
export const CSRF_HEADER = 'x-your-attention';
/** Marks a reply the message store must not keep, such as one with a secret the inbox returns once. */
const ONCE_HEADER = 'x-your-attention-once';
/** A client-chosen id that makes a write idempotent across links and retries. */
export const MESSAGE_HEADER = 'x-message-id';

/** The origin an agent connection reports in its address, as the JSON a client sends: `harness`, `session`, `name`,
 * `host` and `herdrPane`. Anything that is not JSON is no origin, and the connection still opens. */
export function originParam(url: URL): unknown {
  const raw = url.searchParams.get('origin');
  if (!raw) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}
/** The filters a `GET /v1/search` or `GET /v1/cards` address carries: a state, tags, an agent, a time window as epoch
 * milliseconds or ISO dates, a linked card id or URL, a result limit and a cursor. */
export function filtersFrom(url: URL): SearchFilters {
  const p = url.searchParams;
  const time = (name: 'since' | 'before'): number | undefined => {
    const raw = p.get(name);
    if (raw === null || raw === '') return undefined;
    const value = /^\d+$/.test(raw) ? Number(raw) : Date.parse(raw);
    if (!Number.isSafeInteger(value)) throw new InboxError(400, `${name} must be epoch milliseconds or an ISO date`);
    return value;
  };
  const state = p.get('state');
  const agent = p.get('agent');
  const links = p.get('links');
  const feedback = p.get('triage_feedback');
  const cursor = p.get('cursor');
  const limit = p.get('limit');
  const since = time('since');
  const before = time('before');
  const tags = p.getAll('tags').flatMap((t) => t.split(',')).map((t) => t.trim()).filter(Boolean);
  return {
    ...(p.get('answered') === '1' ? { answered: true } : {}),
    ...(p.get('waiting') === '1' ? { waiting: true } : {}),
    ...(state ? { state: state as SearchFilters['state'] } : {}),
    ...(tags.length ? { tags } : {}),
    ...(agent ? { agent } : {}),
    ...(since === undefined ? {} : { since }),
    ...(before === undefined ? {} : { before }),
    ...(links ? { links } : {}),
    ...(feedback ? { triageFeedback: feedback as SearchFilters['triageFeedback'] } : {}),
    ...(limit === null || limit === '' ? {} : { limit: Number(limit) }),
    ...(cursor ? { cursor } : {}),
  };
}
/** Whether a search or cards request asks for the paged reply. A client from before the paged reply maps over the
 * plain array it used to get, so the old answer stays for every request that names none of these parameters. The
 * `format` marker exists because a plain word search and the old client's request are otherwise identical. */
export function wantsPage(url: URL): boolean {
  return url.searchParams.get('format') === 'page' || ['cursor', 'state', 'waiting', 'tags', 'agent', 'since', 'before', 'links', 'triage_feedback'].some((name) => url.searchParams.has(name));
}
/** File types the page shows in place. Any other file is served as a download. */
const INLINE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'application/pdf', 'text/plain', 'text/markdown', 'text/csv', 'application/json', 'text/html']);
/** The type of a local file, by its extension. Text that a browser would download, such as Markdown and CSV, shows as plain text. */
const LOCAL_TYPES: Record<string, string> = {
  html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8', txt: 'text/plain; charset=utf-8', log: 'text/plain; charset=utf-8',
  md: 'text/plain; charset=utf-8', markdown: 'text/plain; charset=utf-8', csv: 'text/plain; charset=utf-8', json: 'application/json; charset=utf-8',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', pdf: 'application/pdf',
  css: 'text/css; charset=utf-8', woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf',
};
/** The policy of a served file. A folder ticket's page also draws the images and fonts it embeds, and the files of its folder. */
const FILE_POLICY = "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'";
const FOLDER_POLICY = "default-src 'none'; img-src 'self' data: blob:; font-src 'self' data: blob:; style-src 'self' 'unsafe-inline'";

/** The headers of a served file, shown in place or downloaded. Nothing served this way runs scripts. */
function fileHeaders(type: string, inline: boolean, name: string, cache: string, policy = FILE_POLICY): Record<string, string> {
  return {
    'content-type': type,
    'content-disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(name)}`,
    // Browsers refuse to show a PDF in a sandboxed document, so a PDF gets the other limits without sandbox.
    'content-security-policy': `${type === 'application/pdf' ? '' : 'sandbox; '}${policy}`,
    'x-content-type-options': 'nosniff',
    'cache-control': cache,
  };
}

/** A folder ticket: the address of a file a card names, and with an HTML file, the files in its folder and below it. */
interface FolderTicket {
  card: string;
  /** The path the card names, and its last segment, which the address ends with. */
  file: string;
  name: string;
  /** The folder of an HTML file. A ticket for any other file opens that file only. */
  folder?: string;
  /** The token that asked for the ticket, whether the PIN gates it, and the unlock it asked under. */
  token: string;
  gated: boolean;
  unlock?: string;
}

/** The seal of a hosted inbox: whether it is sealed and has its key in memory, and the two routes that change that.
 * Your own inbox has none, and reads as not sealed. */
export interface SealControl {
  status(): { sealed: boolean; locked: boolean };
  /** Seal every stored value under the key, and false when the inbox is sealed already, as when another seal that
   * overlapped this one finished first. */
  seal(key: Uint8Array<ArrayBuffer>): Promise<boolean>;
  /** Open the inbox with its key, and false when the key is not this inbox's. */
  open(key: Uint8Array<ArrayBuffer>): Promise<boolean>;
}

/** The answer to a route that needs content on an inbox that has no key in memory. */
const keyNeeded = (): Response => new Response(JSON.stringify({ need: 'key', error: 'this inbox is locked: open it with its key at POST /v1/key/open' }), { status: 428, headers: { 'content-type': 'application/json' } });

export interface HandlerOptions {
  /** The seal of a hosted inbox, which adds POST /v1/key and POST /v1/key/open, and answers 428 while it is locked. */
  seal?: SealControl;
  /** Opens the session a card came from, such as a herdr pane. Without it, the inbox asks the spawner of the card's machine. */
  openOrigin?: (card: Card) => Promise<void>;
  /** Focuses the session a session link in a card points at, such as another agent's herdr tab. Without it, the inbox
   * asks the spawner of the card's machine. */
  focusSession?: (href: string) => Promise<void>;
  /** Milliseconds between keep-alive lines on a stream. */
  heartbeatMs?: number;
  /** Whether to serve the event stream, agent streams and long-polls. A platform that bills for open requests turns them off and serves WebSockets only. */
  streams?: boolean;
  /** Where a device on the same network reaches this inbox, such as http://my-computer.local:4815. */
  networkAddresses?: () => string[];
  /** Where this build sends usage counts, and why it sends none, such as DO_NOT_TRACK. Without it, GET /v1/telemetry answers 404. */
  telemetry?: { source: Source; destination: string; blocked?: () => string | undefined };
  /** The files of this machine, which your own inbox serves for a card's file: links. `host` is this machine's name, as
   * a client puts it in a card's origin. A build with no file system has none, and GET /v1/cards/<id>/file answers 404. */
  localFiles?: { host: string; file(path: string, folder?: string): Promise<{ size: number; read(): Promise<Uint8Array<ArrayBuffer>> } | undefined> };
  /** Where a request that failed inside the inbox leaves its cause, one line of JSON. The default is the console. */
  log?: (line: string) => void;
  /** Whether that line carries the text of the error. Set it only where the log goes to the inbox's own owner. Without it
   * the line carries the length and the hash of the message, since a message can quote a card. */
  logMessages?: boolean;
}

/** The largest body each kind of route reads. A card post carries its files as data: URLs. */
const BODY_LIMIT = { open: 4096, card: 16_000_000, other: 1_000_000 };
const KEY_HELP = 'key must be the PIN derived with PBKDF2-SHA256 and the salt and iterations from GET /v1/pin, 32 bytes in lowercase hex';

const json = (data: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers } });

/** Read a JSON body of at most `max` bytes. A body that says or turns out to be larger is refused before it is all in memory. */
async function readJson<T>(req: Request, max = BODY_LIMIT.other): Promise<T> {
  const tooLarge = (): InboxError => new InboxError(413, `body over ${max} bytes`);
  if (Number(req.headers.get('content-length') ?? 0) > max) throw tooLarge();
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (req.body) {
    const reader = req.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) { await reader.cancel(); throw tooLarge(); }
      chunks.push(value);
    }
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) { bytes.set(c, at); at += c.byteLength; }
  const text = new TextDecoder().decode(bytes);
  try {
    return (text ? JSON.parse(text) : {}) as T;
  } catch {
    throw new InboxError(400, 'body is not JSON');
  }
}

function cookie(req: Request, name: string): string | undefined {
  for (const part of (req.headers.get('cookie') ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return undefined;
}

/** A server-sent event stream that calls `stop` when the client goes away. `end` closes it from the inbox side. */
function eventStream(start: (send: (event: string, data: unknown) => void, end: () => void) => () => void, heartbeatMs: number): Response {
  let stop = (): void => {};
  let beat: ReturnType<typeof setInterval> | undefined;
  const enc = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (event: string, data: unknown): void => {
        try {
          controller.enqueue(enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
        } catch {
          stop();
        }
      };
      const end = (): void => {
        if (beat !== undefined) clearInterval(beat);
        stop();
        try { controller.close(); } catch {}
      };
      stop = start(send, end);
      beat = setInterval(() => send('beat', { type: 'beat', at: Date.now() }), heartbeatMs);
    },
    cancel() {
      if (beat !== undefined) clearInterval(beat);
      stop();
    },
  });
  return new Response(body, { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' } });
}

/** The log line of a request that failed inside the inbox: what threw, and where. It leaves out every id, ticket and
 * file name of the address. `full` puts the message in it, and otherwise only its length and the start of its SHA-256. */
async function failureLine(ref: string, req: Request, e: unknown, full: boolean): Promise<string> {
  const [, a = '', b, c] = new URL(req.url).pathname.split('/').filter(Boolean);
  const route = `/v1/${a}${b === undefined ? '' : '/:id'}${a === 'cards' && c !== undefined ? `/${c}` : ''}`;
  const error = e instanceof Error ? e : undefined;
  const message = error ? error.message : String(e);
  // A stack starts with the message, so the frames are what follows it. A stack that does not hold the message as it is
  // now may hold an older one, so none of it is read.
  const stack = error?.stack ?? '';
  const found = stack.indexOf(message);
  const end = message ? found + message.length : 0;
  const after = found >= 0 && (!message || end === stack.length || stack[end] === '\n') ? stack.slice(end) : '';
  const frames = after.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('at ')).slice(0, 8);
  const said = full ? { message } : { messageLength: message.length, messageHash: (await sha256(message)).slice(0, 8) };
  return JSON.stringify({ event: 'request-failed', ref, method: req.method, route, name: error?.name ?? typeof e, ...said, at: frames.join(' | ') });
}

export function createHandler(inbox: Inbox, options: HandlerOptions = {}): (req: Request) => Promise<Response> {
  const heartbeatMs = options.heartbeatMs ?? 2000;
  /** Whether this inbox serves the files a card names: it has a file system, and the card came from this machine. */
  const servesFiles = (card: Card): boolean => {
    const host = card.origin?.host;
    return !!options.localFiles && typeof host === 'string' && shortHostName(host) === shortHostName(options.localFiles.host);
  };
  /** The folder tickets the inbox gave out. A ticket in memory ends when the inbox stops, and the page asks for a new one. */
  const tickets = new Map<string, FolderTicket>();

  /** Whether the card's text or recommendation contains a file: address whose decoded path is `path`. */
  const names = (card: Card, path: string): boolean => [card.text, card.recommendation].some((t) => fileLinkPaths(t ?? '').includes(path));

  /** Whether a ticket still opens files: its card is in the inbox, not cleared, and still names the file, its token is not
   * signed out, and with a PIN, the unlock it was asked under is live. A ticket from before the PIN has no unlock, so it ends. */
  function ticketLive(t: FolderTicket): boolean {
    let card: Card;
    try {
      card = inbox.getCard(t.card);
    } catch {
      return false;
    }
    if (card.archivedAt || !names(card, t.file) || !inbox.hasToken(t.token)) return false;
    return !t.gated || !inbox.pin.isSet() || inbox.pin.live(t.unlock);
  }

  /** The folder ticket for a file the card names, the one this caller already has or a new one. */
  function folderTicket(card: string, file: string, me: Caller, gate: { gated: boolean; unlock?: string }): FolderTicket & { id: string } {
    for (const [id, t] of tickets) if (!ticketLive(t)) tickets.delete(id);
    for (const [id, t] of tickets) {
      if (t.card === card && t.file === file && t.token === me.token && t.gated === gate.gated && t.unlock === gate.unlock) return { ...t, id };
    }
    const name = file.split('/').pop() ?? '';
    const folder = /\.html?$/i.test(name) ? file.slice(0, file.length - name.length - 1) || '/' : undefined;
    const t: FolderTicket = { card, file, name, folder, token: me.token, gated: gate.gated, unlock: gate.unlock };
    const id = randomId(24);
    tickets.set(id, t);
    return { ...t, id };
  }

  /** GET /v1/files/<ticket>/<path>: the file a ticket opens. The ticket is the credential, since a sandboxed page has an
   * opaque origin and loads its images and fonts without the cookie. */
  async function ticketFile(pathname: string): Promise<Response> {
    const local = options.localFiles;
    if (!local) return json({ error: 'this inbox serves no local files' }, 404);
    const [id = '', ...segments] = pathname.split('/').slice(3);
    const t = tickets.get(id);
    if (!t || !ticketLive(t)) {
      tickets.delete(id);
      throw new InboxError(403, 'this file link has ended: open the file again from its card');
    }
    const rest = segments.join('/');
    let named: string | undefined;
    try {
      named = decodeURIComponent(rest);
    } catch {}
    // The file the card names opens by its own path. Every other file must be in the folder of an HTML file.
    const path = named === t.name ? t.file : t.folder !== undefined ? folderFilePath(t.folder, rest) : undefined;
    if (path === undefined) throw new InboxError(403, t.folder === undefined ? 'this link opens one file only' : 'this address leaves the folder of the file the card names');
    const file = await local.file(path, path === t.file ? undefined : t.folder);
    if (!file) throw new InboxError(404, 'no such file');
    if (file.size > MAX_ATTACHMENT_BYTES) throw new InboxError(413, `the file is ${file.size} bytes, over the limit of ${MAX_ATTACHMENT_BYTES}`);
    const bytes = await file.read();
    // A file can grow between the size check and the read.
    if (bytes.byteLength > MAX_ATTACHMENT_BYTES) throw new InboxError(413, `the file is over the limit of ${MAX_ATTACHMENT_BYTES} bytes`);
    const base = path.split('/').pop() ?? '';
    const type = LOCAL_TYPES[/\.([^.]+)$/.exec(base)?.[1]?.toLowerCase() ?? ''];
    const headers = fileHeaders(type ?? 'application/octet-stream', !!type, base, 'no-store', FOLDER_POLICY);
    // The address carries the ticket, so a link the page follows must not send it on.
    headers['referrer-policy'] = 'no-referrer';
    // A font loads in CORS mode, and the page's opaque origin is never the inbox's.
    if (type?.startsWith('font/')) headers['access-control-allow-origin'] = '*';
    return new Response(bytes, { headers });
  }

  /** The file a card names at `name`, or the refusal. The agent that posted the card chose what it exposes: the inbox
   * serves a file only when the card came from this machine and its text or recommendation names that exact path. */
  async function cardFile(card: Card, name: string): Promise<{ size: number; read(): Promise<Uint8Array<ArrayBuffer>> }> {
    const local = options.localFiles;
    if (!local) throw new InboxError(404, 'this inbox serves no local files');
    if (!servesFiles(card)) throw new InboxError(403, 'this card came from another machine');
    if (!names(card, name)) throw new InboxError(403, 'the card does not name this file');
    const file = await local.file(name);
    if (!file) throw new InboxError(404, 'no such file');
    if (file.size > MAX_ATTACHMENT_BYTES) throw new InboxError(413, `the file is ${file.size} bytes, over the limit of ${MAX_ATTACHMENT_BYTES}`);
    return file;
  }

  async function caller(req: Request): Promise<{ token: Token; viaCookie: boolean } | undefined> {
    const auth = req.headers.get('authorization');
    if (auth?.startsWith('Bearer ')) {
      const token = await inbox.authenticate(auth.slice(7).trim());
      return token ? { token, viaCookie: false } : undefined;
    }
    const token = await inbox.authenticate(cookie(req, COOKIE));
    return token ? { token, viaCookie: true } : undefined;
  }

  async function route(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (req.method === 'GET' && url.pathname.startsWith('/v1/files/')) return ticketFile(url.pathname);
    const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    if (parts[0] !== 'v1') return json({ error: 'not found' }, 404);
    const [, a, b, c] = parts;
    const method = req.method;

    // The image a card the person sent carries: its ticket is the credential, and its clock is the expiry, so a session
    // fetches it without the owner's token and keeps no lasting address to it.
    if (method === 'GET' && a === 'send-images' && b && c) {
      const { file, bytes } = await inbox.sentImage(b, c, url.searchParams.get('ticket'));
      const type = attachmentType(file);
      const headers = fileHeaders(INLINE_TYPES.has(type) ? type : 'application/octet-stream', INLINE_TYPES.has(type), file.name, 'no-store');
      // The address carries the ticket, so a link the page follows must not send it on.
      headers['referrer-policy'] = 'no-referrer';
      return new Response(bytes, { headers });
    }

    // Routes open to any client on the network.
    // `checks` says what the inbox checks itself. A posting client checks the rest before it posts.
    if (method === 'GET' && a === 'info') return json({ name: 'your-attention', ...inbox.build, kind: inbox.kind, protocol: PROTOCOL_VERSION, id: inbox.id(), pair: '/v1/pair', checks: inbox.checks(), ...(options.seal?.status() ?? { sealed: false, locked: false }) });
    if (method === 'POST' && a === 'pair' && !b) {
      if (inbox.storageFull()) return json({ error: 'this inbox is full' }, 507);
      const body = await readJson<{ name?: string; role?: Role; hosts?: unknown; machines?: unknown; publicKey?: unknown; carrierKey?: unknown }>(req, BODY_LIMIT.open);
      // requestPairing checks the key. Only its fingerprint, for the card, needs a hash, which is asynchronous.
      const carrier = body.carrierKey === undefined ? undefined : { key: body.carrierKey, fingerprint: await carrierFingerprint(Object(body.carrierKey) as JsonWebKey) };
      const p = inbox.requestPairing(String(body.name ?? ''), body.role ?? 'agent', body.hosts, body.machines, body.publicKey, carrier);
      return json({ id: p.id, code: p.code }, 201);
    }
    if (method === 'GET' && a === 'pair' && b) return json(inbox.collectPairing(b));
    if (method === 'POST' && a === 'login') {
      const body = await readJson<{ token?: string; code?: string }>(req, BODY_LIMIT.open);
      // A sign-in code from the phone dialog becomes the device's own owner token.
      const token = body.code !== undefined ? (await inbox.redeemSignInCode(body.code)).secret : body.token;
      const t = await inbox.authenticate(token);
      if (!t || t.role !== 'owner') return json({ error: 'not an owner token' }, 401);
      const secure = url.protocol === 'https:' ? '; Secure' : '';
      return json({ ok: true }, 200, { 'set-cookie': `${COOKIE}=${encodeURIComponent(String(token))}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000${secure}` });
    }

    const who = await caller(req);
    if (!who) return json({ error: 'pair first: POST /v1/pair' }, 401);
    // A spawner reads no card, no answer and no state: its one route is its socket, which the platform serves. The key's
    // route is no exception, so this refusal comes before it.
    if (who.token.role === 'spawner') return json({ error: 'a spawner token opens only its socket at /v1/ws?spawner=<id>' }, 403);
    // Any client of the inbox opens it with the key every client keeps. The key is the credential that matters here, so
    // the PIN gate, which reads sealed rows, comes after.
    if (method === 'POST' && a === 'key' && b === 'open' && !c) {
      if (!options.seal?.status().sealed) return json({ error: 'this inbox is not sealed' }, 409);
      const key = parseInboxKey((await readJson<{ key?: unknown } | null>(req, BODY_LIMIT.open))?.key);
      if (!key) return json({ error: INBOX_KEY_ERROR }, 400);
      if (!(await options.seal.open(key))) return json({ error: 'this is not the key of this inbox' }, 403);
      return new Response(null, { status: 204 });
    }
    if (options.seal?.status().locked) return keyNeeded();
    if (who.viaCookie && method !== 'GET' && req.headers.get(CSRF_HEADER) !== '1') return json({ error: `missing ${CSRF_HEADER} header` }, 403);
    // An EventSource cannot send headers, so the page's event stream carries its unlock token in the address.
    const unlockSecret = req.headers.get(UNLOCK_HEADER) ?? (method === 'GET' && a === 'events' ? url.searchParams.get('unlock') : null);
    const gate = await inbox.pinGate(who.token, who.viaCookie, unlockSecret);
    // A locked caller may read the PIN state, unlock, and fetch a file by its id, which only an unlocked page can list.
    const pinRoute = a === 'pin' || a === 'unlock' || a === 'lock';
    const fileRoute = method === 'GET' && a === 'attachments';
    if (gate.locked && !pinRoute && !fileRoute) return json({ error: 'this inbox is locked: type its PIN to open it', locked: true }, 423);
    const me: Caller = { token: who.token.id, role: who.token.role };
    // A full inbox takes the writes that free space or answer cards, and the reply route, which writes nothing, and the
    // two previews and the passkey offer to a carrier, which store nothing, and refuses the rest.
    // Acknowledging a card's notice frees its live row, so the route that acknowledges a return is one of these writes: a
    // full inbox that refused it would keep the notice, and hand it to every connection of the agent from then on.
    const frees = method === 'DELETE' || pinRoute || (method === 'POST' && (a === 'reset' || a === 'archive' || a === 'logout' || a === 'person' || a === 'preview' || a === 'previews' || c === 'close' || c === 'dismiss' || (a === 'outbox' && c === 'handle') || c === 'return' || c === 'answer' || c === 'reply' || c === 'ack' || c === 'file-ticket' || c === 'revoke' || a === 'secrets' || (a === 'agents' && c === 'lost') || (a === 'spawners' && c === 'passkey')));
    if (method !== 'GET' && !frees && inbox.storageFull()) return json({ error: 'this inbox is full: remove cards, templates or widgets to make room' }, 507);
    // A message that arrives over two links, or again after a retry, is applied once: the inbox
    // keeps the first result for each x-message-id, per client.
    // A PIN response carries an unlock token, and a file ticket works once, so the inbox never keeps either to replay.
    // A lookup writes nothing, so it has nothing to apply once.
    const messageId = method === 'GET' || pinRoute || c === 'file-ticket' || a === 'secrets' || a === 'key' ? null : req.headers.get(MESSAGE_HEADER);
    if (messageId !== null) {
      if (!/^[\w-]{8,64}$/.test(messageId)) return json({ error: `${MESSAGE_HEADER} must be 8 to 64 letters, digits, dashes or underscores` }, 400);
      const key = `${me.token}:${messageId}`;
      const seen = inbox.recallMessage(key);
      if (seen?.status === 0) return json({ error: 'a message with this id is still being applied; send it again shortly' }, 409);
      if (seen) return new Response(seen.body, { status: seen.status, headers: { 'content-type': 'application/json', [`${MESSAGE_HEADER}-replayed`]: '1' } });
      // Reserve the id before the await, so the same message arriving over another link at once waits.
      inbox.rememberMessage(key, 0, '');
      let res: Response;
      try {
        res = await routeAuthed(req, url, me, gate);
      } catch (e) {
        inbox.forgetMessage(key);
        throw e;
      }
      // A reply that carries a secret shown once is never kept to replay. A retry of that request makes a new subscription.
      if (res.status < 500 && !res.headers.has(ONCE_HEADER) && (res.headers.get('content-type') ?? '').startsWith('application/json')) inbox.rememberMessage(key, res.status, await res.clone().text());
      else inbox.forgetMessage(key);
      return res;
    }
    if (pinRoute) {
      if (me.role !== 'owner') return json({ error: 'only the owner can do this' }, 403);
      return pinRoutes(req, url, me, gate, unlockSecret);
    }
    if (method === 'POST' && a === 'key' && !b) {
      if (me.role !== 'owner') return json({ error: 'only the owner seals the inbox' }, 403);
      if (!options.seal) return json({ error: 'only a hosted inbox is sealed: your own inbox keeps its cards on your computer' }, 501);
      const key = parseInboxKey((await readJson<{ key?: unknown } | null>(req, BODY_LIMIT.open))?.key);
      if (!key) return json({ error: INBOX_KEY_ERROR }, 400);
      if (options.seal.status().sealed) return json({ error: 'this inbox is sealed already' }, 409);
      if (!(await options.seal.seal(key))) return json({ error: 'this inbox is sealed already' }, 409);
      return new Response(null, { status: 204 });
    }
    return routeAuthed(req, url, me, gate);
  }

  /** A wrong PIN, or a lockout and how long it lasts. */
  function refused(r: { triesLeft: number } | { lockedUntil: number }): Response {
    if ('triesLeft' in r) return json({ error: `wrong PIN: ${r.triesLeft} ${r.triesLeft === 1 ? 'try' : 'tries'} left`, triesLeft: r.triesLeft }, 401);
    const seconds = Math.max(1, Math.ceil((r.lockedUntil - Date.now()) / 1000));
    const wait = seconds < 90 ? `${seconds} seconds` : seconds < 5400 ? `${Math.ceil(seconds / 60)} minutes` : `${Math.ceil(seconds / 3600)} hours`;
    return json({ error: `too many wrong PINs: try again in ${wait}`, lockedUntil: r.lockedUntil }, 429, { 'retry-after': String(seconds) });
  }

  /** A passkey refusal, with the status it names. */
  function refusedPasskey(e: unknown): Response {
    if (e instanceof PasskeyError) return json({ error: e.message }, e.status);
    throw e;
  }

  /** A tab that adds a passkey proves the PIN it knows, as it does to change the PIN. A token of this machine skips
   * the PIN, as it does to reset a forgotten one. */
  async function currentPin(current: unknown, gated: boolean): Promise<Response | undefined> {
    if (!gated) return undefined;
    if (!validKey(current)) return json({ error: 'send the current PIN\'s key to change the passkeys, or do it on the computer that runs the inbox: your-attention pin reset' }, 403);
    const r = await inbox.pin.check(String(current));
    return r.ok ? undefined : refused(r);
  }

  async function pinRoutes(req: Request, url: URL, me: Caller, gate: { gated: boolean; locked: boolean }, unlockSecret: string | null): Promise<Response> {
    const [, a, b, c] = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    const method = req.method;
    const pin = inbox.pin;
    const status = () => ({ ...pin.status(), unlocked: !gate.locked, exempt: !gate.gated });
    if (a === 'pin' && !b && method === 'GET') return json(status());
    // A passkey opens a locked tab beside the PIN. The challenges it uses are one-time, so they are a PIN route and
    // never a message the inbox keeps to replay.
    if (a === 'unlock' && b === 'passkey' && c === 'options' && method === 'POST') {
      try { return json(inbox.passkeys.requestOptions(me.token, req.headers.get('origin'))); } catch (e) { return refusedPasskey(e); }
    }
    if (a === 'unlock' && b === 'passkey' && !c && method === 'POST') {
      const body = (await readJson<{ id?: unknown; clientDataJSON?: unknown; authenticatorData?: unknown; signature?: unknown } | null>(req, BODY_LIMIT.open)) ?? {};
      try { return json({ unlock: await inbox.passkeys.unlock(me.token, req.headers.get('origin'), body), idleMs: UNLOCK_IDLE_MS }); } catch (e) { return refusedPasskey(e); }
    }
    if (a === 'unlock' && !b && method === 'POST') {
      if (!pin.isSet()) return json({ error: 'this inbox has no PIN' }, 409);
      const body = (await readJson<{ key?: unknown } | null>(req, BODY_LIMIT.open)) ?? {};
      if (!validKey(body.key)) return json({ error: KEY_HELP }, 400);
      const r = await pin.unlock(body.key, me.token);
      return r.ok ? json({ unlock: r.token, idleMs: UNLOCK_IDLE_MS }) : refused(r);
    }
    if (a === 'lock' && !b && method === 'POST') {
      if (unlockSecret) await pin.lock(unlockSecret);
      return json({ ok: true });
    }
    if (a === 'pin' && b === 'never-ask' && method === 'PUT') {
      if (gate.locked) return json({ error: 'this inbox is locked: type its PIN to open it', locked: true }, 423);
      const body = (await readJson<{ neverAsk?: unknown } | null>(req, BODY_LIMIT.open)) ?? {};
      if (typeof body.neverAsk !== 'boolean') return json({ error: 'neverAsk must be true or false' }, 400);
      pin.setNeverAsk(body.neverAsk);
      return json(status());
    }
    if (a === 'pin' && !b && (method === 'PUT' || method === 'DELETE')) {
      const body = (await readJson<Partial<PinKey> & { current?: unknown } | null>(req, BODY_LIMIT.open)) ?? {};
      const error = method === 'PUT' ? pinKeyError(body, pin.iterations) : undefined;
      if (error) return json({ error }, 400);
      // The page proves it knows the PIN it changes. A token kept on this machine, such as the owner-token file, resets a forgotten one.
      if (pin.isSet() && gate.gated) {
        if (!validKey(body.current)) return json({ error: 'send the current PIN\'s key to change it, or reset it on the computer that runs the inbox: your-attention pin reset' }, 403);
        const r = await pin.check(body.current);
        if (!r.ok) return refused(r);
      }
      if (method === 'PUT') await pin.setKey({ key: String(body.key), salt: String(body.salt), iterations: Number(body.iterations) });
      else pin.clear();
      // The tab that changed the PIN stays unlocked. Every other tab types the new one.
      const unlock = method === 'PUT' && gate.gated ? await pin.issue(me.token) : undefined;
      return json({ ...status(), unlocked: true, ...(unlock ? { unlock } : {}) });
    }
    return json({ error: 'not found' }, 404);
  }

  /** A revised card, with the warning for the agent when the person won't see the revision. */
  const withWarning = (card: Card): Card & { warning?: string } => {
    const warning = inbox.revisionWarning(card.id);
    return warning ? { ...card, warning } : card;
  };

  async function routeAuthed(req: Request, url: URL, me: Caller, gate: { gated: boolean; locked: boolean; unlock?: string }): Promise<Response> {
    const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    const [, a, b, c] = parts;
    const method = req.method;
    const owner = (): void => {
      if (me.role !== 'owner') throw new InboxError(403, 'only the owner can do this');
    };

    if (method === 'GET' && a === 'state') { owner(); return json(inbox.summaryState()); }
    if (method === 'GET' && a === 'agents' && !b) { owner(); return json(inbox.findAgents(url.searchParams.get('q') ?? '')); }
    // A session whose stream gave up says so, and the person reads a lost channel rather than an agent that is away.
    if (method === 'POST' && a === 'agents' && b && c === 'lost') {
      const body = (await readJson<{ why?: unknown } | null>(req, BODY_LIMIT.open)) ?? {};
      return json(publicPresence(inbox.reportLost(me, b, String(body.why ?? ''))));
    }
    if (method === 'POST' && a === 'archive' && !b) {
      // An empty body clears every state the inbox clears. The page's broom names the states that Sent shows.
      const body = (await readJson<{ states?: unknown } | null>(req, BODY_LIMIT.open)) ?? {};
      if (body.states !== undefined && !(Array.isArray(body.states) && body.states.every((s) => typeof s === 'string'))) {
        throw new InboxError(400, 'states must be a list of state names');
      }
      return json(inbox.archive(me, body.states as string[] | undefined));
    }
    // The owner's outbox: what the person sent that no session acknowledged, which the owner forwards or marks handled.
    // The route refuses any other token before it reads a body, and each inbox method checks the role again.
    if (method === 'GET' && a === 'outbox' && !b) { owner(); return json({ entries: inbox.outbox(me) }); }
    if (method === 'POST' && a === 'outbox' && b && c === 'forward') {
      owner();
      const body = (await readJson<{ to?: unknown; note?: unknown } | null>(req, BODY_LIMIT.open)) ?? {};
      return json(await inbox.outboxForward(me, b, body), 201);
    }
    if (method === 'POST' && a === 'outbox' && b && c === 'handle') {
      owner();
      const body = (await readJson<{ outcome?: unknown } | null>(req, BODY_LIMIT.open)) ?? {};
      return json(inbox.outboxHandle(me, b, body));
    }
    if (method === 'POST' && a === 'sign-in-codes' && !b) return json(inbox.createSignInCode(me), 201);
    // The person's alone, so an agent cannot use the inbox to read GitHub or Linear.
    if (method === 'POST' && a === 'previews' && !b) {
      owner();
      const body = (await readJson<{ links?: unknown } | null>(req)) ?? {};
      return json({ previews: await inbox.previews.read(body.links) });
    }
    if (method === 'GET' && a === 'addresses' && !b) { owner(); return json({ addresses: options.networkAddresses?.() ?? [] }); }
    if (method === 'POST' && a === 'focus' && !b) {
      owner();
      const { href, card } = (await readJson<{ href?: string; card?: unknown } | null>(req, BODY_LIMIT.open)) ?? {};
      if (typeof href !== 'string' || !parseSessionLink(href)) return json({ error: 'not a session link' }, 400);
      if (!options.focusSession) { await inbox.focusThroughSpawner(typeof card === 'string' ? card : undefined, href); return json({ ok: true }); }
      try { await options.focusSession(href); } catch { return json({ error: 'herdr could not open that session' }, 502); }
      return json({ ok: true });
    }
    if (method === 'POST' && a === 'reset' && !b) {
      // A reset cannot be undone, so the request must say so.
      if ((await readJson<{ confirm?: string }>(req)).confirm !== 'reset') throw new InboxError(400, 'send {"confirm": "reset"} to remove every card');
      return json(await inbox.reset(me));
    }
    // The page probes this address with a plain request to learn whether a socket is served here, since a browser
    // reports no status for an upgrade that fails. 200 says yes, and a build without sockets never answers this.
    if (method === 'GET' && a === 'ws' && !c && req.headers.get('upgrade') === null) return json({ webSocket: true });
    if (options.streams === false && method === 'GET' && (a === 'events' || a === 'stream' || a === 'poll')) {
      return json({ error: 'this inbox serves events over the WebSocket at /v1/ws only' }, 410);
    }
    if (method === 'GET' && a === 'events') {
      owner();
      return eventStream((send, end) => {
        send('beat', { type: 'beat', at: Date.now() });
        return inbox.subscribePage((ev) => send(ev.type, ev), url.searchParams.get('viewer') ?? undefined, gate.gated ? { unlock: gate.unlock, close: end } : undefined);
      }, heartbeatMs);
    }
    if (method === 'GET' && a === 'poll') {
      // Long-poll for clients that cannot keep a stream: returns at the first answer, or after `wait` seconds.
      const agent = url.searchParams.get('agent');
      if (!agent) return json({ error: 'agent is required' }, 400);
      const wait = Math.min(Math.max(Number(url.searchParams.get('wait') ?? 25), 0), 55) * 1000;
      const events: AgentEvent[] = [];
      let wake: () => void = () => {};
      const woken = new Promise<void>((r) => { wake = r; });
      const channelOff = url.searchParams.get('channel') === 'off';
      const disconnect = inbox.connect(me, agent, (ev) => { if (ev.type !== 'hello') { events.push(ev); wake(); } }, url.searchParams.get('instance') ?? undefined, { channelOff, origin: originParam(url), deliverOff: url.searchParams.get('deliver') === 'off', series: url.searchParams.get('series') ?? undefined });
      let timer: ReturnType<typeof setTimeout> | undefined;
      // A client that drops its connection ends the wait at once, so the inbox lets go of its subscriber and its timer.
      const gone = req.signal.aborted ? Promise.resolve() : new Promise<void>((r) => req.signal.addEventListener('abort', () => r(), { once: true }));
      if (!events.length) await Promise.race([woken, gone, new Promise<void>((r) => { timer = setTimeout(r, wait); })]);
      if (timer !== undefined) clearTimeout(timer);
      disconnect();
      return json({ events });
    }
    if (a === 'person') {
      if (me.role === 'agent') throw new InboxError(403, 'only the owner and extensions read where the person is');
      if (method === 'GET') return json(inbox.person());
      if (method === 'POST' && b) { owner(); return json(inbox.reportViewer(b, await readJson<{ visible?: boolean; active?: boolean; focus?: string | null }>(req))); }
    }
    if (method === 'GET' && a === 'stream') {
      const agent = url.searchParams.get('agent');
      if (!agent) return json({ error: 'agent is required' }, 400);
      // A series that is not a name is refused before the stream opens, so the client reads a 400 and not a closed stream.
      const series = seriesOf(url.searchParams.get('series') ?? undefined);
      return eventStream((send) => inbox.connect(me, agent, (ev) => send(ev.type, ev), url.searchParams.get('instance') ?? undefined, { channelOff: url.searchParams.get('channel') === 'off', origin: originParam(url), deliverOff: url.searchParams.get('deliver') === 'off', series }), heartbeatMs);
    }
    if (method === 'GET' && a === 'search') {
      const q = url.searchParams.get('q') ?? '';
      const filters = filtersFrom(url);
      // A client from before the paged reply maps over the array, so it keeps that answer.
      if (!wantsPage(url)) return json(inbox.search(q, filters, me).results.map(({ card, answer }) => (answer ? { card, answer } : { card })));
      return json(inbox.search(q, filters, me));
    }
    if (method === 'GET' && a === 'triage-feedback') {
      const feedback = url.searchParams.get('triage_feedback');
      return json({ records: inbox.triageFeedbackRecords(me, (feedback || undefined) as SearchFilters['triageFeedback']) });
    }
    if (method === 'GET' && a === 'unread') return json(inbox.unread(me, url.searchParams.get('agent') ?? undefined));
    if (method === 'GET' && a === 'dead-letters') return json(inbox.deadLetters());
    if (a === 'templates') {
      if (method === 'GET' && !b) return json(inbox.listTemplates());
      if (method === 'GET' && b) return json(inbox.getTemplate(b));
      if (method === 'POST' && !b) {
        if (me.role === 'extension') throw new InboxError(403, 'extensions cannot change templates');
        const t = await readJson<{ name?: string; source?: string; feedback?: string; agent?: unknown }>(req);
        return json(inbox.saveTemplate(String(t.name ?? ''), String(t.source ?? ''), t.feedback, { agent: t.agent == null ? undefined : String(t.agent) }), 201);
      }
    }
    if (a === 'widgets') {
      if (method === 'GET' && !b) return json(inbox.listWidgets());
      if (method === 'GET' && b) return json(inbox.getWidget(b));
      if (method === 'POST' && !b) {
        if (me.role === 'extension') throw new InboxError(403, 'extensions cannot change widgets');
        const w = await readJson<{ name?: string; source?: string; feedback?: string; when?: string; response?: string; agent?: unknown }>(req);
        return json(inbox.saveWidget(String(w.name ?? ''), String(w.source ?? ''), w.feedback, { when: w.when, response: w.response, agent: w.agent == null ? undefined : String(w.agent) }), 201);
      }
    }
    if (a === 'priorities') {
      if (method === 'GET') return json(inbox.priorities());
      if (method === 'PUT') {
        if (me.role === 'extension') throw new InboxError(403, 'extensions cannot change priority levels');
        // The owner changes them at once. An agent proposes them, and the person approves on a system card.
        if (me.role === 'owner') return json(inbox.setPriorities(await readJson<PriorityLevel[]>(req)));
        return json({ proposed: publicCard(inbox.proposePriorities(await readJson<PriorityLevel[]>(req))) }, 202);
      }
    }
    if (a === 'guidance') {
      // The text is the guidance alone: the catalog and the tag values come in fields of their own, built on this read.
      if (method === 'GET') {
        // An agent that names itself holds the text it reads, so its queued copy ends. Only a session connected as that
        // agent may end its record: another agent's token naming it reads the guidance and ends nothing.
        const who = url.searchParams.get('agent');
        return json(inbox.cardGuidance(me.role === 'agent' && who && inbox.connectedAs(me, who) ? who : undefined));
      }
      if (method === 'POST') {
        // Edits are the usual proposal. A whole text goes under replace_all_with, and `text` is its older name.
        const g = (await readJson<{ edits?: unknown; replace_all_with?: string; text?: string; message?: string; agent?: string; origin?: unknown }>(req)) ?? {};
        const whole = g.replace_all_with ?? g.text;
        if (g.edits !== undefined && whole !== undefined) throw new InboxError(400, 'a proposal takes edits or replace_all_with, not both');
        if (g.edits !== undefined && !Array.isArray(g.edits)) throw new InboxError(400, 'edits must be a list of {old, new}');
        const proposal = g.edits !== undefined ? (g.edits as GuidanceEdit[]) : String(whole ?? '');
        const by = g.agent ? { caller: me, agent: String(g.agent), origin: g.origin } : undefined;
        return json(publicCard(inbox.proposeGuidance(proposal, String(g.message ?? ''), by)), 201);
      }
    }
    if (a === 'telemetry' && !b && (method === 'GET' || method === 'PUT')) {
      owner();
      const t = options.telemetry;
      if (!t) return json({ error: 'this inbox sends no usage counts' }, 404);
      if (method === 'PUT') {
        const body = (await readJson<{ enabled?: unknown; notified?: unknown; resetId?: unknown } | null>(req, BODY_LIMIT.open)) ?? {};
        for (const k of ['enabled', 'notified', 'resetId'] as const) {
          if (body[k] !== undefined && typeof body[k] !== 'boolean') throw new InboxError(400, `${k} must be true or false`);
        }
        const enabled = body.enabled as boolean | undefined;
        if (enabled === false && inbox.usage.settings().alwaysOn) throw new InboxError(400, 'a hosted inbox always sends usage counts');
        // Turning it on or off means the person read what it sends.
        inbox.usage.update({ enabled, notified: enabled !== undefined || body.notified === true ? true : undefined, resetId: body.resetId === true });
      }
      const s = inbox.usage.settings();
      const blocked = t.blocked?.() ?? null;
      // Your own inbox offers the counts once. A hosted inbox tells the person once that they are always on.
      return json({ ...s, notice: !s.notified && !blocked, blocked, source: t.source, destination: t.destination, next: inbox.usage.report(inbox.usage.today(), t.source) });
    }
    // One rule, read or changed per session or for the whole inbox. A change for the whole inbox is a card the person
    // answers, because holding every agent to a card is not one agent's decision.
    if (a === 'settings' && b === 'require-card') {
      if (method === 'GET') return json(inbox.requireCardView(url.searchParams.get('agent') ?? ''));
      if (method === 'POST') {
        // A request body may be `null`, and reading it as an object would crash rather than refuse it.
        const input = (await readJson<{ scope?: string; on?: unknown; delays?: unknown; reminders?: unknown; agent?: string; origin?: unknown }>(req)) ?? {};
        const who = String(input.agent ?? '').trim();
        // A rule says whether someone is asked for a card, so the request says it plainly rather than in a lookalike.
        if (typeof input.on !== 'boolean') throw new InboxError(400, 'on must be true or false');
        const on = input.on;
        if (input.scope === 'self') {
          // The schedule applies to every agent, so a self change that carried one would be dropped rather than applied.
          if (input.delays !== undefined || input.reminders !== undefined) throw new InboxError(400, 'the schedule applies to every agent: change delays with scope all');
          // A session changes its own conduct. The agent id on an open stream is the only identity the inbox can check.
          if (!inbox.connectedAs(me, who)) throw new InboxError(403, 'only a session connected as that agent changes its own rule');
          return json(inbox.setRequireCardForAgent(who, on));
        }
        if (input.scope === 'all') {
          // `delays` is the schedule; `reminders` is the older count, read for one release. The inbox checks both.
          const card = inbox.proposeRequireCard({ on, delays: input.delays, reminders: input.reminders, ...(who ? { by: { caller: me, agent: who, origin: input.origin } } : {}) });
          return json(publicCard(card), 201);
        }
        throw new InboxError(400, 'scope must be self or all');
      }
    }
    if (a === 'settings') {
      if (method === 'GET') return json(inbox.settings());
      if (method === 'PUT') { owner(); return json(inbox.setSettings(await readJson<Partial<Settings>>(req))); }
    }
    if (method === 'GET' && a === 'extensions' && b === 'stream') {
      const reg = {
        name: url.searchParams.get('name') ?? '',
        hooks: (url.searchParams.get('hooks') ?? '').split(',').filter(Boolean) as HookName[],
        timeoutMs: Number(url.searchParams.get('timeoutMs') ?? 0) || undefined,
        policy: (url.searchParams.get('policy') ?? 'fail-open') as FailurePolicy,
        screen: (url.searchParams.get('screen') ?? undefined) as ScreenMode | undefined,
      };
      // Validate before the stream opens, so a bad registration gets a plain error.
      inbox.checkExtension(me, reg);
      return eventStream((send) => inbox.connectExtension(me, reg, (ev) => send(ev.type, ev)), heartbeatMs);
    }
    if (method === 'POST' && a === 'hooks' && b) {
      const v = await readJson<{ verdict?: Verdict; reason?: string; advice?: string; bypass?: boolean }>(req);
      return json(publicCard(inbox.hookVerdict(me, b, v.verdict as Verdict, String(v.reason ?? ''), String(v.advice ?? ''), v.bypass === true)));
    }
    if (a === 'webhooks') {
      owner();
      if (method === 'GET') return json(inbox.listWebhooks());
      if (method === 'POST') {
        const w = await readJson<{ hook?: string; url?: string }>(req);
        const secret = randomId(24);
        const hook = inbox.addWebhook(String(w.hook ?? ''), String(w.url ?? ''), secret);
        return json({ ...hook, secret }, 201);
      }
      if (method === 'DELETE' && b) { inbox.deleteWebhook(b); return json({ ok: true }); }
    }
    // The owner's devices that get a push for each new card. The key is the inbox's own, made on the first ask.
    if (a === 'push' && (!b || b === 'report' || b === 'devices')) {
      owner();
      // What each device last reported about its notices, which the owner cannot read anywhere else. A page that opens
      // with nothing to close reports that sweep too, so a device that answers `sweep: null` never ran the sweep.
      if (method === 'GET' && b === 'devices') return json({ devices: inbox.listDevices(me) });
      // What a sweep of this device's notices saw, so the inbox learns whether `close()` works there before it sends a
      // push that shows nothing. A device that cannot close its notices never gets one.
      if (method === 'POST' && b === 'report') {
        const report = await readJson<Record<string, unknown> | null>(req);
        if (!report || typeof report !== 'object' || Array.isArray(report)
          || typeof report['outcome'] !== 'string' || typeof report['before'] !== 'number' || typeof report['after'] !== 'number') {
          throw new InboxError(400, 'send what the sweep saw: {via, endpoint?, before, after, closed, outcome, silent?}');
        }
        return json(inbox.noticeReport(me, report));
      }
      if (method === 'GET' && !b) return json({ publicKey: await inbox.pushKey() });
      const body = await readJson<(PushInput & { endpoint?: unknown }) | null>(req);
      if (method === 'PUT') {
        if (!body || typeof body !== 'object') throw new InboxError(400, 'send the browser\'s push subscription: {endpoint, keys: {p256dh, auth}, collapsed?}');
        inbox.savePush(me, body);
        return json({ ok: true });
      }
      if (method === 'DELETE') {
        if (typeof body?.endpoint !== 'string' || !body.endpoint) throw new InboxError(400, 'send {endpoint}');
        inbox.deletePush(body.endpoint);
        return json({ ok: true });
      }
    }
    if (a === 'subscriptions') {
      if (method === 'GET' && !b) return json(inbox.listSubscriptions(me));
      if (method === 'DELETE' && b) { inbox.deleteSubscription(me, b); return json({ ok: true }); }
    }
    if (method === 'GET' && a === 'attachments' && b) {
      const { file, bytes } = await inbox.attachment(me, b);
      // Only types a browser renders go inline, HTML in a sandbox that runs no script. Everything else downloads.
      const type = attachmentType(file);
      const inline = INLINE_TYPES.has(type) && url.searchParams.get('download') !== '1';
      return new Response(bytes, { headers: fileHeaders(INLINE_TYPES.has(type) ? type : 'application/octet-stream', inline, file.name, 'private, max-age=86400') });
    }
    if (method === 'GET' && a === 'tokens') { owner(); return json(inbox.listTokens()); }
    // The spawners and their start requests, for the owner. The page shows what a start request's spawner reported.
    if (method === 'GET' && a === 'spawners' && !b) { owner(); return json({ spawners: inbox.spawners.publicList() }); }
    // Offer a passkey to a carrier: the page's proof goes with it, and the carrier alone checks and pins it.
    if (method === 'POST' && a === 'spawners' && b && c === 'passkey') {
      owner();
      const body = (await readJson<{ passkey?: unknown; proof?: unknown } | null>(req, BODY_LIMIT.other)) ?? {};
      const proof = Object(body.proof) as Record<string, unknown>;
      const { id, clientDataJSON, authenticatorData, signature } = proof;
      if (![id, clientDataJSON, authenticatorData, signature].every((v) => typeof v === 'string')) return json({ error: 'proof must be the assertion the page got over the enrollment record' }, 400);
      const passkey = inbox.passkeys.list().find((p) => p.id === body.passkey);
      if (!passkey) return json({ error: 'no such passkey' }, 404);
      const { credential, alg, publicKey, origin, rpId } = passkey;
      const sent = inbox.spawners.offerPasskey(b, { type: 'passkey-offer', passkey: { credential, alg, publicKey, origin, rpId }, proof: { id, clientDataJSON, authenticatorData, signature } });
      if (sent === 'unknown') return json({ error: 'no such spawner' }, 404);
      if (sent !== 'sent') return json({ error: sent === 'offline' ? 'this spawner is not connected' : 'this spawner did not pair as a carrier' }, 409);
      return json({ ok: true });
    }
    if (method === 'GET' && a === 'starts' && !b) { owner(); return json({ starts: inbox.spawners.starts(url.searchParams.get('card') ?? undefined) }); }
    if (method === 'DELETE' && a === 'tokens' && b) { owner(); inbox.revokeToken(b); return json({ ok: true }); }

    // The passkeys that open a locked tab. Adding one and removing one both need an unlocked tab that proves the PIN it
    // knows, so a stolen cookie or sign-in link neither plants a credential of its own nor strips the person's. A token
    // of this machine skips the PIN, as it does to reset a forgotten one.
    if (a === 'passkeys') {
      owner();
      if (method === 'GET' && !b) return json({ passkeys: inbox.passkeys.list() });
      if (!inbox.pin.isSet()) return json({ error: 'set a PIN first: a passkey opens a tab beside it' }, 409);
      if (method === 'POST' && b === 'options') {
        const body = (await readJson<{ current?: unknown } | null>(req, BODY_LIMIT.open)) ?? {};
        const refusal = await currentPin(body.current, gate.gated);
        if (refusal) return refusal;
        try { return json(inbox.passkeys.creationOptions(me.token, req.headers.get('origin'))); } catch (e) { return refusedPasskey(e); }
      }
      if (method === 'POST' && !b) {
        const body = (await readJson<Partial<Registration> & { current?: unknown } | null>(req, BODY_LIMIT.other)) ?? {};
        const refusal = await currentPin(body.current, gate.gated);
        if (refusal) return refusal;
        try { return json({ passkey: await inbox.passkeys.register(me.token, req.headers.get('origin'), body) }); } catch (e) { return refusedPasskey(e); }
      }
      if (method === 'DELETE' && b) {
        const body = (await readJson<{ current?: unknown } | null>(req, BODY_LIMIT.open)) ?? {};
        const refusal = await currentPin(body.current, gate.gated);
        if (refusal) return refusal;
        return inbox.passkeys.remove(b) ? json({ ok: true }) : json({ error: 'no such passkey' }, 404);
      }
      return json({ error: 'not found' }, 404);
    }

    // The default tags an agent's cards inherit. A token reads and writes only its own, and the owner lists them all.
    if (a === 'tags' && !b) {
      if (method === 'GET') {
        if (me.role === 'owner') return json({ defaults: inbox.defaultTagsList(me, url.searchParams.get('agent') ?? undefined) });
        if (me.role !== 'agent') throw new InboxError(403, 'only an agent reads its own default tags');
        const agent = url.searchParams.get('agent');
        if (!agent) return json({ error: 'agent is required' }, 400);
        return json(inbox.defaultTags(me, agent));
      }
      if (method === 'PUT') return json(inbox.setDefaultTags(me, (await readJson(req)) ?? {}));
    }

    // A lookup answers metadata, never a value: a value leaves a source only inside the owner's answer.
    if (a === 'secrets') {
      const agent = url.searchParams.get('agent') ?? undefined;
      if (method === 'POST' && b === 'lookup' && !c) return json(await inbox.secretLookup(me, await readJson<unknown>(req, BODY_LIMIT.open)));
      if (method === 'GET' && b === 'sources' && !c) return json({ sources: await inbox.secretSourceList(me) });
      if (method === 'GET' && !b) return json({ secrets: inbox.listSecrets(me, agent) });
      if (method === 'POST' && b && c === 'open') return json(await inbox.openSecret(me, b, (await readJson<{ agent?: unknown; publicKey?: unknown }>(req, BODY_LIMIT.open)) ?? {}));
      if (method === 'GET' && b && !c) return json(inbox.getSecret(me, b, agent));
      if (method === 'PATCH' && b && !c) return json({ secret: inbox.expireSecret(me, b, (await readJson<{ expiresAt?: unknown }>(req, BODY_LIMIT.open)) ?? {}) });
      if (method === 'DELETE' && b && !c) return json({ secret: inbox.forgetSecret(me, b, agent) });
      return json({ error: 'not found' }, 404);
    }
    // The broker's key seals the password of a privileged action in the page, and the audit says who approved what.
    if (a === 'privileged') {
      if (method === 'GET' && b === 'key' && !c) return json(await inbox.privilegedKey(me));
      if (method === 'GET' && b === 'audit' && !c) return json({ audit: inbox.privilegedAudit(me) });
      return json({ error: 'not found' }, 404);
    }
    // One-time codes: the owner enrolls a key and names the sessions that may ask for it, and the session that posted an
    // approved otp card redeems its ticket for a code sealed to its own key.
    if (a === 'otp') {
      if (method === 'POST' && b === 'redeem' && !c) return json(await inbox.otpRedeem(me, (await readJson<{ ticket?: unknown; agent?: unknown }>(req)) ?? {}));
      if (method === 'POST' && b === 'open' && !c) return json(inbox.otpOpenAnswer(me, (await readJson<{ request?: unknown; kek?: unknown }>(req)) ?? {}));
      if (b === 'keys' && !c && method === 'GET') return json(inbox.otpKeyList(me));
      if (b === 'keys' && c) {
        // The router decoded each segment already, so `c` is the label as typed.
        const label = c;
        if (method === 'PUT') return json(await inbox.otpEnroll(me, label, (await readJson<{ key?: unknown; code?: unknown; allow?: unknown; kek?: unknown; checksum?: unknown }>(req)) ?? {}), 201);
        if (method === 'PATCH') return json(inbox.otpAllow(me, label, (await readJson<{ add?: unknown; remove?: unknown }>(req)) ?? {}));
        if (method === 'DELETE') { await inbox.otpRemove(me, label); return json({ ok: true }); }
      }
      return json({ error: 'not found' }, 404);
    }
    if (method === 'POST' && a === 'preview' && !b) return json(inbox.preview(me, await readJson<Parameters<Inbox['preview']>[1]>(req)));
    // The person sends a card to an agent: it waits for the agent's stream, and goes out as soon as one opens.
    if (method === 'POST' && a === 'send' && !b) {
      owner();
      // A message with images is as large as an answer with images, whose body the route already reads at the card limit.
      return json(await inbox.sendCard(me, await readJson<{ agent?: unknown; text?: unknown; images?: unknown }>(req, BODY_LIMIT.card)), 201);
    }
    // The session of the agent took the card, so the inbox stops sending it to each new connection.
    if (method === 'POST' && a === 'send' && b && c === 'ack') return json(inbox.ackSent(me, b, await readJson<{ agent?: unknown }>(req)));
    if (a === 'cards') {
      if (method === 'POST' && !b) {
        const input = await readJson<NewCard>(req, BODY_LIMIT.card);
        // A system card from a client asks the inbox for something, and the answer says what the inbox did.
        if (input?.kind === 'system') {
          const done = inbox.systemRequest(me, input);
          return 'secret' in done ? json(done, 201, { [ONCE_HEADER]: '1' }) : json(done, 200);
        }
        const card = await inbox.postCardWithFiles(me, input);
        // The reply names the tags the card took from the agent's defaults, so the agent knows what it inherited.
        // It also lists the agent's other open cards, so the agent sees what still waits without a search.
        return json({ ...withWarning(publicCard(card)), inheritedTags: inbox.inheritedTags(me, input), openCards: inbox.openCards(me.token, card.agent, card.id) }, 201);
      }
      if (method === 'GET' && !b) {
        // ?ids= looks up the cards a text links to, cleared ones included, in one request.
        const ids = url.searchParams.get('ids');
        if (ids !== null) return json({ cards: inbox.linkedCards(me, ids.split(',').filter(Boolean)) });
        // The listing keeps the array too, for a client from before the paged reply.
        const listing = inbox.listCards(me, filtersFrom(url));
        return json(wantsPage(url) ? listing : listing.results);
      }
      if (!b) return json({ error: 'not found' }, 404);
      if (method === 'GET' && !c) {
        const card = inbox.getCard(b);
        if (me.role !== 'owner' && card.token !== me.token) throw new InboxError(403, 'another client owns this card');
        const detail = inbox.cardDetail(b, me.role === 'owner');
        // A pending pairing card carries the session's public key, which the owner's client seals the inbox key to.
        const publicKey = me.role === 'owner' ? inbox.pairingPublicKey(b) : undefined;
        const shown = publicKey ? { ...detail, card: { ...detail.card, publicKey } } : detail;
        return json(me.role === 'owner' && servesFiles(card) ? { ...shown, card: { ...shown.card, localFiles: true } } : shown);
      }
      // The carrier an approval of this card is signed for, which the page reads before it asks the passkey.
      if (method === 'GET' && c === 'carrier') { owner(); return json({ carrier: inbox.carrierOf(b) }); }
      if (method === 'GET' && c === 'file') {
        owner();
        // With a PIN, a cookie alone never opens a file: the tab needs a ticket from an unlocked page.
        if (gate.gated && inbox.pin.isSet()) throw new InboxError(403, 'open this file from its card');
        const name = url.searchParams.get('path') ?? '';
        await cardFile(inbox.getCard(b), name);
        // The file opens at its folder ticket's address, where the relative addresses of its images and styles resolve.
        const t = folderTicket(b, name, me, gate);
        return new Response(null, { status: 303, headers: { location: `../../files/${t.id}/${encodeURIComponent(t.name)}`, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' } });
      }
      if (method !== 'POST') return json({ error: 'not found' }, 404);
      // A forward and a hand-over may take the answer with them, images included, so they read as much as an answer does.
      const body = await readJson<Record<string, unknown>>(req, c === 'answer' || c === 'forward' || c === 'hand-over' ? BODY_LIMIT.card : BODY_LIMIT.other);
      switch (c) {
        case 'file-ticket': {
          owner();
          const path = String(body['path'] ?? '');
          await cardFile(inbox.getCard(b), path);
          const t = folderTicket(b, path, me, gate);
          return json({ ticket: t.id, name: t.name }, 201);
        }
        case 'answer': {
          owner();
          if (!body || typeof body !== 'object' || Array.isArray(body)) throw new InboxError(400, 'an answer is a JSON object, with its values and its comment');
          const saved = await inbox.answer(b, {
            images: body['images'] as Parameters<Inbox['answer']>[1]['images'],
            values: body['values'] as Record<string, unknown> | undefined,
            comment: body['comment'] as string | undefined,
            comments: body['comments'] as AnchoredComment[] | undefined,
            delivery: body['delivery'] as Delivery | undefined,
            version: body['version'] as number | undefined,
            by: me,
            revokeSecrets: body['revokeSecrets'] as string[] | undefined,
            pairingKey: body['key'],
            sealed: body['sealed'],
          });
          // The owner's answer types each approval it turned on into its pane before it returns, and carries how each went.
          return json(saved);
        }
        case 'revoke':
          owner();
          // A null JSON body names no field, and the inbox refuses it rather than failing on a property read.
          return json(inbox.revokeGrant(me, b, String(body?.['field'] ?? '')));
        case 'close':
          // A session names itself, so one that no longer holds a card it once posted cannot close it.
          return json(publicCard(inbox.close(me, b, body['kind'] as CloseKind, String(body['outcome'] ?? ''), body['ifUnanswered'] === true, typeof body['agent'] === 'string' ? body['agent'] : undefined)));
        case 'dismiss':
          owner();
          return json(publicCard(inbox.dismiss(me, b, { values: body['values'], comment: body['comment'] })));
        case 'reply':
          // Agents no longer reply on a card: a follow-up is a new card that follows this one.
          return json({ error: `agent replies are gone: post a new card with card_post and follows: "${b}"` }, 410);
        case 'ack':
          // `{notice: "reassigned", at}` acknowledges the notice of the change of hands at `at`, and leaves the answer alone.
          if (body?.['notice'] === 'reassigned') return json(inbox.ackNotice(me, b, body['at']));
          // The agent the person handed a card away from hears it on its own stream, and acknowledges that notice here.
          // An inbox before this wrote `forwarded` for the same notice, so a session that read that one still answers.
          if (body?.['notice'] === 'handed-over' || body?.['notice'] === 'forwarded') return json(inbox.ackDeparture(me, b, body['at']));
          // A return waits for the session that posted the card until that session shows it to its model, and this names
          // the return, so a card returned twice keeps one live notice at a time.
          if (body?.['notice'] === 'returned') return json(inbox.ackReturn(me, b, body['at']));
          return json(inbox.ack(me, b));
        case 'patch':
          // pullRequests is its own parameter, beside the text edits: null or an empty array clears it, and leaving it out
          // keeps the card's.
          return json(withWarning(publicCard(await inbox.patchCardChecked(me, b, body['edits'] as { old: string; new: string }[], body['field'] as string | undefined, body['pullRequests'] as PullRequest | PullRequest[] | null | undefined, typeof body['agent'] === 'string' ? body['agent'] : undefined))));
        case 'status':
          return json(publicCard(inbox.setStatus(me, b, String(body['status'] ?? ''))));
        case 'triage-feedback':
          return json(publicCard(inbox.triageFeedback(me, b, body)));
        case 'tags':
          // A null JSON body has no tags to merge, and the route says so rather than failing on a property read.
          return json(publicCard(inbox.tagCard(me, b, body?.['tags'])));
        case 'claim':
          return json(publicCard(inbox.claim(me, b, String(body['agent'] ?? ''))));
        case 'reassign':
          return json(publicCard(inbox.reassign(me, b, body ?? {})));
        case 'hand-over':
          // The person hands the card itself to an agent they pick, which takes it and its answer.
          // With `answer`, the card takes what the person filled in with it.
          return json(publicCard(body?.['answer'] === undefined ? inbox.handOver(me, b, body ?? {}) : await inbox.handOverWithAnswer(me, b, body)));
        case 'forward':
          // The person forwards a copy of the card to an agent they pick, with the note they write. The card stays with
          // its own agent, which keeps its answer, and nothing tells it the card moved, because nothing moved.
          return json(await inbox.forward(me, b, body ?? {}), 201);
        case 'draw-fault':
          return json(publicCard(inbox.drawFault(me, b, body)));
        case 'return':
          // An extension on card.changed sends an open card back to its agent, with the change that broke it.
          return json(publicCard(inbox.returnCard(me, b, String(body?.['name'] ?? ''), String(body?.['reason'] ?? ''))));
        case 'force':
          owner(); return json(inbox.force(b));
        case 'release':
          owner(); return json(publicCard(inbox.release(b)));
        case 'start':
          // The card's command: the person asks the spawner that serves the card's host to resume its session.
          owner(); return json({ start: inbox.requestStart(me, b, { why: 'command' }) }, 201);
        case 'reopen':
          owner(); return json(publicCard(inbox.reopen(me, b)));
        case 'open': {
          owner();
          if (options.openOrigin) await options.openOrigin(inbox.getCard(b));
          else await inbox.focusThroughSpawner(b);
          return json({ ok: true });
        }
      }
    }
    return json({ error: 'not found' }, 404);
  }

  return async (req) => {
    try {
      return await route(req);
    } catch (e) {
      if (e instanceof InboxError) return json({ error: e.message }, e.status, e.retryAfter ? { 'retry-after': String(e.retryAfter) } : {});
      if (e instanceof KeyNeeded) return keyNeeded();
      const ref = randomId(4);
      (options.log ?? ((line: string) => console.error(line)))(await failureLine(ref, req, e, options.logMessages === true));
      // The page ends this with its own full stop. What threw stays in the log.
      return json({ error: `the inbox failed and logged it as ${ref}. Try again in a moment` }, 500);
    }
  };
}
