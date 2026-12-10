// The storage of a hosted inbox, sealed under the key its clients keep. SPEC.md, "A sealed hosted inbox", says what
// the person gets from it.
//
// An inbox that is not sealed passes every call to the Durable Object's SQLite and to R2, as it always did. A sealed
// inbox has three states. Locked: the object woke without the key, so it can read the readable fields of each row and
// delete rows, and nothing else. Open: a client sent the key, every sealed row was opened into memory, and reads and
// writes run on that memory synchronously, as `Storage` requires, while each write is sealed and stored by `flush`
// before the object answers a request or sends a frame. Opening: the rows are being opened.
//
// The key, the keys derived from it and the plaintext rows live in this object's memory only. `lock` drops all of
// them, which is what happens when a write fails, and the object rebuilds both from storage at the next open.
import type { Answer, Card } from '../core/types.ts';
import type { BlobStore, Collection, SearchHit, Storage } from '../core/storage.ts';
import { rowsOf } from '../core/storage.ts';
import type { CardSummary } from '../core/summary.ts';
import { same, toBase64 } from '../core/crypto.ts';
import { InboxKeys, KeyNeeded, fromBase64, keyCheck, valuePlace } from '../core/store-seal.ts';
import { MemorySearch } from './memory-search.ts';
import { DurableSqlStorage, type BucketLike, type SqlLike } from './storage.ts';

/** Collections whose rows stay readable on a sealed inbox, because a locked inbox signs clients in and pairs with them,
 * and the one-time code keys are ciphertext already under a secret the inbox never holds. */
const PLAIN = new Set<string>(['tokens', 'pairings', 'cleared', 'otpsealed']);

/** Rows of `meta` that stay readable: the inbox id, the markers that say a migration already ran, so a locked inbox
 * starts without reading a card, the usage counts, sign-in codes, and the purge's own bookkeeping, which a locked
 * alarm writes. */
const PLAIN_META = new Set(['inbox-id', 'dialog-marked', 'priority-tag-removed', 'summaries', 'live-index', 'telemetry', 'uploaded-bytes', 'signin-guesses', 'purge-continue', 'pending-file-deletes']);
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
const BY_CARD = new Set(['cards', 'answers', 'summaries', 'live']);

/** The readable fields of a sealed row: a card's id, agent, priority, times, expiry and the ids of its files, an
 * answer's file ids, a summary's times, and a live row's card id. A locked inbox purges from these. Every other sealed row has none. */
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
  // The live row of a card goes with the card, so a locked purge finds it by the card's id.
  if (collection === 'live') return { id: (value as { id: string }).id };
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

type Mode = 'plain' | 'locked' | 'opening' | 'open';

const enc = new TextEncoder();
const dec = new TextDecoder();

export class SealedStorage implements Storage {
  private readonly sql: SqlLike;
  private readonly inner: DurableSqlStorage;
  /** What binds each value to this inbox, in its associated data. */
  private readonly place: string;
  private mode: Mode;
  private keys: InboxKeys | undefined;
  /** The opened rows, by collection then id, as JSON text in the order each id was first written. */
  private rows = new Map<string, Map<string, string>>();
  /** The stored row id of each opened row, so a write or a delete needs no HMAC it already made. */
  private rowIds = new Map<string, string>();
  private finder = new MemorySearch();
  private texts = new Map<string, string>();
  /** Rows written or deleted in memory and not stored yet, as `collection\nid`. */
  private dirty = new Set<string>();
  /** Plain rows that the seal replaces, deleted in the same turn the sealed rows are written. */
  private sealing: { check: string; rows: { collection: string; id: string }[] } | undefined;
  /** The chain of flushes: one at a time, so an older value never lands after a newer one. */
  private tail: Promise<void> = Promise.resolve();
  private flushing = 0;
  /** Frames that wait for the rows they speak of to be stored. */
  private waiting: (() => void)[] = [];
  /** Set inside `tolerate` on a locked store. */
  private building = false;
  /** On a locked inbox, the stored id of each card, answer and summary, by the card id. */
  private lockedIds = new Map<string, string>();
  private opening: Promise<void> | undefined;
  /** Called when the store locks, with the reason, so the object closes what it cannot serve. */
  onLock: (() => void) | undefined;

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
  get locked(): boolean { return this.mode === 'locked' || this.mode === 'opening'; }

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
    if (this.mode !== 'open' || !this.keys) throw new KeyNeeded();
    return this.keys;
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

