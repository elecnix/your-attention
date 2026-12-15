// The person's page and one carrier, both stand-ins around the code under test: the page signs with a software passkey,
// and the carrier holds its own RSA pair and remembers nonces in memory.
import { memoryNonces, type CarrierPins } from '../../src/core/approval-payload.ts';
import { fromB64url, toB64url } from '../../src/core/passkey.ts';
import { newSealKeys } from '../../src/core/sealed.ts';
import { approvalChallenge, carrierKeyId, type PageAssertion } from '../../web/approval-seal.js';
import { seal } from '../../web/sealed.js';
import { FakeAuthenticator, ORIGIN } from './passkey-fixture.ts';

export type AssertOptions = Parameters<FakeAuthenticator['assert']>[2] & { origin?: string };

export const APPROVAL = { card: 'c1', version: 2, index: 0, pane: 'w1:pA', text: 'I authorize this session to push the branch.' };
export const PLACE = { card: 'c1', version: 2, index: 0, pane: 'w1:pA' };

/** What navigator.credentials.get does, answered by a software passkey. */
export const credentialsGet = (auth: FakeAuthenticator, opts: AssertOptions = {}) => async ({ publicKey }: { publicKey: { challenge: Uint8Array; rpId: string } }) => {
  const a = await auth.assert(opts.origin ?? ORIGIN, { challenge: toB64url(publicKey.challenge), rpId: publicKey.rpId }, opts);
  return { id: a.id, response: { clientDataJSON: fromB64url(a.clientDataJSON, 'c').buffer, authenticatorData: fromB64url(a.authenticatorData, 'a').buffer, signature: fromB64url(a.signature, 's').buffer } };
};

/** web/pin.js on a stand-in browser: its inbox answers `answer`, and its passkey is `get`. The browser globals exist
 * only while a function of the page runs, because the unit tests share one process. */
export async function pinPage(get: (o: { publicKey: { challenge: Uint8Array; rpId: string } }) => unknown, answer: (path: string, body: string) => unknown = () => ({})) {
  const stubs: Record<string, unknown> = {
    location: { pathname: '/', href: 'https://inbox.test/', origin: ORIGIN },
    document: { visibilityState: 'hidden', addEventListener: () => {} },
    window: { __OpenUI: { React: { createElement: () => null } }, PublicKeyCredential: true, addEventListener: () => {}, fetch: () => Promise.reject(new Error('unused')) },
    fetch: async (path: string, init: { body: string }) => Response.json(answer(path, init.body)),
    navigator: { credentials: { create: () => null, get } },
  };
  const inBrowser = async <T>(run: () => Promise<T>): Promise<T> => {
    const before = Object.keys(stubs).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
    for (const [name, value] of Object.entries(stubs)) Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
    try {
      return await run();
    } finally {
      for (const [name, descriptor] of before) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else delete (globalThis as unknown as Record<string, unknown>)[name];
      }
    }
  };
  const module = '../../web/pin.js';
  const page = await inBrowser(async () => (await import(module)) as {
    passkeyUnlock: () => Promise<{ status: number; body: { error?: string } }>;
    signApprovalPayload: (payload: string, passkey: { credential: string; rpId: string }) => Promise<PageAssertion>;
    signEnrollment: (bytes: string, passkey: { credential: string; rpId: string }) => Promise<PageAssertion>;
  });
  return {
    passkeyUnlock: () => inBrowser(() => page.passkeyUnlock()),
    signApprovalPayload: (payload: string, passkey: { credential: string; rpId: string }) => inBrowser(() => page.signApprovalPayload(payload, passkey)),
    signEnrollment: (bytes: string, passkey: { credential: string; rpId: string }) => inBrowser(() => page.signEnrollment(bytes, passkey)),
  };
}

/** The page's own signer, asking this software passkey. */
export const signWith = (auth: FakeAuthenticator, opts: AssertOptions = {}) => async (payload: string, passkey: { credential: string; rpId: string }) =>
  (await pinPage(credentialsGet(auth, opts))).signApprovalPayload(payload, passkey);

export async function setup(kind: 'ec' | 'rsa' = 'ec') {
  const auth = await FakeAuthenticator.make(undefined, kind);
  const keys = await newSealKeys();
  const pins: CarrierPins = {
    privateKey: keys.privateKey,
    publicKey: keys.publicKey,
    passkey: { credential: toB64url(auth.id), origin: ORIGIN, rpId: 'inbox.test', ...(await auth.pinned()) },
  };
  const clock = { at: 1_000_000 };
  const now = () => clock.at;
  const nonces = memoryNonces(now);
  const passkey = { credential: pins.passkey.credential, rpId: pins.passkey.rpId };

  /** Sign bytes of the test's choosing and seal them to this carrier, as a page that wrote other bytes would. */
  const envelope = async (payload: string, opts: AssertOptions & { drop?: string } = {}) => {
    const challenge = await approvalChallenge(payload);
    const a = await auth.assert(opts.origin ?? ORIGIN, { challenge: toB64url(challenge), rpId: passkey.rpId }, opts);
    const body: Record<string, unknown> = { payload, ...a };
    if (opts.drop) delete body[opts.drop];
    return seal(keys.publicKey, JSON.stringify(body));
  };

  return { auth, keys, pins, passkey, clock, now, nonces, envelope, carrier: await carrierKeyId(keys.publicKey) };
}
