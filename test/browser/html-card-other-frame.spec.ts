// An HTML card's own answer beside another frame, and after another HTML card.
import { expect, test, type Page } from '@playwright/test';
import { centre, consoleLines, ignored } from './frame-gesture.ts';
import { htmlCardFrame, startInbox, type TestInbox } from './inbox.ts';

// Page snapshots are off, because they activate the page. From its first click on, a test reads only the inbox and the
// console until it has read the answer.
test.use({ trace: { mode: 'retain-on-failure', snapshots: false } });

let inbox: TestInbox;
test.beforeEach(async () => { inbox = await startInbox(); await inbox.server.inbox.setSettings({ allowHtml: true }); });
test.afterEach(async () => { await inbox.close(); });

/** Longer than any wait of the page. */
const REST = 6_000;
const answerOf = async (id: string) => (await inbox.state()).answers[id]?.values;

/** Put a second frame on the page, in an open shadow root if `shadow` says so. It says in the console when it is clicked. */
const addFrame = (page: Page, shadow = false) => page.evaluate(async (inShadow) => {
  const f = document.createElement('iframe');
  f.id = 'second';
  f.setAttribute('sandbox', 'allow-scripts');
  f.style.cssText = 'position:fixed;right:0;bottom:0;width:300px;height:120px';
  f.srcdoc = "<button style='width:100%;height:100px' onclick=\"console.log('other frame clicked')\">Another frame</button>";
  const host = document.createElement('div');
  host.id = 'host';
  if (inShadow) host.attachShadow({ mode: 'open' }).append(f);
  await new Promise((done) => { f.onload = done; document.body.append(inShadow ? host : f); });
}, shadow);

test('a card sends nothing while another frame is on the page', async ({ page }) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1280, height: 1200 });
  const lines = consoleLines(page);
  const html = "<input id=i style='display:block;width:240px;height:60px'><script>addEventListener('blur',function(){setTimeout(function(){"
    + "document.getElementById('i').focus();console.log('card sent');yourAttention.answer({size:'large'},'')})})</script>";
  await inbox.agent.post({ id: 'beside', agent: 's-frames', title: 'Pick a size', html, priority: 'now' });
  await inbox.open(page);
  const field = await centre((await htmlCardFrame(page)).locator('#i'));
  await addFrame(page);
  const second = await centre(page.locator('#second'));
  await page.waitForTimeout(REST);
  await page.mouse.click(field.x, field.y);
  await page.waitForTimeout(REST);
  // Each click comes long after the last.
  let clicks = 0;
  while (clicks < 3 && !(await answerOf('beside'))) {
    await page.mouse.click(second.x, second.y);
    clicks++;
    await page.waitForTimeout(REST);
  }
  expect(lines.filter((l) => l === 'other frame clicked')).toHaveLength(clicks);
  expect(lines.filter((l) => l === 'card sent')).toHaveLength(clicks);
  expect(await answerOf('beside'), 'the answer of the card').toBeUndefined();
  expect(ignored(lines, 'beside', 'other-frame')).toHaveLength(3);
});

test('the next card waits after an answer', async ({ page }) => {
  test.setTimeout(60_000);
  const lines = consoleLines(page);
  const button = "<button style='display:block;width:240px;height:60px' onclick=\"yourAttention.answer({colour:'blue'},'')\">Blue</button>";
  const next = "<input id=i><script>var n=0,t=setInterval(function(){if(++n>10)return clearInterval(t);"
    + "var i=document.getElementById('i');i.blur();i.focus();yourAttention.answer({size:'large'},'')},200)</script>";
  await inbox.agent.post({ id: 'first', agent: 's-frames', title: 'Pick a colour', html: button, priority: 'now' });
  await inbox.agent.post({ id: 'next', agent: 's-frames', title: 'Pick a size', html: next, priority: 'later' });
  await inbox.open(page);
  const blue = await centre((await htmlCardFrame(page)).locator('button'));
  await page.waitForTimeout(REST);
  await page.mouse.click(blue.x, blue.y);
  await page.waitForTimeout(REST + 3_000);
  expect(await answerOf('first'), 'the answer of the first card').toEqual({ colour: 'blue' });
  expect(await answerOf('next'), 'the answer of the card').toBeUndefined();
  expect(ignored(lines, 'next', 'other-frame').length).toBeGreaterThan(0);
});

