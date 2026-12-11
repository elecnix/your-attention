import assert from 'node:assert/strict';
import { test } from 'node:test';
import { same } from '../../src/core/crypto.ts';
import { InboxKeys, encodeKey, keyCheck, parseInboxKey, valuePlace } from '../../src/core/store-seal.ts';

const enc = new TextEncoder();
const dec = new TextDecoder();
const newKey = () => crypto.getRandomValues(new Uint8Array(32));

test('a key reads back from its 43-character base64url form, and nothing else reads as a key', () => {
  const k = newKey();
  const text = encodeKey(k);
  assert.equal(text.length, 43);
  assert.deepEqual(parseInboxKey(text), k);
  assert.equal(parseInboxKey(text.slice(1)), undefined);
  assert.equal(parseInboxKey(`${text}=`), undefined);
  assert.equal(parseInboxKey(text.replace(/.$/, '+')), undefined);
  assert.equal(parseInboxKey(42), undefined);
  // The last character carries two spare bits, which must be clear: the same significant bits with a spare bit set
  // would be another text for the same key.
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const last = alphabet.indexOf(text.at(-1)!);
  assert.equal(last % 4, 0, 'a key\'s own text leaves both spare bits clear');
  for (const spare of [1, 2, 3]) assert.equal(parseInboxKey(text.slice(0, 42) + alphabet[last + spare]), undefined);
});

test('a value sealed under a key opens under the same key and place', async () => {
  const keys = await InboxKeys.derive(newKey());
  const place = valuePlace('inbox-1', 'cards', 'row-1');
  const sealed = await keys.sealValue(place, enc.encode('a card titled Kestrel'));
  assert.equal(dec.decode(await keys.openValue(place, sealed)), 'a card titled Kestrel');
  assert.ok(!dec.decode(sealed).includes('Kestrel'));
});

test('a wrong key does not open a value', async () => {
  const place = valuePlace('inbox-1', 'cards', 'row-1');
  const sealed = await (await InboxKeys.derive(newKey())).sealValue(place, enc.encode('secret'));
  await assert.rejects((await InboxKeys.derive(newKey())).openValue(place, sealed), /did not open/);
});

test('a value moved to another place does not open', async () => {
  const keys = await InboxKeys.derive(newKey());
  const sealed = await keys.sealValue(valuePlace('inbox-1', 'cards', 'row-1'), enc.encode('secret'));
  await assert.rejects(keys.openValue(valuePlace('inbox-1', 'cards', 'row-2'), sealed));
  await assert.rejects(keys.openValue(valuePlace('inbox-1', 'answers', 'row-1'), sealed));
  await assert.rejects(keys.openValue(valuePlace('inbox-2', 'cards', 'row-1'), sealed));
});

test('a changed ciphertext does not open', async () => {
  const keys = await InboxKeys.derive(newKey());
  const place = valuePlace('inbox-1', 'cards', 'row-1');
  const sealed = await keys.sealValue(place, enc.encode('secret'));
  for (const i of [0, 12, sealed.length - 1]) {
    const changed = sealed.slice();
    changed[i]! ^= 1;
    await assert.rejects(keys.openValue(place, changed));
  }
  await assert.rejects(keys.openValue(place, sealed.subarray(0, 20)));
});

test('a file seals under its own key, so a stored value does not open as a file', async () => {
  const keys = await InboxKeys.derive(newKey());
  const sealed = await keys.sealValue('p', enc.encode('bytes'));
  await assert.rejects(keys.openFile('p', sealed));
  assert.equal(dec.decode(await keys.openFile('p', await keys.sealFile('p', enc.encode('bytes')))), 'bytes');
});

test('the key check tells the right key from a wrong one, and a row id names nothing', async () => {
  const k = newKey();
  const check = await keyCheck(k);
  assert.equal(same(check, await keyCheck(k)), true);
  assert.equal(same(check, await keyCheck(newKey())), false);
  // The check is bytes, so the key text is compared as the text the check's bytes make.
  assert.ok(!Buffer.from(check).toString('base64url').includes(encodeKey(k)));
  const keys = await InboxKeys.derive(k);
  const id = await keys.rowId('templates', 'release notes');
  assert.match(id, /^[0-9a-f]{40}$/);
  assert.equal(id, await keys.rowId('templates', 'release notes'));
  assert.notEqual(id, await keys.rowId('widgets', 'release notes'));
});
