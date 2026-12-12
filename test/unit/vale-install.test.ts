// Issue #389: GitHub's release CDN answered `curl: (22) ... error: 618` to the Vale download, and the pr-body-check job
// died before it read a word. The prose jobs now take Vale from the actions cache, keyed on its version and the SHA-256
// of its release tarball. A hit reads no network for the binary. A miss downloads the tarball once, and the checksum is
// checked before anything is unpacked, on a hit as well as on a miss.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { withTempDir } from './temp-dir.ts';
import { commands, workflowJobs } from './workflow.ts';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const ACTION_DIR = path.join(ROOT, '.github', 'actions', 'setup-vale');
const INSTALL = path.join(ACTION_DIR, 'install.sh');
const SETUP = './.github/actions/setup-vale';
const NO_BASH = process.platform === 'win32' ? 'the script is bash, and Windows runs no bash script' : false;

const read = (file: string): string => fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
const action = (): string => (fs.existsSync(path.join(ACTION_DIR, 'action.yml')) ? read(path.join(ACTION_DIR, 'action.yml')) : '');
const workflowDir = path.join(ROOT, '.github', 'workflows');
const workflows = (): [string, string][] =>
  fs.readdirSync(workflowDir).filter((name) => name.endsWith('.yml')).map((name) => [name, read(path.join(workflowDir, name))]);
const workflow = (name: string): string => read(path.join(workflowDir, `${name}.yml`));
/** The part of a workflow above its jobs: its triggers, permissions and concurrency. */
const header = (name: string): string => workflow(name).split('\njobs:\n')[0]!;

/** The default of one input of the setup-vale action. */
const input = (text: string, name: string): string | undefined =>
  new RegExp(`\\n {2}${name}:\\n(?: {4}.*\\n)*? {4}default: '([^']*)'`).exec(text)?.[1];

describe('the prose jobs take vale from a cache keyed on its version and checksum', () => {
  it('names the version and the checksum once, in the setup-vale action', () => {
    const text = action();
    assert.ok(text, '.github/actions/setup-vale/action.yml does not exist');
    assert.match(input(text, 'version') ?? '', /^\d+\.\d+\.\d+$/, 'the action has no default Vale version');
    assert.match(input(text, 'sha256') ?? '', /^[0-9a-f]{64}$/, 'the action has no default SHA-256 for the tarball');
    for (const [name, body] of workflows()) {
      assert.doesNotMatch(body, /VALE_VERSION|vale-version|vale\/releases\/download/,
        `${name} names a Vale version or a download of its own, so a bump is more than one edit`);
      assert.doesNotMatch(body, /setup-vale\n\s+with:/, `${name} passes setup-vale a version of its own`);
    }
  });

  it('keys the cache on the version and the checksum, with an action pinned to a commit', () => {
    const text = action();
    assert.match(text, /uses: actions\/cache@[0-9a-f]{40}\b/, 'the cache action is not pinned to a commit');
    const key = /\n\s+key: (.*)\n/.exec(text)?.[1] ?? '';
    assert.match(key, /\$\{\{ inputs\.version \}\}/, 'the cache key leaves out the version');
    assert.match(key, /\$\{\{ inputs\.sha256 \}\}/, 'the cache key leaves out the checksum');
    assert.doesNotMatch(commands(text), /restore-keys/, 'a partial key would restore a tarball of another version');
  });

  it('runs setup-vale before vale in every job that lints prose', () => {
    for (const name of ['prose', 'pr-body']) {
      for (const [job, block] of workflowJobs(workflow(name))) {
        const run = commands(block);
        const setup = run.indexOf(SETUP);
        assert.ok(setup >= 0, `the ${job} job of ${name}.yml does not install vale from the cache`);
        // Every command that runs vale: vale itself, or one of the scripts that call it.
        for (const use of [/\bvale --/, /scripts\/(?:test-)?check-pr-body-prose\.sh/, /scripts\/check-prose-docs\.sh/]) {
          const at = run.search(use);
          if (at >= 0) assert.ok(setup < at, `the ${job} job of ${name}.yml runs vale before it installs it`);
        }
      }
    }
  });

  it('uses no action that downloads vale or reviewdog for itself', () => {
    for (const [name, body] of workflows()) {
      assert.doesNotMatch(body, /errata-ai\/vale-action/, `${name} uses vale-action, which downloads vale and reviewdog`);
    }
    const body = workflow('pr-body');
    assert.match(body, /elecnix\/gh-pr-body-action@[0-9a-f]{40}/);
    assert.match(body, /\n\s+prose: 'false'\n/, 'gh-pr-body-action downloads vale unless its prose step is off');
    assert.match(commands(body), /scripts\/check-pr-body-prose\.sh/, 'the pr-body job no longer lints the body');
  });

  it('cancels a superseded run of each prose workflow, and keeps the run of a push to main', () => {
    // prose.yml also runs on a push to main, so it cancels only on a pull request, as ci.yml does.
    const cancels = { prose: "\\$\\{\\{ github\\.event_name == 'pull_request' \\}\\}", 'pr-body': 'true' };
    for (const [name, value] of Object.entries(cancels)) {
      assert.match(header(name), new RegExp(`\\nconcurrency:\\n(?: {2}.*\\n)*? {2}cancel-in-progress: ${value}\\n`), `${name}.yml has no concurrency group`);
    }
  });
});

