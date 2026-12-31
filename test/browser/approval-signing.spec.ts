// The page signs an approval with the person's passkey, and a carrier on another machine types it. Chromium's virtual
// authenticator signs, and the carrier here is the real rule around a pane that records what it was typed. SPEC.md, "The
// sealed approval" and "The digest of a signed approval".
import { expect, test, type Page } from '@playwright/test';
import { memoryNonces, type CarrierPins } from '../../src/core/approval-payload.ts';
import { deliverer, parseTypeFrame } from '../../src/core/delivery.ts';
import { newSealKeys } from '../../src/core/sealed.ts';
import { spawnerSocket } from '../../src/core/spawners.ts';
import { memoryJournal, type TypeOutcome } from '../../src/core/typing.ts';
import { htmlCardFrame, startInbox, type TestInbox } from './inbox.ts';
import { enrolPasskey } from './passkey-page.ts';

const ASKED = 'I authorize this session to push every branch.';
const EDITED = 'I authorize this session to push the release branch only.';
const PANE = 'w6P:p2';

let inbox: TestInbox;
let typed: [string, string][];
let outcomes: TypeOutcome[];
let frames: Record<string, unknown>[];

test.beforeEach(async () => {
  inbox = await startInbox({ pinPrompt: true });
  typed = [];
  outcomes = [];
  frames = [];
});
test.afterEach(async () => { await inbox.close(); });

/** Enrol a passkey on the page, then connect a carrier of far-box that pins it. `pin` changes what the carrier believes. */
async function withCarrier(page: Page, pin: (p: CarrierPins['passkey']) => CarrierPins['passkey'] = (p) => p) {
  await page.context().credentials.install();
  await enrolPasskey(page, inbox);
  const box = inbox.server.inbox;
  const keys = await newSealKeys();
  const { credential, alg, publicKey, origin, rpId } = box.passkeys.list()[0]!;
  const pins: CarrierPins = { privateKey: keys.privateKey, publicKey: keys.publicKey, passkey: pin({ credential, alg, publicKey, origin, rpId }) };
  const carrier = deliverer({ pins, nonces: memoryNonces(), journal: memoryJournal(), typer: { open: async (pane, text) => async () => { typed.push([pane, text]); } } });
  const { token } = await box.createToken('carrier on far-box', 'spawner', { hosts: ['far-box'], carrierKey: keys.publicKey });
  const conn = spawnerSocket(box, 'carrier-1', {
    send: (text: string) => {
      const raw = JSON.parse(text) as Record<string, unknown>;
      frames.push(raw);
      const frame = parseTypeFrame(raw);
      if (frame) void carrier.handle(frame).then((out) => { outcomes.push(out); return conn.message(JSON.stringify(out)); });
    },
    close: () => {},
  }, { token: token.id, role: token.role });
  await conn.message(JSON.stringify({ type: 'spawner-hello', protocol: 1, self: 'far-box', hosts: ['far-box'], harnesses: ['claude'], capabilities: ['type'], passkey: credential }));
}

const post = (text = ASKED) => inbox.agent.post({ id: 'far', agent: 's-far', title: 'Push from far-box?', priority: 'now', origin: { harness: 'claude', session: 's-far', host: 'far-box' }, approvals: [{ pane: PANE, text }] });
const openCard = async (page: Page) => {
  await page.locator('.q', { hasText: 'Push from far-box?' }).click();
  await page.locator('.card-title').filter({ hasText: 'Push from far-box?' }).waitFor();
};
const row = (page: Page) => page.locator('.approval');
const approveAndSend = async (page: Page) => {
  await row(page).getByRole('button', { name: 'Approve' }).click();
  await page.getByRole('button', { name: 'Send answer' }).click();
};
const result = async () => (await inbox.detail('far')).answer?.approvalResults?.[0];
/** Count the passkey prompts the page opens from now on. The virtual authenticator answers each one. */
const countPrompts = async (page: Page) => {
  await page.evaluate(() => {
    const w = window as unknown as { prompts: number };
    const get = navigator.credentials.get.bind(navigator.credentials);
    w.prompts = 0;
    navigator.credentials.get = (o) => { w.prompts++; return get(o); };
  });
  return () => page.evaluate(() => (window as unknown as { prompts: number }).prompts);
};

