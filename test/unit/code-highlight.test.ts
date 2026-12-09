// Fenced code takes colors by its fence's language: web/highlight.js draws Prism's tokens as spans of text.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { after, before, describe, it } from 'node:test';
import { PRISM_SCRIPTS, fenceLanguage } from '../../web/highlight.js';
import { renderMarkdown } from '../../web/markdown.js';

type El = { type: string; props: Record<string, unknown>; children: unknown[] };
const h = (type: string, props: Record<string, unknown> | null, ...children: unknown[]): El => ({ type, props: props ?? {}, children: children.flat() });
const all = (n: unknown, found: El[] = []): El[] => {
  if (Array.isArray(n)) n.forEach((c) => all(c, found));
  else if (n && typeof n === 'object') { found.push(n as El); (n as El).children.forEach((c) => all(c, found)); }
  return found;
};
const text = (n: unknown): string => (typeof n === 'string' ? n : Array.isArray(n) ? n.map(text).join('') : n && typeof n === 'object' ? text((n as El).children) : '');
/** The one code element of a single fenced block. */
const code = (src: string): El => {
  const codes = all(renderMarkdown(h, src)).filter((e) => e.type === 'code');
  assert.equal(codes.length, 1);
  return codes[0]!;
};
/** Each token span's class and text, in order. */
const tokens = (el: El): [string, string][] => all(el.children).filter((e) => e.type === 'span').map((e) => [String(e.props['className']), text(e)]);
const hasToken = (el: El, cls: string, t: string) => tokens(el).some(([c, s]) => c.split(' ').includes(cls) && s === t);

// The page loads these files as classic scripts. Node loads the same files, in the same order, onto the global the page uses.
const require = createRequire(import.meta.url);
const g = globalThis as { Prism?: unknown };

