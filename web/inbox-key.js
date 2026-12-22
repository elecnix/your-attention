// The key of a sealed hosted inbox (#510). One key per inbox, 32 random bytes as 43 characters of base64url, which every
// client of the inbox holds and the inbox never stores. The address carries it after the #, as `#k=<key>`, so a browser
// never sends it to a server: it leaves the browser only in the body of POST /new, POST /v1/key and POST /v1/key/open, and sealed to a
// session's public key when the page approves a pairing. Nothing here logs it or puts it in a path or a query.
// Every function takes its inputs as arguments, so a unit test runs them without a browser.

// 43 characters of base64url carry 258 bits, and 32 bytes fill 256 of them: the last character's two low bits are zero,
// so only every fourth letter of the alphabet may end a key. The inbox refuses any other ending, so the page does too.
const KEY = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
const PARAM = /(^#|&)k=([^&]*)/;

/** Bytes as base64url without padding. The passkey calls of web/pin.js use it too. */
export function b64url(buffer) {
  let bin = '';
  for (const b of new Uint8Array(buffer)) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** A new inbox key: 32 random bytes, as 43 characters of base64url. */
export const newKey = (random = (n) => crypto.getRandomValues(new Uint8Array(n))) => b64url(random(32));

/** Whether `text` is an inbox key: 32 bytes as canonical base64url, without padding. */
export const isKey = (text) => KEY.test(String(text));

/** The key in the part of an address after the #, or null when it has none of the right shape. */
export function keyInHash(hash) {
  const m = PARAM.exec(String(hash || ''));
  return m && isKey(m[2]) ? m[2] : null;
}

/** Whether the part of an address after the # has a `k` at all, of any shape. */
export const hasKeyParam = (hash) => PARAM.test(String(hash || ''));

/** The part of an address after the #, without the key and with every other parameter as it was. */
export function hashWithoutKey(hash) {
  const rest = String(hash || '').replace(/^#/, '').split('&').filter((p) => p && !p.startsWith('k='));
  return rest.length ? `#${rest.join('&')}` : '';
}

/** The address with the key after its #, beside any other parameter it has there already, and in place of any `k` it
 * had, so the address holds one key. With no key, the address as it is. */
export function addressWithKey(address, key) {
  if (!key) return address;
  const at = address.indexOf('#');
  const rest = at < 0 ? '' : hashWithoutKey(address.slice(at));
  return `${at < 0 ? address : address.slice(0, at)}${rest ? `${rest}&` : '#'}k=${key}`;
}

/** This browser's copy of the key of the inbox at `base`. The hosted service serves every inbox on one origin, so the
 * storage key names the inbox's own address, as the unlock token's does. `set` is true only when the key reads back. */
export function keyStore(storage, base) {
  const name = `ya-key:${base}`;
  const get = () => { try { const k = storage.getItem(name); return k && KEY.test(k) ? k : null; } catch { return null; } };
  return {
    get,
    set(key) { if (typeof key !== 'string' || !KEY.test(key)) return false; try { storage.setItem(name, key); } catch { return false; } return get() === key; },
  };
}

/**
 * Open and seal the inbox at `base` with a key. `open` answers `open`, `wrong` for a key that is not this inbox's,
 * `signed-out` when the browser needs to sign in first, `none` with no key, or `failed`. Requests that meet the lock at
 * the same moment share one open.
 */
export function inboxOpener(fetchFn, base) {
  const pending = new Map();
  const post = (path, key) => fetchFn(`${base}v1/${path}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-your-attention': '1' }, body: JSON.stringify({ key }) })
    .then((r) => r.status, () => 0);
  const read = (s) => (s >= 200 && s < 300 ? 'open' : s === 403 ? 'wrong' : s === 401 ? 'signed-out' : 'failed');
  const open = (key) => {
    if (!key) return Promise.resolve('none');
    if (!pending.has(key)) pending.set(key, post('key/open', key).then(read).finally(() => pending.delete(key)));
    return pending.get(key);
  };
  // An inbox another client sealed first answers 409, and the same key then opens it.
  const seal = (key) => post('key', key).then((s) => (s === 409 ? open(key) : s >= 200 && s < 300 ? 'open' : 'failed'));
  return { open, seal };
}

/** True when the response is the lock of #510: 428 with `{"need":"key"}`. */
async function asksForKey(res) {
  if (res.status !== 428) return false;
  try { return (await res.clone().json()).need === 'key'; } catch { return false; }
}

/**
 * Send a request to the inbox, and when it answers that it is locked, open it with this browser's key and send the
 * request once more. With no key, or a key that does not open it, the 428 goes back to the caller.
 */
export async function retryLocked(fetchFn, opener, key, input, init) {
  const again = input instanceof Request ? input.clone() : input;
  const res = await fetchFn(input, init);
  if (!(await asksForKey(res))) return res;
  if ((await opener.open(key())) !== 'open') return res;
  return fetchFn(again, init);
}
