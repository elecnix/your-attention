// The Agent chip on a card opens a dialog that sends that agent a message. A message is a card on the agent's stream,
// which is how the Agents section already sends one, so both use POST /v1/send and one place says why a send failed.
import { expect, test, type Page } from '@playwright/test';
import { cardEvents } from '../unit/fixture.ts';
import { startInbox, type TestInbox } from './inbox.ts';

let inbox: TestInbox;
test.beforeEach(async () => {
  inbox = await startInbox();
  await inbox.agent.post({ id: 'am-card', agent: 'claude:am', title: 'Deploy the preview?', origin: { harness: 'claude-code', name: 'storage' }, tags: { topic: 'deploy' } });
});
test.afterEach(async () => { await inbox.close(); });

const chip = (page: Page) => page.locator('.focus-card .tag.agent');
const label = (page: Page) => chip(page).getByRole('button', { name: 'Agent: storage' });
const dialog = (page: Page) => page.getByRole('dialog', { name: 'Send a card to storage' });
const field = (page: Page) => dialog(page).getByRole('textbox', { name: 'Message' });
const send = (page: Page) => dialog(page).getByRole('button', { name: 'Send', exact: true });

/** The card whose agent the dialog is opened for, read in the focus pane. */
async function readCard(page: Page): Promise<void> {
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Deploy the preview?' }).click();
}

/** The dialog, open and waiting for a message. */
async function openDialog(page: Page): Promise<void> {
  await readCard(page);
  await label(page).click();
  await expect(dialog(page)).toBeVisible();
}

test('the agent chip opens a message dialog that names the agent of the card it sits on', async ({ page }) => {
  // A second card from another session: the chip of either one must address its own agent, never the newest.
  await inbox.agent.post({ id: 'am-other', agent: 'pi:other', title: 'Which region first?', origin: { harness: 'pi', name: 'release' } });
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Deploy the preview?' }).click();

  // The label reads as the chip it always was, and says what a click does.
  const button = label(page);
  await expect(button).toHaveText('Agent: storage');
  await expect(button).toHaveAttribute('aria-haspopup', 'dialog');
  await expect(button).toHaveAttribute('title', 'Send storage a card');
  await button.click();

  await expect(dialog(page)).toBeVisible();
  await expect(dialog(page)).toContainText("Your message goes to storage, and arrives as a card on that agent's stream.");
  // Focus lands in the field, so the person types without reaching for the mouse.
  await expect(field(page)).toBeFocused();
  // The pin beside the chip still pins, and opens no dialog of its own.
  await page.keyboard.press('Escape');
  await expect(dialog(page)).toHaveCount(0);
  await chip(page).getByRole('button', { name: 'Pin agent storage to the top' }).click();
  await expect(chip(page).getByRole('button', { name: 'Unpin agent storage' })).toHaveAttribute('aria-pressed', 'true');
  await expect(dialog(page)).toHaveCount(0);

  // The other card names its own agent in the same dialog.
  await page.locator('.q', { hasText: 'Which region first?' }).click();
  await chip(page).getByRole('button', { name: 'Agent: release' }).click();
  await expect(page.getByRole('dialog', { name: 'Send a card to release' })).toBeVisible();
  await expect(page.getByRole('dialog', { name: 'Send a card to release' })).toContainText('Your message goes to release,');
  await expect(page.getByRole('dialog', { name: 'Send a card to release' })).not.toContainText('storage');
});

test('Escape closes the dialog and puts focus back on the chip that opened it', async ({ page }) => {
  await openDialog(page);
  await field(page).fill('A message I decided not to send.');
  await page.keyboard.press('Escape');
  await expect(dialog(page)).toHaveCount(0);
  await expect(label(page)).toBeFocused();
});

test('Cancel closes the dialog and puts focus back on the chip that opened it', async ({ page }) => {
  await openDialog(page);
  await field(page).fill('A message I decided not to send.');
  await dialog(page).getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog(page)).toHaveCount(0);
  await expect(label(page)).toBeFocused();
});

test('Tab stays inside the dialog, from the field to Send to Cancel and back to the field', async ({ page }) => {
  await openDialog(page);
  await expect(field(page)).toBeFocused();
  // An empty field cannot be sent, so the disabled Send stays out of the tab order until there is something to send.
  await page.keyboard.press('Tab');
  await expect(dialog(page).getByRole('button', { name: 'Cancel' })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(field(page)).toBeFocused();
  await field(page).fill('Please rebase on main.');
  await page.keyboard.press('Tab');
  await expect(send(page)).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(dialog(page).getByRole('button', { name: 'Cancel' })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(field(page)).toBeFocused();
});

test('a send the inbox refuses says why and keeps what the person wrote', async ({ page }) => {
  await page.route('**/v1/send', (route) => route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'the inbox is restarting' }) }));
  await openDialog(page);
  await field(page).fill('Please rebase on main.\nThe deploy needs the fix.');
  await send(page).click();

  // The dialog stays, the reason reads in it, and the message is where the person left it.
  await expect(dialog(page)).toContainText('The card did not go: the inbox is restarting');
  await expect(dialog(page).getByRole('alert')).toHaveText('The card did not go: the inbox is restarting');
  await expect(field(page)).toHaveValue('Please rebase on main.\nThe deploy needs the fix.');
  // Nothing went, so the card says nothing about a send.
  await expect(page.locator('.focus-card .head-who')).not.toContainText('Sent to storage');
});

test('a send that goes closes the dialog, the card says the agent has it, and the agent receives the card', async ({ page }) => {
  const stream = inbox.listen('claude:am');
  await expect.poll(() => inbox.server.inbox.isOnline('claude:am')).toBe(true);
  await openDialog(page);
  await field(page).fill('Please rebase on main.\nThe deploy needs the fix.');
  await send(page).click();

  await expect(dialog(page)).toHaveCount(0);
  await expect(label(page)).toBeFocused();
  await expect(page.locator('.focus-card .head-who')).toContainText('Sent to storage: the card is on its stream now.');
  await expect.poll(() => cardEvents(stream.events).length).toBe(1);
  expect(cardEvents(stream.events)[0]?.card.title).toBe('Please rebase on main.');
  expect(cardEvents(stream.events)[0]?.card.text).toBe('The deploy needs the fix.');
  expect(cardEvents(stream.events)[0]?.card.agent).toBe('claude:am');
});

test('a send to an agent that is offline says the card waits, and the session receives it when it connects', async ({ page }) => {
  await openDialog(page);
  await field(page).fill('Ping me when the run is done.');
  await send(page).click();

  await expect(dialog(page)).toHaveCount(0);
  await expect(page.locator('.focus-card .head-who')).toContainText('Waiting for storage: it is offline, so the card arrives when its session connects.');

  const stream = inbox.listen('claude:am');
  await expect.poll(() => cardEvents(stream.events).length).toBe(1);
  expect(cardEvents(stream.events)[0]?.card.title).toBe('Ping me when the run is done.');
});