  /** Forget the key and every opened row. The next open reads them again from storage. */
  lock(): void {
    if (this.mode === 'plain') return;
    this.mode = 'locked';
    this.keys = undefined;
    this.rows = new Map();
    this.rowIds = new Map();
    this.texts = new Map();
    this.finder = new MemorySearch();
    this.dirty.clear();
    this.sealing = undefined;
    this.opening = undefined;
    // Frames that waited on rows which are now lost would speak of a write that never landed.
    this.waiting = [];
    this.indexLocked();
    this.onLock?.();
  }

  /** Seal an inbox that is not sealed: open every row into memory, then store each one sealed, delete its plain copy
   * and the full-text table, and store the key check, all in one turn. Files follow, in `sealFiles`. False when the
   * inbox is sealed already, which a seal that overlapped this one and passed its await first can make it. */
  async seal(key: Uint8Array<ArrayBuffer>): Promise<boolean> {
    if (this.mode !== 'plain') return false;
    const keys = await InboxKeys.derive(key);
    const check = await keyCheck(key);
    if (this.mode !== 'plain') return false;
    // From here to the mode change there is no await, so no write lands in a plain row the seal has not read.
    const replaced: { collection: string; id: string }[] = [];
    for (const r of this.inner.rows()) {
      if (r.collection === SEARCH || !sealedRow(r.collection, r.id)) continue;
      this.table(r.collection).set(r.id, r.value);
      this.dirty.add(`${r.collection}\n${r.id}`);
      replaced.push({ collection: r.collection, id: r.id });
    }
    for (const r of this.inner.searchRows()) {
      this.texts.set(r.card, r.text);
      this.finder.index(r.card, r.text);
      this.dirty.add(`${SEARCH}\n${r.card}`);
    }
    this.keys = keys;
    this.sealing = { check, rows: replaced };
    this.mode = 'open';
    try {
      await this.flush();
    } catch (e) {
      // Nothing was stored: the inbox stays as it was, unsealed.
      this.mode = 'plain';
      this.keys = undefined;
      this.rows = new Map();
      this.rowIds = new Map();
      this.texts = new Map();
      this.finder = new MemorySearch();
      this.dirty.clear();
      this.sealing = undefined;
      throw e;
    }
    return true;
  }

  /** Open a sealed inbox with its key. A wrong key returns false and changes nothing. */
  async open(key: Uint8Array<ArrayBuffer>): Promise<boolean> {
    const stored = this.check();
    if (stored === undefined) return false;
    if (!same(stored, await keyCheck(key))) return false;
    if (this.mode === 'open') return true;
    this.opening ??= this.load(key);
    const opening = this.opening;
    try {
      await opening;
    } catch (e) {
      // A row that does not open leaves the inbox locked, with nothing of what was read so far.
      if (this.opening === opening) this.lock();
      throw e;
    } finally {
      if (this.opening === opening) this.opening = undefined;
    }
    return (this.mode as Mode) === 'open';
  }

