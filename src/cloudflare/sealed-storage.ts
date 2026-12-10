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
import { same, toBase64 } from '../core/crypto.ts';
import { InboxKeys, KeyNeeded, fromBase64, valuePlace } from '../core/store-seal.ts';
import { MemorySearch } from './memory-search.ts';
import { RowKeys, rowKeyCheck } from './row-seal.ts';
import { DurableSqlStorage, type BucketLike, type SqlLike } from './storage.ts';

/** Collections whose rows stay readable on a sealed inbox. A locked inbox signs clients in and pairs with them, the
 * one-time code keys are ciphertext already under a secret the inbox never holds, and a `live` row holds only a card's
 * ids, flags and deadlines, which the expiry at open reads without opening a row. */
const PLAIN = new Set<string>(['tokens', 'pairings', 'cleared', 'otpsealed', 'live']);

/** Rows of `meta` that stay readable: the inbox id, the markers that say a migration already ran, so a locked inbox
 * starts without reading a card, the usage counts, sign-in codes, the purge's own bookkeeping, which a locked alarm
 * writes, and the marker that a locked alarm told the sockets so. */
const PLAIN_META = new Set(['inbox-id', 'dialog-marked', 'priority-tag-removed', 'summaries', 'live-index', 'telemetry', 'uploaded-bytes', 'signin-guesses', 'purge-continue', 'pending-file-deletes', 'locked-told']);
const PLAIN_META_PREFIX = ['signin:', 'reads:'];

/** The collection under which a sealed inbox keeps each card's searchable text, sealed like any other row. */
const SEARCH = '_search';

/** The content type of a sealed object in R2, which says nothing of the file's own. */
export const SEALED_FILE_TYPE = 'application/vnd.your-attention.sealed';

export function sealedRow(collection: string, id: string): boolean {
  if (collection === 'meta') return !PLAIN_META.has(id) && !PLAIN_META_PREFIX.some((p) => id.startsWith(p));
  return !PLAIN.has(collection);
}

/** The collections a locked inbox looks up by card id. */
const BY_CARD = new Set(['cards', 'answers', 'summaries']);

