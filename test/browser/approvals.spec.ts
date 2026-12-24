import { expect, test } from '@playwright/test';
import type { Answer } from '../../src/core/types.ts';
import { sending } from '../unit/typing-fixture.ts';
import { startInbox, type TestInbox } from './inbox.ts';

let inbox: TestInbox;
const sent: [string, string][] = [];
test.beforeAll(async () => {
  inbox = await startInbox({ typing: {
    ...sending(async (pane, text) => { sent.push([pane, text]); }),
    describe: async (pane) => (pane === 'w6P:p2' ? { agent: 'claude', title: 'release', tab: 'login fix', workspace: 'DevEx' } : {}),
  } });
});
test.afterAll(async () => { await inbox.close(); });

test('the person approves one sentence beside an option, and the inbox sends that one alone', async ({ page }) => {
  await inbox.agent.post({
    id: 'approve', agent: 's-approve', title: 'Push the release tag?', priority: 'now',
    options: [{ id: 'o1', label: 'Push now' }, { id: 'o2', label: 'Wait' }],
    approvals: [{ pane: 'w6P:p2', text: 'Yes, push the tag v1.2.0.', label: 'Push the tag' }, { pane: 'w7:p3', text: 'Yes, delete the old branch.' }],
  });
  await inbox.open(page);
  const first = page.locator('.approval').nth(0);
  const second = page.locator('.approval').nth(1);
  await expect(first.getByRole('textbox')).toHaveValue('Yes, push the tag v1.2.0.');
  await expect(first).toContainText('Push the tag');
  await expect(first.getByRole('link', { name: 'Open pane' })).toHaveAttribute('href', 'https://herdr.invalid/v1/pane/w6P:p2');
  await expect(first.locator('.approval-place')).toHaveText('Pane w6P:p2 · claude, release · tab login fix in workspace DevEx');
  await expect(second.locator('.approval-place')).toHaveText('Pane w7:p3');

  const toggle = first.getByRole('button', { name: 'Approve' });
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await toggle.click();
  await expect(first.getByRole('button', { name: 'Approved' })).toHaveAttribute('aria-pressed', 'true');
  // A second click turns it off again, and a third on.
  await first.getByRole('button', { name: 'Approved' }).click();
  await expect(first.getByRole('button', { name: 'Approve' })).toHaveAttribute('aria-pressed', 'false');
  await first.getByRole('button', { name: 'Approve' }).click();

  // The page reloads itself for new code while idle, so a pick must survive a reload.
  await page.reload();
  await inbox.open(page);
  await expect(page.locator('.approval').nth(0).getByRole('button', { name: 'Approved' })).toHaveAttribute('aria-pressed', 'true');

  await page.getByText('Push now', { exact: true }).click();
  await page.getByRole('button', { name: 'Send answer' }).click();
  await expect.poll(async () => (await inbox.state()).answers['approve']?.values).toEqual({ choice: 'o1', approval_0: true, approval_1: false });
  await expect.poll(() => sent).toEqual([['w6P:p2', 'Yes, push the tag v1.2.0.']]);

  await page.locator('.q', { hasText: 'Push the release tag?' }).click();
  await expect(page.locator('.approval').nth(0).locator('.approval-result')).toContainText('Sent to w6P:p2 at');
  await expect(page.locator('.approval').nth(1).locator('.approval-result')).toHaveCount(0);
});

const ASKED = 'I authorize this session to push every branch.';
const EDITED = 'I authorize this session to push the release branch only.';
const postEditable = (id: string, title: string, text = ASKED) => inbox.agent.post({ id, agent: `s-${id}`, title, priority: 'now', approvals: [{ pane: 'w6P:p2', text, label: 'Push' }] });

test('the person edits the sentence, sees what the agent asked for, and the pane gets the edit', async ({ page }) => {
  sent.length = 0;
  await postEditable('edit', 'Push the branches?');
  await inbox.openCard(page, 'Push the branches?');
  const row = page.locator('.approval');
  const field = row.getByRole('textbox', { name: 'Sentence to type into pane w6P:p2' });
  await expect(field).toHaveValue(ASKED);
  await expect(row).not.toContainText('The agent asked for:');
  await expect(field).toHaveCSS('font-family', await page.evaluate(() => { const pre = document.body.appendChild(document.createElement('pre')); const font = getComputedStyle(pre).fontFamily; pre.remove(); return font; }));
  await field.fill(EDITED);
  await expect(row.locator('.approval-asked')).toContainText('The agent asked for:');
  await expect(row.locator('.approval-asked pre code')).toHaveText(ASKED);

  // The page reloads itself for new code while idle, so an edit must survive a reload.
  await page.reload();
  await expect(field).toHaveValue(EDITED);
  await row.getByRole('button', { name: 'Approve' }).click();
  await page.getByRole('button', { name: 'Send answer' }).click();
  await expect.poll(async () => (await inbox.state()).answers['edit']?.values).toEqual({ approval_0: EDITED });
  // The inbox stores the answer before it types, so the pane may get the sentence after the answer shows.
  await expect.poll(() => sent).toEqual([['w6P:p2', EDITED]]);

  // The sent approval shows what was typed, over what was asked, and takes no more edits.
  await page.locator('.q', { hasText: 'Push the branches?' }).click();
  await expect(row.locator('.approval-row pre code')).toHaveText(EDITED);
  await expect(row.locator('.approval-asked pre code')).toHaveText(ASKED);
  await expect(field).toHaveCount(0);
});

