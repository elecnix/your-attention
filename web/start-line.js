// The line under a card's presence pill: what happens to the answer of a session with no connection, from the card's
// start request and presence (docs/spawners.md, "The line on the card" and "Failure"). The page, the terminal client
// and card_read draw the same sentence. A failure describes the start, never the session: no sentence says that a
// session ended, stopped or is gone, since the inbox cannot know that (DP18).

const NO_CONNECTION = 'This session has no connection to the inbox.';

/** What a reason on `start-refused` says, after "did not start this session: ". */
const REFUSALS = {
  'no such agent': 'it has no record of it',
  'already live': 'a copy of it already runs on that machine',
  'consulted now': 'a consultation of it is open on that machine',
  'worktree unrecoverable': 'its working directory cannot be recovered',
  'machine busy': 'the machine is busy',
  'harness missing': 'its harness is not installed on that machine',
  'not allowed': 'its own rules do not allow this start',
  'host offline': 'that machine is offline',
};

/** Why a start waits in a spawner's queue, after "because ". */
const QUEUED = { 'machine busy': 'the machine is busy' };

export function refusalText(reason, detail) {
  // An own property only: a reason such as `constructor` names a member every object inherits.
  if (Object.hasOwn(REFUSALS, reason)) return REFUSALS[reason];
  return detail ? `${reason} (${detail})` : reason;
}

const ordinal = (n) => {
  const tens = n % 100;
  if (tens >= 11 && tens <= 13) return `${n}th`;
  return `${n}${['th', 'st', 'nd', 'rd'][n % 10] || 'th'}`;
};

/** Whether a request has ended: refused, failed, expired by a bound, never connected, or its session connected. */
const ended = (r) => ['refused', 'failed', 'expired', 'unconnected', 'connected'].includes(r.state) || r.connectedAt !== undefined;

export function canStart({ presence, candidate, resume, request, delivered, resumeGone }) {
  if (delivered || resumeGone || (presence && presence.online)) return false;
  if (!candidate || resume === 'off') return false;
  return !request || ended(request) || !!(request.miss && request.miss.reason === 'unacknowledged');
}

/** The act of the person that asked for a start, after "after ". A forward or a command gave no answer. */
const AFTER = { answer: 'your answer', forward: 'you handed this card over', command: 'you pressed Start this session' };

/** The note a start whose session connected leaves on the card. */
function connectedNote(r, time) {
  const after = AFTER[r.why];
  return `Started again on ${r.host} at ${time(startedAt(r))}${after ? `, after ${after}` : ''}.`;
}

export function startLine({ presence, host, harness, harnessMissing, resumeGone, candidate, answered, delivered, resume, request, spawner, time }) {
  const on = !!(presence && presence.online);
  // A start whose session connected is history: the note while the session stays, and the card's own line after.
  if (request && request.connectedAt !== undefined) {
    if (on) return { tone: 'note', text: connectedNote(request, time) };
    request = undefined;
  }
  // The session received the answer: nothing waits on a start any more.
  if (delivered) return undefined;
  // Every spawner that serves the host answered `no such agent`: no start can work, so the line says what to do instead.
  if (resumeGone && !on && request && request.state === 'refused') return { tone: 'fail', text: `${NO_CONNECTION.slice(0, -1)}, and no machine that serves it has a record of it.${answered ? ' The inbox has stored your answer.' : ''} Hand the card over to another agent to act on it.` };
  if (request) return requestLine(request, spawner, on, answered, time);
  if (on) return undefined;
  if (resume === 'off') return { tone: 'wait', text: `${NO_CONNECTION.slice(0, -1)}, so your answer waits until it reconnects.` };
  const where = host ? `the spawner on ${host}` : undefined;
  if (!candidate && harnessMissing && host && harness) {
    return { tone: 'wait', text: `${NO_CONNECTION} The spawner on ${host} can't start ${harness} sessions, so your answer waits until the session reconnects.` };
  }
  if (!candidate) {
    // After the answer, the inbox found no spawner to ask: a failure. Before it, a fact about what an answer does.
    if (answered) return { tone: 'fail', text: `No spawner on ${host || 'the machine it runs on'} connects to this inbox, so nothing can start this session. Your answer waits for it to reconnect.` };
    const none = host ? `No spawner on ${host} connects to this inbox` : 'No spawner serves the machine it runs on';
    return { tone: 'wait', text: `${NO_CONNECTION} ${none}, so your answer waits until the session reconnects.` };
  }
  const who = where || 'a spawner';
  if (resume === 'command') return { tone: 'wait', text: `${NO_CONNECTION} Press Start this session and ${who} starts it again. Otherwise your answer waits until the session reconnects.` };
  if (answered) return undefined;
  return { tone: 'wait', text: `${NO_CONNECTION} When you answer, ${who} starts it again, and your answer goes to it.` };
}

