// Draws one PNG per Storybook story, at the size the operator reads the inbox, in dark mode. A phone story is drawn at
// the phone's own size.
// Run it after the stories are built: npm run storybook:build, then
//   node --disable-warning=ExperimentalWarning scripts/story-shot.ts OUT_DIR [STORY_ID ...]
// The stories it draws by default are the ones of the send-dialog mockup.
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from '@playwright/test';
import { serveStories } from '../test/browser/stories-server.ts';

const STORIES = [
  'send-dialog--entry-today',
  'send-dialog--entry-with-send-closed',
  'send-dialog--empty-composer',
  'send-dialog--open-over-page',
  'send-dialog--pasted-image-and-text',
  'send-dialog--phone-composer',
];
// The size each story is drawn at, and the laptop size for every story not named here.
const SIZES: Record<string, { width: number; height: number }> = {
  'send-dialog--phone-composer': { width: 390, height: 844 },
};
const LAPTOP = { width: 1440, height: 900 };

const [outDir, ...given] = process.argv.slice(2);
if (!outDir) {
  console.error('usage: story-shot.ts OUT_DIR [STORY_ID ...]');
  process.exit(2);
}
fs.mkdirSync(outDir, { recursive: true });

const storybook = await serveStories();
const browser = await chromium.launch();
try {
  for (const id of given.length ? given : STORIES) {
    const page = await browser.newPage({ viewport: SIZES[id] ?? LAPTOP, colorScheme: 'dark' });
    await page.goto(`${storybook.base}/iframe.html?id=${id}&viewMode=story`);
    await page.locator('#storybook-root > *').first().waitFor();
    // The page's fonts decide the width of a heading, and an attachment draws once its picture decodes.
    await page.evaluate(() => document.fonts.ready);
    await page.waitForFunction(() => [...document.images].every((image) => image.complete));
    await page.waitForTimeout(400);
    const file = path.join(outDir, `${id.replace(/[^a-z0-9]+/gi, '-')}.png`);
    await page.screenshot({ path: file });
    await page.close();
    console.log(file);
  }
} finally {
  await browser.close();
  storybook.close();
}
