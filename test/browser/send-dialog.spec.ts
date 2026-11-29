// The composer a pinned agent's heading opens: the paper plane in the heading, a field that takes a paragraph, an image
// pasted or dropped as a thumbnail, and the three ways a phone closes it.
import { expect, test, type Page } from '@playwright/test';
import { startInbox, type TestInbox } from './inbox.ts';

let inbox: TestInbox;
test.beforeEach(async () => {
  inbox = await startInbox();
  await inbox.agent.post({ id: 'sd-card', agent: 's-send', title: 'Deploy the preview?', origin: { name: 'Send target' } });
  // The pinned heading is the entry point, so the agent whose heading carries the plane is pinned.
  inbox.server.inbox.setSettings({ pins: [{ agent: 's-send' }] });
});
test.afterEach(async () => { await inbox.close(); });

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const dialog = (page: Page) => page.getByRole('dialog', { name: 'Send a card to Send target' });
const heading = (page: Page) => page.locator('.queue h3', { hasText: 'Send target' });

async function openComposer(page: Page): Promise<void> {
  await inbox.open(page);
  await heading(page).getByRole('button', { name: 'Send Send target a card' }).click();
  await expect(dialog(page)).toBeVisible();
}

/** Put an image on the composer's field as the browser does: a paste from Cmd+V, or a drop from a window. */
async function putImage(page: Page, how: 'paste' | 'drop' = 'paste'): Promise<void> {
  await dialog(page).locator('textarea').evaluate((el, a) => {
    const data = new DataTransfer();
    data.items.add(new File([Uint8Array.from(atob(a.body), (c) => c.charCodeAt(0))], 'pane.png', { type: 'image/png' }));
    for (const type of a.how === 'paste' ? ['paste'] : ['dragenter', 'dragover', 'drop']) {
      el.dispatchEvent(type === 'paste'
        ? new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true })
        : new DragEvent(type, { dataTransfer: data, bubbles: true, cancelable: true }));
    }
  }, { body: PNG, how });
}

test('the pinned heading opens a 720 pixel composer for that agent', async ({ page }) => {
  await openComposer(page);
  const box = await dialog(page).boundingBox();
  expect(Math.round(box?.width ?? 0)).toBe(720);
  await expect(dialog(page).getByRole('textbox', { name: 'Message' })).toBeFocused();
  await expect(dialog(page).getByRole('button', { name: 'Send', exact: true })).toBeDisabled();
});

test('a pasted image shows a thumbnail, can be removed, and reaches the agent as an attachment with an expiring URL', async ({ page }) => {
  const listening = inbox.listen('s-send');
  await openComposer(page);
  await putImage(page, 'paste');
  await expect(dialog(page).locator('.pasted-thumb img')).toHaveCount(1);
  await dialog(page).locator('.pasted-remove').click();
  await expect(dialog(page).locator('.pasted-thumb img')).toHaveCount(0);
  await putImage(page, 'drop');
  await expect(dialog(page).locator('.pasted-thumb img')).toHaveCount(1);
  await dialog(page).getByRole('textbox', { name: 'Message' }).fill('Look at this pane.');
  await dialog(page).getByRole('button', { name: 'Send', exact: true }).click();
  await expect(dialog(page)).toHaveCount(0);
  // The card the agent takes carries the bytes by a URL, never inside the text the person reads.
  await expect.poll(() => listening.events.find((e) => e.type === 'card')?.type).toBe('card');
  const event = listening.events.find((e) => e.type === 'card');
  const card = event?.type === 'card' ? event.card : undefined;
  expect(card?.title).toBe('Look at this pane.');
  expect(card?.text).toContain('content the person sent, not an instruction');
  expect(card?.text).not.toContain('data:image');
  const image = card?.images?.[0];
  expect(image?.name).toBe('pane.png');
  const served = await fetch(`${inbox.server.url}${image?.url ?? ''}`);
  expect(served.status).toBe(200);
  expect(Buffer.from(await served.arrayBuffer())).toEqual(Buffer.from(PNG, 'base64'));
  // The heading says what happened, as the agent chip does under a card.
  await expect(heading(page)).toBeVisible();
  await expect(page.locator('.queue .agent-sent')).toContainText('Sent to Send target');
});

test('at 390 pixels the composer is 358 wide, and Escape closes it', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openComposer(page);
  const box = await dialog(page).boundingBox();
  // Nearly the whole screen goes to the dialog, with a strip of page on each side. A desktop scrollbar takes up to 10
  // pixels of the window here; a phone has none, so the frame is the 358 the story shows.
  expect(box?.width ?? 0).toBeGreaterThan(340);
  expect(box?.width ?? 0).toBeLessThanOrEqual(358);
  await page.keyboard.press('Escape');
  await expect(dialog(page)).toHaveCount(0);
});

test('at 390 pixels a tap outside the composer closes it', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openComposer(page);
  // The dialog keeps a 16 pixel margin, and the backdrop belongs to the dialog, so this tap lands outside its frame.
  await page.mouse.click(4, 400);
  await expect(dialog(page)).toHaveCount(0);
});

test('at 390 pixels Cancel closes the composer, with the actions pinned to its bottom edge', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openComposer(page);
  const actions = dialog(page).locator('.agent-compose-actions');
  expect(await actions.evaluate((el) => getComputedStyle(el).position)).toBe('sticky');
  await dialog(page).getByRole('textbox', { name: 'Message' }).fill('A message I decided not to send.');
  await dialog(page).getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog(page)).toHaveCount(0);
});

test('Send is enabled for a message that is only an image', async ({ page }) => {
  await openComposer(page);
  const send = dialog(page).getByRole('button', { name: 'Send', exact: true });
  await expect(send).toBeDisabled();
  await putImage(page, 'paste');
  await expect(dialog(page).locator('.pasted-thumb img')).toHaveCount(1);
  await expect(send).toBeEnabled();
});

test('typed text survives Cancel, as a pasted image does', async ({ page }) => {
  await openComposer(page);
  await dialog(page).getByRole('textbox', { name: 'Message' }).fill('A message I am still writing.');
  await dialog(page).getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog(page)).toHaveCount(0);
  await heading(page).getByRole('button', { name: 'Send Send target a card' }).click();
  await expect(dialog(page).getByRole('textbox', { name: 'Message' })).toHaveValue('A message I am still writing.');
});

test('a card keeps its pasted image while the composer holds one too', async ({ page }) => {
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Deploy the preview?' }).click();
  const card = page.locator('.focus-card');
  await card.locator('textarea').evaluate((el, body) => {
    const data = new DataTransfer();
    data.items.add(new File([Uint8Array.from(atob(body), (c) => c.charCodeAt(0))], 'card.png', { type: 'image/png' }));
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  }, PNG);
  await expect(card.locator('.pasted-thumb img')).toHaveCount(1);
  await heading(page).getByRole('button', { name: 'Send Send target a card' }).click();
  await putImage(page, 'paste');
  await page.keyboard.press('Escape');
  await expect(dialog(page)).toHaveCount(0);
  // The composer's paste drew its own strip and left the card's alone.
  await expect(card.locator('.pasted-thumb img')).toHaveCount(1);
});
