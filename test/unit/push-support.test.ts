// Whether this page can push, the words it gives when it cannot, and the sweep that closes the notices of answered cards.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isIos, pushSupport, silentPushAllowed, sweepNotices } from '../../web/push.js';

const ok = { secure: true, ios: false, standalone: false, hasPush: true, hasNotification: true, permission: 'default' };

describe('where the page can push', () => {
  it('can on an https address, or localhost, in a browser that has push', () => {
    assert.deepEqual(pushSupport(ok), { ok: true, mode: 'push' });
    assert.deepEqual(pushSupport({ ...ok, permission: 'granted' }), { ok: true, mode: 'push' });
  });

  it('says it needs an https address on a plain http page, before anything else', () => {
    assert.deepEqual(pushSupport({ ...ok, secure: false, hasPush: false, hasNotification: false }), { ok: false, reason: 'needs an https address' });
    assert.deepEqual(pushSupport({ ...ok, secure: false, ios: true }), { ok: false, reason: 'needs an https address' });
  });

  it('says to add the page to the Home Screen first on an iPhone outside an installed app', () => {
    const iphone = { ...ok, ios: true, hasPush: false, hasNotification: false };
    assert.deepEqual(pushSupport(iphone), { ok: false, reason: 'add this page to your Home Screen first' });
    assert.deepEqual(pushSupport({ ...iphone, hasPush: true, hasNotification: true }), { ok: false, reason: 'add this page to your Home Screen first' });
    assert.deepEqual(pushSupport({ ...iphone, standalone: true, hasPush: true, hasNotification: true }), { ok: true, mode: 'push' }, 'installed, it can');
  });

  it('says the browser blocks notifications when the person denied them', () => {
    assert.deepEqual(pushSupport({ ...ok, permission: 'denied' }), { ok: false, reason: 'the browser blocks notifications' });
  });

  it('falls back to notifications while the page is open where the browser has no push', () => {
    assert.deepEqual(pushSupport({ ...ok, hasPush: false }), { ok: true, mode: 'page' });
    assert.deepEqual(pushSupport({ ...ok, hasPush: false, permission: 'denied' }), { ok: false, reason: 'the browser blocks notifications' });
  });

  it('says so when the browser has neither', () => {
    assert.deepEqual(pushSupport({ ...ok, hasPush: false, hasNotification: false }), { ok: false, reason: 'this browser cannot show notifications' });
  });

  it('knows an iPhone, an iPad and an iPad that says it is a Mac', () => {
    assert.equal(isIos('Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 Safari/604.1', 5), true);
    assert.equal(isIos('Mozilla/5.0 (iPad; CPU OS 17_4 like Mac OS X) AppleWebKit/605.1.15', 5), true);
    assert.equal(isIos('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15', 5), true, 'iPadOS Safari asks for the desktop site');
    assert.equal(isIos('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15', 0), false, 'a Mac has no touch screen');
    assert.equal(isIos('Mozilla/5.0 (X11; Linux x86_64) Chrome/130.0 Safari/537.36', 0), false);
    assert.equal(isIos('Mozilla/5.0 (Linux; Android 14; Pixel 8) Chrome/130.0 Mobile Safari/537.36', 5), false);
  });
});

interface Listed { tag: string; closed: boolean; close(): Promise<void> }
const listed = (tag: string, stuck = false): Listed => {
  const notice: Listed = { tag, closed: false, close: async () => { if (!stuck) notice.closed = true; } };
  return notice;
};

/** A page with a worker, a subscription and an inbox, as the sweep finds them. */
function page(opts: { notices?: Listed[]; noList?: boolean; throws?: boolean; subscribed?: boolean } = {}) {
  const notices = opts.notices ?? [];
  const reports: Record<string, unknown>[] = [];
  const lines: string[] = [];
  const subscription = opts.subscribed === false ? null : { endpoint: 'https://push.example.invalid/send/phone' };
  const registration = {
    ...(opts.noList ? {} : { getNotifications: async () => { if (opts.throws) throw new Error('refused'); return notices.filter((n) => !n.closed); } }),
    pushManager: { getSubscription: async () => subscription },
  };
  const serviceWorker = { getRegistration: async (base: string) => (base === '/' ? registration : undefined) };
  const api = async (path: string, body?: unknown) => { reports.push({ path, ...(body as Record<string, unknown>) }); return { ok: true } as Response; };
  return { notices, reports, lines, api, serviceWorker };
}

