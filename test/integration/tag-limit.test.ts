// The tag limit on a running inbox: the owner changes maxTagChars with PUT /v1/settings, an agent reads it back, and
// every tag write follows it. A tag stored longer than a lowered limit shows cut, never dropped.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { Client } from '../../src/client.ts';
import type { Card } from '../../src/core/types.ts';
import { until, start, type Harness } from './harness.ts';

let h: Harness;
before(async () => { h = await start(); });
after(async () => { await h.stop(); });

const settings = async (): Promise<{ maxTagChars: number }> => (await h.owner('GET', '/v1/settings')).json() as Promise<{ maxTagChars: number }>;
const error = async (res: Response): Promise<string> => ((await res.json()) as { error: string }).error;
const card = async (id: string): Promise<Card> => ((await (await h.owner('GET', `/v1/cards/${id}`)).json()) as { card: Card }).card;

describe('the tag limit, on a running inbox', () => {
  it('reads 64 by default, takes 32 from the owner, and holds the next tag write to it', async () => {
    assert.equal((await settings()).maxTagChars, 64);
    assert.equal((await h.owner('PUT', '/v1/settings', { maxTagChars: 32 })).status, 200);
    assert.equal((await settings()).maxTagChars, 32);

    const posted = await h.postAsAgent({ id: 'tag-32', agent: 's1', title: 'q', tags: { repo: 'r'.repeat(32) } });
    assert.equal(posted.status, 201);
    assert.equal(((await posted.json()) as Card).tags?.['repo'], 'r'.repeat(32), 'a tag of exactly the limit posts whole');

    const refused = await h.postAsAgent({ id: 'tag-33', agent: 's1', title: 'q', tags: { repo: 'r'.repeat(33) } });
    assert.equal(refused.status, 400);
    const message = await error(refused);
    assert.match(message, /maxTagChars/);
    assert.match(message, /\b32\b/);
  });

  it('refuses a limit outside 16 to 200, and keeps the one it had', async () => {
    for (const bad of [15, 201]) {
      const res = await h.owner('PUT', '/v1/settings', { maxTagChars: bad });
      assert.equal(res.status, 400);
      const message = await error(res);
      assert.match(message, /maxTagChars/);
      assert.match(message, /16/);
      assert.match(message, /200/);
    }
    assert.equal((await settings()).maxTagChars, 32);
    // Both bounds are values the inbox takes.
    assert.equal((await h.owner('PUT', '/v1/settings', { maxTagChars: 16 })).status, 200);
    assert.equal((await settings()).maxTagChars, 16);
    assert.equal((await h.owner('PUT', '/v1/settings', { maxTagChars: 200 })).status, 200);
    assert.equal((await settings()).maxTagChars, 200);
  });

  it('tells a connected session the new limit as a settings event, with the rule it already sent', async () => {
    const client = new Client({ url: h.server.url, token: h.agentToken });
    const listener = h.listen(client, 'tag-limit-session');
    await until(async () => (await h.stored()).presence['tag-limit-session']?.online);
    assert.equal((await h.owner('PUT', '/v1/settings', { maxTagChars: 48 })).status, 200);
    const heard = await until(() => listener.events.find((e) => e.type === 'settings' && e.maxTagChars === 48));
    assert.equal(heard.type === 'settings' && heard.requireCard.mode, 'off');
    listener.stop();
  });

  it('shows a tag stored under a longer limit cut to the shorter one, never dropped', async () => {
    const long = `note: ${'n'.repeat(60)}`;
    assert.equal((await h.owner('PUT', '/v1/settings', { maxTagChars: 200 })).status, 200);
    assert.equal((await h.postAsAgent({ id: 'legacy-tag', agent: 's1', title: 'old', tags: { triage: long } })).status, 201);
    assert.equal((await card('legacy-tag')).tags?.['triage'], long);
    // Lowering the limit leaves the card as it stored the tag, and every read shows it cut.
    assert.equal((await h.owner('PUT', '/v1/settings', { maxTagChars: 64 })).status, 200);
    assert.equal((await card('legacy-tag')).tags?.['triage'], long.slice(0, 64));
    const state = (await (await h.owner('GET', '/v1/state')).json()) as { cards: { id: string; tags?: Record<string, string> }[]; settings: { maxTagChars: number } };
    assert.equal(state.settings.maxTagChars, 64);
    assert.equal(state.cards.find((c) => c.id === 'legacy-tag')?.tags?.['triage'], long.slice(0, 64));
  });
});
