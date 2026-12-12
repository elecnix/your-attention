// Image(alt, src, width?) draws a picture in a card body: an attachment of the card by its name, or an address, as OpenUI's own Image does.
// The body check refuses an Image that draws no picture, with a sentence that names what the card has.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { bodyErrors, fallbackBody } from '../../src/adapters/openui-body.ts';
import { Inbox, InboxError, type Caller } from '../../src/core/inbox.ts';
import { MemoryStorage } from '../../src/core/storage.ts';
import type { Card } from '../../src/core/types.ts';

const agent: Caller = { token: 't', role: 'agent' };
const body = (image: string) => `root = Card([pic])\npic = ${image}`;
const FILES = [{ name: 'repo-qr.png', type: 'image/png' }, { name: 'before.png', type: 'image/jpeg' }];

describe('the Image component check', () => {
  it('passes an attachment of the card by name, an address, and a width in pixels', () => {
    assert.deepEqual(bodyErrors(body('Image("QR code for the repository", "repo-qr.png")'), FILES), []);
    assert.deepEqual(bodyErrors(body('Image("QR code", "repo-qr.png", 240)'), FILES), []);
    assert.deepEqual(bodyErrors(body('Image("A chart", "https://example.com/chart.png")'), FILES), []);
    assert.deepEqual(bodyErrors(body('Image("A chart", "http://example.com/chart.png")'), []), []);
  });

  it('refuses a name that is no attachment of the card, with a sentence that gives the name and the files the card has', () => {
    const errors = bodyErrors(body('Image("QR code", "repo-qrcode.png")'), FILES);
    assert.equal(errors.length, 1, errors.join('\n'));
    assert.match(errors[0]!, /repo-qrcode\.png/);
    assert.match(errors[0]!, /repo-qr\.png, before\.png/);
    assert.match(bodyErrors(body('Image("QR code", "repo-qr.png")'), []).join('\n'), /repo-qr\.png.*The card has no attachments/);
  });

  it('says when a name is an attachment of another type, so the agent reads what the card holds', () => {
    const files = [...FILES, { name: 'report.pdf', type: 'application/pdf' }];
    const errors = bodyErrors(body('Image("Scan", "report.pdf")'), files);
    assert.equal(errors.length, 1, errors.join('\n'));
    assert.match(errors[0]!, /report\.pdf/);
    assert.match(errors[0]!, /application\/pdf/);
    assert.match(errors[0]!, /not a picture/);
    assert.match(errors[0]!, /repo-qr\.png, before\.png/);
  });

  it('refuses a name that two pictures of the card share, and asks for one to be renamed', () => {
    const files = [...FILES, { name: 'repo-qr.png', type: 'image/webp' }];
    const errors = bodyErrors(body('Image("QR", "repo-qr.png")'), files);
    assert.equal(errors.length, 1, errors.join('\n'));
    assert.match(errors[0]!, /repo-qr\.png.*2 pictures.*Rename/);
  });

  it('refuses a new post and a patch of a legacy body that names an attachment of another type', () => {
    const inbox = new Inbox(new MemoryStorage(), () => 1000, undefined, { checkBody: bodyErrors });
    const scan = { body: body('Image("Scan", "report.pdf")'), attachments: [{ src: 'https://example.com/report.pdf' }] };
    assert.throws(() => inbox.postCard(agent, { id: 'p', agent: 's1', title: 'Scan', ...scan }),
      (e: unknown) => e instanceof InboxError && e.status === 400 && /application\/pdf.*not a picture/.test(e.message));
    // A body an inbox stored unchecked, which the page still draws as its alt text alone, refuses a new patch of the body.
    const store = new MemoryStorage();
    const legacy = new Inbox(store, () => 1000, undefined, { checkBody: bodyErrors });
    legacy.postCard(agent, { id: 'old', agent: 's1', title: 'Scan', attachments: [{ src: 'https://example.com/report.pdf' }] });
    store.put('cards', 'old', { ...store.get<Card>('cards', 'old')!, body: body('Image("Scan", "report.pdf")') });
    assert.throws(() => legacy.patchCard(agent, 'old', [{ old: '"Scan"', new: '"Scan the report"' }]),
      (e: unknown) => e instanceof InboxError && e.status === 400 && /not a picture/.test(e.message));
  });

  it('refuses a picture whose source is neither an attachment, an address, nor an inline image', () => {
    assert.match(bodyErrors(body('Image("x", "javascript:alert(1)")'), FILES).join('\n'), /javascript:alert\(1\)/);
    assert.match(bodyErrors(body('Image("x", "repo.png")'), FILES).join('\n'), /repo\.png/);
    // A body stored before this check may carry an inline picture, and the page draws it as it did.
    assert.deepEqual(bodyErrors(body('Image("x", "data:image/png;base64,AAAA")'), FILES), []);
    assert.deepEqual(bodyErrors(body('Image("x", "data:image/png;base64,AAAA")'), []), []);
    assert.match(bodyErrors(body('Image("x", "data:text/html,<b>x</b>")'), FILES).join('\n'), /data:text\/html/);
  });

  it('refuses an Image with no source, and one with an empty alt', () => {
    assert.match(bodyErrors(body('Image("QR code")'), FILES).join('\n'), /`pic`.*no picture.*repo-qr\.png, before\.png/);
    assert.match(bodyErrors(body('Image("", "repo-qr.png")'), FILES).join('\n'), /`pic`.*alt/);
    assert.match(bodyErrors(body('Image("   ", "repo-qr.png")'), FILES).join('\n'), /`pic`.*alt/);
  });

  it('says nothing about the card\'s pictures when no list of attachments came', () => {
    const errors = bodyErrors(body('Image("QR")'));
    assert.equal(errors.length, 1, errors.join('\n'));
    assert.match(errors[0]!, /names no picture/);
    assert.doesNotMatch(errors[0]!, /The card has/);
  });

  it('counts an attachment whose type no address answered as a picture when it lists them', () => {
    const errors = bodyErrors(body('Image("QR", "missing.png")'), [{ name: 'xyz123', type: 'application/octet-stream' }]);
    assert.match(errors[0]!, /The card has these pictures: xyz123\./);
  });

  it('checks the alt and the width of an Image even when no list of attachments comes', () => {
    // An inbox that predates the preview list sends none, and these rules need none.
    assert.match(bodyErrors(body('Image("", "https://example.com/chart.png")')).join('\n'), /alt text/);
    assert.match(bodyErrors(body('Image("QR", "https://example.com/chart.png", 0)')).join('\n'), /width/);
    assert.deepEqual(bodyErrors(body('Image("QR", "https://example.com/chart.png", 240)')), []);
  });

  it('draws the statements before a broken one, even when an Image among them draws no picture', () => {
    const body = 'root = Card([qr, tail])\nqr = Image("", "nowhere.png")\ntail = TextContent("open)';
    const fallback = fallbackBody(body);
    assert.ok(fallback, 'the body has a fault');
    assert.match(fallback.body, /qr = Image\("", "nowhere\.png"\)/, 'the Image before the broken string still draws');
    assert.match(fallback.body, /yaSource = CodeBlock/, 'the broken statement shows as its source');
  });

  it('refuses a width that is not a positive number of pixels', () => {
    assert.match(bodyErrors(body('Image("QR", "repo-qr.png", 0)'), FILES).join('\n'), /`pic`.*width/);
    assert.match(bodyErrors(body('Image("QR", "repo-qr.png", -5)'), FILES).join('\n'), /`pic`.*width/);
  });

  it('checks an Image inside another component, and reads no attachments when the caller names none', () => {
    const nested = 'root = Card([a])\na = Tabs([TabItem("one", "One", [Image("QR", "nope.png")])])';
    assert.match(bodyErrors(nested, FILES).join('\n'), /nope\.png/);
    assert.deepEqual(bodyErrors(nested), [], 'a stored body is read for faults of the parser alone');
  });

  it('takes the name of a picture the inbox has not asked an address about yet, and leaves a file it knows is no picture', () => {
    const inbox = new Inbox(new MemoryStorage(), () => 1000, undefined, { checkBody: bodyErrors });
    // GitHub serves a user attachment from an address with no extension, and the inbox asks it what it holds.
    inbox.postCard(agent, { id: 'p1', agent: 's1', title: 'Scan', body: body('Image("QR", "xyz123")'), attachments: [{ src: 'https://github.com/user-attachments/assets/xyz123' }] });
    assert.throws(() => inbox.postCard(agent, { id: 'p2', agent: 's1', title: 'Scan', body: body('Image("Scan", "report.pdf")'), attachments: [{ src: 'https://example.com/report.pdf' }] }),
      (e: unknown) => e instanceof InboxError && /report\.pdf/.test(e.message));
  });

  it('answers a preview naming another client\'s card with none of its pictures', () => {
    const inbox = new Inbox(new MemoryStorage(), () => 1000, undefined, { checkBody: bodyErrors });
    inbox.postCard(agent, { id: 'mine', agent: 's1', title: 'Scan', body: body('Image("QR", "repo-qr.png")'), attachments: [{ src: 'https://example.com/repo-qr.png' }] });
    const other: Caller = { token: 'other', role: 'agent' };
    assert.deepEqual(inbox.preview(other, { card: { id: 'mine', agent: 's2', title: 'Scan', body: body('Image("QR", "repo-qr.png")') } }).attachments, []);
    assert.deepEqual(inbox.preview({ token: 't', role: 'owner' }, { card: { id: 'mine', agent: 's2', title: 'Scan', body: body('Image("QR", "repo-qr.png")') } }).attachments, [{ name: 'repo-qr.png', type: 'image/png' }]);
  });

  it('refuses the post, and the patch that adds the Image, when the card has no such attachment', () => {
    const inbox = new Inbox(new MemoryStorage(), () => 1000, undefined, { checkBody: bodyErrors });
    const withFile = { id: 'c1', agent: 's1', title: 'Scan this', body: body('Image("QR", "repo-qr.png")'), attachments: [{ src: 'https://example.com/media/repo-qr.png' }] };
    assert.equal(inbox.postCard(agent, withFile).id, 'c1');
    assert.throws(() => inbox.postCard(agent, { ...withFile, id: 'c2', attachments: [{ src: 'https://example.com/other.png' }] }),
      (e: unknown) => e instanceof InboxError && e.status === 400 && /repo-qr\.png/.test(e.message) && /other\.png/.test(e.message));
    assert.throws(() => inbox.postCard(agent, { ...withFile, id: 'c3', attachments: undefined }), (e: unknown) => e instanceof InboxError && e.status === 400);
    // A name the attachment's `name` field gives counts, and a patch reads the attachments the card already has.
    inbox.postCard(agent, { ...withFile, id: 'c4', body: body('Image("QR", "code.png")'), attachments: [{ src: 'https://example.com/x', name: 'code.png' }] });
    inbox.patchCard(agent, 'c4', [{ old: '"QR"', new: '"A QR code"' }]);
    assert.throws(() => inbox.patchCard(agent, 'c4', [{ old: 'code.png', new: 'gone.png' }]), (e: unknown) => e instanceof InboxError && /gone\.png/.test(e.message));
  });
});
