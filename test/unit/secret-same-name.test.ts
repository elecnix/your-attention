// Two cards that ask for one variable name: the second card's answer must not hand back the first value, and the first
// must never come back over the second. SPEC.md#secret-grants and SPEC.md#delivery-in-the-session hold the contract.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Inbox, type Caller } from '../../src/core/inbox.ts';
import { newSealKeys, sealValue } from '../../src/core/sealed.ts';
import { MemoryStorage } from '../../src/core/storage.ts';
import type { Answer, NewCard, SecretInfo } from '../../src/core/types.ts';
import { SecretRequests } from '../../src/integrations/secrets.ts';
import { runTool } from '../../src/integrations/run-tool.ts';
import type { Client } from '../../src/client.ts';

const AGENT = 'pi:s1';
const NAME = 'VAULT_PASSPHRASE';
const T0 = Date.UTC(2026, 11, 30, 6, 0);
const MIN = 60_000;
/** A gap shorter than a grant's idle window, so the first value is still live when the second card asks for the name. */
const GAP = 10 * MIN;

/** A session that posts into an in-memory inbox, as card_post does. Its clock is the inbox's, so a card's own posted
 * moment is the moment this session sees. */
function setup() {
  let now = T0;
  const inbox = new Inbox(new MemoryStorage(), () => now);
  const secrets = new SecretRequests(() => now);
  const client = { post: async (c: NewCard) => inbox.postCard(agent, c) } as unknown as Client;
  const ctx = { inbox: client, secrets, agent: AGENT, origin: async () => undefined, arrival: 'later' } as unknown as Parameters<typeof runTool>[0];
  return { inbox, secrets, ctx, clock: { advance: (ms: number) => { now += ms; } } };
}

const agent: Caller = { token: 'ta', role: 'agent' };

/** The public key card_post filled into the body's secret field, as the inbox stored the placed widget. */
function keyOf(body: string): JsonWebKey {
  const literal = /SecretInput\("VAULT_PASSPHRASE", ("(?:[^"\\]|\\.)*")\)/.exec(body)![1]!;
  return JSON.parse(JSON.parse(literal)) as JsonWebKey;
}

/** Post a card through card_post, as the session does, and answer it with `value` sealed to the card's own key. */
async function posted({ inbox, secrets, ctx }: ReturnType<typeof setup>, id: string, purpose: string, value: string) {
  await runTool(ctx, 'card_post', { id, title: `Passphrase for ${purpose}?`, body: `root = Card([field])\nfield = widget secret ${JSON.stringify({ name: NAME, purpose })}` });
  const card = inbox.getCard(id);
  const answer = await inbox.answer(id, { version: 1, values: { [NAME]: await sealValue(keyOf(card.body!), value) } });
  return { card, answer, said: await secrets.receiveDetail(card, answer) };
}

