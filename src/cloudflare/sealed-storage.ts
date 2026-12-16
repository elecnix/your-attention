// The storage of a hosted inbox, sealed under the key its clients keep. SPEC.md, "A sealed hosted inbox", says what
// the person gets from it.
//
// An inbox that is not sealed passes every call to the Durable Object's SQLite and to R2, as it always did. A sealed
// inbox is locked or open. Locked: the object woke without the key, so it reads the readable fields of a row and
// deletes rows, and nothing else. Open: a client sent the key, and each call opens or seals its own row inside the call,
// synchronously, as `Storage` requires, with node:crypto (row-seal.ts). A row stays opened in memory once read, and a
// collection opens whole the first time it is listed, until the object locks. A write stores its ciphertext in the
// same call, so the platform's output gate holds each answer and frame until that write is stored, as on an inbox
// that is not sealed.
//
// The key, the keys derived from it and the opened rows live in this object's memory only. An object that sleeps loses
// them, and `lock` drops them.
import type { Answer, Card } from '../core/types.ts';
import type { BlobStore, Collection, SearchHit, Storage } from '../core/storage.ts';
import { rowsOf } from '../core/storage.ts';
import type { CardSummary } from '../core/summary.ts';
import { same } from '../core/crypto.ts';
import { InboxKeys, KeyNeeded, valuePlace } from '../core/store-seal.ts';
import { MemorySearch } from './memory-search.ts';
import { RowKeys, base64, rowKeyCheck } from './row-seal.ts';
import { DurableSqlStorage, type BucketLike, type SqlLike } from './storage.ts';

/** Collections whose rows stay readable on a sealed inbox. A locked inbox signs clients in and pairs with them, the
 * one-time code keys are ciphertext already under a secret the inbox never holds, and a `live` row holds only a card's
 * ids, flags and deadlines, which the expiry at open reads without opening a row. */
const PLAIN = new Set<string>(['tokens', 'pairings', 'cleared', 'otpsealed', 'live']);

/** Rows of `meta` that stay readable: the inbox id, the markers that say a migration already ran, so a locked inbox
 * starts without reading a card, the usage counts, sign-in codes, the purge's own bookkeeping, which a locked alarm
 * writes, and the marker that a locked alarm told the sockets so. */
const PLAIN_META = new Set(['inbox-id', 'dialog-marked', 'priority-tag-removed', 'summaries', 'live-index', 'live-clock', 'telemetry', 'uploaded-bytes', 'signin-guesses', 'purge-continue', 'pending-file-deletes']);
const PLAIN_META_PREFIX = ['signin:', 'reads:'];

/** The collection under which a sealed inbox keeps each card's searchable text, sealed like any other row. */
const SEARCH = '_search';

/** The content type of a sealed object in R2, which says nothing of the file's own. */
export const SEALED_FILE_TYPE = 'application/vnd.your-attention.sealed';

export function sealedRow(collection: string, id: string): boolean {
  if (collection === 'meta') return !PLAIN_META.has(id) && !PLAIN_META_PREFIX.some((p) => id.startsWith(p));
  return !PLAIN.has(collection);
}

/** The collections with one row for each card. Their rows are stored under the card's own id, which their readable
 * fields show anyway, so a locked inbox finds a card's row as an open one does. Every other sealed row is stored under
 * an HMAC of its id. */
const BY_CARD = new Set(['cards', 'answers']);

/** Every state read lists the summaries whole, so a sealed inbox keeps them in a few sealed pages rather than one row
 * for each card on show: the first read after an open opens PAGES rows, and a change rewrites one page. A summary's
 * page comes from its keyed row id, so the page says nothing of the card. Each page lists the readable fields of its
 * summaries, and a locked purge removes a summary from that list and names it under `dropped`. The first read of the page
 * after an open writes it back without that summary. */
const PAGED = 'summaries';
const PAGES = 8;
const pageName = (p: number) => `page ${p}`;

/** The readable part of a page: each summary's readable fields, and the summaries a locked purge removed. */
interface PageShown {
  items: Record<string, unknown>[];
  dropped?: string[];
}

