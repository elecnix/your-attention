// The resolver check the Node inbox passes to an attachment probe, which is what stops a public name from pointing at the LAN.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { guardedLookup, nullBodyStatus, privateAddress, publicAddresses } from '../../src/adapters/addresses.ts';
import { browserAddress } from '../../src/node/addresses.ts';

describe('a name an attachment probe must not call', () => {
  it('refuses a literal address and a local name without asking the resolver', async () => {
    for (const host of ['127.0.0.1', '[::1]', 'localhost', 'localhost.', 'printer.local', '10.0.0.5', '169.254.169.254', '[64:ff9b::7f00:1]', '[2002:7f00:1::]']) {
      assert.equal(await privateAddress(host), true, host);
    }
  });

  it('lets a public literal address through', async () => {
    assert.equal(await privateAddress('8.8.8.8'), false);
    assert.equal(await privateAddress('[2606:4700::1]'), false);
    assert.equal(await privateAddress('[2002:808:808::]'), false);
  });

  it('refuses a name that does not resolve, which the call would fail on anyway', async () => {
    assert.equal(await privateAddress('no-such-machine.invalid'), true);
  });
});

describe('the address a connection goes to', () => {
  it('hands back an address it checked, so the socket does not resolve the name again', async () => {
    const address = await new Promise<string>((resolve, reject) => {
      guardedLookup('8.8.8.8', {}, (err, found) => (err ? reject(err) : resolve(String(found))));
    });
    assert.equal(address, '8.8.8.8');
  });

  it('refuses a name that resolves to a private address, before any socket opens', async () => {
    for (const host of ['127.0.0.1', 'localhost', 'no-such-machine.invalid']) {
      const refused = await new Promise<Error | undefined>((resolve) => {
        guardedLookup(host, {}, (err) => resolve(err ?? undefined));
      });
      assert.ok(refused instanceof Error, host);
    }
  });

  it('refuses every answer of a name when one of them is private', () => {
    assert.throws(() => publicAddresses('example.com', [{ address: '93.184.216.34', family: 4 }, { address: '127.0.0.1', family: 4 }]), /does not call/);
    assert.throws(() => publicAddresses('example.com', []), /does not resolve/);
    assert.deepEqual(publicAddresses('example.com', [{ address: '93.184.216.34', family: 4 }]), [{ address: '93.184.216.34', family: 4 }]);
  });
});

describe('the response the probe reads', () => {
  it('takes no body for the statuses the platform refuses one on, 205 included', () => {
    for (const status of [204, 205, 304]) assert.equal(nullBodyStatus(status), true, String(status));
    for (const status of [200, 206, 302, 403, 404]) assert.equal(nullBodyStatus(status), false, String(status));
  });
});

describe('the address this machine opens for its own inbox', () => {
  it('hands out the IPv4 loopback for either wildcard, which both reach and a browser trusts', () => {
    assert.equal(browserAddress('http://192.168.1.5:4815', '0.0.0.0'), 'http://127.0.0.1:4815');
    // `::` takes the IPv4 loopback too, which is where the page's phone dialog reads the inbox's addresses.
    assert.equal(browserAddress('http://192.168.1.5:4815', '::'), 'http://127.0.0.1:4815');
    assert.equal(browserAddress('http://192.168.1.5', '0.0.0.0'), 'http://127.0.0.1:80');
  });

  it('keeps a base path and a query, so the page it lands on is the inbox page, and drops a fragment', () => {
    assert.equal(browserAddress('http://192.168.1.5:4815/i/abc?x=1', '0.0.0.0'), 'http://127.0.0.1:4815/i/abc?x=1');
    // The caller appends `#signin=`, which a fragment of the inbox's own would swallow.
    assert.equal(browserAddress('http://192.168.1.5:4815/i/abc#top', '0.0.0.0'), 'http://127.0.0.1:4815/i/abc');
  });

  it('keeps the published address for a bind to one interface, so a page still answers', () => {
    assert.equal(browserAddress('http://192.168.1.5:4815', '192.168.1.5'), 'http://192.168.1.5:4815');
    assert.equal(browserAddress('http://192.168.1.5:4815', undefined), 'http://192.168.1.5:4815');
    assert.equal(browserAddress('http://192.168.1.5:4815', ''), 'http://192.168.1.5:4815');
  });

  it('keeps an https address, whose certificate names that name and not a loopback literal', () => {
    assert.equal(browserAddress('https://192.168.1.5:8443', '0.0.0.0'), 'https://192.168.1.5:8443');
  });

  it('keeps an address it cannot parse', () => {
    assert.equal(browserAddress('not a url', '0.0.0.0'), 'not a url');
  });
});
