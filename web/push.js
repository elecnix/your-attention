// Web Push in the page: whether this browser can take it, the steps that turn it on and off, and the sweep that closes the
// notices of cards the person has since answered. The functions take their inputs as arguments and touch no globals at
// import, so a test can run them without a browser.

import { staleNotices, sweepLine, sweepOutcome } from './notices.js';
import { firstDayOfWeek } from './recency.js';

/** Whether the device is an iPhone or an iPad. iPadOS Safari reports a Mac unless the person asks for the mobile site, and a Mac has no touch screen. */
export function isIos(userAgent, touchPoints = 0) {
  return /iPhone|iPad|iPod/.test(userAgent) || (/Macintosh/.test(userAgent) && touchPoints > 1);
}

/**
 * What this page can do about notifications: `{ ok: true, mode }` with `push` for a push that arrives with the page closed, or
 * `page` for a notification only while the page is open, or `{ ok: false, reason }` in words for the person.
 * Push needs a secure page: https, or localhost. An iPhone delivers it only to a page added to the Home Screen.
 */
export function pushSupport({ secure, ios, standalone, hasPush, hasNotification, permission }) {
  if (!secure) return { ok: false, reason: 'needs an https address' };
  if (ios && !standalone) return { ok: false, reason: 'add this page to your Home Screen first' };
  if (!hasPush && !hasNotification) return { ok: false, reason: 'this browser cannot show notifications' };
  if (permission === 'denied') return { ok: false, reason: 'the browser blocks notifications' };
  return { ok: true, mode: hasPush ? 'push' : 'page' };
}

