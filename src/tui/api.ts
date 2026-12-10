// The terminal client talks to the inbox the way the page does, as the owner: GET /v1/state, the page socket for live
// changes, and the answer, open, focus and presence routes. It finds the inbox like the other commands: the
// YOUR_ATTENTION_URL and YOUR_ATTENTION_TOKEN variables, then the owner pairing from `your-attention pair --role owner`,
// then the inbox on this machine with its owner-token file. An inbox with a PIN asks for it. The client derives the key
// from it, as the page does, and sends only the key. It keeps the unlock token in memory only, and never stores, prints
// or sends the PIN.
import fs from 'node:fs';
import path from 'node:path';
import WebSocket from 'ws';
import type { CardDetail } from '../../web/details.js';
import type { InboxState } from '../../web/queue.js';
import { ownerPairing } from '../client.ts';
import { pinKey } from '../core/pin.ts';
import { homeDir } from '../node/home.ts';
import { InboxOpener, keyForUrl, pairingApprovalKey } from '../inbox-key.ts';
import type { Sealed } from '../core/types.ts';

export interface OwnerConfig { url: string; token: string; source: string }

/** The inbox and an owner token, or a sentence that says what to do. */
export function ownerConfig(env: NodeJS.ProcessEnv = process.env, home = homeDir()): OwnerConfig | string {
  const url = env['YOUR_ATTENTION_URL'];
  const token = env['YOUR_ATTENTION_TOKEN'];
  if (url && token) return { url: url.replace(/\/$/, ''), token, source: 'YOUR_ATTENTION_URL' };
  const read = (f: string): string | undefined => { try { return fs.readFileSync(path.join(home, f), 'utf8').trim(); } catch { return undefined; } };
  const paired = ownerPairing(home);
  if (paired) return { url: paired.url, token: paired.token, source: paired.source };
  const server = read('server.json');
  const owner = read('owner-token');
  if (server && owner) {
    try {
      return { url: (JSON.parse(server) as { url: string }).url.replace(/\/$/, ''), token: owner, source: path.join(home, 'owner-token') };
    } catch { /* a server.json cut short: the inbox is not running */ }
  }
  return 'No inbox found. Start one with `your-attention start`, pair this machine as the owner with `your-attention pair <url> --role owner`, or set YOUR_ATTENTION_URL and YOUR_ATTENTION_TOKEN.';
}

export class ApiError extends Error {
  status: number;
  body: Record<string, unknown>;
  constructor(status: number, body: Record<string, unknown>) {
    super(typeof body['error'] === 'string' ? body['error'] : `the inbox answered ${status}`);
    this.status = status;
    this.body = body;
  }
}

export class InboxApi {
  readonly url: string;
  private readonly token: string;
  /** The unlock token of an inbox with a PIN, for this process only. */
  private unlock: string | undefined;
  readonly viewer = `tui-${Math.random().toString(36).slice(2, 12)}`;
  /** Opens a sealed inbox that locked, with the key the owner pairing of this address keeps. */
  private readonly opener: InboxOpener;
  /** The key of a sealed inbox, which an approval of a pairing seals to the session that asked. */
  readonly #key: string | undefined;

