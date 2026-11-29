// The Bellwether watcher: when Bellwether reports that an agent retired, the cards of that agent and of its descendants
// that no longer run go to the nearest living ancestor, or to the person. The tree comes from `bellwether ancestry
// <agent> --json` alone, never from Bellwether's files, so a change to their layout cannot break the watcher.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ORPHAN_MS } from '../../src/core/inbox.ts';
import type { AgentEvent } from '../../src/core/types.ts';
import { ancestryOf, planFromAncestry, type AncestryAnswer, type AncestryLevel, type Move } from '../../src/integrations/bellwether/ancestry.ts';
import { ancestryArgs, bellwetherAncestry, parseAncestry, runWatch, type ReassignInbox } from '../../src/integrations/bellwether/watch.ts';
import { presenceOf } from '../../web/queue.js';
import { setup } from './fixture.ts';

/** One level of an answer, as `bellwether ancestry` prints it. A level that still runs says so; one that exited carries
 * its exit time, and one Bellwether retired carries the time it removed the worktree. */
function level(agent: string, opts: { name?: string; alive?: boolean | null; retired?: boolean; evidence?: string } = {}): AncestryLevel {
  const { name, alive = false, retired = false, evidence } = opts;
  return {
    agent,
    harness: agent.split(':')[0] ?? '',
    session: agent.slice(agent.indexOf(':') + 1),
    childId: null,
    childName: name ?? null,
    host: 'local',
    depth: 0,
    alive,
    evidence: evidence ?? (alive === true ? 'watched' : alive === false ? 'exited' : 'unwatched'),
    since: '2026-11-27T10:00:00.000Z',
    retiredAt: retired ? '2026-11-27T10:00:01.000Z' : null,
  };
}

/** An answer for an agent whose own level is given by `own`, and whose ancestors are `chain`, nearest first. */
function answer(agent: string, own: Partial<{ alive: boolean | null; retired: boolean; name: string }>, chain: AncestryLevel[] = [], opts: { stale?: boolean } = {}): AncestryAnswer {
  const me = level(agent, own);
  const nearest = chain.findIndex((l) => l.alive === true);
  return {
    schema: 1,
    query: agent,
    stale: opts.stale ?? false,
    source: opts.stale ? 'registry' : 'daemon',
    status: 'known',
    agent: me,
    chain,
    nearestAlive: nearest === -1 ? null : nearest,
    top: 'root',
  };
}

const unknown = (agent: string): AncestryAnswer => ({ schema: 1, query: agent, stale: false, source: 'daemon', status: 'unknown', agent: null, chain: [], nearestAlive: null, top: 'root' });

/** The tree a test describes, as the command would answer for each agent it names. */
function bellwether(...answers: AncestryAnswer[]): (agent: string) => AncestryAnswer {
  const byAgent = new Map(answers.map((a) => [a.query, a]));
  return (agent: string) => byAgent.get(agent) ?? unknown(agent);
}

/** The owner's calls the watcher makes, on an inbox in memory. */
function ownerOf(t: ReturnType<typeof setup>): ReassignInbox {
  return {
    state: async () => t.inbox.summaryState(),
    reassign: async (id, input) => t.inbox.reassign(t.owner, id, input),
  };
}

/** One pass of the watcher, as a test reads it: the lines it logged and the moves it made. */
async function once(t: ReturnType<typeof setup>, ancestry: (agent: string) => AncestryAnswer): Promise<{ lines: string[]; moves: Move[] }> {
  const lines: string[] = [];
  const moves: Move[] = [];
  await runWatch({ inbox: ownerOf(t), ancestry, signal: new AbortController().signal, once: true, now: t.clock.now, log: (l) => lines.push(l), moved: (m) => moves.push(m) });
  return { lines, moves };
}

/** Connect an agent and keep the events its stream receives. */
function listen(t: ReturnType<typeof setup>, agent: string): AgentEvent[] {
  const events: AgentEvent[] = [];
  t.inbox.connect(t.agent, agent, (ev) => events.push(ev));
  return events;
}

