// The triage status the card header shows: not triaged, being checked, triaged, or triaged without checks because the
// agent used a bypass code. Each one carries the sentence the page puts in the badge's tooltip, which says how long
// the run took when the inbox recorded it.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { waitText } from '../../src/core/hooks.ts';
import { spanText, triageNote, triageState } from '../../web/queue.js';

const card = (triage?: unknown) => ({ id: 'c1', agent: 's1', kind: 'ask', title: 'q', priority: 'soon', deliver: 'stream', version: 1, createdAt: 1, updatedAt: 1, replies: [], ...(triage === undefined ? {} : { triage }) });

describe('the triage status of a card', () => {
  it('says not triaged when no extension checked it, and quotes the reason the inbox stored', () => {
    const [tone, why] = triageState(card({ state: 'skipped', reason: 'No triage extension was connected.', at: 1 }) as never);
    assert.equal(tone, 'none');
    assert.match(why, /^Not triaged/);
    assert.match(why, /No triage extension was connected/);
  });

  it('says not triaged on a card with no triage field at all', () => {
    const [tone, why] = triageState(card() as never);
    assert.equal(tone, 'none');
    assert.match(why, /^Not triaged/);
  });

  it('says checking, with the extension that is checking, while an extension is still deciding', () => {
    const [tone, why] = triageState(card({ state: 'pending', by: 'triage-example', at: 1 }) as never);
    assert.equal(tone, 'checking');
    assert.equal(why, 'Not triaged yet: triage-example is checking this card');
  });

  it('says triaged when an extension passed the card, and names the extension', () => {
    const [tone, why] = triageState(card({ state: 'passed', by: 'triage-example', reason: 'Every check that ran passed the card.', at: 1 }) as never);
    assert.equal(tone, 'done');
    assert.match(why, /^Triaged by triage-example/);
    assert.match(why, /Every check that ran passed the card/);
  });

  it('says triaged on a card an extension sent back, without quoting the whole notice', () => {
    const [tone, why] = triageState(card({ state: 'returned', by: 'triage-example', reason: 'x'.repeat(4000), at: 1 }) as never);
    assert.equal(tone, 'done');
    assert.match(why, /sent this card back/);
    assert.ok(why.length < 200);
  });

  it('says triaged when an extension held the card', () => {
    const [tone, why] = triageState(card({ state: 'held', by: 'triage', reason: 'Waiting for the owner.', at: 1 }) as never);
    assert.equal(tone, 'done');
    assert.match(why, /held/);
  });

  it('says bypass when the extension reported that a bypass code skipped its checks', () => {
    const [tone, why] = triageState(card({ state: 'passed', by: 'triage-example', reason: 'Passed without checks: the agent used a triage bypass code for an urgent card.', bypass: true, at: 1 }) as never);
    assert.equal(tone, 'bypass');
    assert.match(why, /bypass/i);
  });

  // Each outcome is one sentence from the same code with a different record behind it, so the rows below are the whole
  // behaviour of a run the inbox timed, and of a revision the hook checks again: what the record holds, the tone the
  // badge takes, and the sentence it shows.
  const timed: [string, unknown, string, string][] = [
    ['a pass', card({ state: 'passed', by: 'triage-example', reason: 'Every check that ran passed the card.', tookMs: 4_000, at: 1 }), 'done', 'Triaged by triage-example in 4 s (Every check that ran passed the card)'],
    ['a return', card({ state: 'returned', by: 'triage-example', reason: 'Say what you recommend.', tookMs: 65_000, at: 1 }), 'done', 'Triaged by triage-example in 1 min 5 s: it sent this card back to its agent (Say what you recommend)'],
    ['a hold', card({ state: 'held', by: 'triage', reason: 'Waiting for the owner.', tookMs: 12_000, at: 1 }), 'done', 'Triaged by triage in 12 s: it held this card (Waiting for the owner)'],
    ['a pass with advice', { ...card({ state: 'passed', by: 'triage-example', reason: 'Every check that ran passed the card.', tookMs: 4_000, at: 1 }), version: 1, pushback: [{ id: 'p1', kind: 'advice', by: 'triage-example', reason: 'Name the file the change touches.', version: 1, at: 2 }] }, 'done', 'Triaged by triage-example in 4 s: it passed this card with advice (Name the file the change touches)'],
    ['a pass another extension advised', { ...card({ state: 'passed', by: 'triage-example', reason: 'Every check that ran passed the card.', tookMs: 4_000, at: 1 }), version: 1, pushback: [{ id: 'p1', kind: 'advice', by: 'house-style', reason: 'Set the heading in sentence case.', version: 1, at: 2 }] }, 'done', 'Triaged by triage-example in 4 s (Every check that ran passed the card)'],
    ['a run that timed out', card({ state: 'passed', by: 'triage-example', reason: 'triage-example did not answer within 5 min 10 s, so the card went through.', timedOut: true, tookMs: 312_000, at: 1 }), 'done', 'Triage did not check this card: triage-example timed out after 5 min 12 s, so the card went through'],
    ['a run that timed out under a failing closed policy', card({ state: 'held', by: 'triage-example', reason: 'triage-example did not answer within 5 min 10 s, and its policy holds the card.', timedOut: true, tookMs: 310_000, at: 1 }), 'done', 'Triage did not check this card: triage-example timed out after 5 min 10 s, and its policy holds the card'],
    ['a run that reported a bypass', card({ state: 'passed', by: 'triage-example', reason: 'Passed without checks.', bypass: true, tookMs: 2_000, at: 1 }), 'bypass', 'Bypassed: triage-example ran no checks in 2 s, because the agent used a bypass code'],
    ['a revision checked again', card({ state: 'pending', by: 'triage-example', again: true, at: 1 }), 'checking', 'triage-example is checking this card again, after you already had it'],
  ];
  for (const [what, held, tone, why] of timed) {
    it(`shows the badge for ${what}`, () => {
      const [seen, text] = triageState(held as never);
      assert.equal(seen, tone);
      assert.equal(text, why);
    });
  }

  it('names no duration for a card whose inbox never recorded one, and for a card no extension saw', () => {
    const [, passed] = triageState(card({ state: 'passed', by: 'triage-example', reason: 'Every check that ran passed the card.', at: 1 }) as never);
    assert.equal(passed, 'Triaged by triage-example (Every check that ran passed the card)');
    const [, skipped] = triageState(card({ state: 'skipped', reason: 'No triage extension was connected.', at: 1 }) as never);
    assert.equal(skipped, 'Not triaged: No triage extension was connected.');
    assert.doesNotMatch(skipped, / in \d/);
    // A card an inbox stored before it kept the run's span has none, and the badge says so rather than inventing one.
    const [, old] = triageState(card({ state: 'passed', by: 'triage-example', reason: 'triage-example did not answer within 30 s, so the card went through.', policy: 'fail-open', at: 1 }) as never);
    assert.equal(old, 'Triaged by triage-example (triage-example did not answer within 30 s, so the card went through)');
    // The record keeps the policy it ran under, and the sentence the inbox wrote then spells the outcome, so a stored
    // run that failed closed reads as the hold it was.
    const [, heldOld] = triageState(card({ state: 'held', by: 'triage-example', reason: 'triage-example did not answer within 30 s, and its policy holds the card.', policy: 'fail-closed', at: 1 }) as never);
    assert.equal(heldOld, 'Triaged by triage-example: it held this card (triage-example did not answer within 30 s, and its policy holds the card)');
  });
});

