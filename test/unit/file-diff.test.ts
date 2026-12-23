// The file diff as data: which lines and words changed, from two texts or from a unified patch, and what the inbox and the
// terminal client do with one.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { bodyErrors } from '../../src/adapters/openui-body.ts';
import { BUILTIN_WIDGETS, expandWidgets } from '../../src/core/widgets.ts';
import { Doc } from '../../src/tui/doc.ts';
import { fileDiff, markdown } from '../../src/tui/md.ts';
import { makeTheme } from '../../src/tui/theme.ts';
import { filesOf, parsePatch, textDiff, wordParts, type DiffRow } from '../../web/diff.js';

const kinds = (rows: DiffRow[]) => rows.map((r) => r.kind).join(' ');
const many = (n: number, at = '') => Array.from({ length: n }, (_, i) => `line ${at}${i + 1}`);

describe('the words of an edited line', () => {
  it('marks the words that changed and keeps the rest', () => {
    assert.deepEqual(wordParts('Ready after 10 am.', 'Ready after 9 am.'), [['same', 'Ready after '], ['del', '10'], ['add', '9'], ['same', ' am.']]);
  });

  it('reads a rewritten phrase as one change, with no kept space inside it', () => {
    assert.deepEqual(wordParts('Please call the shop today', 'Please send a text today'), [['same', 'Please '], ['del', 'call the shop'], ['add', 'send a text'], ['same', ' today']]);
  });

  it('gives back both lines exactly', () => {
    for (const [a, b] of [['a  b\tc', 'a b c d'], ['log("held " + id);', 'log.info("held", { id });'], ['été chaud', 'été froid'], ['', 'new'], ['x', '']] as const) {
      const parts = wordParts(a, b)!;
      assert.equal(parts.filter(([k]) => k !== 'add').map(([, t]) => t).join(''), a);
      assert.equal(parts.filter(([k]) => k !== 'del').map(([, t]) => t).join(''), b);
    }
  });

  it('compares no line too long for its table', () => {
    assert.equal(wordParts('a '.repeat(2000), 'b '.repeat(2000)), null);
  });
});

