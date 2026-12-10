// Image(alt, src, width?) draws a picture in a card body: an attachment of the card by its name, or an address, as OpenUI's own Image does.
// The body check refuses an Image that draws no picture, with a sentence that names what the card has.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { bodyErrors } from '../../src/adapters/openui-body.ts';
import { Client } from '../../src/client.ts';
import { createHandler } from '../../src/core/http.ts';
import { Inbox, InboxError, type Caller } from '../../src/core/inbox.ts';
import { MemoryStorage } from '../../src/core/storage.ts';

const agent: Caller = { token: 't', role: 'agent' };
const body = (image: string) => `root = Card([pic])\npic = ${image}`;
const FILES = ['repo-qr.png', 'before.png'];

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

describe('the Image check on the client of an inbox that checks nothing', () => {
  const host = 'image-hosted.test';
  const realFetch = globalThis.fetch;
  let client: Client;
  let handle: (req: Request) => Promise<Response>;
  before(async () => {
    const inbox = new Inbox(new MemoryStorage(), Date.now, undefined, { clientChecks: true });
    handle = createHandler(inbox, { heartbeatMs: 50 });
    client = new Client({ url: `http://${host}`, token: (await inbox.createToken('agents', 'agent')).secret });
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const req = new Request(input, init);
      return new URL(req.url).host === host ? handle(req) : realFetch(input, init);
    }) as typeof fetch;
  });
  after(() => { globalThis.fetch = realFetch; });

  it('refuses a name that matches no attachment before it sends the card, and takes one that does', async () => {
    const card = { agent: 's', title: 'Scan', body: body('Image("QR", "repo-qr.png")') };
    await assert.rejects(client.post({ ...card, id: 'a', attachments: [{ src: 'https://example.com/other.png' }] }), /^Error: POST \/v1\/cards: 400 .*repo-qr\.png/s);
    const posted = await client.post({ ...card, id: 'b', attachments: [{ src: 'https://example.com/repo-qr.png' }] });
    assert.equal(posted.id, 'b');
    // A patch reads the attachments the posted card holds, which the client never sent again.
    await assert.rejects(client.patch('b', [{ old: 'repo-qr.png', new: 'gone.png' }]), /gone\.png/);
  });
});