  constructor(config: { url: string; token: string; key?: string | undefined }) {
    this.url = config.url;
    this.token = config.token;
    this.#key = config.key ?? keyForUrl(config.url);
    this.opener = new InboxOpener(config.token, this.#key);
  }

  /** What an answer to card `id` carries beside its values: on a pairing card that the person approves, the inbox's key
   * sealed to the public key the pairing sent, which only the single-card read carries. Nothing for any other answer. */
  async answerExtras(id: string, values: Record<string, unknown>): Promise<{ key?: Sealed }> {
    const choice = [values['choice']].flat()[0];
    if (!id.startsWith('pair-') || choice !== 'approve' || this.#key === undefined) return {};
    const { card } = await this.call<{ card: { id: string; publicKey?: unknown } }>('GET', `/v1/cards/${encodeURIComponent(id)}`);
    const key = await pairingApprovalKey(card, choice, this.#key);
    return key ? { key } : {};
  }

  private headers(json: boolean): Record<string, string> {
    const h: Record<string, string> = { authorization: `Bearer ${this.token}`, 'x-your-attention': '1' };
    if (json) h['content-type'] = 'application/json';
    if (this.unlock) h['x-your-attention-unlock'] = this.unlock;
    return h;
  }

  async call<T = Record<string, unknown>>(method: string, route: string, body?: unknown): Promise<T> {
    const res = await this.opener.fetch(this.url, route, { method, headers: this.headers(body !== undefined), body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(15_000) });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) throw new ApiError(res.status, data);
    return data as T;
  }

  state(): Promise<InboxState> {
    return this.call<InboxState>('GET', '/v1/state');
  }

  /** The whole card, its answer and its state. GET /v1/state sends only summaries. A body the inbox sent no fallback for,
   * as the hosted inbox never does, gets one here, and the inbox hears of its faults as from the page. */
  async card(id: string): Promise<CardDetail> {
    const d = await this.call<CardDetail>('GET', `/v1/cards/${encodeURIComponent(id)}`);
    if (d.card.body === undefined || d.card.bodyFallback || d.card.kind === 'system') return d;
    const { fallbackBody } = await import('../adapters/openui-body.ts');
    const fallback = fallbackBody(d.card.body);
    if (!fallback) return d;
    if (!d.card.closed) this.post(`/v1/cards/${encodeURIComponent(id)}/draw-fault`, { version: d.card.version, body: fallback.faults }).catch(() => {});
    return { ...d, card: { ...d.card, bodyFallback: fallback } };
  }

  post(route: string, body: unknown = {}): Promise<Record<string, unknown>> {
    return this.call('POST', route, body);
  }

  /** The text of an attached file. */
  async file(id: string): Promise<string> {
    const res = await this.opener.fetch(this.url, `/v1/attachments/${encodeURIComponent(id)}`, { headers: this.headers(false), signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new ApiError(res.status, {});
    return res.text();
  }

  /** Unlock an inbox that has a PIN. The answer says how many tries are left, or until when the inbox waits. */
  async unlockWith(pin: string): Promise<void> {
    const s = await this.call<{ salt?: string | null; iterations?: number }>('GET', '/v1/pin');
    const r = await this.call<{ unlock?: string }>('POST', '/v1/unlock', { key: await pinKey(pin, s.salt ?? '', Number(s.iterations)) });
    if (typeof r.unlock === 'string') this.unlock = r.unlock;
  }

  /** Tell the inbox what the person sees, as each page does. */
  report(fields: { visible?: boolean; active?: boolean; focus?: string | null }): void {
    this.post(`/v1/person/${this.viewer}`, fields).catch(() => {});
  }

  /**
   * Follow the page events: the page socket, with the event stream when the socket never opens. `onEvent` gets each
   * event type and the event; `onUp` says whether the inbox answers. `onOpen` runs each time the socket or the stream
   * opens, and sends a `change` by default, so the client refetches what it missed. Without `viewer`, the client follows
   * the events without counting as a page that someone looks at. Returns a function that stops.
   */
  live(onEvent: (type: string, event?: Record<string, unknown>) => void, onUp: (up: boolean, code?: number) => void, opts: { viewer?: boolean; onOpen?: () => void } = {}): () => void {
    const onOpen = opts.onOpen ?? (() => onEvent('change'));
    const viewer = opts.viewer === false ? '' : `viewer=${this.viewer}`;
    let stopped = false;
    let ws: WebSocket | undefined;
    let ping: ReturnType<typeof setInterval> | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let last = 0;
    let sse: AbortController | undefined;
    const watchdog = setInterval(() => { if (Date.now() - last > 5000) onUp(false); }, 1000);
    const beat = () => { last = Date.now(); onUp(true); };
    const overStream = async () => {
      sse = new AbortController();
      try {
        const res = await this.opener.fetch(this.url, `/v1/events?${viewer}`, { headers: this.headers(false), signal: sse.signal });
        if (!res.ok || !res.body) throw new Error(String(res.status));
        onOpen();
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let buf = '';
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let at;
          while ((at = buf.indexOf('\n\n')) >= 0) {
            const chunk = buf.slice(0, at);
            buf = buf.slice(at + 2);
            const type = /^event: (.+)$/m.exec(chunk)?.[1];
            if (type === 'beat') beat();
            else if (type) { beat(); onEvent(type, parsed(/^data: (.+)$/m.exec(chunk)?.[1])); }
          }
        }
      } catch { /* the stream ended or failed: try again */ }
      // The socket again: one that failed once may open now, and an inbox that serves no event stream, as the hosted
      // one does, answers the stream with 410 each time.
      if (!stopped) retry = setTimeout(overSocket, 1000);
    };
    const overSocket = async () => {
      // A socket of a locked inbox never opens, so a locked inbox opens first. One that cannot open is tried again.
      await this.opener.openIfLocked(this.url).catch(() => undefined);
      if (stopped) return;
      let opened = false;
      // The inbox reads a socket's unlock token from its address only, as for the page.
      const u = `${this.url.replace(/^http/, 'ws')}/v1/ws?page=1${viewer ? `&${viewer}` : ''}${this.unlock ? `&unlock=${encodeURIComponent(this.unlock)}` : ''}`;
      ws = new WebSocket(u, { headers: this.headers(false) });
      ws.on('open', () => {
        opened = true;
        beat();
        onOpen();
        const send = () => { if (ws?.readyState === WebSocket.OPEN) ws.send('{"type":"ping"}'); };
        send();
        ping = setInterval(send, 2000);
      });
      ws.on('message', (d) => {
        const event = parsed(String(d));
        const type = typeof event?.['type'] === 'string' ? event['type'] : undefined;
        if (type === 'beat' || type === 'pong') beat();
        // A sealed inbox that locked keeps the socket and says so with this frame, when it holds a change it cannot read
        // or a message it could not take. This client sends only pings, which a locked inbox answers, so opening the
        // inbox is all the frame asks for. Without the key the socket waits, since the page may open the inbox.
        else if (type === 'locked') { beat(); this.opener.open(this.url).catch(() => {}); }
        else if (type) { beat(); onEvent(type, event); }
      });
      ws.on('error', () => {});
      ws.on('close', (code) => {
        clearInterval(ping);
        if (stopped) return;
        onUp(false, code);
        if (!opened) { void overStream(); return; }
        retry = setTimeout(overSocket, 1000);
      });
    };
    void overSocket();
    return () => {
      stopped = true;
      clearInterval(watchdog);
      clearInterval(ping);
      clearTimeout(retry);
      sse?.abort();
      if (ws) { ws.removeAllListeners('close'); ws.on('close', () => {}); ws.close(); }
    };
  }
}

/** A JSON object from the inbox, or undefined for anything else. */
function parsed(text: string | undefined): Record<string, unknown> | undefined {
  try {
    const v: unknown = JSON.parse(text ?? '');
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}
