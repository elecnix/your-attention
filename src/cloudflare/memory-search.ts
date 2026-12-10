// Search over the opened cards in memory, for a sealed inbox, which keeps no full-text table. It ranks as the table did:
// SQLite FTS5 with its unicode61 tokenizer, each query word a prefix phrase, and the bm25 rank, so a search finds and
// orders the same cards whether the inbox is sealed or not.
import type { SearchHit } from '../core/storage.ts';

/** bm25's constants in FTS5. */
const K1 = 1.2;
const B = 0.75;

/** The tokens of a text as unicode61 makes them: runs of letters, digits and private-use characters, folded to lower
 * case, with the diacritics of Latin letters removed. Its default, remove_diacritics=1, leaves them on other scripts,
 * so "й" stays apart from "и". Lowercasing is not the fold: unicode61 ends a Greek word with σ where lowercasing ends it
 * with ς, and folds µ and ſ to μ and s where lowercasing leaves them, so those three fold here as well. */
export function tokens(text: string): string[] {
  return (withoutLatinDiacritics(text).toLowerCase().replace(/ς/g, 'σ').replace(/µ/g, 'μ').replace(/ſ/g, 's').match(/[\p{L}\p{N}\p{Co}]+/gu) ?? []);
}

function withoutLatinDiacritics(text: string): string {
  return text.normalize('NFC').replace(/\p{Script=Latin}\p{M}*/gu, (letter) => letter.normalize('NFD').replace(/\p{M}/gu, ''));
}

interface Doc {
  card: string;
  tokens: string[];
}

/** The searchable texts, by card, in the order each card was first indexed, which is the table's row order. */
export class MemorySearch {
  private readonly docs = new Map<string, Doc>();

  index(card: string, text: string): void {
    // The table gives a card a new row when its text comes back after a removal, so it moves to the end.
    if (!text) { this.docs.delete(card); return; }
    const doc = this.docs.get(card);
    if (doc) doc.tokens = tokens(text);
    else this.docs.set(card, { card, tokens: tokens(text) });
  }

  clear(): void {
    this.docs.clear();
  }

  /** The query as the table read it: each word with `"%_` removed is a phrase whose last token is a prefix. */
  search(query: string, limit: number): SearchHit[] {
    const words = query.split(/\s+/).map((w) => w.replace(/["%_]/g, '')).filter(Boolean);
    if (!words.length) return [];
    const phrases = words.map(tokens).filter((p) => p.length);
    // A word with no token, such as a lone dash, is a phrase that matches nothing in the table.
    if (phrases.length < words.length) return [];
    const docs = [...this.docs.values()];
    const n = docs.length;
    if (!n) return [];
    const avg = docs.reduce((s, d) => s + d.tokens.length, 0) / n;
    const hits = docs.map((d) => phrases.map((p) => count(d.tokens, p)));
    const idf = phrases.map((_, i) => {
      const having = hits.filter((h) => (h[i] ?? 0) > 0).length;
      const v = Math.log((n - having + 0.5) / (having + 0.5));
      return v <= 0 ? 1e-6 : v;
    });
    const found: { card: string; rank: number; order: number }[] = [];
    docs.forEach((d, order) => {
      const h = hits[order]!;
      if (h.some((f) => f === 0)) return;
      let score = 0;
      h.forEach((f, i) => { score += idf[i]! * (f * (K1 + 1)) / (f + K1 * (1 - B + B * d.tokens.length / avg)); });
      found.push({ card: d.card, rank: -score, order });
    });
    found.sort((a, b) => a.rank - b.rank || a.order - b.order);
    return found.slice(0, limit).map(({ card, rank }) => ({ card, rank }));
  }
}

/** How many times a phrase occurs in the tokens, its last token matched as a prefix. */
function count(doc: string[], phrase: string[]): number {
  let n = 0;
  const last = phrase.length - 1;
  for (let i = 0; i + last < doc.length; i++) {
    let ok = true;
    for (let j = 0; j <= last && ok; j++) {
      const t = doc[i + j]!;
      ok = j === last ? t.startsWith(phrase[j]!) : t === phrase[j];
    }
    if (ok) n++;
  }
  return n;
}
