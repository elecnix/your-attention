// One agent connection over a WebSocket, for any platform. The platform calls
// `message` for each text frame and `close` when the socket closes.
//
// Client to inbox: {type: "auth", token} first when the client cannot send an
// Authorization header, then {type: "ack", card}, {type: "ping"}, and {type: "origin", origin} when the session
// it runs for changed, such as a rename.
// Inbox to client: the same events as the stream, and {type: "pong"}.
import type { Caller, Inbox } from './inbox.ts';
import { connectionOrigin } from './origin.ts';

/** The frames a socket may send in a minute. A socket past it closes, since each frame wakes the inbox. */
export const FRAMES_PER_MINUTE = 120;

/** Counts a socket's frames in the current minute. */
export function frameBudget(now: () => number = Date.now): () => boolean {
  let start = now();
  let count = 0;
  return () => {
    if (now() - start >= 60_000) { start = now(); count = 0; }
    return ++count <= FRAMES_PER_MINUTE;
  };
}

export interface SocketLike {
  send(text: string): void;
  close(code?: number, reason?: string): void;
}

export interface AgentSocket {
  message(text: string): Promise<void>;
  close(): void;
  readonly authenticated: boolean;
  /** The client, once it authenticated, so a platform can keep it with a hibernating socket. */
  readonly caller: Caller | undefined;
  /** The origin the client reported last, at connect or in an origin frame, so a platform can keep it with a
   * hibernating socket and rebuild the connection with the session's current name. */
  readonly origin: unknown;
}

/** `resumed` marks a socket that was already open and signed in before the platform rebuilt it, as a Durable Object does
 * when it wakes: the client keeps the same connection, so it gets no second `hello`. `channelOff` says the session
 * discards channel notifications. `origin` says where the session runs, for the agent's presence row. */
export interface SocketOpts {
  resumed?: boolean;
  channelOff?: boolean;
  origin?: unknown;
  /** A consultation, which connected with deliver=off and never takes an answer. */
  deliverOff?: boolean;
  /** The series of the run, which takes the cards of a run of the same series that has gone. */
  series?: string;
}

export function agentSocket(inbox: Inbox, agent: string, ws: SocketLike, caller?: Caller, instance?: string, opts: SocketOpts = {}): AgentSocket {
  let me = caller;
  let origin = opts.origin;
  let disconnect: (() => void) | undefined;
  const allow = frameBudget();
  const start = (c: Caller, quiet: boolean): void => {
    // A spawner token opens only its own socket, whether it came in the upgrade's header or in an auth frame.
    if (c.role === 'spawner') return ws.close(4403, 'a spawner token opens only its socket at /v1/ws?spawner=<id>');
    me = c;
    disconnect = inbox.connect(c, agent, (ev) => ws.send(JSON.stringify(ev)), instance, { resumed: quiet, channelOff: opts.channelOff ?? false, origin, deliverOff: opts.deliverOff ?? false, ...(opts.series ? { series: opts.series } : {}) });
  };
  if (me) start(me, opts.resumed ?? false);
  return {
    async message(text) {
      if (!allow()) return ws.close(4429, `more than ${FRAMES_PER_MINUTE} frames a minute`);
      let msg: { type?: string; token?: string; card?: string; origin?: unknown } | null;
      try { msg = JSON.parse(text) as typeof msg; } catch { return ws.close(1003, 'frames must be JSON'); }
      if (!msg || typeof msg !== 'object') return ws.close(1003, 'frames must be JSON objects');
      if (!me) {
        const token = msg.type === 'auth' ? await inbox.authenticate(msg.token) : undefined;
        if (!token) return ws.close(4401, 'send {type: "auth", token} first');
        return start({ token: token.id, role: token.role }, false);
      }
      if (msg.type === 'ping') return ws.send('{"type":"pong"}');
      if (msg.type === 'ack' && msg.card) {
        try { inbox.ack(me, msg.card); } catch (e) { ws.send(JSON.stringify({ type: 'error', error: (e as Error).message })); }
      }
      if (msg.type === 'origin') {
        // The socket keeps what it was told even when the row already had it, as it does after another connection of
        // the same session reported the rename first: a wake rebuilds this connection from it.
        try { inbox.reportOrigin(me, agent, msg.origin); origin = connectionOrigin(msg.origin) ?? origin; } catch (e) { ws.send(JSON.stringify({ type: 'error', error: (e as Error).message })); }
      }
    },
    close() {
      disconnect?.();
      disconnect = undefined;
    },
    get authenticated() {
      return me !== undefined;
    },
    get caller() {
      return me;
    },
    get origin() {
      return origin;
    },
  };
}

/** The inbox page over a WebSocket, for the owner: the same events as GET /v1/events. The page sends {type: "ping"} and gets {type: "pong"}.
 * A page that signed in with a cookie or a link token passes `guard`, with the unlock token it opened with, so the socket closes when the PIN changes. */
export function pageSocket(inbox: Inbox, ws: SocketLike, viewer?: string, guard?: { unlock: string | undefined }): { message(text: string): void; close(): void } {
  const allow = frameBudget();
  const stop = inbox.subscribePage((ev) => ws.send(JSON.stringify(ev)), viewer, guard ? { unlock: guard.unlock, close: () => ws.close(4423, 'the PIN changed: unlock again') } : undefined);
  return {
    message(text) {
      if (!allow()) return ws.close(4429, `more than ${FRAMES_PER_MINUTE} frames a minute`);
      if (text.includes('"ping"')) ws.send('{"type":"pong"}');
    },
    close: stop,
  };
}
