// The synchronous row seal and the Web Crypto seal agree: each opens what the other sealed, they name a row the same,
// and they make the same key check, so the stored bytes of a row do not depend on which one wrote it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RowKeys, rowKeyCheck } from '../../src/cloudflare/row-seal.ts';
import { InboxKeys, keyCheck, valuePlace } from '../../src/core/store-seal.ts';

const enc = new TextEncoder();
const dec = new TextDecoder();

test('the row seal and the Web Crypto seal open each other, and agree on row ids and the key check', async () => {
  const key = crypto.getRandomValues(new Uint8Array(32));
  const rows = RowKeys.derive(key);
  const web = await InboxKeys.derive(key);
  const ad = valuePlace('object-1', 'cards', 'row-1');
  assert.equal(dec.decode(await web.openValue(ad, rows.seal(ad, enc.encode('sealed by node:crypto')) as Uint8Array<ArrayBuffer>)), 'sealed by node:crypto');
  assert.equal(dec.decode(rows.open(ad, await web.sealValue(ad, enc.encode('sealed by Web Crypto')))), 'sealed by Web Crypto');
  assert.equal(rows.rowId('cards', 'c1'), await web.rowId('cards', 'c1'));
  assert.equal(rowKeyCheck(key), await keyCheck(key));
});

test('a row opens only with its key, its place and its bytes, and the error names none of them', () => {
  const key = crypto.getRandomValues(new Uint8Array(32));
  const rows = RowKeys.derive(key);
  const ad = valuePlace('object-1', 'cards', 'row-1');
  const sealed = rows.seal(ad, enc.encode('the value'));
  const refused = (run: () => unknown) => assert.throws(run, (e: Error) => e.message === 'a sealed value did not open: the key, its place or its bytes differ');
  refused(() => RowKeys.derive(crypto.getRandomValues(new Uint8Array(32))).open(ad, sealed));
  refused(() => rows.open(valuePlace('object-1', 'cards', 'row-2'), sealed));
  const changed = new Uint8Array(sealed);
  changed[20] = changed[20]! ^ 1;
  refused(() => rows.open(ad, changed));
  assert.equal(rows.opened, 0);
  rows.open(ad, sealed);
  assert.equal(rows.opened, 1);
});
