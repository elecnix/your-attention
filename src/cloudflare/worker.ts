// The Cloudflare build. MODE "single" serves one inbox, for a person who
// deploys their own. MODE "hosted" serves many: each inbox is created with an
// invite code, lives at an unguessable /i/<id>/ address, and is one Durable
// Object that hibernates when nobody uses it.
import { PIN_ITERATIONS, pinKeyError } from '../core/pin.ts';
import { INBOX_KEY_ERROR, parseInboxKey } from '../core/store-seal.ts';
import { inviteId } from '../core/telemetry.ts';
import { InboxObject, RegistryObject } from './inbox-object.ts';
import { newAddress, validAddress } from './address.ts';

export interface Env {
  INBOX: DurableObjectNamespace;
  REGISTRY: DurableObjectNamespace;
  FILES: R2Bucket;
  ASSETS: Fetcher;
  /** Invite codes for the hosted service: "invite:<code>" holds "<uses> <moment>", the inboxes the code may still
   * create and the moment it stops. Inbox ids: "inbox:<id>". */
  INVITES: KVNamespace;
  MODE?: string;
  /** The commit this deployment runs, which the deploy workflow sets with `--var COMMIT:<sha>`. */
  COMMIT?: string;
  /** In single mode, the owner token, set with `wrangler secret put OWNER_TOKEN`. */
  OWNER_TOKEN?: string;
  /** The bytes of files each inbox may store over its life. */
  UPLOAD_LIMIT_BYTES?: string;
  /** The bytes each inbox may keep in its database. */
  STORAGE_LIMIT_BYTES?: string;
  SHOWN_CARDS_LIMIT?: string;
  /** The files each inbox may serve in a day. */
  ATTACHMENT_READS_PER_DAY?: string;
  /** In hosted mode, the key that signs inbox addresses, so the Worker checks an address without a KV read. */
  INBOX_ID_SECRET?: string;
  /** Counts signed-in API requests per inbox and client address. */
  LIMITER?: RateLimit;
  /** Counts requests without a token per client address: pairing, sign-in, and new inboxes. */
  ANON_LIMITER?: RateLimit;
  /** In hosted mode, where each inbox writes its daily usage counts. */
  TELEMETRY?: AnalyticsEngineDataset;
}

/** Invite codes shorter than this are refused before any lookup, so guessing one takes too long to try. */
const MIN_INVITE_LENGTH = 20;

const json = (data: unknown, status = 200): Response => Response.json(data, { status, headers: { 'cache-control': 'no-store' } });

const tooMany = (): Response => json({ error: 'too many requests, try again in a minute' }, 429);

/** The routes a hosted inbox never serves: it sends events over the WebSocket only. The Worker answers them itself, so a client that retries one does not wake the inbox object. */
const SOCKET_ONLY = new Set(['/v1/events', '/v1/stream', '/v1/poll']);

/** When each client that keeps asking for a stream was last named in the log, so a retry loop costs one line a minute. */
const refusedAt = new Map<string, number>();

/** Refuse a stream route, and name the client behind it once a minute: a client that ignores the refusal is the only way it is found. */
function refuseStream(req: Request, url: URL, id: string): Response {
  const agent = url.searchParams.get('agent') ?? '';
  const instance = url.searchParams.get('instance') ?? '';
  const key = `${id}:${url.pathname}:${agent}:${instance}`;
  const now = Date.now();
  const last = refusedAt.get(key);
  if (last === undefined || now - last >= 60_000) {
    if (refusedAt.size >= 1000) refusedAt.clear();
    refusedAt.set(key, now);
    console.log(JSON.stringify({ event: 'stream_refused', inbox: id.slice(0, 8), path: url.pathname, agent, instance, ip: clientAddress(req) }));
  }
  return json({ error: 'this inbox serves events over the WebSocket at /v1/ws only' }, 410);
}

/** Whether a request carries a token. The inbox checks the token; the Worker only picks the limiter. */
const signedIn = (req: Request): boolean => /^Bearer /.test(req.headers.get('authorization') ?? '') || /(^|;\s*)ya_token=/.test(req.headers.get('cookie') ?? '');
const clientAddress = (req: Request): string => req.headers.get('cf-connecting-ip') ?? 'unknown';

/** Count a request before it costs anything else. Signed-in calls count per inbox and address, so a stranger cannot use up the owner's budget. */
async function allowed(env: Env, req: Request, inbox: string): Promise<boolean> {
  const anon = !signedIn(req);
  const limiter = anon ? env.ANON_LIMITER : env.LIMITER;
  return !limiter || (await limiter.limit({ key: anon ? `anon:${clientAddress(req)}` : `${inbox}:${clientAddress(req)}` })).success;
}

