// Cite's scope in this repository: a change under `model/` or `.github/vale/` gives it nothing to review, and code
// beside them still gets reviewed. The settings come from `.github/cite.yml`, which is the file Cite reads, not a copy
// of it.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { matches, readCiteConfig, reviewable, skipPattern } from '../../scripts/cite-scope.ts';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const scope = readCiteConfig(path.join(ROOT, '.github', 'cite.yml'));

describe('Cite leaves the specifications and the vendored styles out of its scope', () => {
  it('names the model directory in the file Cite reads from the base ref', () => {
    assert.equal(scope.file, path.join(ROOT, '.github', 'cite.yml'));
    assert.ok(scope.ignore.includes('model/**'), `paths_ignore holds ${scope.ignore.join(', ')}`);
  });

  it('gives Cite nothing to review when every path is under model/', () => {
    const files = ['model/Otp.tla', 'model/README.md', 'model/Otp-Hosted.cfg', 'model/check.sh'];
    assert.deepEqual(reviewable(files, scope.ignore), []);
    for (const file of files) assert.equal(skipPattern(file, scope.ignore), 'model/**', file);
  });

  it('still reviews code that changes beside a model file', () => {
    const files = ['model/Otp.tla', 'src/core/inbox.ts', 'test/unit/otp.test.ts', '.github/workflows/review.yml'];
    assert.deepEqual(reviewable(files, scope.ignore), ['src/core/inbox.ts', 'test/unit/otp.test.ts', '.github/workflows/review.yml']);
  });

  it('leaves the vendored Vale styles out, because they are copied rather than written here', () => {
    assert.ok(scope.ignore.includes('.github/vale/**'), `paths_ignore holds ${scope.ignore.join(', ')}`);
    const files = [
      '.github/vale/styles/ai-tells/HouseStyle.yml',
      '.github/vale/styles/config/scripts/PassiveDensity.tengo',
      '.github/vale/packages.ini',
    ];
    assert.deepEqual(reviewable(files, scope.ignore), []);
    for (const file of files) assert.equal(skipPattern(file, scope.ignore), '.github/vale/**', file);
  });

  it('keeps a code file beside the vendored styles in the review', () => {
    const files = ['.github/vale/styles/noslop/StackedArticles.yml', '.github/cite.yml', 'scripts/vendor-vale-styles.sh', '.github/workflows/prose.yml'];
    assert.deepEqual(reviewable(files, scope.ignore), ['.github/cite.yml', 'scripts/vendor-vale-styles.sh', '.github/workflows/prose.yml']);
  });

  it('does not skip a path that only shares the directory name', () => {
    assert.equal(skipPattern('.github/vale-styles/HouseStyle.yml', scope.ignore), undefined, 'vale-styles/ is another directory');
    assert.equal(skipPattern('.github/vale', scope.ignore), undefined, 'a file named vale is not the directory');
    assert.equal(skipPattern('docs/.github/vale/HouseStyle.yml', scope.ignore), undefined, 'the pattern is anchored to the repository root');
    assert.equal(skipPattern('vendor/.github/vale/HouseStyle.yml', scope.ignore), undefined, 'and it names the .github directory alone');
  });

  it('covers the model directory whole, and nothing that only shares its name', () => {
    assert.equal(skipPattern('model/Otp.tla', scope.ignore), 'model/**');
    assert.equal(skipPattern('models/Otp.tla', scope.ignore), undefined, 'models/ is another directory');
    assert.equal(skipPattern('model', scope.ignore), undefined, 'a file named model is not the directory');
    assert.equal(skipPattern('docs/model/Otp.tla', scope.ignore), undefined, 'the pattern is anchored to the repository root');
  });

  it('reads the glob dialect Cite documents', () => {
    // `**` as a whole segment crosses directories and matches zero of them.
    assert.equal(matches('Otp.tla', '**/*.tla'), true);
    assert.equal(matches('model/Otp.tla', '**/*.tla'), true);
    assert.equal(matches('a/b/c.tla', '**/c.tla'), true);
    assert.equal(matches('c.tla', '**/c.tla'), true);
    // One segment stays inside itself.
    assert.equal(matches('Otp.tla', '*.tla'), true);
    assert.equal(matches('model/Otp.tla', '*.tla'), false);
    // A whole-path match, after the cosmetic normalisation.
    assert.equal(matches('/model//Otp.tla', 'model/**'), true);
    assert.equal(matches('./model/./Otp.tla', 'model/**'), true);
    // Braces are literal, and an empty pattern matches nothing.
    assert.equal(matches('a.ts', '*.{ts,js}'), false);
    assert.equal(matches('*.{ts,js}', '*.{ts,js}'), true);
    assert.equal(matches('model/Otp.tla', ''), false);
    assert.equal(matches('model/Otp.tla', '/'), false);
  });

  it('reads a block list whole, with comments and blank lines between its items', () => {
    const scope = readCiteConfig(path.join(ROOT, 'test', 'fixtures', 'cite-block.yml'));
    assert.deepEqual(scope.ignore, ['model/**', 'docs/vendor/**']);
    assert.equal(skipPattern('model/Otp.tla', scope.ignore), 'model/**');
    assert.equal(skipPattern('docs/vendor/x.md', scope.ignore), 'docs/vendor/**');
    assert.equal(skipPattern('src/core/inbox.ts', scope.ignore), undefined);
  });

  it('keeps a glob escape an escape, so an escaped star matches a star', () => {
    assert.equal(matches('model/*.tla', 'model/\\*.tla'), true, 'an escaped star is a literal star');
    assert.equal(matches('model/Otp.tla', 'model/\\*.tla'), false, 'and not a wildcard');
  });

  it('answers on its exit status whether Cite has anything to review', () => {
    const run = (...paths: string[]) => {
      const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(ROOT, 'scripts', 'cite-scope.ts'), ...paths], { encoding: 'utf8' });
      return { status: r.status, out: r.stdout };
    };
    const onlyModel = run('model/Otp.tla', 'model/README.md');
    assert.equal(onlyModel.status, 1, 'every path skipped: nothing to review');
    assert.match(onlyModel.out, /^skip model\/Otp\.tla \(model\/\*\*\)$/m);
    const mixed = run('model/Otp.tla', 'src/core/inbox.ts');
    assert.equal(mixed.status, 0, 'one reviewed path means Cite has something to review');
    assert.match(mixed.out, /^review src\/core\/inbox\.ts$/m);
    assert.equal(run().status, 0, 'no path asks nothing, and asserts nothing');
    const missing = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(ROOT, 'scripts', 'cite-scope.ts'), '--config', path.join(ROOT, 'test', 'fixtures', 'cite-absent.yml'), 'model/Otp.tla'], { encoding: 'utf8' });
    assert.equal(missing.status, 2, 'a config that cannot be read is not "nothing to review"');
    assert.match(missing.stderr, /cite-scope: /);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cite-scope-'));
    const broken = path.join(dir, 'cite.yml');
    fs.writeFileSync(broken, 'paths_ignore: ["[z-a]"]\n');
    const invalid = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(ROOT, 'scripts', 'cite-scope.ts'), '--config', broken, 'src/core/http.ts'], { encoding: 'utf8' });
    fs.rmSync(dir, { recursive: true, force: true });
    assert.equal(invalid.status, 2, 'a pattern that does not compile is a config failure, not an empty scope');
    assert.match(invalid.stderr, /does not compile/);
  });

  it('adds no pattern when the config names none', () => {
    assert.deepEqual(readCiteConfig(path.join(ROOT, 'test', 'fixtures', 'cite-none.yml')).ignore, []);
    assert.deepEqual(reviewable(['model/Otp.tla'], []), ['model/Otp.tla']);
  });
});