/** The readable fields of a sealed row: a card's id, agent, priority, times, expiry and the ids of its files, an
 * answer's file ids, and a summary's times, which its page lists. A locked inbox purges from these. Every other sealed
 * row has none. */
function readable(collection: string, value: unknown): Record<string, unknown> | undefined {
  const files = (list: { id?: string }[] | undefined) => (list ?? []).flatMap((f) => (f.id ? [{ id: f.id }] : []));
  if (collection === 'cards') {
    const c = value as Card;
    return { id: c.id, agent: c.agent, priority: c.priority, createdAt: c.createdAt, updatedAt: c.updatedAt, expiresAt: c.expiresAt, archivedAt: c.archivedAt, attachments: files(c.attachments) };
  }
  if (collection === 'answers') {
    const a = value as Answer & { card?: string };
    return { images: files(a.images), previous: (a.previous ?? []).map((p) => ({ images: files(p.images) })) };
  }
  if (collection === 'summaries') {
    const s = value as CardSummary;
    return { id: s.id, agent: s.agent, priority: s.priority, createdAt: s.createdAt, updatedAt: s.updatedAt, answer: s.answer ? { savedAt: s.answer.savedAt } : undefined };
  }
  return undefined;
}

/** A sealed row as the table holds it: the sealed payload, and the readable fields when its collection has any. */
interface Envelope {
  sealed: string;
  readable?: Record<string, unknown>;
}

const isEnvelope = (v: unknown): v is Envelope => !!v && typeof v === 'object' && typeof (v as Envelope).sealed === 'string';

type Mode = 'plain' | 'locked' | 'open';

const enc = new TextEncoder();
const dec = new TextDecoder();

export class SealedStorage implements Storage {
  private readonly sql: SqlLike;
  private readonly inner: DurableSqlStorage;
  /** What binds each value to this inbox, in its associated data. */
  private readonly place: string;
  private mode: Mode;
  private rowKeys: RowKeys | undefined;
  private fileKeys: InboxKeys | undefined;
  /** The opened rows, by collection then id, as JSON text. A collection listed once holds every row, in write order. */
  private rows = new Map<string, Map<string, string>>();
  /** The collections opened whole. */
  private whole = new Set<string>();
  /** Rows read and found absent, as `collection\nid`, so a second read asks storage nothing. */
  private absent = new Set<string>();
  /** The stored id of each row, both ways, so a call makes each HMAC once. */
  private rowIds = new Map<string, string>();
  private idOfRow = new Map<string, string>();
  /** The searchable texts, opened at the first search. */
  private texts: Map<string, string> | undefined;
  private finder: MemorySearch | undefined;
  /** Set inside `tolerate` on a locked store. */
  private building = false;
  /** Set inside `skim`. */
  private skimming = false;
  /** On a locked inbox, the page of each summary, by the card id, read from the pages at the first locked lookup. */
  private lockedPages: Map<string, string> | undefined;
  /** The opened pages of summaries, by page, each a map of summary id to JSON text. */
  private pages = new Map<number, Map<string, string>>();

  constructor(sql: SqlLike, place: string) {
    this.sql = sql;
    this.place = place;
    sql.exec('CREATE TABLE IF NOT EXISTS seal (k TEXT PRIMARY KEY, v TEXT NOT NULL)');
    this.mode = this.check() === undefined ? 'plain' : 'locked';
    this.inner = new DurableSqlStorage(sql, { search: this.mode === 'plain' });
  }

  // ---- state ----

  get sealed(): boolean { return this.mode !== 'plain'; }
  get locked(): boolean { return this.mode === 'locked'; }

  /** How many rows this open opened, which a test reads to show what a request costs. */
  get openedRows(): number { return this.rowKeys?.opened ?? 0; }

  private check(): string | undefined {
    const row = this.sql.exec("SELECT v FROM seal WHERE k = 'check'").toArray()[0];
    return row ? String(row['v']) : undefined;
  }

