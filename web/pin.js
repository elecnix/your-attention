// The PIN of the inbox, on the page: the screen that unlocks a new tab, the
// prompt that offers to set a PIN, the forms that change it and enrol a passkey, and the request that locks the tab.
import { BASE, J, h, unlockToken } from './env.js';
import { newPinKey, pinKey } from './pin-key.js';
import { b64url } from './inbox-key.js';
import { approvalChallenge, checkOwnPasskey, enrollChallenge, signApproval } from './approval-seal.js';

const { React } = window.__OpenUI;

const send = (method, path, body) => fetch(BASE + path, { method, headers: { 'content-type': 'application/json', 'x-your-attention': '1' }, body: J(body) })
  .then(async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) }));
// The PIN never leaves the page. It derives a key with the salt and iterations of GET /v1/pin, and sends the key.
// A connection the inbox has held idle gets closed, and a request the browser had already sent on it can come back as a
// reset. This is a GET, so a second ask costs nothing and a lock screen still learns that it is locked and for how long.
const once = (fn) => fn().catch(() => fn());
const pinState = () => once(() => fetch(`${BASE}v1/pin`).then((r) => (r.ok ? r.json() : Promise.reject(new Error(`the inbox answered ${r.status}`)))));
const currentKey = async (pin, onProgress) => { const s = await pinState(); return pinKey(pin, s.salt, s.iterations, onProgress); };
// A page without Web Crypto, such as a phone at the plain-HTTP address of your own inbox, derives the key in seconds, and says how far it got.
const progressText = (fraction) => (fraction === null ? null : `Checking the PIN on this device: ${Math.floor(fraction * 100)}%`);

// ---- Passkeys ----
// A passkey is a WebAuthn credential: the private key stays in the authenticator, and the browser offers it only on the
// origin it was made for. It opens the same tab the PIN opens, and the PIN stays as the fallback.
const PASSKEYS = (() => { try { return !!(window.PublicKeyCredential && navigator.credentials && navigator.credentials.create && navigator.credentials.get); } catch { return false; } })();
// WebAuthn binds a credential to a domain, and an RP ID is never an IP literal, so a browser at an IP address has the
// API and can enrol nothing. The inbox refuses that origin too, which keeps the two answers the same.
const IP_HOST = /^(\d{1,3}(\.\d{1,3}){3}|\[.*\])$/;
const rpIdHost = (host) => !!host && !IP_HOST.test(host);

const unb64url = (text) => Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4)), (c) => c.charCodeAt(0));
const cancelled = (e) => e && (e.name === 'NotAllowedError' || e.name === 'AbortError');

// The one place this page asks a passkey to sign. Each use has its own challenge form, so a signature made for one is
// none for the other: SPEC.md, "Passkey signing uses".
const askPasskey = (challenge, { rpId, timeout, userVerification, allowCredentials, signal }) => navigator.credentials.get({ signal, publicKey: {
  challenge, rpId, timeout, userVerification,
  allowCredentials: allowCredentials.map((c) => ({ type: 'public-key', id: unb64url(c.id), transports: c.transports })),
} });

/** The signature of a sealed approval, over a challenge made here from the payload bytes, never one the inbox sent. */
export const signApprovalPayload = async (payload, { credential, rpId, transports, signal }) => askPasskey(await approvalChallenge(payload), {
  signal, rpId, timeout: 60_000, userVerification: 'required', allowCredentials: [{ id: credential, transports }],
});

// The carrier of each card version the person approved something on, asked for at the toggle: a browser lets a page open
// the passkey prompt only soon after a click, so the click on Send answer waits for no request.
const carrierReads = new Map();
const carrierOf = (card) => {
  const key = `${card.id}:${card.version}`;
  if (!carrierReads.has(key)) {
    const asked = fetch(`${BASE}v1/cards/${encodeURIComponent(card.id)}/carrier`).then((r) => (r.ok ? r.json() : Promise.reject(new Error(`the inbox answered ${r.status}`)))).then((d) => d.carrier);
    asked.catch(() => carrierReads.delete(key));
    carrierReads.set(key, asked);
  }
  return carrierReads.get(key);
};
/** Read the carrier of a card ahead of the click that sends the answer. */
export const readCarrier = (card) => { carrierOf(card).catch(() => {}); };