describe('colors in fenced code', () => {
  // Inside the describe, because the unit tests share one process and a top-level hook would load Prism for every file.
  before(() => { for (const f of PRISM_SCRIPTS) require(`prismjs/components/${f}`); });
  after(() => {
    delete g.Prism;
    for (const f of PRISM_SCRIPTS) delete require.cache[require.resolve(`prismjs/components/${f}`)];
  });

  it('colors JSON keys, strings, numbers and literals by the fence', () => {
    const el = code('```json\n{"name": "inbox", "port": 8080, "ok": true}\n```');
    assert.ok(hasToken(el, 'tok-property', '"name"'), JSON.stringify(tokens(el)));
    assert.ok(hasToken(el, 'tok-string', '"inbox"'));
    assert.ok(hasToken(el, 'tok-number', '8080'));
    assert.ok(hasToken(el, 'tok-boolean', 'true'));
    assert.equal(text(el), '{"name": "inbox", "port": 8080, "ok": true}');
  });

  it('colors Markdown headings, bold, lists and inline code', () => {
    const src = '# Title\n\n- **bold** item\n- `npm test`';
    const el = code(`\`\`\`markdown\n${src}\n\`\`\``);
    assert.ok(tokens(el).some(([c, s]) => c.includes('tok-title') && s === '# Title'), JSON.stringify(tokens(el)));
    assert.ok(tokens(el).some(([c, s]) => c.includes('tok-bold') && s === '**bold**'));
    assert.ok(tokens(el).some(([c, s]) => c.includes('tok-list') && s === '-'));
    assert.ok(tokens(el).some(([c, s]) => c.includes('tok-code-snippet') && s === '`npm test`'));
    assert.equal(text(el), src);
    assert.equal(text(code(`\`\`\`md\n${src}\n\`\`\``)), src);
    assert.ok(tokens(code(`\`\`\`md\n${src}\n\`\`\``)).length > 0, 'md is Markdown');
  });

  it('colors a keyword in each language the inbox promises, by its name or a short name', () => {
    const cases: [string, string, string][] = [
      ['python', 'def f():\n    return 1', 'def'], ['py', 'import os', 'import'],
      ['typescript', 'const x: number = 1', 'const'], ['ts', 'interface A {}', 'interface'],
      ['javascript', 'let a = 1', 'let'], ['js', 'function f() {}', 'function'],
      ['java', 'public class A {}', 'public'], ['go', 'func main() {}', 'func'], ['golang', 'package main', 'package'],
      ['rust', 'fn main() {}', 'fn'], ['c', 'int main(void) { return 0; }', 'return'],
      ['bash', 'if true; then echo; fi', 'if'], ['sh', 'for f in *; do :; done', 'for'], ['shell', 'while true; do :; done', 'while'],
    ];
    for (const [lang, src, keyword] of cases) {
      const el = code(`\`\`\`${lang}\n${src}\n\`\`\``);
      assert.ok(hasToken(el, 'tok-keyword', keyword), `${lang}: ${JSON.stringify(tokens(el))}`);
      assert.equal(text(el), src, lang);
    }
  });

  it('colors YAML keys and the lines a diff adds and removes', () => {
    const yaml = code('```yaml\nname: ci\non: push\n```');
    assert.ok(tokens(yaml).some(([c, s]) => c.includes('tok-key') && s === 'name'), JSON.stringify(tokens(yaml)));
    const diff = code('```diff\n-old\n+new\n```');
    assert.ok(tokens(diff).some(([c, s]) => c.includes('tok-deleted') && s.startsWith('-old')), JSON.stringify(tokens(diff)));
    assert.ok(tokens(diff).some(([c, s]) => c.includes('tok-inserted') && s.startsWith('+new')));
  });

  it('leaves a block with no language, or one Prism does not know, as plain text', () => {
    assert.deepEqual(code('```\n{"a": 1}\n```').children, ['{"a": 1}']);
    assert.deepEqual(code('```cobol\nDISPLAY "HI".\n```').children, ['DISPLAY "HI".']);
    assert.deepEqual(code('```constructor\nx\n```').children, ['x']);
  });

  it('keeps HTML in a block as text: no element, attribute or raw HTML comes from the code', () => {
    const src = '<img src=x onerror="alert(1)"><script>alert(2)</script>';
    for (const lang of ['html', 'markdown', 'json', 'javascript']) {
      const el = code(`\`\`\`${lang}\n${src}\n\`\`\``);
      const elements = all(el.children);
      assert.ok(elements.every((e) => e.type === 'span'), `${lang}: only spans`);
      assert.ok(elements.every((e) => Object.keys(e.props).every((k) => k === 'key' || k === 'className')), `${lang}: only key and class`);
      assert.ok(elements.every((e) => /^tok( tok-[\w-]+)+$/.test(String(e.props['className']))), `${lang}: class names from token types`);
      assert.equal(text(el), src, lang);
    }
    assert.ok(tokens(code(`\`\`\`html\n${src}\n\`\`\``)).length > 0, 'the html block is colored');
  });

  it('reads the language from the first word of the fence', () => {
    assert.equal(fenceLanguage('```json'), 'json');
    assert.equal(fenceLanguage('``` TypeScript title="a.ts"'), 'typescript');
    assert.equal(fenceLanguage('```'), undefined);
  });

  it('loads every Prism file the page needs, in this order, in the page and in Storybook', () => {
    const page = fs.readFileSync(new URL('../../web/index.html', import.meta.url), 'utf8');
    const story = fs.readFileSync(new URL('../../.storybook/preview-head.html', import.meta.url), 'utf8');
    for (const html of [page, story]) {
      const loaded = [...html.matchAll(/src="vendor\/prism\/([\w.-]+)"/g)].map((m) => m[1]);
      assert.deepEqual(loaded, PRISM_SCRIPTS);
      assert.ok(html.indexOf('vendor/prism/') < html.indexOf('app.js') || !html.includes('app.js'));
    }
  });
});
