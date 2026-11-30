// The one-time codes dialog, on a stand-in hosted inbox: every key is sealed under the opening secret the person's
// clients keep, and this browser either keeps a copy of it or asks for one.
import { h } from '../env.js';
import { OneTimeCodesLink } from '../components.js';
import { mount } from './render.js';

export default { title: 'One-time codes' };

const DAY = 24 * 60 * 60 * 1000;
const KEK = 'a'.repeat(63) + 'b';

const KEYS = {
  mode: 'sealed',
  holder: 'the hosted inbox, sealed under the opening secret your paired clients hold, which it reads for one code and never keeps',
  keys: [
    { label: 'npm', allow: ['release-session'], enrolledAt: Date.now() - 30 * DAY, lastIssuedAt: Date.now() - DAY },
    { label: 'pypi', allow: [], enrolledAt: Date.now() - 90 * DAY, legacy: true },
  ],
};

/** The routes this component reads, answered from fixtures. */
function standInInbox() {
  window.fetch = async (url, init) => {
    if (init && init.method) return Response.json({ ok: true });
    const path = String(url).replace(/^.*?(v1\/[^?]*).*$/, '$1');
    return Response.json(path === 'v1/otp/keys' ? KEYS : {});
  };
}

export const SecretHeldHere = {
  render: () => {
    standInInbox();
    return mount(h(OneTimeCodesLink, { startOpen: true, holds: KEK }));
  },
};

export const SecretWantedHere = {
  render: () => {
    standInInbox();
    return mount(h(OneTimeCodesLink, { startOpen: true, holds: null }));
  },
};