/** What an answer sends beside its values for the approvals a carrier types: `{sealed}`, one signed entry for each, or
 * nothing when the inbox types them itself. `values` are the ones the answer sends, so what the passkey signs is what the
 * answer records. It throws a sentence when a signature could not be made, and then nothing was sent. `signal` withdraws the prompt. */
export async function signApprovals(card, values, results = [], signal) {
  const on = (card.approvals || []).flatMap((a, index) => {
    const value = values[`approval_${index}`];
    const r = results[index];
    return value && !(r && (r.sentAt || r.sendingAt)) ? [{ card: card.id, version: card.version, index, pane: a.pane, text: value === true ? a.text : value }] : [];
  });
  if (!on.length) return {};
  const carrier = await carrierOf(card).catch((e) => { throw new Error(`the page could not read which machine types the approval: ${e.message || e}`); });
  // The next answer to this card reads the carrier again, which may have paired or pinned a passkey since.
  carrierReads.delete(`${card.id}:${card.version}`);
  if (!carrier) return {};
  if (!PASSKEYS || !rpIdHost(location.hostname)) throw new Error(`${carrier.name} types only what your passkey signs, and this page cannot use one. Open the inbox at its https address`);
  if (!carrier.passkey) throw new Error(`${carrier.name} has pinned no passkey. Send it one from the Passkeys panel, then run its trust command`);
  const { credential, rpId = location.hostname, origin = location.origin, transports = [] } = carrier.passkey;
  if (origin !== location.origin) throw new Error(`${carrier.name} types only what the passkey of ${origin} signs. Open the inbox there, or send it a passkey of this address from the Passkeys panel`);
  const sealed = {};
  for (const approval of on) {
    try {
      sealed[approval.index] = { spawner: carrier.spawner, ...await signApproval(approval, { carrierKey: carrier.carrierKey, passkey: { credential, rpId, transports, signal } }, { sign: signApprovalPayload }) };
    } catch (e) {
      throw new Error(cancelled(e) ? 'the passkey was cancelled or timed out, so nothing was approved' : `the passkey could not sign the approval: ${(e && e.message) || 'the prompt failed'}`);
    }
  }
  return { sealed };
}

/** The proof that this person's passkey holds the key a carrier is about to pin, over its own challenge form. */
export const signEnrollment = async (bytes, { credential, rpId, transports }) => askPasskey(await enrollChallenge(bytes), {
  rpId, timeout: 60_000, userVerification: 'required', allowCredentials: [{ id: credential, transports }],
});

/** Open a locked tab with a passkey of this origin. The assertion is the authenticator's answer to a one-time
 * challenge, and the inbox hands back the same unlock token it hands a typed PIN. */
export async function passkeyUnlock() {
  const options = await send('POST', 'v1/unlock/passkey/options', {});
  if (options.status !== 200) return options;
  const o = options.body;
  let assertion;
  // A sign-in challenge is 32 random bytes. Anything else could be another use's, such as an approval's.
  const challenge = unb64url(o.challenge);
  if (challenge.length !== 32) return { status: 0, body: { error: 'The inbox asked the passkey to sign something other than a sign-in, so this page refused to sign it. Type the PIN instead.' } };
  try {
    assertion = await askPasskey(challenge, o);
  } catch (e) {
    // A cancelled sheet, a timeout or no matching credential leaves the PIN exactly as it was.
    return { status: 0, body: { error: cancelled(e) ? 'The passkey was cancelled or timed out. Type the PIN instead.' : `This browser could not use a passkey: ${(e && e.message) || 'the prompt failed'}.` } };
  }
  const r = assertion.response;
  return send('POST', 'v1/unlock/passkey', { id: assertion.id, clientDataJSON: b64url(r.clientDataJSON), authenticatorData: b64url(r.authenticatorData), signature: b64url(r.signature) });
}

/** Enrol a passkey on this browser's authenticator. `current` is the key of the PIN this tab knows, so a locked or
 * stolen tab cannot plant a credential. */
