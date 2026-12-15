// Storage for the Cloudflare build: the SQLite database of a Durable Object, and R2 for file bytes.
import type { BlobStore, Collection, SearchHit, Storage } from '../core/storage.ts';

/** The part of a Durable Object's SqlStorage this adapter uses. Its calls are synchronous. */
export interface SqlLike {
  exec(query: string, ...bindings: unknown[]): { toArray(): Record<string, unknown>[] };
}

export class DurableSqlStorage implements Storage {
  private readonly sql: SqlLike;
  private readonly fts: boolean;
  /** Set when the inbox keeps no full-text table, so search and the byte count leave it out. */
  private searchless = false;
  /** The bytes of values and search text, counted once and then kept current with each write. */
  private used: number | undefined;

  /** `search: false` leaves out the full-text table, which a sealed inbox does not keep: its search runs in memory. */
  constructor(sql: SqlLike, opts: { search?: boolean } = {}) {
    this.sql = sql;
    sql.exec('CREATE TABLE IF NOT EXISTS docs (collection TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (collection, id))');
    // Each entry of an index on the collection ends with the rowid, so `first` reads a collection in write order and stops.
    sql.exec('CREATE INDEX IF NOT EXISTS docs_order ON docs (collection)');
    if (opts.search === false) {
      this.fts = false;
      this.searchless = true;
      return;
    }
    let fts = true;
    try {
      sql.exec('CREATE VIRTUAL TABLE IF NOT EXISTS search USING fts5(card UNINDEXED, text)');
      // FTS5 finds a row fast only by its row id, so `search_rows` gives each card the row id of its entry. An inbox
      // indexed before the map existed fills it once, the first time this table is created.
      try {
        sql.exec('CREATE TABLE search_rows (row INTEGER PRIMARY KEY, card TEXT NOT NULL UNIQUE)');
        sql.exec('INSERT OR IGNORE INTO search_rows (row, card) SELECT rowid, card FROM search');
      } catch {
        // The map exists already.
      }
    } catch {
      // Without FTS5, search falls back to a table matched with LIKE.
      fts = false;
      sql.exec('CREATE TABLE IF NOT EXISTS search (card TEXT PRIMARY KEY, text TEXT NOT NULL)');
    }
    this.fts = fts;
  }

  get<T>(collection: Collection, id: string): T | undefined {
    const row = this.sql.exec('SELECT value FROM docs WHERE collection = ? AND id = ?', collection, id).toArray()[0];
    return row ? (JSON.parse(String(row['value'])) as T) : undefined;
  }

  bytes(): number {
    this.used ??= Number(this.sql.exec(this.searchless
      ? 'SELECT COALESCE(SUM(length(value)), 0) AS n FROM docs'
      : 'SELECT (SELECT COALESCE(SUM(length(value)), 0) FROM docs) + (SELECT COALESCE(SUM(length(text)), 0) FROM search) AS n').toArray()[0]?.['n'] ?? 0);
    return this.used;
  }

  private change(delta: number): void {
    if (this.used !== undefined) this.used = Math.max(0, this.used + delta);
  }

  private size(collection: Collection, id: string): number {
    return Number(this.sql.exec('SELECT length(value) AS n FROM docs WHERE collection = ? AND id = ?', collection, id).toArray()[0]?.['n'] ?? 0);
  }

  put<T>(collection: Collection, id: string, value: T): void {
    const text = JSON.stringify(value);
    // SQLite measures the sizes before and after, so the count matches what length() reports.
    const old = this.used === undefined ? 0 : this.size(collection, id);
    this.sql.exec('INSERT INTO docs (collection, id, value) VALUES (?, ?, ?) ON CONFLICT (collection, id) DO UPDATE SET value = excluded.value', collection, id, text);
    if (this.used !== undefined) this.change(this.size(collection, id) - old);
  }

  delete(collection: Collection, id: string): void {
    if (this.used !== undefined) this.change(-this.size(collection, id));
    this.sql.exec('DELETE FROM docs WHERE collection = ? AND id = ?', collection, id);
  }

  list<T>(collection: Collection): T[] {
    return this.sql.exec('SELECT value FROM docs WHERE collection = ? ORDER BY rowid', collection).toArray().map((r) => JSON.parse(String(r['value'])) as T);
  }

  first<T>(collection: Collection, limit: number): T[] {
    return this.sql.exec('SELECT value FROM docs WHERE collection = ? ORDER BY rowid LIMIT ?', collection, limit).toArray().map((r) => JSON.parse(String(r['value'])) as T);
  }

  count(collection: Collection): number {
    return Number(this.sql.exec('SELECT COUNT(*) AS n FROM docs WHERE collection = ?', collection).toArray()[0]?.['n'] ?? 0);
  }

  /** Every row of the documents table, in write order, as stored. */
  rows(): { collection: string; id: string; value: string }[] {
    return this.docs('');
  }

  /** The rows of one collection, in write order, with their ids, as stored. */
  rowsOf(collection: string): { collection: string; id: string; value: string }[] {
    return this.docs('WHERE collection = ?', collection);
  }

  private docs(where: string, ...args: unknown[]): { collection: string; id: string; value: string }[] {
    return this.sql.exec(`SELECT collection, id, value FROM docs ${where} ORDER BY rowid`, ...args).toArray()
      .map((r) => ({ collection: String(r['collection']), id: String(r['id']), value: String(r['value']) }));
  }

