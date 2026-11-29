// Captures one story of the built Storybook as a PNG, for a pull request body: a fixed window, dark by default,
// since a picture of a layout has to say which size and scheme it speaks for.
// Run `npm run storybook:build` first, then:
//   node --disable-warning=ExperimentalWarning scripts/story-shot.ts saved-view--list 1440 900 dark out.png
// The story id is the one in storybook-static/index.json: <kebab title>--<kebab name>.
import fs from 'node:fs';
import { chromium } from '@playwright/test';
import { serveStories } from '../test/browser/stories-server.ts';

const USAGE = 'usage: story-shot.ts <story id> <width> <height> [dark|light] <out.png>';
// The scheme is optional and sits in the middle, so the output path is read from the end and the scheme only when four
// arguments follow the size.
const args = process.argv.slice(2);
const [id, w, h] = args;
const out = args[3 + (args.length === 5 ? 1 : 0)];
const given = args.length === 5 ? args[3] : 'dark';
if (!id || !w || !h || !out || (args.length !== 4 && args.length !== 5)) {
  console.error(USAGE);
  process.exit(2);
}
if (given !== 'dark' && given !== 'light') {
  console.error(`${USAGE}\n"${given}" is no colour scheme, so nothing was drawn`);
  process.exit(2);
}
const scheme: 'dark' | 'light' = given;
const width = Number(w);
const height = Number(h);
if (!Number.isInteger(width) || !Number.isInteger(height) || width < 200 || height < 200) {
  console.error(`${USAGE}\nsizes are whole numbers of pixels, and at least 200`);
  process.exit(2);
}

const stories = await serveStories();
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width, height }, colorScheme: scheme, deviceScaleFactor: 2 });
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${stories.base}/iframe.html?id=${encodeURIComponent(id)}&viewMode=story`);
  await page.locator('#storybook-root > *').first().waitFor();
  // A dialog opens after its first draw, and a preview fills in after asking the inbox: let both settle before the shot.
  await page.waitForTimeout(600);
  if (errors.length) {
    console.error(`the story threw: ${errors.join('\n')}`);
    process.exit(1);
  }
  fs.writeFileSync(out, await page.screenshot());
  console.log(`${out}: ${id} at ${width}x${height}, ${scheme}`);
} finally {
  await browser.close();
  stories.close();
}
