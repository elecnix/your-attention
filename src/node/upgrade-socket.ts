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
import type { Duplex } from 'node:stream';

/** Keep an upgrade socket's errors from ending the process, for as long as it is open. */
export function guardUpgrade(socket: Duplex): void {
  socket.on('error', () => socket.destroy());
}