  /** The searchable text of each card, in the order the cards were first indexed. */
  searchRows(): { card: string; text: string }[] {
    if (this.searchless) return [];
    const order = this.fts ? 'ORDER BY rowid' : '';
    return this.sql.exec(`SELECT card, text FROM search ${order}`).toArray().map((r) => ({ card: String(r['card']), text: String(r['text']) }));
  }

  /** Drop the full-text table and its row map. The inbox seals the text first, and keeps no plain copy of it. */
  dropSearch(): void {
    if (this.searchless) return;
    this.sql.exec('DROP TABLE IF EXISTS search');
    this.sql.exec('DROP TABLE IF EXISTS search_rows');
    this.searchless = true;
    this.used = undefined;
  }

  index(card: string, text: string): void {
    if (this.searchless) throw new Error('this inbox keeps no full-text table');
    if (!this.fts) return this.indexPlain(card, text);
    const row = this.sql.exec('SELECT row FROM search_rows WHERE card = ?', card).toArray()[0]?.['row'];
    const indexed = (): number => Number(this.sql.exec('SELECT length(text) AS n FROM search WHERE rowid = (SELECT row FROM search_rows WHERE card = ?)', card).toArray()[0]?.['n'] ?? 0);
    const old = this.used === undefined || row === undefined ? 0 : indexed();
    if (row !== undefined) this.sql.exec('DELETE FROM search WHERE rowid = ?', row);
    if (text) {
      this.sql.exec('INSERT INTO search_rows (card) VALUES (?) ON CONFLICT (card) DO NOTHING', card);
      this.sql.exec('INSERT INTO search (rowid, card, text) VALUES ((SELECT row FROM search_rows WHERE card = ?), ?, ?)', card, card, text);
    } else if (row !== undefined) {
      this.sql.exec('DELETE FROM search_rows WHERE card = ?', card);
    }
    if (this.used !== undefined) this.change((text ? indexed() : 0) - old);
  }

  /** The search table without FTS5 has the card as its key. */
  private indexPlain(card: string, text: string): void {
    const indexed = (): number => Number(this.sql.exec('SELECT COALESCE(SUM(length(text)), 0) AS n FROM search WHERE card = ?', card).toArray()[0]?.['n'] ?? 0);
    const old = this.used === undefined ? 0 : indexed();
    this.sql.exec('DELETE FROM search WHERE card = ?', card);
    if (text) this.sql.exec('INSERT INTO search (card, text) VALUES (?, ?)', card, text);
    if (this.used !== undefined) this.change(indexed() - old);
  }

  search(query: string, limit: number): SearchHit[] {
    if (this.searchless) throw new Error('this inbox keeps no full-text table');
    const words = query.split(/\s+/).map((w) => w.replace(/["%_]/g, '')).filter(Boolean);
    if (!words.length) return [];
    if (this.fts) {
      return this.sql.exec('SELECT card, rank FROM search WHERE search MATCH ? ORDER BY rank LIMIT ?', words.map((w) => `"${w}"*`).join(' '), limit)
        .toArray().map((r) => ({ card: String(r['card']), rank: Number(r['rank']) }));
    }
    const where = words.map(() => 'text LIKE ?').join(' AND ');
    return this.sql.exec(`SELECT card FROM search WHERE ${where} LIMIT ?`, ...words.map((w) => `%${w}%`), limit)
      .toArray().map((r) => ({ card: String(r['card']), rank: 0 }));
  }

  close(): void {}
}

/** The part of an R2 bucket this adapter uses. */
export interface BucketLike {
  /** `onlyIf` writes only while the object still has that etag, so a put cannot bring back a file that a delete removed
   * since the read. */
  put(key: string, value: Uint8Array, options: { httpMetadata: { contentType: string }; onlyIf?: { etagMatches: string } }): Promise<unknown>;
  get(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer>; httpMetadata?: { contentType?: string }; etag?: string } | null>;
  delete(key: string): Promise<void>;
  /** The objects under a prefix, a page at a time. The seal of an existing inbox reads it to seal each file. */
  list?(options: { prefix: string; cursor?: string }): Promise<{ objects: { key: string }[]; truncated: boolean; cursor?: string }>;
}

/** File bytes in R2, under one prefix per inbox. */
export class R2Blobs implements BlobStore {
  private readonly bucket: BucketLike;
  private readonly prefix: string;

  constructor(bucket: BucketLike, prefix: string) {
    this.bucket = bucket;
    this.prefix = prefix;
  }

  async put(key: string, bytes: Uint8Array<ArrayBuffer>, type: string): Promise<void> {
    await this.bucket.put(`${this.prefix}/${key}`, bytes, { httpMetadata: { contentType: type } });
  }

  async get(key: string): Promise<{ bytes: Uint8Array<ArrayBuffer>; type: string } | undefined> {
    const obj = await this.bucket.get(`${this.prefix}/${key}`);
    if (!obj) return undefined;
    return { bytes: new Uint8Array(await obj.arrayBuffer()), type: obj.httpMetadata?.contentType ?? 'application/octet-stream' };
  }

  async delete(key: string): Promise<void> {
    await this.bucket.delete(`${this.prefix}/${key}`);
  }
}
