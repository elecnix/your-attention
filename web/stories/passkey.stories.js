// A passkey beside the PIN, on the page: the lock screen that offers one, and the panel that enrols and removes them.
import { PasskeyForm, PinUnlock } from '../pin.js';
import { h } from '../env.js';
import { mount } from './render.js';

export default { title: 'Passkeys' };

const DAY = 24 * 60 * 60 * 1000;

/** The two routes these components read, answered from fixtures: the PIN state, and the passkeys enrolled. */
function standInInbox(opts) {
  const answers = {
    'v1/pin': { set: true, passkeys: opts.passkeys.length, salt: 'a'.repeat(32), iterations: 1000, newIterations: 1000, neverAsk: true, lockedUntil: null, triesLeft: 5, unlocked: false, exempt: false },
    'v1/passkeys': { passkeys: opts.passkeys },
  };
  window.fetch = async (url) => {
    const path = String(url).replace(/^.*?(v1\/[^?]*).*$/, '$1');
    return Response.json(answers[path] ?? {});
  };
  try { sessionStorage.clear(); } catch {}
}

export const LockScreen = {
  render: () => {
    standInInbox({ passkeys: [{ id: 'a1b2c3d4e5f60718', label: 'This laptop', origin: 'https://inbox.example', createdAt: Date.now() - 21 * DAY, usedAt: null }] });
    return mount(h(PinUnlock, { onUnlocked: () => {} }));
  },
};

export const Enrolled = {
  render: () => {
    standInInbox({ passkeys: [
      { id: 'a1b2c3d4e5f60718', label: 'This laptop', origin: 'https://inbox.example', createdAt: Date.now() - 21 * DAY, usedAt: Date.now() - 2 * DAY },
      { id: '0011223344556677', label: 'Phone', origin: 'https://inbox.example', createdAt: Date.now() - 3 * DAY, usedAt: null },
    ] });
    return mount(h(PasskeyForm, { onClose: () => {}, host: 'inbox.example' }));
  },
};

export const NoneYet = {
  render: () => {
    standInInbox({ passkeys: [] });
    return mount(h(PasskeyForm, { onClose: () => {}, host: 'inbox.example' }));
  },
};