/** Send a request to the inbox object, with the path the inbox expects. `prefix` is the inbox's own address, which its sign-in cookie is scoped to. */
async function toInbox(env: Env, name: string, req: Request, path: string, search: string, prefix = '/'): Promise<Response> {
  const stub = env.INBOX.get(env.INBOX.idFromName(name));
  const res = await stub.fetch(new Request(`https://inbox${path}${search}`, req));
  const set = res.headers.get('set-cookie');
  if (prefix === '/' || !set) return res;
  const scoped = new Response(res.body, res);
  scoped.headers.set('set-cookie', set.replace(/;\s*Path=\/(?=;|$)/i, `; Path=${prefix}`));
  return scoped;
}

/** The owner token this isolate has given its inbox, so single mode sends it once per isolate instead of once per request. */
let adoptedOwner: string | undefined;

/** Serve the built-in page and its files. The page is `index.html` at the worker's root, so a request for "/" is asked
 * for as that file: handed the bare root, the deployed asset layer goes back to the Worker, which asks for "/" again,
 * and the request ends in the platform's exception page. `assets.html_handling` is "none" so the file comes back
 * itself, rather than as a redirect to "/". */
async function asset(env: Env, req: Request, path: string): Promise<Response> {
  const url = new URL(req.url);
  const res = await env.ASSETS.fetch(new Request(new URL(path === '/' ? '/index.html' : path, url.origin), req));
  if (!path.startsWith('/fonts/') || !res.ok) return res;
  // A browser keeps the font for a day, as it does from a person's own inbox, so a page draws its text without asking again.
  const kept = new Response(res.body, res);
  kept.headers.set('cache-control', 'max-age=86400');
  return kept;
}

