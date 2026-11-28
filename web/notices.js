// The notices of the inbox page: which one belongs to which card, which ones outlived their card, which sweep the page
// owes, and the line it reports. Every function takes its inputs as arguments and touches no globals, so a test runs
// them without a browser.
import { WAITING_STATES } from './queue.js';

/** What every notice this page shows starts its tag with: `card:<id>`, in the worker and in the page alike. */
export const NOTICE_TAG = 'card:';

/** The card a notice names, from its tag, or an empty string for a notice another page raised. */
export function noticeCardId(tag) {
  if (typeof tag !== 'string' || !tag.startsWith(NOTICE_TAG)) return '';
  return tag.slice(NOTICE_TAG.length);
}

/** The notices whose card no longer waits, in the order the browser listed them. A notice with no tag of this page's
 * shape belongs to nobody here, so a sweep leaves it alone. */
export function staleNotices(notifications, waiting) {
  const stale = [];
  for (const notice of notifications || []) {
    const id = noticeCardId(notice && notice.tag);
    if (id && !waiting.has(id)) stale.push(notice);
  }
  return stale;
}

/**
 * What a sweep saw, in one word. `closed` counts the notices it called close() on, so a sweep with nothing stale says
 * `idle` rather than `kept`: it never asked the browser to close anything, so it says nothing about close(). Only a
 * sweep that tried and watched the list stay the same reports `kept`.
 */
export function sweepOutcome(before, after, closed) {
  if (before === 0) return 'empty';
  if (!closed) return 'idle';
  return after < before ? 'closed' : 'kept';
}

/**
 * What one sweep of the page covers: the ids of the cards still waiting, with `id` left out, as one key the page
 * compares. It answers null when no state has arrived, because an empty state would make every notice look stale and
 * close the notices of cards the person still has to answer. The first sweep always runs, even when nothing waits.
 */
export function sweepKey(state, id = '') {
  // A state without its map of card states cannot say which cards wait, and reading it as none would close them all.
  if (!state || !Array.isArray(state.cards) || !state.states || typeof state.states !== 'object') return null;
  const states = state.states;
  return state.cards
    .filter((c) => WAITING_STATES.includes(states[c.id]) && c.id !== id)
    .map((c) => c.id)
    .sort()
    .join(',');
}

/** The one line a sweep prints, so a phone tells us which of the two the platform does. */
export function sweepLine(result) {
  const { before = 0, after = 0, outcome } = result || {};
  if (outcome === 'no-api') return 'your-attention: this browser cannot list its notices, so an answered card keeps its notice';
  if (outcome === 'threw') return 'your-attention: the browser refused to list its notices, so an answered card keeps its notice';
  if (outcome === 'no-worker') return 'your-attention: this browser has no worker for this inbox, so there is no notice to close';
  if (outcome === 'closed') return `your-attention: closed ${before - after} of ${before} notices`;
  if (outcome === 'kept') return `your-attention: close() left all ${before} notices in place`;
  if (outcome === 'idle') return `your-attention: no notice had outlived its card, so close() was not tried`;
  return 'your-attention: no notice was waiting to be closed';
}
