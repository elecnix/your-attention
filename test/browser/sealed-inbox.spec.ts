// A sealed hosted inbox on the page (#512): the key the new inbox gets, a reload, a second browser with and without the
// full address, a lock while an answer is half typed, and the approval of a pairing, in dark mode on a laptop and a phone.
// The routes of #510 come from ./sealed-stub.ts, in front of a real inbox.
import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { PIN_ITERATIONS } from '../../src/core/pin.ts';
import { newSealKeys, openSealed } from '../../src/core/sealed.ts';
import type { Sealed } from '../../src/core/types.ts';
import { startInbox, type TestInbox } from './inbox.ts';
import { sealedStub, type SealedStub } from './sealed-stub.ts';

const KEY = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8';
const SIZES = [{ name: 'laptop', viewport: { width: 1280, height: 800 } }, { name: 'phone', viewport: { width: 390, height: 844 } }];

let inbox: TestInbox;
test.beforeEach(async () => { inbox = await startInbox(); });
test.afterEach(async () => { await inbox.close(); });

const stored = (page: Page) => page.evaluate(() => localStorage.getItem(`ya-key:${location.pathname}`));

/** No request the pages made carries the key in its address, and only the two key routes carry it in their body. */
function keyStaysOut(stub: SealedStub, key: string) {
  for (const r of stub.requests) {
    const url = new URL(r.url);
    expect(url.pathname + url.search, r.url).not.toContain(key);
    if (r.body && r.body.includes(key)) expect(url.pathname, `the key went in the body of ${url.pathname}`).toMatch(/\/v1\/key(\/open)?$/);
  }
}

async function freshContext(browser: Browser, viewport: { width: number; height: number }): Promise<BrowserContext> {
  return browser.newContext({ viewport, colorScheme: 'dark' });
}

