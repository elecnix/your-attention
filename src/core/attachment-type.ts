// What a card's attachment is, when the card gives it by address and its name does not say. An agent may state a type,
// and an address that states no extension gets one HEAD at post time, so a GitHub user attachment draws its picture.
// This file uses web standards only: the inbox runs it on Node, Bun, Deno, Workers and a test's stand-ins.

/** The types a person reads on a card: the four pictures the page draws in a gallery, and a PDF. An agent may state one
 * of these for an attachment it gives by address, and the inbox takes no other type from an address's answer. */
export const ATTACHMENT_TYPES: ReadonlySet<string> = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'application/pdf']);

/** The stated type as the inbox keeps it, or undefined when it is not one an attachment may state. A parameter, such as
 * `; charset=utf-8`, does not belong to a type a person reads: the name and the bytes decide the rest. */
export function statedAttachmentType(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const type = value.trim().toLowerCase();
  return ATTACHMENT_TYPES.has(type) ? type : undefined;
}

/** How long one post may spend asking addresses what they hold. The whole post shares it, so ten attachments of a host
 * that never answers cost one wait, and the post still commits. */
export const ATTACHMENT_PROBE_MS = 2500;

/** The most redirects one probe follows, so a chain of them cannot hold the post open or spend the inbox's subrequests. */
const MAX_HOPS = 3;

/** The answers that mean "ask with a GET instead": a host that does not implement HEAD, or a signed address whose
 * signature covers a GET alone. GitHub's user attachments are the second: the 302 goes to an S3 address that answers a
 * HEAD with 403 and a ranged GET with the type. */
const GET_INSTEAD = new Set([400, 403, 405, 501]);

export interface ProbeOptions {
  /** How the inbox calls an address: the platform's fetch, or the one a test passes. */
  fetch: typeof fetch;
  /** Whether a name resolves to an address the inbox must not call. A platform with a resolver supplies it, which is
   * what stops a public name that points at the LAN. Without one, only a literal address is refused. */
  privateAddress?: ((host: string) => Promise<boolean>) | undefined;
  /** The moment this probe must stop. A post passes one moment for all of its addresses, so ten of them cost one wait.
   * Without it, the probe ends ATTACHMENT_PROBE_MS after it starts. */
  deadline?: number | undefined;
  /** The budget of a probe that names no deadline. A test passes a shorter one. */
  ms?: number | undefined;
}

/** The type an address answers with, when it is a picture or a PDF, and undefined for anything else, for an address the
 * inbox must not call, and for a call that failed. It says nothing about the bytes: the page draws the type, and the
 * person's browser loads the address itself. */
export async function typeFromAddress(address: string, opts: ProbeOptions): Promise<string | undefined> {
  const deadline = opts.deadline ?? Date.now() + (opts.ms ?? ATTACHMENT_PROBE_MS);
  try {
    let url = new URL(address).href;
    for (let hop = 0; hop <= MAX_HOPS; hop++) {
      const target = new URL(url);
      if (target.protocol !== 'https:' || isPrivateHost(target.hostname)) return undefined;
      // The resolver spends the same budget as the call, so a resolver that never answers cannot hold the post open.
      // Its answer would arrive after the call it would have stopped, so the address is left alone instead.
      const left = deadline - Date.now();
      if (left <= 0) return undefined;
      if (opts.privateAddress && (await within(opts.privateAddress(target.hostname), left, true))) return undefined;
      const budget = deadline - Date.now();
      if (budget <= 0) return undefined;
      const answer = await call(target.href, 'HEAD', budget, opts.fetch);
      if (answer.redirect) { url = answer.redirect; continue; }
      if (answer.type !== undefined) return answer.type;
      // A refused HEAD says nothing about the address itself, so one ranged GET asks the same question. A redirect it
      // answers with goes the way the HEAD's does, through the next hop, since that hop may answer the HEAD itself.
      if (!answer.getInstead) return undefined;
      const ranged = deadline - Date.now();
      if (ranged <= 0) return undefined;
      const asked = await call(target.href, 'GET', ranged, opts.fetch);
      if (asked.redirect) { url = asked.redirect; continue; }
      return asked.type;
    }
    return undefined;
  } catch {
    // A call that failed, an address that does not parse, and a budget that ran out all leave the attachment as it was.
    return undefined;
  }
}

/** The answer, or the fallback when the budget runs out first. The lookup that lost finishes on its own, and its answer
 * reaches nothing: the probe has already left that address alone. */
