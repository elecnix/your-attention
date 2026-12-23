// The answer row offers Forward and Hand over, so the answers the person filled in go to the agent that acts on them.
// A forward sends them to the card's own agent and a copy to the agent picked. A hand-over sends them to the agent picked
// alone. A field that works for the asking session alone keeps the answers on the card, and the button says so.
import { expect, test, type Locator, type Page } from '@playwright/test';
import { newSealKeys } from '../../src/core/sealed.ts';
import type { AgentEvent } from '../../src/core/types.ts';
import { sending } from '../unit/typing-fixture.ts';
import { startInbox, type TestInbox } from './inbox.ts';

let inbox: TestInbox;
// The inbox types approvals into a stand-in pane, so a card may ask for one.
test.beforeEach(async () => { inbox = await startInbox({ typing: { ...sending(async () => {}), describe: async () => ({}) } }); });
test.afterEach(async () => { await inbox.close(); });

// Set SHOTS to a folder to keep pictures of the card, each dialog and each tooltip, for the pull request.
const shot = (page: Page, name: string) => process.env['SHOTS'] ? page.screenshot({ path: `${process.env['SHOTS']}/${name}.png` }) : undefined;

const STAYS = 'Send this answer first: it holds a field only the agent that asked can use.';
const TITLE = 'Which schema for the sessions table?';
const KID = { name: 'fix-login', harness: 'claude', host: 'laptop' };
const LEAD = { name: 'release lead', harness: 'claude', host: 'laptop' };

const focus = (page: Page) => page.locator('.focus-card');
const row = (page: Page) => focus(page).locator('.openui-buttons').last();
const onScreen = (page: Page) => focus(page).locator('.card-title');

async function post(extra: Record<string, unknown> = {}) {
  await inbox.agent.post({ id: 'ask', agent: 'claude:kid', title: TITLE, priority: 'now', options: [{ id: 'add', label: 'Add the column' }, { id: 'drop', label: 'Drop and rebuild' }], origin: KID, ...extra });
  await inbox.agent.post({ id: 'next', agent: 'claude:kid', title: 'A card that waits', origin: KID });
}

function sessions() {
  const kid = inbox.listen('claude:kid', KID);
  const lead = inbox.listen('claude:lead', LEAD);
  return { kid, lead, stop: () => { kid.stop(); lead.stop(); } };
}

const answers = (events: AgentEvent[]) => events.filter((e): e is Extract<AgentEvent, { type: 'answer' }> => e.type === 'answer');
const copies = (events: AgentEvent[]) => events.filter((e): e is Extract<AgentEvent, { type: 'card' }> => e.type === 'card');

/** Whether the tooltip a button shows, centred over it, stays inside the card. A pseudo-element has no rect to read. */
const tipInsideCard = (button: Locator) => button.evaluate((node) => {
  const bubble = getComputedStyle(node, '::after');
  const sides = [bubble.paddingLeft, bubble.paddingRight, bubble.borderLeftWidth, bubble.borderRightWidth];
  const width = parseFloat(bubble.width) + (bubble.boxSizing === 'border-box' ? 0 : sides.reduce((sum, side) => sum + parseFloat(side), 0));
  const box = node.getBoundingClientRect();
  const card = node.closest('.focus-card')!.getBoundingClientRect();
  const middle = box.left + box.width / 2;
  return middle - width / 2 >= card.left && middle + width / 2 <= card.right;
});

async function openCard(page: Page) {
  await inbox.open(page);
  await page.locator('.q', { hasText: TITLE }).click();
  await expect(onScreen(page)).toHaveText(TITLE);
}

/** Open one of the two dialogs from the answer row, pick the release lead, and send it. */
async function send(page: Page, action: 'Forward' | 'Hand over', says: string[], name: string) {
  await row(page).getByRole('button', { name: action, exact: true }).click();
  const dialog = page.getByRole('dialog', { name: action === 'Forward' ? 'Forward this card' : 'Hand over this card' });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('radio', { name: /release lead/ }).check();
  for (const s of says) await expect(dialog.locator('p.muted').first()).toContainText(s);
  await shot(page, name);
  await dialog.getByRole('button', { name: action, exact: true }).click();
  await expect(dialog).not.toBeVisible();
}

