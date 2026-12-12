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