  /** Whether file bytes still wait to be sealed: the seal stores the rows first, then each file. */
  filesPending(): boolean {
    return this.sql.exec("SELECT v FROM seal WHERE k = 'files'").toArray()[0]?.['v'] === 'pending';
  }

  filesDone(): void {
    this.sql.exec("DELETE FROM seal WHERE k = 'files'");
  }

  /** The keys of an open inbox, which the file store seals with. */
  openKeys(): InboxKeys {
    if (this.mode !== 'open' || !this.fileKeys) throw new KeyNeeded();
    return this.fileKeys;
  }

  /** Run what a locked inbox does without its key: build the inbox, find the next purge, or purge. While `run` runs on a
   * locked store, a sealed row without readable fields reads as absent, and a write to a sealed row is dropped, since
   * it could only seal a value made from the readable fields, which the next open makes again from the whole row. */
  tolerate<T>(run: () => T): T {
    this.building = this.mode === 'locked';
    try {
      return run();
    } finally {
      this.building = false;
    }
  }

  /** Run a reader that needs only the readable fields of cards, answers and summaries, such as the purge's deadline,
   * so an open inbox lists those collections without opening their rows. A collection already opened lists whole. */
  skim<T>(run: () => T): T {
    this.skimming = true;
    try {
      return run();
    } finally {
      this.skimming = false;
    }
  }

  /** Forget the key and every opened row. The next open reads them again from storage. */
  lock(): void {
    if (this.mode === 'plain') return;
    this.mode = 'locked';
    this.rowKeys = undefined;
    this.fileKeys = undefined;
    this.forget();
  }

  private forget(): void {
    this.rows = new Map();
    this.whole = new Set();
    this.absent = new Set();
    this.rowIds = new Map();
    this.idOfRow = new Map();
    this.texts = undefined;
    this.finder = undefined;
    this.pages = new Map();
    this.lockedPages = undefined;
  }

  /** Seal an inbox that is not sealed: seal every row and search text, then, in one turn with no await, replace the
   * plain rows and the full-text table with them and store the key check, so storage commits all of it or none. Files
   * follow, in `SealedBlobs.sealExisting`. False when the inbox is sealed already, which a seal that overlapped this
   * one and passed its await first can make it. */
  async seal(key: Uint8Array<ArrayBuffer>): Promise<boolean> {
    if (this.mode !== 'plain') return false;
    const fileKeys = await InboxKeys.derive(key);
    if (this.mode !== 'plain') return false;
    const rowKeys = RowKeys.derive(key);
    // Every value is sealed before the first write, so a value that fails to seal leaves storage as it was.
    const plain = this.inner.rows().filter((r) => r.collection !== SEARCH && sealedRow(r.collection, r.id));
    const sealedRows = plain.filter((r) => r.collection !== PAGED).map((r) => this.envelope(rowKeys, r.collection, r.id, r.value));
    const pages = new Map<number, Map<string, string>>();
    for (const r of plain.filter((r) => r.collection === PAGED)) rowsOf(pages, this.pageOf(rowKeys, r.id)).set(r.id, r.value);
    for (const [p, entries] of pages) sealedRows.push(this.pageEnvelope(rowKeys, p, entries));
    const sealedTexts = this.inner.searchRows().map((r) => this.envelope(rowKeys, SEARCH, r.card, r.text));
    for (const r of plain) this.inner.delete(r.collection as Collection, r.id);
    this.inner.dropSearch();
    for (const w of [...sealedRows, ...sealedTexts]) this.inner.put(w.collection as Collection, w.row, w.env);
    this.sql.exec("INSERT INTO seal (k, v) VALUES ('check', ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v", rowKeyCheck(key));
    this.sql.exec("INSERT INTO seal (k, v) VALUES ('files', 'pending') ON CONFLICT (k) DO UPDATE SET v = excluded.v");
    this.forget();
    this.rowKeys = rowKeys;
    this.fileKeys = fileKeys;
    this.mode = 'open';
    return true;
  }

