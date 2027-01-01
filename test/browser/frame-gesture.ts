// What the specs of an HTML card's click guard share.
import type { Locator, Page } from '@playwright/test';

export const REFUSED = 'The page could not confirm that this came from you. Press the button in the card again, or use Send answer below.';

/** What the page says of a card that sent something while a PDF was open. */
export const PDF_OPEN = 'The card did not send anything, because a PDF is open. Close the PDF and press the button in the card again, or use Send answer below.';

/** Open or close the PDF of the card. It starts closed beside an HTML card. */
export const togglePdf = (page: Page) => page.locator('.file-toggle').click();

/** The page's console lines, as they arrive. */
export function consoleLines(page: Page): string[] {
  const lines: string[] = [];
  page.on('console', (m) => lines.push(m.text()));
  return lines;
}

/** The lines that say the page ignored a message of this card's frame, for this reason. */
export const ignored = (lines: string[], id: string, why: string) => lines.filter((l) => l.includes('no user activation') && (l.match(new RegExp(`card ${id} \\(([^)]*)\\)`))?.[1] ?? '').split(', ').includes(why));

/** Where to click inside an element, measured before a test stops touching the page. Playwright's own checks give the
 * page a user activation that no event shows, so between the clicks a test reads only the console, requests and inbox. */
export async function centre(locator: Locator): Promise<{ x: number; y: number }> {
  await locator.scrollIntoViewIfNeeded();
  const box = await locator.boundingBox();
  if (!box) throw new Error('nothing to click');
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

// The page refuses a click in the card within a quarter second of its load, by design (see SPEC.md, the html field), so
// a test that clicks at machine speed waits out that quarter second first.
export const pastLoadWindow = (page: Page) => page.waitForFunction(() => {
  const nav = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
  return !!nav && nav.loadEventEnd > 0 && performance.now() - nav.loadEventEnd > 300;
});