describe('the sweep that closes the notices of answered cards', () => {
  it('closes the notice of a card that no longer waits, and leaves the one still waiting', async () => {
    const [open, answered] = [listed('card:c1'), listed('card:c2')];
    const p = page({ notices: [open!, answered!] });
    const seen = await sweepNotices({ base: '/', waiting: new Set(['c1']), api: p.api, serviceWorker: p.serviceWorker as never, report: true, silent: false, log: (line) => p.lines.push(line) });
    assert.deepEqual(seen, { before: 2, after: 1, closed: 1, gone: 1, outcome: 'closed', reported: true, announced: true });
    assert.equal(answered!.closed, true);
    assert.equal(open!.closed, false);
    assert.deepEqual(p.lines, ['your-attention: closed 1 of 2 notices']);
    assert.deepEqual(p.reports, [{ path: '/v1/push/report', via: 'page', endpoint: 'https://push.example.invalid/send/phone', before: 2, after: 1, closed: 1, outcome: 'closed', silent: false }]);
  });

  it('is a no-op that still reports when the browser cannot list its notices, which is the iOS answer we need', async () => {
    const p = page({ noList: true });
    const seen = await sweepNotices({ base: '/', waiting: new Set(), api: p.api, serviceWorker: p.serviceWorker as never, report: true, log: (line) => p.lines.push(line) });
    assert.deepEqual(seen, { before: 0, after: 0, outcome: 'no-api', reported: true, announced: true });
    assert.deepEqual(p.lines, ['your-attention: this browser cannot list its notices, so an answered card keeps its notice']);
    assert.equal(p.reports.length, 1);
    assert.equal(p.reports[0]!['outcome'], 'no-api');
  });

  it('reports a list that throws, and a close() that leaves every notice in place', async () => {
    const thrown = page({ throws: true });
    assert.equal((await sweepNotices({ base: '/', waiting: new Set(), api: thrown.api, serviceWorker: thrown.serviceWorker as never, report: true })).outcome, 'threw');
    assert.equal(thrown.reports.length, 1);
    const stuck = page({ notices: [listed('card:c1', true)] });
    const seen = await sweepNotices({ base: '/', waiting: new Set(), api: stuck.api, serviceWorker: stuck.serviceWorker as never, report: true });
    assert.deepEqual(seen, { before: 1, after: 1, closed: 1, gone: 0, outcome: 'kept', reported: true, announced: true });
    assert.equal(stuck.reports.length, 1);
    assert.equal(stuck.reports[0]!['outcome'], 'kept');
  });

  it('reads a working close() as working even when a card arrives while the sweep runs', async () => {
    const [stale, waiting] = [listed('card:c1'), listed('card:c2')];
    const arriving = listed('card:c3');
    const lists = [[stale!, waiting!], [waiting!, arriving!]];
    let call = 0;
    const registration = {
      getNotifications: async () => lists[Math.min(call++, 1)]!.filter((n) => !n.closed),
      pushManager: { getSubscription: async () => ({ endpoint: 'https://push.example.invalid/send/phone' }) },
    };
    const reports: Record<string, unknown>[] = [];
    const seen = await sweepNotices({
      base: '/', waiting: new Set(['c2']),
      api: async (path: string, body?: unknown) => { reports.push({ path, ...(body as Record<string, unknown>) }); return { ok: true } as Response; },
      serviceWorker: { getRegistration: async () => registration } as never,
      report: true, silent: true,
    });
    assert.equal(stale!.closed, true);
    assert.equal(seen.outcome, 'closed', 'the list did not shrink, but the notice it closed is gone and another one arrived');
    assert.equal(seen.closed, 1);
    assert.equal(seen.after, 2);
    assert.equal(reports.length, 1);
  });

  it('asks close() for nothing when every listed notice belongs to a card still waiting, and keeps its report for later', async () => {
    const waiting = page({ notices: [listed('card:c1')] });
    const seen = await sweepNotices({ base: '/', waiting: new Set(['c1']), api: waiting.api, serviceWorker: waiting.serviceWorker as never, report: true });
    assert.deepEqual(seen, { before: 1, after: 1, closed: 0, gone: 0, outcome: 'idle', reported: false, announced: false });
    assert.equal(waiting.reports.length, 0, 'the one report is worth more once a sweep has something to measure');
  });

  it('reports a sweep with nothing to close when the page asks it to, and keeps its measuring report for later', async () => {
    // A page with no notice at all still looked, and the inbox can then tell it from a page that never ran the sweep.
    const empty = page();
    const none = await sweepNotices({ base: '/', waiting: new Set(), api: empty.api, serviceWorker: empty.serviceWorker as never, report: true, announce: true, silent: false });
    assert.deepEqual(none, { before: 0, after: 0, closed: 0, gone: 0, outcome: 'empty', reported: false, announced: true });
    assert.deepEqual(empty.reports, [{ path: '/v1/push/report', via: 'page', endpoint: 'https://push.example.invalid/send/phone', before: 0, after: 0, closed: 0, outcome: 'empty', silent: false }]);
    // A notice whose card still waits leaves nothing to close either, and the sweep says it looked.
    const waiting = page({ notices: [listed('card:c1')] });
    const idle = await sweepNotices({ base: '/', waiting: new Set(['c1']), api: waiting.api, serviceWorker: waiting.serviceWorker as never, report: true, announce: true, silent: false });
    assert.deepEqual(idle, { before: 1, after: 1, closed: 0, gone: 0, outcome: 'idle', reported: false, announced: true });
    assert.equal(waiting.reports[0]!['outcome'], 'idle');
    // A sweep that measures close() counts as both.
    const stale = page({ notices: [listed('card:c1')] });
    const closed = await sweepNotices({ base: '/', waiting: new Set(), api: stale.api, serviceWorker: stale.serviceWorker as never, report: true, announce: true, silent: false });
    assert.equal(closed.reported, true);
    assert.equal(closed.announced, true);
    assert.equal(stale.reports.length, 1, 'one sweep sends one report');
  });

  it('says the page did not announce when the inbox refused the report, so the next sweep tries again', async () => {
    const p = page();
    const refused = async (path: string, body?: unknown) => { p.reports.push({ path, ...(body as Record<string, unknown>) }); return { ok: false } as Response; };
    const seen = await sweepNotices({ base: '/', waiting: new Set(), api: refused, serviceWorker: p.serviceWorker as never, announce: true });
    assert.equal(seen.announced, false);
    assert.equal(p.reports.length, 1);
  });

  it('says nothing and reports nothing where this browser has no worker or no push subscription', async () => {
    const nowhere = await sweepNotices({ base: '/other', waiting: new Set(), api: async () => ({ ok: true }) as Response, serviceWorker: page().serviceWorker as never, report: true });
    assert.deepEqual(nowhere, { before: 0, after: 0, outcome: 'no-worker' });
    // A subscription the browser dropped still leaves the notices it showed, and they close without one.
    const off = page({ subscribed: false, notices: [listed('card:c1')] });
    assert.deepEqual(await sweepNotices({ base: '/', waiting: new Set(), api: off.api, serviceWorker: off.serviceWorker as never, report: true }), { before: 1, after: 0, closed: 1, gone: 1, outcome: 'closed', reported: false, announced: false });
    assert.equal(off.notices[0]!.closed, true);
    assert.equal(off.reports.length, 0, 'and no address to report from');
  });
});