describe('a span of time', () => {
  it('reads as the inbox writes its own waits, in seconds and minutes', () => {
    for (const ms of [0, 999, 1_000, 30_000, 59_499, 59_500, 60_000, 65_000, 310_000, 600_000, 3_599_000, 3_600_000, 3_661_000]) {
      assert.equal(spanText(ms), waitText(ms), `${ms} ms`);
    }
  });
});

describe('the note above a card triage did not check in full', () => {
  const note = (reason: string, state = 'passed') => triageNote(card({ state, by: 'triage-example', reason, at: 1 }) as never);

  it('says that nothing checked a card whose run timed out or failed', () => {
    for (const reason of ['triage-example did not answer within 30 s, so the card went through.', 'triage failed (judge answered 401), so the card went through.']) {
      assert.equal(note(reason), `Triage did not check this card: ${reason}`);
    }
  });

  it('names only the checks that did not run when the others did', () => {
    const mark = 'Vale and Card classifier failed to run, so triage checked this card without them.';
    assert.equal(note(`Every check that ran passed the card. ${mark}`), mark);
    assert.equal(note(`Passed after 3 returns, the most triage makes, with its findings as advice. ${mark}`), mark);
    const each = 'Vale failed to run, so the card went on without it. Links failed to run, so the card went on without it.';
    assert.equal(note(`Passed. ${each}`), each, 'an extension that writes one sentence per check has them all shown');
  });

  it('is absent on a card every check read, and on one that did not pass', () => {
    assert.equal(note('Every check that ran passed the card.'), undefined);
    assert.equal(note('The deploy failed to run.', 'returned'), undefined);
    assert.equal(triageNote(card() as never), undefined);
  });
});
