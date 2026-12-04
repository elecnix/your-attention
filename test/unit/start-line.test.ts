// The line under a card's presence pill: what happens to the answer of a session with no connection, built from the
// start request and presence. The page, the terminal client and card_read draw the same sentence (docs/spawners.md,
// "The line on the card" and "Failure").
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { canStart, startLine, type StartLineInput } from '../../web/start-line.js';

const time = (ms: number): string => new Date(ms).toISOString().slice(11, 16);
const at = (hhmm: string): number => Date.parse(`2026-12-02T${hhmm}:00Z`);
const offline = { agent: 'claude:s1', online: false, lastSeen: at('13:00') };
const online = { agent: 'claude:s1', online: true, lastSeen: at('14:04') };
const spawner = { connected: true, connectedAt: at('09:00') };
const base: StartLineInput = { presence: offline, host: 'hawthorne', candidate: spawner, answered: false, resume: 'answer', time };
const request = (over: Record<string, unknown>) => ({ id: 's_1', key: 'c1:a1', card: 'c1', agent: 'claude:s1', host: 'hawthorne', why: 'answer', at: at('14:02'), state: 'stored', tried: [], frames: [], ...over }) as StartLineInput['request'];
const step = (type: string, hhmm: string, more: Record<string, unknown> = {}) => ({ type, at: at(hhmm), spawner: 'sp1', ...more });
const line = (over: Partial<StartLineInput>) => startLine({ ...base, ...over })?.text;