/** The readable fields of a sealed row: a card's id, agent, priority, times, expiry and the ids of its files, an
 * answer's file ids, and a summary's times. A locked inbox purges from these. Every other sealed row has none. */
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
  /** The row's real id, for the collections a locked inbox looks up by id. */
  id?: string;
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
  /** On a locked inbox, the stored id of each card, answer and summary, by the card id. */
  private lockedIds = new Map<string, string>();

  constructor(sql: SqlLike, place: string) {
    this.sql = sql;
    this.place = place;
    sql.exec('CREATE TABLE IF NOT EXISTS seal (k TEXT PRIMARY KEY, v TEXT NOT NULL)');
    this.mode = this.check() === undefined ? 'plain' : 'locked';
    this.inner = new DurableSqlStorage(sql, { search: this.mode === 'plain' });
    if (this.mode === 'locked') this.indexLocked();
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
    this.indexLocked();
  }

  private forget(): void {
    this.rows = new Map();
    this.whole = new Set();
    this.absent = new Set();
    this.rowIds = new Map();
    this.idOfRow = new Map();
    this.texts = undefined;
    this.finder = undefined;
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
    const sealedRows = plain.map((r) => ({ from: r, ...this.envelope(rowKeys, r.collection, r.id, r.value) }));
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

  /** Open a sealed inbox with its key: derive the keys and compare the key check, and open no row. A wrong key returns
   * false and changes nothing. */
  async open(key: Uint8Array<ArrayBuffer>): Promise<boolean> {
    const stored = this.check();
    if (stored === undefined || !same(stored, rowKeyCheck(key))) return false;
    if (this.mode === 'open') return true;
    const fileKeys = await InboxKeys.derive(key);
    // Another open may have finished during the await.
    if ((this.mode as Mode) === 'open') return true;
    this.forget();
    this.rowKeys = RowKeys.derive(key);
    this.fileKeys = fileKeys;
    this.lockedIds.clear();
    this.mode = 'open';
    return true;
  }

  // ---- one row ----

  private keys(): RowKeys {
    if (!this.rowKeys) throw new KeyNeeded();
    return this.rowKeys;
  }

  private rowOf(keys: RowKeys, collection: string, id: string): string {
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
    return { collection, row, env: { sealed: toBase64(sealed), ...(shown ? { id, readable: shown } : {}) } };
  }

  /** Open a stored row: its own id and its value as JSON text. */
  private openRow(keys: RowKeys, collection: string, row: string, env: Envelope): [string, string] {
    const [id, text] = JSON.parse(dec.decode(keys.open(valuePlace(this.place, collection, row), fromBase64(env.sealed)))) as [string, string];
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

  // ---- the locked view ----

  /** On a locked inbox, find the stored row of each card, answer and summary by its card id. */
  private indexLocked(): void {
    this.lockedIds.clear();
    for (const c of BY_CARD) {
      for (const r of this.inner.rowsOf(c)) {
        const env = JSON.parse(r.value) as Envelope;
        if (isEnvelope(env) && env.id !== undefined) this.lockedIds.set(`${c}\n${env.id}`, r.id);
      }
    }
  }

  private lockedGet<T>(collection: Collection, id: string): T | undefined {
    const row = this.lockedIds.get(`${collection}\n${id}`);
    if (row === undefined) return this.building ? undefined : this.lockedRead(collection);
    const env = this.inner.get<Envelope>(collection, row);
    return env?.readable as T | undefined;
  }

  /** A sealed collection without readable fields. The inbox's constructor sees it empty; anything else needs the key. */
  private lockedRead(collection: Collection): undefined {
    if (BY_CARD.has(collection) || collection === 'meta') return undefined;
    throw new KeyNeeded();
  }

  private lockedList<T>(collection: Collection): T[] {
    if (BY_CARD.has(collection)) {
      return this.inner.rowsOf(collection).map((r) => (JSON.parse(r.value) as Envelope).readable as T).filter(Boolean);
    }
    if (this.building || collection === 'meta') return [];
    throw new KeyNeeded();
  }

  // ---- Storage ----

  private plain(collection: Collection, id?: string): boolean {
    return this.mode === 'plain' || (id === undefined ? PLAIN.has(collection) : !sealedRow(collection, id));
  }

  get<T>(collection: Collection, id: string): T | undefined {
    if (this.plain(collection, id)) return this.inner.get<T>(collection, id);
    if (this.mode !== 'open') return this.lockedGet<T>(collection, id);
    const text = this.readText(collection, id);
    return text === undefined ? undefined : (JSON.parse(text) as T);
  }

  put<T>(collection: Collection, id: string, value: T): void {
    if (this.plain(collection, id)) return this.inner.put(collection, id, value);
    if (this.mode !== 'open') {
      if (this.building) return;
      throw new KeyNeeded();
    }
    const text = JSON.stringify(value);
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
      const row = this.lockedIds.get(`${collection}\n${id}`);
      if (row === undefined) return;
      this.inner.delete(collection, row);
      this.lockedIds.delete(`${collection}\n${id}`);
      return;
    }
    this.inner.delete(collection, this.rowOf(this.keys(), collection, id));
    this.rows.get(collection)?.delete(id);
    this.absent.add(`${collection}\n${id}`);
  }

  list<T>(collection: Collection): T[] {
    if (this.mode === 'plain') return this.inner.list<T>(collection);
    if (collection === 'meta') return this.listMeta<T>();
    if (PLAIN.has(collection)) return this.inner.list<T>(collection);
    if (this.mode !== 'open') return this.lockedList<T>(collection);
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
    return this.inner.count(collection);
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

  constructor(bucket: BucketLike, prefix: string, store: SealedStorage) {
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

  /** Seal each file the inbox stored before it was sealed, one at a time, then mark the files done. */
  async sealExisting(): Promise<void> {
    if (!this.store.filesPending() || !this.bucket.list) return;
    let cursor: string | undefined;
    do {
      const page = await this.bucket.list({ prefix: `${this.prefix}/`, ...(cursor ? { cursor } : {}) });
      for (const o of page.objects) {
        const obj = await this.bucket.get(o.key);
        if (!obj) continue;
        const type = obj.httpMetadata?.contentType ?? 'application/octet-stream';
        if (type === SEALED_FILE_TYPE) continue;
        const bytes = new Uint8Array(await obj.arrayBuffer());
        await this.bucket.put(o.key, await this.sealFile(o.key, bytes, type), { httpMetadata: { contentType: SEALED_FILE_TYPE } });
      }
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
    this.store.filesDone();
  }
}