export async function passkeyEnrol(current, label) {
  const options = await send('POST', 'v1/passkeys/options', { current });
  if (options.status !== 200) return options;
  const o = options.body;
  let credential;
  try {
    credential = await navigator.credentials.create({ publicKey: {
      challenge: unb64url(o.challenge), rp: o.rp,
      user: { id: unb64url(o.user.id), name: o.user.name, displayName: o.user.displayName },
      pubKeyCredParams: o.pubKeyCredParams, timeout: o.timeout, attestation: o.attestation,
      authenticatorSelection: o.authenticatorSelection,
      excludeCredentials: o.excludeCredentials.map((c) => ({ type: 'public-key', id: unb64url(c.id), transports: c.transports })),
    } });
  } catch (e) {
    return { status: 0, body: { error: cancelled(e) ? 'The passkey was cancelled or timed out. Nothing changed.' : `This browser could not make a passkey: ${(e && e.message) || 'the prompt failed'}.` } };
  }
  const r = credential.response;
  // The register call proves the same PIN as the options call, so neither half of an enrolment rests on a session alone.
  return send('POST', 'v1/passkeys', { clientDataJSON: b64url(r.clientDataJSON), attestationObject: b64url(r.attestationObject), transports: typeof r.getTransports === 'function' ? r.getTransports() : [], label, current });
}

/** One list of an owner's route, or null when the inbox did not answer with it. */
const ownerList = (route, key) => fetch(`${BASE}v1/${route}`).then((r) => (r.ok ? r.json() : null)).then((d) => (d && d[key]) || null, () => null);

/** The passkeys enrolled at this inbox. */
const passkeyList = () => ownerList('passkeys', 'passkeys');

/** The carriers paired with this inbox: the spawners whose pairing card the person approved with a key. */
const carrierList = () => ownerList('spawners', 'spawners').then((list) => (list || []).filter((s) => s.carrierKey));

// A loopback, private network or .local address means a computer runs the inbox, and its CLI resets the PIN.
const LAPTOP = /^(localhost|127(\.\d{1,3}){3}|\[::1\]|10(\.\d{1,3}){3}|192\.168(\.\d{1,3}){2}|172\.(1[6-9]|2\d|3[01])(\.\d{1,3}){2}|\[f[cd][0-9a-f:]*\]|\[fe80:[0-9a-f:]*\]|[\w-]+\.local)$/i;

const wait = (ms) => {
  const s = Math.max(0, Math.ceil(ms / 1000));
  if (s < 90) return `${s} second${s === 1 ? '' : 's'}`;
  if (s < 5400) return `${Math.ceil(s / 60)} minutes`;
  return `${Math.ceil(s / 3600)} hours`;
};

const pinInput = (props) => h('input', { type: 'password', inputMode: 'numeric', pattern: '[0-9]{4}', maxLength: 4, size: 6, className: 'pin-input', ...props,
  onChange: (e) => props.onChange(e.target.value.replace(/\D/g, '').slice(0, 4)) });