/** When the spawner reported the start, or when the request was made. */
const startedAt = (r) => {
  const started = (r.frames || []).filter((f) => f.type === 'start-started').at(-1) || (r.last && r.last.type === 'start-started' ? r.last : undefined);
  return started ? started.at : r.last ? r.last.at : r.at;
};

function requestLine(r, spawner, on, answered, time) {
  const who = `The spawner on ${r.host}`;
  const last = r.last;
  const what = answered ? 'your answer' : 'the request';
  if (r.state === 'started' && on) return { tone: 'note', text: connectedNote(r, time) };
  const miss = r.miss;
  if (miss) {
    if (miss.reason === 'expired' && last && last.type === 'start-queued') {
      return { tone: 'fail', text: `${who} queued the start at ${time(last.at)} and has not started it in 24 hours, so the request expired. The inbox has stored ${what}.` };
    }
    if (miss.reason === 'expired') {
      const since = spawner && spawner.leftAt !== undefined ? spawner.leftAt : r.at;
      return { tone: 'fail', text: `${who} has not connected since ${time(since)}, so the start expired after 24 hours. The inbox has stored ${what}.` };
    }
    if (miss.reason === 'unacknowledged') return { tone: 'fail', text: `${who} took the request at ${time(r.sentAt !== undefined ? r.sentAt : r.at)} and has not answered. It may have stopped. The request goes again when it reconnects.` };
    if (miss.reason === 'stalled') return { tone: 'fail', text: `${who} began starting this session at ${time(last ? last.at : r.at)} and has not reported since, so it may have stopped part way.` };
    if (miss.reason === 'unconnected') return { tone: 'fail', text: `Started on ${r.host} at ${time(startedAt(r))}, but the session has not connected to this inbox. The inbox has stored ${what}.` };
  }
  switch (r.state) {
    case 'refused': {
      const reason = (last && last.reason) || '';
      if (reason === 'transcript gone') return { tone: 'fail', text: `${who} cannot start this session, because its transcript is no longer on that machine. Hand the card over to another agent.` };
      return { tone: 'fail', text: `${who} did not start this session: ${refusalText(reason, last && last.detail)}.` };
    }
    case 'failed':
      return { tone: 'fail', text: `${who} could not start this session: ${(last && (last.detail || last.reason)) || 'it gave no reason'}.` };
    case 'started':
      return { tone: 'wait', text: `Started again on ${r.host} at ${time(last ? last.at : r.at)}${last && last.place ? `, in ${last.place}` : ''}. Waiting for it to connect.` };
    case 'queued': {
      const pos = last && Number.isInteger(last.position) && last.position > 0 ? `: ${ordinal(last.position)} in line` : '';
      const reason = last && last.reason ? `, because ${Object.hasOwn(QUEUED, last.reason) ? QUEUED[last.reason] : last.reason}` : '';
      return { tone: 'wait', text: `${who} queued the start${pos}${reason}.` };
    }
    case 'accepted':
      return { tone: 'wait', text: `${who} accepted the start at ${time(last ? last.at : r.at)}, and is starting this session.` };
    default:
      // Stored or sent: whether the spawner has it depends on its connection.
      if (spawner && !spawner.connected) {
        const since = spawner.leftAt !== undefined ? ` since ${time(spawner.leftAt)}` : '';
        const stored = what === 'your answer' ? 'The inbox has stored your answer.' : 'The inbox has stored the request.';
        return { tone: 'wait', text: `${stored} ${who} has been offline${since}, so the start waits for it.` };
      }
      return { tone: 'wait', text: `Asked the spawner on ${r.host} to start this session at ${time(r.sentAt !== undefined ? r.sentAt : r.at)}.` };
  }
}