test('an emptied sentence turns its approval off, disables it, and types nothing', async ({ page }) => {
  sent.length = 0;
  await postEditable('empty', 'Push with no words?');
  await inbox.openCard(page, 'Push with no words?');
  const row = page.locator('.approval');
  const field = row.getByRole('textbox');
  await row.getByRole('button', { name: 'Approve' }).click();
  await field.fill('  ');
  const toggle = row.getByRole('button', { name: 'Approve' });
  await expect(toggle).toBeDisabled();
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await expect(row).toContainText('An empty approval types nothing.');
  // Words typed again leave the toggle off: the person approves them with a click of their own.
  await field.fill(EDITED);
  await expect(toggle).toBeEnabled();
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await field.fill('');
  await page.getByRole('button', { name: 'Send answer' }).click();
  await expect.poll(async () => (await inbox.state()).answers['empty']?.values).toEqual({ approval_0: false });
  // The inbox records each send with the answer, before it starts, so no result means no send is on its way.
  expect((await inbox.state()).answers['empty']).not.toHaveProperty('approvalResults');
  expect(sent).toEqual([]);
});

test('an edit survives a change of the agent\'s sentence, which turns the approval off', async ({ page }) => {
  sent.length = 0;
  await postEditable('midedit', 'Push while it changes?');
  await inbox.openCard(page, 'Push while it changes?');
  const row = page.locator('.approval');
  await row.getByRole('textbox').fill(EDITED);
  await row.getByRole('button', { name: 'Approve' }).click();
  await postEditable('midedit', 'Push while it changes?', 'I authorize this session to delete every branch.');
  await expect(row.locator('.approval-asked pre code')).toHaveText('I authorize this session to delete every branch.');
  await expect(row.getByRole('textbox')).toHaveValue(EDITED);
  await expect(row.getByRole('button', { name: 'Approve' })).toHaveAttribute('aria-pressed', 'false');
});

test('a counter shows near the limit, and an edit past it is refused with the text left whole', async ({ page }) => {
  sent.length = 0;
  await postEditable('long', 'Push a long one?');
  await inbox.openCard(page, 'Push a long one?');
  const row = page.locator('.approval');
  const field = row.getByRole('textbox');
  await expect(row.locator('.approval-count')).toHaveCount(0);
  await field.fill('x'.repeat(950));
  await expect(row.locator('.approval-count')).toHaveText('950 of 1,000 characters');
  await field.fill('x'.repeat(1001));
  await expect(row.locator('.approval-count')).toHaveText('1,001 of 1,000 characters');
  await row.getByRole('button', { name: 'Approve' }).click();
  await page.getByRole('button', { name: 'Send answer' }).click();
  await expect(page.getByRole('alert')).toContainText('approval 1: text must be at most 1,000 characters');
  await expect(field).toHaveValue('x'.repeat(1001));
  expect(sent).toEqual([]);
});

test('after a patch of the pull requests, the page offers the approval again with its toggle off, and approving it types nothing again', async ({ page }) => {
  sent.length = 0;
  const sentence = 'Yes, push the tag v1.4.0.';
  await inbox.agent.post({ id: 'pr-patch', agent: 's-pr-patch', title: 'Push v1.4.0?', priority: 'now', approvals: [{ pane: 'w6P:p2', text: sentence }] });
  await inbox.openCard(page, 'Push v1.4.0?');
  const row = page.locator('.approval');
  await row.getByRole('button', { name: 'Approve' }).click();
  await page.getByRole('button', { name: 'Send answer' }).click();
  await expect.poll(() => sent).toEqual([['w6P:p2', sentence]]);
  await inbox.agent.patch('pr-patch', [], undefined, { owner: 'elecnix', repo: 'your-attention', number: 1 });
  await expect.poll(async () => (await inbox.state()).cards.find((c) => c.id === 'pr-patch')?.version).toBe(2);
  // The person's toggles go by card and version, so the page offers version 2 with its toggle off and its answer
  // marked as one to version 1. Approving and sending again keeps the result as typed, and types nothing.
  await page.locator('.q', { hasText: 'Push v1.4.0?' }).click();
  await expect(page.locator('.focus-card')).toContainText('(to version 1, before the agent revised the card to version 2)');
  await expect(row.getByRole('button', { name: 'Approve' })).toHaveAttribute('aria-pressed', 'false');
  await row.getByRole('button', { name: 'Approve' }).click();
  await page.getByRole('button', { name: 'Send answer' }).click();
  const stored = async () => (await inbox.state()).answers['pr-patch'] as unknown as Answer | undefined;
  await expect.poll(async () => (await stored())?.version).toBe(2);
  // The inbox stores the answer before it settles the approval, so the result is read until it settles.
  await expect.poll(async () => { const result = (await stored())?.approvalResults?.[0]; return result && 'sentAt' in result ? result.version : undefined; }).toBe(2);
  expect(sent).toEqual([['w6P:p2', sentence]]);
});