for (const size of SIZES) {
  test.describe(`on a ${size.name}`, () => {
    test.use({ viewport: size.viewport, colorScheme: 'dark' });

    test('a new inbox is sealed with the key the address carries, which stays in the address after the sign-in leaves it', async ({ page }) => {
      const stub = sealedStub();
      await stub.install(page);
      const logs: string[] = [];
      page.on('console', (m) => logs.push(m.text()));
      await page.goto(`${inbox.server.url}/#token=${inbox.server.ownerToken}&k=${KEY}`);
      await page.locator('.bar .pill.on').waitFor();
      expect(stub.keyCalls).toEqual([{ path: '/v1/key', key: KEY }]);
      expect(stub.sealed).toBe(true);
      expect(await stored(page)).toBe(KEY);
      // The sign-in token leaves the address, and the key stays, so a bookmark from the address bar holds it.
      await expect.poll(() => new URL(page.url()).hash).toBe(`#k=${KEY}`);
      await expect(page.locator('.bar .sealed-mark')).toBeVisible();
      await expect(page.locator('.bar .sealed-mark')).toHaveAttribute('data-tip', /^Sealed: /);
      const notice = page.getByRole('region', { name: 'Save the address of this inbox' });
      await expect(notice).toContainText('This address is the only way back in');
      await expect(notice).toContainText(`${inbox.server.url}/#k=${KEY}`);
      await page.screenshot({ path: test.info().outputPath(`created-${size.name}.png`) });
      await notice.getByRole('button', { name: 'I saved it' }).click();
      await expect(notice).toBeHidden();
      await page.reload();
      await page.locator('.bar .pill.on').waitFor();
      await expect(notice).toBeHidden();
      expect(new URL(page.url()).hash).toBe(`#k=${KEY}`);
      keyStaysOut(stub, KEY);
      expect(logs.join('\n')).not.toContain(KEY);
    });

    test('a reload opens the locked inbox with the stored key, and the phone dialog gives the address with the key', async ({ page }) => {
      const stub = sealedStub();
      await stub.install(page);
      await page.goto(`${inbox.server.url}/#token=${inbox.server.ownerToken}&k=${KEY}`);
      await page.locator('.bar .pill.on').waitFor();
      expect(stub.sealed).toBe(true);
      await inbox.agent.post({ id: 'c1', agent: 's-seal', title: 'Ship it?', text: 'The build is green.', priority: 'now' });
      await expect(page.locator('.card-title')).toHaveText('Ship it?');
      // The inbox locks with no frame, so the page meets the lock only when it loads again.
      stub.lock({ frame: false });
      const opensBefore = stub.keyCalls.length;
      await page.evaluate(() => { (window as { loadedBefore?: boolean }).loadedBefore = true; });
      await page.goto(`${inbox.server.url}/`);
      // A new document: the marker of the old one is gone, so the stored key, not the old page, opened the inbox.
      expect(await page.evaluate(() => (window as { loadedBefore?: boolean }).loadedBefore)).toBeUndefined();
      await expect(page.locator('.card-title')).toHaveText('Ship it?');
      expect(stub.keyCalls.length).toBeGreaterThan(opensBefore);
      // The bare address gets the key back, beside the card the page opened.
      await expect.poll(() => new URL(page.url()).hash).toMatch(new RegExp(`(^#|&)k=${KEY}$`));
      expect(stub.locked).toBe(false);
      expect(stub.keyCalls.at(-1)).toEqual({ path: '/v1/key/open', key: KEY });
      await page.getByRole('button', { name: 'Open this inbox on your phone' }).click();
      const dialog = page.getByRole('dialog', { name: 'Open this inbox on your phone' });
      await expect(dialog.locator('.qr-address')).toContainText(`&k=${KEY}`);
      await expect(dialog.locator('svg[role=img]')).toBeVisible();
      await expect(dialog).toContainText('The typed code signs the phone in without the key');
      await page.screenshot({ path: test.info().outputPath(`phone-dialog-${size.name}.png`) });
      keyStaysOut(stub, KEY);
    });

    test('a second browser opens with the full address, and one without the key shows only the sealed screen', async ({ browser }) => {
      const stub = sealedStub({ sealed: true, key: KEY });
      await inbox.agent.post({ id: 'c2', agent: 's-seal', title: 'Rename the table?', text: 'cards to items.', priority: 'now' });
      // Without the key: one screen, no card and no count.
      const bare = await freshContext(browser, size.viewport);
      await stub.install(bare);
      const other = await bare.newPage();
      await other.goto(`${inbox.server.url}/#token=${inbox.server.ownerToken}`);
      await expect(other.getByRole('heading', { name: 'This inbox is sealed' })).toBeVisible();
      await expect(other.locator('.queue, .card-title, .bar')).toHaveCount(0);
      await expect(other.locator('body')).not.toContainText('Rename the table?');
      // The screen says where the full address comes from, since `your-attention open` lands here without the key.
      await expect(other.locator('.where-key')).toContainText('your-attention login-url --with-key');
      await expect(other.locator('.where-key')).toContainText('the address bar of a browser that has this inbox open');
      await other.screenshot({ path: test.info().outputPath(`sealed-screen-${size.name}.png`) });
      // An address whose key was cut short says so, and never sends it.
      await other.goto(`${inbox.server.url}/#k=${KEY.slice(0, 40)}`);
      await expect(other.getByText('The key in this address is not whole')).toBeVisible();
      // A wrong address says so, and the full one opens it here.
      await other.getByLabel('Full address of this inbox').fill(`${inbox.server.url}/#k=${KEY.slice(0, 42)}9`);
      await other.getByRole('button', { name: 'Open' }).click();
      await expect(other.getByRole('alert')).toHaveText(/not whole/);
      await other.getByLabel('Full address of this inbox').fill(`${inbox.server.url}/#k=${'z'.repeat(42)}w`);
      await other.getByRole('button', { name: 'Open' }).click();
      await expect(other.getByRole('alert')).toHaveText(/does not open this inbox/);
      await other.screenshot({ path: test.info().outputPath(`sealed-wrong-${size.name}.png`) });
      await other.getByLabel('Full address of this inbox').fill(`${inbox.server.url}/#k=${KEY}`);
      await other.getByRole('button', { name: 'Open' }).click();
      await expect(other.locator('.card-title')).toHaveText('Rename the table?');
      expect(await stored(other)).toBe(KEY);
      await expect.poll(() => new URL(other.url()).hash).toMatch(new RegExp(`(^#|&)k=${KEY}$`));
      await bare.close();
      // With the full address, a new browser opens at once.
      const full = await freshContext(browser, size.viewport);
      await stub.install(full);
      const third = await full.newPage();
      stub.lock();
      await third.goto(`${inbox.server.url}/#token=${inbox.server.ownerToken}&k=${KEY}`);
      await expect(third.locator('.card-title')).toHaveText('Rename the table?');
      expect(await stored(third)).toBe(KEY);
      await expect.poll(() => new URL(third.url()).hash).toMatch(new RegExp(`(^#|&)k=${KEY}$`));
      expect(new URL(third.url()).hash).not.toContain('token=');
      await full.close();
      keyStaysOut(stub, KEY);
    });

    test('a lock while an answer is half typed reopens the inbox, keeps the text, and sends the answer', async ({ page }) => {
      const stub = sealedStub();
      await stub.install(page);
      const heard = inbox.listen('s-lock');
      await page.goto(`${inbox.server.url}/#token=${inbox.server.ownerToken}&k=${KEY}`);
      await page.locator('.bar .pill.on').waitFor();
      expect(stub.sealed).toBe(true);
      await inbox.agent.post({ id: 'c3', agent: 's-lock', title: 'Which port?', text: 'For the dev server.', priority: 'now' });
      await expect(page.locator('.card-title')).toHaveText('Which port?');
      await page.locator('textarea').first().fill('Use 4816, the');
      const opensBefore = stub.keyCalls.length;
      const socketsBefore = stub.sockets;
      stub.lock();
      // The inbox keeps the socket and sends the locked frame: the page opens the inbox, with no reconnect and no error.
      await expect.poll(() => stub.locked).toBe(false);
      await expect(page.locator('.bar .pill.on')).toBeVisible();
      expect(stub.sockets).toBe(socketsBefore);
      expect(stub.keyCalls.length).toBeGreaterThan(opensBefore);
      await expect(page.locator('textarea').first()).toHaveValue('Use 4816, the');
      // A lock between two keystrokes, with its frame, changes nothing the person sees.
      const typing = page.locator('textarea').first().pressSequentially(' one after 4815.', { delay: 40 });
      await page.waitForTimeout(150);
      stub.lock();
      await typing;
      await expect.poll(() => stub.locked).toBe(false);
      // A lock with no frame: the answer meets it as a 428, and the page opens the inbox and sends the answer again.
      stub.lock({ frame: false });
      await page.getByRole('button', { name: 'Send answer' }).click();
      await expect.poll(() => heard.events.find((e) => e.type === 'answer')).toBeTruthy();
      const ev = heard.events.find((e) => e.type === 'answer');
      expect(ev?.type === 'answer' && ev.answer.comment).toBe('Use 4816, the one after 4815.');
      await expect(page.getByRole('alert')).toHaveCount(0);
      keyStaysOut(stub, KEY);
    });
  });
}

