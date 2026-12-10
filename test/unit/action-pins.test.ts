// actions/cache v4.3.0 targets Node.js 20, which GitHub deprecated on its runners, so every job that used it logged a
// warning. v5.0.0 is the first release that runs on Node.js 24. Each use is pinned to a commit, with its release in a
// comment, so a moved tag cannot change what runs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

const ROOT = path.resolve(import.meta.dirname, '..', '..');

/** Every workflow, and every local action, as its path from the root and its text. */
function actionFiles(): [string, string][] {
  const files: string[] = [];
  const workflows = path.join(ROOT, '.github', 'workflows');
  // GitHub reads a workflow, and an action's metadata, under either extension.
  for (const name of fs.readdirSync(workflows)) if (/\.ya?ml$/.test(name)) files.push(path.join(workflows, name));
  const actions = path.join(ROOT, '.github', 'actions');
  if (fs.existsSync(actions)) {
    for (const name of fs.readdirSync(actions)) {
      for (const meta of ['action.yml', 'action.yaml']) {
        const file = path.join(actions, name, meta);
        if (fs.existsSync(file)) files.push(file);
      }
    }
  }
  return files.map((file) => [path.relative(ROOT, file), fs.readFileSync(file, 'utf8')]);
}

describe('actions/cache', () => {
  it('is pinned to a commit of a release that runs on Node.js 24, everywhere', () => {
    // Any spacing after `uses:`, and a ref in quotes or without them, as YAML allows. GitHub reads the owner and the
    // repository of an action in any case.
    const USE = /^\s*(?:-\s+)?uses:\s+(['"]?)actions\/cache(?:\/\w+)?@([^\s'"]+)\1(.*)$/i;
    const uses = actionFiles().flatMap(([file, text]) => text.split(/\r?\n/).flatMap((line) => {
      // actions/cache and its restore and save actions all count, since all three run the same release.
      if (/^\s*#/.test(line) || !/actions\/cache(?:\/\w+)?@/i.test(line)) return [];
      const m = USE.exec(line);
      // A line that names the action and escapes the pattern would escape every check below, so it fails here.
      assert.ok(m, `${file} names actions/cache in a line this test cannot read: ${line.trim()}`);
      return [{ file, ref: m[2]!, rest: m[3]! }];
    }));
    assert.ok(uses.length > 0, 'no workflow uses actions/cache, so this test reads nothing');
    for (const { file, ref, rest } of uses) {
      assert.match(ref, /^[0-9a-f]{40}$/, `${file} uses actions/cache@${ref}, which is not a commit`);
      const major = Number(/#\s*v(\d+)\.\d+\.\d+/.exec(rest)?.[1]);
      assert.ok(Number.isInteger(major), `${file} pins actions/cache@${ref} with no release in a comment`);
      assert.ok(major >= 5, `${file} pins actions/cache v${major}, which runs on Node.js 20`);
    }
    const refs = new Set(uses.map((u) => u.ref));
    assert.equal(refs.size, 1, `actions/cache is pinned to ${refs.size} commits: ${[...refs].join(', ')}`);
  });
});