  private async load(key: Uint8Array<ArrayBuffer>): Promise<void> {
    this.mode = 'opening';
    const keys = await InboxKeys.derive(key);
    const rows = new Map<string, Map<string, string>>();
    const rowIds = new Map<string, string>();
    const search = new MemorySearch();
    const texts = new Map<string, string>();
    // Writes wait while the inbox opens, so the rows read here are the rows there are. They open side by side, and
    // land in memory in the order they were stored.
    const stored = this.inner.rows().flatMap((r) => {
      const env = JSON.parse(r.value) as unknown;
      return isEnvelope(env) ? [{ r, env }] : [];
    });
    const opened = await Promise.all(stored.map(({ r, env }) => keys.openValue(valuePlace(this.place, r.collection, r.id), fromBase64(env.sealed))));
    for (const [i, { r }] of stored.entries()) {
      const [id, text] = JSON.parse(dec.decode(opened[i]!)) as [string, string];
      rowIds.set(`${r.collection}\n${id}`, r.id);
      if (r.collection === SEARCH) { texts.set(id, text); search.index(id, text); continue; }
      let t = rows.get(r.collection);
      if (!t) rows.set(r.collection, (t = new Map()));
      t.set(id, text);
    }
    if ((this.mode as Mode) !== 'opening') return;
    this.rows = rows;
    this.rowIds = rowIds;
    this.finder = search;
    this.texts = texts;
    this.keys = keys;
    this.lockedIds.clear();
    this.mode = 'open';
  }

  // ---- flush ----

  /** Seal and store every row written since the last flush. A request awaits this before the object answers it. When
   * it fails, the store locks, so memory never holds a row that storage does not. */
  flush(): Promise<void> {
    if (this.mode !== 'open') return this.tail;
    if (!this.dirty.size && !this.sealing) return this.tail;
    const next = this.tail.then(() => this.writeDirty());
    this.flushing++;
    const done = next.then(() => { this.flushing--; this.release(); }, (e: unknown) => { this.flushing--; this.lock(); throw e; });
    this.tail = done.catch(() => {});
    return done;
  }

  /** Run `send` once every row written so far is stored, at once when nothing waits. */
  whenStored(send: () => void): void {
    if (this.mode !== 'open' || (!this.dirty.size && !this.flushing)) { send(); return; }
    this.waiting.push(send);
    void this.flush().catch(() => {});
  }

  private release(): void {
    if (this.dirty.size || this.flushing) return;
    const sends = this.waiting;
    this.waiting = [];
    for (const s of sends) s();
  }

  private async writeDirty(): Promise<void> {
    const keys = this.keys;
    if (this.mode !== 'open' || !keys) return;
    const sealing = this.sealing;
    const work = [...this.dirty];
    this.dirty.clear();
    try {
      // Seal everything first. The writes below then run in one turn, so a crash stores all of them or none.
      const writes = await Promise.all(work.map(async (k) => {
        const cut = k.indexOf('\n');
        const collection = k.slice(0, cut);
        const id = k.slice(cut + 1);
        const row = this.rowIds.get(k) ?? await keys.rowId(collection, id);
        const text = collection === SEARCH ? this.texts.get(id) : this.rows.get(collection)?.get(id);
        if (text === undefined) return { collection, id, row, value: undefined };
        const sealed = await keys.sealValue(valuePlace(this.place, collection, row), enc.encode(JSON.stringify([id, text])));
        const shown = collection === SEARCH ? undefined : readable(collection, JSON.parse(text));
        const env: Envelope = { sealed: toBase64(sealed), ...(shown ? { id, readable: shown } : {}) };
        return { collection, id, row, value: env };
      }));
      if (this.keys !== keys) return;
      if (sealing) {
        for (const r of sealing.rows) this.inner.delete(r.collection as Collection, r.id);
        this.inner.dropSearch();
        this.sql.exec("INSERT INTO seal (k, v) VALUES ('check', ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v", sealing.check);
        this.sql.exec("INSERT INTO seal (k, v) VALUES ('files', 'pending') ON CONFLICT (k) DO UPDATE SET v = excluded.v");
        this.sealing = undefined;
      }
      for (const w of writes) {
        if (w.value === undefined) {
          this.inner.delete(w.collection as Collection, w.row);
          this.rowIds.delete(`${w.collection}\n${w.id}`);
        } else {
          this.inner.put(w.collection as Collection, w.row, w.value);
          this.rowIds.set(`${w.collection}\n${w.id}`, w.row);
        }
      }
    } catch (e) {
      for (const k of work) this.dirty.add(k);
      throw e;
    }
  }

