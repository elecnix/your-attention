// Shared by the page and its stories: addresses, storage, presence reports, labels and icons.
import { inboxOpener, keyStore, retryLocked } from './inbox-key.js';
const { React } = window.__OpenUI;
export const h = React.createElement;
// The page may sit under a path, such as /i/<inbox id>/ on the hosted service, so every address is relative to it.
export const BASE = location.pathname.replace(/[^/]*$/, '');
export { CLOSED_LABEL, STATE_LABEL } from './queue.js';
export const J = JSON.stringify;

// This tab's unlock token, from POST /v1/unlock. It lives in session storage, so closing the tab locks the inbox again.
// The hosted service serves every inbox on one origin, so the key carries the inbox's own address.
const UNLOCK_KEY = `ya-unlock:${BASE}`;
export const unlockToken = {
  get() { try { return sessionStorage.getItem(UNLOCK_KEY); } catch { return null; } },
  set(v) { try { sessionStorage.setItem(UNLOCK_KEY, v); } catch {} },
  del() { try { sessionStorage.removeItem(UNLOCK_KEY); } catch {} },
};
// Every call this page makes to its inbox carries the unlock token in a header.
const plainFetch = window.fetch.bind(window);
const inboxUrl = (input) => new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, location.href);
const withUnlockHeader = (input, init) => {
  const token = unlockToken.get();
  const url = inboxUrl(input);
  if (!token || url.origin !== location.origin || !url.pathname.startsWith(`${BASE}v1/`)) return plainFetch(input, init);
  const headers = new Headers((init && init.headers) || (input instanceof Request ? input.headers : undefined));
  headers.set('x-your-attention-unlock', token);
  return plainFetch(input, { ...init, headers });
};
// This browser's copy of the key of a sealed hosted inbox (#510), kept beside the sign-in, and the way the page opens the
// inbox with it. A call that meets the lock, 428, opens the inbox and goes once more, so the person sees no error.
export const inboxKey = keyStore((() => { try { return localStorage; } catch { return null; } })(), BASE);
export const keyOpener = inboxOpener(withUnlockHeader, BASE);
const KEY_ROUTES = new Set([`${BASE}v1/key`, `${BASE}v1/key/open`]);
window.fetch = (input, init) => {
  const url = inboxUrl(input);
  if (url.origin !== location.origin || !url.pathname.startsWith(`${BASE}v1/`) || KEY_ROUTES.has(url.pathname)) return withUnlockHeader(input, init);
  return retryLocked(withUnlockHeader, keyOpener, inboxKey.get, input, init);
};
/** The address of the page socket or event stream, which carry the unlock token in the address: they cannot send headers. */
export const withUnlock = (address) => {
  const token = unlockToken.get();
  return token ? `${address}&unlock=${encodeURIComponent(token)}` : address;
};

export const store = {
  get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
  del(k) { try { localStorage.removeItem(k); } catch {} },
};
export const api = (path, body, method = 'POST') => fetch(path, body === undefined ? {} : { method, headers: { 'content-type': 'application/json', 'x-your-attention': '1' }, body: J(body) });
export const time = (t) => new Date(t).toLocaleTimeString();

