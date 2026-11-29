// The saved templates and widgets an agent keeps, as the page lists them and previews one: each name, the agent that
// saved each version, and the sample values a preview fills its placeholders with. No browser globals, so Node reads it.
// The types are in saved.d.ts. It reads no browser globals, so Node loads it for a test.

/**
 * The rows of the list, one kind at a time, the name saved most recently first. A built-in widget belongs to the inbox,
 * so no agent saved it and it earns no row.
 * @param {readonly import('../src/core/types.ts').Template[] | undefined | null} templates
 * @param {readonly import('../src/core/types.ts').Template[] | undefined | null} widgets
 */
export function savedRows(templates, widgets) {
  const rows = (list, kind) => (list || [])
    .filter((s) => !s.builtin && s.versions && s.versions.length > 0)
    .map((s) => {
      const last = s.versions[s.versions.length - 1];
      return { kind, name: s.name, version: last.version, versions: s.versions.length, agent: last.agent || null, at: last.at };
    })
    .sort((a, b) => b.at - a.at || a.name.localeCompare(b.name));
  return { templates: rows(templates, 'template'), widgets: rows(widgets, 'widget') };
}

/**
 * Each `{{name}}` of a source, once, in the order the source first uses it.
 * @param {string} source
 * @returns {string[]}
 */
export function placeholders(source) {
  return [...new Set([...String(source ?? '').matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]))];
}

/**
 * A made-up value for each placeholder. Its own name, so a reader sees where each value landed.
 * @param {string} source
 * @returns {Record<string, string>}
 */
export function sampleValues(source) {
  return Object.fromEntries(placeholders(source).map((name) => [name, name]));
}

/**
 * What the page sends to `POST /v1/preview` to see a version filled in. A template fills with the sample values, and a
 * widget is placed as the root of a body with them, which is how a card places it. The inbox answers with the body it
 * would store, without storing anything.
 * @param {'template' | 'widget'} kind
 * @param {string} name
 * @param {number} version
 * @param {string} source
 */
export function previewRequest(kind, name, version, source) {
  const vars = sampleValues(source);
  const title = `Preview of ${kind} ${name}`;
  if (kind === 'template') return { card: { title, template: { name, version, vars } } };
  return { card: { title, body: `root = widget ${name}@${version} ${JSON.stringify(vars)}` } };
}
