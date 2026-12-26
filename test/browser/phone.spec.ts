// The page on a phone, and the QR code that brings the inbox there.
import { chromium, devices, expect, test, type Page } from '@playwright/test';
import * as jsqr from 'jsqr';
import { openDialog, startInbox, type TestInbox } from './inbox.ts';

// jsQR is a CommonJS package; its function is the default export, once or twice wrapped depending on the loader.
type Decode = (data: Uint8ClampedArray, width: number, height: number) => { data: string } | null;
const unwrap = (m: unknown): Decode => (typeof m === 'function' ? (m as Decode) : unwrap((m as { default: unknown }).default));
const jsQR = unwrap(jsqr);

let inbox: TestInbox;
test.beforeAll(async () => { inbox = await startInbox(); });
test.afterAll(async () => { await inbox.close(); });

/** Draw the QR code's SVG on a canvas and decode it, as a phone camera would read it. */
async function readQr(page: Page): Promise<string | undefined> {
  const svg = page.locator('.qr svg');
  await expect(svg).toBeVisible();
  const { width, height, pixels } = await svg.evaluate(async (el) => {
    const img = new Image();
    img.src = `data:image/svg+xml,${encodeURIComponent(new XMLSerializer().serializeToString(el))}`;
    await img.decode();
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 400;
    const g = canvas.getContext('2d')!;
    g.imageSmoothingEnabled = false;
    g.drawImage(img, 0, 0, 400, 400);
    // The 640,000 channel values go back as one base64 string: as an array of numbers, serialising them alone
    // took half of the test's time on a slow machine.
    const rgba = g.getImageData(0, 0, 400, 400).data;
    let bytes = '';
    for (let i = 0; i < rgba.length; i += 0x8000) bytes += String.fromCharCode(...rgba.subarray(i, i + 0x8000));
    return { width: 400, height: 400, pixels: btoa(bytes) };
  });
  return jsQR(new Uint8ClampedArray(Buffer.from(pixels, 'base64')), width, height)?.data;
}

/** The code the QR shows at this instant, or undefined while the dialog has removed the old one and not drawn its successor. */
async function drawnQr(page: Page): Promise<string | undefined> {
  if (!(await page.locator('.qr svg').isVisible())) return undefined;
  return readQr(page);
}

test('the phone button shows a QR code of the inbox address with a one-time sign-in code, never the owner token', async ({ page }) => {
  await inbox.open(page);
  const phone = page.getByRole('button', { name: 'Open this inbox on your phone' });
  const repo = page.getByRole('link', { name: 'Your Attention on GitHub' });
  // The phone button sits just left of the GitHub mark.
  const [p, r] = [await phone.boundingBox(), await repo.boundingBox()];
  expect(p!.x + p!.width).toBeLessThanOrEqual(r!.x);
  await phone.click();
  const dialog = page.getByRole('dialog', { name: 'Open this inbox on your phone' });
  await expect(dialog).toBeVisible();
  const scanned = await readQr(page);
  expect(scanned).toMatch(new RegExp(`^${inbox.server.url}/#signin=[0-9a-f]{32}$`));
  await expect(dialog.locator('.qr-address')).toHaveText(scanned!);
  // The test inbox listens on 127.0.0.1, which a phone cannot reach.
  await expect(dialog).toContainText('a phone cannot open it');
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
});

