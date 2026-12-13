// The hosted inbox logs why a request failed, so the deployment has to keep what the Worker logs.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

describe('wrangler.jsonc', () => {
  it('keeps the Worker logs, and no invocation log, whose request addresses hold ids and tickets', () => {
    const source = readFileSync(new URL('../../wrangler.jsonc', import.meta.url), 'utf8');
    const config = JSON.parse(source.replace(/^\s*\/\/.*$/gm, '')) as { observability?: { enabled?: boolean; logs?: { invocation_logs?: boolean } } };
    assert.equal(config.observability?.enabled, true);
    assert.equal(config.observability?.logs?.invocation_logs, false);
  });
});
