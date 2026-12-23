// What a drawn widget offers in the settings: declared as data beside its renderer, stored in the browser.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { WIDGET_PREFERENCES } from '../../web/markdown.js';
import { onPreference, preferenceValue, registry, setPreference, staleKeys } from '../../web/preferences.js';

const layout = { key: 'layout', label: 'Layout', default: 'a', values: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] };
const memory = (values: Record<string, unknown> = {}) => ({ values, get: (k: string) => values[k] ?? null, set: (k: string, v: unknown) => { values[k] = v; } });

describe('widget preferences', () => {
  it('loads the page\'s own list, each stored under its widget and key', () => {
    assert.deepEqual(WIDGET_PREFERENCES.map((p) => p.name), ['pref:file-diff:layout']);
  });

  it('refuses two declarations that share an id, a key declared twice, and a default that is no value', () => {
    assert.throws(() => registry([{ id: 'x', preferences: [layout] }, { id: 'x', preferences: [{ ...layout, key: 'other' }] }]), /two widgets declare preferences as x/);
    assert.throws(() => registry([{ id: 'x', preferences: [layout, layout] }]), /declares the preference layout twice/);
    assert.throws(() => registry([{ id: 'x', preferences: [{ ...layout, default: 'c' }] }]), /default/);
  });

  it('adds nothing for a renderer that declares nothing', () => {
    assert.deepEqual(registry([{ id: 'plain' }]), []);
  });

  it('reads the default until the person chooses, and for a value no longer offered', () => {
    const [p] = registry([{ id: 'x', preferences: [layout] }]);
    const store = memory();
    let heard = 0;
    const stop = onPreference(() => { heard++; });
    assert.equal(preferenceValue(store, p!), 'a');
    setPreference(store, p!, 'b');
    stop();
    assert.equal(heard, 1);
    assert.equal(preferenceValue(store, p!), 'b');
    assert.equal(preferenceValue(memory({ 'pref:x:layout': 'gone' }), p!), 'a');
  });

  it('finds the stored keys no renderer declares, and no other key', () => {
    assert.deepEqual(staleKeys(['wrapLines', 'pref:x:layout', 'pref:gone:k'], registry([{ id: 'x', preferences: [layout] }])), ['pref:gone:k']);
  });
});
