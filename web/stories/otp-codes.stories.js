// The one-time codes dialog, on a stand-in hosted inbox: the keys it stores as wraps, the sessions allowed to ask, the
// devices that hold each wrap, and this browser as one of them.
import { h } from '../env.js';
import { OneTimeCodesLink } from '../components.js';
import { mount } from './render.js';

export default { title: 'One-time codes' };

const DAY = 24 * 60 * 60 * 1000;
const DEVICE = 'a1b2c3d4e5f60718';

const KEYS = {
  mode: 'device',
  holder: 'the hosted inbox, sealed to your devices, which it cannot open: a code needs one of them online',
  keys: [
    { label: 'npm', allow: ['release-session'], enrolledAt: Date.now() - 30 * DAY, lastIssuedAt: Date.now() - DAY, wraps: [DEVICE] },
    { label: 'pypi', allow: [], enrolledAt: Date.now() - 90 * DAY, legacy: true },
  ],
};

const DEVICES = {
  devices: [{ id: DEVICE, name: 'this browser on macOS', publicKey: '{}', enrolledAt: Date.now() - 30 * DAY, keys: ['npm'] }],
};

/** The two routes these components read, answered from fixtures. */
function standInInbox() {
  window.fetch = async (url, init) => {
    if (init && init.method) return Response.json({ ok: true });
    const path = String(url).replace(/^.*?(v1\/[^?]*).*$/, '$1');
    return Response.json(path === 'v1/otp/keys' ? KEYS : path === 'v1/otp/devices' ? DEVICES : {});
  };
}

export const SealedToThisBrowser = {
  render: () => {
    standInInbox();
    return mount(h(OneTimeCodesLink, { startOpen: true, device: DEVICE }));
  },
};

export const NoDeviceYet = {
  render: () => {
    standInInbox();
    return mount(h(OneTimeCodesLink, { startOpen: true, device: null }));
  },
};