export function b64urlToBytes(text) {
  const s = text.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(s + '='.repeat((4 - (s.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

const sameBytes = (a, b) => !!a && a.byteLength === b.length && new Uint8Array(a).every((x, i) => x === b[i]);

/**
 * Whether this browser tolerates a push that shows no notification, which is what a closing push is. WebKit counts one
 * against the subscription and removes it after three, so an iPhone must never get one. Chromium spends a budget and then
 * posts its own `This site has been updated in the background` notice, so a closing push there would add a notice rather
 * than remove one. Gecko documents neither penalty, so only Firefox is woken; an engine this does not recognise gets none.
 */
export function silentPushAllowed(userAgent, touchPoints = 0) {
  return /Firefox\//.test(String(userAgent || '')) && !isIos(userAgent, touchPoints);
}

/**
 * Subscribe this browser and tell the inbox. `base` is the page's path, such as `/i/<id>/`, where the worker registers with
 * that scope. `collapsed` lists the groups this device collapsed. Asking for permission comes first, while the tap that
 * turned the switch on still counts as a gesture. Throws a sentence for the person.
 */
export async function enablePush({ base, collapsed, api, notification = Notification, serviceWorker = navigator.serviceWorker }) {
  const permission = notification.permission === 'granted' ? 'granted' : await notification.requestPermission();
  if (permission !== 'granted') throw new Error('the browser blocks notifications');
  const registration = await serviceWorker.register(`${base}sw.js`, { scope: base });
  await serviceWorker.ready;
  const res = await fetch(`${base}v1/push`);
  if (!res.ok) throw new Error(res.status === 423 ? 'unlock this inbox with its PIN first' : `the inbox gave no push key (${res.status})`);
  const key = b64urlToBytes((await res.json()).publicKey);
  let sub = await registration.pushManager.getSubscription();
  // A subscription made for another key, such as by an inbox that was reset, cannot be reused.
  if (sub && !sameBytes(sub.options && sub.options.applicationServerKey, key)) {
    await sub.unsubscribe();
    sub = null;
  }
  sub ||= await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  // The inbox groups a card by last modified on this device's calendar, since these are the groups this device collapsed.
  const saved = await api(`${base}v1/push`, { ...sub.toJSON(), collapsed: [...collapsed], timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, firstDay: firstDayOfWeek() }, 'PUT');
  if (!saved.ok) throw new Error(`the inbox did not save this device (${saved.status})`);
  return sub;
}

/** Tell the inbox this device no longer wants pushes, then drop the browser's subscription. */
export async function disablePush({ base, api, serviceWorker = navigator.serviceWorker }) {
  const registration = await serviceWorker.getRegistration(base);
  const sub = registration && (await registration.pushManager.getSubscription());
  if (!sub) return;
  await api(`${base}v1/push`, { endpoint: sub.endpoint }, 'DELETE').catch(() => {});
  await sub.unsubscribe();
}

/** Whether this browser holds a push subscription made through this inbox's worker. */
export async function hasPushSubscription({ base, serviceWorker = navigator.serviceWorker }) {
  const registration = await serviceWorker.getRegistration(base);
  return !!registration && !!(await registration.pushManager.getSubscription());
}

/**
 * Closes the notices of cards that no longer wait, and says what the browser did. `waiting` holds the ids of the cards
 * still waiting for the person, and every other notice of this inbox goes. `report` sends what a sweep that measured
 * `close()` saw to the inbox, once per page, so it learns whether `close()` works here before it sends a push that shows
 * nothing. `announce` sends the one sweep that had nothing to measure, so a page that opens with nothing to close still
 * tells the inbox it looked: `sweep: null` then names a device whose page never ran this code. A browser that cannot list
 * its notices, or refuses to, still reports: an empty answer is the finding. The line goes to `log`.
 */
export async function sweepNotices({ base, waiting, known, api, serviceWorker = navigator.serviceWorker, report = false, announce = false, log, silent }) {
  const say = (result) => {
    if (log) log(sweepLine(result));
    return result;
  };
  const registration = await serviceWorker.getRegistration(base).catch(() => undefined);
  if (!registration) return say({ before: 0, after: 0, outcome: 'no-worker' });
  // A device whose subscription the browser dropped still has the notices that subscription showed, and
  // getNotifications() lists them whether or not one exists now. Only the report needs an address.
  // A browser with no Push API has a registration but no pushManager, so the property itself is the thing to guard.
  let subscription;
  try { subscription = await registration.pushManager.getSubscription(); } catch { subscription = undefined; }
  const send = async (result) => {
    if (!subscription) return false;
    try {
      const allowed = silent === undefined ? silentPushAllowed(navigator.userAgent, navigator.maxTouchPoints) : silent;
      const res = await api(`${base}v1/push/report`, { via: 'page', endpoint: subscription.endpoint, before: result.before, after: result.after, closed: result.closed ?? 0, outcome: result.outcome, silent: allowed }, 'POST');
      return !!res && res.ok;
    } catch {
      return false;
    }
  };
  // Only a sweep that asked `close()` to remove something, or one that found it could not ask, measures anything. The
  // page keeps that one report until a sweep can make it. A sweep with nothing to close still looked, and it says so
  // once, which is what tells the inbox this page ran the sweep at all. A report the inbox refused, such as behind a
  // PIN, counts as sent for neither, so the next sweep tries again.
  const worth = (result) => result.outcome === 'no-api' || result.outcome === 'threw' || (result.before > 0 && (result.closed ?? 0) > 0);
  const looked = (result) => (result.closed ?? 0) === 0 && (result.outcome === 'empty' || result.outcome === 'idle');
  const finish = async (result) => {
    say(result);
    const measured = worth(result);
    // A sweep that measured close() cannot also be the one that only announces, so one request is all it takes.
    const sent = measured ? report : announce && looked(result);
    const took = sent ? await send(result) : false;
    return { ...result, reported: measured && took, announced: took };
  };
  if (typeof registration.getNotifications !== 'function') return finish({ before: 0, after: 0, outcome: 'no-api' });
  let listed;
  try {
    listed = await registration.getNotifications();
  } catch {
    return finish({ before: 0, after: 0, outcome: 'threw' });
  }
  const stale = staleNotices(listed, waiting, known);
  for (const notice of stale) {
    try { await notice.close(); } catch { /* a browser that refuses one notice still gets the rest */ }
  }
  // The measurement is which of the closed notices the next listing no longer has, by tag. A card that arrives while
  // the sweep runs adds a notice, so counting the list alone would read a working close() as a broken one.
  let after = listed.length - stale.length;
  let gone;
  try {
    const still = await registration.getNotifications();
    after = still.length;
    gone = stale.filter((notice) => !still.some((other) => other.tag === notice.tag)).length;
  } catch { /* no second listing: the count is all there is */ }
  return finish({ before: listed.length, after, closed: stale.length, gone, outcome: sweepOutcome({ before: listed.length, after, asked: stale.length, gone }) });
}
