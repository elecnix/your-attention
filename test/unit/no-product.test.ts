// The public inbox knows nothing about any product a widget might format for. A widget's knowledge lives in its own
// private extension; this gate fails if a product's name reaches the code, the page, the docs or the tests that own the
// extension point. `test/fixtures/card-post-mangled.json` is a recorded card body, captured byte for byte before this
// rule, and it stays out of the scan. This file passes its own scan.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

const ROOT = path.join(import.meta.dirname, '..', '..');
const SCANNED = ['src', 'web', 'test/unit', 'test/browser', 'SPEC.md', 'README.md', 'AGENTS.md'];
const SKIPPED = new Set([path.join(ROOT, 'test', 'fixtures')]);
// Spelled from character codes so this file passes its own scan.
const PRODUCT = new RegExp(String.fromCharCode(115, 108, 97, 99, 107), 'i');

function files(dir: string): string[] {
  if (SKIPPED.has(dir)) return [];
  const stat = fs.statSync(dir);
  if (stat.isFile()) return [dir];
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir)) out.push(...files(path.join(dir, entry)));
  return out;
}

describe('the public inbox carries no product knowledge', () => {
  it('names no product in the code, the page, the docs or the tests of the extension point', () => {
    const hits: string[] = [];
    for (const relative of SCANNED) {
      for (const file of files(path.join(ROOT, relative))) {
        if (!/\.(ts|js|mjs|md|json)$/.test(file)) continue;
        const text = fs.readFileSync(file, 'utf8');
        if (PRODUCT.test(text)) hits.push(path.relative(ROOT, file));
      }
    }
    assert.deepEqual(hits, [], `these files name a product: ${hits.join(', ')}`);
  });
});
