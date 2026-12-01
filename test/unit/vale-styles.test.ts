// On 2026-12-01 GitHub's asset CDN refused the ai-tells download three times, and the prose jobs failed before they
// read a word: `pr-body-check` on #366, #367 and #369, and the `vale` job twice on #367. The rules live in
// .github/vale/styles, so no check needs the network; a missing copy fails once, in a sentence that says what is
// missing and how to restore it, rather than once per document as a missing style.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { workflowJobs } from './workflow.ts';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const CHECK = path.join(ROOT, 'scripts', 'check-vale-styles.sh');
const REFRESH = path.join(ROOT, 'scripts', 'vendor-vale-styles.sh');
const STYLES = path.join(ROOT, '.github', 'vale', 'styles');
const STYLE_NAMES = ['ai-tells', 'ai-tells-experimental', 'noslop'];
const NO_BASH = process.platform === 'win32' ? 'the script is bash, and Windows runs no bash script' : false;

const read = (file: string): string => fs.readFileSync(path.join(ROOT, file), 'utf8');
const workflow = (name: string): string => read(path.join('.github', 'workflows', `${name}.yml`)).replace(/\r\n/g, '\n');
const rules = (dir: string): string[] => fs.readdirSync(dir).filter((file) => file.endsWith('.yml'));

/** Runs a program and returns its exit status and both streams. */
const run = (argv: string[]): { status: number | null; out: string } => {
  const r = spawnSync(argv[0]!, argv.slice(1), { encoding: 'utf8' });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
};

