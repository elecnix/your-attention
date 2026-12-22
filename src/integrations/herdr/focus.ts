// Opens a herdr session: the pane a card came from, or one a session link in a card points at.
// It moves focus only: no keys reach the agent.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseSessionLink } from '../../core/session-link.ts';
import type { Card } from '../../core/types.ts';
import type { Herdr } from './blocked.ts';

const runHerdr: Herdr = (...args) => new Promise((resolve, reject) => {
  execFile(process.env['HERDR_BIN_PATH'] ?? 'herdr', args, { timeout: 5000 }, (err, out) => (err ? reject(err) : resolve(out)));
});

export async function focusHerdrPane(card: Card, herdr: Herdr = runHerdr): Promise<void> {
  const pane = card.origin?.herdrPane;
  if (!pane || !/^[\w:]+$/.test(pane)) throw new Error('the card has no herdr pane');
  await herdr('agent', 'focus', pane);
}

/** Focus the session a link points at. herdr focuses a pane only through its agent, so a pane with no agent opens its tab. */
export async function focusSessionLink(href: string, herdr: Herdr = runHerdr): Promise<void> {
  const target = parseSessionLink(href);
  if (!target) throw new Error('not a session link');
  const { kind, id } = target;
  if (kind === 'tab' || kind === 'workspace') { await herdr(kind, 'focus', id); return; }
  if (kind === 'agent') { await herdr('agent', 'focus', id); return; }
  try {
    await herdr('agent', 'focus', id);
  } catch {
    const tab = (JSON.parse(await herdr('pane', 'get', id)) as { result: { pane: { tab_id: string } } }).result.pane.tab_id;
    await herdr('tab', 'focus', tab);
  }
}

/** The fingerprint herdr-links puts in a link for the herdr socket at `socket`: the SHA-256 of its real path, device,
 * inode and change time, so a link stops matching once herdr makes the socket again. Undefined when there is no socket. */
function socketFingerprint(socket: string): string | undefined {
  try {
    const m = fs.statSync(socket, { bigint: true });
    const real = JSON.stringify(fs.realpathSync(socket)).replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
    return createHash('sha256').update(`[${real},${m.dev},${m.ino},${m.ctimeNs}]`).digest('hex');
  } catch {
    return undefined;
  }
}

/** Focus a link that arrived from another machine's page. A link with a session fingerprint must carry this herdr's. */
export async function focusOwnSessionLink(href: string, herdr: Herdr = runHerdr, socket = process.env['HERDR_SOCKET_PATH'] ?? path.join(os.homedir(), '.config', 'herdr', 'herdr.sock')): Promise<void> {
  const named = parseSessionLink(href) && /\/v1\/([0-9a-f]{64})\//.exec(href)?.[1];
  if (named && named !== socketFingerprint(socket)) throw new Error('the link belongs to another herdr session');
  await focusSessionLink(href, herdr);
}
