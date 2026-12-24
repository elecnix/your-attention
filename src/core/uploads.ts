// The files an inbox stores for a card, an answer or a message. The bytes go to the blob store, which only an await can
// reach, and the count of what the inbox has stored since it was created goes to its records. This module keeps the two
// in step, so a caller decides what a file is called and never when it is charged, stored or taken back.
import { randomId } from './crypto.ts';
import { InboxError } from './errors.ts';
import type { BlobStore, Storage } from './storage.ts';
import type { Attachment } from './types.ts';

/** The least one file counts toward the lifetime limit, so tiny files cannot buy unlimited writes. */
export const MIN_FILE_CHARGE = 64 * 1024;
const UPLOADED = 'uploaded-bytes';
/** The `meta` row that lists the files to delete: ones whose delete is under way, failed, or was left to a purge. */
const PENDING_DELETES = 'pending-file-deletes';
/** How many files whose delete failed the list keeps. R2 deletes each one 30 days after its upload anyway. */
const MAX_PENDING_DELETES = 1000;

/** One decoded file, with the fields its reference carries. `key` is the start of its key in the blob store, which names
 * the record the file belongs to and its place there. */
export interface Upload extends Omit<Attachment, 'id' | 'size' | 'url'> {
  key: string;
  bytes: Uint8Array<ArrayBuffer>;
}

export interface SavedUploads {
  /** One reference for each file, in the order given. */
  refs: Attachment[];
  /** Delete the files and give their bytes back, for a write that failed. It leaves files that a record lists already,
   * does its work once however often it is called, and never throws, so the caller reports why its write failed. */
  undo: () => Promise<void>;
}

/** The bytes these files count toward the lifetime limit. */
export function chargeOf(files: { bytes: Uint8Array }[]): number {
  return files.reduce((n, f) => n + Math.max(f.bytes.length, MIN_FILE_CHARGE), 0);
}

export class Uploads {
  private readonly store: Storage;
  private readonly blobs: BlobStore;
  private readonly limit: number | undefined;
  private readonly isListed: (id: string) => boolean;

  /** `isListed` says whether a record still lists a file. */
  constructor(store: Storage, blobs: BlobStore, limit: number | undefined, isListed: (id: string) => boolean) {
    this.store = store;
    this.blobs = blobs;
    this.limit = limit;
    this.isListed = isListed;
  }

  /** The bytes stored since the inbox was created, and its lifetime limit, if it has one. */
  total(): { used: number; limit: number | undefined } {
    return { used: this.store.get<number>('meta', UPLOADED) ?? 0, limit: this.limit };
  }

  /** Store the files, or none of them: a file that fails takes back the others and the charge, and its own error is thrown.
   * `what` names them in the refusal of files past the lifetime limit.
   *
   * The charge is written before the first await, so two calls at once cannot both fit under the limit. */
  async save(files: Upload[], what: 'files' | 'images'): Promise<SavedUploads> {
    const charge = chargeOf(files);
    const { used, limit } = this.total();
    if (limit !== undefined && used + charge > limit) {
      throw new InboxError(413, `these ${what} are ${charge} bytes, and this inbox has stored ${used} of its lifetime limit of ${limit} bytes`);
    }
    if (charge) this.store.put('meta', UPLOADED, used + charge);
    const refs: Attachment[] = [];
    const takeBack = async (): Promise<void> => {
      const ids = refs.map((f) => f.id ?? '');
      // The record is saved when a write that comes after it fails. Its files and their charge stay then. One write saves
      // the record with all of them, so it lists every file or none.
      if (ids.some((id) => this.isListed(id))) return;
      await this.discard(ids);
      try { this.store.put('meta', UPLOADED, Math.max(0, this.total().used - charge)); } catch { /* The bytes stay counted. */ }
    };
    let undone: Promise<void> | undefined;
    const undo = (): Promise<void> => (undone ??= takeBack());
    // Wait for every put, so a put that fails leaves none of the others behind. Each key is listed before its put starts.
    const settled = await Promise.allSettled(files.map(async ({ key, bytes, name, type, ...rest }): Promise<void> => {
      const id = `${key}.${randomId(6)}`;
      refs.push({ id, name, type, size: bytes.length, ...rest });
      await this.blobs.put(id, bytes, type);
    }));
    const failed = settled.find((r) => r.status === 'rejected');
    if (failed) {
      await undo();
      throw failed.reason;
    }
    return { refs, undo };
  }

  /** Delete files that no record lists any longer. A delete that fails is left to the next purge and never reported,
   * because the change that dropped the file is saved already. The files are listed before the first await, so a crash
   * while they are deleted loses none. Their bytes stay counted, since the limit is on what was ever stored. */
  async discard(ids: string[]): Promise<void> {
    if (!ids.length) return;
    // A storage that refuses the list must not hide why the caller deletes these files, so the deletes go ahead.
    try { this.discardLater(ids); } catch { /* A file whose delete fails as well is then on no list. */ }
    // The next purge deletes again each file that stays on the list, and clears it.
    try { await this.deleteListed(ids); } catch { /* The storage refused only the shorter list. */ }
  }

  /** Leave files to the next purge. Call it before deleting the records that list them, so a crash between the two loses
   * no file. */
  discardLater(ids: string[]): void {
    if (!ids.length) return;
    const pending = this.pending();
    const all = new Set([...pending, ...ids]);
    if (all.size > pending.length) this.store.put('meta', PENDING_DELETES, [...all]);
  }

  /** Delete every file on the list, except one that a record still lists: the change that was to delete the record
   * stopped, or kept it. That file comes off the list. Nothing awaits between this check and the deletes, and no record
   * can start listing a file later, because a post may refer only to a file its card has now.
   *
   * `more` names files of records that are gone, which the list should have but the storage may have refused. */
  async purge(more: string[] = []): Promise<void> {
    const pending = this.pending();
    const free = new Set([...new Set([...pending, ...more])].filter((id) => !this.isListed(id)));
    const left = pending.filter((id) => free.has(id));
    if (left.length < pending.length) this.setPending(left);
    await this.deleteListed([...free]);
  }

  /** Delete files that are on the list, and take off it each one that went. */
  private async deleteListed(ids: string[]): Promise<void> {
    const settled = await Promise.allSettled(ids.map(async (id) => this.blobs.delete(id)));
    const failed = new Map(ids.map((id, i) => [id, settled[i]?.status === 'rejected']));
    // Read after the await, because another change may have listed a file meanwhile. Nothing awaits from here to the write.
    const pending = this.pending();
    // Past the cap, only files of this call whose delete failed are dropped, the last ones on the list first.
    let room = MAX_PENDING_DELETES - pending.filter((id) => !failed.has(id)).length;
    const left = pending.filter((id) => !failed.has(id) || (failed.get(id) && room-- > 0));
    if (left.length < pending.length) this.setPending(left);
  }

  private pending(): string[] {
    return this.store.get<string[]>('meta', PENDING_DELETES) ?? [];
  }

  private setPending(ids: string[]): void {
    if (ids.length) this.store.put('meta', PENDING_DELETES, ids);
    else this.store.delete('meta', PENDING_DELETES);
  }
}