describe('a diff of two texts', () => {
  it('pairs an edited line with its new version, and leaves unrelated lines apart', () => {
    const f = textDiff('a.md', 'The shop opens at eight.\nKeep\n', 'The shop opens at nine.\nKeep\nCompletely different words\n');
    assert.equal(kinds(f.rows), 'edit same add');
    assert.deepEqual([f.added, f.removed], [2, 1]);
    assert.equal(kinds(textDiff('a', 'alpha beta gamma\n', 'one two three\n').rows), 'del add');
  });

  it('folds unchanged lines past three around a change, and the gap holds them', () => {
    const before = many(20);
    const after = [...before];
    after[9] = 'line 10 changed';
    const f = textDiff('a', before.join('\n'), after.join('\n'));
    assert.equal(kinds(f.rows), 'gap same same same edit same same same gap');
    const gap = f.rows[0]!;
    assert.ok(gap.kind === 'gap' && gap.count === 6 && gap.rows?.length === 6);
  });

  it('finds two edits far apart in a file too long to compare line by line', () => {
    const before = many(6000);
    const after = ['first line now', ...before.slice(1, 3000), 'added', 'added', ...before.slice(3000, -1), 'line 6000 now'];
    const f = textDiff('a', before.join('\n'), after.join('\n'));
    assert.deepEqual([f.added, f.removed], [4, 2]);
    assert.equal(kinds(f.rows), 'edit same same same gap same same same add add same same same gap same same same edit');
  });

  it('says so when there is nothing to draw', () => {
    assert.match(textDiff('a', 'x', 'x').note!, /No changes/);
    assert.match(textDiff('a', 'x\0', 'y').note!, /Binary file/);
    assert.match(textDiff('a', 'x\n', 'x\r\n').note!, /line endings/);
    assert.equal(textDiff('a', '', 'x\n').status, 'added');
    assert.equal(textDiff('a', 'x\n', '').status, 'removed');
  });

  it('copies as a patch that git applies', () => {
    const before = [...many(12), 'end'];
    const after = ['first', ...before.slice(0, 5), 'line 6 now', ...before.slice(6, 11), 'end'];
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-diff-'));
    try {
      fs.writeFileSync(path.join(dir, 'a.txt'), `${before.join('\n')}\n`);
      const patch = textDiff('a.txt', `${before.join('\n')}\n`, `${after.join('\n')}\n`).copy;
      execFileSync('git', ['-c', 'core.autocrlf=false', 'apply', '-'], { cwd: dir, input: patch });
      assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), `${after.join('\n')}\n`);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

const PATCH = `diff --git a/src/a.ts b/src/a.ts
index 1..2 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -10,3 +10,3 @@ class A
 keep
-const a = 1;
+const a = 2;
 keep
@@ -40 +40,2 @@
 last
+--- not a header
diff --git a/old.md b/new.md
similarity index 100%
rename from old.md
rename to new.md
diff --git a/n.txt b/n.txt
new file mode 100644
--- /dev/null
+++ b/n.txt
@@ -0,0 +1 @@
+hello
\\ No newline at end of file
diff --git a/x.png b/x.png
Binary files a/x.png and b/x.png differ
`;

describe('a unified patch', () => {
  it('reads each file with its status, its line numbers and its own part of the patch', () => {
    const files = parsePatch(PATCH)!;
    assert.deepEqual(files.map((f) => [f.path, f.status, f.added, f.removed]), [['src/a.ts', 'changed', 2, 1], ['new.md', 'renamed', 0, 0], ['n.txt', 'added', 1, 0], ['x.png', 'changed', 0, 0]]);
    const [a] = files;
    assert.equal(kinds(a!.rows), 'gap same edit same gap same add');
    assert.deepEqual(a!.rows[0], { kind: 'gap', count: 9, section: 'class A' });
    assert.ok(a!.rows[2]!.kind === 'edit' && a!.rows[2]!.o === 11 && a!.rows[2]!.n === 11);
    assert.deepEqual(a!.rows[4], { kind: 'gap', count: 27, section: '' });
    assert.equal(files.map((f) => f.copy).join(''), PATCH);
    assert.equal(files[1]!.oldPath, 'old.md');
    assert.match(files[3]!.note!, /Binary file/);
  });

  it('reads a patch with no git header, and lines with no header at all', () => {
    assert.equal(parsePatch('--- a/x\t2026-01-01\n+++ b/x\n@@ -1 +1 @@\n-a b c\n+a b d\n')![0]!.path, 'x');
    const [f] = parsePatch('-Held one day\n+Held three days\n same')!;
    assert.ok(f!.numbers === false && kinds(f!.rows) === 'edit same');
  });

  it('reads no change in text that has none', () => {
    assert.equal(parsePatch('hello\nworld'), undefined);
    assert.equal(filesOf({ patch: 'hello' }), undefined);
  });
});

describe('the file-diff widget', () => {
  const place = (values: object) => expandWidgets(`root = Card([d])\nd = widget file-diff ${JSON.stringify(values)}`, (name) => ({ name, version: 1, source: BUILTIN_WIDGETS.find((w) => w.name === name)!.versions[0]!.source })).body;

  it('passes the body check with two texts or a patch', () => {
    assert.deepEqual(bodyErrors(place({ file: 'a "quoted" name', before: 'a\\b "c"\n', after: 'x' })), []);
    assert.deepEqual(bodyErrors(place({ patch: PATCH })), []);
  });

  it('is refused with what to write instead when it has no text, both forms, or a patch the page cannot read', () => {
    assert.match(bodyErrors(place({ file: 'a' })).join(), /has no text.*`before` and `after`/);
    assert.match(bodyErrors(place({ patch: PATCH, before: 'a' })).join(), /has both/);
    assert.match(bodyErrors(place({ patch: 'nothing here' })).join(), /cannot read `patch`/);
  });

  it('draws in the terminal with each changed word in brackets, and as a fenced block', () => {
    const theme = makeTheme({ color: 0, unicode: true, hyperlinks: false });
    const text = (doc: Doc) => doc.lines.map((l) => l.spans.map((s) => s.text).join('')).join('\n');
    const doc = new Doc(80);
    fileDiff(doc, { file: 'a.ts', before: '  const a = 1;\n', after: '  const a = 2;\n' }, [], theme);
    assert.match(text(doc), /a\.ts {2}\+1 -1/);
    assert.match(text(doc), /1 ~ {3}const a = \[-1-\]\{\+2\+\};/);
    const md = new Doc(80);
    markdown(md, '```diff\n-Held one day\n+Held three days\n```', { theme });
    assert.match(text(md), /\[-one day-\]\{\+three days\+\}/);
  });
});