  /** Open a sealed inbox with its key: derive the keys and compare the key check, and open no row. 'opened' when this
   * call unlocked it, 'open' when it was open already, as after an open that finished during this one's await, and
   * 'refused' for a wrong key, which changes nothing. Only the call that unlocked it builds the inbox again. */
  async open(key: Uint8Array<ArrayBuffer>): Promise<'opened' | 'open' | 'refused'> {
    const stored = this.check();
    if (stored === undefined || !same(stored, rowKeyCheck(key))) return 'refused';
    if (this.mode === 'open') return 'open';
    const fileKeys = await InboxKeys.derive(key);
    if ((this.mode as Mode) === 'open') return 'open';
    this.forget();
    this.rowKeys = RowKeys.derive(key);
    this.fileKeys = fileKeys;
    this.mode = 'open';
    return 'opened';
  }

  // ---- one row ----

  private keys(): RowKeys {
    if (!this.rowKeys) throw new KeyNeeded();
    return this.rowKeys;
  }

  private rowOf(keys: RowKeys, collection: string, id: string): string {
    if (BY_CARD.has(collection)) return id;
    const k = `${collection}\n${id}`;
    let row = this.rowIds.get(k);
    if (row === undefined) {
      row = keys.rowId(collection, id);
      this.rowIds.set(k, row);
      this.idOfRow.set(`${collection}\n${row}`, id);
    }
    return row;
  }

  /** The sealed row of a value given as JSON text: its stored id and its envelope. */
  private envelope(keys: RowKeys, collection: string, id: string, text: string): { collection: string; row: string; env: Envelope } {
    const row = this.rowOf(keys, collection, id);
    const sealed = keys.seal(valuePlace(this.place, collection, row), enc.encode(JSON.stringify([id, text])));
    const shown = collection === SEARCH ? undefined : readable(collection, JSON.parse(text));
    return { collection, row, env: { sealed: base64.encode(sealed), ...(shown ? { readable: shown } : {}) } };
  }

  /** Open a stored row: its own id and its value as JSON text. */
  private openRow(keys: RowKeys, collection: string, row: string, env: Envelope): [string, string] {
    const [id, text] = JSON.parse(dec.decode(keys.open(valuePlace(this.place, collection, row), base64.decode(env.sealed)))) as [string, string];
    this.rowIds.set(`${collection}\n${id}`, row);
    this.idOfRow.set(`${collection}\n${row}`, id);
    return [id, text];
  }

  private readText(collection: Collection, id: string): string | undefined {
    const known = this.rows.get(collection)?.get(id);
    if (known !== undefined) return known;
    if (this.whole.has(collection) || this.absent.has(`${collection}\n${id}`)) return undefined;
    const keys = this.keys();
    const row = this.rowOf(keys, collection, id);
    const env = this.inner.get<unknown>(collection, row);
    if (!isEnvelope(env)) { this.absent.add(`${collection}\n${id}`); return undefined; }
    const [, text] = this.openRow(keys, collection, row, env);
    rowsOf(this.rows, collection).set(id, text);
    return text;
  }

  /** Every row of a sealed collection, opened once, in the order storage holds them, which is write order. */
  private openAll(collection: string): Map<string, string> {
    const known = this.rows.get(collection);
    if (this.whole.has(collection) && known) return known;
    const keys = this.keys();
    const all = new Map<string, string>();
    for (const r of this.inner.rowsOf(collection)) {
      const env = JSON.parse(r.value) as unknown;
      if (!isEnvelope(env)) continue;
      const id = this.idOfRow.get(`${collection}\n${r.id}`);
      const text = id === undefined ? undefined : known?.get(id);
      if (id !== undefined && text !== undefined) { all.set(id, text); continue; }
      const [opened, value] = this.openRow(keys, collection, r.id, env);
      all.set(opened, value);
    }
    this.rows.set(collection, all);
    this.whole.add(collection);
    return all;
  }

  // ---- the pages of summaries ----

  /** The page of a summary, from its keyed row id. */
  private pageOf(keys: RowKeys, id: string): number {
    return parseInt(this.rowOf(keys, PAGED, id).slice(0, 8), 16) % PAGES;
  }

