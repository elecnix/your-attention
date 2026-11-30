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
}

/** Record, in the page, when Send answer is clicked, when the answer's POST resolves, and when each card title appears. */
async function watchAnswer(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const marks: { click?: number; answerStart?: number; answerEnd?: number; answerOk?: boolean; titles: { title: string; at: number }[] } = { titles: [] };
    (window as unknown as { answer: typeof marks }).answer = marks;
    const request = window.fetch.bind(window);
    window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      const at = performance.now();
      const isAnswer = /\/v1\/cards\/[^/]+\/answer$/.test(url);
      if (isAnswer) marks.answerStart = at;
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

test('the next card opens when the inbox has the answer, not on a timer after it', async ({ page }) => {
  await watchAnswer(page);
  await inbox.agent.post({ id: 'slow-one', agent: 's-latency', title: 'The slow answer', priority: 'now' });
  await inbox.agent.post({ id: 'slow-two', agent: 's-latency', title: 'A card that waits behind it', priority: 'now' });
  await inbox.open(page);
  await openCard(page, 'The slow answer');
  // A host that takes 400 ms to save the answer. The page must wait for it, and then not a tick longer.
  await page.route('**/v1/cards/*/answer', async (route) => {
    await new Promise((done) => setTimeout(done, 400));
    await route.continue();
  });
  await page.getByRole('button', { name: 'Send answer' }).click();
  await expect(page.locator('.card-title')).toHaveText('A card that waits behind it');
  const m = await marks(page);
  expect(m.answerOk).toBe(true);
  const at = titleAt(m, 'A card that waits behind it');
  // It does not move on before the inbox has the answer.
  expect(at - m.click!).toBeGreaterThan(380);
  // It moves on as soon as the answer resolves, so the wait is the request and not a pause behind it.
  expect(at - m.answerEnd!).toBeLessThan(200);
});

test('the next card opens within 400 ms of the click, about the time the answer takes', async ({ page }) => {
  await watchAnswer(page);
  await inbox.agent.post({ id: 'quick-one', agent: 's-latency', title: 'The quick answer', priority: 'now' });
  await inbox.agent.post({ id: 'quick-two', agent: 's-latency', title: 'One more card waits behind it', priority: 'now' });
  await inbox.open(page);
  await openCard(page, 'The quick answer');
  await page.getByRole('button', { name: 'Send answer' }).click();
  await expect(page.locator('.card-title')).toHaveText('One more card waits behind it');
  const m = await marks(page);
  const at = titleAt(m, 'One more card waits behind it');
  expect(at - m.click!).toBeLessThan(400);
  // The timer this replaces ran 700 ms after the answer resolved. The resolution itself is the last thing the page waits for.
  expect(at - m.answerEnd!).toBeLessThan(200);
});
