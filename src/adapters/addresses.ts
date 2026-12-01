// What this machine's inbox does about an address an agent names on a card: it refuses a private one, and it connects
// only to an address it has already checked. The core checks a literal address and takes a resolver as an option, so a
// platform without this file still refuses the obvious ones; here the check runs inside the connect call, where a name
// cannot answer differently to a second lookup.
import { lookup as resolveName } from 'node:dns/promises';
import https from 'node:https';
import { Readable } from 'node:stream';
import type { LookupFunction } from 'node:net';
import { isPrivateHost } from '../core/attachment-type.ts';

/** Whether a name reaches an address this machine must not call on a card's behalf. A name that does not resolve is
 * refused too, since the call would fail anyway. */
export async function privateAddress(host: string): Promise<boolean> {
  const name = host.replace(/^\[|\]$/g, '');
  if (isPrivateHost(name)) return true;
  try {
    const rows = await resolveName(name, { all: true, verbatim: true });
    return rows.length === 0 || rows.some((row) => isPrivateHost(row.address));
  } catch {
    return true;
  }
}

/** The addresses of a name that may be called, or an error when any address it answers with is private. Every answer is
 * checked, so one public address cannot stand in for a private one. */
export function publicAddresses(host: string, rows: { address: string; family: number }[]): { address: string; family: number }[] {
  if (!rows.length) throw new Error(`${host} does not resolve to an address`);
  const refused = rows.find((row) => isPrivateHost(row.address));
  if (refused) throw new Error(`${host} resolves to ${refused.address}, which this inbox does not call`);
  return rows;
}

/** The resolver a connection uses: it hands back an address it has just checked, so the socket goes to that address and
 * not to one a second lookup could answer. Node asks for every address when it races families, and for one otherwise. */
export const guardedLookup: LookupFunction = (host, options, callback) => {
  const name = host.replace(/^\[|\]$/g, '');
  resolveName(name, { all: true, verbatim: true }).then((rows) => {
    let allowed: { address: string; family: number }[];
    try {
      allowed = publicAddresses(name, rows);
    } catch (e) {
      callback(e instanceof Error ? e : new Error(String(e)), '', 0);
      return;
    }
    if (options.all) callback(null, allowed.map((row) => ({ address: row.address, family: row.family })), 0);
    else callback(null, allowed[0]?.address ?? '', allowed[0]?.family ?? 4);
  }, (e: unknown) => callback(e instanceof Error ? e : new Error(String(e)), '', 0));
};

/** The statuses the platform takes no body for: a Response built with one throws, so the caller leaves the body
 * unread. 205 belongs here beside 204 and 304, and leaving it out threw out of the response handler. */
export function nullBodyStatus(status: number): boolean {
  return status === 204 || status === 205 || status === 304;
}

/** How the probe calls an attachment address: the request the standard fetch would make, with its connection pinned to
 * an address `guardedLookup` checked. The core reads a status, a location and a content type from it, and cancels the
 * body, so this answers with the response and lets the caller decide what to keep. It never follows a redirect. */
export function guardedFetch(input: URL | RequestInfo, init?: RequestInit): Promise<Response> {
  // The inbox passes an address, which is all this can call: a Request object would name a method and a body the probe
  // never sends.
  if (typeof input !== 'string' && !(input instanceof URL)) return Promise.reject(new Error('guardedFetch takes an address'));
  return new Promise((resolve, reject) => {
    const request = https.request(input, {
      method: init?.method ?? 'GET',
      headers: (init?.headers ?? {}) as Record<string, string>,
      ...(init?.signal ? { signal: init.signal } : {}),
      lookup: guardedLookup,
    }, (response) => {
      // A throw in here would escape the promise and leave the probe unsettled, so every path answers the caller.
      try {
        const status = response.statusCode ?? 502;
        // A status outside what Response takes, such as a 1xx, leaves the caller with a failed call rather than a throw.
        if (status < 200 || status > 599) {
          response.resume();
          reject(new Error(`the answer was ${status}`));
          return;
        }
        const noBody = nullBodyStatus(status);
        if (noBody) response.resume();
        const body = noBody ? null : Readable.toWeb(response) as ReadableStream<Uint8Array>;
        resolve(new Response(body, { status, headers: response.headers as Record<string, string> }));
      } catch (e) {
        response.resume();
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    });
    request.on('error', reject);
    request.end();
  });
}
