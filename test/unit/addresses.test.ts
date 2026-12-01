// The resolver check the Node inbox passes to an attachment probe, which is what stops a public name from pointing at the LAN.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { privateAddress } from '../../src/adapters/addresses.ts';

describe('a name an attachment probe must not call', () => {
  it('refuses a literal address and a local name without asking the resolver', async () => {
    for (const host of ['127.0.0.1', '[::1]', 'localhost', 'localhost.', 'printer.local', '10.0.0.5', '169.254.169.254']) {
      assert.equal(await privateAddress(host), true, host);
    }
  });

  it('lets a public literal address through', async () => {
    assert.equal(await privateAddress('8.8.8.8'), false);
    assert.equal(await privateAddress('[2606:4700::1]'), false);
  });

  it('refuses a name that does not resolve, which the call would fail on anyway', async () => {
    assert.equal(await privateAddress('no-such-machine.invalid'), true);
  });
});
