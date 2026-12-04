// Where the reader and the masker of a rewritten Bash command sit. A checkout runs the TypeScript sources, and a packed
// install runs their JavaScript, so the two exported paths have to name a file the layout they run in actually has.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { toJavaScript } from '../../scripts/pack-sources-lib.js';
import { MASKER, READER_SCRIPT } from '../../src/integrations/claude/secret-env-paths.ts';

const CLAUDE = path.join(import.meta.dirname, '..', '..', 'src', 'integrations', 'claude');

/** The module as the packer writes it, into `dir`, beside the two scripts it names. */
const packInto = (dir: string, name: string): string => {
  const target = path.join(dir, `${name}.js`);
  fs.writeFileSync(target, toJavaScript(fs.readFileSync(path.join(CLAUDE, `${name}.ts`), 'utf8')));
  return target;
};

describe('the scripts a rewritten Bash command runs', () => {
  it('names files that exist in the folder a packed install runs from', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-pack-'));
    try {
      for (const name of ['secret-env', 'secret-mask', 'secret-env-paths']) packInto(dir, name);
      const packed = await import(pathToFileURL(path.join(dir, 'secret-env-paths.js')).href) as { READER_SCRIPT: string; MASKER: string };
      assert.ok(fs.existsSync(packed.READER_SCRIPT), `a packed install has no reader at ${packed.READER_SCRIPT}`);
      assert.ok(fs.existsSync(packed.MASKER), `a packed install has no masker at ${packed.MASKER}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('names the sources beside it when it runs from the checkout', () => {
    assert.ok(fs.existsSync(READER_SCRIPT), `the checkout has no reader at ${READER_SCRIPT}`);
    assert.ok(fs.existsSync(MASKER), `the checkout has no masker at ${MASKER}`);
  });
});