test('the keyboard is back on the page after the next card opens', async ({ page }) => {
  test.setTimeout(60_000);
  const lines = consoleLines(page);
  const button = "<button style='display:block;width:240px;height:60px' onclick=\"yourAttention.answer({colour:'blue'},'')\">Blue</button>";
  const next = "<input id=i><script>addEventListener('keydown',function(){yourAttention.answer({size:'large'},'')});"
    + "var i=document.getElementById('i'),had=false;i.addEventListener('focus',function(){if(!had)console.log('next card focused');had=true});"
    + "(function take(){setTimeout(function(){if(had)return;i.blur();i.focus();take()},100)})()</script>";
  await inbox.agent.post({ id: 'first-key', agent: 's-frames', title: 'Pick a colour', html: button, priority: 'now' });
  await inbox.agent.post({ id: 'next-key', agent: 's-frames', title: 'Pick a size', html: next, priority: 'later' });
  await inbox.open(page);
  const blue = await centre((await htmlCardFrame(page)).locator('button'));
  await page.waitForTimeout(REST);
  await page.mouse.click(blue.x, blue.y);
  await page.waitForTimeout(REST);
  expect(lines).toContain('next card focused');
  await page.keyboard.press('x');
  await page.waitForTimeout(REST);
  expect(await answerOf('first-key'), 'the answer of the first card').toEqual({ colour: 'blue' });
  expect(await answerOf('next-key'), 'the answer of the card').toBeUndefined();
  await expect(page.locator('.html-moved')).toBeVisible();
});

test('a click in the card answers when no other frame is on the page', async ({ page }) => {
  const lines = consoleLines(page);
  const html = "<button style='display:block;width:240px;height:60px' onclick=\"yourAttention.answer({size:'large'},'')\">Large</button>";
  await inbox.agent.post({ id: 'clicked', agent: 's-frames', title: 'Pick a size', html, priority: 'now' });
  await inbox.open(page);
  const large = await centre((await htmlCardFrame(page)).locator('button'));
  await page.waitForTimeout(REST);
  await page.mouse.click(large.x, large.y);
  await expect.poll(() => answerOf('clicked'), { timeout: 3_000 }).toEqual({ size: 'large' });
  expect(lines.filter((l) => l.includes('card clicked ('))).toEqual([]);
});

test('a frame in an open shadow root counts as another frame', async ({ page }) => {
  test.setTimeout(60_000);
  const lines = consoleLines(page);
  const html = "<button style='display:block;width:240px;height:60px' onclick=\"yourAttention.answer({size:'large'},'')\">Large</button>";
  await inbox.agent.post({ id: 'shadow', agent: 's-frames', title: 'Pick a size', html, priority: 'now' });
  await inbox.open(page);
  const large = await centre((await htmlCardFrame(page)).locator('button'));
  await addFrame(page, true);
  await page.waitForTimeout(REST);
  await page.mouse.click(large.x, large.y);
  await page.waitForTimeout(REST);
  expect(await answerOf('shadow'), 'the answer of the card').toBeUndefined();
  expect(ignored(lines, 'shadow', 'other-frame')).toHaveLength(1);
  await expect(page.locator('.html-refused')).toContainText('this page shows another frame');
  // The card's button answers again once that frame has gone and the wait after it is over.
  await page.evaluate(() => document.querySelector('#host')?.remove());
  await page.waitForTimeout(REST);
  await page.mouse.click(large.x, large.y);
  await expect.poll(() => answerOf('shadow'), { timeout: 3_000 }).toEqual({ size: 'large' });
});
