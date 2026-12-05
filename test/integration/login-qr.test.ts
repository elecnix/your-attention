// `your-attention login-url` and `open --link` print a one-time sign-in link, which a terminal can also draw as a QR
// code. This test runs the real command against a real inbox, and spends the code the way a phone would.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { Storage } from '../../src/core/storage.ts';
import { runCli, start, until } from './harness.ts';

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

  it('names the address a phone opens, and opens a loopback page on this machine', async (t) => {
    // An inbox that listens on every interface has network addresses to offer. One bound to loopback alone has none, and
    // a machine can carry no network interface at all, as a sandbox often does.
    const h = await start({ host: '::' });
    try {
      const env: NodeJS.ProcessEnv = { ...process.env, YOUR_ATTENTION_HOME: h.home };
      delete env['YOUR_ATTENTION_URL'];
      delete env['YOUR_ATTENTION_TOKEN'];
      const { addresses } = (await (await h.owner('GET', '/v1/addresses')).json()) as { addresses: string[] };
      if (!addresses.length) {
        t.skip('this machine lists no network address for a phone');
        return;
      }
      const printed = await runCli(env, 'login-url');
      const link = /^(http\S+)$/m.exec(printed.stdout)?.[1] ?? assert.fail(`no link in ${JSON.stringify(printed.stdout)}`);
      assert.ok(link.startsWith(`${addresses[0]}/`), `${link} names the first network address, ${addresses[0]}`);
      assert.doesNotMatch(link, /\/\/(localhost|127\.|\[::1\]|0\.0\.0\.0)[:/]/, 'a phone cannot open an address that names this computer');
      // The browser on this machine gets the inbox's loopback address, which is a secure context where the network
      // address is not, and the same inbox answers there.
      if (process.platform === 'win32') return;
      const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-opener-'));
      const opened = path.join(bin, 'opened');
      for (const name of ['xdg-open', 'open']) fs.writeFileSync(path.join(bin, name), `#!/bin/sh\nprintf %s "$1" > ${opened}\n`, { mode: 0o755 });
      await runCli({ ...env, PATH: `${bin}:${process.env['PATH'] ?? ''}` }, 'open');
      const target = await until(() => (fs.existsSync(opened) ? fs.readFileSync(opened, 'utf8') : undefined), 5000);
      const openedUrl = new URL(target);
      assert.match(openedUrl.hostname, /^(127\.0\.0\.1|localhost|\[::1\])$/, `${target} is a loopback address, which a browser treats as a secure context`);
      assert.equal(openedUrl.port, new URL(h.server.url).port);
      assert.equal(((await (await fetch(`${openedUrl.origin}/v1/info`)).json()) as { id?: string }).id, (await (await fetch(`${h.server.url}/v1/info`)).json()).id);
    } finally {
      await h.stop();
    }
  });
});
