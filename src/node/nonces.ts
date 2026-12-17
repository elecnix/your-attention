// The nonces a carrier has taken, kept in a file so a restart does not forget them: a payload is good once, and a
// replay after the carrier restarts must fail as it would have before. One JSON line each, mode 0600, flushed before
// `add` returns, which is before the carrier types. A nonce goes once its payload has expired.
import type { Nonces } from '../core/approval-payload.ts';
import { append, readText, rewrite } from './durable.ts';

interface Line { nonce: string; expiresAt: number; id: string | undefined }

const line = (l: Line): string => `${JSON.stringify(l.id === undefined ? { nonce: l.nonce, expiresAt: l.expiresAt } : l)}\n`;

export function fileNonces(file: string, now: () => number = Date.now): Nonces {
  const seen = new Map<string, Line>();
  for (const raw of readText(file).split('\n')) {
    // A line cut short by a crash, or one that is no entry, says nothing, and every other line stands.
    try {
      const e = JSON.parse(raw) as { nonce?: unknown; expiresAt?: unknown; id?: unknown } | null;
      if (typeof e?.nonce === 'string' && typeof e.expiresAt === 'number') seen.set(e.nonce, { nonce: e.nonce, expiresAt: e.expiresAt, id: typeof e.id === 'string' ? e.id : undefined });
    } catch { /* not a whole line */ }
  }
  return {
    has(nonce, id) {
      const took = seen.get(nonce);
      return !!took && took.expiresAt > now() && (id === undefined || took.id !== id);
    },
    add(nonce, expiresAt, id) {
      const at = now();
      const gone = [...seen.values()].filter((l) => l.expiresAt <= at);
      for (const l of gone) seen.delete(l.nonce);
      const next: Line = { nonce, expiresAt, id };
      const replaced = seen.has(nonce);
      seen.set(nonce, next);
      // A file holding an expired nonce, or this nonce again, is written whole; otherwise the line joins the end.
      if (gone.length || replaced) rewrite(file, [...seen.values()].map(line).join(''));
      else append(file, line(next));
    },
  };
}
