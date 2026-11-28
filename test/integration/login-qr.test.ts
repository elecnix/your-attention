// `your-attention login-url` and `open --link` print a one-time sign-in link, which a terminal can also draw as a QR
// code. This test runs the real command against a real inbox, and spends the code the way a phone would.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Storage } from '../../src/core/storage.ts';
import { runCli, start } from './harness.ts';

/** The long code of a sign-in link, which is the part that signs a device in. */
const CODE = /#signin=([0-9a-f]{32})/;

describe('the sign-in link a terminal prints', () => {
  it('signs one browser in once, and refuses a code past its expiry', async () => {
    const h = await start();
    try {
      const env: NodeJS.ProcessEnv = { ...process.env, YOUR_ATTENTION_HOME: h.home };
      // The environment wins over the files, so a developer's own variables would send these commands elsewhere.
      delete env['YOUR_ATTENTION_URL'];
      delete env['YOUR_ATTENTION_TOKEN'];
      // A pipe gets the link, never the code, and the reason on stderr: a QR code is a credential.
      const piped = await runCli(env, 'login-url', '--qr');
      assert.equal(piped.code, 0, piped.stderr);
      assert.doesNotMatch(piped.stdout, /[▀▄█]/, 'a pipe gets no code');
      assert.match(piped.stderr, /terminal/);
      const link = /^(http\S+)$/m.exec(piped.stdout)?.[1] ?? assert.fail(`no link in ${JSON.stringify(piped.stdout)}`);
      assert.equal(link.startsWith(h.server.url), true, link);
      // The line under the link names when it stops working, from the expiry the inbox gave.
      assert.match(piped.stdout, /stops working at \d\d:\d\d\./);
      const code = CODE.exec(link)?.[1] ?? assert.fail(`no code in ${link}`);

      const login = (c: string) => fetch(`${h.server.url}/v1/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: c }) });
      const first = await login(code);
      assert.equal(first.status, 200);
      const cookie = (first.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
      assert.equal((await fetch(`${h.server.url}/v1/state`, { headers: { cookie } })).status, 200, 'the phone it signs in is the owner');
      assert.equal((await login(code)).status, 401, 'a code works once');

      // A code older than its expiry is refused, though the inbox still holds it: five minutes from the code, as the
      // page's dialog says. This one is aged in the inbox's own store, which is the clock the inbox reads.
      const older = CODE.exec((await runCli(env, 'login-url')).stdout)?.[1] ?? assert.fail('no second code');
      const store = (h.server.inbox as unknown as { store: Storage }).store;
      store.put('meta', `signin:${older}`, { key: `signin:${older}`, expiresAt: Date.now() - 1 });
      const late = await login(older);
      assert.equal(late.status, 401);
      assert.match(((await late.json()) as { error: string }).error, /expired/);
    } finally {
      await h.stop();
    }
  });
});