  /** A page opened: its summaries, less the ones a locked purge dropped. A page that names any is written back here, so
   * the sealed value loses them too. A page never written is empty. */
  private page(p: number): Map<string, string> {
    const known = this.pages.get(p);
    if (known) return known;
    const keys = this.keys();
    const row = this.rowOf(keys, PAGED, pageName(p));
    const env = this.inner.get<unknown>(PAGED, row);
    const entries = new Map<string, string>();
    if (isEnvelope(env)) {
      const [, text] = this.openRow(keys, PAGED, row, env);
      const dropped = new Set((env.readable as PageShown | undefined)?.dropped ?? []);
      for (const [id, value] of JSON.parse(text) as [string, string][]) if (!dropped.has(id)) entries.set(id, value);
      if (dropped.size) this.storePage(keys, p, entries);
    }
    this.pages.set(p, entries);
    return entries;
  }

  /** A page sealed as one row, with the readable fields of each of its summaries. */
  private pageEnvelope(keys: RowKeys, p: number, entries: Map<string, string>): { collection: string; row: string; env: Envelope } {
    const row = this.rowOf(keys, PAGED, pageName(p));
    const list = [...entries];
    const sealed = keys.seal(valuePlace(this.place, PAGED, row), enc.encode(JSON.stringify([pageName(p), JSON.stringify(list)])));
    const shown: PageShown = { items: list.map(([, text]) => readable(PAGED, JSON.parse(text))!) };
    return { collection: PAGED, row, env: { sealed: base64.encode(sealed), readable: shown as unknown as Record<string, unknown> } };
  }

  /** Store a page as it now reads. A page with no summary left is deleted. */
  private storePage(keys: RowKeys, p: number, entries: Map<string, string>): void {
    if (entries.size) {
      const w = this.pageEnvelope(keys, p, entries);
      this.inner.put(PAGED, w.row, w.env);
    } else this.inner.delete(PAGED, this.rowOf(keys, PAGED, pageName(p)));
  }

  /** Change one summary: store its page first, so a write that fails leaves memory as storage has it. */
  private writePaged(id: string, text: string | undefined): void {
    const keys = this.keys();
    const p = this.pageOf(keys, id);
    const current = this.page(p);
    if (text === undefined && !current.has(id)) return;
    const next = new Map(current);
    if (text === undefined) next.delete(id);
    else next.set(id, text);
    this.storePage(keys, p, next);
    this.pages.set(p, next);
  }

  /** Every summary, from every page. Storage keeps them in no order of its own, and every reader in core sorts them or
   * counts them, so they come by creation time, as an inbox that is not sealed writes them. */
  private listPaged<T>(): T[] {
    const all: T[] = [];
    for (let p = 0; p < PAGES; p++) for (const text of this.page(p).values()) all.push(JSON.parse(text) as T);
    return all.sort((a, b) => ((a as { createdAt?: number }).createdAt ?? 0) - ((b as { createdAt?: number }).createdAt ?? 0));
  }

  /** The readable fields of every summary, from the pages as storage holds them, which a locked inbox and a skim read. */
  private shownPaged(): { row: string; shown: PageShown }[] {
    return this.inner.rowsOf(PAGED).flatMap((r) => {
      const env = JSON.parse(r.value) as unknown;
      return isEnvelope(env) && env.readable ? [{ row: r.id, shown: env.readable as unknown as PageShown }] : [];
    });
  }

  // ---- the locked view ----

  /** On a locked inbox, the page that holds each summary, by its card id. */
  private pageRows(): Map<string, string> {
    if (!this.lockedPages) {
      this.lockedPages = new Map();
      for (const { row, shown } of this.shownPaged()) for (const item of shown.items) this.lockedPages.set(String(item['id']), row);
    }
    return this.lockedPages;
  }