describe('a second card that asks for a name the session already holds', () => {
  it('is not handed the earlier card\'s value while it waits for its own answer', async () => {
    const s = setup();
    await posted(s, 'a1', 'the terraform apply', 'passphrase-one');
    assert.deepEqual(s.secrets.env(AGENT), { [NAME]: 'passphrase-one' }, 'the first card\'s grant is delivered');

    s.clock.advance(GAP);
    // A second card, posted a moment later, for a different secret in the same vault.
    await runTool(s.ctx, 'card_post', { id: 'b1', title: 'Passphrase for the openrouter management key?', body: `root = Card([field])\nfield = widget secret ${JSON.stringify({ name: NAME, purpose: 'the openrouter management key' })}` });
    assert.deepEqual(s.secrets.env(AGENT), {}, 'the value card a1 gave is not card b1\'s answer');
    assert.match(s.secrets.missingIn('vault read "$VAULT_PASSPHRASE"', AGENT) ?? '',
      /VAULT_PASSPHRASE, waiting on card b1 for the openrouter management key/);

    // The person answers the second card: now its value is what a command reads, and the line names what it replaced.
    const card = s.inbox.getCard('b1');
    const answer = await s.inbox.answer('b1', { version: 1, values: { [NAME]: await sealValue(keyOf(card.body!), 'passphrase-two') } });
    const said = (await s.secrets.receiveDetail(card, answer)).text;
    assert.deepEqual(s.secrets.env(AGENT), { [NAME]: 'passphrase-two' });
    assert.match(said, /It replaces the value card a1 gave/, 'the swap is not silent');
    assert.doesNotMatch(said, /passphrase-one|passphrase-two/, 'the lines carry no value');
  });

  it('keeps the newer card\'s value when the same moment posted both cards', async () => {
    // A session can post two cards in one turn, and the inbox stamps both with the same millisecond. The posting order
    // the session keeps is what parts them, so the second card still owns the name.
    const s = setup();
    const first = await posted(s, 'a1', 'the terraform apply', 'passphrase-one');
    const second = await posted(s, 'b1', 'the openrouter management key', 'passphrase-two');
    assert.equal(first.card.createdAt, second.card.createdAt, 'both cards carry one posted moment');
    assert.deepEqual(s.secrets.env(AGENT), { [NAME]: 'passphrase-two' });

    // The first card's answer again, as a stream that hands the same answer twice.
    const duplicate = await s.secrets.receiveDetail(first.card, first.answer);
    assert.deepEqual(s.secrets.env(AGENT), { [NAME]: 'passphrase-two' }, 'an older card never takes the name back');
    assert.deepEqual(duplicate.granted, [], 'the value it did not hold is not listed as granted');
    assert.match(duplicate.text, /follows card b1 on that name/);
  });

  it('keeps the newer card\'s value when an earlier card\'s answer arrives after it', async () => {
    const s = setup();
    const first = await posted(s, 'a1', 'the terraform apply', 'passphrase-one');
    s.clock.advance(GAP);
    await posted(s, 'b1', 'the openrouter management key', 'passphrase-two');

    s.clock.advance(MIN);
    const late = await s.secrets.receiveDetail(first.card, first.answer);
    assert.deepEqual(s.secrets.env(AGENT), { [NAME]: 'passphrase-two' });
    assert.match(late.text, /follows card b1 on that name/);
  });

  it('does not let an older answer take the name back after a newer card decided it', async () => {
    // The person declines the name on the newest card, so the value the card before it gave ends. A stream that hands
    // the oldest answer again must not arm the name with an hour-old value.
    const s = setup();
    const a = await posted(s, 'a1', 'the terraform apply', 'passphrase-one');
    s.clock.advance(GAP);
    await posted(s, 'b1', 'the openrouter management key', 'passphrase-two');
    s.clock.advance(GAP);
    await runTool(s.ctx, 'card_post', { id: 'c1', title: 'Not this one?', body: `root = Card([field])\nfield = widget secret ${JSON.stringify({ name: NAME, purpose: 'the release' })}` });
    await s.secrets.receiveDetail(s.inbox.getCard('c1'), {
      card: 'c1', version: 1, comment: '', savedAt: T0 + 2 * GAP, values: { [NAME]: { decline: true } },
    } as unknown as Answer);
    assert.deepEqual(s.secrets.env(AGENT), {}, 'the decline ended the value card b1 gave');

    const again = await s.secrets.receiveDetail(a.card, a.answer);
    // Card b1's ask is what keeps the name undelivered until now, so drop it: with nothing waiting, only a guard on the
    // decision itself keeps the older value out.
    s.secrets.forgetCard('b1');
    assert.deepEqual(s.secrets.env(AGENT), {}, 'an older answer does not arm the name again');
    assert.match(again.text, /follows card c1 on that name/);
  });

  it('drops the name when this session cannot open the answer, rather than keep the other card\'s value', async () => {
    const s = setup();
    await posted(s, 'a1', 'the terraform apply', 'passphrase-one');
    s.clock.advance(GAP);
    await runTool(s.ctx, 'card_post', { id: 'b1', title: 'Passphrase for the openrouter management key?', body: `root = Card([field])\nfield = widget secret ${JSON.stringify({ name: NAME, purpose: 'the openrouter management key' })}` });
    // A key this session does not hold, as a session that restarted before the answer arrived has.
    const elsewhere = await newSealKeys();
    const said = await s.secrets.receiveDetail(s.inbox.getCard('b1'), {
      card: 'b1', version: 1, comment: '', savedAt: T0 + GAP, values: { [NAME]: await sealValue(elsewhere.publicKey, 'passphrase-two') },
    } as unknown as Answer);
    assert.match(said.text, /no longer has the key to open it/);
    assert.deepEqual(s.secrets.env(AGENT), {}, 'the value card a1 gave is not card b1\'s answer');
    assert.match(s.secrets.missingIn('vault read "$VAULT_PASSPHRASE"', AGENT) ?? '', /VAULT_PASSPHRASE/);
  });
});

describe('a card that asks for a name its agent already holds', () => {
  const owner: Caller = { token: 'to', role: 'owner' };

  /** A card the inbox stores, whose body places the secret widget with `publicKey`. */
  function posted(id: string, publicKey: JsonWebKey, who = 's1'): NewCard {
    const body = `root = Card([field])\nfield = widget secret ${JSON.stringify({ name: NAME, purpose: 'the terraform apply', publicKey: JSON.stringify(publicKey) })}`;
    return { id, agent: who, title: `Passphrase for card ${id}?`, body };
  }

  it('says on the card which record a value sent here would replace', async () => {
    const now = T0;
    const inbox = new Inbox(new MemoryStorage(), () => now);
    const first = await newSealKeys();
    inbox.postCard(agent, posted('a1', first.publicKey));
    await inbox.answer('a1', { version: 1, values: { [NAME]: await sealValue(first.publicKey, 'passphrase-one') } });

    const detail: { replaces?: { field: string; secret: SecretInfo }[] } = inbox.cardDetail('a1', true);
    assert.equal(detail.replaces, undefined, 'the card whose record it is draws no warning');

    const second = await newSealKeys();
    inbox.postCard(agent, posted('b1', second.publicKey));
    const asking: { replaces?: { field: string; secret: SecretInfo }[] } = inbox.cardDetail('b1', true);
    assert.deepEqual(asking.replaces?.map((r) => [r.field, r.secret.name, r.secret.card]), [[NAME, NAME, 'a1']]);

    // Another agent's record is no warning for this card.
    inbox.postCard(agent, posted('c1', (await newSealKeys()).publicKey, 's2'));
    assert.equal((inbox.cardDetail('c1', true) as { replaces?: unknown }).replaces, undefined);

    // Once the person answers, the record is this card's own, so the card warns about nothing.
    await inbox.answer('b1', { version: 1, values: { [NAME]: await sealValue(second.publicKey, 'passphrase-two') } });
    assert.equal((inbox.cardDetail('b1', true) as { replaces?: unknown }).replaces, undefined);
    assert.equal(inbox.listSecrets(owner).length, 1, 'one live record per agent and name');
  });
});
