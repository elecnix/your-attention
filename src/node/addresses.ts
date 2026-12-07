// Where a phone on the same network reaches the inbox this machine runs, and the address a QR code may encode. A phone
// cannot open an address that names the computer itself, so a code made from one names the network instead.
import os from 'node:os';

/** The addresses a phone on this network reaches, the .local name first, in the order a person should try them. It
 * answers none unless the inbox listens on every interface, since a phone reaches nothing else. */
/** The interfaces a machine on the same network reaches. Tunnels, VPNs and container bridges carry addresses a phone on
 * the same Wi-Fi never reaches, and the carrier-grade range behind a VPN such as Tailscale reaches nothing else either. */
function lanInterfaces(): os.NetworkInterfaceInfo[] {
  return Object.entries(os.networkInterfaces())
    .filter(([iface]) => !/^(lo|utun|tun|tap|wg|ppp|ipsec|gif|stf|awdl|llw|anpi|bridge|docker|br-|veth|virbr|vmnet|vethernet|tailscale|zt)/i.test(iface))
    .flatMap(([, list]) => list ?? [])
    // 100.64.0.0/10 is the carrier-grade range VPNs such as Tailscale use, and 169.254.0.0/16 is the address an
    // interface gives itself when no DHCP server answered: neither reaches another machine on the LAN.
    .filter((i) => !i.internal && !/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(i.address) && !/^169\.254\./.test(i.address) && !/^fe80/i.test(i.address));
}

export function networkAddresses(host: string, port: number): string[] {
  if (!port || !['0.0.0.0', '::'].includes(host)) return [];
  const name = os.hostname().replace(/\.local$/i, '');
  const lan = lanInterfaces();
  // IPv6 first: a VPN that routes the LAN's IPv4 elsewhere often leaves IPv6 alone.
  const v6 = host === '::' ? lan.filter((i) => i.family === 'IPv6' && !/^fe80/i.test(i.address)).map((i) => `http://[${i.address}]:${port}`) : [];
  const v4 = lan.filter((i) => i.family === 'IPv4').map((i) => `http://${i.address}:${port}`);
  return [`http://${name}.local:${port}`, ...v6, ...v4];
}

/** The first address another machine on this network opens, as a socket address rather than a name. A name ending in
 * `.local` needs mDNS on the reader's machine, which a Linux box often lacks, so a file that another machine copies
 * names the address itself. It answers none for a server bound to one interface, which already names its own. */
export function lanAddress(host: string, port: number): string | undefined {
  if (!port || !['0.0.0.0', '::'].includes(host)) return undefined;
  const lan = lanInterfaces();
  // IPv4 first here: a LAN of this kind carries IPv4 everywhere, and a link-local IPv6 reaches only one segment.
  const found = lan.find((i) => i.family === 'IPv4') ?? (host === '::' ? lan.find((i) => i.family === 'IPv6' && !/^fe80/i.test(i.address)) : undefined);
  if (!found) return undefined;
  return `http://${found.family === 'IPv6' ? `[${found.address}]` : found.address}:${port}`;
}

/** Whether this host names the computer itself, and so nothing a phone that scans a code can open. The page's phone
 * dialog reads the same list off the address bar, in web/components.js. */
export function selfAddress(hostname: string): boolean {
  return /^(localhost|127(\.\d{1,3}){3}|\[::1\]|0\.0\.0\.0)$/.test(hostname);
}

/** The address this machine's browser opens for the inbox on `url`, given the host the socket bound.
 *
 * A page served over plain HTTP is a secure context only at a loopback origin, and a secret field needs `crypto.subtle`,
 * which the browser withholds everywhere else. The file publishes the network address another machine opens, and the
 * host it also records says whether the socket is the wildcard one, because the published address cannot say that.
 *
 * A wildcard bind takes every address of its own, and `serve` asks for a dual-stack socket when it binds `::`, so
 * `127.0.0.1` reaches either one. It is a secure context, and the page's phone dialog reads the inbox's
 * addresses on it, which it does on `localhost` and `127.0.0.1` alone. An inbox bound to one interface answers on that
 * interface alone, so it keeps the address the file published, and the page says what it cannot seal there. */
export function browserAddress(url: string, host: string | undefined): string {
  if (host !== '0.0.0.0' && host !== '::') return url;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  // An https inbox keeps its own name: its certificate names that name, and not a loopback literal.
  if (parsed.protocol !== 'http:') return url;
  // The caller appends `/#signin=`, so a page at the root keeps no trailing slash of its own, and a fragment of the
  // inbox's own would swallow that code: only the path and the query come along.
  const tail = `${parsed.pathname}${parsed.search}`.replace(/^\/$/, '');
  return `${parsed.protocol}//127.0.0.1:${parsed.port || '80'}${tail}`;
}

/** The address to print and to encode: the first network address when `url` names this computer itself, and `url` as
 * it is otherwise. A hosted inbox, and a paired one, keep their own address. */
export function reachableAddress(url: string, network: readonly string[]): string {
  const first = network[0];
  if (!first) return url;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  // A URL that names this computer, or one of its own addresses, gives way to the first address a phone reaches. The
  // `.local` name comes first there because it survives an address change, which a raw address does not.
  const own = new Set(network.map((u) => { try { return new URL(u).hostname; } catch { return ''; } }));
  if (!selfAddress(parsed.hostname) && !own.has(parsed.hostname)) return url;
  return `${first.replace(/\/$/, '')}${parsed.pathname}${parsed.search}${parsed.hash}`;
}
