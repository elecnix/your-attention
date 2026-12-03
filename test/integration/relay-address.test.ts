// A relay forwards each request to the address the inbox gave it when it dialled out. A machine whose address moves,
// as one that joins a network after the inbox started does, must keep answering through the relay.
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it } from 'node:test';
import { relayClient, relayServer } from '../../src/node/links.ts';
import { until } from './harness.ts';

/** A server that answers its own name, standing in for an inbox at one address. */
async function answering(name: string) {
  const server = http.createServer((_req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end(name); });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }),
  };
}

describe('a relay whose inbox moved', () => {
  it('forwards to the address it was told last', async () => {
    const relay = await relayServer({ port: 0, key: 'test-key' });
    const first = await answering('first');
    const second = await answering('second');
    const client = relayClient({ relay: relay.url, key: 'test-key', inboxId: 'inbox-1', local: first.url, log: () => {} });
    try {
      await until(async () => (await (await fetch(`${relay.url}/i/inbox-1/`)).text()) === 'first', 10_000);
      // The server moved and told the client, as the alarm does when an address appears.
      client.move(second.url);
      const moved = await until(async () => {
        const text = await (await fetch(`${relay.url}/i/inbox-1/`)).text();
        return text === 'second' ? text : undefined;
      }, 10_000);
      assert.equal(moved, 'second', 'the relay still dials the address it started with');
    } finally {
      client.stop();
      await first.close();
      await second.close();
      await relay.close();
    }
  });
});
