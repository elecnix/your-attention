// The settings pane and the icons that leave the bar's foot for the top bar: the gear opens the pane in the card column,
// and the passkeys and lock icons appear once a PIN is set.
import { expect, test, type Page } from '@playwright/test';
import { startInbox, type TestInbox } from './inbox.ts';

let inbox: TestInbox;
test.beforeEach(async () => { inbox = await startInbox(); });
test.afterEach(async () => { await inbox.close(); });

const pane = (page: Page) => page.getByRole('region', { name: 'Settings' });
const settings = async () => (await (await fetch(`${inbox.server.url}/v1/settings`, { headers: { authorization: `Bearer ${inbox.server.ownerToken}` } })).json()) as { resume?: string };

/** Sign a page in on an inbox with a PIN, and unlock it. */
async function unlocked(page: Page) {
  await inbox.server.inbox.pin.set('2468');
  await page.goto(`${inbox.server.url}/#token=${inbox.server.ownerToken}`);
  await page.getByLabel('PIN').fill('2468');
  await page.getByRole('button', { name: 'Unlock' }).click();
  await page.locator('.bar .pill.on').waitFor();
}

test('the bar holds the queue, and nothing follows the Agents section at its foot', async ({ page }) => {
  await inbox.open(page);
  const queue = page.locator('.queue');
  for (const gone of ['Start a session with no connection', 'Send anonymous usage counts', 'Usage counts', 'Set a PIN', 'Change PIN', 'Passkeys', 'Lock this tab']) {
    await expect(queue.getByText(gone), `${gone} left the bar`).toHaveCount(0);
  }
  await expect(queue.getByRole('switch')).toHaveCount(0);
  // After the last heading of cards come its own rows, then the Agents section, and nothing else.
  const tail = await queue.evaluate((q) => {
    const kids = [...q.children];
    const last = kids.findLastIndex((k) => k.matches('.fold-heading'));
    const rest = kids.slice(last + 1);
    // Only that heading's rows come before the Agents section, and the section is the last child of the queue.
    return { heading: kids[last]?.textContent ?? '', rows: rest.slice(0, -1).filter((k) => !k.matches('.q, .empty')).map((k) => k.className), end: rest.at(-1)?.className };
  });
  expect(tail.heading).toContain('Sent');
  expect(tail.rows).toEqual([]);
  expect(tail.end).toBe('all-agents');
});

test('the gear opens the settings pane with its four rows, and Escape, the x, the gear and Back each close it', async ({ page }) => {
  await inbox.open(page);
  const gear = page.getByRole('button', { name: 'Settings', exact: true });
  await gear.click();
  await expect(pane(page)).toBeVisible();
  await expect(pane(page).getByRole('heading', { name: 'Settings' })).toBeVisible();
  expect(new URL(page.url()).hash).toBe('#settings');
  // The pane takes the card column.
  await expect(page.locator('.layout main .settings-pane')).toBeVisible();
  for (const kicker of ['Sessions', 'Widgets, in this browser only', 'Privacy', 'Security']) await expect(pane(page).getByText(kicker, { exact: true })).toBeVisible();
  await expect(pane(page).locator('.setting-row')).toHaveCount(4);
  const resume = pane(page).getByRole('combobox', { name: 'Start a session with no connection' });
  await expect(resume).toHaveValue('answer');
  await expect(pane(page).getByText('A spawner is a program on a machine that starts sessions there.')).toBeVisible();
  // A test inbox blocks usage counts, so the switch is off, disabled, and says why.
  const usage = pane(page).getByRole('switch', { name: 'Send anonymous usage counts' });
  await expect(usage).toBeDisabled();
  await expect(usage).not.toBeChecked();
  await expect(pane(page).getByText('a test inbox sends nothing')).toBeVisible();
  await expect(pane(page).getByRole('button', { name: 'Set a PIN' })).toBeVisible();

  await resume.selectOption('off');
  await expect.poll(async () => (await settings()).resume).toBe('off');

  await page.keyboard.press('Escape');
  await expect(pane(page)).toBeHidden();
  expect(new URL(page.url()).hash).not.toBe('#settings');

  await gear.click();
  await expect(pane(page)).toBeVisible();
  await expect(resume, 'the select reads the saved setting').toHaveValue('off');
  await pane(page).getByRole('button', { name: 'Close settings' }).click();
  await expect(pane(page)).toBeHidden();

  await gear.click();
  await expect(pane(page)).toBeVisible();
  await gear.click();
  await expect(pane(page)).toBeHidden();

  await gear.click();
  await expect(pane(page)).toBeVisible();
  await page.goBack();
  await expect(pane(page)).toBeHidden();
  await page.goForward();
  await expect(pane(page), 'the address opens the pane again').toBeVisible();
});