const LANDING = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Your Attention</title><link rel="preload" href="fonts/IBMPlexSans-ExtraLight-Latin1.woff2" as="font" type="font/woff2" crossorigin><style>@font-face{font-family:"IBM Plex Sans";font-weight:100 900;font-display:block;src:url(fonts/IBMPlexSans-ExtraLight-Latin1.woff2) format("woff2")}
h1{font-weight:200}body{font:200 16px/1.5 "IBM Plex Sans",-apple-system,"system-ui","Segoe UI",sans-serif;max-width:560px;margin:64px auto;padding:0 16px;background:#f6f6f4;color:#1d1d1b}
@media (prefers-color-scheme: dark){body{background:#141413;color:#ececea}}input,button{font:inherit;padding:8px 12px}</style></head>
<body><h1>Your Attention</h1><p>One inbox for the questions your coding agents ask you. Create an inbox with an invite code. This browser stays signed in to it. Bookmark the address it opens: in another browser, the address shows how to sign in, and it does not sign anyone in by itself.</p>
<form id="f"><input id="code" placeholder="Invite code" autocomplete="off" required> <button>Create my inbox</button>
<p><label>PIN <input id="pin" type="password" inputmode="numeric" pattern="[0-9]{4}" maxlength="4" autocomplete="new-password" placeholder="4 digits" size="6"></label> <label>Again <input id="pin2" type="password" inputmode="numeric" pattern="[0-9]{4}" maxlength="4" autocomplete="new-password" placeholder="4 digits" size="6"></label></p>
<p>The inbox page asks for the PIN in each new tab, so someone who gets the address or a sign-in link still cannot answer your agents' cards. Leave it empty to skip, and the page asks again when it opens. <label><input type="checkbox" id="never"> Never ask me for a PIN</label></p>
<p>Usage counts: a hosted inbox always sends the operator of this service, once a day, how many cards were posted and answered, pairing requests, page opens, and how many agents, agent processes and tokens connected, with an id made from your invite code. There is no off switch. It never sends card text, answers, agent names or addresses. To keep even these counts to yourself, run your own inbox on your computer. <a href="https://github.com/elecnix/your-attention#usage-counts">What the counts contain</a>.</p></form><p id="out"></p>
<script type="module">import{newPinKey}from'./pin-key.js';document.getElementById('f').onsubmit=async(e)=>{e.preventDefault();const v=(id)=>document.getElementById(id).value,out=document.getElementById('out');
if(v('pin')!==v('pin2')){out.textContent='The two PINs differ.';return}if(v('pin')&&!/^[0-9]{4}$/.test(v('pin'))){out.textContent='A PIN is 4 digits.';return}
const pin=v('pin')?{pin:await newPinKey(v('pin'),${PIN_ITERATIONS})}:{neverAsk:document.getElementById('never').checked};
const k=btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'');
const r=await fetch('new',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({invite:v('code'),key:k,...pin})});const d=await r.json();
if(d.unlock){try{sessionStorage.setItem('ya-unlock:'+new URL(d.url).pathname,d.unlock)}catch{}}if(d.login){location.href=d.login+(d.login.includes('#')?'&':'#')+'k='+k}else{out.textContent=d.error}}</script></body></html>`;

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (env.MODE !== 'hosted') {
      if (url.pathname.startsWith('/v1/')) {
        if (!(await allowed(env, req, 'main'))) return tooMany();
        if (env.OWNER_TOKEN && adoptedOwner !== env.OWNER_TOKEN) {
          const init = await env.INBOX.get(env.INBOX.idFromName('main')).fetch('https://inbox/_init', { method: 'POST', body: JSON.stringify({ ownerToken: env.OWNER_TOKEN }) });
          if (!init.ok) return json(await init.json().catch(() => ({ error: 'the inbox did not start' })), init.status);
          adoptedOwner = env.OWNER_TOKEN;
        }
        return toInbox(env, 'main', req, url.pathname, url.search);
      }
      return asset(env, req, url.pathname);
    }

    if (url.pathname === '/') return new Response(LANDING, { headers: { 'content-type': 'text/html; charset=utf-8' } });
    // The landing page derives the PIN's key with the module the inbox page uses, so the PIN never leaves the browser.
    if (url.pathname === '/pin-key.js' || url.pathname.startsWith('/fonts/')) return asset(env, req, url.pathname);
    const secret = env.INBOX_ID_SECRET;
    if (!secret) return json({ error: 'hosted mode needs the INBOX_ID_SECRET secret' }, 500);
    if (url.pathname === '/new' && req.method === 'POST') {
      if (!(await allowed(env, req, ''))) return tooMany();
      if (Number(req.headers.get('content-length') ?? 0) > 1024) return json({ error: 'body too large' }, 413);
      const { invite, key, pin, neverAsk } = (await req.json().catch(() => ({}))) as { invite?: string; key?: unknown; pin?: unknown; neverAsk?: unknown };
      // The client makes the key and the inbox starts sealed under it. A refusal comes before the invite is redeemed.
      if (!parseInboxKey(key)) return json({ error: INBOX_KEY_ERROR }, 400);
      const pinError = pin === undefined ? undefined : pinKeyError(pin);
      if (pinError) return json({ error: `pin: ${pinError}` }, 400);
      const code = String(invite ?? '').trim().slice(0, 200);
      const redeemed = code.length >= MIN_INVITE_LENGTH ? (await (await env.REGISTRY.get(env.REGISTRY.idFromName('invites')).fetch('https://registry/redeem', { method: 'POST', body: JSON.stringify({ code }) })).json()) as { ok: boolean } : { ok: false };
      if (!redeemed.ok) return json({ error: 'That invite code is not valid.' }, 403);
      const id = await newAddress(secret);
      await env.INVITES.put(`inbox:${id}`, String(Date.now()));
      const init = { usage: { invite: await inviteId(code) }, key, pin, neverAsk: neverAsk === true };
      const res = await env.INBOX.get(env.INBOX.idFromName(id)).fetch('https://inbox/_init', { method: 'POST', body: JSON.stringify(init) });
      if (!res.ok) return json(await res.json().catch(() => ({ error: 'the inbox did not start' })), res.status);
      const { owner, unlock } = (await res.json()) as { owner: string; unlock?: string };
      const base = `${url.origin}/i/${id}/`;
      // The landing page keeps `unlock` in the tab's session storage, so the inbox opens unlocked in that tab only.
      return json({ url: base, login: `${base}#token=${owner}`, ...(unlock ? { unlock } : {}) }, 201);
    }
    const m = /^\/i\/([0-9a-f]{32})(\/.*)?$/.exec(url.pathname);
    if (!m) return json({ error: 'not found' }, 404);
    const id = m[1] ?? '';
    // The page finds the API next to its own address, so the address must end with a slash.
    if (m[2] === undefined) return Response.redirect(`${url.origin}/i/${id}/${url.search}`, 301);
    const rest = m[2];
    // Only the Worker can sign an address, so a guessed one reaches no Durable Object and no KV read.
    if (!(await validAddress(secret, id))) return json({ error: 'no inbox at this address' }, 404);
    if (rest.startsWith('/v1/')) {
      if (!(await allowed(env, req, id))) return tooMany();
      if (req.method === 'GET' && SOCKET_ONLY.has(rest)) return refuseStream(req, url, id);
      return toInbox(env, id, req, rest, url.search, `/i/${id}/`);
    }
    return asset(env, req, rest);
  },
};

export { InboxObject, RegistryObject };
