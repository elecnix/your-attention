// Where a session runs, as a card and a connection report it.
import { shortHostName } from './spawners.ts';
import type { Origin, PresenceOrigin } from './types.ts';

const ORIGIN_FIELDS = ['harness', 'session', 'name', 'handle', 'host', 'machine', 'cwd', 'herdrPane', 'herdrWorkspace', 'herdrTab'] as const;

/** The origin fields a presence row keeps: what labels a session on a card, what opens its pane, and the workspace the
 * Agents section groups it by. The tab label stays a card's, since the list groups by the workspace alone. */
const PRESENCE_ORIGIN_FIELDS = ['harness', 'session', 'name', 'handle', 'host', 'machine', 'herdrPane', 'herdrWorkspace'] as const;

/** The origin fields the page knows, each a string of at most 200 characters. */
export function cleanOrigin(origin: unknown): Origin | undefined {
  if (!origin || typeof origin !== 'object') return undefined;
  const out: Origin = {};
  for (const k of ORIGIN_FIELDS) {
    const v = (origin as Record<string, unknown>)[k];
    if (v !== undefined && v !== null && v !== '') out[k] = String(v).slice(0, 200);
  }
  // The protocol names a machine by its short name; a client that reports the
  // full `.local` name must still match a spawner that paired for the short
  // one, so the origin keeps the short form.
  if (out.host) out.host = shortHostName(out.host);
  return Object.keys(out).length ? out : undefined;
}

/** The origin a connection reports, as its presence row keeps it: the fields that label the session and open its pane. */
export function connectionOrigin(origin: unknown): PresenceOrigin | undefined {
  if (!origin || typeof origin !== 'object') return undefined;
  const out: PresenceOrigin = {};
  for (const k of PRESENCE_ORIGIN_FIELDS) {
    const v = (origin as Record<string, unknown>)[k];
    if (v !== undefined && v !== null && v !== '') out[k] = String(v).slice(0, 200);
  }
  if (out.host) out.host = shortHostName(out.host);
  return Object.keys(out).length ? out : undefined;
}