test.describe('on an iPhone', () => {
  // The iPhone's screen, touch and user agent, in the Chromium the suite runs.
  const { defaultBrowserType: _webkit, ...iphone } = devices['iPhone 15'];
  test.use(iphone);

  test('the card and the queue scroll as one page, and a tapped title brings its card to the top', async ({ page }) => {
    const own = await startInbox();
    try {
      for (let i = 0; i < 12; i++) await own.agent.post({ id: `tall-${i}`, agent: `tall-${i % 3}`, title: `Tall question ${i}`, text: 'A line\n'.repeat(30), priority: 'now', options: [{ id: 'y', label: 'Yes' }] });
      await own.open(page);
      await expect(page.locator('nav.queue button.q').first()).toBeVisible();
      // Nothing scrolls inside the page: the queue grows with its cards.
      const inner = await page.evaluate(() => [...document.querySelectorAll('*')].filter((e) => /(auto|scroll)/.test(getComputedStyle(e).overflowY) && e.scrollHeight > e.clientHeight + 2).map((e) => e.className));
      expect(inner).toEqual([]);
      const pick = page.locator('nav.queue button.q').nth(6);
      const title = ((await pick.locator('.t').textContent()) ?? '').replace(/Decide now|new/g, '').trim();
      await pick.tap();
      await expect(page.locator('.focus-card h2').first()).toContainText(title);
      await expect.poll(async () => Math.abs(await page.locator('.focus-card').evaluate((e) => e.getBoundingClientRect().top))).toBeLessThan(20);
    } finally {
      await own.close();
    }
  });

  test('the page fits the screen, and the bar, notices and fields suit a phone', async ({ page }) => {
    await inbox.agent.post({ id: 'phone-1', agent: 'phone-offline', title: 'Which option on the phone?', priority: 'now', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] });
    await inbox.agent.post({ id: 'phone-2', agent: 'phone-offline', title: 'A second question', priority: 'soon' });
    await inbox.open(page);
    await expect(page.getByText('Which option on the phone?').first()).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBe(0);
    // The bar scrolls away with the page. The title and the status dot share its first row, and both links sit on the icon row below it.
    expect(await page.locator('.bar').evaluate((e) => getComputedStyle(e).position)).toBe('static');
    const title = await page.locator('.bar h1').boundingBox();
    const pill = await page.locator('.status-pill').boundingBox();
    expect(Math.abs(pill!.y + pill!.height / 2 - (title!.y + title!.height / 2))).toBeLessThan(12);
    const phone = await page.locator('button.phone').boundingBox();
    const repo = await page.locator('a.repo').boundingBox();
    expect(phone!.y).toBeGreaterThanOrEqual(title!.y + title!.height);
    expect(repo!.y).toBe(phone!.y);
    for (const sel of ['button.phone', 'a.repo']) {
      const box = await page.locator(sel).boundingBox();
      expect(box!.width, sel).toBeGreaterThanOrEqual(44);
      expect(box!.height, sel).toBeGreaterThanOrEqual(44);
    }
    // A long notice wraps inside the card.
    const card = await page.locator('main').boundingBox();
    const notice = await page.locator('main .pill.off').first().boundingBox();
    expect(notice!.x + notice!.width).toBeLessThanOrEqual(card!.x + card!.width);
    // iOS zooms into a field with text under 16px.
    for (const size of await page.locator('textarea, input:not([type=checkbox]), select').evaluateAll((els) => els.map((e) => parseFloat(getComputedStyle(e).fontSize)))) {
      expect(size).toBeGreaterThanOrEqual(16);
    }
    // The queue sits below the card, and the button above the card takes you there.
    const jump = page.getByRole('button', { name: /waiting · show the queue/ });
    await expect(jump).toBeVisible();
    await jump.click();
    await expect(page.locator('.queue')).toBeInViewport();
  });

  test('the QR dialog fits the screen with its buttons in reach', async ({ page }) => {
    await inbox.open(page);
    await page.getByRole('button', { name: 'Open this inbox on your phone' }).click();
    expect(await readQr(page)).toMatch(new RegExp(`^${inbox.server.url}/#signin=[0-9a-f]{32}$`));
    const close = page.getByRole('button', { name: 'Close' });
    await expect(close).toBeInViewport();
    await close.click();
    await expect(page.getByRole('dialog')).toBeHidden();
  });
});

test('the dialog says so when the QR code cannot load, and still shows the address', async ({ page }) => {
  await page.route('**/vendor/qrcode.mjs', (route) => route.fulfill({ status: 404, body: '' }));
  await inbox.open(page);
  await page.getByRole('button', { name: 'Open this inbox on your phone' }).click();
  await expect(page.locator('.qr-failed')).toContainText('did not load');
  await expect(page.locator('.qr-address')).toHaveCSS('font-family', /mono|Menlo|Courier|Code/i);
});

test('a phone that scans the code opens the inbox signed in, and the code works once', async ({ page, browser }) => {
  await inbox.agent.post({ id: 'scan-1', agent: 'scan', title: 'Seen on the phone after the scan', priority: 'now' });
  await inbox.open(page);
  await page.getByRole('button', { name: 'Open this inbox on your phone' }).click();
  const scanned = await readQr(page);
  const phone = await browser.newContext();
  const p = await phone.newPage();
  await p.goto(scanned!);
  await expect(p.getByText('Seen on the phone after the scan').first()).toBeVisible();
  expect(p.url()).not.toContain('signin=');
  const other = await browser.newContext();
  const q = await other.newPage();
  await q.goto(scanned!);
  await expect(q.getByRole('heading', { name: 'Sign in to your inbox' })).toBeVisible();
  await expect(q.locator('.signin')).toContainText('scan its QR code');
  await phone.close();
  await other.close();
});