describe('reassigning the cards of a retired agent up the Bellwether tree', () => {
  it('gives a card whose agent retired to its living parent, and tells the parent', async () => {
    const t = setup();
    const told = listen(t, 'claude:root');
    t.inbox.postCard(t.agent, { id: 'c1', agent: 'claude:kid', title: 'Which schema?' });
    const { lines } = await once(t, bellwether(answer('claude:kid', { name: 'fix-login', retired: true }, [level('claude:root', { alive: true })])));
    const card = t.inbox.getCard('c1');
    assert.equal(card.agent, 'claude:root');
    assert.deepEqual(card.reassignedFrom?.map((r) => [r.from, r.to, r.why]), [['claude:kid', 'claude:root', 'fix-login retired']]);
    const notice = told.find((e) => e.type === 'reassigned');
    assert.ok(notice && notice.type === 'reassigned');
    assert.equal(notice.card.id, 'c1');
    assert.equal(notice.why, 'fix-login retired');
    assert.deepEqual(lines, ['card c1: claude:kid to claude:root, because fix-login retired']);
  });

  it('skips a parent that no longer runs, and lands on the nearest living ancestor, not the root', async () => {
    const t = setup();
    // root > lead (running) > worker (exited) > tester (retires)
    listen(t, 'claude:root');
    t.inbox.postCard(t.agent, { id: 'c1', agent: 'claude:tester', title: 'q' });
    await once(t, bellwether(answer('claude:tester', { name: 'tester', retired: true }, [
      level('claude:worker', { alive: false }), level('claude:lead', { alive: true }), level('claude:root', { alive: true }),
    ])));
    assert.equal(t.inbox.getCard('c1').agent, 'claude:lead');
  });

  it('gives a grandchild card to the parent that runs, although the retirement is above the parent', async () => {
    const t = setup();
    t.inbox.postCard(t.agent, { id: 'c1', agent: 'claude:grandchild', title: 'q' });
    // The grandparent retired, the parent still runs, and the card's own agent exited with its session.
    const { moves } = await once(t, bellwether(answer('claude:grandchild', { alive: false }, [
      level('claude:parent', { alive: true }),
      level('claude:grandparent', { name: 'grandparent', alive: false, retired: true }),
    ])));
    assert.equal(t.inbox.getCard('c1').agent, 'claude:parent', 'the nearest ancestor that runs takes it, as SPEC says');
    assert.equal(t.inbox.getCard('c1').reassignedFrom?.[0]?.why, 'grandparent retired');
    assert.deepEqual(moves.map((m) => [m.card, m.to]), [['c1', 'claude:parent']]);
  });

  it('never gives a card to a level that retired, although its presence is fresh', async () => {
    const t = setup();
    t.inbox.postCard(t.agent, { id: 'c1', agent: 'claude:kid', title: 'q' });
    // The retired parent's stream closed a minute ago, inside the hour a card waits before it reads orphaned.
    t.inbox.connect(t.agent, 'claude:retired-parent', () => {})();
    t.clock.advance(60_000);
    const { moves } = await once(t, bellwether(answer('claude:kid', { name: 'kid', retired: true }, [
      level('claude:retired-parent', { alive: null, retired: true }), level('claude:root', { alive: true }),
    ])));
    assert.deepEqual(moves.map((m) => [m.card, m.to]), [['c1', 'claude:root']], 'the retired level is skipped, and the root that runs takes the card');
    assert.equal(t.inbox.summaryState().states['c1'], 'open');
  });

  it('moves the card of a descendant that no longer runs, and leaves one that still runs', async () => {
    const t = setup();
    listen(t, 'claude:root');
    t.inbox.postCard(t.agent, { id: 'c-gone', agent: 'claude:gone', title: 'q' });
    t.inbox.postCard(t.agent, { id: 'c-busy', agent: 'claude:busy', title: 'q' });
    const mid = level('claude:mid', { name: 'mid', alive: false, retired: true });
    const { moves } = await once(t, bellwether(
      answer('claude:gone', { alive: false }, [mid, level('claude:root', { alive: true })]),
      answer('claude:busy', { alive: true }, [mid, level('claude:root', { alive: true })]),
    ));
    assert.equal(t.inbox.getCard('c-gone').agent, 'claude:root');
    assert.equal(t.inbox.getCard('c-gone').reassignedFrom?.[0]?.why, 'mid retired', 'the reason names the agent that retired');
    assert.equal(t.inbox.getCard('c-busy').agent, 'claude:busy');
    assert.deepEqual(moves.map((m) => m.card), ['c-gone']);
  });

  it('with no living ancestor, leaves the card orphaned with the reason, addressed to the person', async () => {
    const t = setup();
    // The root runs no service that watches it, and it never connected to this inbox: nothing says it is alive.
    t.inbox.connect(t.agent, 'claude:root', () => {})();
    t.clock.advance(ORPHAN_MS + 1);
    t.inbox.postCard(t.agent, { id: 'c1', agent: 'claude:kid', title: 'q' });
    const { lines } = await once(t, bellwether(answer('claude:kid', { name: 'fix-login', retired: true }, [level('claude:root', { alive: false, evidence: 'disconnected' })])));
    const state = t.inbox.summaryState();
    assert.equal(state.states['c1'], 'orphaned');
    assert.equal(t.inbox.getCard('c1').agent, 'claude:kid');
    assert.match(presenceOf(t.inbox.getCard('c1'), state)?.[1] ?? '', /^No agent left: fix-login retired/);
    assert.deepEqual(lines, ['card c1: left to the person, because fix-login retired and no ancestor of claude:kid is alive']);
    // A second pass finds the card already with the person, and changes nothing.
    const again = await once(t, bellwether(answer('claude:kid', { name: 'fix-login', retired: true }, [level('claude:root', { alive: false, evidence: 'disconnected' })])));
    assert.deepEqual(again.moves, []);
    assert.equal(t.inbox.getCard('c1').reassignedFrom?.length, 1);
  });

  it('does nothing when a stream merely goes quiet and comes back', async () => {
    const t = setup();
    listen(t, 'claude:root');
    t.inbox.postCard(t.agent, { id: 'c1', agent: 'claude:kid', title: 'q' });
    // The child's stream closes and stays closed past the orphan hour, as a laptop lid or a restarted daemon does. No
    // level of its chain is retired, and nothing moves.
    t.inbox.connect(t.agent, 'claude:kid', () => {})();
    t.clock.advance(ORPHAN_MS + 1);
    const quiet = answer('claude:kid', { alive: false }, [level('claude:root', { alive: true })]);
    assert.deepEqual((await once(t, bellwether(quiet))).moves, []);
    assert.equal(t.inbox.getCard('c1').agent, 'claude:kid');
    // It comes back: still nothing moved, and the card reads open again.
    t.inbox.connect(t.agent, 'claude:kid', () => {});
    assert.deepEqual((await once(t, bellwether(quiet))).moves, []);
    const card = t.inbox.getCard('c1');
    assert.equal(card.agent, 'claude:kid');
    assert.equal(card.reassignedFrom, undefined);
    assert.equal(t.inbox.summaryState().states['c1'], 'open');
  });

  it('keeps the trace on a card that moves twice', async () => {
    const t = setup();
    listen(t, 'claude:root');
    t.inbox.postCard(t.agent, { id: 'c1', agent: 'claude:kid', title: 'q' });
    await once(t, bellwether(answer('claude:kid', { name: 'kid', retired: true }, [level('claude:lead', { alive: true }), level('claude:root', { alive: true })])));
    await once(t, bellwether(answer('claude:lead', { name: 'lead', retired: true }, [level('claude:root', { alive: true })])));
    assert.deepEqual(t.inbox.getCard('c1').reassignedFrom?.map((r) => [r.from, r.to, r.why]), [
      ['claude:kid', 'claude:lead', 'kid retired'],
      ['claude:lead', 'claude:root', 'lead retired'],
    ]);
  });

  it('stays put on a stale answer, and moves only into an ancestor the answer or the inbox proves runs', async () => {
    const t = setup();
    t.inbox.postCard(t.agent, { id: 'c-stale', agent: 'claude:gone', title: 'q' });
    t.inbox.postCard(t.agent, { id: 'c-unknown', agent: 'claude:stranger', title: 'q' });
    t.inbox.postCard(t.agent, { id: 'c-host', agent: 'claude:kid', title: 'q' });
    t.inbox.postCard(t.agent, { id: 'c-dark', agent: 'claude:kid2', title: 'q' });
    listen(t, 'claude:host');
    t.inbox.connect(t.agent, 'claude:dark', () => {})();
    t.clock.advance(ORPHAN_MS + 1);
    const { moves, lines } = await once(t, bellwether(
      // A daemon that is down, or older than the command: its files record exits, never which sessions run.
      answer('claude:gone', { alive: null, retired: true }, [level('claude:root', { alive: null })], { stale: true }),
      // Bellwether has no record of the agent, which differs from a session with no living ancestor.
      unknown('claude:stranger'),
      // The child retired, and Bellwether cannot judge its parent: the inbox's own stream says the parent runs.
      answer('claude:kid', { name: 'kid', alive: false, retired: true }, [level('claude:host', { alive: null })]),
      // The same, with a parent no stream has served for more than the hour after which a card reads orphaned.
      answer('claude:kid2', { name: 'kid2', alive: false, retired: true }, [level('claude:dark', { alive: null })]),
    ));
    // By card id, so the order the fixture posted them cannot stand in for the order the plan produces.
    assert.deepEqual(moves.map((m) => [m.card, m.to]).sort((a, b) => (a[0]! < b[0]! ? -1 : 1)), [['c-dark', undefined], ['c-host', 'claude:host']]);
    assert.deepEqual(['c-stale', 'c-unknown'].map((id) => t.inbox.getCard(id).agent), ['claude:gone', 'claude:stranger']);
    assert.match(lines.find((l) => l.includes('claude:gone')) ?? '', /stale|layout/, 'a watcher that cannot read an answer says so once');
  });
});