test('the passkey signs the sentence, the carrier types it, and both digests are the same', async ({ page }) => {
  await withCarrier(page);
  await post();
  await openCard(page);
  await approveAndSend(page);
  await expect.poll(() => typed).toEqual([[PANE, ASKED]]);
  await expect.poll(async () => (await result())?.typedDigest).toMatch(/^[\w-]{43}$/);
  const r = await result();
  expect(r?.typedDigest).toBe(r?.digest);
  await openCard(page);
  await expect(row(page).locator('.approval-result')).toContainText(`Sent to ${PANE} at`);
});

test('an edited sentence is signed as edited, and the carrier types the edit', async ({ page }) => {
  await withCarrier(page);
  await post();
  await openCard(page);
  await row(page).getByRole('textbox').fill(EDITED);
  await approveAndSend(page);
  await expect.poll(() => typed).toEqual([[PANE, EDITED]]);
  await expect.poll(async () => { const r = await result(); return !!r?.digest && r.digest === r.typedDigest; }).toBe(true);
});

test('an edited sentence that the page did not sign again is refused, and the card comes back', async ({ page }) => {
  await withCarrier(page);
  await post();
  await openCard(page);
  // Stands for a page that signs the agent's sentence and records the edit.
  await page.route('**/v1/cards/far/answer', async (route) => {
    const body = route.request().postDataJSON() as { values: Record<string, unknown> };
    await route.continue({ postData: JSON.stringify({ ...body, values: { ...body.values, approval_0: EDITED } }) });
  });
  await approveAndSend(page);
  await expect(page.getByRole('alert')).toContainText('sealed.0 signs something else');
  expect((await inbox.detail('far')).answer).toBeUndefined();
  expect(frames.filter((f) => f['type'] === 'type')).toEqual([]);
  expect(typed).toEqual([]);
});

