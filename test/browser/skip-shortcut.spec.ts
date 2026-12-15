// Skip for now names the key that skips the open card in the page's own tooltip, which shows while the pointer rests on
// the button or the keyboard focuses it. The button keeps the box it has without a key, and the key opens the next card
// unless a field has it. Run `npm run storybook:build` first, for the stories of a card the page draws.
import { expect, test, type Locator, type Page } from '@playwright/test';
import { SKIP_KEY, skipAria, skipModifiers, skipTip as skipTipText } from '../../web/shortcuts.js';
import { startInbox } from './inbox.ts';
import { serveStories } from './stories-server.ts';

let storybook: Awaited<ReturnType<typeof serveStories>> | undefined;
let base = '';

test.beforeAll(async () => {
  storybook = await serveStories();
  base = storybook.base;
});
test.afterAll(() => { storybook?.close(); });

const story = (page: Page, id: string) => page.goto(`${base}/iframe.html?id=${id}&viewMode=story`);
/** Whether the browser drawing the page is a Mac, read in that browser rather than in this process. */
const macOn = (page: Page) => page.evaluate(() => /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent));
/** The skip key as this browser spells it, from the constant: the modifiers of the platform it runs on, then the key. */
const skipKeyOn = (mac: boolean) => [...skipModifiers(mac), SKIP_KEY.key].join('+');
/** The button that skips the open card, and the tooltip the page draws for it. */
const skip = (page: Page) => page.getByRole('button', { name: 'Skip for now' });
const tooltip = (el: Locator) => el.evaluate((node) => {
  // Chrome draws the tooltip's text and reports it with the alternate text the rule names after it, as `"a" / ""`.
  const content = getComputedStyle(node, '::after').content;
  return content === 'none' ? content : content.replace(/" \/ "[^"]*"$/, '"').replace(/^"(.*)"$/s, '$1');
});

test('the Skip for now button names its key in the page\'s own tooltip, which shows on hover and on keyboard focus alone', async ({ page }) => {
  await story(page, 'page--queue');
  await page.locator('.q', { hasText: 'Store sessions in SQLite or Postgres?' }).click();
  const button = skip(page);
  const mac = await macOn(page);
  await expect(button).toHaveAttribute('data-tip', skipTipText(mac));
  await expect(button).toHaveAttribute('aria-keyshortcuts', skipAria(mac));
  // The tooltip leads with the key and then says what the button does, without repeating its caption.
  expect(await button.getAttribute('data-tip')).not.toContain('Skip');
  // Nothing sits in the button but its label: no chip, and no glyph the key would add.
  await expect(button).toHaveText('Skip for now');
  expect(await button.locator(':scope > *').count()).toBe(0);
  await expect(page.locator('.key-chip')).toHaveCount(0);
  // At rest the tooltip draws nothing, and the label alone names the button.
  expect(await tooltip(button)).toBe('none');
  await expect(button).toHaveAccessibleName('Skip for now');
  await button.scrollIntoViewIfNeeded();
  const box = await button.boundingBox();
  const row = await page.locator('.openui-buttons').first().boundingBox();
  const dismiss = await page.locator('.ib-titled').first().boundingBox();
  await button.hover();
  expect(await tooltip(button)).toBe(skipTipText(mac));
  // The bubble is the page's own tooltip, muted rather than inverted: the panel's colour, the muted text, a hairline, and
  // the 12px and 6px the icon tooltips use.
  const drawn = await button.evaluate((node) => {
    const bubble = getComputedStyle(node, '::after');
    const token = (name: string) => {
      const probe = document.createElement('span');
      probe.style.color = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
      document.body.append(probe);
      const { color } = getComputedStyle(probe);
      probe.remove();
      return color;
    };
    // The page may scale its text, so the 12px of the rule is read at that scale, as the icons' tooltips are.
    const probe = document.createElement('span');
    probe.style.cssText = 'position: absolute; visibility: hidden; font-size: calc(12px * var(--text-scale))';
    document.body.append(probe);
    const size = getComputedStyle(probe).fontSize;
    probe.remove();
    return {
      background: bubble.backgroundColor, color: bubble.color, border: bubble.borderTopColor,
      width: bubble.borderTopWidth, radius: bubble.borderTopLeftRadius, size: bubble.fontSize, shadow: bubble.boxShadow,
      panel: token('--panel'), muted: token('--muted'), line: token('--line'), atScale: size,
    };
  });
  expect(drawn).toEqual({ ...drawn, background: drawn.panel, color: drawn.muted, border: drawn.line, width: '1px', radius: '6px', size: drawn.atScale, shadow: 'none' });
  // The tooltip takes no room, so neither the button nor the row around it moves, and it stays out of the name a screen
  // reader reads.
  expect(await button.boundingBox()).toEqual(box);
  expect(await page.locator('.openui-buttons').first().boundingBox()).toEqual(row);
  expect(await page.locator('.ib-titled').first().boundingBox()).toEqual(dismiss);
  await expect(button).toHaveAccessibleName('Skip for now');
  await page.mouse.move(0, 0);
  expect(await tooltip(button)).toBe('none');
  // A keyboard that moves focus onto the button shows the tooltip too, and moving on hides it.
  await page.getByRole('button', { name: 'Send answer' }).focus();
  await page.keyboard.press('Tab');
  await expect(button).toBeFocused();
  expect(await tooltip(button)).toBe(skipTipText(mac));
  expect(await button.boundingBox()).toEqual(box);
  await page.keyboard.press('Shift+Tab');
  expect(await tooltip(button)).toBe('none');
});

test('the button takes no room for its tooltip: the same button without the attributes measures the same', async ({ page }) => {
  await story(page, 'page--queue');
  await page.locator('.q', { hasText: 'Store sessions in SQLite or Postgres?' }).click();
  const button = skip(page);
  await button.scrollIntoViewIfNeeded();
  // The page drew this button before #356 without a key on it, so its box is the one a button with no tooltip has.
  const plain = await button.evaluate((node) => {
    const copy = node.cloneNode(true) as HTMLElement;
    copy.removeAttribute('data-tip');
    copy.removeAttribute('aria-keyshortcuts');
    copy.style.position = 'absolute';
    copy.style.visibility = 'hidden';
    node.parentElement!.append(copy);
    const { width, height } = copy.getBoundingClientRect();
    copy.remove();
    return { width, height };
  });
  const box = await button.boundingBox();
  expect(box!.width).toBeCloseTo(plain.width, 1);
  expect(box!.height).toBeCloseTo(plain.height, 1);
});

for (const [id, name] of [['cards--html-allowed', 'an HTML card'], ['cards--guidance-broadcast', 'a guidance proposal']]) {
  test(`the Skip for now button the page draws itself names the key in the same tooltip, on ${name}`, async ({ page }) => {
    await story(page, id!);
    const button = skip(page);
    const mac = await macOn(page);
    await expect(button).toHaveAttribute('data-tip', skipTipText(mac));
    await expect(button).toHaveAttribute('aria-keyshortcuts', skipAria(mac));
    await expect(button).toHaveAccessibleName('Skip for now');
    await button.scrollIntoViewIfNeeded();
    expect(await tooltip(button)).toBe('none');
    const box = await button.boundingBox();
    await button.hover();
    expect(await tooltip(button)).toBe(skipTipText(mac));
    expect(await button.boundingBox()).toEqual(box);
  });
}

test('the key does nothing on the lock screen, where no card waits', async ({ page }) => {
  const inbox = await startInbox();
  try {
    await inbox.server.inbox.pin.set('2468');
    await inbox.agent.post({ id: 'lock-1', agent: 's-lock', title: 'Locked on this one', priority: 'now', options: [{ id: 'o1', label: 'Yes' }] });
    await inbox.agent.post({ id: 'lock-2', agent: 's-lock', title: 'Not this one', priority: 'soon', options: [{ id: 'o1', label: 'Yes' }] });
    await page.goto(`${inbox.server.url}/#token=${inbox.server.ownerToken}`);
    await page.getByLabel('PIN').fill('2468');
    await page.getByRole('button', { name: 'Unlock' }).click();
    await page.locator('.bar .pill.on').waitFor();
    await page.locator('.q', { hasText: 'Locked on this one' }).click();
    await expect(page.locator('.focus-card .card-title')).toHaveText('Locked on this one');
    // The lock screen holds no card, so the key keeps the address on the card the person left.
    const address = page.url();
    await page.getByRole('button', { name: 'Lock this tab' }).click();
    await expect(page.getByRole('heading', { name: 'Unlock your inbox' })).toBeVisible();
    // The PIN field keeps the key for itself, so the lock screen's background is where the page must refuse it.
    await page.evaluate(() => (document.activeElement instanceof HTMLElement ? document.activeElement.blur() : undefined));
    await page.keyboard.press(skipKeyOn(await macOn(page)));
    expect(page.url()).toBe(address);
    await page.getByLabel('PIN').fill('2468');
    await page.getByRole('button', { name: 'Unlock' }).click();
    await expect(page.locator('.focus-card .card-title')).toHaveText('Locked on this one');
  } finally {
    inbox.server.inbox.pin.clear();
    await inbox.close();
  }
});

/** The key press as this browser reports it, from the constant and the platform it runs on. */
function keyEvent(mac: boolean) {
  const names = skipModifiers(mac);
  return { key: SKIP_KEY.key, code: SKIP_KEY.code, metaKey: names.includes('Meta'), ctrlKey: names.includes('Control'), altKey: names.includes('Alt'), shiftKey: names.includes('Shift') };
}

test('the key opens the next card, keeps out of every field, and refuses a held key, a composing key and an extra modifier', async ({ page }) => {
  const inbox = await startInbox();
  try {
    await inbox.agent.post({ id: 'key-1', agent: 's-key', title: 'Skip this one', priority: 'now', options: [{ id: 'o1', label: 'Yes' }] });
    await inbox.agent.post({ id: 'key-2', agent: 's-key', title: 'Land on this one', priority: 'soon', options: [{ id: 'o1', label: 'Yes' }] });
    await inbox.open(page);
    await page.locator('.q', { hasText: 'Skip this one' }).click();
    const mac = await macOn(page);
    const title = page.locator('.focus-card .card-title');
    const card = page.locator('.focus-card');
    const openSkip = () => page.locator('.q', { hasText: 'Skip this one' }).click();
    await expect(title).toHaveText('Skip this one');
    // The key itself opens the next card in queue order, as the button does.
    await page.keyboard.press(skipKeyOn(mac));
    await expect(title).toHaveText('Land on this one');
    await openSkip();
    await expect(title).toHaveText('Skip this one');
    // The page takes the key before the queue resizer, which reads the right arrow too, so the card list keeps its width.
    const width = await page.locator('.resizer').getAttribute('aria-valuenow');
    await page.locator('.resizer').focus();
    await page.keyboard.press(skipKeyOn(mac));
    await expect(title).toHaveText('Land on this one');
    expect(await page.locator('.resizer').getAttribute('aria-valuenow')).toBe(width);
    await openSkip();
    // A select and a contenteditable are fields too. A card carries neither, so the test adds them beside the card's own
    // comment box, and records whether the page took the key from each of them.
    await page.evaluate(() => {
      const box = document.querySelector('.focus-card')!;
      const select = document.createElement('select');
      select.setAttribute('aria-label', 'A select of the card');
      select.append(new Option('One'));
      const editable = document.createElement('div');
      editable.setAttribute('contenteditable', 'true');
      editable.setAttribute('aria-label', 'An editable of the card');
      editable.textContent = 'words';
      box.append(select, editable);
      (window as unknown as { taken: boolean[] }).taken = [];
      document.addEventListener('keydown', (e) => {
        if (e.key === 'Alt' || e.key === 'Shift' || e.key === 'Control' || e.key === 'Meta') return;
        (window as unknown as { taken: boolean[] }).taken.push(e.defaultPrevented);
      });
    });
    const fields = {
      textarea: card.locator('textarea').first(),
      input: page.locator('.search-field'),
      select: page.getByLabel('A select of the card'),
      contenteditable: page.getByLabel('An editable of the card'),
    };
    for (const [kind, field] of Object.entries(fields)) {
      await field.focus();
      await page.keyboard.press(skipKeyOn(mac));
      await expect(title, `${kind} holds the key`).toHaveText('Skip this one');
    }
    // The page refused every one of those presses, so each field keeps whatever the key means in it.
    expect(await page.evaluate(() => (window as unknown as { taken: boolean[] }).taken)).toEqual([false, false, false, false]);
    // A key the person holds down, and one an input method is still composing, do nothing either.
    for (const over of [{ repeat: true }, { isComposing: true }]) {
      await page.evaluate(({ key, over }) => document.dispatchEvent(new KeyboardEvent('keydown', { ...key, ...over, bubbles: true })), { key: keyEvent(mac), over });
      await expect(title).toHaveText('Skip this one');
    }
    // A modifier beyond the key's own is no part of it: the page leaves that combination alone.
    await page.locator('.focus-card .card-title').click();
    await page.keyboard.press([mac ? 'Meta' : 'Control', ...skipModifiers(mac), SKIP_KEY.key].join('+'));
    await expect(title).toHaveText('Skip this one');
    // The key without its modifiers is focus mode's, which fills the screen with this card and skips nothing.
    await page.keyboard.press('ControlOrMeta+Period');
    await expect(page.locator('.focus-card .focus-toggle')).toHaveAttribute('aria-pressed', 'true');
    await expect(title).toHaveText('Skip this one');
  } finally {
    await inbox.close();
  }
});
