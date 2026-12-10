// A sealed hosted inbox on the page (#510, #512): the key the address carries after the #, the screen of a browser that
// has no key, the mark in the bar, and the one notice that says the saved address is the only way back in.
import { BASE, Icon, h, inboxKey, keyOpener, store } from './env.js';
import { addressWithKey, hasKeyParam, hashWithoutKey, keyInHash } from './inbox-key.js';
import { copyText } from './copy.js';
import { seal } from './sealed.js';

const { React } = window.__OpenUI;

/** The JSON a route of the inbox answers, or null for a failed request, a refusal or a body that is not JSON, so no
 * caller rejects: the page's connection goes on whatever the inbox answered. */
const readJson = (path) => fetch(`${BASE}${path}`).then((r) => (r.ok ? r.json() : null)).catch(() => null);

/** The inbox's address, with this browser's key after the # when it holds one. */
export const keyedAddress = (address = location.origin + location.pathname) => addressWithKey(address, inboxKey.get());

/** Keep this browser's key after the # of the address bar, so a bookmark made from it holds the key. A browser that holds
 * the key and opens the address without it puts the key back. The key alone opens nothing without a sign-in. */
export function keepKeyInAddress() {
  const key = inboxKey.get();
  if (!key || keyInHash(location.hash) === key) return;
  history.replaceState(history.state, '', location.pathname + location.search + addressWithKey(hashWithoutKey(location.hash), key));
}

/** Whether the inbox holds no card yet, as the state reads it. Only such an inbox gets sealed from an address: an
 * inbox with cards moves to a key through its own button (#514), never by itself. */
const holdsNoCard = () => readJson('v1/state').then((st) => !!st && Array.isArray(st.cards) && st.cards.length === 0);

/**
 * Open the inbox with the key, before the page reads anything that needs content. A key in the address seals an inbox
 * that is not sealed yet and holds no card, which is how a new inbox gets its key, and opens one that is sealed. It
 * replaces the stored key only once the inbox accepted it. Without a key in the address, the stored one opens it, and
 * the address gets the key back.
 * Answers `{ sealed, result }`, where `result` is what the open answered, `cut-short` for a `k` in the address that is not
 * a whole key, or `plain` for an inbox that is not sealed.
 */
export async function settleKey() {
  const fromAddress = keyInHash(location.hash);
  // A `k` that is not a whole key, from an address cut short, is never stored or sent, and the sealed screen says so.
  const cutShort = !fromAddress && hasKeyParam(location.hash);
  const info = await readJson('v1/info');
  if (!info || typeof info.sealed !== 'boolean') return { sealed: false, result: 'plain' };
  if (!info.sealed && !fromAddress) return { sealed: false, result: 'plain' };
  if (!info.sealed && !(await holdsNoCard())) return { sealed: false, result: 'plain' };
  if (fromAddress) {
    const result = info.sealed ? await keyOpener.open(fromAddress) : await keyOpener.seal(fromAddress);
    if (result === 'open') {
      inboxKey.set(fromAddress);
      return { sealed: true, result };
    }
    // A key the inbox refused leaves the stored one in place, which may still open it.
    if (result !== 'wrong' || !inboxKey.get()) return { sealed: info.sealed, result };
  }
  const result = await keyOpener.open(inboxKey.get());
  if (result === 'open') keepKeyInAddress();
  return { sealed: true, result: result === 'none' && cutShort ? 'cut-short' : result };
}

/** The screen of a browser that is signed in to a sealed inbox and has no key that opens it. It shows nothing that
 * needs the inbox's content. The full address, pasted here or opened from a bookmark or a QR code, opens it. */