describe('the answer the command gives', () => {
  it('reads the nearest living ancestor, and says which record it chose', () => {
    const a = answer('claude:kid', { alive: false, retired: true }, [level('claude:mid', { alive: false }), level('claude:root', { alive: true })]);
    const read = ancestryOf(a);
    assert.equal(read?.nearestAlive, 1);
    assert.equal(read?.chain[1]?.agent, 'claude:root');
    assert.equal(a.nearestAlive, 1, 'the field the command prints is the one the watcher reads');
  });

  it('refuses an answer from a schema it does not know, and a status that names no agent', () => {
    assert.equal(ancestryOf({ ...answer('claude:kid', { alive: false }), schema: 2 } as unknown as AncestryAnswer), undefined);
    assert.equal(ancestryOf(unknown('claude:kid')), undefined);
  });

  it('moves the card of a harness other than Claude, on the agent id the answer gives', () => {
    const t = setup();
    t.inbox.postCard(t.agent, { id: 'c-pi', agent: 'pi:kid', title: 'q' });
    const moves = planFromAncestry({
      cards: [{ id: 'c-pi', agent: 'pi:kid', kind: 'ask', deliver: 'stream' }],
      states: { 'c-pi': 'open' },
      presence: {},
      now: Date.now(),
      ancestry: bellwether(answer('pi:kid', { name: 'pi kid', retired: true }, [level('pi:root', { alive: true })])),
    });
    assert.deepEqual(moves, [{ card: 'c-pi', from: 'pi:kid', to: 'pi:root', why: 'pi kid retired' }]);
  });
});

