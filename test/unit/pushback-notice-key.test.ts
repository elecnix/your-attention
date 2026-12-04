// A pushback notice is one judgement of one record. A copy of it that arrives after the card moved on is the same
// notice, so the client drops it, and two judgements written at one card version stay two notices.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Client } from '../../src/client.ts';
import type { AgentEvent, Card } from '../../src/core/types.ts';

const client = new Client({ url: 'http://127.0.0.1:9', token: 'test-token' });
/** `fresh` decides whether an event reaches the handler: true the first time, false for a copy. */
const fresh = (ev: AgentEvent): boolean => (client as unknown as { fresh(e: AgentEvent): boolean }).fresh(ev);

const cardAt = (version: number): Card => ({ id: 'c1', title: 'Ship the export?', version } as Card);
const returned = (version: number, pushback: string | undefined, id = 'e1'): AgentEvent =>
  ({ type: 'returned', id, at: version, card: cardAt(version), reason: 'Say which export.', by: 'triage', ...(pushback === undefined ? {} : { pushback }) });
const advice = (version: number, pushback: string, by: string, id = 'e1'): AgentEvent =>
  ({ type: 'advice', id, card: cardAt(version), advice: 'Name the export job.', by, pushback });

describe('the key of a pushback notice', () => {
  it('drops a copy of one record that arrives after the card reached a newer version', () => {
    assert.equal(fresh(returned(1, 'p1')), true, 'the judgement arrives');
    assert.equal(fresh(returned(1, 'p1')), false, 'a copy on another link is the same notice');
    // The card moved on, and a re-notification of the version 1 record names the newer card. Keying on the card's
    // version would deliver the superseded judgement again.
    assert.equal(fresh(returned(2, 'p1', 'e2')), false, 'a re-notification of the same record is the same judgement');
  });

  it('keeps two judgements written at one card version apart', () => {
    assert.equal(fresh(advice(1, 'p2', 'triage')), true);
    assert.equal(fresh(advice(1, 'p3', 'house-style', 'e3')), true, 'two extensions advising at one version are two notices');
  });

  it('keys a return with no record to the send, so its copies still collapse', () => {
    // A return the page or an extension on card.changed made appends no pushback record, and the one event of a send
    // carries one id to every connection.
    assert.equal(fresh(returned(1, undefined, 'e4')), true);
    assert.equal(fresh(returned(1, undefined, 'e4')), false, 'a copy of the send is the same notice');
    assert.equal(fresh(returned(1, undefined, 'e5')), true, 'another send is another notice');
  });
});