  private lockedGet<T>(collection: Collection, id: string): T | undefined {
    if (BY_CARD.has(collection)) return this.inner.get<Envelope>(collection, id)?.readable as T | undefined;
    if (collection !== PAGED) return this.building ? undefined : this.lockedRead(collection);
    const row = this.pageRows().get(id);
    const env = row === undefined ? undefined : this.inner.get<Envelope>(PAGED, row);
    return (env?.readable as PageShown | undefined)?.items.find((i) => i['id'] === id) as T | undefined;
  }

  /** A sealed collection without readable fields. The inbox's constructor sees it empty; anything else needs the key. */
  private lockedRead(collection: Collection): undefined {
    if (BY_CARD.has(collection) || collection === PAGED || collection === 'meta') return undefined;
    throw new KeyNeeded();
  }

  private lockedList<T>(collection: Collection): T[] {
    if (collection === PAGED) return this.shownPaged().flatMap(({ shown }) => shown.items as T[]);
    if (BY_CARD.has(collection)) {
      return this.inner.rowsOf(collection).map((r) => (JSON.parse(r.value) as Envelope).readable as T).filter(Boolean);
    }
    if (this.building || collection === 'meta') return [];
    throw new KeyNeeded();
  }

  /** A locked purge of a summary: its page keeps the sealed value, loses the summary's readable fields and names it as
   * dropped, so the page's first read after an open takes it out of the sealed value. */
  private lockedDropPaged(id: string): void {
    const row = this.pageRows().get(id);
    const env = row === undefined ? undefined : this.inner.get<Envelope>(PAGED, row);
    if (row === undefined || !env?.readable) return;
    const shown = env.readable as unknown as PageShown;
    const next: PageShown = { items: shown.items.filter((i) => i['id'] !== id), dropped: [...(shown.dropped ?? []), id] };
    this.inner.put(PAGED, row, { ...env, readable: next as unknown as Record<string, unknown> });
    this.pageRows().delete(id);
  }

  // ---- Storage ----

  private plain(collection: Collection, id?: string): boolean {
    return this.mode === 'plain' || (id === undefined ? PLAIN.has(collection) : !sealedRow(collection, id));
  }

  get<T>(collection: Collection, id: string): T | undefined {
    if (this.plain(collection, id)) return this.inner.get<T>(collection, id);
    if (this.mode !== 'open') return this.lockedGet<T>(collection, id);
    const text = collection === PAGED ? this.page(this.pageOf(this.keys(), id)).get(id) : this.readText(collection, id);
    return text === undefined ? undefined : (JSON.parse(text) as T);
  }

  put<T>(collection: Collection, id: string, value: T): void {
    // The summary migration writes its version marker beside the sealed pages. A locked build drops both, so the next
    // open sees the old version and rewrites every summary from the cards it can then read.
    if (this.building && collection === 'meta' && id === 'summaries') return;
    if (this.plain(collection, id)) return this.inner.put(collection, id, value);
    if (this.mode !== 'open') {
      if (this.building) return;
      throw new KeyNeeded();
    }
    const text = JSON.stringify(value);
    if (collection === PAGED) return this.writePaged(id, text);
    const w = this.envelope(this.keys(), collection, id, text);
    // Storage first: a write that fails leaves memory as storage has it.
    this.inner.put(collection, w.row, w.env);
    rowsOf(this.rows, collection).set(id, text);
    this.absent.delete(`${collection}\n${id}`);
  }

  delete(collection: Collection, id: string): void {
    if (this.plain(collection, id)) return this.inner.delete(collection, id);
    if (this.mode !== 'open') {
      // A locked inbox deletes by the readable id, which is how it purges.
      if (collection === PAGED) return this.lockedDropPaged(id);
      if (BY_CARD.has(collection)) this.inner.delete(collection, id);
      return;
    }
    if (collection === PAGED) return this.writePaged(id, undefined);
    this.inner.delete(collection, this.rowOf(this.keys(), collection, id));
    this.rows.get(collection)?.delete(id);
    this.absent.add(`${collection}\n${id}`);
  }

