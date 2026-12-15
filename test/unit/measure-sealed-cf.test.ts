import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { cpuLimit, createBucket, createNamespace, deleteBucket, deleteNamespace, deleteWorker, plan, sweep, type Account } from '../../scripts/measure-sealed-cf.ts';

function account(answer: (method: string, url: string) => { status: number; body?: unknown }) {
  const calls: { method: string; url: string; body?: unknown }[] = [];
  const a: Account = {
    accountId: 'acct', token: 'tok',
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      calls.push({ method, url: String(input), ...(init?.body === undefined ? {} : { body: init.body }) });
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

describe('the R2 bucket of a run', () => {
  const name = 'your-attention-measure-7';
  it('is made and deleted only under the measurement\'s own name', async () => {
    const { a, calls } = account(() => ({ status: 200 }));
    for (const other of ['your-attention-files', 'your-attention-measure-', 'your-attention-measure-7/../x']) {
      await assert.rejects(createBucket(a, other), /refusing/, other);
      await assert.rejects(deleteBucket(a, other), /refusing/, other);
    }
    assert.equal(calls.length, 0);
    await createBucket(a, name);
    assert.deepEqual(calls.map((c) => [c.method, c.url.split('/accounts/acct')[1], c.body]), [['POST', '/r2/buckets', JSON.stringify({ name })]]);
  });
  it('is emptied over every page before it is deleted', async () => {
    const { a, calls } = account((m, u) => {
      if (m !== 'GET') return { status: 200 };
      return u.includes('cursor=next') ? { status: 200, body: { result: [{ key: 'c' }] } } : { status: 200, body: { result: [{ key: 'in/a b' }, { key: 'b' }], result_info: { is_truncated: true, cursor: 'next' } } };
    });
    assert.equal(await deleteBucket(a, name), `the R2 bucket ${name}`);
    assert.deepEqual(calls.filter((c) => c.method === 'DELETE').map((c) => c.url.split('/r2/buckets/')[1]), [`${name}/objects/in%2Fa%20b`, `${name}/objects/b`, `${name}/objects/c`, name]);
  });
  it('counts as already gone when it is not there, and fails with Cloudflare\'s own words otherwise', async () => {
    assert.match(await deleteBucket(account(() => ({ status: 404 })).a, name), /already gone/);
    await assert.rejects(createBucket(account(() => ({ status: 403, body: { errors: [{ message: 'no R2' }] } })).a, name), /creating the R2 bucket answered 403: no R2/);
  });
  it('stops after 100 pages of a listing that never ends, and names the listing', async () => {
    const objects = account(() => ({ status: 200, body: { result: [], result_info: { is_truncated: true, cursor: 'same' } } }));
    await assert.rejects(deleteBucket(objects.a, name), /listing the objects of the R2 bucket: more than 100 pages/);
    assert.equal(objects.calls.length, 100);
    const buckets = account((m, u) => ({ status: 200, body: u.includes('/r2/buckets?') ? { result: { buckets: [] }, result_info: { cursor: 'same' } } : { result: [] } }));
    await assert.rejects(sweep(buckets.a), /listing R2 buckets: more than 100 pages/);
  });
  it('is swept when it is all that an earlier run left', async () => {
    const { a, calls } = account((m, u) => {
      if (m === 'GET' && u.includes('/r2/buckets?')) return { status: 200, body: { result: { buckets: [{ name: 'your-attention-files' }, { name }] } } };
      if (m === 'GET' && u.includes('/settings')) return { status: 404 };
      return { status: m === 'DELETE' && u.includes('/workers/') ? 404 : 200, body: { result: [] } };
    });
    assert.deepEqual(await sweep(a), { deleted: [`the R2 bucket ${name}`], left: [] });
    assert.ok(!calls.some((c) => c.url.includes('your-attention-files')));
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

describe('the sweep of leftovers', () => {
  it('deletes only Workers and namespaces of the measurement, and leaves the rest and names the guard refuses', async () => {
    const gone = new Set<string>();
    const { a, calls } = account((m, u) => {
      if (m === 'GET' && u.endsWith('/workers/scripts')) return { status: 200, body: { result: [{ id: 'app' }, { id: 'telemetry' }, { id: 'your-attention-measure-11' }, { id: 'your-attention-measure-' }, { id: 'your-attention-measure-Bad_Name' }] } };
      if (m === 'GET' && u.includes('/storage/kv/namespaces?')) return { status: 200, body: { result: [{ id: 'k1', title: 'prod-invites' }, { id: 'k2', title: 'your-attention-measure-11' }] } };
      if (m === 'DELETE') { gone.add(u); return { status: 200 }; }
      if (m === 'GET' && u.includes('/settings')) return { status: 404 };
      return { status: 200 };
    });
    const r = await sweep(a);
    assert.deepEqual(r.left.sort(), ['your-attention-measure-', 'your-attention-measure-Bad_Name']);
    assert.ok(r.deleted.some((d) => /Worker your-attention-measure-11/.test(d)));
    assert.ok(r.deleted.some((d) => /KV namespace your-attention-measure-11/.test(d)));
    const deletes = calls.filter((c) => c.method === 'DELETE').map((c) => c.url);
    assert.ok(deletes.every((u) => /your-attention-measure-11|\/k2$/.test(u)), deletes.join(' '));
    assert.ok(!deletes.some((u) => /\/app|telemetry|k1/.test(u)));
  });
  it('says nothing was found when nothing is left', async () => {
    const { a } = account((m, u) => ({ status: 200, body: { result: [] } }));
    assert.deepEqual(await sweep(a), { deleted: [], left: [] });
  });
  it('reads a body that is not JSON as an empty list, with no TypeError', async () => {
    const a: Account = { accountId: 'acct', token: 'tok', fetch: (async () => new Response('<html>oops</html>', { status: 200 })) as typeof fetch };
    assert.deepEqual(await sweep(a), { deleted: [], left: [] });
  });
});

describe('a list of many pages', () => {
  it('finds a namespace on a later page, so a teardown never reports it gone while it stays', async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => ({ id: `n${i}`, title: `other-${i}` }));
    const { a, calls } = account((m, u) => {
      if (m === 'GET' && u.includes('/storage/kv/namespaces?')) return { status: 200, body: u.includes('page=2') ? { result: [{ id: 'mine', title: 'your-attention-measure-9' }], result_info: { total_pages: 2 } } : { result: page1, result_info: { total_pages: 2 } } };
      return { status: 200 };
    });
    assert.match(await deleteNamespace(a, 'your-attention-measure-9'), /the KV namespace your-attention-measure-9/);
    assert.ok(calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/mine')));
  });
});