describe('which browser may be woken by a push that shows nothing', () => {
  const UA = {
    firefox: 'Mozilla/5.0 (X11; Linux x86_64; rv:128.0) Gecko/20100101 Firefox/128.0',
    iphone: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
    macSafari: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15',
    chrome: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
    firefoxIos: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/128.0 Mobile/15E148 Safari/605.1.15',
  };

  it('wakes Firefox, which documents no penalty, and nothing else', () => {
    assert.equal(silentPushAllowed(UA.firefox), true);
    for (const [name, ua] of Object.entries(UA)) {
      if (name === 'firefox') continue;
      assert.equal(silentPushAllowed(ua), false, name);
    }
    assert.equal(silentPushAllowed(undefined), false, 'an engine this does not recognise is left alone');
  });

  it('tells the inbox which of the two the browser allows, so a phone is never woken', async () => {
    for (const [ua, allowed] of [[UA.iphone, false], [UA.firefox, true]] as const) {
      const p = page({ notices: [listed('card:c1'), listed('card:c2')] });
      await sweepNotices({ base: '/', waiting: new Set(['c1']), api: p.api, serviceWorker: p.serviceWorker as never, report: true, silent: silentPushAllowed(ua) });
      assert.equal(p.reports[0]!['silent'], allowed, ua.slice(0, 30));
    }
  });
});
