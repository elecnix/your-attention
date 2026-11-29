// The list of saved templates and widgets the page shows, and the preview it asks the inbox for.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Template } from '../../src/core/types.ts';
import { placeholders, previewRequest, sampleValues, savedRows } from '../../web/saved.js';

const version = (n: number, at: number, extra: Record<string, unknown> = {}) => ({ version: n, source: `root = TextContent("v${n}")`, at, ...extra });

describe('the saved templates and widgets', () => {
  it('lists each kind newest save first, whatever order the inbox sends them in', () => {
    // The inbox lists by name, so the fixture's order is the opposite of the one the page shows.
    const templates = [
      { name: 'alpha', versions: [version(1, 100)] },
      { name: 'beta', versions: [version(1, 50), version(2, 300, { agent: 'claude:b' })] },
      { name: 'gamma', versions: [version(1, 200)] },
    ];
    const widgets: Template[] = [
      { name: 'mermaid', builtin: true, versions: [version(1, 0)] },
      { name: 'card-a', versions: [version(1, 10)] },
      { name: 'card-b', versions: [version(1, 20), version(2, 30, { agent: 'pi:c' })] },
    ];
    const rows = savedRows(templates, widgets);
    assert.deepEqual(rows.templates.map((r) => r.name), ['beta', 'gamma', 'alpha']);
    assert.deepEqual(rows.widgets.map((r) => r.name), ['card-b', 'card-a'], 'a built-in widget is no agent\'s, so the list leaves it out');
    assert.deepEqual(rows.templates[0], { kind: 'template', name: 'beta', version: 2, versions: 2, agent: 'claude:b', at: 300 });
    assert.equal(rows.templates[1]!.agent, null, 'a version saved before the inbox kept its agent has none');
  });

  it('reads an empty or missing list as no rows', () => {
    assert.deepEqual(savedRows(undefined, null), { templates: [], widgets: [] });
  });
});

describe('the sample values of a preview', () => {
  it('names each placeholder once, in the order the source first uses it', () => {
    const source = 'root = Card([head, link])\nhead = CardHeader({{title}}, {{subtitle}})\nlink = Button({{title}}, @OpenUrl({{url}}))';
    assert.deepEqual(placeholders(source), ['title', 'subtitle', 'url']);
  });

  it('fills each placeholder with its own name, so the preview shows where each value lands', () => {
    assert.deepEqual(sampleValues('a = TextContent({{state}})\nb = TextContent({{url}})'), { state: 'state', url: 'url' });
    assert.deepEqual(sampleValues('root = TextContent("fixed")'), {});
  });
});

describe('the preview the page asks the inbox for', () => {
  it('fills a template version with the sample values', () => {
    assert.deepEqual(previewRequest('template', 'plan', 2, 'root = Card([TextContent({{goal}})])'), {
      card: { title: 'Preview of template plan', template: { name: 'plan', version: 2, vars: { goal: 'goal' } } },
    });
  });

  it('places a widget version as the root of a body, with the sample values', () => {
    assert.deepEqual(previewRequest('widget', 'pull-request', 3, 'root = Card([head])\nhead = CardHeader({{title}}, {{url}})'), {
      card: { title: 'Preview of widget pull-request', body: 'root = widget pull-request@3 {"title":"title","url":"url"}' },
    });
  });
});
