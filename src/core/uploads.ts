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

/** One decoded file, with the fields its reference carries. `key` is the start of its key in the blob store, which names
 * the record the file belongs to and its place there. */
export interface Upload extends Omit<Attachment, 'id' | 'size' | 'url'> {
  key: string;
  bytes: Uint8Array<ArrayBuffer>;
}

export interface SavedUploads {
  /** One reference for each file, in the order given. */
  refs: Attachment[];
  /** Delete the files and give their bytes back, for a write that cannot keep the references. */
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

  constructor(store: Storage, blobs: BlobStore, limit: number | undefined) {
    this.store = store;
    this.blobs = blobs;
    this.limit = limit;
  }

  /** The bytes stored since the inbox was created, and its lifetime limit, if it has one. */
  total(): { used: number; limit: number | undefined } {
    return { used: this.store.get<number>('meta', UPLOADED) ?? 0, limit: this.limit };
  }

  /** Store the files, or none of them: a file that fails takes back the others and the charge, and its error is thrown.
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
    const undo = async (): Promise<void> => {
      await this.discard(refs.map((f) => f.id ?? ''));
      this.store.put('meta', UPLOADED, Math.max(0, this.total().used - charge));
    };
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

  /** Delete files that no record lists any longer. Their bytes stay counted, since the limit is on what was ever stored. */
  async discard(ids: string[]): Promise<void> {
    await Promise.all(ids.map((id) => this.blobs.delete(id)));
  }
}
