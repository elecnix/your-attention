// The hand-off between the socket job and the measure job (#534): the box, and the process that holds the key to it.
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { newPair, open, readPublicKey, seal, type Box } from '../../scripts/measure-sealed-box.ts';
import { BOX, holder, plain, PUBLIC, stream } from '../../scripts/measure-sealed-holder.ts';
import { loadClient } from '../../scripts/measure-sealed-world.ts';

const box: Box = { url: 'https://your-attention-measure-12.sub.workers.dev/i/0123456789abcdef0123456789abcdef', token: 'owner-token-value', key: 'k'.repeat(43) };
const dir = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'box-test-'));

describe('the box', () => {
  it('opens with the key that made the public half, and with no other', () => {
    const a = newPair();
    const sealed = seal(readPublicKey(a.publicPem), box);
    assert.deepEqual(open(a.privateKey, JSON.stringify(sealed)), box);
    assert.throws(() => open(newPair().privateKey, JSON.stringify(sealed)), /does not open/);
  });
  it('holds neither the token nor the key in the clear', () => {
    const text = JSON.stringify(seal(readPublicKey(newPair().publicPem), box));
    for (const secret of [box.token, box.key, Buffer.from(box.token).toString('base64')]) assert.ok(!text.includes(secret), secret);
  });
  it('fails closed, with a sentence, on a missing or odd public key', () => {
    for (const bad of [undefined, '', '  \n', 'not a key']) assert.throws(() => readPublicKey(bad), /public key/, String(bad));
    const small = generateKeyPairSync('rsa', { modulusLength: 1024 }).publicKey.export({ type: 'spki', format: 'pem' }).toString();
    assert.throws(() => readPublicKey(small), /2048 bits/);
    const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ type: 'spki', format: 'pem' }).toString();
    assert.throws(() => readPublicKey(ec), /RSA/);
  });
  it('fails closed on a missing, empty or tampered ciphertext', () => {
    const a = newPair();
    for (const bad of [undefined, '', ' ', 'nope', '{}', JSON.stringify({ v: 1 })]) assert.throws(() => open(a.privateKey, bad), /ciphertext/, String(bad));
    const sealed = seal(readPublicKey(a.publicPem), box);
    assert.throws(() => open(a.privateKey, JSON.stringify({ ...sealed, tag: Buffer.alloc(16).toString('base64') })), /does not open/);
  });
  it('refuses a box that names an address that is no staging inbox, and a box with a field missing', () => {
    const a = newPair();
    const pub = readPublicKey(a.publicPem);
    assert.throws(() => open(a.privateKey, JSON.stringify(seal(pub, { ...box, url: 'https://app.workers.dev/i/0123456789abcdef0123456789abcdef' }))), /no staging inbox/);
    assert.throws(() => open(a.privateKey, JSON.stringify(seal(pub, { ...box, url: 'http://your-attention-measure-1.s.workers.dev/i/0123456789abcdef0123456789abcdef' }))), /no staging inbox/);
    assert.throws(() => seal(pub, { ...box, token: '' }), /no token/);
  });
});

// The holder serves a Unix socket of mode 0600, and runs only on the Ubuntu runner of the socket job.
describe('the holder', { skip: process.platform === 'win32' }, () => {
  it('writes the public key, opens the box that arrives, and sends the masks before any other line', async () => {
    const d = dir();
    const seen: Box[] = [];
    const done = holder({ dir: d, connectMs: 20000, boxMs: 5000, run: async (b, line) => { seen.push(b); line(`checked ${b.token} and ${b.key}\n::error::injected\nlast`); return 0; } });
    for (let i = 0; i < 50 && !fs.existsSync(PUBLIC(d)); i++) await new Promise((r) => setTimeout(r, 20));
    const sealed = seal(readPublicKey(fs.readFileSync(PUBLIC(d), 'utf8')), box);
    fs.mkdirSync(path.dirname(BOX(d)), { recursive: true });
    fs.writeFileSync(BOX(d), JSON.stringify(sealed));
    // The socket appears, and the holder narrows its mode right after it listens.
    for (let i = 0; i < 200 && !(fs.existsSync(path.join(d, 'holder.sock')) && (fs.statSync(path.join(d, 'holder.sock')).mode & 0o777) === 0o600); i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(fs.statSync(path.join(d, 'holder.sock')).mode & 0o777, 0o600);
    const lines: string[] = [];
    const code = await stream(d, (l) => lines.push(l));
    await done;
    assert.equal(code, 0);
    assert.deepEqual(seen, [box]);
    assert.deepEqual(lines.slice(0, 2), [`::add-mask::${box.token}`, `::add-mask::${box.key}`]);
    assert.ok(!lines.slice(2).join('\n').includes(box.token) && !lines.slice(2).join('\n').includes(box.key), 'the output carries neither value');
    assert.ok(lines.includes('> ::error::injected'), 'a command in the ref\'s output is printed plainly');
    assert.ok(lines.includes('last'), 'a last line with no newline still arrives');
  });
  it('never writes its private key to the folder', async () => {
    const d = dir();
    const done = holder({ dir: d, connectMs: 300, boxMs: 0, run: async () => 0 });
    await done;
    const files: string[] = [];
    const walk = (p: string): void => { for (const e of fs.readdirSync(p, { withFileTypes: true })) { const f = path.join(p, e.name); if (e.isDirectory()) walk(f); else files.push(f); } };
    walk(d);
    for (const f of files) assert.ok(!/PRIVATE KEY/.test(fs.readFileSync(f, 'utf8')), f);
  });
  it('fails with a sentence when no ciphertext arrives, and when the holder is gone', async () => {
    const d = dir();
    const done = holder({ dir: d, connectMs: 20000, boxMs: 1000, run: async () => 0, sleep: async () => {} });
    const lines: string[] = [];
    const code = await stream(d, (l) => lines.push(l));
    await done;
    assert.equal(code, 1);
    assert.match(lines.join('\n'), /published no ciphertext/);
    await assert.rejects(stream(dir(), () => {}, { tries: 2, sleep: async () => {} }), /private key is gone/);
  });
  it('prints a workflow command of the measured ref plainly', () => {
    assert.equal(plain('::add-mask::x'), '> ::add-mask::x');
    assert.equal(plain('  ::error::x'), '  > ::error::x');
    assert.equal(plain('a :: b'), 'a :: b');
  });
});

describe('loadClient', () => {
  it('names the file when the ref exports no Client class', async () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'client-test-'));
    const file = path.join(d, 'client.ts');
    fs.writeFileSync(file, 'export const other = 1;\n');
    await assert.rejects(loadClient(file), /exports no Client class/);
    // A module loads once per address, so the second case uses a file of its own.
    const good = path.join(d, 'client-ok.ts');
    fs.writeFileSync(good, 'export class Client {}\n');
    assert.equal(typeof (await loadClient(good)), 'function');
  });
});
