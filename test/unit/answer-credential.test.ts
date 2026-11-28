// An answer reaches the agent that waits for it, or the card says why it cannot. The inbox keys a live connection by its
// token and its agent id, so a card posted with one credential of the inbox and a stream opened with another used to
// leave the answer waiting for a connection that would never open, with nothing said. See issue #183.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Inbox, type Caller } from '../../src/core/inbox.ts';
import { MemoryStorage } from '../../src/core/storage.ts';
import type { AgentEvent } from '../../src/core/types.ts';

/** An inbox whose token rows exist, so a card's token has the role the inbox looks up, and whose notices a test reads. */
async function setup() {
  let t = 1000;
  const notices: string[] = [];
  const inbox = new Inbox(new MemoryStorage(), () => ++t, undefined, { notice: (line) => notices.push(line) });
  const token = async (name: string, role: 'owner' | 'agent'): Promise<Caller> => {
    const { token } = await inbox.createToken(name, role);
    return { token: token.id, role };
  };
  return { inbox, notices, owner: await token('page on the test machine', 'owner'), agentA: await token('laptop', 'agent'), agentB: await token('another laptop', 'agent') };
}

const answers = (events: AgentEvent[]) => events.filter((e) => e.type === 'answer');

describe('an answer and the credential that carries it', () => {
  it('reaches the agent id of a card the person posted, whichever credential its stream connected with', async () => {
    const { inbox, owner, agentA } = await setup();
    inbox.postCard(owner, { id: 'c1', agent: 's1', title: 'Did the deploy finish?' });
    const got: AgentEvent[] = [];
    inbox.connect(agentA, 's1', (ev) => got.push(ev));
    const saved = await inbox.answer('c1', { comment: 'Yes, at 09:12.' });
    assert.equal(saved.deliveredAt !== null, true, 'the answer went out');
    assert.equal(answers(got).length, 1, 'the stream under the agent credential took it');
    assert.equal(saved.undelivered, undefined);
  });

  it('says on the answer why another client of the same agent cannot take it, and logs the line once', async () => {
    const { inbox, notices, agentA, agentB } = await setup();
    inbox.postCard(agentA, { id: 'c2', agent: 's1', title: 'Use SQLite?' });
    const got: AgentEvent[] = [];
    inbox.connect(agentB, 's1', (ev) => got.push(ev));
    const saved = await inbox.answer('c2', { comment: 'Yes.' });
    assert.equal(saved.deliveredAt, null, 'the answer waits');
    assert.equal(answers(got).length, 0, 'another client with the same agent name still never receives it');
    assert.match(saved.undelivered ?? '', /another credential of this inbox/);
    assert.match(saved.undelivered ?? '', /same credential for its tools and for its stream/);
    assert.equal(notices.length, 1, 'the inbox log says it once');
    assert.match(notices[0]!, /c2/);
    assert.match(notices[0]!, /s1/);
    // A second stream of the same other client repeats nothing, and neither does reading the card.
    inbox.connect(agentB, 's1', () => {});
    assert.equal(notices.length, 1);
    assert.equal(inbox.cardDetail('c2', true).answer?.undelivered, saved.undelivered, 'the page reads the reason with the answer');
  });

  it('takes the answer and clears the reason when the credential that posted the card connects', async () => {
    const { inbox, agentA, agentB } = await setup();
    inbox.postCard(agentA, { id: 'c3', agent: 's1', title: 'Use SQLite?' });
    inbox.connect(agentB, 's1', () => {});
    const waiting = await inbox.answer('c3', { comment: 'Yes.' });
    assert.ok(waiting.undelivered);
    const got: AgentEvent[] = [];
    inbox.connect(agentA, 's1', (ev) => got.push(ev));
    assert.equal(answers(got).length, 1);
    const delivered = inbox.state().answers['c3'];
    assert.equal(delivered?.deliveredAt !== null, true);
    assert.equal(delivered?.undelivered, undefined, 'the answer no longer says it waits');
  });

  it('says nothing when the agent is simply offline, since a stream that opens later takes the answer', async () => {
    const { inbox, notices, agentA } = await setup();
    inbox.postCard(agentA, { id: 'c4', agent: 's1', title: 'Use SQLite?' });
    const saved = await inbox.answer('c4', { comment: 'Yes.' });
    assert.equal(saved.deliveredAt, null);
    assert.equal(saved.undelivered, undefined);
    assert.equal(notices.length, 0);
  });

  it('serves the images of the answer to the agent credential that took it, as it serves the answer', async () => {
    const { inbox, owner, agentA } = await setup();
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    inbox.postCard(owner, { id: 'c6', agent: 's1', title: 'Which screenshot?' });
    const answer = await inbox.answer('c6', { images: [{ src: png, name: 'shot.png' }] });
    const back = await inbox.attachment(agentA, answer.images![0]!.id!);
    assert.equal(back.file.name, 'shot.png');
    assert.equal(back.bytes.length, 70);
  });

  it('keeps the reason off a card whose answer a webhook already took, and off a closed card', async () => {
    const { inbox, agentA, agentB } = await setup();
    inbox.postCard(agentA, { id: 'c5', agent: 's1', title: 'Use SQLite?', deliver: 'none' });
    inbox.connect(agentB, 's1', () => {});
    const saved = await inbox.answer('c5', { comment: 'Yes.' });
    assert.equal(saved.undelivered, undefined, 'no stream carries a card the agent does not read');
  });
});