describe('asking Bellwether for the tree', () => {
  const known = answer('claude:kid', { alive: false, retired: true }, [level('claude:root', { alive: true })]);

  it('runs `bellwether ancestry <agent> --json`, and reads the answer from its first line', () => {
    assert.deepEqual(ancestryArgs('claude:kid'), ['ancestry', 'claude:kid', '--json'], 'the agent reaches the command as the card names it');
    // A wrapper may print a warning before the answer, so the answer is the first line that starts an object.
    const got = parseAncestry(`warning: reading the registry\n${JSON.stringify(known, null, 2)}\n`, 'claude:kid');
    assert.equal(got.status, 'known');
    assert.equal(got.query, 'claude:kid');
    assert.equal(got.chain[0]?.agent, 'claude:root');
    assert.equal(got.nearestAlive, 0);
  });

  it('treats a command that fails, or prints nothing it can read, as a stale answer and moves nothing', () => {
    // An executable that is not installed at all.
    assert.equal(bellwetherAncestry('claude:kid', 'bellwether-does-not-exist-for-this-test').stale, true);
    // An executable that runs and fails, as an older Bellwether that has no such command does.
    const failed = bellwetherAncestry('claude:kid', process.execPath);
    assert.equal(failed.stale, true, 'a daemon that is down or older cannot be trusted to say what runs');
    assert.equal(failed.status, 'unknown');
    assert.equal(ancestryOf(failed), undefined);
    // Words that are not an answer read the same.
    for (const out of ['', 'no answer\n', '{ not json\n']) assert.equal(parseAncestry(out, 'claude:kid').stale, true);
  });
});