test('Escape keeps an unused sign-in code in the address', async ({ page, browser }) => {
  await inbox.open(page);
  await page.getByRole('button', { name: 'Open this inbox on your phone' }).click();
  const scanned = await readQr(page);
  const phone = await browser.newContext();
  const p = await phone.newPage();
  // Hold the sign-in request, so the code is still unused when Escape comes.
  let release: () => void = () => {};
  const held = new Promise<void>((r) => { release = r; });
  await p.route('**/v1/login', async (route) => { await held; await route.continue(); });
  await p.goto(scanned!);
  await p.keyboard.press('Escape');
  expect(p.url()).toContain('signin=');
  release();
  await expect(p.getByRole('heading', { name: 'Sign in to your inbox' })).toBeHidden();
  await phone.close();
});

test('on a laptop inbox, the code opens the computer\'s network name, which the dialog shows', async ({ page }) => {
  await page.route('**/v1/addresses', (route) => route.fulfill({ json: { addresses: ['http://example-mac.local:4815', 'http://192.168.1.20:4815'] } }));
  await inbox.open(page);
  await page.getByRole('button', { name: 'Open this inbox on your phone' }).click();
  const dialog = page.getByRole('dialog', { name: 'Open this inbox on your phone' });
  const scanned = await readQr(page);
  expect(scanned).toMatch(/^http:\/\/example-mac\.local:4815\/#signin=[0-9a-f]{32}$/);
  await expect(dialog.locator('.qr-address')).toHaveText(scanned!);
  await expect(dialog).toContainText('192.168.1.20');
  await expect(dialog).not.toContainText('a phone cannot open it');
});

test('the dialog warns about an http address on a network, and not about https or this computer\'s own address', async ({ page }) => {
  const own = await startInbox();
  let addresses: string[] = [];
  await page.route('**/v1/addresses', (route) => route.fulfill({ json: { addresses } }));
  const shown = async (list: string[]) => {
    addresses = list;
    const dialog = await openDialog(page, 'Open this inbox on your phone');
    // The QR code waits for the addresses, so the target is settled once it is drawn.
    await expect(dialog.locator('.qr svg')).toBeVisible();
    return dialog;
  };
  try {
    await own.open(page);
    for (const [list, warns] of [
      [['http://example-mac.local:4815'], true],
      [['http://192.168.1.20:4815'], true],
      [['https://inbox.example.com'], false],
      [['http://localhost:4815'], false],
      [['http://[::1]:4815'], false],
      [[], false], // the test inbox's own 127.0.0.1
    ] as [string[], boolean][]) {
      const dialog = await shown(list);
      await expect(dialog.locator('.http-warning'), list[0] ?? '127.0.0.1').toHaveCount(warns ? 1 : 0);
      if (warns) await expect(dialog.locator('.http-warning')).toContainText('can reuse this device\'s access');
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();
    }
    await page.setViewportSize({ width: 390, height: 664 });
    const dialog = await shown(['http://example-mac.local:4815']);
    // Both show in full above the buttons, which stick to the bottom of the dialog, with no scroll.
    const buttons = (await dialog.locator('.qr-actions').boundingBox())!;
    for (const sel of ['.http-warning', '.qr svg']) {
      const box = (await dialog.locator(sel).boundingBox())!;
      expect(box.y + box.height, sel).toBeLessThanOrEqual(buttons.y);
    }
    await expect(dialog.getByRole('button', { name: 'Close' })).toBeInViewport();
    expect(await dialog.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
  } finally {
    await own.close();
  }
});

test('the sign-in page of a laptop inbox says to run your-attention open on that computer, and how to sign in another browser', async ({ browser }) => {
  const context = await browser.newContext();
  const p = await context.newPage();
  await p.goto(`${inbox.server.url}/`);
  await expect(p.getByRole('heading', { name: 'Sign in to your inbox' })).toBeVisible();
  const steps = p.locator('.signin');
  await expect(steps).toContainText('This inbox runs on a computer.');
  await expect(steps.locator('ol li').nth(1)).toContainText('your-attention open --link');
  await expect(steps).toContainText('your-attention open --link');
  await expect(steps).toContainText('phone button');
  await context.close();
});

test('the dialog fits a full IPv6 address on one line, and never scrolls sideways', async ({ page }) => {
  const v6 = 'http://[2607:fa49:d342:a100:1c3e:5d2f:9b4a:7e11]:4815';
  await page.route('**/v1/addresses', (route) => route.fulfill({ json: { addresses: ['http://example-mac.local:4815', v6, 'http://192.168.1.20:4815'] } }));
  await inbox.open(page);
  await page.getByRole('button', { name: 'Open this inbox on your phone' }).click();
  const dialog = page.getByRole('dialog', { name: 'Open this inbox on your phone' });
  const code = dialog.locator('code', { hasText: '2607:fa49' });
  await expect(code).toBeVisible();
  const box = (await code.boundingBox())!;
  const line = await code.evaluate((el) => parseFloat(getComputedStyle(el).lineHeight) || parseFloat(getComputedStyle(el).fontSize) * 1.6);
  expect(box.height).toBeLessThan(line * 1.5);
  const scrolls = () => dialog.evaluate((el) => el.scrollWidth > el.clientWidth || [...el.querySelectorAll('*')].some((c) => c.scrollWidth > c.clientWidth + 1));
  expect(await scrolls()).toBe(false);
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await scrolls()).toBe(false);
});

test('the sign-in page of a cloud inbox says the address alone does not sign in, and how to sign this browser in', async () => {
  // A name that is not a laptop's, which the browser resolves to the test inbox.
  const port = new URL(inbox.server.url).port;
  const cloud = await chromium.launch({ args: ['--host-resolver-rules=MAP inbox.example.com 127.0.0.1'] });
  try {
    const p = await cloud.newPage();
    await p.goto(`http://inbox.example.com:${port}/`);
    await expect(p.getByRole('heading', { name: 'Sign in to your inbox' })).toBeVisible();
    const steps = p.locator('.signin');
    await expect(steps).toContainText('This address does not sign a browser in by itself.');
    await expect(steps).toContainText('your-attention open --link');
    await expect(steps).toContainText('your-attention pair');
    await expect(steps).toContainText('--role owner');
    await expect(steps).toContainText('phone button');
    await expect(steps).not.toContainText('the sign-in link you got when you created the inbox');
  } finally {
    await cloud.close();
  }
});

/** What the page put on the clipboard. */
const clipboard = (page: Page) => page.evaluate(() => navigator.clipboard.readText());

test.describe('the sign-in link and code in the phone dialog', () => {
  // Each opening of the dialog makes a code, and an owner holds five at a time, so these tests share an inbox of their own.
  let inbox: TestInbox;
  test.beforeAll(async () => { inbox = await startInbox(); });
  test.afterAll(async () => { await inbox.close(); });

  test('the copy button copies the sign-in link the QR code encodes, code included, and the plain address on request', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await inbox.open(page);
    const dialog = await openDialog(page, 'Open this inbox on your phone');
    const scanned = await readQr(page);
    expect(scanned).toContain('#signin=');
    await dialog.getByRole('button', { name: 'Copy the sign-in link' }).click();
    await expect(dialog.getByRole('button', { name: 'Copied the sign-in link' })).toBeVisible();
    expect(await clipboard(page)).toBe(scanned);
    await expect(dialog).toContainText('signs one device in, once, within five minutes');
    await dialog.getByRole('button', { name: 'Copy the address only' }).click();
    expect(await clipboard(page)).toBe(`${inbox.server.url}/`);
  });

  test('the dialog shows a short code to type, grouped, with no character that reads as another', async ({ page }) => {
    await inbox.open(page);
    const dialog = await openDialog(page, 'Open this inbox on your phone');
    await expect(dialog.locator('.signin-code')).toHaveText(/^[2-9A-HJKMNP-Z]{4}-[2-9A-HJKMNP-Z]{4}$/);
    // Large and monospace, so each character reads clearly from across a desk.
    await expect(dialog.locator('.signin-code')).toHaveCSS('font-weight', '200');
    await expect(dialog.locator('.signin-code')).toHaveCSS('font-family', /^"JetBrains Mono"/);
  });

  test('a new code replaces the old one while the dialog stays open, and the copy follows it', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.clock.install();
    await inbox.open(page);
    const dialog = await openDialog(page, 'Open this inbox on your phone');
    const first = await readQr(page);
    const firstShort = await dialog.locator('.signin-code').textContent();
    await dialog.getByRole('button', { name: 'Copy the sign-in link' }).click();
    expect(await clipboard(page)).toBe(first);
    // The dialog asks for a new code 30 seconds before the five minutes end.
    await page.clock.fastForward('04:31');
    // The jump leaves the next renewal ten seconds away, so the clock stops here and the dialog keeps the code the
    // refresh drew while the test reads it back. Without this, a slow assertion met the code after the next one.
    await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1_000);
    // The refresh runs on the clock the test advanced, so this waits for the repainted code rather than for the
    // machine. A fixed five seconds measured how quickly a busy machine rasterizes and decodes an SVG, and answered
    // "Timeout 5000ms exceeded while waiting on the predicate" while another suite shared the cores (issue #258).
    // A missing or unreadable code means the dialog is between two codes, so the poll asks again; a refresh that
    // never arrives still fails, at the deadline.
    let second: string | undefined;
    await expect.poll(async () => {
      const code = await drawnQr(page);
      if (code === undefined || code === first) return false;
      second = code;
      return true;
    }, { timeout: 15_000 }).toBe(true);
    await expect(dialog.locator('.qr-address')).toHaveText(second!);
    await expect(dialog.locator('.signin-code')).not.toHaveText(firstShort!);
    // A copy from before the change no longer shows as copied.
    await expect(dialog.getByRole('button', { name: 'Copy the sign-in link' })).toBeVisible();
    await dialog.getByRole('button', { name: 'Copy the sign-in link' }).click();
    expect(await clipboard(page)).toBe(second);
  });

  test('without a sign-in code, the dialog says so and copies the address', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.route('**/v1/sign-in-codes', (route) => route.fulfill({ status: 500, json: { error: 'internal error' } }));
    await inbox.open(page);
    const dialog = await openDialog(page, 'Open this inbox on your phone');
    await expect(dialog).toContainText('no sign-in code');
    await expect(dialog.locator('.signin-code')).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Copy the address' }).click();
    expect(await clipboard(page)).toBe(`${inbox.server.url}/`);
  });

});