for (const [size, viewport] of [['laptop', { width: 1280, height: 900 }], ['phone', { width: 390, height: 844 }]] as const) {
  test(`at ${size} width in dark mode, the answer row ends with Forward, Hand over and Dismiss, and each tooltip says what its button does`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.setViewportSize(viewport);
    await post();
    const s = sessions();
    try {
      await openCard(page);
      const names = await row(page).getByRole('button').evaluateAll((all) => all.map((b) => b.getAttribute('aria-label') || b.textContent));
      expect(names).toEqual(['Send answer', 'Skip for now', 'Forward', 'Hand over', 'Dismiss without telling the agent']);
      await expect(focus(page).locator('.card-head').getByRole('button', { name: /Forward|Hand over/ })).toHaveCount(0);
      const at = async (name: string) => (await row(page).getByRole('button', { name, exact: true }).boundingBox())!;
      const [skip, forward, over, dismiss] = [await at('Skip for now'), await at('Forward'), await at('Hand over'), await at('Dismiss without telling the agent')];
      // The pair sits at the right end of its line, against Dismiss, neither wrapped below the next nor over it.
      for (const [left, right] of [[forward, over], [over, dismiss]] as const) {
        expect(Math.abs(left.y + left.height / 2 - (right.y + right.height / 2))).toBeLessThan(4);
        expect(right.x - (left.x + left.width)).toBeGreaterThanOrEqual(0);
      }
      expect(dismiss.x - (over.x + over.width)).toBeLessThan(24);
      expect(over.x - (forward.x + forward.width)).toBeLessThan(24);
      if (size === 'laptop') expect(forward.x - (skip.x + skip.width)).toBeGreaterThan(40);
      await shot(page, `row-${size}`);
      const wide = () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
      expect(await wide()).toBe(true);

      const tip = async (name: string) => row(page).getByRole('button', { name, exact: true }).evaluate((b) => getComputedStyle(b, '::after').content);
      await row(page).getByRole('button', { name: 'Skip for now' }).hover();
      expect(await tip('Skip for now')).toContain('Open the next card, and keep this one waiting');
      await expect(row(page).getByRole('button', { name: 'Skip for now' })).toHaveAttribute('data-tip', /^.*→ {2}Open the next card, and keep this one waiting$/);
      await shot(page, `tip-skip-${size}`);
      expect(await wide()).toBe(true);
      const dismissButton = row(page).getByRole('button', { name: 'Dismiss without telling the agent' });
      await dismissButton.hover();
      await expect(dismissButton).toHaveAttribute('data-tip', 'Dismiss without telling the agent');
      expect(await tip('Dismiss without telling the agent')).toContain('Dismiss without telling the agent');
      // The page's own tooltip alone: a title would draw the browser's on top of it.
      expect(await dismissButton.evaluate((b) => b.closest('[title]'))).toBeNull();
      await shot(page, `tip-dismiss-${size}`);
      expect(await wide()).toBe(true);
    } finally {
      s.stop();
    }
  });

  test(`at ${size} width, a forward sends the answer to the agent that asked and a copy with it to the agent picked`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.setViewportSize(viewport);
    await post();
    const s = sessions();
    try {
      await openCard(page);
      await focus(page).getByText('Add the column', { exact: true }).click();
      await focus(page).locator('textarea').last().fill('Keep the old rows.');
      await send(page, 'Forward', ['Your answers go with the card.', 'fix-login receives them as your answer', 'release lead receives a copy'], `dialog-forward-${size}`);
      await expect(onScreen(page)).toHaveText('A card that waits');
      await expect.poll(() => answers(s.kid.events).length).toBe(1);
      expect(answers(s.kid.events)[0]!.answer.comment).toBe('Keep the old rows.');
      await expect.poll(() => copies(s.lead.events).length).toBe(1);
      expect(copies(s.lead.events)[0]!.answered?.answer.comment).toBe('Keep the old rows.');
      expect((await inbox.state()).cards.find((c) => c.id === 'ask')?.agent).toBe('claude:kid');
    } finally {
      s.stop();
    }
  });

  test(`at ${size} width, a hand-over sends the answer to the agent picked alone`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.setViewportSize(viewport);
    await post();
    const s = sessions();
    try {
      await openCard(page);
      await focus(page).getByText('Drop and rebuild', { exact: true }).click();
      await send(page, 'Hand over', ['Your answers go with the card to release lead', 'fix-login hears that the card moved, and never receives the answers'], `dialog-hand-over-${size}`);
      await expect(onScreen(page)).toHaveText('A card that waits');
      await expect.poll(() => answers(s.lead.events).length).toBe(1);
      expect(Object.values(answers(s.lead.events)[0]!.answer.values)).toContain('drop');
      await expect.poll(() => s.kid.events.some((e) => e.type === 'handed-over')).toBe(true);
      expect(answers(s.kid.events)).toHaveLength(0);
    } finally {
      s.stop();
    }
  });
}

