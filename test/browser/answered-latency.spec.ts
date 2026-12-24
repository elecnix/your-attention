// How long an answer takes to reach the next card, measured in the page's own clock. The page holds the next card before
// the person clicks, so this is the part of the wait that belongs to the page: the answer's request, and whatever the
// page does after it resolves.
import { expect, test, type Page } from '@playwright/test';
import { startInbox, type TestInbox } from './inbox.ts';

let inbox: TestInbox;
test.beforeAll(async () => { inbox = await startInbox(); });
test.afterAll(async () => { await inbox.close(); });

interface Latency {
  click?: number;
  answerStart?: number;
  answerEnd?: number;
  answerOk?: boolean;
  titles: { title: string; at: number }[];
  frames: number[];
  states: number[];
}

/** Record, in the page, when Send answer is clicked, when the answer's POST resolves, and when each card title appears. */
async function watchAnswer(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const marks: { click?: number; answerStart?: number; answerEnd?: number; answerOk?: boolean; titles: { title: string; at: number }[]; frames: number[]; states: number[] } = { titles: [], frames: [], states: [] };
    (window as unknown as { answer: typeof marks }).answer = marks;
    // Every frame the page draws, so a test can say which one the next card arrived in.
    const frame = () => { marks.frames.push(performance.now()); requestAnimationFrame(frame); };
    requestAnimationFrame(frame);
    const request = window.fetch.bind(window);
    window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      const at = performance.now();
      const isAnswer = /\/v1\/cards\/[^/]+\/answer$/.test(url);
      if (isAnswer) marks.answerStart = at;
      // Every read of the whole state, which one answer used to make twice.
      if (/\/v1\/state$/.test(url)) marks.states.push(at);
      const settled = (ok: boolean) => { if (!isAnswer) return; marks.answerEnd = performance.now(); marks.answerOk = ok; };
      const sent = request(input, init);
      sent.then(() => settled(true), () => settled(false));
      return sent;
    };
    // Only the button's own text, so a click inside the card's form is not the send.
    document.addEventListener('click', (e) => {
      const el = e.target instanceof Element ? e.target.closest('button') : null;
      if (el && el.textContent.trim() === 'Send answer') marks.click = performance.now();
    }, true);
    new MutationObserver(() => {
      const title = document.querySelector('.card-title')?.textContent;
      const last = marks.titles[marks.titles.length - 1];
      if (title && title !== (last && last.title)) marks.titles.push({ title, at: performance.now() });
    }).observe(document, { subtree: true, childList: true, characterData: true });
  });
}

const marks = (page: Page) => page.evaluate(() => (window as unknown as { answer: Latency }).answer);
const titleAt = (m: Latency, title: string) => m.titles.find((t) => t.title === title)!.at;

/** Open the card named `first` from the queue, so it is the card on screen when the person answers it. */
async function openCard(page: Page, first: string): Promise<void> {
  await page.locator('.q', { hasText: first }).click();
  await expect(page.locator('.card-title')).toHaveText(first);
}

/** How many frames the page drew between the click and the moment the title changed. */
const framesBetween = (m: Latency, from: number, to: number) => m.frames.filter((t) => t > from && t <= to).length;

test('the next card draws in the same frame as the click, before the answer comes back', async ({ page }) => {
  await watchAnswer(page);
  await inbox.agent.post({ id: 'frame-one', agent: 's-latency', title: 'The card that goes', priority: 'now' });
  await inbox.agent.post({ id: 'frame-two', agent: 's-latency', title: 'The card that comes next', priority: 'now' });
  await inbox.open(page);
  await openCard(page, 'The card that goes');
  // A host that answers only when the test lets it, after the next card is on screen. Nothing the page draws waits for it.
  let release = () => {};
  const held = new Promise<void>((done) => { release = done; });
  await page.route('**/v1/cards/*/answer', async (route) => {
    await held;
    await route.continue();
  });
  // The CPU time of the page's main thread, which does not grow while a CPU quota holds the process back.
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Performance.enable', { timeDomain: 'threadTicks' });
  const cpuMs = async () => (await cdp.send('Performance.getMetrics')).metrics.find((x) => x.name === 'TaskDuration')!.value * 1000;
  const before = await cpuMs();
  await page.getByRole('button', { name: 'Send answer' }).click();
  await expect(page.locator('.card-title')).toHaveText('The card that comes next');
  const cpu = (await cpuMs()) - before;
  const m = await marks(page);
  const at = titleAt(m, 'The card that comes next');
  // For the log of a run on another machine, whose CPU may be slower than the one the limit below was measured on.
  console.log(`page CPU to draw the next card: ${cpu.toFixed(0)} ms`);
  // The next card arrives within two frames of the click, which is one draw of the page.
  expect(framesBetween(m, m.click!, at)).toBeLessThanOrEqual(2);
  // And the page does little work to draw it: 47 to 70 ms of CPU on the machine this was measured on, both at full speed and at a quarter of one CPU.
  // A page that first does 200 ms of work of its own comes to about 260 ms, and it can draw no frame to count meanwhile.
  expect(cpu).toBeLessThan(150);
  // It reads no state first either: the card comes from what the page already holds.
  expect(m.states.filter((t) => t > m.click! && t <= at)).toEqual([]);
  // And the answer has not come back yet: the page draws from what it already has.
  expect(m.answerEnd).toBeUndefined();
  // The test lets the held answer finish before it ends, so it never lands in the inbox a later test reads.
  release();
  await expect.poll(async () => (await inbox.detail('frame-one')).answer?.savedAt ?? 0).toBeGreaterThan(0);
});

