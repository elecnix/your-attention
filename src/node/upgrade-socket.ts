// A socket that has asked to upgrade arrives without the listener that keeps the rest of the server safe.
//
// Node gives every request socket a listener that ignores `ECONNRESET`, which is how an inbox survives a client that
// leaves mid-request. The moment a socket asks to upgrade, Node removes that listener and hands the socket to the
// `upgrade` event with nothing listening on it. `ws` puts one back, but only once its handshake completes, and an
// upgrade the inbox refuses never reaches that point: it ends the socket and waits for the peer's close.
//
// A peer that resets instead of closing, as a page does when its tab reloads or closes during the handshake, makes the
// read fail with `ECONNRESET` on a socket that has no listener, and an unhandled `error` on a socket ends the process.
// In the browser suite that is the whole worker: the inbox it serves, and the test.
//
// The same holds for a WebSocket after its handshake: `ws` closes one whose peer breaks the protocol, and emits `error`
// first. And an upgrade's address is whatever the peer wrote, which need not parse as one.
import type { Duplex } from 'node:stream';
import type { WebSocket } from 'ws';

/** Keep an upgrade socket's errors from ending the process, for as long as it is open. */
export function guardUpgrade(socket: Duplex): void {
  socket.on('error', () => socket.destroy());
}

/** Keep the errors of an accepted WebSocket from ending the process. `ws` has already sent the close code that says what
 * the peer did, and its `close` event follows, which is where each caller lets the connection go. */
export function guardWebSocket(ws: WebSocket): void {
  ws.on('error', () => {});
}

/** The address an upgrade asks for, or nothing after answering 400 to one that is no address, such as `//`. */
export function upgradeUrl(target: string | undefined, socket: Duplex): URL | undefined {
  const at = target ?? '/';
  if (URL.canParse(at, 'http://localhost')) return new URL(at, 'http://localhost');
  refuseUpgrade(socket);
  return undefined;
}

/** Answer an upgrade with a refusal and let its socket go once the answer is out. A peer that sends more than the server
 * reads, or never closes its own side, would otherwise hold it open. */
export function refuseUpgrade(socket: Duplex, status = '400 Bad Request'): void {
  socket.once('finish', () => socket.destroy());
  socket.end(`HTTP/1.1 ${status}\r\n\r\n`);
}