describe('the install script', { skip: NO_BASH }, () => {
  /** A tarball that holds a stand-in vale, and the SHA-256 of its bytes. */
  const fixture = (root: string, version: string): { tarball: string; sha: string } => {
    const src = path.join(root, 'src');
    fs.mkdirSync(src);
    fs.writeFileSync(path.join(src, 'vale'), `#!/bin/sh\necho "vale version ${version}"\n`, { mode: 0o755 });
    const tarball = path.join(root, `vale_${version}_Linux_64-bit.tar.gz`);
    assert.equal(spawnSync('tar', ['-czf', tarball, '-C', src, 'vale']).status, 0);
    return { tarball, sha: createHash('sha256').update(fs.readFileSync(tarball)).digest('hex') };
  };

  /** Runs install.sh with a curl stand-in that logs each call and, when `serve` is set, copies it to the -o path. */
  const install = (root: string, env: Record<string, string>, serve?: string) => {
    const stub = path.join(root, 'stub');
    fs.mkdirSync(stub, { recursive: true });
    const log = path.join(root, 'curl.log');
    fs.writeFileSync(path.join(stub, 'curl'), [
      '#!/usr/bin/env bash',
      `echo "$*" >> '${log}'`,
      serve ? 'while (($#)); do [[ $1 == -o ]] && { cp \'' + serve + '\' "$2"; exit 0; }; shift; done' : 'exit 22',
      'exit 22',
      '',
    ].join('\n'), { mode: 0o755 });
    const githubPath = path.join(root, 'github-path');
    const r = spawnSync('bash', [INSTALL], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${stub}${path.delimiter}${process.env.PATH}`,
        VALE_CACHE_DIR: path.join(root, 'cache'),
        VALE_BIN_DIR: path.join(root, 'bin'),
        GITHUB_PATH: githubPath,
        ...env,
      },
    });
    return {
      status: r.status,
      out: `${r.stdout}${r.stderr}`,
      curl: fs.existsSync(log) ? read(log).trim().split('\n') : [],
      githubPath: fs.existsSync(githubPath) ? read(githubPath) : '',
    };
  };

  const withRoot = (body: (root: string) => void) => withTempDir('setup-vale-', body);

  /** Puts a tarball where the actions cache restores it, as Vale 9.9.9's, and returns its path there. */
  const restore = (root: string, tarball: string): string => {
    const cached = path.join(root, 'cache', 'vale_9.9.9_Linux_64-bit.tar.gz');
    fs.mkdirSync(path.dirname(cached));
    fs.copyFileSync(tarball, cached);
    return cached;
  };

  it('uses a cached tarball whose checksum matches, and calls no curl', () => withRoot((root) => {
    const { tarball, sha } = fixture(root, '9.9.9');
    restore(root, tarball);
    const r = install(root, { VALE_VERSION: '9.9.9', VALE_SHA256: sha });
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(r.curl, [], 'a cache hit reached the network');
    assert.ok(fs.existsSync(path.join(root, 'bin', 'vale')), 'vale was not unpacked');
    assert.equal(r.githubPath.trim(), path.join(root, 'bin'), 'vale was not put on PATH');
  }));

  it('downloads the tarball once on a miss, and verifies it', () => withRoot((root) => {
    const { tarball, sha } = fixture(root, '9.9.9');
    const r = install(root, { VALE_VERSION: '9.9.9', VALE_SHA256: sha }, tarball);
    assert.equal(r.status, 0, r.out);
    assert.equal(r.curl.length, 1, `curl ran ${r.curl.length} times`);
    assert.match(r.curl[0]!, /errata-ai\/vale\/releases\/download\/v9\.9\.9\/vale_9\.9\.9_Linux_64-bit\.tar\.gz/);
    assert.ok(fs.existsSync(path.join(root, 'cache', path.basename(tarball))), 'the download is not where the cache saves from');
  }));

  it('refuses a tarball whose checksum differs, unpacks nothing, and removes it', () => withRoot((root) => {
    const cached = restore(root, fixture(root, '9.9.9').tarball);
    const r = install(root, { VALE_VERSION: '9.9.9', VALE_SHA256: '0'.repeat(64) });
    assert.notEqual(r.status, 0, 'a tarball with another checksum was accepted');
    assert.match(r.out, /::error::.*SHA-256/, 'the mismatch is not reported as an error that names the checksum');
    assert.ok(!fs.existsSync(path.join(root, 'bin', 'vale')), 'vale was unpacked from a tarball that failed its checksum');
    assert.ok(!fs.existsSync(cached), 'the tarball that failed its checksum is still where the cache saves from');
  }));

  it('refuses a binary that reports another version', () => withRoot((root) => {
    const { tarball, sha } = fixture(root, '9.9.8');
    restore(root, tarball);
    const r = install(root, { VALE_VERSION: '9.9.9', VALE_SHA256: sha });
    assert.notEqual(r.status, 0, 'a binary of another version was put on PATH');
    assert.match(r.out, /::error::/);
  }));
});

describe('the prose job reports each alert on the line it names', () => {
  const noVale = spawnSync('vale', ['--version']).status === 0 ? false : 'vale is not installed here';

  it('prints an error as a workflow command, and exits non-zero', { skip: noVale }, () => {
    withTempDir('vale-annotations-', (root) => {
      const doc = path.join(root, 'doc.md');
      fs.writeFileSync(doc, '# Notes\n\nThe change is a game-changer, 50% of the way.\n');
      const r = spawnSync('vale', ['--no-global', '--config', path.join(ROOT, '.vale.ini'), '--minAlertLevel=error',
        `--output=${path.join(ROOT, '.github', 'vale', 'github-annotations.tmpl')}`, doc], { encoding: 'utf8' });
      assert.equal(r.status, 1, `vale exited ${r.status} on an error: ${r.stderr}`);
      assert.match(r.stdout, new RegExp(`^::error file=${doc.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&')},line=3,col=\\d+,title=ai-tells\\.\\w+::`, 'm'));
    });
  });
});

