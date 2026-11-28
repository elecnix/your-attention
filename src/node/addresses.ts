// Where a phone on the same network reaches the inbox this machine runs, and the address a QR code may encode. A phone
// cannot open an address that names the computer itself, so a code made from one names the network instead.
import os from 'node:os';

/** The addresses a phone on this network reaches, the .local name first, in the order a person should try them. It
 * answers none unless the inbox listens on every interface, since a phone reaches nothing else. */
export function networkAddresses(host: string, port: number): string[] {
  if (!port || !['0.0.0.0', '::'].includes(host)) return [];
  const name = os.hostname().replace(/\.local$/i, '');
  // Tunnels, VPNs and container bridges carry addresses a phone on the same Wi-Fi never reaches.
  const lan = Object.entries(os.networkInterfaces())
    .filter(([iface]) => !/^(lo|utun|tun|tap|wg|ppp|ipsec|gif|stf|awdl|llw|anpi|bridge|docker|br-|veth|virbr|vmnet|vethernet|tailscale|zt)/i.test(iface))
    .flatMap(([, list]) => list ?? [])
    // 100.64.0.0/10 is the carrier-grade range VPNs such as Tailscale use.
    .filter((i) => !i.internal && !/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(i.address));
  // IPv6 first: a VPN that routes the LAN's IPv4 elsewhere often leaves IPv6 alone.
  const v6 = host === '::' ? lan.filter((i) => i.family === 'IPv6' && !/^fe80/i.test(i.address)).map((i) => `http://[${i.address}]:${port}`) : [];
  const v4 = lan.filter((i) => i.family === 'IPv4').map((i) => `http://${i.address}:${port}`);
  return [`http://${name}.local:${port}`, ...v6, ...v4];
}

/** Whether this host names the computer itself, and so nothing a phone that scans a code can open. The page's phone
 * dialog reads the same list off the address bar, in web/components.js. */
export function selfAddress(hostname: string): boolean {
  return /^(localhost|127(\.\d{1,3}){3}|\[::1\]|0\.0\.0\.0)$/.test(hostname);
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
  if (!selfAddress(parsed.hostname)) return url;
  return `${first.replace(/\/$/, '')}${parsed.pathname}${parsed.search}${parsed.hash}`;
}
