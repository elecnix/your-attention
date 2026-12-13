// The file sweep of a sealed inbox, against a bucket that answers like R2.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SEALED_FILE_TYPE, SealedBlobs } from '../../src/cloudflare/sealed-storage.ts';
import type { BucketLike } from '../../src/cloudflare/storage.ts';

/** R2 in memory: an object has bytes, a content type and an etag, and a conditional put writes nothing unless the etag
 * still matches. */
function bucket(objects: Map<string, { bytes: Uint8Array; type: string }>) {
  const etag = (bytes: Uint8Array) => crypto.subtle.digest('SHA-256', new Uint8Array(bytes)).then((d) => [...new Uint8Array(d).slice(0, 8)].map((b) => b.toString(16).padStart(2, '0')).join(''));
  const puts: string[] = [];
  const b: BucketLike = {
    async put(key, value, options) {
      if (options.onlyIf?.etagMatches !== undefined) {
        const there = objects.get(key);
        if (!there || (await etag(there.bytes)) !== options.onlyIf.etagMatches) return null;
      }
      objects.set(key, { bytes: value, type: options.httpMetadata.contentType });
      puts.push(key);
      return {};
    },
    async get(key) {
      const o = objects.get(key);
      if (!o) return null;
      return { arrayBuffer: async () => o.bytes.slice().buffer, httpMetadata: { contentType: o.type }, etag: await etag(o.bytes) };
    },
    async delete(key) { objects.delete(key); },
    async list({ prefix }) { return { objects: [...objects.keys()].filter((k) => k.startsWith(prefix)).sort().map((key) => ({ key })), truncated: false }; },
  };
  return { bucket: b, puts };
}

test('a deployment with no files binding fails where the bucket is handed over, and names the binding', () => {
  const store = { sealed: true, filesPending: () => true, filesDone: () => {}, openKeys: () => ({ sealFile: async (_at: string, plain: Uint8Array) => plain }) };
  // A Worker whose configuration has no r2_buckets line passes an undefined FILES to the object that holds the files.
  assert.throws(
    () => new SealedBlobs(undefined as never, 'i/x', store as never),
    (err: unknown) => err instanceof Error && /FILES binding is required/.test(err.message),
  );
});

/** The world the sweep tests start from: one plaintext file at `i/x/a`, a fake bucket over it, and a store whose file
 * flag starts pending. `duringWrite` answers the upload that arrives while the sweep runs, as the text the file then
 * holds, and the conditional write it answers for fails and leaves the newer bytes in place; null lets the write
 * through. */
function blobWorld(duringWrite: (key: string, attempt: number) => string | null) {
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const objects = new Map([['i/x/a', { bytes: enc.encode('first'), type: 'text/plain' }]]);
  const { bucket: b, puts } = bucket(objects);
  const put = b.put.bind(b);
  let attempts = 0;
  b.put = async (key, value, options) => {
    const arriving = options.onlyIf ? duringWrite(key, attempts++) : null;
    if (arriving !== null) { objects.set(key, { bytes: enc.encode(arriving), type: 'text/plain' }); return null; }
    return put(key, value, options);
  };
  let pending = true;
  const store = { sealed: true, filesPending: () => pending, filesDone: () => { pending = false; }, openKeys: () => ({ sealFile: async (_at: string, plain: Uint8Array) => plain }) };
  return { objects, b, puts, dec, pending: () => pending, sealExisting: () => new SealedBlobs(b, 'i/x', store as never).sealExisting() };
}

test('the file sweep leaves a file deleted while it read it deleted', async () => {
  const world = blobWorld(() => null);
  // The person deletes the file between the sweep's read and its write, which is the gap the guard closes.
  const b = world.b;
  const get = b.get.bind(b);
  b.get = async (key: string) => { const obj = await get(key); if (obj) await b.delete(key); return obj; };
  await world.sealExisting();
  assert.equal(world.objects.has('i/x/a'), false, 'the sweep wrote back a file that had been deleted');
  assert.deepEqual(world.puts, []);
});

test('the file sweep seals bytes that landed while it sealed', async () => {
  let swaps = 1;
  // An upload lands between the sweep's read and its conditional write, which fails the etag and writes nothing.
  const world = blobWorld(() => (swaps-- > 0 ? 'second' : null));
  await world.sealExisting();
  const left = world.objects.get('i/x/a')!;
  assert.equal(left.type, SEALED_FILE_TYPE, 'the newer bytes were left unsealed');
  // The fake seals by returning its input, so the bytes are the object's own content type and then the newer bytes.
  assert.equal(world.dec.decode(left.bytes), 'text/plain\nsecond');
  assert.equal(world.pending(), false);
});

test('the file sweep leaves the files pending when one keeps changing', async () => {
  // Every conditional write fails, as a file that is uploaded again at each attempt would make it.
  const world = blobWorld(() => `upload ${Math.random()}`);
  await world.sealExisting();
  assert.equal(world.pending(), true, 'the sweep marked the files done while one is still plaintext');
  assert.equal(world.objects.get('i/x/a')!.type, 'text/plain');
});
