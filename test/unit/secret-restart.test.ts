// A secret card's answer opens in the session that posted it even when the channel that posted it has ended and a new
// channel of the same session receives the answer: a reboot, a resume or a plugin restart. SPEC.md#delivery-in-the-session
// holds the contract, and issue #466 the defect.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { Inbox, type Caller } from '../../src/core/inbox.ts';
import { sealValue } from '../../src/core/sealed.ts';
import { MemoryStorage } from '../../src/core/storage.ts';
import type { Card, NewCard } from '../../src/core/types.ts';
import { SEAL_KEY_TTL_MS, SecretRequests } from '../../src/integrations/secrets.ts';
import { runTool } from '../../src/integrations/run-tool.ts';
import type { Client } from '../../src/client.ts';

const AGENT = 'claude:s1';
const NAME = 'VAULT_PASSPHRASE';
const agent: Caller = { token: 'ta', role: 'agent' };
const T0 = Date.UTC(2026, 11, 8, 12, 0);

/** An inbox, a folder for the session's keys, and a channel of the session, which `restart` replaces with a new one. */
function setup() {
  let now = T0;
  const clock = (): number => now;
  const inbox = new Inbox(new MemoryStorage(), clock);
  const keyDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ya-seal-'));
  const channel = (who = AGENT) => {
    const secrets = new SecretRequests(clock, { keyDir });
    const client = {
      post: async (c: NewCard) => inbox.postCard(agent, c),
      close: async () => {},
    } as unknown as Client;
    const ctx = { inbox: client, secrets, agent: who, origin: async () => undefined, arrival: 'later' } as unknown as Parameters<typeof runTool>[0];
    return { secrets, ctx };
  };
  return { inbox, keyDir, channel, advance: (ms: number) => { now += ms; }, done: () => fs.rmSync(keyDir, { recursive: true, force: true }) };
}

/** The public key the page seals to, from the secret field of the card as the inbox stores it. */
function keyOf(body: string): JsonWebKey {
  const literal = /SecretInput\("VAULT_PASSPHRASE", ("(?:[^"\\]|\\.)*")\)/.exec(body)![1]!;
  return JSON.parse(JSON.parse(literal)) as JsonWebKey;
}

/** Every file under `dir`. */
const files = (dir: string): string[] => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name));

const post = (ctx: Parameters<typeof runTool>[0], id = 'r1') => runTool(ctx, 'card_post', { id, title: 'Passphrase for the vault?', body: `root = Card([field])\nfield = widget secret ${JSON.stringify({ name: NAME, purpose: 'the vault' })}` });

