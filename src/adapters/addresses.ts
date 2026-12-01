// Whether a name reaches an address this machine must not call on a card's behalf, for the inbox's attachment probe.
// The core checks a literal address; this asks the resolver as well, which is what stops a public name from pointing
// at the LAN. A name that does not resolve is refused: the call would fail anyway.
import { lookup } from 'node:dns/promises';
import { isPrivateHost } from '../core/attachment-type.ts';

export async function privateAddress(host: string): Promise<boolean> {
  const name = host.replace(/^\[|\]$/g, '');
  if (isPrivateHost(name)) return true;
  try {
    const rows = await lookup(name, { all: true, verbatim: true });
    return rows.length === 0 || rows.some((row) => isPrivateHost(row.address));
  } catch {
    return true;
  }
}
