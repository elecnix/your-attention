// A click on the page itself activates it, and that activation never passes for a click inside an HTML card.
import { expect, test } from '@playwright/test';
import { startInbox, type TestInbox } from './inbox.ts';
import { centre, consoleLines, ignored, pastLoadWindow, REFUSED } from './frame-gesture.ts';

// A trace's DOM snapshots run a script in the page, which gives the page a user activation of its own. The test would then
// sometimes no longer measure the person's click, so the snapshots are off. The trace keeps its actions, console lines and
// screenshots, but not its requests. The setting holds for a whole file, so this test has a file of its own.
test.use({ trace: { mode: 'retain-on-failure', snapshots: false } });

let inbox: TestInbox;
test.beforeEach(async () => {
  inbox = await startInbox();
  await inbox.server.inbox.setSettings({ allowHtml: true });
});
test.afterEach(async () => { await inbox.close(); });

test('ignores an answer message sent while only the page itself holds a user activation', async ({ page }) => {
  const lines = consoleLines(page);
  // The card answers as soon as it can, and again with its own field focused once the page's 'fill' message says the frame
  // has loaded. Neither waits on a clock.
  const html = "<input id=i><script>yourAttention.answer({colour:'blue'},'');"
    + "addEventListener('message',function(e){if(e.data&&e.data.yourAttention==='fill'){document.getElementById('i').focus();yourAttention.answer({colour:'red'},'')}})</script>";
  await inbox.agent.post({ id: 'page-gesture', agent: 's-gesture', title: 'Pick a shade', html, priority: 'later' });
  await inbox.agent.post({ id: 'first', agent: 's-gesture-2', title: 'Another card', text: 'Read me first.', priority: 'now' });
  await page.goto(`${inbox.server.url}/#token=${inbox.server.ownerToken}`);
  // The page shows the other card, so the person's click on the queue is what loads this card's frame.
  await expect(page.locator('.focus-card .card-title')).toHaveText('Another card');
  // The load counts as a gesture too, so the click comes after it, where only the click explains the refusal.
  await pastLoadWindow(page);
  const at = await centre(page.locator('.q', { hasText: 'Pick a shade' }));
  // A raw click, so nothing else runs in the page after it.
  await page.mouse.click(at.x, at.y);
  await expect.poll(() => ignored(lines, 'page-gesture', 'page-activation').length, { timeout: 15_000 }).toBe(1);
  expect(ignored(lines, 'page-gesture', 'no-focus')).toHaveLength(1);
  expect((await inbox.state()).answers['page-gesture']).toBeUndefined();
  await expect(page.locator('.html-refused')).toHaveText(REFUSED);
});
