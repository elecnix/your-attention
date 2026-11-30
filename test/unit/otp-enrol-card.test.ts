// The otp_enroll widget: a card carries the enrolment of an authenticator key, and the page that draws the card seals
// the key to this browser's device key before anything leaves it. The card's answer says which key was enrolled and
// never the key, so a hosted inbox keeps a wrap it cannot open, as SPEC.md#enrolling-a-key-from-a-card states.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { bodyErrors } from '../../src/adapters/openui-body.ts';
import { sealedOtpKeys } from '../../src/cloudflare/otp-keys.ts';
import { Inbox, type Caller } from '../../src/core/inbox.ts';
import { MemoryStorage } from '../../src/core/storage.ts';
import { BUILTIN_WIDGETS, expandWidgets } from '../../src/core/widgets.ts';
import type { Card } from '../../src/core/types.ts';

const agent: Caller = { token: 'ta', role: 'agent' };
const owner: Caller = { token: 'to', role: 'owner' };
const SESSION = 'release-session';

const widget = BUILTIN_WIDGETS.find((w) => w.name === 'otp_enroll');

/** A card that asks the person to enrol the npm key, as an agent posts it. */
const enrolBody = (values: Record<string, string>) => [
  'root = Card([intro, enrol])',
  'intro = TextContent("A publish asks for a code from the npm key, so enrol it once.")',
  `enrol = widget otp_enroll ${JSON.stringify(values)}`,
].join('\n');

/** An inbox whose body check is the one the page is held to, and whose key store is a hosted inbox's. */
function hostedInbox() {
  const storage = new MemoryStorage();
  return new Inbox(storage, () => 1_800_000_000_000, undefined, { checkBody: bodyErrors, otpKeys: sealedOtpKeys(storage) });
}

const post = (inbox: Inbox, body: string): Card => inbox.postCard(agent, { id: 'c1', agent: SESSION, title: 'Enrol the npm key?', body });

describe('the otp_enroll widget', () => {
  it('is a built-in widget whose card the page draws whole, with the four values the form needs', () => {
    assert.ok(widget, 'the inbox has an otp_enroll widget');
    assert.equal(widget.versions[0]!.version, 1);
    assert.match(String(widget.versions[0]!.when), /enrol/i, 'the catalog says when to place it');
    const body = expandWidgets(enrolBody({ name: 'enrol_npm', key: 'npm', allow: SESSION, purpose: 'the npm publish of your-attention 1.4.0' }), (name) => {
      const found = BUILTIN_WIDGETS.find((w) => w.name === name);
      assert.ok(found, `unknown widget ${name}`);
      return { name, version: 1, source: found.versions[0]!.source };
    }).body;
    assert.match(body, /^enrol = Form\("enrol_npm", enrol_buttons, \[enrol_field\]\)$/m);
    assert.match(body, /^enrol_field = FormControl\("enrol_npm", OtpEnroll\("enrol_npm", "npm", "release-session", "the npm publish of your-attention 1\.4\.0"\)\)$/m);
    // The page drops a statement it cannot read without a word, so a body with the enrol field must read whole.
    assert.deepEqual(bodyErrors(body), []);
  });

  it('posts a card whose only field is the enrolment, and the answer tells the agent which key went', async () => {
    const inbox = hostedInbox();
    const card = post(inbox, enrolBody({ name: 'enrol_npm', key: 'npm', allow: SESSION, purpose: 'the npm publish of your-attention 1.4.0' }));
    assert.match(card.body!, /OtpEnroll\("enrol_npm", "npm", "release-session"/);
    // The enrolment is a page action, so the card asks for no sealed value and no code: nothing here is a secret field.
    assert.equal(card.secrets, undefined);
    assert.equal(card.privileged, undefined);
    assert.equal(card.otp, undefined);
    const answer = await inbox.answer('c1', { values: { enrol_npm: 'npm' }, by: owner });
    // The answer carries the label and nothing else: no key text, no wrap, no checksum.
    assert.deepEqual(answer.values, { enrol_npm: 'npm' });
    const told = answer.responses!.join('\n');
    assert.match(told, /The answer field enrol_npm holds the label/);
    assert.match(told, /sealed the key under the opening secret that client holds/);
    assert.match(told, /the one-time code key npm/);
  });

  it('stores no value for a person who sent no key, and the agent hears that nothing was enrolled', async () => {
    const inbox = hostedInbox();
    post(inbox, enrolBody({ name: 'enrol_npm', key: 'npm', allow: SESSION, purpose: 'the npm publish of your-attention 1.4.0' }));
    const answer = await inbox.answer('c1', { values: {}, by: owner });
    assert.deepEqual(answer.values, {});
    assert.match(answer.responses!.join('\n'), /nothing was enrolled/);
  });
});
