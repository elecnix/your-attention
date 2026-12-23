// How long a value the person typed on a secret card stays with the session: until the session ends, the agent revokes
// it, or the session's max age passes, and never because the session paused between two commands.
// SPEC.md#delivery-in-the-session holds the contract.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Inbox, type Caller } from '../../src/core/inbox.ts';
import { sealValue } from '../../src/core/sealed.ts';
import { GRANT_MAX_MS } from '../../src/core/secret-sources.ts';
import { TYPED_RETENTION_MS, initialCeiling } from '../../src/core/secret-records.ts';
import { MemoryStorage } from '../../src/core/storage.ts';
import type { NewCard } from '../../src/core/types.ts';
import { SECRET_MAX_AGE_MS, SecretRequests, secretMaxAge } from '../../src/integrations/secrets.ts';
import { runTool } from '../../src/integrations/run-tool.ts';
import type { Client } from '../../src/client.ts';

const AGENT = 'claude:s1';
const NAME = 'OPENROUTER_API_KEY';
const T0 = Date.UTC(2026, 11, 8, 12, 0);
const MIN = 60_000;
const HOUR = 60 * MIN;
const agent: Caller = { token: 'ta', role: 'agent' };

/** A session that posts into an in-memory inbox, with a clock the test moves. */
function setup(opts: { maxAgeMs?: number } = {}) {
  let now = T0;
  const clock = (): number => now;
  const inbox = new Inbox(new MemoryStorage(), clock);
  const secrets = new SecretRequests(clock, opts);
  const client = {
    post: async (c: NewCard) => inbox.postCard(agent, c),
    secrets: async (who?: string) => ({ secrets: inbox.listSecrets(agent, who) }),
    forgetSecret: async (id: string, who?: string) => ({ secret: inbox.forgetSecret(agent, id, who) }),
  } as unknown as Client;
  const ctx = { inbox: client, secrets, agent: AGENT, origin: async () => undefined, arrival: 'later' } as unknown as Parameters<typeof runTool>[0];
  return { inbox, secrets, ctx, advance: (ms: number) => { now += ms; }, now: clock };
}

/** The public key the page seals to, from the secret field of the card as the inbox stores it. */
function keyOf(body: string): JsonWebKey {
  const literal = new RegExp(`SecretInput\\("${NAME}", ("(?:[^"\\\\]|\\\\.)*")\\)`).exec(body)![1]!;
  return JSON.parse(JSON.parse(literal)) as JsonWebKey;
}

/** Post a secret card through card_post, and answer it with a typed value. */
async function granted(s: ReturnType<typeof setup>) {
  await runTool(s.ctx, 'card_post', { id: 'k1', title: 'OpenRouter key?', body: `root = Card([field])\nfield = widget secret ${JSON.stringify({ name: NAME, purpose: 'the eval runs' })}` });
  const card = s.inbox.getCard('k1');
  const answer = await s.inbox.answer('k1', { version: 1, values: { [NAME]: await sealValue(keyOf(card.body!), 'sk-test-value') } });
  return { card, text: await s.secrets.receive(card, answer) };
}

const record = (s: ReturnType<typeof setup>) => s.inbox.listSecrets(agent, AGENT).find((r) => r.name === NAME)!;