describe('the prose rules come from the repository, never from a download', () => {
  it('declares no package in .vale.ini, which is the line that sends vale to the network', () => {
    const ini = read('.vale.ini');
    assert.doesNotMatch(ini, /^\s*Packages\s*=/m, '.vale.ini still declares Packages, so every vale sync downloads it');
    assert.match(ini, /v1\.34\.0/, '.vale.ini names neither the version the vendored ai-tells rules came from');
    assert.match(ini, /vendored/i, '.vale.ini does not say that the styles are vendored');
  });

  it('runs no vale sync in a workflow, and turns it off where a vale action would run it', () => {
    for (const name of fs.readdirSync(path.join(ROOT, '.github', 'workflows'))) {
      const body = fs.readFileSync(path.join(ROOT, '.github', 'workflows', name), 'utf8');
      assert.doesNotMatch(body, /\bvale\s+sync\b/, `${name} runs vale sync, which downloads a package`);
    }
    assert.match(workflow('prose'), /^\s+sync: 'false'$/m,
      'the vale action syncs by default; it must be told that every style is already here');
  });

  it('checks the vendored styles before vale runs, in every job that lints prose', () => {
    for (const [job, block] of workflowJobs(workflow('prose'))) {
      assert.match(block, /scripts\/check-vale-styles\.sh/, `the ${job} job would report a missing style once per file`);
    }
    const body = workflowJobs(workflow('pr-body'));
    assert.match([...body.values()].join('\n'), /scripts\/check-vale-styles\.sh/,
      'the pr-body job lints a body with the same rules, so it fails the same way');
  });

  it('holds the three style directories, with rules in them and in git', () => {
    const tracked = run(['git', '-C', ROOT, 'ls-files', '--', '.github/vale/styles']);
    for (const name of STYLE_NAMES) {
      const dir = path.join(STYLES, name);
      assert.ok(fs.existsSync(dir), `${name} is missing from .github/vale/styles`);
      assert.ok(rules(dir).length > 0, `${name} holds no rule file`);
      assert.match(tracked.out, new RegExp(`\\.github/vale/styles/${name}/`),
        `${name} is not in git, so a fresh clone has no rule and no CI run can fetch one`);
    }
  });

  it('passes on this checkout, and names the directory and the refresh when one is missing', { skip: NO_BASH }, () => {
    assert.equal(run(['bash', CHECK]).status, 0, 'the check fails on the checkout it ships with');

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vale-styles-'));
    try {
      const empty = path.join(root, 'ai-tells');
      fs.mkdirSync(empty);
      for (const name of ['ai-tells-experimental', 'noslop']) {
        fs.mkdirSync(path.join(root, name));
        fs.writeFileSync(path.join(root, name, 'Rule.yml'), 'extends: existence\nmessage: x\nlevel: error\ntokens: [x]\n');
      }

      const missing = path.join(root, 'noslop');
      fs.rmSync(missing, { recursive: true });
      const gone = run(['bash', CHECK, root]);
      assert.equal(gone.status, 1, 'a missing style directory does not fail the check');
      assert.match(gone.out, /noslop/, 'the failure does not name the directory that is missing');

      const bare = run(['bash', CHECK, root]);
      assert.match(bare.out, /vendor-vale-styles\.sh/, 'the failure does not say how to refresh the vendored copy');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('the vendored rules still load', () => {
  const vale = spawnSync('vale', ['--version'], { encoding: 'utf8' });
  const noVale = vale.status === 0 ? false : 'vale is not installed here, and the pr-body job runs this check with it';

  it('reports a known rule from each of the three styles', { skip: noVale }, () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vale-load-'));
    try {
      const card = path.join(root, 'card.md');
      fs.writeFileSync(card, [
        '# Making The Inbox Work Better For Everyone',
        '',
        'The validator engine the gate uses rejects the body.',
        '',
        'We delve into the logs.',
        '',
      ].join('\n'));
      const report = run(['vale', '--no-global', '--config', path.join(ROOT, '.vale.ini'), '--output=JSON', card]);
      const checks = Object.values(JSON.parse(report.out) as Record<string, { Check: string }[]>)
        .flat().map((alert) => alert.Check);
      for (const check of ['noslop.StackedArticles', 'ai-tells.OverusedVocabulary', 'ai-tells-experimental.HeadingTitleCase']) {
        assert.ok(checks.includes(check), `${check} did not report, so the vendored rules did not load: ${checks.join(', ')}`);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('the vendored copy has one pinned version and one way to refresh it', () => {
  it('pins the version .vale.ini names, where no CI job reads it', () => {
    const pin = read(path.join('.github', 'vale', 'packages.ini'));
    const version = /v(\d+\.\d+\.\d+)\/ai-tells\.zip/.exec(pin)?.[1];
    assert.ok(version, '.github/vale/packages.ini does not pin an ai-tells release');
    assert.match(read('.vale.ini'), new RegExp(`v${version.replaceAll('.', '\\.')}`),
      `.vale.ini names another version than the ${version} the refresh fetches`);
    for (const name of ['ai-tells', 'ai-tells-experimental']) {
      assert.match(pin, new RegExp(`${name}\\.zip`), `the refresh would not fetch ${name}`);
    }
    assert.doesNotMatch(pin, /releases\/download\/[^\s,]*noslop/, 'the refresh cannot fetch noslop, which is this repository\'s own style');

    assert.ok(fs.existsSync(REFRESH), 'there is no script to refresh the vendored copy');
    assert.match(fs.readFileSync(REFRESH, 'utf8'), /packages\.ini/, 'the refresh does not read the pinned version');
  });
});

// tbhb/vale-ai-tells is MIT, and its license asks that the notice travel with every copy of the rules. The release zips
// that `vale sync` reads carry no LICENSE, so the notice comes from the tag's source archive,
// https://github.com/tbhb/vale-ai-tells/archive/refs/tags/v1.34.0.tar.gz, whose LICENSE hashes to UPSTREAM_SHA256.
describe('the vendored ai-tells rules carry their upstream MIT notice', () => {
  const NOTICE = path.join(ROOT, '.github', 'vale', 'LICENSE-ai-tells');
  const UPSTREAM_SHA256 = 'adf519814a60378fc45fedaa358c6598cde3621154945180569784c79365d4ed';
  const COPYRIGHT = 'Copyright (c) 2025-2026 Tony Burns';
  const GRANT = 'Permission is hereby granted, free of charge, to any person obtaining a copy';
  const pinned = (): string => /v(\d+\.\d+\.\d+)\/ai-tells\.zip/.exec(read(path.join('.github', 'vale', 'packages.ini')))![1]!;
  const notice = (): string => fs.readFileSync(NOTICE, 'utf8');
  /** The license text after the header that names the source, from its `MIT License` title to the end. */
  const body = (text: string): string => {
    assert.doesNotMatch(text, /\r/, 'the notice holds a carriage return, and .gitattributes keeps every checkout at LF');
    const at = text.indexOf('MIT License\n');
    assert.notEqual(at, -1, 'the notice holds no `MIT License` title, so there is no upstream text to compare');
    return text.slice(at);
  };

  it('holds the license file in git, under a header that names the repository and the pinned version', () => {
    assert.ok(fs.existsSync(NOTICE), '.github/vale/LICENSE-ai-tells is missing, so the copy breaks the MIT condition');
    const tracked = run(['git', '-C', ROOT, 'ls-files', '--', '.github/vale/LICENSE-ai-tells']);
    assert.match(tracked.out, /LICENSE-ai-tells/, 'the notice is not in git, so a fresh clone copies the rules without it');
    const header = notice().slice(0, notice().indexOf('MIT License\n'));
    assert.match(header, /tbhb\/vale-ai-tells/, 'the header does not name the repository the rules came from');
    assert.match(header, new RegExp(`v${pinned().replaceAll('.', '\\.')}\\b`),
      `the header does not name ${pinned()}, the version .github/vale/packages.ini pins`);
  });

  it('copies the upstream LICENSE byte for byte, with no word reformatted', () => {
    const text = body(notice());
    assert.ok(text.includes(`${COPYRIGHT}\n`), 'the notice lacks the upstream copyright line');
    assert.ok(text.includes(`${GRANT}\n`), 'the notice lacks the first line of the permission grant');
    const sha = createHash('sha256').update(text).digest('hex');
    assert.equal(sha, UPSTREAM_SHA256, 'the license text differs from the LICENSE of the upstream v1.34.0 archive');
  });

  it('fails the style check, naming what is missing, when the notice is gone or altered', { skip: NO_BASH }, () => {
    const out = run(['bash', CHECK]);
    assert.equal(out.status, 0, `the check fails on the checkout it ships with: ${out.out}`);
    assert.match(out.out, /prose: the ai-tells MIT notice names v\d+\.\d+\.\d+ in \.github\/vale\/LICENSE-ai-tells/,
      'a passing run does not print its ok line for the notice');

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vale-notice-'));
    try {
      const copy = path.join(root, 'LICENSE-ai-tells');
      const fails = (text: string | null, expect: RegExp, why: string): void => {
        if (text === null) fs.rmSync(copy, { force: true });
        else fs.writeFileSync(copy, text);
        const r = run(['bash', CHECK, STYLES, copy]);
        assert.equal(r.status, 1, `${why}, and the check passes`);
        assert.match(r.out, expect, `${why}, and the failure does not say so: ${r.out}`);
      };
      fails(null, /LICENSE-ai-tells is missing/, 'the notice is missing');
      fails(notice().replace(COPYRIGHT, 'Copyright'), /upstream copyright line/, 'the copyright line is gone');
      fails(notice().replace(GRANT, 'Permission is granted'), /permission grant/, 'the grant is reworded');
      fails(notice().replace('tbhb/vale-ai-tells', 'some styles'), /does not name tbhb\/vale-ai-tells/,
        'the notice does not say where the rules came from');
      fails(notice().replaceAll(`v${pinned()}`, 'v0.0.1'), new RegExp(`does not name v${pinned().replaceAll('.', '\\.')}`),
        'the notice names another version than the pin');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