test.use({ colorScheme: 'dark' });

test('a locked frame and a 428 at the same moment share one open, and the answer arrives', async ({ page }) => {
  const stub = sealedStub();
  await stub.install(page);
  await page.goto(`${inbox.server.url}/#token=${inbox.server.ownerToken}&k=${KEY}`);
  await page.locator('.bar .pill.on').waitFor();
  const heard = inbox.listen('s-overlap');
  await inbox.agent.post({ id: 'c-overlap', agent: 's-overlap', title: 'Which region?', text: 'For the replica.', priority: 'now' });
  await page.locator('.q', { hasText: 'Which region?' }).click();
  await page.locator('textarea').first().fill('The one beside the primary.');
  const socketsBefore = stub.sockets;
  const opensBefore = stub.keyCalls.length;
  const refused: number[] = [];
  page.on('response', (r) => { if (r.url().endsWith('/v1/cards/c-overlap/answer')) refused.push(r.status()); });
  // Each open takes 400 ms, so the frame's open is still in flight when the answer meets the lock.
  stub.openDelay = 400;
  stub.maxOpensInFlight = 0;
  stub.lock();
  await page.getByRole('button', { name: 'Send answer' }).click();
  await expect.poll(() => heard.events.find((e) => e.type === 'answer')).toBeTruthy();
  const ev = heard.events.find((e) => e.type === 'answer');
  expect(ev?.type === 'answer' && ev.answer.comment).toBe('The one beside the primary.');
  // The answer met the lock during the frame's open, and went again after it.
  await expect.poll(() => refused).toEqual([428, 200]);
  expect(stub.maxOpensInFlight).toBe(1);
  expect(stub.keyCalls.length - opensBefore).toBe(1);
  expect(stub.sockets).toBe(socketsBefore);
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('a sealed inbox with a PIN opens with the key, then asks for the PIN, then shows its cards', async ({ page }) => {
  await inbox.server.inbox.pin.set('2468');
  await inbox.agent.post({ id: 'c-pin', agent: 's-pin', title: 'Rotate the token?', text: 'It is a year old.', priority: 'now' });
  const stub = sealedStub({ sealed: true, key: KEY });
  await stub.install(page);
  const order: string[] = [];
  page.on('response', (r) => { const p = new URL(r.url()).pathname; if (/\/v1\/(key\/open|unlock|state)$/.test(p)) order.push(`${p.replace(/^.*\/v1\//, '')} ${r.status()}`); });
  await page.goto(`${inbox.server.url}/#token=${inbox.server.ownerToken}&k=${KEY}`);
  await expect(page.getByRole('heading', { name: 'Unlock your inbox' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'This inbox is sealed' })).toHaveCount(0);
  await page.getByLabel('PIN').fill('2468');
  await page.getByRole('button', { name: 'Unlock' }).click();
  await expect(page.locator('.card-title')).toHaveText('Rotate the token?');
  // The key opened the inbox before the PIN gate, the state then answered 423, and after the unlock it answered.
  expect(order.indexOf('key/open 204')).toBeGreaterThan(-1);
  expect(order.indexOf('key/open 204')).toBeLessThan(order.indexOf('state 423'));
  expect(order.indexOf('state 423')).toBeLessThan(order.indexOf('unlock 200'));
  expect(order.lastIndexOf('state 200')).toBeGreaterThan(order.indexOf('unlock 200'));
  keyStaysOut(stub, KEY);
});

test('a settings address keeps the key, and opens the pane without the stored key', async ({ page }) => {
  const stub = sealedStub();
  await stub.install(page);
  await page.goto(`${inbox.server.url}/#token=${inbox.server.ownerToken}&k=${KEY}`);
  await page.locator('.bar .pill.on').waitFor();
  await page.locator('.bar .settings-open').click();
  await expect(page.locator('.settings-pane')).toBeVisible();
  // The gear writes a settings address that still carries the key, so a bookmark made here opens the inbox.
  await expect.poll(() => new URL(page.url()).hash).toMatch(new RegExp(`^#settings&k=${KEY}$`));
  const settingsAddress = page.url();
  await page.evaluate(() => localStorage.clear());
  // A new document without the stored key shows the sealed screen at the bare address, then the gear's address opens.
  await page.goto(`${inbox.server.url}/`);
  await expect(page.getByRole('heading', { name: 'This inbox is sealed' })).toBeVisible();
  // A new page in the same context has the cleared storage and loads the keyed settings address as a fresh document.
  const fresh = await page.context().newPage();
  await fresh.goto(settingsAddress);
  await expect(fresh.locator('.settings-pane')).toBeVisible();
  await expect(fresh.getByRole('heading', { name: 'This inbox is sealed' })).toHaveCount(0);
  await fresh.close();
});

test('a key open that rejects still reconnects on the next tick', async ({ page }) => {
  const stub = sealedStub();
  await stub.install(page);
  // Fail one POST /v1/key/open after the page has connected, as a browser whose fetch throws before it sends.
  await page.addInitScript(() => {
    const real = window.fetch.bind(window);
    let fail = false;
    (window as unknown as { failNextOpen(): void }).failNextOpen = () => { fail = true; };
    window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (fail && init?.method === 'POST' && new URL(url, location.href).pathname.endsWith('/v1/key/open')) {
        fail = false;
        throw new Error('this browser refused the open');
      }
      return real(input, init);
    };
  });
  await page.goto(`${inbox.server.url}/#token=${inbox.server.ownerToken}&k=${KEY}`);
  await page.locator('.bar .pill.on').waitFor();
  const before = stub.sockets;
  const logs: string[] = [];
  page.on('console', (m) => { if (m.type() === 'warning') logs.push(m.text()); });
  await page.evaluate(() => (window as unknown as { failNextOpen(): void }).failNextOpen());
  stub.lock({ frame: false });
  stub.disconnect();
  // The close handler catches the failed open, logs it once, and still opens a new socket after its delay.
  await expect.poll(() => stub.sockets, { timeout: 15_000 }).toBeGreaterThan(before);
  await expect.poll(() => logs.filter((l) => l.includes('could not open')).length, { timeout: 5_000 }).toBe(1);
});

test('a disconnect reconnects even when GET /v1/info answers with a body that is not JSON', async ({ page }) => {
  const stub = sealedStub();
  await stub.install(page);
  await page.goto(`${inbox.server.url}/#token=${inbox.server.ownerToken}&k=${KEY}`);
  await page.locator('.bar .pill.on').waitFor();
  const before = stub.sockets;
  await page.route(/\/v1\/info$/, (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html>' }));
  stub.disconnect();
  await expect.poll(() => stub.sockets, { timeout: 15_000 }).toBeGreaterThan(before);
  await expect(page.locator('.bar .pill.on')).toBeVisible();
});

test('an address with a key never seals an inbox that holds cards already', async ({ page }) => {
  const stub = sealedStub();
  await stub.install(page);
  await inbox.agent.post({ id: 'old', agent: 's-old', title: 'An older question', text: 'From before the seal.', priority: 'now' });
  await page.goto(`${inbox.server.url}/#token=${inbox.server.ownerToken}&k=${KEY}`);
  await expect(page.locator('.card-title')).toHaveText('An older question');
  expect(stub.keyCalls).toEqual([]);
  expect(stub.sealed).toBe(false);
  expect(await stored(page)).toBe(null);
  await expect(page.locator('.bar .sealed-mark')).toHaveCount(0);
  keyStaysOut(stub, KEY);
});

test('approving a pairing on a PIN inbox hands the client the inbox key, sealed to the public key it sent', async ({ page }) => {
  // The pairing card's public key comes from its single-card read, which the PIN gate guards: the read must carry the
  // tab's unlock token, as every other page request does.
  await inbox.server.inbox.pin.set('2468');
  const stub = sealedStub();
  await stub.install(page);
  await page.goto(`${inbox.server.url}/#token=${inbox.server.ownerToken}&k=${KEY}`);
  await expect(page.getByRole('heading', { name: 'Unlock your inbox' })).toBeVisible();
  await page.getByLabel('PIN').fill('2468');
  await page.getByRole('button', { name: 'Unlock' }).click();
  await page.locator('.bar .pill.on').waitFor();
  const { publicKey, privateKey } = await newSealKeys();
  const pair = async (name: string, withKey: boolean) => {
    const res = await fetch(`${inbox.server.url}/v1/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name, role: 'agent', ...(withKey ? { publicKey } : {}) }) });
    return ((await res.json()) as { id: string }).id;
  };
  /** What the client collects once its pairing is decided. The inbox marks an approval before it mints the token, so a
   * client reads until the token comes, which it gives once, or until the pairing is denied. */
  const collect = async (id: string) => {
    let got: { status: string; token?: string; key?: Sealed } = { status: 'pending' };
    await expect.poll(async () => { got = (await (await fetch(`${inbox.server.url}/v1/pair/${id}`)).json()) as typeof got; return !!got.token || got.status === 'denied'; }).toBe(true);
    return got;
  };
  const answer = async (title: string, choice: 'Approve' | 'Deny') => {
    await page.locator('.q', { hasText: title }).click();
    await page.getByText(choice, { exact: true }).click();
    await page.getByRole('button', { name: 'Send answer' }).click();
  };
  const sealedFor = await pair('laptop-with-key', true);
  await answer('laptop-with-key', 'Approve');
  const approved = await collect(sealedFor);
  expect(approved.token).toBeTruthy();
  expect(await openSealed(privateKey, approved.key!)).toBe(KEY);
  // A client that sent no public key gets its token and no key, and a denial carries none.
  const plain = await pair('laptop-without-key', false);
  await answer('laptop-without-key', 'Approve');
  expect(await collect(plain)).not.toHaveProperty('key');
  expect(stub.answers.find((a) => a.card === `pair-${plain}`)!.body).not.toHaveProperty('key');
  const denied = await pair('laptop-denied', true);
  await answer('laptop-denied', 'Deny');
  expect((await collect(denied)).status).toBe('denied');
  expect(stub.answers.find((a) => a.card === `pair-${denied}`)!.body).not.toHaveProperty('key');
  keyStaysOut(stub, KEY);
});

/** The landing page of the hosted service, as the Worker serves it, from the template in its source. */
function landingPage(): string {
  const source = fs.readFileSync(path.join(import.meta.dirname, '..', '..', 'src', 'cloudflare', 'worker.ts'), 'utf8');
  const body = /const LANDING = `([\s\S]*?)`;\n/.exec(source)?.[1];
  if (!body) throw new Error('worker.ts has no LANDING template');
  return new Function('PIN_ITERATIONS', `return \`${body}\`;`)(PIN_ITERATIONS) as string;
}

test('the landing page creates the inbox with the key it carries after the #, and puts it in no address', async ({ page }) => {
  const origin = 'https://hosted.test';
  const seen: string[] = [];
  const created: Record<string, unknown>[] = [];
  page.on('request', (r) => seen.push(r.url()));
  await page.route(`${origin}/**`, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: landingPage() });
    if (url.pathname === '/pin-key.js') return route.fulfill({ contentType: 'text/javascript', path: path.join(import.meta.dirname, '..', '..', 'web', 'pin-key.js') });
    if (url.pathname === '/new') {
      created.push(route.request().postDataJSON() as Record<string, unknown>);
      return route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify({ url: `${origin}/i/abc/`, login: `${origin}/i/abc/#token=owner1` }) });
    }
    return route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>inbox</title>' });
  });
  await page.goto(`${origin}/`);
  await page.getByPlaceholder('Invite code').fill('test-code-0123456789ab');
  await page.getByRole('button', { name: 'Create my inbox' }).click();
  await page.waitForURL(/\/i\/abc\//);
  const url = new URL(page.url());
  const key = /(?:^#|&)k=([^&]+)/.exec(url.hash)?.[1] ?? '';
  expect(key).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(url.hash).toBe(`#token=owner1&k=${key}`);
  expect(created).toEqual([{ invite: 'test-code-0123456789ab', neverAsk: false, key }]);
  for (const r of seen) expect(new URL(r).pathname + new URL(r).search).not.toContain(key);
});
