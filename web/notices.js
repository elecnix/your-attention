// The notices of the inbox page: which one belongs to which card, which ones outlived their card, and the line a sweep
// reports. Every function takes its inputs as arguments and touches no globals, so a test runs them without a browser.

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

/** What a sweep saw, in one word: it removed a notice (`closed`), it removed none (`kept`), or nothing was listed. */
export function sweepOutcome(before, after) {
  if (before === 0) return 'empty';
  return after < before ? 'closed' : 'kept';
}

/** The one line a sweep prints, so a phone tells us which of the two the platform does. */
export function sweepLine(result) {
  const { before = 0, after = 0, outcome } = result || {};
  if (outcome === 'no-api') return 'your-attention: this browser cannot list its notices, so an answered card keeps its notice';
  if (outcome === 'threw') return 'your-attention: the browser refused to list its notices, so an answered card keeps its notice';
  if (outcome === 'no-worker') return 'your-attention: this browser has no worker for this inbox, so there is no notice to close';
  if (outcome === 'closed') return `your-attention: closed ${before - after} of ${before} notices`;
  if (outcome === 'kept') return `your-attention: close() left all ${before} notices in place`;
  return 'your-attention: no notice was waiting to be closed';
}
