// The page's two fonts, served by the inbox and never from elsewhere: IBM Plex Sans ExtraLight for text, in the files IBM
// publishes, and JetBrains Mono ExtraLight for code, cut from the file JetBrains releases.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

const ROOT = path.join(import.meta.dirname, '..', '..');
const read = (file: string) => fs.readFileSync(path.join(ROOT, file), 'utf8');
const css = read('web/style.css');
const allFaces = css.match(/@font-face\s*\{[^}]*\}/g) ?? [];
const allFiles = fs.readdirSync(path.join(ROOT, 'web/fonts')).filter((f) => f.endsWith('.woff2'));
const [faces, codeFaces] = ['IBM Plex Sans', 'JetBrains Mono'].map((name) => allFaces.filter((f) => f.includes(`font-family: "${name}"`))) as [string[], string[]];
const [files, codeFiles] = ['IBMPlexSans', 'JetBrainsMono'].map((name) => allFiles.filter((f) => f.startsWith(name))) as [string[], string[]];

/** Whether a face's unicode-range covers a character. */
const covers = (face: string, char: string) => [...(/unicode-range:([^;}]*)/.exec(face)?.[1] ?? '').matchAll(/U\+([0-9A-F]+)(?:-([0-9A-F]+))?/gi)]
  .some((m) => char.codePointAt(0)! >= parseInt(m[1]!, 16) && char.codePointAt(0)! <= parseInt(m[2] ?? m[1]!, 16));

describe('the text font', () => {
  it('declares every font file once, by an address on the inbox, and holds the paint for it', () => {
    assert.deepEqual(faces.map((f) => /url\("fonts\/([^"]+)"\)/.exec(f)?.[1]).sort(), [...files].sort());
    for (const face of faces) {
      assert.match(face, /font-family: "IBM Plex Sans"/);
      assert.match(face, /font-display: block/);
      // The range keeps a browser from thickening the one weight there is.
      assert.match(face, /font-weight: 100 900/);
    }
    assert.doesNotMatch(css, /url\(["']?(https?:)?\/\//);
  });

  it('covers French, arrows, math signs, Cyrillic and Greek', () => {
    for (const char of 'éÉçœŒŸ«»’…€←→↑↓↔≤≥≠≈±×∞√−✓ПриветЖΩλ') assert.ok(faces.some((f) => covers(f, char)), `no face covers ${char}`);
  });

  it('comes with its license, and the page preloads the Latin file', () => {
    assert.match(read('web/fonts/LICENSE.txt'), /SIL OPEN FONT LICENSE Version 1\.1/);
    assert.match(read('web/index.html'), /<link rel="preload" href="fonts\/IBMPlexSans-ExtraLight-Latin1\.woff2" as="font" type="font\/woff2" crossorigin>/);
  });

  it('sets no text heavier than the body, code included', () => {
    // `body *` sets 200 with !important, so a weight without !important never shows, whatever its value.
    assert.match(css, /body, body \* \{[^}]*font-weight: 200 !important/);
    const heavy = css.split('\n').filter((line) => /font-weight:\s*(?!200\b|inherit\b)[\w-]+\s*!important/.test(line));
    assert.deepEqual(heavy, []);
  });

  it('is in the npm package, license included', () => {
    // On Windows npm is a .cmd file, which only a shell starts.
    const packed = spawnSync('npm pack --dry-run --json --ignore-scripts', { cwd: ROOT, encoding: 'utf8', shell: true });
    assert.equal(packed.status, 0, packed.stderr);
    for (const f of [...allFiles, 'LICENSE.txt', 'JetBrainsMono-LICENSE.txt', 'JetBrainsMono-SUBSETS.txt']) assert.ok(packed.stdout.includes(`web/fonts/${f}`), `${f} is not packed`);
  });
});

describe('the code font', () => {
  it('declares each cut file once, with the range the vendoring script recorded for it', () => {
    const recorded = Object.fromEntries([...read('web/fonts/JetBrainsMono-SUBSETS.txt').matchAll(/^(\S+\.woff2): (U\+.*)$/gm)].map((m) => [m[1], m[2]]));
    assert.deepEqual(Object.fromEntries(codeFaces.map((f) => [/url\("fonts\/([^"]+)"\)/.exec(f)?.[1], /unicode-range: ([^;}]*)/.exec(f)?.[1]])), recorded);
    assert.deepEqual(Object.keys(recorded).sort(), [...codeFiles].sort());
    for (const face of codeFaces) {
      assert.match(face, /font-display: block/);
      assert.match(face, /font-weight: 100 900/);
    }
  });

  it('covers French, arrows, math signs, box drawing, blocks, Cyrillic and Greek, each by one file', () => {
    for (const char of 'aéœ«…€←→↔≤≥≠≈∞√✓─│┌┐└┘├┤┬┴┼═║█▓░▶●ПриветΩλğ') assert.equal(codeFaces.filter((f) => covers(f, char)).length, 1, char);
  });

  it('comes with its license, and says that the files are subsets', () => {
    assert.match(read('web/fonts/JetBrainsMono-LICENSE.txt'), /JetBrains Mono Project Authors[^]*SIL Open Font License, Version 1\.1/);
    assert.match(read('web/fonts/JetBrainsMono-SUBSETS.txt'), /are subsets of JetBrains Mono/);
  });

  it('hands a character it lacks to a local monospace font drawn at the same width', () => {
    const stack = /--font-code: ([^;]*);/.exec(css)![1]!.split(', ');
    const fallbacks = stack.filter((f) => f.startsWith('"Code Fallback'));
    assert.equal(stack[0], '"JetBrains Mono"');
    assert.equal(stack.at(-1), 'monospace');
    assert.ok(fallbacks.length > 0);
    // JetBrains Mono draws each character 0.6em wide. These are the widths of the fonts each fallback names.
    const widths: Record<string, number> = { 'Menlo-Regular': 0.60205, 'DejaVu Sans Mono': 0.60205, Consolas: 0.5498, 'Courier New': 0.6001, 'Liberation Mono': 0.6001 };
    for (const family of fallbacks) {
      const face = allFaces.find((f) => f.includes(`font-family: ${family}`))!;
      const adjust = Number(/size-adjust: ([\d.]+)%/.exec(face)?.[1] ?? 100) / 100;
      const known = Object.keys(widths).filter((n) => face.includes(`local("${n}")`));
      assert.ok(known.length > 0, family);
      for (const n of known) assert.ok(Math.abs(widths[n]! * adjust - 0.6) < 0.0005, `${n} draws at ${widths[n]! * adjust}em`);
    }
  });

  it('joins no characters, so -> and != stay as typed', () => {
    const rule = css.split('}').find((r) => /^\s*code, code \*,/m.test(r))!;
    for (const want of ['font-family: var(--font-code) !important', 'letter-spacing: normal !important', 'font-variant-ligatures: none !important', 'font-feature-settings: "liga" 0, "calt" 0 !important']) assert.ok(rule.includes(want), want);
    const others = css.split('\n').filter((l) => /font-family: var\(--font-code\)|\/[\d.]+ var\(--font-code\)/.test(l) && !/^\s*(--|font-family)/.test(l)).map((l) => /^\s*([^{]+?)\s*\{/.exec(l)?.[1]);
    assert.deepEqual(others, [], 'each code element belongs in the one rule that sets the font');
  });
});