test.describe('the sign-in field, for a device with no address bar', () => {
  let inbox: TestInbox;
  test.beforeAll(async () => { inbox = await startInbox(); });
  test.afterAll(async () => { await inbox.close(); });

  test('a typed short code signs the device in, and a used one is refused', async ({ page, browser }) => {
    await inbox.agent.post({ id: 'typed-1', agent: 'typed', title: 'Seen after typing the code', priority: 'now' });
    await inbox.open(page);
    const dialog = await openDialog(page, 'Open this inbox on your phone');
    const short = (await dialog.locator('.signin-code').textContent())!;
    const phone = await browser.newContext();
    const p = await phone.newPage();
    await p.goto(`${inbox.server.url}/`);
    await p.getByLabel('Sign-in code or link').fill(short.toLowerCase());
    await p.getByRole('button', { name: 'Sign in' }).click();
    await expect(p.getByText('Seen after typing the code').first()).toBeVisible();
    const other = await browser.newContext();
    const q = await other.newPage();
    await q.goto(`${inbox.server.url}/`);
    await q.getByLabel('Sign-in code or link').fill(short);
    await q.getByRole('button', { name: 'Sign in' }).click();
    await expect(q.getByRole('alert')).toContainText('not valid or has expired');
    await phone.close();
    await other.close();
  });

  test('a pasted sign-in link signs the device in', async ({ page, browser }) => {
    await inbox.open(page);
    await openDialog(page, 'Open this inbox on your phone');
    const link = await readQr(page);
    const phone = await browser.newContext();
    const p = await phone.newPage();
    await p.goto(`${inbox.server.url}/`);
    // The sign-in page draws in the page's font and weight.
    await expect(p.locator('.code-signin label')).toHaveCSS('font-weight', '200');
    await expect(p.locator('.code-signin label')).toHaveCSS('font-family', /^"IBM Plex Sans"/);
    await p.getByLabel('Sign-in code or link').fill(link!);
    await p.getByRole('button', { name: 'Sign in' }).click();
    await expect(p.getByRole('heading', { name: 'Sign in to your inbox' })).toBeHidden();
    await expect(p.locator('.bar .pill.on')).toBeVisible();
    await phone.close();
  });

  test('wrong codes stop being checked for a while, and the page says how to sign in meanwhile', async ({ browser }) => {
    const own = await startInbox();
    try {
      const phone = await browser.newContext();
      const p = await phone.newPage();
      await p.goto(`${own.server.url}/`);
      const field = p.getByLabel('Sign-in code or link');
      for (let i = 0; i < 11; i++) {
        await field.fill('ZZZZ-ZZZZ');
        await p.getByRole('button', { name: 'Sign in' }).click();
        await expect(p.getByRole('alert')).toHaveText(/\S/);
      }
      await expect(p.getByRole('alert')).toContainText('too many wrong sign-in codes');
      await phone.close();
    } finally {
      await own.close();
    }
  });
});