// This tab's id for presence reports. Two tabs, or two people, count as two pages.
export const VIEWER = (() => {
  try {
    const id = sessionStorage.getItem('viewer') || `v-${crypto.getRandomValues(new Uint32Array(2)).join('')}`;
    sessionStorage.setItem('viewer', id);
    return id;
  } catch { return `v-${Math.random().toString(36).slice(2)}`; }
})();
let lastReport = 0;
export function report(fields) {
  const now = Date.now();
  if (!('visible' in fields) && !('focus' in fields) && now - lastReport < 20000) return;
  lastReport = now;
  fetch(`${BASE}v1/person/${VIEWER}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-your-attention': '1' }, body: J(fields) }).catch(() => {});
}
document.addEventListener('visibilitychange', () => report({ visible: document.visibilityState === 'visible', active: true }));
for (const ev of ['keydown', 'pointerdown', 'scroll']) window.addEventListener(ev, () => report({ active: true }), { passive: true });

// Browser notifications while the page is open, only after you turn them on. Once this device gets pushes, the service
// worker shows each new card, so the page shows none of its own: one card never notifies twice.
// The hosted service serves every inbox on one origin, so the push flag carries the inbox's own address, as the unlock token does.
export const PUSH_KEY = `notify:push:${BASE}`;
export const notifyOn = () => store.get('notify:on') === true && store.get(PUSH_KEY) !== true && 'Notification' in window && Notification.permission === 'granted';
export function notify(title, body, id) {
  if (!notifyOn()) return;
  // The tag names the card, so a sweep can close this notice once the card no longer waits. A notice that names no card,
  // such as the one focus mode raises, keeps one tag of its own so a second release replaces the first.
  try { new Notification(title, { body, tag: id ? `card:${id}` : 'focus' }); } catch {}
}

export const ICONS = {
  // Lucide's lock: the mark of a sealed inbox.
  lock: ['M5 11h14a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2z', 'M7 11V7a5 5 0 0 1 10 0v4'],
  // Lucide's key: a secret field shows it at its left.
  key: ['m15.5 7.5 2.3 2.3a1 1 0 0 0 1.4 0l2.1-2.1a1 1 0 0 0 0-1.4L19 4', 'm21 2-9.6 9.6', 'M13 15.5a5.5 5.5 0 1 1-11 0a5.5 5.5 0 1 1 11 0'],
  // Lucide's brush-cleaning.
  broom: ['m16 22-1-4', 'M19 13.99a1 1 0 0 0 1-1V12a2 2 0 0 0-2-2h-3a1 1 0 0 1-1-1V4a2 2 0 0 0-4 0v5a1 1 0 0 1-1 1H6a2 2 0 0 0-2 2v.99a1 1 0 0 0 1 1', 'M5 14h14l1.973 6.767A1 1 0 0 1 20 22H4a1 1 0 0 1-.973-1.233z', 'm8 22 1-4'],
  // Lucide's hand: a card that waits for you raises its hand.
  open: ['M18 11V6a2 2 0 0 0-2-2a2 2 0 0 0-2 2', 'M14 10V4a2 2 0 0 0-2-2a2 2 0 0 0-2 2v2', 'M10 10.5V6a2 2 0 0 0-2-2a2 2 0 0 0-2 2v8', 'M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15'],
  // Lucide's arrow-right: the card the person handed to another agent, which has it now. It raises no hand, since it no
  // longer waits on the person.
  moved: ['M5 12h14', 'm12 5 7 7-7 7'],
  // The raised hand, filled, for the card on screen. Lines in the row's color mark the fingers.
  'open-filled': [{ d: 'M6 14V6a2 2 0 0 1 4 0V4a2 2 0 0 1 4 0v2a2 2 0 0 1 4 0v2a2 2 0 0 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15Z', cls: 'fill' },
    { d: 'M10 6.5V10.5', cls: 'gap' }, { d: 'M14 6V10', cls: 'gap' }, { d: 'M18 8V11', cls: 'gap' }],
  circle: ['M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18'],
  // Lucide's focus: the open card's focus mode.
  focus: ['M12 9a3 3 0 1 0 0 6a3 3 0 1 0 0-6', 'M3 7V5a2 2 0 0 1 2-2h2', 'M17 3h2a2 2 0 0 1 2 2v2', 'M21 17v2a2 2 0 0 1-2 2h-2', 'M7 21H5a2 2 0 0 1-2-2v-2'],
  // The open card's actions. Lucide's square-terminal opens the card's session, forward sends a copy of the card, and
  // shuffle, two arrows that cross, moves the card itself to another agent.
  terminal: ['m7 11 2-2-2-2', 'M11 13h4', 'M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z'],
  forward: ['m15 17 5-5-5-5', 'M4 18v-2a4 4 0 0 1 4-4h12'],
  // Lucide's download: Download HTML saves the card's HTML as a file.
  download: ['M12 15V3', 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4', 'm7 10 5 5 5-5'],
  'hand-over': ['m18 14 4 4-4 4', 'm18 2 4 4-4 4', 'M2 18h1.973a4 4 0 0 0 3.3-1.7l5.454-8.6a4 4 0 0 1 3.3-1.7H22', 'M2 6h1.972a4 4 0 0 1 3.6 2.2', 'M22 18h-6.041a4 4 0 0 1-3.3-1.8l-.359-.45'],
  // Lucide's arrow-up and arrow-down: the pair that moves a pinned group up or down the queue.
  'arrow-up': ['M12 19V5', 'm5 12 7-7 7 7'],
  'arrow-down': ['M12 5v14', 'm19 12-7 7-7-7'],
  // Lucide's pin: a tag value pinned to the top of the queue.
  pin: ['M12 17v5', 'M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z'],
  answered: ['M15.2 3a2 2 0 0 1 1.4.6l3.8 3.8a2 2 0 0 1 .6 1.4V19a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z', 'M17 21v-7a1 1 0 0 0-1-1H8a1 1 0 0 0-1 1v7', 'M7 3v4a1 1 0 0 0 1 1h7'],
  delivered: ['M14.5 21.7a.5.5 0 0 0 .9 0l6.5-19a.5.5 0 0 0-.6-.6l-19 6.5a.5.5 0 0 0 0 .9l7.9 3.2a2 2 0 0 1 1.1 1.1z', 'm21.9 2.1-10.9 10.9'],
  read: ['M18 6 7 17l-5-5', 'm22 10-7.5 7.5L13 16'],
  // Lucide's eye-off: the person dismissed the card, and the agent was not told.
  dismissed: ['M9.88 9.88a3 3 0 1 0 4.24 4.24', 'M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68', 'M6.61 6.61A13.526 13.526 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61', 'm2 2 20 20'],
  retracted: ['M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18', 'm15 9-6 6', 'm9 9 6 6'],
  // Lucide's unplug: an answer in the outbox that no session is connected to read.
  'not-connected': ['m19 5 3-3', 'm2 22 3-3', 'M6.3 20.3a2.4 2.4 0 0 0 3.4 0L12 18l-6-6-2.3 2.3a2.4 2.4 0 0 0 0 3.4Z', 'M7.5 13.5 10 11', 'M10.5 16.5 13 14', 'm12 6 6 6 2.3-2.3a2.4 2.4 0 0 0 0-3.4l-2.6-2.6a2.4 2.4 0 0 0-3.4 0Z'],
  // Lucide's brush-cleaning, the broom's own mark: the person cleared an answer that no session read.
  cleared: ['m16 22-1-4', 'M19 13.99a1 1 0 0 0 1-1V12a2 2 0 0 0-2-2h-3a1 1 0 0 1-1-1V4a2 2 0 0 0-4 0v5a1 1 0 0 1-1 1H6a2 2 0 0 0-2 2v.99a1 1 0 0 0 1 1', 'M5 14h14l1.973 6.767A1 1 0 0 1 20 22H4a1 1 0 0 1-.973-1.233z', 'm8 22 1-4'],
  'self-answered': ['M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18', 'm9 12 2 2 4-4'],
  'answered-in-terminal': ['M4 17l6-6-6-6', 'M12 19h8'],
  resolved: ['M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18', 'm9 12 2 2 4-4'],
  // The marker of a link to a card that ended: Lucide's check for answered, undo-2 for taken back, clock for expired.
  'link-answered': ['M20 6 9 17l-5-5'],
  'link-taken-back': ['M9 14 4 9l5-5', 'M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5a5.5 5.5 0 0 1-5.5 5.5H11'],
  'link-expired': ['M12 2a10 10 0 1 0 0 20a10 10 0 1 0 0-20', 'M12 6v6l4 2'],
  // Lucide's file icons, for a file chip by the file's type, and its copy icon.
  file: ['M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z', 'M14 2v4a2 2 0 0 0 2 2h4'],
  'file-code': ['M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z', 'M14 2v4a2 2 0 0 0 2 2h4', 'm10 13-2 2 2 2', 'm14 17 2-2-2-2'],
  'file-image': ['M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z', 'M14 2v4a2 2 0 0 0 2 2h4', 'M10 11a2 2 0 1 0 0 4a2 2 0 1 0 0-4', 'm20 17-1.3-1.3a2.4 2.4 0 0 0-3.4 0L9 22'],
  'file-text': ['M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z', 'M14 2v4a2 2 0 0 0 2 2h4', 'M10 9H8', 'M16 13H8', 'M16 17H8'],
  copy: ['M10 8h10a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H10a2 2 0 0 1-2-2V10a2 2 0 0 1 2-2z', 'M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2'],
  // Lucide's search and x: the queue's search field, and the way to clear it or close a pane.
  search: ['m21 21-4.34-4.34', 'M11 3a8 8 0 1 0 0 16a8 8 0 1 0 0-16'],
  x: ['M18 6 6 18', 'm6 6 12 12'],
  // The top-bar icons that took the place of the queue's foot: Lucide's settings gear, lock and fingerprint.
  settings: ['M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z', 'M12 9a3 3 0 1 0 0 6a3 3 0 1 0 0-6'],
  lock: ['M5 11h14a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2z', 'M7 11V7a5 5 0 0 1 10 0v4'],
  fingerprint: ['M12 10a2 2 0 0 0-2 2c0 1.02-.1 2.51-.26 4', 'M14 13.12c0 2.38 0 6.38-1 8.88', 'M17.29 21.02c.12-.6.43-2.3.5-3.02', 'M2 12a10 10 0 0 1 18-6', 'M2 16h.01', 'M21.8 16c.2-2 .131-5.354 0-6', 'M5 19.5C5.5 18 6 15 6 12a6 6 0 0 1 .34-2', 'M8.65 22c.21-.66.45-1.32.57-2', 'M9 6.8a6 6 0 0 1 9 5.2v2'],
  // Lucide's square-arrow-out-up-right: open an agent's pane.
  'square-arrow-out-up-right': ['M21 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h6', 'm21 3-9 9', 'M15 3h6v6'],
};
export const Icon = ({ name, tip, cls = '', dim = false, color }) => h('span', { className: `ico ${cls} ${dim ? 'dim' : ''}`, style: color ? { color } : undefined, 'data-tip': tip, role: 'img', 'aria-label': tip, tabIndex: 0 },
  h('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true' }, (ICONS[name] || ICONS.circle).map((p) => (typeof p === 'string' ? h('path', { key: p, d: p }) : h('path', { key: p.d, d: p.d, className: p.cls })))));

