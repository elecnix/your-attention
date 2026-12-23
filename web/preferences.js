// Choices a drawn widget offers in the settings, such as how each diff opens. Only a renderer in the page's own code
// declares one, as data beside the renderer, and web/markdown.js exports the one list, which the settings pane reads. The
// inbox never takes a declaration, and neither does a widget an agent saves. A value stays in this browser, under
// `pref:<widget id>:<key>`. This module reads no browser globals, so Node loads it: the caller gives it the store.
const PREFIX = 'pref:';
const listeners = new Set();
const nameOf = (widget, key) => `${PREFIX}${widget}:${key}`;

/** Every preference of these renderers, each `{id, preferences: [{key, label, default, values: [{id, label}]}]}`, as one
 * flat list. It throws for a widget id or a key declared twice, and for a default that is not one of the values. */
export function registry(widgets) {
  const names = new Set();
  const ids = new Set();
  return widgets.flatMap((w) => {
    if (ids.has(w.id)) throw new Error(`two widgets declare preferences as ${w.id}`);
    ids.add(w.id);
    return (w.preferences ?? []).map((p) => {
      const name = nameOf(w.id, p.key);
      if (names.has(name)) throw new Error(`the widget ${w.id} declares the preference ${p.key} twice`);
      names.add(name);
      if (!p.values.some((v) => v.id === p.default)) throw new Error(`the default of ${name} is not one of its values`);
      return { ...p, name };
    });
  });
}

/** The value in force: the stored one when the preference still offers it, or its default. */
export function preferenceValue(store, preference) {
  const stored = store.get(preference.name);
  return preference.values.some((v) => v.id === stored) ? stored : preference.default;
}

export function setPreference(store, preference, value) {
  store.set(preference.name, value);
  listeners.forEach((f) => f());
}

/** Hear each change made on this page. Returns the way to stop. */
export function onPreference(f) {
  listeners.add(f);
  return () => listeners.delete(f);
}

/** The stored keys that no renderer declares any more, among all the keys of the browser's storage. */
export const staleKeys = (keys, declared) => keys.filter((k) => k.startsWith(PREFIX) && !declared.some((p) => p.name === k));
