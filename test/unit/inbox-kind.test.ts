// Which kind of inbox answers at an address, read from GET /v1/info alone. `kind` names it on a build that reports the
// field. A build from before the field is hosted when its `checks` answer false for both diagrams and bodies, which is
// what the hosted build has answered since it left those checks to the client: your own inbox checks both itself.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { inboxKindOf } from '../../src/client.ts';

describe('inboxKindOf', () => {
  it('takes the kind the inbox names', () => {
    assert.equal(inboxKindOf({ name: 'your-attention', kind: 'hosted', checks: { diagrams: false, body: false } }), 'hosted');
    assert.equal(inboxKindOf({ name: 'your-attention', kind: 'own', checks: { diagrams: true, body: true } }), 'own');
    // The field wins over the signature, so a later build may change what it checks.
    assert.equal(inboxKindOf({ name: 'your-attention', kind: 'own', checks: { diagrams: false, body: false } }), 'own');
  });

  it('reads a build without the field as hosted when it checks neither diagrams nor bodies', () => {
    assert.equal(inboxKindOf({ name: 'your-attention', checks: { diagrams: false, body: false } }), 'hosted');
  });

  it('reads a build without the field as your own when it checks diagrams or bodies, or says nothing of checks', () => {
    assert.equal(inboxKindOf({ name: 'your-attention', checks: { diagrams: true, body: true } }), 'own');
    assert.equal(inboxKindOf({ name: 'your-attention', checks: { diagrams: false, body: true } }), 'own');
    assert.equal(inboxKindOf({ name: 'your-attention' }), 'own');
    assert.equal(inboxKindOf({ name: 'your-attention', kind: 'something else' }), 'own');
    assert.equal(inboxKindOf(undefined), 'own');
  });
});