test('the address #settings opens the pane, and its PIN button opens the PIN form inside it', async ({ page }) => {
  await page.goto(`${inbox.server.url}/#token=${inbox.server.ownerToken}`);
  await page.locator('.bar .pill.on').waitFor();
  await page.goto(`${inbox.server.url}/#settings`);
  await expect(pane(page)).toBeVisible();
  await pane(page).getByRole('button', { name: 'Set a PIN' }).click();
  const form = pane(page).getByRole('form', { name: 'Set a PIN' });
  await expect(form).toBeVisible();
  await form.getByRole('button', { name: 'Cancel' }).click();
  await expect(form).toBeHidden();
  await expect(pane(page)).toBeVisible();
});

test('the gear opens the pane while a linked card is still loading', async ({ page }) => {
  await page.goto(`${inbox.server.url}/#token=${inbox.server.ownerToken}`);
  await page.locator('.bar .pill.on').waitFor();
  // The card fetch never answers, so the card column would keep its loading line.
  await page.route('**/v1/cards/no-such-card*', () => {});
  await page.goto(`${inbox.server.url}/#card=no-such-card`);
  await expect(page.getByText('Loading the card…')).toBeVisible();
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await expect(pane(page)).toBeVisible();
  await expect(page.getByText('Loading the card…')).toBeHidden();
});

test('Back and a card click close the PIN form with the pane', async ({ page }) => {
  await inbox.agent.post({ id: 'c1', agent: 's-pane', title: 'A waiting card', priority: 'now' });
  await unlocked(page);
  const gear = page.getByRole('button', { name: 'Settings', exact: true });
  const form = page.getByRole('form', { name: 'Change the PIN' });
  await gear.click();
  await pane(page).getByRole('button', { name: 'Change PIN' }).click();
  await expect(form).toBeVisible();
  await page.goBack();
  await expect(pane(page)).toBeHidden();
  await gear.click();
  await expect(pane(page).getByRole('button', { name: 'Change PIN' })).toBeVisible();
  await expect(form).toBeHidden();

  await pane(page).getByRole('button', { name: 'Change PIN' }).click();
  await expect(form).toBeVisible();
  await page.locator('.queue .q', { hasText: 'A waiting card' }).click();
  await expect(pane(page)).toBeHidden();
  await gear.click();
  await expect(pane(page).getByRole('button', { name: 'Change PIN' })).toBeVisible();
  await expect(form).toBeHidden();
});

test('the passkeys and lock icons wait for a PIN, and the lock icon locks the tab', async ({ page }) => {
  await inbox.open(page);
  await expect(page.getByRole('button', { name: 'Settings', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Passkeys' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Lock this tab' })).toHaveCount(0);

  await unlocked(page);
  await page.getByRole('button', { name: 'Passkeys' }).click();
  const dialog = page.getByRole('dialog', { name: 'Passkeys' });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Close' }).click();
  await expect(dialog).toBeHidden();
  await page.getByRole('button', { name: 'Lock this tab' }).click();
  await expect(page.getByRole('heading', { name: 'Unlock your inbox' })).toBeVisible();
});