  list<T>(collection: Collection): T[] {
    if (this.mode === 'plain') return this.inner.list<T>(collection);
    if (collection === 'meta') return this.listMeta<T>();
    if (PLAIN.has(collection)) return this.inner.list<T>(collection);
    if (this.mode !== 'open') return this.lockedList<T>(collection);
    if (collection === PAGED) return this.skimming && this.pages.size < PAGES ? this.lockedList<T>(collection) : this.listPaged<T>();
    if (this.skimming && BY_CARD.has(collection) && !this.whole.has(collection)) return this.lockedList<T>(collection);
    return [...this.openAll(collection).values()].map((v) => JSON.parse(v) as T);
  }

  /** `meta` holds readable rows and sealed ones side by side. A locked inbox lists only the readable ones. */
  private listMeta<T>(): T[] {
    const stored = this.inner.rowsOf('meta');
    const readableRows = stored.filter((r) => !sealedRow('meta', r.id)).map((r) => JSON.parse(r.value) as T);
    if (this.mode !== 'open') return readableRows;
    return [...readableRows, ...[...this.openAll('meta').values()].map((v) => JSON.parse(v) as T)];
  }

  first<T>(collection: Collection, limit: number): T[] {
    if (this.plain(collection)) return this.inner.first<T>(collection, limit);
    return this.list<T>(collection).slice(0, limit);
  }

  count(collection: Collection): number {
    if (collection !== PAGED || this.mode === 'plain') return this.inner.count(collection);
    return this.shownPaged().reduce((n, { shown }) => n + shown.items.length, 0);
  }

  /** The bytes storage holds, which on a sealed inbox are the sealed rows. */
  bytes(): number {
    return this.inner.bytes();
  }

  index(card: string, text: string): void {
    if (this.mode === 'plain') return this.inner.index(card, text);
    if (this.mode !== 'open') {
      if (this.building) return;
      if (text) throw new KeyNeeded();
      // A locked purge removes the card's text with its row, which it finds by the HMAC only an open inbox makes. The
      // first search after an open drops the texts of cards that are gone.
      return;
    }
    const keys = this.keys();
    if (text) {
      const w = this.envelope(keys, SEARCH, card, text);
      this.inner.put(SEARCH as Collection, w.row, w.env);
      this.texts?.set(card, text);
    } else {
      this.inner.delete(SEARCH as Collection, this.rowOf(keys, SEARCH, card));
      this.texts?.delete(card);
    }
    this.finder?.index(card, text);
  }

  search(query: string, limit: number): SearchHit[] {
    if (this.mode === 'plain') return this.inner.search(query, limit);
    if (this.mode !== 'open') throw new KeyNeeded();
    return this.searchIndex().search(query, limit);
  }

  /** The search index, built from the sealed texts at the first search after an open. A text whose card is gone, as
   * after a locked purge, goes now that the key can name its row. */
  private searchIndex(): MemorySearch {
    if (this.finder) return this.finder;
    const keys = this.keys();
    const texts = new Map<string, string>();
    const finder = new MemorySearch();
    for (const r of this.inner.rowsOf(SEARCH)) {
      const env = JSON.parse(r.value) as unknown;
      if (!isEnvelope(env)) continue;
      const [card, text] = this.openRow(keys, SEARCH, r.id, env);
      if (this.inner.get('cards', this.rowOf(keys, 'cards', card)) === undefined) { this.inner.delete(SEARCH as Collection, r.id); continue; }
      texts.set(card, text);
      finder.index(card, text);
    }
    this.texts = texts;
    this.finder = finder;
    return finder;
  }

  close(): void {}

  /** The stored bytes of each value, for a test that reads what an operator would. */
  storedRows(): { collection: string; id: string; value: string }[] {
    return this.inner.rows();
  }
}

/** File bytes in R2 under the inbox's prefix, sealed when the inbox is. A sealed object says only that it is sealed:
 * its own content type travels inside the seal. File bytes pass through and are never kept in memory. */
export class SealedBlobs implements BlobStore {
  private readonly bucket: BucketLike;
  private readonly prefix: string;
  private readonly store: SealedStorage;