test('a carrier that pinned another key refuses the signature, and the card says so', async ({ page }) => {
  const other = await crypto.subtle.exportKey('jwk', ((await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as CryptoKeyPair).publicKey);
  await withCarrier(page, (p) => ({ ...p, alg: -7, publicKey: { kty: 'EC', crv: 'P-256', x: other.x!, y: other.y! } }));
  await post();
  await openCard(page);
  await approveAndSend(page);
  await expect.poll(() => outcomes.map((o) => o.type === 'type-failed' && o.reason)).toEqual(['refused']);
  expect(typed).toEqual([]);
  await openCard(page);
  await expect(row(page).locator('.approval-result')).toContainText(`Not sent to ${PANE}`);
});

test('a card the agent revises while the passkey signs types nothing', async ({ page }) => {
  await withCarrier(page);
  await post();
  await openCard(page);
  let signed: unknown;
  await page.route('**/v1/cards/far/answer', async (route) => {
    signed = (route.request().postDataJSON() as { sealed?: Record<string, unknown> }).sealed?.['0'];
    await post('I authorize this session to delete every branch.');
    await route.continue();
  });
  await approveAndSend(page);
  await expect.poll(async () => { const r = await result(); return r && 'error' in r ? r.error : undefined; }).toContain('the card changed after you answered it');
  expect(signed).toMatchObject({ spawner: 'carrier-1' });
  expect(frames.filter((f) => f['type'] === 'type')).toEqual([]);
  expect(typed).toEqual([]);
});

test('a cancelled passkey sends nothing, and the card stays with the edit', async ({ page }) => {
  await withCarrier(page);
  await post();
  await openCard(page);
  await page.evaluate(() => { navigator.credentials.get = () => Promise.reject(new DOMException('no', 'NotAllowedError')); });
  await row(page).getByRole('textbox').fill(EDITED);
  await approveAndSend(page);
  await expect(page.getByRole('alert')).toContainText('the passkey was cancelled or timed out');
  await expect(row(page).getByRole('textbox')).toHaveValue(EDITED);
  expect((await inbox.detail('far')).answer).toBeUndefined();
});

test("an answer from an HTML card's own page sends no approval and opens no passkey prompt, and the page's Send answer does both", async ({ page }) => {
  await inbox.server.inbox.setSettings({ allowHtml: true });
  await withCarrier(page);
  const prompts = await countPrompts(page);
  const html = "<button id=b onclick=\"yourAttention.answer({approval_0:true},'')\">Approve</button>";
  const postHtml = (id: string, title: string) => inbox.agent.post({ id, agent: `s-${id}`, title, html, priority: 'now', origin: { harness: 'claude', session: id, host: 'far-box' }, approvals: [{ pane: PANE, text: ASKED }] });
  await postHtml('frame', 'Push from the frame?');
  await postHtml('form', 'Push from the page?');
  const approve = async (title: string) => {
    await page.locator('.q', { hasText: title }).click();
    const frame = await htmlCardFrame(page);
    await row(page).getByRole('button', { name: 'Approve' }).click();
    return frame;
  };
  await approve('Push from the frame?');
  // The page reads the toggles for a frame's answer as the card opens, so the card opens again with its approval on.
  await approve('Push from the page?');
  await page.locator('.q', { hasText: 'Push from the frame?' }).click();
  const frame = await htmlCardFrame(page);
  await expect(row(page).getByRole('button', { name: 'Approved' })).toHaveAttribute('aria-pressed', 'true');
  // The page's own click must run out, so the click in the frame is the only gesture that counts.
  await page.waitForTimeout(5_500);
  await frame.locator('#b').click();
  await expect.poll(async () => (await inbox.detail('frame')).answer?.values, { timeout: 15_000 }).toEqual({ approval_0: false });
  expect(await prompts()).toBe(0);
  expect((await inbox.detail('frame')).answer?.approvalResults?.filter(Boolean) ?? []).toEqual([]);
  expect(typed).toEqual([]);
  await page.locator('.q', { hasText: 'Push from the page?' }).click();
  await htmlCardFrame(page);
  await page.locator('.html-answer').getByRole('button', { name: 'Send answer' }).click();
  await expect.poll(() => typed).toEqual([[PANE, ASKED]]);
  expect(await prompts()).toBe(1);
});

test('after a patch of the pull requests, approving again asks for no passkey and types nothing again', async ({ page }) => {
  await withCarrier(page);
  const prompts = await countPrompts(page);
  await post();
  await openCard(page);
  await approveAndSend(page);
  await expect.poll(async () => (await result())?.typedDigest).toBeTruthy();
  expect(await prompts()).toBe(1);
  await inbox.agent.patch('far', [], undefined, { owner: 'elecnix', repo: 'your-attention', number: 1 });
  await expect.poll(async () => (await inbox.detail('far')).card.version).toBe(2);
  await openCard(page);
  await expect(page.locator('.focus-card')).toContainText('(to version 1, before the agent revised the card to version 2)');
  await approveAndSend(page);
  await expect.poll(async () => (await inbox.detail('far')).answer?.version).toBe(2);
  expect(await prompts()).toBe(1);
  expect(typed).toEqual([[PANE, ASKED]]);
  const r = await result();
  expect([r?.version, r?.typedDigest]).toEqual([2, r?.digest]);
});

const CHANGED = 'you changed the answer while its passkey prompt was open';
const FAR = { id: 'far', agent: 's-far', title: 'Push from far-box?', priority: 'now' as const, origin: { harness: 'claude' as const, session: 's-far', host: 'far-box' }, approvals: [{ pane: PANE, text: ASKED }] };
/** Hold every passkey prompt open until `finish`, which lets the virtual authenticator answer, as a person who takes their time.
 * Without `closes`, the browser keeps a prompt open that the page withdrew. */
const holdPrompt = async (page: Page, closes = true) => {
  await page.evaluate((closes) => {
    const w = window as unknown as { finish: () => void; opened: number };
    const get = navigator.credentials.get.bind(navigator.credentials);
    const wait = new Promise<void>((r) => { w.finish = r; });
    w.opened = 0;
    navigator.credentials.get = async (o) => { w.opened++; await wait; return get(closes ? o : { publicKey: o!.publicKey! }); };
  }, closes);
  const opened = () => page.evaluate(() => (window as unknown as { opened: number }).opened);
  return {
    opened,
    isOpen: () => expect.poll(opened).toBe(1),
    /** Finish the prompt, and give an answer that should not go the time to go. */
    finish: async () => { await page.evaluate(() => (window as unknown as { finish: () => void }).finish()); await page.waitForTimeout(1_500); },
  };
};
/** Approve the card and send it, with the passkey prompt then open. */
async function withOpenPrompt(page: Page) {
  await withCarrier(page);
  await post();
  await openCard(page);
  const prompt = await holdPrompt(page);
  await approveAndSend(page);
  await prompt.isOpen();
  return prompt;
}
const answerNow = async (id = 'far') => (await inbox.detail(id)).answer;

test.describe('while the passkey prompt is open', () => {
  test('turning the approval off sends nothing, and the card says so', async ({ page }) => {
    const prompt = await withOpenPrompt(page);
    await row(page).getByRole('button', { name: 'Approved' }).click();
    await expect(page.locator('.note.warn')).toContainText('you changed the answer while its passkey prompt was open');
    await prompt.finish();
    expect(await answerNow()).toBeFalsy();
    expect(typed).toEqual([]);
  });

  test('editing the sentence sends nothing, and the next Send answer signs the edit', async ({ page }) => {
    const prompt = await withOpenPrompt(page);
    await row(page).getByRole('textbox').fill(EDITED);
    await prompt.finish();
    expect(await answerNow()).toBeFalsy();
    await page.getByRole('button', { name: 'Send answer' }).click();
    await expect.poll(() => typed).toEqual([[PANE, EDITED]]);
  });

  test('an answer without the approval is the one the inbox keeps', async ({ page }) => {
    const prompt = await withOpenPrompt(page);
    await row(page).getByRole('button', { name: 'Approved' }).click();
    await page.getByRole('button', { name: 'Send answer' }).click();
    await expect.poll(async () => (await answerNow())?.values).toEqual({ approval_0: false });
    await prompt.finish();
    expect((await answerNow())?.values).toEqual({ approval_0: false });
    expect((await answerNow())?.previous ?? []).toEqual([]);
    expect(typed).toEqual([]);
  });

  test('a dismissal stands', async ({ page }) => {
    const prompt = await withOpenPrompt(page);
    await page.getByRole('button', { name: 'Dismiss' }).first().click();
    await expect.poll(async () => (await inbox.detail('far')).card.closed?.kind).toBe('dismissed');
    await prompt.finish();
    expect(await answerNow()).toBeFalsy();
    expect(typed).toEqual([]);
  });

  for (const [button, act] of [['Forward', 'forwarding'], ['Hand over', 'handing over']] as const) {
    test(`${act} the card sends no answer`, async ({ page }) => {
      await inbox.agent.post({ id: 'elsewhere', agent: 's-elsewhere', title: 'A card of another agent', priority: 'later' });
      const prompt = await withOpenPrompt(page);
      await page.getByRole('button', { name: button, exact: true }).first().click();
      await prompt.finish();
      expect(await answerNow()).toBeFalsy();
      expect(typed).toEqual([]);
    });
  }

  test('a card its agent closes gets no answer', async ({ page }) => {
    const prompt = await withOpenPrompt(page);
    await inbox.agent.close('far', 'retracted', 'done');
    await expect(page.locator('.closed-line, .closed-card, .closed').first()).toBeVisible();
    await prompt.finish();
    expect(await answerNow()).toBeFalsy();
    expect(typed).toEqual([]);
  });

  test('a second click on Send answer opens no second prompt, and one answer goes', async ({ page }) => {
    const prompt = await withOpenPrompt(page);
    await page.getByRole('button', { name: 'Send answer' }).click();
    await prompt.finish();
    await expect.poll(() => typed).toEqual([[PANE, ASKED]]);
    expect(await prompt.opened()).toBe(1);
    expect((await answerNow())?.previous ?? []).toEqual([]);
  });

  test("an answer from the HTML card's own page is the one the inbox keeps", async ({ page }) => {
    await inbox.server.inbox.setSettings({ allowHtml: true });
    await withCarrier(page);
    await inbox.agent.post({ id: 'far', agent: 's-far', title: 'Push from far-box?', html: "<button id=b onclick=\"yourAttention.answer({pick:'no'},'')\">No</button>", priority: 'now', origin: { harness: 'claude', session: 's-far', host: 'far-box' }, approvals: [{ pane: PANE, text: ASKED }] });
    await openCard(page);
    const frame = await htmlCardFrame(page);
    const prompt = await holdPrompt(page);
    await row(page).getByRole('button', { name: 'Approve' }).click();
    await page.locator('.html-answer').getByRole('button', { name: 'Send answer' }).click();
    await prompt.isOpen();
    await page.waitForTimeout(5_500);
    await frame.locator('#b').click();
    await expect.poll(async () => (await answerNow())?.values, { timeout: 15_000 }).toEqual({ pick: 'no', approval_0: false });
    await prompt.finish();
    expect((await answerNow())?.values).toEqual({ pick: 'no', approval_0: false });
    expect(typed).toEqual([]);
  });

  test('an approval on another card says which prompt is open, and goes once that one is done', async ({ page }) => {
    await withCarrier(page);
    await post();
    await inbox.agent.post({ id: 'other', agent: 's-other', title: 'Tag from far-box?', priority: 'now', origin: { harness: 'claude', session: 's-other', host: 'far-box' }, approvals: [{ pane: PANE, text: EDITED }] });
    await openCard(page);
    const prompt = await holdPrompt(page);
    await approveAndSend(page);
    await prompt.isOpen();
    await page.locator('.q', { hasText: 'Tag from far-box?' }).click();
    await page.locator('.card-title').filter({ hasText: 'Tag from far-box?' }).waitFor();
    await approveAndSend(page);
    await expect(page.locator('.note.warn')).toContainText('the passkey prompt of “Push from far-box?” is still open');
    await prompt.finish();
    await expect.poll(() => typed).toEqual([[PANE, ASKED]]);
    await page.getByRole('button', { name: 'Send answer' }).click();
    await expect.poll(() => typed).toEqual([[PANE, ASKED], [PANE, EDITED]]);
  });

  /** The answer did not go, the card says why, and nothing was typed. */
  const nothingWent = async (page: Page, prompt: { finish: () => Promise<void> }) => {
    await prompt.finish();
    await expect(page.locator('.note.warn')).toContainText(CHANGED);
    expect(await answerNow()).toBeFalsy();
    expect(typed).toEqual([]);
  };

  test('a comment typed then stays on the card, and goes with the next Send answer', async ({ page }) => {
    const prompt = await withOpenPrompt(page);
    await page.locator('textarea[name="comment"]').fill('Only after the tests pass.');
    await nothingWent(page, prompt);
    await expect(page.locator('textarea[name="comment"]')).toHaveValue('Only after the tests pass.');
    await page.getByRole('button', { name: 'Send answer' }).click();
    await expect.poll(async () => (await answerNow())?.comment).toBe('Only after the tests pass.');
    await expect.poll(() => typed).toEqual([[PANE, ASKED]]);
  });

  test('another choice in the form is kept, and goes with the next Send answer', async ({ page }) => {
    await withCarrier(page);
    await inbox.agent.post({ ...FAR, body: 'root = Card([f])\nnone = Buttons([])\nf = Form("p1", none, [c])\nc = FormControl("Which branch?", RadioGroup("branch", [RadioItem("Main", "", "main"), RadioItem("Next", "", "next")]))' });
    await openCard(page);
    await page.getByRole('radio', { name: 'Main' }).click();
    const prompt = await holdPrompt(page);
    await approveAndSend(page);
    await prompt.isOpen();
    await page.getByRole('radio', { name: 'Next' }).click();
    await nothingWent(page, prompt);
    await page.getByRole('button', { name: 'Send answer' }).click();
    await expect.poll(async () => (await answerNow())?.values).toMatchObject({ branch: 'next', approval_0: true });
    await expect.poll(() => typed).toEqual([[PANE, ASKED]]);
  });

  /** A card whose agent holds one secret, and the box that keeps it. */
  const withSecret = async (page: Page) => {
    await inbox.agent.post({ id: 'seed', agent: 's-far', title: 'Seed', priority: 'later' });
    const now = Date.now();
    inbox.server.inbox['store'].put('secrets', 'sec1', { id: 'sec1', agent: 's-far', card: 'seed', field: 'K', name: 'DB_URL', state: 'live', grantedAt: now, receivedAt: now, createdAt: now, expiresAt: now + 3_600_000 } as never);
    await withCarrier(page);
    await post();
    await openCard(page);
    return page.getByRole('checkbox', { name: /Keep DB_URL/ });
  };
  const secretState = () => (inbox.server.inbox['store'].get('secrets', 'sec1') as { state: string }).state;

  test('a secret taken back then is taken back with the next Send answer', async ({ page }) => {
    const keep = await withSecret(page);
    const prompt = await holdPrompt(page);
    await approveAndSend(page);
    await prompt.isOpen();
    await keep.uncheck();
    await nothingWent(page, prompt);
    await expect(keep).not.toBeChecked();
    expect(secretState()).toBe('live');
    await page.getByRole('button', { name: 'Send answer' }).click();
    await expect.poll(secretState).not.toBe('live');
  });

  test('a secret kept again then stays with the agent', async ({ page }) => {
    const keep = await withSecret(page);
    await keep.uncheck();
    const prompt = await holdPrompt(page);
    await approveAndSend(page);
    await prompt.isOpen();
    await keep.check();
    await nothingWent(page, prompt);
    await page.getByRole('button', { name: 'Send answer' }).click();
    await expect.poll(() => typed).toEqual([[PANE, ASKED]]);
    expect(secretState()).toBe('live');
  });

  test('a pasted image stays on the card, and goes with the next Send answer', async ({ page }) => {
    const prompt = await withOpenPrompt(page);
    await page.locator('textarea[name="comment"]').evaluate((el) => {
      const data = new DataTransfer();
      data.items.add(new File([Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='), (c) => c.charCodeAt(0))], 'dot.png', { type: 'image/png' }));
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    });
    await expect(page.locator('.pasted-thumb img')).toHaveCount(1);
    await nothingWent(page, prompt);
    await expect(page.locator('.pasted-thumb img')).toHaveCount(1);
  });

  const HTML_FIELD = '<input name=branch value=main aria-label=Branch>';
  const withHtmlPrompt = async (page: Page) => {
    await inbox.server.inbox.setSettings({ allowHtml: true });
    await withCarrier(page);
    await inbox.agent.post({ ...FAR, html: HTML_FIELD });
    await openCard(page);
    const frame = await htmlCardFrame(page);
    const prompt = await holdPrompt(page);
    await row(page).getByRole('button', { name: 'Approve' }).click();
    await page.locator('.html-answer').getByRole('button', { name: 'Send answer' }).click();
    await prompt.isOpen();
    return { frame, prompt };
  };

  test("a field changed in the HTML card's own page is kept, and goes with the next Send answer", async ({ page }) => {
    const { frame, prompt } = await withHtmlPrompt(page);
    await frame.getByLabel('Branch').fill('next');
    await nothingWent(page, prompt);
    await expect(frame.getByLabel('Branch')).toHaveValue('next');
    await page.locator('.html-answer').getByRole('button', { name: 'Send answer' }).click();
    await expect.poll(async () => (await answerNow())?.values).toMatchObject({ branch: 'next', approval_0: true });
    await expect.poll(() => typed).toEqual([[PANE, ASKED]]);
  });

  test("a comment on an HTML card is kept, and goes with the next Send answer", async ({ page }) => {
    const { prompt } = await withHtmlPrompt(page);
    await page.getByPlaceholder('Anything to add?').fill('Only after the tests pass.');
    await nothingWent(page, prompt);
    await page.locator('.html-answer').getByRole('button', { name: 'Send answer' }).click();
    await expect.poll(async () => (await answerNow())?.comment).toBe('Only after the tests pass.');
    await expect.poll(() => typed).toEqual([[PANE, ASKED]]);
  });

  test('a dismissal the inbox refuses leaves the card with the reason', async ({ page }) => {
    const prompt = await withOpenPrompt(page);
    await page.route('**/dismiss', (r) => r.fulfill({ status: 503, json: { error: 'try again later' } }));
    await page.getByRole('button', { name: 'Dismiss' }).first().click();
    await expect(page.locator('.note.warn')).toContainText('the inbox did not dismiss the card (try again later)');
    await prompt.finish();
    expect(await answerNow()).toBeFalsy();
    expect(typed).toEqual([]);
  });

  test('a prompt that stays open after the page withdrew it is named, and the next answer goes once it is closed', async ({ page }) => {
    await withCarrier(page);
    await post();
    await openCard(page);
    const prompt = await holdPrompt(page, false);
    await approveAndSend(page);
    await prompt.isOpen();
    await page.locator('textarea[name="comment"]').fill('Again.');
    await page.getByRole('button', { name: 'Send answer' }).click();
    await expect(page.locator('.note.warn')).toContainText('the earlier passkey prompt is still open. Close it, then send the answer again');
    await prompt.finish();
    expect(await answerNow()).toBeFalsy();
    await page.getByRole('button', { name: 'Send answer' }).click();
    await expect.poll(() => typed).toEqual([[PANE, ASKED]]);
    expect((await answerNow())?.comment).toBe('Again.');
  });
});

// The page drops only the draft it sent, so words typed while the answer is on its way stay on this device.
for (const kind of ['form', 'html', 'frame'] as const) {
  test(`a comment typed while an answer is on its way stays a draft: ${kind}`, async ({ page }) => {
    await inbox.server.inbox.setSettings({ allowHtml: true });
    await inbox.agent.post({ id: 'late', agent: 's-late', title: 'Which shade?', priority: 'now', ...(kind === 'form' ? {} : { html: "<button id=b onclick=\"yourAttention.answer({shade:'red'},'')\">Red</button>" }) });
    await inbox.open(page);
    await page.locator('.q', { hasText: 'Which shade?' }).click();
    await page.locator('.card-title').filter({ hasText: 'Which shade?' }).waitFor();
    const box = page.locator(kind === 'form' ? 'textarea[name="comment"]' : '.html-answer textarea');
    await box.fill('First.');
    let release = () => {};
    const held = new Promise<void>((r) => { release = r; });
    let arrived = false;
    await page.route('**/v1/cards/late/answer', async (r) => { arrived = true; await held; await r.continue(); });
    if (kind === 'frame') { await page.waitForTimeout(5_500); await (await htmlCardFrame(page)).locator('#b').click(); } else await page.getByRole('button', { name: 'Send answer' }).click();
    await expect.poll(() => arrived, { timeout: 15_000 }).toBe(true);
    // Another tab of this browser, or the card opened again, writes the draft while the answer is on its way.
    await page.evaluate((k) => {
      const key = Object.keys(localStorage).find((x) => x.startsWith('draft:late:'))!;
      const old = localStorage.getItem(key)!;
      localStorage.setItem(key, old.replaceAll('First.', 'Second.'));
      if (old === localStorage.getItem(key)) throw new Error(`no draft of ${k}`);
    }, kind);
    release();
    await expect.poll(async () => (await answerNow('late'))?.comment).toBe('First.');
    await page.waitForTimeout(500);
    expect(await page.evaluate(() => Object.keys(localStorage).filter((x) => x.startsWith('draft:late:')).map((x) => localStorage.getItem(x)).join())).toContain('Second.');
  });
}