/** The screen of a locked tab. The PIN goes to POST /v1/unlock, and the unlock token stays in this tab's session storage. */
export function PinUnlock({ onUnlocked }) {
  const [pin, setPin] = React.useState('');
  const [error, setError] = React.useState(null);
  const [until, setUntil] = React.useState(null);
  const [now, setNow] = React.useState(Date.now());
  const [busy, setBusy] = React.useState(false);
  // A passkey prompt is its own wait, so a sheet left open holds the passkey button and never the PIN.
  const [passkeyBusy, setPasskeyBusy] = React.useState(false);
  const [progress, setProgress] = React.useState(null);
  // The passkeys this inbox holds, so the button appears only when one could open this tab.
  const [passkeys, setPasskeys] = React.useState(0);
  React.useEffect(() => {
    // The lock state and the passkeys in one ask, which happens once more when a connection resets under it.
    pinState().then((s) => { if (s && s.lockedUntil) setUntil(s.lockedUntil); if (s && s.passkeys) setPasskeys(s.passkeys); }, () => {});
  }, []);
  React.useEffect(() => {
    if (!until) return undefined;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [until]);
  const locked = until && until > now;
  const submit = async (e) => {
    e.preventDefault();
    if (pin.length !== 4 || locked || busy) return;
    setBusy(true);
    const r = await currentKey(pin, setProgress).then((key) => send('POST', 'v1/unlock', { key })).catch(() => ({ status: 0, body: { error: 'The inbox did not answer.' } }));
    setBusy(false);
    setProgress(null);
    setPin('');
    if (r.status === 200 && r.body.unlock) { unlockToken.set(r.body.unlock); onUnlocked(); return; }
    if (r.status === 429 && r.body.lockedUntil) { setUntil(r.body.lockedUntil); setNow(Date.now()); setError(null); return; }
    setError(r.status === 401 ? `Wrong PIN. ${r.body.triesLeft} ${r.body.triesLeft === 1 ? 'try' : 'tries'} left before a wait.` : r.body.error || 'The inbox refused the PIN.');
  };
  const usePasskey = async () => {
    if (passkeyBusy) return;
    setPasskeyBusy(true);
    setError(null);
    const r = await passkeyUnlock().catch(() => ({ status: 0, body: { error: 'The inbox did not answer.' } }));
    setPasskeyBusy(false);
    if (r.status === 200 && r.body.unlock) { unlockToken.set(r.body.unlock); onUnlocked(); return; }
    // No passkey at this address: the button goes, and the sentence says to type the PIN.
    if (r.status === 409) setPasskeys(0);
    // A cancelled or failed passkey leaves the form exactly where it was, and the PIN still opens the tab.
    setError(r.body.error || 'The passkey did not open this tab. Type the PIN.');
  };
  return h('form', { className: 'signin pin-unlock', onSubmit: submit },
    h('h2', null, 'Unlock your inbox'),
    h('p', null, 'Type the PIN of this inbox. Each new tab asks for it, and closing the tab locks it again.'),
    PASSKEYS && passkeys > 0 && h('div', { className: 'pin-passkey' },
      h('button', { type: 'button', className: 'btn', onClick: usePasskey, disabled: passkeyBusy }, passkeyBusy ? 'Waiting for the passkey…' : 'Use a passkey'),
      h('span', { className: 'pin-help' }, 'Approve it with your fingerprint or face, on the device that holds it.')),
    h('div', { className: 'pin-row' },
      pinInput({ value: pin, onChange: setPin, autoFocus: true, autoComplete: 'current-password', 'aria-label': 'PIN', disabled: !!locked }),
      h('button', { type: 'submit', className: 'btn primary', disabled: pin.length !== 4 || !!locked || busy }, busy ? 'Checking…' : 'Unlock')),
    locked && h('p', { className: 'pin-error', role: 'status' }, `Too many wrong PINs. Try again in ${wait(until - now)}.`),
    !locked && progress !== null && h('p', { className: 'pin-help', role: 'status' }, progressText(progress)),
    error && h('p', { className: 'pin-error', role: 'alert' }, error),
    h('p', { className: 'pin-help' }, 'Forgot it? ', LAPTOP.test(location.hostname)
      ? h(React.Fragment, null, 'On the computer that runs the inbox, run ', h('code', null, 'your-attention pin reset'), '.')
      : h(React.Fragment, null, 'On a computer paired with this inbox as owner, run ', h('code', null, 'your-attention pin reset'), '.')));
}

/** Set a PIN, or change it with the current one. `offer` adds Skip and Never ask again, for an inbox that has none. */
export function PinForm({ set, offer, onDone, onSkip, onNever, onBusy = () => {}, className = 'usage-notice pin-form' }) {
  const [current, setCurrent] = React.useState('');
  const [pin, setPin] = React.useState('');
  const [again, setAgain] = React.useState('');
  const [error, setError] = React.useState(null);
  const [progress, setProgress] = React.useState(null);
  const submit = async (e) => {
    e.preventDefault();
    if (pin.length !== 4) return setError('A PIN is 4 digits.');
    if (pin !== again) return setError('The two PINs differ.');
    onBusy(true);
    const r = await pinState()
      // Changing the PIN derives two keys, so each one reports half of the progress.
      .then(async (s) => ({
        ...(await newPinKey(pin, s.newIterations, (f) => setProgress(set ? f / 2 : f))),
        ...(set ? { current: await pinKey(current, s.salt, s.iterations, (f) => setProgress(0.5 + f / 2)) } : {}),
      }))
      .then((body) => send('PUT', 'v1/pin', body))
      .catch(() => ({ status: 0, body: { error: 'The inbox did not answer.' } }));
    setProgress(null);
    if (r.status !== 200) { onBusy(false); return setError(r.body.error || 'The inbox refused the PIN.'); }
    if (r.body.unlock) unlockToken.set(r.body.unlock);
    onDone();
  };
  return h('form', { className, 'aria-label': set ? 'Change the PIN' : 'Set a PIN', onSubmit: submit },
    h('p', null, set
      ? 'Change the PIN of this inbox. Every other tab types the new PIN.'
      : 'Protect this inbox with a PIN. Anyone who gets its address or a sign-in link can answer your agents\' cards. With a PIN, each new tab asks for it first.'),
    h('div', { className: 'pin-row' },
      set && h('label', null, 'Current PIN ', pinInput({ value: current, onChange: setCurrent, autoComplete: 'current-password' })),
      h('label', null, 'New PIN ', pinInput({ value: pin, onChange: setPin, autoComplete: 'new-password', autoFocus: !set })),
      h('label', null, 'Again ', pinInput({ value: again, onChange: setAgain, autoComplete: 'new-password' }))),
    error && h('p', { className: 'pin-error', role: 'alert' }, error),
    progress !== null && h('p', { role: 'status' }, progressText(progress)),
    h('div', { className: 'usage-actions' },
      h('button', { type: 'submit', className: 'btn primary' }, set ? 'Change PIN' : 'Set PIN'),
      offer && h('button', { type: 'button', className: 'btn', onClick: onSkip }, 'Skip'),
      offer && h('button', { type: 'button', className: 'btn', onClick: onNever }, 'Never ask again'),
      !offer && h('button', { type: 'button', className: 'btn', onClick: onSkip }, 'Cancel')));
}

/** The passkeys of this inbox: the ones enrolled, and a way to add one on this browser. Adding asks for the current
 * PIN, because a credential outlives the tab it was made on. */
export function PasskeyForm({ onClose, host = location.hostname, className = 'usage-notice pin-form' }) {
  const [current, setCurrent] = React.useState('');
  const [label, setLabel] = React.useState('This browser');
  const [list, setList] = React.useState(null);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState(null);
  const [note, setNote] = React.useState(null);
  const [carriers, setCarriers] = React.useState([]);
  // The passkey this tab last sent to a carrier, with the fingerprint the person compares there.
  const [offer, setOffer] = React.useState(null);
  // A list that did not load says so and ends the reading state, and a list already on screen stays there.
  const load = () => {
    setError(null);
    return passkeyList().then((p) => (p === null
      ? setError('The inbox did not answer with its passkeys. Close this panel and open it again.')
      : setList(p)));
  };
  React.useEffect(() => { load(); carrierList().then(setCarriers); }, []);
  // The passkey signs the record the carrier will pin before this page shows a fingerprint of it, and the carrier gets
  // that signature: SPEC.md, "Enrolling a carrier".
  const sendTo = async (passkey, carrier) => {
    setBusy(true);
    setError(null);
    setNote(null);
    setOffer(null);
    let checked;
    try {
      checked = await checkOwnPasskey(passkey, carrier.carrierKey, { sign: signEnrollment });
    } catch (e) {
      setBusy(false);
      return setError(cancelled(e) ? 'The passkey was cancelled or timed out. Nothing was sent.' : (e && e.message) || 'This page could not check the passkey, so nothing was sent.');
    }
    const r = await send('POST', `v1/spawners/${encodeURIComponent(carrier.id)}/passkey`, { passkey: passkey.id, proof: checked.proof }).catch(() => ({ status: 0, body: { error: 'The inbox did not answer.' } }));
    setBusy(false);
    if (r.status !== 200) return setError(r.body.error || 'The inbox did not send that passkey.');
    setOffer({ name: carrier.name, fingerprint: checked.fingerprint });
  };
  const add = async (e) => {
    e.preventDefault();
    if (current.length !== 4) return setError('Type the current PIN.');
    setBusy(true);
    setError(null);
    setNote(null);
    const key = await currentKey(current).catch(() => null);
    const r = key ? await passkeyEnrol(key, label.trim() || 'Passkey').catch(() => ({ status: 0, body: { error: 'The inbox did not answer.' } })) : { status: 0, body: { error: 'This page could not derive the PIN\'s key.' } };
    setBusy(false);
    setCurrent('');
    if (r.status !== 200) return setError(r.body.error || 'The inbox refused the passkey.');
    setNote(`This browser is a passkey of this inbox. It opens a tab here after your fingerprint or face.`);
    load();
  };
  // Removing one proves the same PIN as adding one, so a stolen cookie neither plants a credential nor strips one.
  const remove = async (id) => {
    if (current.length !== 4) return setError('Type the current PIN to remove a passkey.');
    setBusy(true);
    setError(null);
    setNote(null);
    const key = await currentKey(current).catch(() => null);
    if (!key) { setBusy(false); return setError('This page could not derive the PIN\'s key.'); }
    const r = await send('DELETE', `v1/passkeys/${encodeURIComponent(id)}`, { current: key }).catch(() => ({ status: 0, body: { error: 'The inbox did not answer.' } }));
    setBusy(false);
    setCurrent('');
    if (r.status !== 200) return setError(r.body.error || 'That passkey did not go.');
    setNote('That passkey is gone. Its device types the PIN from now on.');
    load();
  };
  return h('form', { className, 'aria-label': 'Passkeys', onSubmit: add },
    h('p', null, 'A passkey opens a tab of this inbox after your fingerprint or face, on this browser and on the others you enrol. It never replaces the PIN: a lost device types the PIN, or resets it on the computer that runs the inbox.'),
    list === null && !error && h('p', { className: 'muted' }, 'Reading the passkeys…'),
    list && !list.length && h('p', { className: 'pin-help' }, 'This inbox holds no passkey yet.'),
    list && list.length > 0 && h('ul', { className: 'passkeys' }, list.map((p) => h('li', { key: p.id, className: 'passkey' },
      h('span', { className: 'passkey-label' }, p.label),
      h('span', { className: 'passkey-facts' }, `${p.origin} · added ${new Date(p.createdAt).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })}${p.usedAt ? ` · last used ${new Date(p.usedAt).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })}` : ' · never used'}`),
      h('button', { type: 'button', className: 'btn', onClick: () => remove(p.id), disabled: busy || current.length !== 4 }, 'Remove'),
      // A browser signs only with a passkey of its own origin.
      PASSKEYS && p.origin === location.origin && carriers.map((c) => h('button', { key: c.id, type: 'button', className: 'btn', onClick: () => sendTo(p, c), disabled: busy || !c.connected },
        c.connected ? `Send to ${c.name}` : `${c.name} is not connected`))))),
    PASSKEYS && carriers.length > 0 && h('p', { className: 'pin-help' }, 'A carrier types an approved sentence on another machine once your passkey signed it. The passkey prompt shows the address of this inbox and not the sentence. It does not protect against a hosted operator who serves changed page code, who can show you one sentence and sign another.'),
    offer && h('p', { className: 'pin-help', role: 'status' }, `Sent to ${offer.name}. In its terminal, run its trust command, and confirm only if it shows the same fingerprint: `,
      h('code', { className: 'carrier-fingerprint' }, offer.fingerprint)),
    h('div', { className: 'pin-row' },
      h('label', null, 'Current PIN ', pinInput({ value: current, onChange: setCurrent, autoComplete: 'current-password' })),
      h('label', null, 'Name ', h('input', { className: 'passkey-name', value: label, maxLength: 60, onChange: (e) => setLabel(e.target.value), 'aria-label': 'Name' }))),
    error && h('p', { className: 'pin-error', role: 'alert' }, error),
    note && h('p', { className: 'pin-help', role: 'status' }, note),
    h('div', { className: 'usage-actions' },
      PASSKEYS && rpIdHost(host)
        ? h('button', { type: 'submit', className: 'btn primary', disabled: busy || current.length !== 4 }, busy ? 'Waiting…' : 'Add a passkey')
        : h('p', { className: 'pin-help' }, PASSKEYS
          ? 'This address is an IP address, and a passkey belongs to a domain. Open the inbox at its name, such as localhost or an https address.'
          : 'This browser has no passkey support. Use a browser with WebAuthn, at localhost or an https address.'),
      h('button', { type: 'button', className: 'btn', onClick: onClose }, 'Close')));
}

/** End this tab's unlock token on the inbox, then forget it. */
export const lockTab = () => send('POST', 'v1/lock', {}).catch(() => null).then(() => unlockToken.del());

/** Tell the inbox "never ask again". */
export const neverAsk = () => send('PUT', 'v1/pin/never-ask', { neverAsk: true });