  constructor(bucket: BucketLike | undefined, prefix: string, store: SealedStorage) {
    // A Worker whose configuration has no r2_buckets line passes an undefined FILES. Refuse it here, where the bucket is
    // handed over, rather than at the first file the inbox reads or seals, which would answer with an opaque failure.
    if (!bucket) throw new Error("the FILES binding is required: the Worker's configuration grants no r2_buckets for the inbox's files");
    this.bucket = bucket;
    this.prefix = prefix;
    this.store = store;
  }

  async put(key: string, bytes: Uint8Array<ArrayBuffer>, type: string): Promise<void> {
    const at = `${this.prefix}/${key}`;
    if (!this.store.sealed) { await this.bucket.put(at, bytes, { httpMetadata: { contentType: type } }); return; }
    await this.bucket.put(at, await this.sealFile(at, bytes, type), { httpMetadata: { contentType: SEALED_FILE_TYPE } });
  }

  async get(key: string): Promise<{ bytes: Uint8Array<ArrayBuffer>; type: string } | undefined> {
    const at = `${this.prefix}/${key}`;
    if (this.store.locked) throw new KeyNeeded();
    const obj = await this.bucket.get(at);
    if (!obj) return undefined;
    const raw = new Uint8Array(await obj.arrayBuffer());
    const type = obj.httpMetadata?.contentType ?? 'application/octet-stream';
    if (type !== SEALED_FILE_TYPE) return { bytes: raw, type };
    const plain = await this.store.openKeys().openFile(at, raw);
    const cut = plain.indexOf(10);
    return { bytes: plain.slice(cut + 1), type: dec.decode(plain.subarray(0, cut)) };
  }

  async delete(key: string): Promise<void> {
    await this.bucket.delete(`${this.prefix}/${key}`);
  }

  private async sealFile(at: string, bytes: Uint8Array<ArrayBuffer>, type: string): Promise<Uint8Array<ArrayBuffer>> {
    const head = enc.encode(`${type.replace(/\n/g, '')}\n`);
    const plain = new Uint8Array(head.length + bytes.length);
    plain.set(head);
    plain.set(bytes, head.length);
    return this.store.openKeys().sealFile(at, plain);
  }

  /** Seal each file the inbox stored before it was sealed, one at a time, then mark the files done, but only when every
   * file is sealed or gone: one that keeps changing stays pending, and the next open seals it. */
  async sealExisting(): Promise<void> {
    if (!this.store.filesPending() || !this.bucket.list) return;
    let complete = true;
    let cursor: string | undefined;
    do {
      const page = await this.bucket.list({ prefix: `${this.prefix}/`, ...(cursor ? { cursor } : {}) });
      for (const o of page.objects) {
        let obj = await this.bucket.get(o.key);
        if (!obj) continue;
        let type = obj.httpMetadata?.contentType ?? 'application/octet-stream';
        if (type === SEALED_FILE_TYPE) continue;
        let bytes = new Uint8Array(await obj.arrayBuffer());
        // The seal takes a moment, and a delete or an upload can land in it. A conditional write leaves a deleted file
        // gone, and a write that failed its condition means the bytes changed, so this reads them again and seals those.
        let settled = false;
        for (let attempt = 0; attempt < 3 && !settled; attempt++) {
          const written = await this.bucket.put(o.key, await this.sealFile(o.key, bytes, type), { httpMetadata: { contentType: SEALED_FILE_TYPE }, ...(obj.etag ? { onlyIf: { etagMatches: obj.etag } } : {}) });
          if (written !== null) { settled = true; break; }
          const again = await this.bucket.get(o.key);
          // A file that is gone has nothing left to seal.
          if (!again) { settled = true; break; }
          if ((again.httpMetadata?.contentType ?? 'application/octet-stream') === SEALED_FILE_TYPE) { settled = true; break; }
          obj = again;
          type = again.httpMetadata?.contentType ?? 'application/octet-stream';
          bytes = new Uint8Array(await again.arrayBuffer());
        }
        if (!settled) complete = false;
      }
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
    if (complete) this.store.filesDone();
  }
}
