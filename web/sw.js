// The service worker of the inbox page. It shows a notification when the inbox pushes a new card, closes the notices of
// cards the person has since answered when the inbox pushes a close, and opens that card when the person taps the notice.
// It caches nothing and takes over no request, so the page always comes from the inbox.
// The page registers it from its own path, so its scope is the inbox's address, such as /i/<inbox id>/ on a relay.

const HEADING = 'A card is waiting for you';
// The tag of one card's notice, which the page reads back when it sweeps and the inbox's close names. WebKit ignores a
// tag's replacement, so a sweep must close the notice itself; the tag is what tells the notices apart.
const NOTICE_TAG = 'card:';

/** The push message, or null when it is not one. The card's id and title are encrypted, so only this browser reads them. */
function readPush(event) {
  try {
    const message = event.data && event.data.json();
    if (message && typeof message === 'object') return message;
  } catch {
    // An unreadable message still gets a notification: a browser needs one for each push.
  }
  return null;
}

const cardOf = (tag) => (typeof tag === 'string' && tag.startsWith(NOTICE_TAG) ? tag.slice(NOTICE_TAG.length) : '');

self.addEventListener('push', (event) => {
  const message = readPush(event);
  // A close names the cards whose notices have gone, and shows nothing: the phone it wakes has nothing new to say. A
  // browser counts a push that shows no notification against the worker, which is why the inbox sends this only to a
  // device whose page reported that close() works there.
  if (message && Array.isArray(message.close)) {
    event.waitUntil(closeNotices(message.close.map(String)));
    return;
  }
  const options = { icon: new URL('icon-192.png', self.registration.scope).href };
  if (message && typeof message.id === 'string' && typeof message.title === 'string') {
    Object.assign(options, { body: message.title, tag: `${NOTICE_TAG}${message.id}`, data: { id: message.id } });
  }
  event.waitUntil(self.registration.showNotification(HEADING, options));
});

// One report for each outcome this worker sees, so an inbox's log learns whether close() works on this phone without a
// message for every answer. A report that fails, such as behind a PIN the page holds the unlock of, costs nothing.
const reported = new Set();

/** Closes the notices of the cards in `ids`, counts what the browser did, and tells the inbox once. */
async function closeNotices(ids) {
  let listed;
  try {
    listed = await self.registration.getNotifications();
  } catch {
    return;
  }
  const wanted = new Set(ids);
  const asked = listed.filter((notice) => wanted.has(cardOf(notice.tag))).map((notice) => notice.tag);
  for (const notice of listed) {
    if (!wanted.has(cardOf(notice.tag))) continue;
    try { await notice.close(); } catch { /* a browser that refuses one notice still gets the rest */ }
  }
  // The measurement is which of the closed notices the next listing no longer has, by tag: a card that arrives while
  // this runs adds a notice, so the length of the list alone would read a working close() as a broken one.
  let after = listed.length - asked.length;
  let gone;
  try {
    const still = await self.registration.getNotifications();
    after = still.length;
    gone = asked.filter((tag) => !still.some((other) => other.tag === tag)).length;
  } catch { /* no second listing: the count is all there is */ }
  const outcome = listed.length === 0 ? 'empty'
    : asked.length === 0 ? 'idle'
    : gone === undefined ? (after < listed.length ? 'closed' : 'kept')
    : gone >= asked.length ? 'closed'
    : gone === 0 ? 'kept'
    : 'partial';
  if (outcome === 'empty' || outcome === 'idle' || reported.has(outcome)) return;
  reported.add(outcome);
  try {
    const subscription = await self.registration.pushManager.getSubscription();
    await fetch(new URL('v1/push/report', self.registration.scope).href, {
      method: 'POST',
      credentials: 'include',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ via: 'worker', endpoint: subscription ? subscription.endpoint : '', before: listed.length, after, closed: asked.length, gone, outcome }),
    });
  } catch {
    // The page reports the same sweep when it next opens, so a failed report changes nothing.
  }
}

async function openCard(id) {
  const address = new URL(id ? `#card=${encodeURIComponent(id)}` : '', self.registration.scope).href;
  const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  const mine = windows.find((w) => w.url.startsWith(self.registration.scope));
  if (mine) {
    try {
      await mine.focus();
      // A change of the address after the # moves the open page to the card without a reload.
      await mine.navigate(address);
      return;
    } catch {
      // A page that cannot be moved gets a window of its own.
    }
  }
  await self.clients.openWindow(address);
}

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = event.notification.data;
  event.waitUntil(openCard(data && typeof data.id === 'string' ? data.id : ''));
});