test('with an empty form, a forward sends a copy without an answer and opens the next card', async ({ page }) => {
  await post();
  const s = sessions();
  try {
    await openCard(page);
    await send(page, 'Forward', ['You have filled in nothing, so no answer goes with the card.', 'The card stays with fix-login'], 'dialog-forward-empty');
    await expect(onScreen(page)).toHaveText('A card that waits');
    await expect.poll(() => copies(s.lead.events).length).toBe(1);
    expect(copies(s.lead.events)[0]!.answered).toBeUndefined();
    expect((await inbox.state()).states['ask']).toBe('open');
    expect(answers(s.kid.events)).toHaveLength(0);
    // The card says where its copy went when the person comes back to it.
    await page.locator('.q', { hasText: TITLE }).click();
    await expect(focus(page).locator('.forward-sent')).toContainText('Sent a copy to release lead');
  } finally {
    s.stop();
  }
});

for (const [size, viewport] of [['laptop', { width: 1280, height: 900 }], ['phone', { width: 390, height: 844 }]] as const) {
  test(`at ${size} width, an approval the person turned on keeps the answers on the card, and both buttons say why`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await post({ approvals: [{ pane: 'w6P:p2', text: 'Yes, push the tag v1.2.0.', label: 'Push the tag' }] });
    const s = sessions();
    try {
      await openCard(page);
      const forward = row(page).getByRole('button', { name: 'Forward', exact: true });
      await forward.hover();
      expect(await forward.getAttribute('data-tip')).toBeNull();
      await focus(page).getByRole('button', { name: 'Approve', exact: true }).click();
      await focus(page).locator('textarea').last().fill('Do it after lunch.');
      for (const name of ['Forward', 'Hand over']) {
        const button = row(page).getByRole('button', { name, exact: true });
        await button.hover();
        await expect(button).toHaveAttribute('data-tip', STAYS);
        expect(await tipInsideCard(button)).toBe(true);
        await shot(page, `tip-stays-${name === 'Forward' ? 'forward' : 'over'}-${size}`);
      }
      await send(page, 'Forward', ['Your answers stay on this card: it holds a field only fix-login can use.'], `dialog-forward-stays-${size}`);
      await expect.poll(() => copies(s.lead.events).length).toBe(1);
      expect(copies(s.lead.events)[0]!.answered).toBeUndefined();
      expect((await inbox.state()).states['ask']).toBe('open');
      // What the person filled in is still there to send.
      await page.locator('.q', { hasText: TITLE }).click();
      await expect(focus(page).locator('textarea').last()).toHaveValue('Do it after lunch.');
    } finally {
      s.stop();
    }
  });
}

test('a card that sends its answer to no agent promises its agent none, before and after a forward', async ({ page }) => {
  await post({ deliver: 'none' });
  const s = sessions();
  try {
    await openCard(page);
    await send(page, 'Forward', ['sends its answer to no agent'], 'dialog-forward-nowhere');
    await expect.poll(() => copies(s.lead.events).length).toBe(1);
    await page.locator('.q', { hasText: TITLE }).click();
    await expect(focus(page).locator('.forward-sent')).toContainText('The card stays with fix-login, and sends its answer to no agent.');
  } finally {
    s.stop();
  }
});