describe('the line under the presence pill', () => {
  it('says nothing while the session has a connection and nothing started it', () => {
    assert.equal(line({ presence: online }), undefined);
  });

  it('says, before the answer, that a spawner starts the session when the person answers', () => {
    assert.equal(line({}), 'This session has no connection to the inbox. When you answer, the spawner on hawthorne starts it again, and your answer goes to it.');
  });

  it('says, before the answer, that no spawner serves the host, so the answer waits', () => {
    assert.equal(line({ candidate: undefined }), 'This session has no connection to the inbox. No spawner on hawthorne connects to this inbox, so your answer waits until the session reconnects.');
  });

  it('names the session\'s machine when the card has no host', () => {
    assert.equal(line({ candidate: undefined, host: undefined }), 'This session has no connection to the inbox. No spawner serves the machine it runs on, so your answer waits until the session reconnects.');
  });

  it('points at Start this session when the setting asks only on the command', () => {
    assert.equal(line({ resume: 'command' }), 'This session has no connection to the inbox. Press Start this session and the spawner on hawthorne starts it again. Otherwise your answer waits until the session reconnects.');
  });

  it('says the answer waits when the person turned the asking off, whether or not a spawner serves the host', () => {
    assert.equal(line({ resume: 'off' }), 'This session has no connection to the inbox, so your answer waits until it reconnects.');
    assert.equal(line({ resume: 'off', candidate: undefined }), 'This session has no connection to the inbox, so your answer waits until it reconnects.');
    assert.equal(line({ resume: 'off', presence: online }), undefined);
  });

  it('says the spawner on the host can\'t start the session\'s harness', () => {
    assert.equal(line({ candidate: undefined, harness: 'pi', harnessMissing: true }), 'This session has no connection to the inbox. The spawner on hawthorne can\'t start pi sessions, so your answer waits until the session reconnects.');
  });

  it('says the request waits for a spawner that is offline, since when', () => {
    assert.equal(line({ answered: true, request: request({}), spawner: { connected: false, connectedAt: at('09:00'), leftAt: at('13:40') } }),
      'The inbox has stored your answer. The spawner on hawthorne has been offline since 13:40, so the start waits for it.');
  });

  it('says when it asked the spawner', () => {
    assert.equal(line({ answered: true, request: request({ state: 'sent', sentAt: at('14:02') }), spawner }), 'Asked the spawner on hawthorne to start this session at 14:02.');
  });

  // Each step a spawner reports on a request for an answered card, and the sentence the card reads.
  const steps: [string, Record<string, unknown>, string][] = [
    ['says the spawner accepted the start', { state: 'accepted', last: step('start-accepted', '14:02') },
      'The spawner on hawthorne accepted the start at 14:02, and is starting this session.'],
    ['says where the start waits in the spawner\'s queue, and why', { state: 'queued', last: step('start-queued', '14:02', { position: 2, reason: 'machine busy' }) },
      'The spawner on hawthorne queued the start: 2nd in line, because the machine is busy.'],
    ['gives a queue reason that names an inherited member as the spawner wrote it', { state: 'queued', last: step('start-queued', '14:02', { reason: 'toString' }) },
      'The spawner on hawthorne queued the start, because toString.'],
    ['says the start is queued when the spawner gives no place or reason', { state: 'queued', last: step('start-queued', '14:02') },
      'The spawner on hawthorne queued the start.'],
    ['says where it started and that it waits for the connection', { state: 'started', last: step('start-started', '14:03', { place: 'w1:p3' }) },
      'Started again on hawthorne at 14:03, in w1:p3. Waiting for it to connect.'],
  ];
  for (const [name, over, text] of steps) {
    it(name, () => assert.equal(line({ answered: true, request: request(over), spawner }), text));
  }

  it('says nothing about a start once the session received the answer', () => {
    assert.equal(line({ delivered: true }), undefined);
    assert.equal(line({ delivered: true, resume: 'command' }), undefined);
    assert.equal(canStart({ presence: offline, candidate: spawner, resume: 'answer', delivered: true }), false);
  });

  it('says the inbox stored the request, not an answer, for a forward the person did not answer', () => {
    const r = request({ why: 'forward', state: 'stored' });
    assert.equal(line({ request: r, spawner: { connected: false, connectedAt: at('09:00'), leftAt: at('13:40') } }), 'The inbox has stored the request. The spawner on hawthorne has been offline since 13:40, so the start waits for it.');
    const failed = request({ why: 'forward', state: 'unconnected', last: step('start-started', '14:03'), miss: { reason: 'unconnected', at: at('14:06') } });
    assert.equal(line({ request: failed, spawner }), 'Started on hawthorne at 14:03, but the session has not connected to this inbox. The inbox has stored the request.');
  });

  it('names the act that asked for the start in the note, never an answer the person did not give', () => {
    const note = (why: string) => startLine({ ...base, presence: online, request: request({ why, state: 'connected', last: step('start-started', '14:03'), connectedAt: at('14:04') }), spawner })?.text;
    assert.equal(note('answer'), 'Started again on hawthorne at 14:03, after your answer.');
    assert.equal(note('forward'), 'Started again on hawthorne at 14:03, after you handed this card over.');
    assert.equal(note('command'), 'Started again on hawthorne at 14:03, after you pressed Start this session.');
  });

  it('becomes a note once the session connects, and the card\'s own line once it leaves again', () => {
    const r = request({ state: 'started', last: step('start-started', '14:03', { place: 'w1:p3' }), connectedAt: at('14:04') });
    assert.deepEqual(startLine({ ...base, presence: online, answered: true, request: r, spawner }), { tone: 'note', text: 'Started again on hawthorne at 14:03, after your answer.' });
    assert.equal(line({ request: r, spawner }), 'This session has no connection to the inbox. When you answer, the spawner on hawthorne starts it again, and your answer goes to it.');
  });

  describe('Start this session', () => {
    const offer = (over: Partial<StartLineInput>) => canStart({ ...base, ...over });
    it('is offered while the session has no connection and a spawner serves its host', () => {
      assert.equal(offer({}), true);
      assert.equal(offer({ resume: 'command' }), true);
    });
    it('is not offered with a connection, without a spawner, or with the setting off', () => {
      assert.equal(offer({ presence: online }), false);
      assert.equal(offer({ candidate: undefined }), false);
      assert.equal(offer({ resume: 'off' }), false);
    });
    it('is offered again after a start ended, and not while one is under way', () => {
      assert.equal(offer({ request: request({ state: 'accepted' }) }), false);
      assert.equal(offer({ request: request({ state: 'refused' }) }), true);
      assert.equal(offer({ request: request({ state: 'expired', miss: { reason: 'stalled', at: 1 } }) }), true);
      assert.equal(offer({ request: request({ state: 'sent', miss: { reason: 'unacknowledged', at: 1 } }) }), true);
    });
  });

  describe('a failure', () => {
    it('no spawner serves the host', () => {
      assert.deepEqual(startLine({ ...base, candidate: undefined, answered: true }), { tone: 'fail', text: 'No spawner on hawthorne connects to this inbox, so nothing can start this session. Your answer waits for it to reconnect.' });
    });

    it('the spawner stays offline for a day', () => {
      const r = request({ state: 'expired', miss: { reason: 'expired', at: at('13:40') } });
      assert.equal(line({ answered: true, request: r, spawner: { connected: false, connectedAt: at('09:00'), leftAt: at('13:40') } }),
        'The spawner on hawthorne has not connected since 13:40, so the start expired after 24 hours. The inbox has stored your answer.');
    });

    it('the spawner refuses, one sentence per reason', () => {
      const refused = (reason: string, detail?: string) => line({ answered: true, spawner, request: request({ state: 'refused', last: step('start-refused', '14:02', { reason, ...(detail ? { detail } : {}) }) }) });
      assert.equal(refused('transcript gone'), 'The spawner on hawthorne cannot start this session, because its transcript is no longer on that machine. Hand the card over to another agent.');
      assert.equal(refused('no such agent'), 'The spawner on hawthorne did not start this session: it has no record of it.');
      assert.equal(refused('already live'), 'The spawner on hawthorne did not start this session: a copy of it already runs on that machine.');
      assert.equal(refused('consulted now'), 'The spawner on hawthorne did not start this session: a consultation of it is open on that machine.');
      assert.equal(refused('worktree unrecoverable'), 'The spawner on hawthorne did not start this session: its working directory cannot be recovered.');
      assert.equal(refused('machine busy'), 'The spawner on hawthorne did not start this session: the machine is busy.');
      assert.equal(refused('harness missing'), 'The spawner on hawthorne did not start this session: its harness is not installed on that machine.');
      assert.equal(refused('not allowed'), 'The spawner on hawthorne did not start this session: its own rules do not allow this start.');
      assert.equal(refused('host offline'), 'The spawner on hawthorne did not start this session: that machine is offline.');
      assert.equal(refused('disk full', 'no space left on /home'), 'The spawner on hawthorne did not start this session: disk full (no space left on /home).');
      // A reason that names a member every object inherits shows as given, like any reason outside the list.
      assert.equal(refused('constructor'), 'The spawner on hawthorne did not start this session: constructor.');
    });

    it('a start whose session never connected has ended, so the command shows again', () => {
      const r = request({ state: 'unconnected', last: step('start-started', '14:03'), miss: { reason: 'unconnected', at: at('14:06') } });
      assert.equal(canStart({ presence: undefined, candidate: spawner, resume: 'answer', request: r }), true);
    });

    // Each bound the alarm enforces, the request it leaves, and the sentence the card reads.
    const misses: [string, Record<string, unknown>, string][] = [
      ['the start stays in the queue for a day', { state: 'expired', last: step('start-queued', '14:02', { position: 1 }), miss: { reason: 'expired', at: at('14:02') } },
        'The spawner on hawthorne queued the start at 14:02 and has not started it in 24 hours, so the request expired. The inbox has stored your answer.'],
      ['the spawner does not acknowledge', { state: 'sent', sentAt: at('14:02'), miss: { reason: 'unacknowledged', at: at('14:03') } },
        'The spawner on hawthorne took the request at 14:02 and has not answered. It may have stopped. The request goes again when it reconnects.'],
      ['the spawner stops mid-start', { state: 'expired', last: step('start-accepted', '14:02'), miss: { reason: 'stalled', at: at('14:07') } },
        'The spawner on hawthorne began starting this session at 14:02 and has not reported since, so it may have stopped part way.'],
      ['the start fails, with its detail', { state: 'failed', last: step('start-failed', '14:03', { reason: 'harness exited', detail: 'the harness exited with code 1' }) },
        'The spawner on hawthorne could not start this session: the harness exited with code 1.'],
      ['the start fails, with only a reason', { state: 'failed', last: step('start-failed', '14:03', { reason: 'harness exited' }) },
        'The spawner on hawthorne could not start this session: harness exited.'],
      ['the session never connects', { state: 'unconnected', last: step('start-started', '14:03'), miss: { reason: 'unconnected', at: at('14:06') } },
        'Started on hawthorne at 14:03, but the session has not connected to this inbox. The inbox has stored your answer.'],
    ];
    for (const [name, over, text] of misses) {
      it(name, () => assert.equal(line({ answered: true, request: request(over), spawner }), text));
    }


    it('marks every failure as one', () => {
      const r = request({ state: 'failed', last: step('start-failed', '14:03', { reason: 'x' }) });
      assert.equal(startLine({ ...base, answered: true, request: r, spawner })?.tone, 'fail');
    });
  });

  it('says the request, not the answer, when the person pressed Start this session without one', () => {
    assert.equal(line({ request: request({ why: 'command' }), spawner: { connected: false, connectedAt: at('09:00'), leftAt: at('13:40') } }),
      'The inbox has stored the request. The spawner on hawthorne has been offline since 13:40, so the start waits for it.');
  });

  it('never says that a session ended, stopped or is gone', () => {
    const reasons = ['no such agent', 'already live', 'consulted now', 'transcript gone', 'worktree unrecoverable', 'machine busy', 'harness missing', 'not allowed', 'host offline'];
    const texts = [
      line({}), line({ candidate: undefined }), line({ candidate: undefined, answered: true }), line({ resume: 'command' }),
      ...reasons.map((reason) => line({ answered: true, spawner, request: request({ state: 'refused', last: step('start-refused', '14:02', { reason }) }) })),
      ...(['expired', 'unacknowledged', 'stalled', 'unconnected'] as const).map((reason) => line({ answered: true, spawner, request: request({ state: 'started', sentAt: at('14:02'), last: step('start-started', '14:03'), miss: { reason, at: at('14:06') } }) })),
    ];
    for (const t of texts) assert.doesNotMatch(t ?? '', /session (has )?(ended|stopped|gone)|session is gone/i, t);
  });
});