test('an answer the inbox refuses puts the card back, with its text and the reason', async ({ page }) => {
  await watchAnswer(page);
  await inbox.agent.post({ id: 'refused', agent: 's-latency', title: 'The answer that fails', priority: 'now' });
  await inbox.agent.post({ id: 'refused-next', agent: 's-latency', title: 'A card it opens anyway', priority: 'now' });
  await inbox.open(page);
  await openCard(page, 'The answer that fails');
  await page.locator('.focus-card textarea').fill('Keep this text.');
  await page.route('**/v1/cards/*/answer', async (route) => {
    await new Promise((done) => setTimeout(done, 300));
    await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'the inbox is out of room' }) });
  });
  await page.getByRole('button', { name: 'Send answer' }).click();
  await expect(page.locator('.card-title')).toHaveText('A card it opens anyway');
  // The refusal puts the card back, and it says why nothing was stored.
  await expect(page.locator('.card-title')).toHaveText('The answer that fails');
  await expect(page.locator('.focus-card .note.warn')).toContainText('the inbox is out of room');
  await expect(page.locator('.focus-card textarea')).toHaveValue('Keep this text.');
  // The card still waits, and the inbox kept no answer for it.
  await expect(page.locator('.queue')).toContainText('Waiting for you');
  expect((await inbox.state()).answers['refused']).toBeUndefined();
  expect((await inbox.state()).states['refused']).toBe('open');
});

test('two answers in a row both reach the agent', async ({ page }) => {
  const heard = inbox.listen('s-latency');
  await inbox.agent.post({ id: 'burst-one', agent: 's-latency', title: 'The first of two', priority: 'now' });
  await inbox.agent.post({ id: 'burst-two', agent: 's-latency', title: 'The second of two', priority: 'now' });
  await inbox.agent.post({ id: 'burst-three', agent: 's-latency', title: 'The card after both', priority: 'now' });
  await inbox.open(page);
  await openCard(page, 'The first of two');
  // Both answers are in flight at once, so the second click happens before the first one's reply.
  await page.route('**/v1/cards/*/answer', async (route) => {
    await new Promise((done) => setTimeout(done, 300));
    await route.continue();
  });
  await page.getByRole('button', { name: 'Send answer' }).click();
  await expect(page.locator('.card-title')).toHaveText('The second of two');
  await page.locator('.focus-card textarea').fill('And the second.');
  await page.getByRole('button', { name: 'Send answer' }).click();
  await expect(page.locator('.card-title')).toHaveText('The card after both');
  await expect.poll(async () => Object.keys((await inbox.state()).answers).filter((id) => id.startsWith('burst-')).sort()).toEqual(['burst-one', 'burst-two']);
  const second = heard.events.filter((e) => e.type === 'answer').at(-1);
  expect(second?.type === 'answer' && second.answer.comment).toBe('And the second.');
});

test('one answer reads the whole state once, not once per change it causes', async ({ page }) => {
  await watchAnswer(page);
  // The agent's stream is open, so the inbox sends the delivery change as well as the save that answers a card.
  inbox.listen('s-latency');
  await inbox.agent.post({ id: 'once-one', agent: 's-latency', title: 'The card answered once', priority: 'now' });
  await inbox.agent.post({ id: 'once-two', agent: 's-latency', title: 'The card that follows it', priority: 'now' });
  await inbox.open(page);
  await openCard(page, 'The card answered once');
  // Nothing else is happening on this inbox, so every state read from here on belongs to this answer.
  await page.evaluate(() => { (window as unknown as { answer: Latency }).answer.states.length = 0; });
  await page.getByRole('button', { name: 'Send answer' }).click();
  await expect(page.locator('.card-title')).toHaveText('The card that follows it');
  // The answer reaches the agent, which is the second of the two changes the inbox sends for one answer.
  await expect.poll(async () => (await inbox.detail('once-one')).answer?.deliveredAt ?? 0).toBeGreaterThan(0);
  await page.waitForTimeout(600);
  const m = await marks(page);
  expect(m.states).toHaveLength(1);
});