async function within(answer: Promise<boolean>, ms: number, fallback: boolean): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      answer,
      new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(fallback), Math.max(1, ms)); }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** One call about an address: the type its answer states, the address it redirects to, and whether a GET may ask instead. */
async function call(url: string, method: 'HEAD' | 'GET', ms: number, fetcher: typeof fetch): Promise<{ type?: string; redirect?: string; getInstead?: boolean }> {
  const headers: Record<string, string> = method === 'GET' ? { range: 'bytes=0-0' } : {};
  const res = await fetcher(url, { method, headers, redirect: 'manual', signal: AbortSignal.timeout(Math.max(1, ms)) });
  // A GET here asks for a type, not for bytes: the answer's body is cancelled so the inbox never reads a file.
  await res.body?.cancel().catch(() => {});
  const location = res.headers.get('location');
  if (res.status >= 300 && res.status < 400 && location) {
    const next = new URL(location, url);
    if (next.protocol !== 'https:') return {};
    return { redirect: next.href };
  }
  if (!res.ok) return { getInstead: GET_INSTEAD.has(res.status) };
  const stated = res.headers.get('content-type')?.split(';')[0];
  return { type: statedAttachmentType(stated) };
}

/** Whether the inbox must not call this host: a name that only a local network answers, or a literal address that is
 * loopback, LAN, link-local or otherwise not public. The name arrives as URL.hostname gives it, brackets and all. */
export function isPrivateHost(host: string): boolean {
  const name = host.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!name) return true;
  if (name.includes(':')) return privateV6(name);
  if (name === 'localhost' || name.endsWith('.localhost')) return true;
  // These suffixes are the names a local network and a container runtime hand out, never a public service's.
  if (/\.(local|internal|localdomain|home\.arpa|lan|intranet|private|corp)$/.test(name)) return true;
  const v4 = ipv4(name);
  if (v4) return privateV4(v4);
  // A name with one label is a machine of the LAN: the inbox's own name, a printer, a router. A public name has a dot.
  return !name.includes('.');
}

function ipv4(text: string): number[] | undefined {
  const parts = text.split('.');
  if (parts.length > 4 || !parts.every((p) => /^\d{1,3}$/.test(p))) return undefined;
  const n = parts.map(Number);
  if (n.some((v) => v > 255)) return undefined;
  return [n[0] ?? 0, n[1] ?? 0, n[2] ?? 0, n[3] ?? 0];
}

function privateV4([a = 0, b = 0, c = 0]: number[]): boolean {
  return a === 0 || a === 10 || a === 127
    || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
    || (a === 100 && b >= 64 && b <= 127) || (a === 192 && b === 0 && c === 0) || (a === 198 && (b === 18 || b === 19))
    || a >= 224;
}

function privateV6(addr: string): boolean {
  const groups = hexGroups(addr);
  const first = groups[0] ?? 0;
  // Only global unicast (2000::/3) can be a public service. Everything below it is refused wholesale, which covers
  // loopback, unique local, link local, multicast, the IPv4-mapped form the URL parser renders as ::ffff:7f00:1, and
  // the NAT64 prefix 64:ff9b::/96, whose last 32 bits are an IPv4 address.
  if ((first & 0xe000) !== 0x2000) return true;
  // 6to4 carries an IPv4 address in its next two groups, on a host that routes 2002::/16. A group the parser left out is
  // zero, so 2002:c0a8::1 carries 192.168.0.1 even though its middle group is written as nothing.
  if (first === 0x2002) {
    const hi = groups[1] ?? 0;
    const lo = groups[2] ?? 0;
    return privateV4([hi >> 8, hi & 255, lo >> 8, lo & 255]);
  }
  // Teredo carries the client's IPv4 address inverted, and a documentation address serves nothing. Both are 2001::/32
  // and 2001:db8::/32.
  if (first === 0x2001 && (groups[1] === 0 || groups[1] === 0xdb8)) return true;
  return false;
}

/** The eight 16-bit groups of an IPv6 address, with a group the parser left out of a `::` read as zero. */
function hexGroups(addr: string): number[] {
  const [head = '', tail] = addr.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const zeros = tail === undefined ? 0 : Math.max(0, 8 - left.length - right.length);
  return [...left, ...Array<string>(zeros).fill('0'), ...right].map((group) => parseInt(group || '0', 16));
}
