// A spawner socket and a paired spawner for the inbox tests: the pairing card, the approval, the token, and the hello
// that lists the harnesses it starts. The answer-route and start-target tests both open one, so the code lives here.
import { Inbox } from '../../src/core/inbox.ts';
import { spawnerSocket } from '../../src/core/spawners.ts';

/** The owner credential of a test inbox. */
export const testOwner = { token: 'to', role: 'owner' } as const;

/** What the inbox sends on a spawner socket, kept for the test to read. */
export class FakeWs {
  sent: Record<string, unknown>[] = [];
  send(text: string) { this.sent.push(JSON.parse(text) as Record<string, unknown>); }
  close() {}
  of(type: string) { return this.sent.filter((f) => f['type'] === type); }
}

/**
 * Pair a spawner with `inbox`, approve it as the person, open its socket with that token, and say hello for `hosts`
 * with the harnesses it starts. The socket stays open on the returned `ws`, so the test reads the frames it gets.
 */
export async function openSpawner(inbox: Inbox, opts: { hosts?: string[]; harnesses?: string[]; capabilities?: string[]; id?: string } = {}): Promise<{ ws: FakeWs; conn: ReturnType<typeof spawnerSocket> }> {
  const hosts = opts.hosts ?? ['hawthorne'];
  const ws = new FakeWs();
  const p = inbox.requestPairing('bellwether', 'spawner', hosts);
  await inbox.answer(`pair-${p.id}`, { values: { choice: 'approve' }, by: testOwner });
  const token = await inbox.authenticate(inbox.collectPairing(p.id).token ?? '');
  const conn = spawnerSocket(inbox, opts.id ?? 'sp1', ws, { token: token!.id, role: token!.role });
  await conn.message(JSON.stringify({ type: 'spawner-hello', protocol: 1, self: hosts[0], hosts, harnesses: opts.harnesses ?? ['claude', 'pi'], capabilities: opts.capabilities ?? ['resume'] }));
  return { ws, conn };
}
