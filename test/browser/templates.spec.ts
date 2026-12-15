// The saved templates and widgets dialog: the list an agent's saves make, each version, and a version drawn with sample
// values beside its source.
import { expect, test } from '@playwright/test';
import { openDialog, startInbox, type TestInbox } from './inbox.ts';

let inbox: TestInbox;
test.beforeEach(async () => { inbox = await startInbox(); });
test.afterEach(async () => { await inbox.close(); });

const DIALOG = 'Saved templates and widgets';

const PLAN_V1 = 'root = Card([goal])\ngoal = TextContent({{goal}})';
const PLAN_V2 = 'root = Card([goal, when])\ngoal = TextContent({{goal}})\nwhen = TextContent({{when}}, "small")';

test('lists every saved template and widget with its newest version and the agent that saved it', async ({ page }) => {
  // Saved oldest first, the opposite of the list's order, and a few milliseconds apart so the times differ:
  // the newest save is the row the list shows first.
  const tick = () => new Promise((r) => setTimeout(r, 5));
  await inbox.agent.saveTemplate('older', 'root = TextContent("x")');
  await tick();
  await inbox.agent.saveTemplate('nightly', PLAN_V1, 'Say when.', { agent: 'claude:nightly-eval' });
  await tick();
  await inbox.agent.saveTemplate('nightly', PLAN_V2, 'Shorter: say when, not what.', { agent: 'claude:nightly-eval' });
  await inbox.agent.saveWidget('pull-request', 'root = Card([head])\nhead = CardHeader({{title}}, {{repo}})', undefined, { agent: 'pi:review', when: 'When a card reviews a pull request.' });
  await inbox.open(page);

  const dialog = await openDialog(page, DIALOG);
  const templates = dialog.getByRole('region', { name: 'Templates' }).getByRole('list');
  await expect(templates.getByRole('button')).toHaveCount(2);
  await expect(templates.getByRole('button').first()).toContainText('nightly');
  await expect(templates.getByRole('button').first()).toContainText('v2');
  await expect(templates.getByRole('button').first()).toContainText('claude:nightly-eval');
  // A version saved before the inbox kept its agent names no one.
  await expect(templates.getByRole('button').last()).toContainText('older');
  await expect(templates.getByRole('button').last()).toContainText('an agent not recorded');
  // A built-in widget belongs to the inbox, so no agent saved it and the list leaves it out.
  const widgets = dialog.getByRole('region', { name: 'Widgets' }).getByRole('list');
  await expect(widgets.getByRole('button')).toHaveCount(1);
  await expect(widgets).toContainText('pull-request');
  await expect(dialog).not.toContainText('mermaid');
});

test('opens a template, draws the version it shows with sample values, and keeps the note of each version', async ({ page }) => {
  await inbox.agent.saveTemplate('nightly', PLAN_V1, 'Say when.', { agent: 'claude:nightly-eval' });
  await inbox.agent.saveTemplate('nightly', PLAN_V2, 'Shorter: say when, not what.', { agent: 'claude:nightly-eval' });
  await inbox.open(page);

  const dialog = await openDialog(page, DIALOG);
  await dialog.getByRole('button', { name: /nightly/ }).click();
  await expect(dialog.getByRole('heading', { name: 'Template nightly' })).toBeVisible();
  // It opens on the newest version, with the note that version answers, and that version drawn.
  await expect(dialog).toContainText('It answers: Shorter: say when, not what.');
  await expect(dialog.getByRole('heading', { name: 'Drawn with sample values' })).toBeVisible();
  await expect(dialog.locator('.body-preview')).toContainText('goal');
  await expect(dialog.locator('.saved-source')).toContainText('when = TextContent');

  // The older version shows its own note and its own source.
  await dialog.getByRole('button', { name: 'v1', exact: true }).click();
  await expect(dialog).toContainText('It answers: Say when.');
  await expect(dialog.locator('.saved-source')).not.toContainText('when = TextContent');
  await expect(dialog.locator('.body-preview')).toContainText('goal');

  // Back to the list, and out.
  await dialog.getByRole('button', { name: 'All templates and widgets' }).click();
  await expect(dialog.getByRole('heading', { name: DIALOG })).toBeVisible();
  await dialog.getByRole('button', { name: 'Close' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('opens a widget, places it with sample values, and shows when an agent should use it', async ({ page }) => {
  await inbox.agent.saveWidget('pull-request', 'root = Card([head])\nhead = CardHeader({{title}}, {{repo}})', 'Show the repo.', { agent: 'pi:review', when: 'When a card reviews a pull request.', response: 'The answer goes to {{merge}}.' });
  await inbox.open(page);

  const dialog = await openDialog(page, DIALOG);
  await dialog.getByRole('button', { name: /pull-request/ }).click();
  await expect(dialog.getByRole('heading', { name: 'Widget pull-request' })).toBeVisible();
  await expect(dialog).toContainText('When to place it: When a card reviews a pull request.');
  await expect(dialog).toContainText('What the answer gives back: The answer goes to {{merge}}.');
  await expect(dialog).toContainText('It answers: Show the repo.');
  // Placed as a card places it: the header shows the sample values the placeholders took.
  await expect(dialog.locator('.body-preview')).toContainText('title');
  await expect(dialog.locator('.body-preview')).toContainText('repo');
});

test('says a bad version does not draw, instead of showing a card nobody could post', async ({ page }) => {
  // A body the page cannot read whole, as an inbox that had no server-side check would take.
  await inbox.agent.saveTemplate('broken', 'root = Card([nope])\nnope = NoSuchComponent("x")');
  await inbox.open(page);

  const dialog = await openDialog(page, DIALOG);
  await dialog.getByRole('button', { name: /broken/ }).click();
  await expect(dialog.locator('.body-preview-fault')).toContainText('Part of this body does not draw');
});

test('a template that places an Image draws its sample preview, with no fault', async ({ page }) => {
  await inbox.agent.saveTemplate('picture', 'root = Card([a])\na = Image("QR code for the repository", {{src}})');
  await inbox.open(page);
  const dialog = await openDialog(page, DIALOG);
  await dialog.getByRole('button', { name: /picture/ }).click();
  const preview = dialog.locator('.body-preview');
  // The sample fills the placeholder with its own name, which is no attachment and no address: the preview says so in the
  // drawing alone, and reports no fault, since a card filling it with a real picture draws.
  await expect(preview).toContainText('QR code for the repository');
  await expect(dialog.locator('.body-preview-fault')).toHaveCount(0);
});
