// The Cloudflare calls of the staging measurement (#534): make and delete its KV namespace, R2 bucket and Worker, and read the
// plan and the CPU limit the deploy got. Each takes `fetch`, so a unit test answers for the API. Every delete refuses a
// name that does not start with your-attention-measure-, and a name that is not found counts as already deleted.
import { assertStagingName, STAGING_PREFIX } from './measure-sealed-lib.ts';

export interface Account { fetch: typeof fetch; accountId: string; token: string }

const API = 'https://api.cloudflare.com/client/v4';

async function api(a: Account, method: string, path: string, body?: string, type = 'application/json'): Promise<{ status: number; json: any }> {
  const res = await a.fetch(`${API}/accounts/${a.accountId}${path}`, {
    method,
    headers: { authorization: `Bearer ${a.token}`, ...(body === undefined ? {} : { 'content-type': type }) },
    ...(body === undefined ? {} : { body }),
  });
  const text = await res.text();
  let json: any;
  try { json = JSON.parse(text); } catch { json = undefined; }
  return { status: res.status, json };
}

/** Every page of a list route. Cloudflare answers `result_info.total_pages`, and a short page also ends the list. */
async function listAll(a: Account, path: string, what: string): Promise<any[]> {
  const out: any[] = [];
  for (let page = 1; page <= 100; page++) {
    const r = await api(a, 'GET', `${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
    if (r.status !== 200) fail(what, r);
    const rows = (r.json?.result ?? []) as any[];
    out.push(...rows);
    const pages = Number(r.json?.result_info?.total_pages);
    if (rows.length < 100 || (Number.isFinite(pages) && page >= pages)) return out;
  }
  throw new Error(`${what}: more than 100 pages, which this job does not follow`);
}

/** Follows a cursor until it is empty. A listing that keeps handing one out fails by name, and not at the job's timeout. */
async function eachPage(what: string, page: (cursor: string) => Promise<string>): Promise<void> {
  let cursor = '';
  for (let n = 0; n < 100; n++) {
    cursor = await page(cursor);
    if (!cursor) return;
  }
  throw new Error(`${what}: more than 100 pages, which this job does not follow`);
}

const fail = (what: string, r: { status: number; json: any }): never => {
  // The message holds the status and Cloudflare's own error text, never a request header.
  const why = (r.json?.errors ?? []).map((e: { message?: string }) => e.message).join('; ');
  throw new Error(`${what} answered ${r.status}${why ? `: ${why}` : ''}`);
};

export async function createNamespace(a: Account, title: string): Promise<string> {
  assertStagingName(title);
  const r = await api(a, 'POST', '/storage/kv/namespaces', JSON.stringify({ title }));
  const id = r.json?.result?.id;
  if (r.status !== 200 || typeof id !== 'string') fail('creating the KV namespace', r);
  return id;
}

/** One invite code that lets five inboxes be created, within the hour. */
export async function putInvite(a: Account, namespaceId: string, code: string, now: number): Promise<void> {
  const r = await api(a, 'PUT', `/storage/kv/namespaces/${namespaceId}/values/${encodeURIComponent(`invite:${code}`)}`, `5 ${new Date(now + 3600_000).toISOString()}`, 'text/plain');
  if (r.status !== 200) fail('writing the invite code', r);
}

/** Deletes a namespace this run made, found by its title, and says what happened. */
export async function deleteNamespace(a: Account, title: string): Promise<string> {
  assertStagingName(title);
  const found = ((await listAll(a, '/storage/kv/namespaces?order=title&direction=asc', 'listing KV namespaces')) as { id: string; title: string }[]).filter((n) => n.title === title);
  if (!found.length) return `no KV namespace ${title}, already gone`;
  for (const n of found) {
    const r = await api(a, 'DELETE', `/storage/kv/namespaces/${n.id}`);
    if (r.status !== 200 && r.status !== 404) fail('deleting the KV namespace', r);
  }
  return `the KV namespace ${title}`;
}

export async function createBucket(a: Account, name: string): Promise<void> {
  assertStagingName(name);
  const r = await api(a, 'POST', '/r2/buckets', JSON.stringify({ name }));
  if (r.status !== 200) fail('creating the R2 bucket', r);
}

/** Empties and deletes the bucket a run made. R2 refuses to delete a bucket that still holds an object. */
export async function deleteBucket(a: Account, name: string): Promise<string> {
  assertStagingName(name);
  const objects = `/r2/buckets/${name}/objects`;
  let gone = false;
  await eachPage('listing the objects of the R2 bucket', async (cursor) => {
    const page = await api(a, 'GET', cursor ? `${objects}?cursor=${encodeURIComponent(cursor)}` : objects);
    if (page.status === 404) { gone = true; return ''; }
    if (page.status !== 200) fail('listing the objects of the R2 bucket', page);
    for (const o of (page.json?.result ?? []) as { key: string }[]) {
      const r = await api(a, 'DELETE', `${objects}/${encodeURIComponent(o.key)}`);
      if (r.status !== 200 && r.status !== 404) fail('deleting an object of the R2 bucket', r);
    }
    return page.json?.result_info?.is_truncated ? String(page.json.result_info.cursor) : '';
  });
  if (gone) return `no R2 bucket ${name}, already gone`;
  const r = await api(a, 'DELETE', `/r2/buckets/${name}`);
  if (r.status === 404) return `no R2 bucket ${name}, already gone`;
  if (r.status !== 200) fail('deleting the R2 bucket', r);
  return `the R2 bucket ${name}`;
}

/** The names of the account's buckets that start with the measurement's prefix. */
async function stagingBuckets(a: Account): Promise<string[]> {
  const names: string[] = [];
  await eachPage('listing R2 buckets', async (cursor) => {
    const r = await api(a, 'GET', `/r2/buckets?per_page=1000${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    if (r.status !== 200) fail('listing R2 buckets', r);
    names.push(...((r.json?.result?.buckets ?? []) as { name?: string }[]).map((b) => b.name ?? ''));
    return String(r.json?.result_info?.cursor ?? '');
  });
  return names.filter((n) => n.startsWith(STAGING_PREFIX));
}

/** Deletes the Worker, which takes its Durable Object namespace and their storage with it. */
export async function deleteWorker(a: Account, name: string): Promise<string> {
  assertStagingName(name);
  const r = await api(a, 'DELETE', `/workers/scripts/${encodeURIComponent(name)}?force=true`);
  if (r.status === 404) return `no Worker ${name}, already gone`;
  if (r.status !== 200) fail('deleting the Worker', r);
  const check = await api(a, 'GET', `/workers/scripts/${encodeURIComponent(name)}/settings`);
  if (check.status !== 404) throw new Error(`the Worker ${name} still answers after its delete`);
  return `the Worker ${name} with its Durable Objects`;
}

/** The CPU limit of the deployed script, or undefined when the settings do not carry one. */
export async function cpuLimit(a: Account, name: string): Promise<number | undefined> {
  assertStagingName(name);
  const r = await api(a, 'GET', `/workers/scripts/${encodeURIComponent(name)}/settings`);
  const ms = r.json?.result?.limits?.cpu_ms;
  return r.status === 200 && typeof ms === 'number' ? ms : undefined;
}

/** The Workers plan of the account, as its subscription names it, or a sentence that says it could not be read. */
export async function plan(a: Account): Promise<string> {
  const r = await api(a, 'GET', '/subscriptions');
  const names = r.status === 200 ? ((r.json?.result ?? []) as { rate_plan?: { public_name?: string } }[]).map((s) => s.rate_plan?.public_name ?? '').filter((n) => /worker/i.test(n)) : [];
  return names.length ? names.join(', ') : 'not readable with this token (the deploy ran in the account that production uses)';
}

/**
 * Deletes what an earlier run left, such as a Worker or a KV namespace from a run that was cancelled or crashed before its
 * teardown. Only names that pass the same guard as every delete go. A name with the prefix that the guard refuses is
 * reported and left alone.
 */
export async function sweep(a: Account): Promise<{ deleted: string[]; left: string[] }> {
  const scripts = await api(a, 'GET', '/workers/scripts');
  if (scripts.status !== 200) fail('listing Workers', scripts);
  const spaces = await listAll(a, '/storage/kv/namespaces', 'listing KV namespaces');
  const names = new Set<string>([
    ...((scripts.json?.result ?? []) as { id?: string }[]).map((s) => s.id ?? ''),
    ...(spaces as { title?: string }[]).map((n) => n.title ?? ''),
    ...await stagingBuckets(a),
  ].filter((n) => n.startsWith(STAGING_PREFIX)));
  const deleted: string[] = [];
  const left: string[] = [];
  for (const name of names) {
    try { assertStagingName(name); } catch { left.push(name); continue; }
    deleted.push(await deleteWorker(a, name), await deleteBucket(a, name), await deleteNamespace(a, name));
  }
  return { deleted: deleted.filter((d) => !/already gone/.test(d)), left };
}