describe('a value the person typed on a secret card', () => {
  it('still reaches a command after 20 minutes without use', async () => {
    const s = setup();
    await granted(s);
    assert.deepEqual(s.secrets.env(AGENT), { [NAME]: 'sk-test-value' });
    s.advance(20 * MIN);
    assert.deepEqual(s.secrets.env(AGENT), { [NAME]: 'sk-test-value' }, 'a pause for review does not end the grant');
    s.advance(3 * HOUR);
    assert.deepEqual(s.secrets.env(AGENT), { [NAME]: 'sk-test-value' }, 'nor does a longer one, within the max age');
  });

  it('ends at the max age, 8 hours by default, and the inbox record ends with it', async () => {
    const s = setup();
    const { text } = await granted(s);
    assert.doesNotMatch(text, /unused/, 'the line no longer promises an idle end');
    assert.equal(SECRET_MAX_AGE_MS, 8 * HOUR);
    assert.equal(record(s).expiresAt, T0 + 8 * HOUR, 'one clock for the grant and the record');
    s.advance(8 * HOUR - 1);
    assert.deepEqual(s.secrets.env(AGENT), { [NAME]: 'sk-test-value' });
    s.advance(1);
    assert.deepEqual(s.secrets.env(AGENT), {});
  });

  it('takes a shorter or longer max age from the session, up to the 24-hour ceiling', async () => {
    const short = setup({ maxAgeMs: 2 * HOUR });
    await granted(short);
    assert.equal(short.inbox.getCard('k1').secretMaxAge, 2 * HOUR, 'the card states the max age it was posted with');
    assert.equal(record(short).expiresAt, T0 + 2 * HOUR);
    short.advance(2 * HOUR);
    assert.deepEqual(short.secrets.env(AGENT), {});

    const long = setup({ maxAgeMs: 48 * HOUR });
    assert.equal(long.secrets.maxAgeMs, GRANT_MAX_MS, 'the session caps it');
    await granted(long);
    assert.equal(record(long).expiresAt, T0 + GRANT_MAX_MS);
    long.advance(GRANT_MAX_MS);
    assert.deepEqual(long.secrets.env(AGENT), {});
  });

  it('caps at the inbox a max age past 24 hours that a client posts itself', async () => {
    const s = setup();
    // card_post fills the public key, and the card posted straight to the inbox carries that body with 48 hours.
    await runTool(s.ctx, 'card_post', { id: 'k0', title: 'OpenRouter key?', body: `root = Card([field])\nfield = widget secret ${JSON.stringify({ name: NAME })}` });
    const { body } = s.inbox.getCard('k0');
    s.inbox.postCard(agent, { id: 'k1', agent: AGENT, title: 'OpenRouter key?', body, secretMaxAge: 48 * HOUR } as NewCard);
    assert.equal(s.inbox.getCard('k1').secretMaxAge, GRANT_MAX_MS);
    await s.inbox.answer('k1', { version: 1, values: { [NAME]: await sealValue(keyOf(body!), 'sk-test-value') } });
    assert.equal(s.inbox.listSecrets(agent, AGENT).find((r) => r.card === 'k1')!.expiresAt, T0 + GRANT_MAX_MS, 'the inbox caps it');
  });

  it('reads the max age from YOUR_ATTENTION_SECRET_MAX_AGE', () => {
    assert.equal(secretMaxAge({}), 8 * HOUR);
    assert.equal(secretMaxAge({ YOUR_ATTENTION_SECRET_MAX_AGE: '2h' }), 2 * HOUR);
    assert.equal(secretMaxAge({ YOUR_ATTENTION_SECRET_MAX_AGE: '90m' }), 90 * MIN);
    assert.equal(secretMaxAge({ YOUR_ATTENTION_SECRET_MAX_AGE: '12' }), 12 * HOUR, 'a bare number counts hours');
    assert.equal(secretMaxAge({ YOUR_ATTENTION_SECRET_MAX_AGE: '30h' }), GRANT_MAX_MS, 'capped at the inbox ceiling');
    assert.equal(secretMaxAge({ YOUR_ATTENTION_SECRET_MAX_AGE: 'soon' }), 8 * HOUR, 'a value it cannot read leaves the default');
  });

  it('ends when the agent revokes it, here and in the inbox', async () => {
    const s = setup();
    await granted(s);
    const said = String(await runTool(s.ctx, 'secret_revoke', { name: NAME }));
    assert.match(said, new RegExp(NAME));
    assert.deepEqual(s.secrets.env(AGENT), {});
    assert.notEqual(record(s).state, 'live', 'the person\'s list shows it ended');
  });

  it('ends every live record of the name when the agent revokes it, on each card that gave it', async () => {
    const s = setup();
    await granted(s);
    await runTool(s.ctx, 'card_post', { id: 'k2', title: 'OpenRouter key again?', body: `root = Card([field])\nfield = widget secret ${JSON.stringify({ name: NAME })}` });
    const second = s.inbox.getCard('k2');
    await s.secrets.receive(second, await s.inbox.answer('k2', { version: 1, values: { [NAME]: await sealValue(keyOf(second.body!), 'sk-second') } }));
    await runTool(s.ctx, 'secret_revoke', { name: NAME });
    assert.deepEqual(s.inbox.listSecrets(agent, AGENT).filter((r) => r.name === NAME && r.state === 'live').map((r) => r.card), []);
  });
});

describe('a max age with a fraction', () => {
  it('reads as whole milliseconds, so the inbox takes the card that carries it', async () => {
    // 2.3 hours is 8279999.999999999 milliseconds in floating point, and the inbox takes only a whole number.
    assert.equal(secretMaxAge({ YOUR_ATTENTION_SECRET_MAX_AGE: '2.3h' }), 8_280_000);
    const s = setup({ maxAgeMs: 2.3 * HOUR });
    await granted(s);
    assert.equal(s.inbox.getCard('k1').secretMaxAge, 8_280_000);
  });
});

describe('the deadline of a typed value\'s record', () => {
  it('falls back to the default when the card\'s max age is not a number of milliseconds above 0', () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1, 0, '8h' as unknown as number]) {
      assert.equal(initialCeiling('typed', T0, undefined, bad), T0 + TYPED_RETENTION_MS, String(bad));
    }
  });
});

describe('a revision of a card that asks for a secret', () => {
  it('keeps the max age the card was posted with when the revision leaves it out', async () => {
    const s = setup();
    await runTool(s.ctx, 'card_post', { id: 'r1', title: 'Key?', body: `root = Card([field])\nfield = widget secret ${JSON.stringify({ name: NAME })}` });
    assert.equal(s.inbox.getCard('r1').secretMaxAge, SECRET_MAX_AGE_MS);
    const { body } = s.inbox.getCard('r1');
    s.inbox.postCard(agent, { id: 'r1', agent: AGENT, title: 'Key, again?', body } as NewCard);
    assert.equal(s.inbox.getCard('r1').secretMaxAge, SECRET_MAX_AGE_MS);
  });
});