test('each new icon control names its action in aria-label and data-tip, with no native title', async ({ page }) => {
  await unlocked(page);
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await expect(pane(page)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Close settings' })).toHaveAttribute('data-tip', 'Esc  Close settings');
  for (const name of ['Passkeys', 'Lock this tab', 'Settings', 'Close settings']) {
    const control = page.getByRole('button', { name, exact: true });
    await expect(control).toHaveAttribute('aria-label', name);
    // A tip may name its key first, as Skip for now does, and then names the action.
    await expect(control).toHaveAttribute('data-tip', new RegExp(`^(?:\\S+  )?${name}$`));
    expect(await control.getAttribute('title'), `${name} has no native title`).toBeNull();
  }
});

test('a role=switch control is drawn as a switch, and a disabled one is dimmed', async ({ page }) => {
  await inbox.open(page);
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  const drawn = (el: Element) => { const s = getComputedStyle(el); return { appearance: s.appearance, width: s.width, height: s.height, radius: s.borderTopLeftRadius, opacity: s.opacity }; };
  // The test inbox sends nothing, so its usage switch is disabled.
  const usage = await pane(page).getByRole('switch', { name: 'Send anonymous usage counts' }).evaluate(drawn);
  expect(usage).toEqual({ appearance: 'none', width: '34px', height: '20px', radius: '999px', opacity: '0.5' });
  const notify = await page.locator('.notify input[role=switch]').evaluate(drawn);
  expect({ ...notify, opacity: undefined }).toEqual({ appearance: 'none', width: '34px', height: '20px', radius: '999px', opacity: undefined });
  // A switch in a settings row sits 2px down, level with the name beside it, although the switch rule zeroes its margin.
  expect(await pane(page).getByRole('switch', { name: 'Send anonymous usage counts' }).evaluate((el) => getComputedStyle(el).marginTop)).toBe('2px');
});

test('Escape closes the pane while a select has focus, in the pane or in the queue', async ({ page }) => {
  await inbox.open(page);
  for (const select of [pane(page).locator('select').first(), page.locator('.queue .group-by select')]) {
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await expect(pane(page)).toHaveCount(1);
    await select.focus();
    await page.keyboard.press('Escape');
    await expect(pane(page)).toHaveCount(0);
  }
});

test('a section kicker keeps its own tracking and the weight of the pane', async ({ page }) => {
  await inbox.open(page);
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  const kicker = await pane(page).locator('.setting-kicker').first().evaluate((el) => {
    const s = getComputedStyle(el);
    return { spacing: parseFloat(s.letterSpacing) / parseFloat(s.fontSize), weight: s.fontWeight, pane: getComputedStyle(el.parentElement!).fontWeight };
  });
  expect(kicker.spacing).toBeCloseTo(0.06, 3);
  expect(kicker.weight).toBe(kicker.pane);
});

test('the last settings row has no line under it', async ({ page }) => {
  await inbox.open(page);
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  const lines = await pane(page).locator('.setting-row').evaluateAll((rows) => rows.map((r) => getComputedStyle(r).borderBottomWidth));
  expect(lines).toEqual(['1px', '1px', '1px', '0px']);
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test('every top-bar icon shares one row under the title, and a tap draws no tooltip', async ({ page }) => {
    await unlocked(page);
    const rows = await page.locator('.bar-inner').evaluate((bar) => {
      const top = (sel: string) => Math.round(bar.querySelector(sel)!.getBoundingClientRect().top);
      const icons = ['.templates-open', '.devices-open', '.codes-open', '.passkeys-open', '.lock-tab', '.phone', '.settings-open', '.repo'];
      return { title: top('h1'), status: top('.status-pill'), icons: icons.map(top) };
    });
    expect(rows.status).toBeLessThan(rows.icons[0]!);
    expect(new Set(rows.icons).size).toBe(1);
    expect(Math.abs(rows.title - rows.status)).toBeLessThan(20);
    const gear = page.getByRole('button', { name: 'Settings', exact: true });
    await gear.tap();
    await expect(pane(page)).toBeVisible();
    expect(await gear.evaluate((el) => getComputedStyle(el, '::after').content)).toBe('none');
  });
});