describe('a secret card whose session restarted before the answer arrived', () => {
  it('opens the answer in the new channel of the same session', async () => {
    const s = setup();
    try {
      await post(s.channel().ctx);
      const restarted = s.channel();
      const card = s.inbox.getCard('r1');
      const answer = await s.inbox.answer('r1', { version: 1, values: { [NAME]: await sealValue(keyOf(card.body!), 'passphrase-one') } });
      assert.equal(restarted.secrets.canOpenCard('r1', AGENT), true, 'the new channel can open the card');
      const text = await restarted.secrets.receive(card, answer);
      assert.doesNotMatch(text, /no longer has the key/);
      assert.deepEqual(restarted.secrets.env(AGENT), { [NAME]: 'passphrase-one' });
    } finally {
      s.done();
    }
  });

  it('refuses a value sealed to an earlier version of the card, and opens the one sealed to the revision after a restart', async () => {
    const s = setup();
    try {
      const first = s.channel();
      await post(first.ctx);
      const earlier = keyOf(s.inbox.getCard('r1').body!);
      await post(first.ctx);
      const current = keyOf(s.inbox.getCard('r1').body!);
      assert.notDeepEqual(current, earlier, 'the revision made a new key pair');
      // The person read version 1, and the agent revised the card since, so the inbox takes no value for it.
      await assert.rejects(s.inbox.answer('r1', { version: 1, values: { [NAME]: await sealValue(earlier, 'passphrase-old') } }), /nothing was sent, because the card changed to version 2 after you read version 1/);
      const restarted = s.channel();
      const card = s.inbox.getCard('r1');
      const answer = await s.inbox.answer('r1', { version: 2, values: { [NAME]: await sealValue(current, 'passphrase-new') } });
      const text = await restarted.secrets.receive(card, answer);
      assert.doesNotMatch(text, /no longer has the key/);
      assert.deepEqual(restarted.secrets.env(AGENT), { [NAME]: 'passphrase-new' });
    } finally {
      s.done();
    }
  });

  it('keeps the key in a file only this user can read, in a folder only this user can enter', { skip: process.platform === 'win32' ? 'needs file modes' : false }, async () => {
    const s = setup();
    try {
      await post(s.channel().ctx);
      const kept = files(s.keyDir);
      assert.equal(kept.length, 1);
      assert.equal(fs.statSync(kept[0]!).mode & 0o777, 0o600);
      for (let dir = path.dirname(kept[0]!); dir !== path.dirname(s.keyDir); dir = path.dirname(dir)) {
        assert.equal(fs.statSync(dir).mode & 0o777, 0o700, dir);
      }
    } finally {
      s.done();
    }
  });

  it('does not open the answer in another session', async () => {
    const s = setup();
    try {
      await post(s.channel().ctx);
      const other = s.channel('claude:s2');
      const card = s.inbox.getCard('r1');
      const answer = await s.inbox.answer('r1', { version: 1, values: { [NAME]: await sealValue(keyOf(card.body!), 'passphrase-one') } });
      assert.equal(other.secrets.canOpenCard('r1', 'claude:s2'), false);
      assert.match(await other.secrets.receive({ ...card, agent: 'claude:s2' }, answer), /no longer has the key/);
    } finally {
      s.done();
    }
  });

  it('removes the key once the session read the answer', async () => {
    const s = setup();
    try {
      const first = s.channel();
      await post(first.ctx);
      const card = s.inbox.getCard('r1');
      const answer = await s.inbox.answer('r1', { version: 1, values: { [NAME]: await sealValue(keyOf(card.body!), 'passphrase-one') } });
      await first.secrets.receive(card, answer);
      assert.equal(files(s.keyDir).length, 1, 'an answer received but not read yet keeps its key, since the stream hands it again after a restart');
      first.secrets.consumed('r1');
      assert.deepEqual(files(s.keyDir), []);
      assert.deepEqual(first.secrets.env(AGENT), { [NAME]: 'passphrase-one' }, 'the channel that read it keeps the value');
    } finally {
      s.done();
    }
  });

  it('removes the key when the agent closes the card', async () => {
    const s = setup();
    try {
      const first = s.channel();
      await post(first.ctx);
      await runTool(first.ctx, 'card_close', { card_id: 'r1', kind: 'retracted', outcome: 'the vault no longer needs it' });
      assert.deepEqual(files(s.keyDir), []);
      assert.equal(s.channel().secrets.canOpenCard('r1', AGENT), false);
    } finally {
      s.done();
    }
  });

  it('removes the key when a session of another agent closes the card', async () => {
    const s = setup();
    try {
      await post(s.channel().ctx);
      await runTool(s.channel('claude:ancestor').ctx, 'card_close', { card_id: 'r1', kind: 'retracted', outcome: 'the vault no longer needs it' });
      assert.deepEqual(files(s.keyDir), []);
    } finally {
      s.done();
    }
  });

  it('still posts the card, with its key in memory, when the key folder is refused', async () => {
    const s = setup();
    try {
      fs.rmSync(s.keyDir, { recursive: true });
      fs.writeFileSync(s.keyDir, 'not a folder');
      const channel = s.channel();
      assert.match(await post(channel.ctx), /Posted card r1/);
      const card = s.inbox.getCard('r1');
      const answer = await s.inbox.answer('r1', { version: 1, values: { [NAME]: await sealValue(keyOf(card.body!), 'passphrase-one') } });
      await channel.secrets.receive(card, answer);
      assert.deepEqual(channel.secrets.env(AGENT), { [NAME]: 'passphrase-one' });
    } finally {
      s.done();
    }
  });

  it('never follows a link in the key folder when it sweeps', { skip: process.platform === 'win32' ? 'needs symlinks' : false }, async () => {
    const s = setup();
    const outside = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ya-outside-'));
    try {
      fs.writeFileSync(path.join(outside, 'notes.json'), 'not a key');
      fs.mkdirSync(s.keyDir, { recursive: true });
      fs.symlinkSync(outside, path.join(s.keyDir, '0123456789abcdef'));
      s.channel();
      assert.equal(fs.existsSync(path.join(outside, 'notes.json')), true);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
      s.done();
    }
  });

  it('never follows the key folder itself when it is a link', { skip: process.platform === 'win32' ? 'needs symlinks' : false }, async () => {
    const s = setup();
    const outside = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ya-outside-'));
    try {
      fs.mkdirSync(path.join(outside, 'notes'));
      fs.writeFileSync(path.join(outside, 'notes', 'a.json'), 'not a key');
      fs.rmSync(s.keyDir, { recursive: true, force: true });
      fs.symlinkSync(outside, s.keyDir);
      const channel = s.channel();
      await post(channel.ctx);
      const only = [path.join(outside, 'notes', 'a.json')];
      assert.deepEqual(files(outside), only, 'the key went nowhere under the link');
      channel.secrets.forgetCard('r1');
      assert.deepEqual(files(outside), only, 'the forget removed nothing under the link');
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
      s.done();
    }
  });

  it('names the posted card even when keeping its key on disk fails', async () => {
    const s = setup();
    try {
      const channel = s.channel();
      (channel.secrets as unknown as { store: { save: () => Promise<boolean> } }).store.save = async () => { throw new Error('disk gone'); };
      assert.match(await post(channel.ctx), /Posted card r1/);
      const card = s.inbox.getCard('r1');
      const answer = await s.inbox.answer('r1', { version: 1, values: { [NAME]: await sealValue(keyOf(card.body!), 'passphrase-one') } });
      await channel.secrets.receive(card, answer);
      assert.deepEqual(channel.secrets.env(AGENT), { [NAME]: 'passphrase-one' }, 'the key stayed in memory');
    } finally {
      s.done();
    }
  });

  it('answers that an expired key is gone even when its file cannot be removed', { skip: process.platform === 'win32' || process.getuid?.() === 0 ? 'needs file modes that bind this user' : false }, async () => {
    const s = setup();
    const kept: string[] = [];
    try {
      const channel = s.channel();
      await post(channel.ctx);
      kept.push(path.dirname(files(s.keyDir)[0]!));
      s.advance(SEAL_KEY_TTL_MS + 1);
      fs.chmodSync(kept[0]!, 0o500);
      assert.equal(channel.secrets.canOpenCard('r1', AGENT), true, 'this channel still holds the key in memory');
      assert.equal(s.channel().secrets.canOpenCard('r1', AGENT), false);
    } finally {
      for (const dir of kept) fs.chmodSync(dir, 0o700);
      s.done();
    }
  });

  it('answers that no key is there when the key file holds null', async () => {
    const s = setup();
    try {
      await post(s.channel().ctx);
      const restarted = s.channel();
      fs.writeFileSync(files(s.keyDir)[0]!, 'null');
      assert.equal(restarted.secrets.canOpenCard('r1', AGENT), false);
    } finally {
      s.done();
    }
  });

  it('redeems an approved one-time code in a channel that started after the card was posted', async () => {
    const s = setup();
    try {
      // A stand-in inbox, since this one keeps no one-time code keys: it stores the card as posted.
      let card = undefined as unknown as Card;
      const first = s.channel();
      const ctx = { ...first.ctx, inbox: { post: async (c: NewCard) => (card = { ...c, agent: AGENT, otp: ['NPM_OTP'], createdAt: T0 } as unknown as Card), close: async () => {} } } as unknown as Parameters<typeof runTool>[0];
      await runTool(ctx, 'card_post', { id: 'o1', title: 'Code for the publish?', body: `root = Card([npm])\nnpm = widget otp ${JSON.stringify({ name: 'NPM_OTP', key: 'npm', purpose: 'npm stage publish' })}` });
      assert.equal(files(s.keyDir).length, 1, 'the posting channel kept the key on disk');
      const restarted = s.channel();
      await restarted.secrets.receive(card, { values: { NPM_OTP: { ticket: 'T1', key: 'npm', expiresAt: T0 + 60_000 } } } as never);
      restarted.secrets.consumed('o1');
      assert.equal(restarted.secrets.canOpenTicket('T1'), true);
    } finally {
      s.done();
    }
  });

  it('removes a half-written key whose writer pid now belongs to another process, once it is a minute old', async () => {
    const s = setup();
    try {
      const folder = path.join(s.keyDir, '0123456789abcdef');
      fs.mkdirSync(folder, { recursive: true });
      // This process runs, so its pid stands for one the system gave again to another process.
      const tmp = path.join(folder, `fedcba9876543210.json.${process.pid}.tmp`);
      fs.writeFileSync(tmp, '{"keys":[]}');
      const old = new Date(Date.now() - 120_000);
      fs.utimesSync(tmp, old, old);
      s.channel();
      assert.equal(fs.existsSync(tmp), false);
    } finally {
      s.done();
    }
  });

  it('sweeps a key a killed channel left half written', async () => {
    const s = setup();
    try {
      const folder = path.join(s.keyDir, '0123456789abcdef');
      fs.mkdirSync(folder, { recursive: true });
      // A pid above the largest any system gives, so no live process wrote it.
      fs.writeFileSync(path.join(folder, 'fedcba9876543210.json.2147483646.tmp'), '{"keys":[]}');
      s.channel();
      assert.equal(fs.existsSync(folder), false);
    } finally {
      s.done();
    }
  });

  it('drops a key older than its time limit', async () => {
    const s = setup();
    try {
      await post(s.channel().ctx);
      s.advance(SEAL_KEY_TTL_MS + 1);
      const late = s.channel();
      assert.equal(late.secrets.canOpenCard('r1', AGENT), false);
      assert.deepEqual(files(s.keyDir), [], 'a new channel sweeps the stale key');
    } finally {
      s.done();
    }
  });
});