export function SealedInbox({ why, onOpened }) {
  const [text, setText] = React.useState('');
  const [error, setError] = React.useState(null);
  const [busy, setBusy] = React.useState(false);
  const submit = (e) => {
    e.preventDefault();
    const hash = text.indexOf('#') < 0 ? '' : text.slice(text.indexOf('#')).trim();
    const key = keyInHash(hash);
    if (!key) {
      setError(hasKeyParam(hash)
        ? 'The key in that address is not whole: it should be 43 characters after #k=. Copy the address again from where you saved it.'
        : 'That address has no key. The full address ends with #k= and 43 more characters.');
      return;
    }
    setBusy(true);
    setError(null);
    keyOpener.open(key).then((result) => {
      if (result === 'open') { inboxKey.set(key); onOpened(); return; }
      setError(result === 'wrong' ? 'That key does not open this inbox. Check that the address is this inbox\'s own.' : 'The inbox did not answer. Try again.');
    }).finally(() => setBusy(false));
  };
  return h('div', { className: 'signin sealed-screen' },
    h('h2', null, h(Icon, { name: 'lock', tip: 'Sealed' }), ' This inbox is sealed'),
    h('p', null, why === 'wrong'
      ? 'The key this browser keeps does not open this inbox. The inbox stores your cards encrypted, and only the key in its full address opens them.'
      : why === 'cut-short'
      ? 'The key in this address is not whole: it should be 43 characters after #k=. The inbox stores your cards encrypted, and only the whole key opens them.'
      : 'The inbox stores your cards encrypted, and this browser has no key to open them. The key is the part of the inbox\'s full address after #k=.'),
    h('p', null, 'On a device that has the inbox open, tap the phone button at the top and scan its QR code, or open your saved address here. You can also paste the full address below.'),
    h('p', { className: 'muted where-key' }, 'To find the full address, run ', h('code', null, 'your-attention login-url --with-key'), ' in a terminal on a machine that has the key, or copy it from the address bar of a browser that has this inbox open.'),
    h('form', { className: 'code-signin', onSubmit: submit },
      h('label', { htmlFor: 'sealed-address' }, 'Full address of this inbox'),
      h('div', { className: 'code-signin-row' },
        h('input', { id: 'sealed-address', value: text, onChange: (e) => setText(e.target.value), autoComplete: 'off', autoCapitalize: 'off', autoCorrect: 'off', spellCheck: false, placeholder: `${location.origin}${location.pathname}#k=…` }),
        h('button', { type: 'submit', className: 'btn primary', disabled: busy }, 'Open')),
      error && h('p', { className: 'note warn', role: 'alert' }, error)));
}

/** The mark in the bar of a sealed inbox. */
export const SealedMark = () => h(Icon, { name: 'lock', cls: 'sealed-mark', tip: 'Sealed: this inbox stores your cards encrypted, under a key that your devices hold and the inbox does not keep.' });

const SAVED = `ya-key-saved:${BASE}`;

/** The notice that says, once, that the saved address is the only way back in, with the address to save. */
export function SaveAddress() {
  const [saved, setSaved] = React.useState(() => store.get(SAVED) === true);
  const [copied, setCopied] = React.useState(false);
  if (saved || !inboxKey.get()) return null;
  const address = keyedAddress();
  return h('section', { className: 'usage-notice save-address', 'aria-label': 'Save the address of this inbox' },
    h('p', null, 'Save this address. The part after #k= is the key to this inbox, and the inbox does not keep it. This address is the only way back in: nobody can recover this inbox without it, not even the people who run this service. Bookmark it, or keep it in your password manager.'),
    h('p', { className: 'qr-address' }, address),
    h('div', { className: 'usage-actions' },
      h('button', { type: 'button', className: 'btn primary', onClick: () => copyText(address).then(setCopied) }, copied ? 'Copied the address' : 'Copy the address'),
      h('button', { type: 'button', className: 'btn', onClick: () => { store.set(SAVED, true); setSaved(true); } }, 'I saved it')));
}

/**
 * The inbox key sealed to the session that asks to pair, for the body of the approval of its pairing card: `{ key }`, or
 * nothing when the answer is not an approval, the browser holds no key, or the session sent no public key. The page
 * reads the public key from the whole card, which is the one place the inbox gives it.
 */
export async function pairingKey(card, values) {
  if (!card || card.kind !== 'system' || !String(card.id).startsWith('pair-')) return {};
  if ([values && values.choice].flat()[0] !== 'approve') return {};
  const key = inboxKey.get();
  if (!key) return {};
  const whole = card.publicKey ? card : await readJson(`v1/cards/${encodeURIComponent(card.id)}`).then((d) => d && d.card);
  if (!whole || !whole.publicKey) return {};
  return { key: await seal(whole.publicKey, key) };
}

/** On the socket's `{"type":"locked"}` frame: the inbox woke without its key and keeps the socket, so the page opens it.
 * The answer is what the open answered. */
export const openLocked = () => keyOpener.open(inboxKey.get());

/** After a stream or socket of the inbox closes: read GET /v1/info, and open a sealed inbox that says it is locked. */
export async function reopenIfLocked() {
  const info = await readJson('v1/info');
  if (info && info.sealed === true && info.locked === true) await keyOpener.open(inboxKey.get());
}