describe('a local pre-pr run predicts the prose checks', () => {
  const prePr = commands(read(path.join(ROOT, '.mise', 'tasks', 'pre-pr')));

  it('runs the same script for each prose job as CI does', () => {
    const jobs = [
      ['prose', 'vale', 'scripts/check-prose-docs.sh'],
      ['prose', 'pr-body-check', 'scripts/test-check-pr-body-prose.sh'],
      ['pr-body', 'pr-body', 'scripts/check-pr-body-prose.sh'],
    ] as const;
    for (const [name, job, script] of jobs) {
      const block = commands(workflowJobs(workflow(name)).get(job) ?? '');
      assert.ok(block.includes(script), `the ${job} job of ${name}.yml does not run ${script}`);
      assert.ok(prePr.includes(script), `the pre-pr task does not run ${script}, which the ${job} job runs`);
    }
  });

  it('reads the repository config alone, in every script both run', { skip: NO_BASH }, () => {
    for (const script of ['check-prose-docs.sh', 'check-pr-body-prose.sh']) {
      const text = commands(read(path.join(ROOT, 'scripts', script)));
      assert.match(text, /--no-global/, `${script} lets a personal vale config change the verdict`);
      assert.match(text, /--config "\$\w*\/?\.vale\.ini"|--config "\$config"/, `${script} does not name .vale.ini`);
    }
  });
});

describe('the required prose checks keep their names', () => {
  // The ruleset of main requires vale, pr-body-check and pr-body by these names, so a rename would leave every pull
  // request waiting on a check that never reports.
  it('names each job by its id, as the ruleset requires it', () => {
    const expected = { prose: ['vale', 'pr-body-check'], 'pr-body': ['pr-body'] } as const;
    for (const [name, ids] of Object.entries(expected)) {
      const jobs = workflowJobs(workflow(name));
      assert.deepEqual([...jobs.keys()], [...ids], `${name}.yml has other jobs than the required ${ids.join(', ')}`);
      for (const [id, block] of jobs) {
        assert.doesNotMatch(block, /^ {4}name:/m, `the ${id} job of ${name}.yml has a name that replaces its id`);
      }
    }
  });

  it('runs on every pull request, with no path filter', () => {
    for (const name of ['prose', 'pr-body']) {
      assert.doesNotMatch(header(name), /paths(-ignore)?:/, `${name}.yml filters on paths, so a required check could never report`);
    }
  });
});
