// The notices of the inbox page: which one belongs to which card, which ones outlived their card, which sweep the page
// owes, and the line it reports. Every function takes its inputs as arguments and touches no globals, so a test runs
// them without a browser.
import { WAITING_STATES, handedOver } from './queue.js';

/** What every notice this page shows starts its tag with: `card:<id>`, in the worker and in the page alike. */
export const NOTICE_TAG = 'card:';

/** The card a notice names, from its tag, or an empty string for a notice another page raised. */
export function noticeCardId(tag) {
  if (typeof tag !== 'string' || !tag.startsWith(NOTICE_TAG)) return '';
  return tag.slice(NOTICE_TAG.length);
}

/** The notices whose card no longer waits, in the order the browser listed them. A notice with no tag of this page's
 * shape belongs to nobody here, so a sweep leaves it alone. */
export function staleNotices(notifications, waiting, known) {
  const stale = [];
  for (const notice of notifications || []) {
    const id = noticeCardId(notice && notice.tag);
    if (!id || waiting.has(id)) continue;
    // A card this page has no state for yet, such as one whose push came while the tab was hidden, may still wait. Only a
    // card the state knows, and which no longer waits, has a notice that outlived it.
    if (known && !known.has(id)) continue;
    stale.push(notice);
  }
  return stale;
}

/** The ids of every card the state names, waiting or not. A notice for an id outside this set belongs to a card the page
 * has not heard of yet, so a sweep leaves it alone. */
export function knownIds(state) {
  if (!state || !Array.isArray(state.cards)) return null;
  return new Set(state.cards.map((c) => c.id));
}

/**
 * What a sweep saw, in one word. `asked` counts the notices it called close() on, and `gone` counts the ones the next
 * listing no longer had, by tag, so a notice that arrives while the sweep runs cannot pass for one that stayed. A sweep
 * with nothing stale says `idle` rather than `kept`: it never asked, so it says nothing about close().
 */
export function sweepOutcome({ before, after, asked, gone }) {
  if (before === 0) return 'empty';
  if (!asked) return 'idle';
  // A browser that took the closes says so by tag. Without a second listing, the count is all there is.
  if (gone === undefined) return after < before ? 'closed' : 'kept';
  if (gone >= asked) return 'closed';
  return gone === 0 ? 'kept' : 'partial';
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
    .filter((c) => WAITING_STATES.includes(states[c.id]) && !handedOver(c, state) && c.id !== id)
    .map((c) => c.id)
    .sort()
    .join(',');
}

/** The one line a sweep prints, so a phone tells us which of the two the platform does. */
export function sweepLine(result) {
  const { before = 0, after = 0, asked = 0, gone, outcome } = result || {};
  if (outcome === 'no-api') return 'your-attention: this browser cannot list its notices, so an answered card keeps its notice';
  if (outcome === 'threw') return 'your-attention: the browser refused to list its notices, so an answered card keeps its notice';
  if (outcome === 'no-worker') return 'your-attention: this browser has no worker for this inbox, so there is no notice to close';
  if (outcome === 'closed') return `your-attention: closed ${gone ?? before - after} of ${asked || before} notices`;
  if (outcome === 'kept') return `your-attention: close() left all ${before} notices in place`;
  if (outcome === 'partial') return `your-attention: close() removed ${gone ?? before - after} of the ${asked} notices it asked about`;
  if (outcome === 'idle') return 'your-attention: no notice had outlived its card, so close() was not tried';
  if (outcome === 'empty') return 'your-attention: no notice was waiting to be closed';
  return `your-attention: the sweep reported ${outcome || 'nothing'}`;
}