  // ---- the locked view ----

  /** On a locked inbox, find the stored row of each card, answer and summary by its card id. */
  private indexLocked(): void {
    this.lockedIds.clear();
    for (const r of this.inner.rows()) {
      if (!BY_CARD.has(r.collection)) continue;
      const env = JSON.parse(r.value) as Envelope;
      if (isEnvelope(env) && env.id !== undefined) this.lockedIds.set(`${r.collection}\n${env.id}`, r.id);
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

  private table(collection: string): Map<string, string> {
    return rowsOf(this.rows, collection);
  }

  private plain(collection: Collection, id?: string): boolean {
    return this.mode === 'plain' || (id === undefined ? PLAIN.has(collection) : !sealedRow(collection, id));
  }

  get<T>(collection: Collection, id: string): T | undefined {
    if (this.plain(collection, id)) return this.inner.get<T>(collection, id);
    if (this.mode !== 'open') return this.lockedGet<T>(collection, id);
    const text = this.rows.get(collection)?.get(id);
    return text === undefined ? undefined : (JSON.parse(text) as T);
  }

  put<T>(collection: Collection, id: string, value: T): void {
    if (this.plain(collection, id)) return this.inner.put(collection, id, value);
    if (this.mode !== 'open') {
      if (this.building) return;
      throw new KeyNeeded();
    }
    this.table(collection).set(id, JSON.stringify(value));
    this.dirty.add(`${collection}\n${id}`);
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
    if (!this.rows.get(collection)?.has(id)) return;
    this.rows.get(collection)!.delete(id);
    this.dirty.add(`${collection}\n${id}`);
  }

  list<T>(collection: Collection): T[] {
    if (this.mode === 'plain') return this.inner.list<T>(collection);
    if (collection === 'meta') return this.listMeta<T>();
    if (PLAIN.has(collection)) return this.inner.list<T>(collection);
    if (this.mode !== 'open') return this.lockedList<T>(collection);
    return [...(this.rows.get(collection)?.values() ?? [])].map((v) => JSON.parse(v) as T);
  }

  /** `meta` holds readable rows and sealed ones side by side. A locked inbox lists only the readable ones. */
  private listMeta<T>(): T[] {
    const readableRows = this.inner.rowsOf('meta').filter((r) => !sealedRow('meta', r.id)).map((r) => JSON.parse(r.value) as T);
    if (this.mode !== 'open') return readableRows;
    return [...readableRows, ...[...(this.rows.get('meta')?.values() ?? [])].map((v) => JSON.parse(v) as T)];
  }

  first<T>(collection: Collection, limit: number): T[] {
    if (this.plain(collection)) return this.inner.first<T>(collection, limit);
    return this.list<T>(collection).slice(0, limit);
  }

  count(collection: Collection): number {
    if (this.plain(collection)) return this.inner.count(collection);
    if (this.mode !== 'open') return this.inner.count(collection);
    return this.rows.get(collection)?.size ?? 0;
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
      // text goes when the next open finds no card for it.
      return;
    }
    if (text) this.texts.set(card, text);
    else if (!this.texts.delete(card)) return;
    this.finder.index(card, text);
    this.dirty.add(`${SEARCH}\n${card}`);
  }

  search(query: string, limit: number): SearchHit[] {
    if (this.mode === 'plain') return this.inner.search(query, limit);
    if (this.mode !== 'open') throw new KeyNeeded();
    return this.finder.search(query, limit);
  }

  close(): void {}

  /** Drop the searchable text of each card the locked alarm purged, now that the key can name its row. */
  sweepTexts(): void {
    if (this.mode !== 'open') return;
    const cards = this.rows.get('cards');
    for (const card of [...this.texts.keys()]) if (!cards?.has(card)) this.index(card, '');
  }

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