/** A body that asks for `token` with the widget `call`, sealed to a key of its own. */
async function asking(call: 'SecretInput' | 'SecretAccess'): Promise<string> {
  const key = JSON.stringify(JSON.stringify((await newSealKeys()).publicKey));
  return `root = Form("f", b, [fc])\nb = Buttons([])\nfc = FormControl("Token", ${call}("token", ${key}${call === 'SecretAccess' ? ', "[]"' : ''}))`;
}

test('"Type a value" with nothing typed keeps no answer on the card', async ({ page }) => {
  await post({ options: undefined, body: await asking('SecretAccess') });
  const s = sessions();
  try {
    await openCard(page);
    await focus(page).getByRole('radio', { name: /Type a value/ }).check();
    await focus(page).locator('textarea').last().fill('Ask the lead for it.');
    await send(page, 'Forward', ['Your answers go with the card.'], 'dialog-forward-type-empty');
    await expect.poll(() => answers(s.kid.events).length).toBe(1);
    expect(answers(s.kid.events)[0]!.answer.comment).toBe('Ask the lead for it.');
  } finally {
    s.stop();
  }
});

test('a secret field that a revision dropped keeps no answer on the card', async ({ page }) => {
  await post({ options: undefined, body: await asking('SecretInput') });
  const s = sessions();
  try {
    await openCard(page);
    await focus(page).locator('input[name="token"]').fill('hunter2');
    await post({ body: undefined });
    await expect(focus(page).getByText('Add the column', { exact: true })).toBeVisible();
    await expect(focus(page).locator('input[name="token"]')).toHaveCount(0);
    await focus(page).getByText('Add the column', { exact: true }).click();
    await send(page, 'Forward', ['Your answers go with the card.'], 'dialog-forward-dropped');
    await expect.poll(() => answers(s.kid.events).length).toBe(1);
    expect(answers(s.kid.events)[0]!.answer.values).toEqual({ choice: 'add' });
  } finally {
    s.stop();
  }
});

test('an HTML card offers both in its own row, and its values go with the card', async ({ page }) => {
  await inbox.agent.post({ id: 'ask', agent: 'claude:kid', title: TITLE, priority: 'now', origin: KID, html: '<form><label>Port <input name="port" value="8080"></label></form>' });
  const s = sessions();
  try {
    await openCard(page);
    await page.getByRole('button', { name: 'Show this card' }).click();
    await expect(page.frameLocator('iframe.html-card').locator('input[name="port"]')).toBeVisible();
    const actions = focus(page).locator('.html-answer-actions');
    const names = await actions.getByRole('button').evaluateAll((all) => all.map((b) => b.getAttribute('aria-label') || b.textContent));
    expect(names).toEqual(['Send answer', 'Skip for now', 'Forward', 'Hand over', 'Dismiss without telling the agent']);
    await actions.getByRole('button', { name: 'Hand over', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Hand over this card' });
    await dialog.getByRole('radio', { name: /release lead/ }).check();
    await dialog.getByRole('button', { name: 'Hand over', exact: true }).click();
    await expect.poll(() => answers(s.lead.events).length).toBe(1);
    expect(answers(s.lead.events)[0]!.answer.values).toMatchObject({ port: '8080' });
  } finally {
    s.stop();
  }
});

test('a forward that sends the answer drops an edited sentence the person left off, as Send answer does', async ({ page }) => {
  await post({ approvals: [{ pane: 'w6P:p2', text: 'Yes, drop the table.' }] });
  const s = sessions();
  try {
    await openCard(page);
    const sentence = focus(page).getByRole('textbox', { name: 'Sentence to type into pane w6P:p2' });
    await sentence.fill('Yes, drop the empty table.');
    await focus(page).locator('textarea').last().fill('Keep the old rows.');
    await send(page, 'Forward', ['Your answers go with the card.'], 'dialog-forward-edited');
    await expect.poll(() => answers(s.kid.events).length).toBe(1);
    await page.locator('button.q', { hasText: TITLE }).click();
    await expect(sentence).toHaveValue('Yes, drop the table.');
  } finally {
    s.stop();
  }
});
