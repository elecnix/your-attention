import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { cpuLimit, createNamespace, deleteNamespace, deleteWorker, plan, type Account } from '../../scripts/measure-sealed-cf.ts';

function account(answer: (method: string, url: string) => { status: number; body?: unknown }) {
  const calls: { method: string; url: string }[] = [];
  const a: Account = {
    accountId: 'acct', token: 'tok',
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      calls.push({ method, url: String(input) });
      const r = answer(method, String(input));
      return new Response(JSON.stringify(r.body ?? {}), { status: r.status });
    }) as typeof fetch,
  };
  return { a, calls };
}

describe('deleting', () => {
  it('refuses any name that is not the measurement\'s own, before any request', async () => {
    const { a, calls } = account(() => ({ status: 200 }));
    for (const name of ['app', 'your-attention-files', 'telemetry', 'your-attention-measure-', 'your-attention-measure-1/../app', 'xyour-attention-measure-1']) {
      await assert.rejects(deleteWorker(a, name), /refusing/, name);
      await assert.rejects(deleteNamespace(a, name), /refusing/, name);
      await assert.rejects(createNamespace(a, name), /refusing/, name);
      await assert.rejects(cpuLimit(a, name), /refusing/, name);
    }
    assert.equal(calls.length, 0);
  });
  it('deletes a Worker, forced, and checks it is gone', async () => {
    let deleted = false;
    const { a, calls } = account((m, u) => (m === 'DELETE' ? ((deleted = true), { status: 200 }) : { status: deleted ? 404 : 200 }));
    assert.match(await deleteWorker(a, 'your-attention-measure-7'), /the Worker your-attention-measure-7/);
    assert.ok(calls[0]!.url.endsWith('/workers/scripts/your-attention-measure-7?force=true'));
  });
  it('fails when the Worker still answers after its delete', async () => {
    const { a } = account(() => ({ status: 200 }));
    await assert.rejects(deleteWorker(a, 'your-attention-measure-7'), /still answers/);
  });
  it('counts a Worker or a namespace that is not there as already gone', async () => {
    const w = account(() => ({ status: 404 }));
    assert.match(await deleteWorker(w.a, 'your-attention-measure-7'), /already gone/);
    const n = account(() => ({ status: 200, body: { result: [{ id: 'p', title: 'prod-invites' }] } }));
    assert.match(await deleteNamespace(n.a, 'your-attention-measure-7'), /already gone/);
    assert.ok(!n.calls.some((c) => c.method === 'DELETE'), 'a namespace with another title is never deleted');
  });
  it('deletes only the namespace whose title matches', async () => {
    const { a, calls } = account((m) => (m === 'GET' ? { status: 200, body: { result: [{ id: 'p', title: 'prod' }, { id: 'm', title: 'your-attention-measure-7' }] } } : { status: 200 }));
    await deleteNamespace(a, 'your-attention-measure-7');
    assert.deepEqual(calls.filter((c) => c.method === 'DELETE').map((c) => c.url.split('/').pop()), ['m']);
  });
});

describe('reading', () => {
  it('reads the CPU limit, or says there is none', async () => {
    assert.equal(await cpuLimit(account(() => ({ status: 200, body: { result: { limits: { cpu_ms: 30000 } } } })).a, 'your-attention-measure-7'), 30000);
    assert.equal(await cpuLimit(account(() => ({ status: 200, body: { result: {} } })).a, 'your-attention-measure-7'), undefined);
  });
  it('names the Workers plan, or says it cannot', async () => {
    assert.equal(await plan(account(() => ({ status: 200, body: { result: [{ rate_plan: { public_name: 'Workers Free' } }, { rate_plan: { public_name: 'Pro' } }] } })).a), 'Workers Free');
    assert.match(await plan(account(() => ({ status: 403 })).a), /not readable/);
  });
  it('never puts the token in an error', async () => {
    const { a } = account(() => ({ status: 500, body: { errors: [{ message: 'boom' }] } }));
    await assert.rejects(createNamespace(a, 'your-attention-measure-7'), (e: Error) => !e.message.includes('tok') && /500: boom/.test(e.message));
  });
});
