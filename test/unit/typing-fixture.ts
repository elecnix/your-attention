// A stand-in machine client for tests of what the inbox asks and records. It serves every machine unless told not to.
import { carrier, memoryJournal, TypeRefusal, type TypingClient } from '../../src/core/typing.ts';
import type { TypeFailure } from '../../src/core/typing.ts';

export function typing(over: Partial<TypingClient> = {}): TypingClient {
  return { serves: () => true, type: async (r) => ({ type: 'type-sent', id: r.id, at: Date.now() }), recall: () => undefined, ...over };
}

/** A carrier over a `send` that records or waits. `refuse` stands for a check that fails before any typing. */
export function sending(send: (pane: string, text: string) => Promise<void>, refuse?: { reason: TypeFailure; message: string }): TypingClient {
  return {
    serves: () => true,
    ...carrier({
      open: async (pane, text) => {
        if (refuse) throw new TypeRefusal(refuse.reason, refuse.message);
        return () => send(pane, text);
      },
    }, memoryJournal()),
  };
}

/** A client whose sends wait for the test, to answer the card again while one is in flight. */
export function held(): TypingClient & { sent: [string, string][]; release: () => void } {
  const list: [string, string][] = [];
  let open!: () => void;
  const gate = new Promise<void>((resolve) => { open = resolve; });
  return { sent: list, ...sending(async (pane, text) => { await gate; list.push([pane, text]); }), release: () => open() };
}

/** Wait until the inbox reached the state a test acts on, rather than guessing a moment it cannot see. */
export async function until<T>(read: () => T | undefined): Promise<T> {
  for (let n = 0; n < 10_000; n++) {
    const seen = read();
    if (seen) return seen;
    await new Promise((r) => setImmediate(r));
  }
  throw new Error('the inbox never reached the state the test waits for');
}
