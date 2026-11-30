// Two tabs of one browser enroll a key at the same moment on an inbox that seals each key under the opening secret the
// browser holds. Each tab writes the secret and seals its own key; whatever order those writes land in, every stored
// key must open with the secret the browser still holds after a reload. The tabs keep no device key pair (#343
// replaced the page's key pair with the pasted secret), so this guards the property #312 asked for without a lock: a
// write that replaced another would leave a key sealed under a secret no tab has.
import { createHash } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { sealedOtpKeys } from '../../src/cloudflare/otp-keys.ts';
import { base32Encode, openOtpKey, totp, type OtpSeal } from '../../src/core/otp.ts';
import type { Storage } from '../../src/core/storage.ts';
import { openDialog, startInbox, type TestInbox } from './inbox.ts';

// Two keys that are nobody's: base32 text of the RFC 6238 test key and of another sequence.
const KEYS = ['12345678901234567890', 'abcdefghijklmnopqrstuvwxyz234567'].map((text) => new TextEncoder().encode(text));
const LABELS = ['npm', 'pypi'];
// The opening secret both tabs paste, 32 bytes as 64 lowercase hex digits. A test's, not a person's.
const KEK = createHash('sha256').update('the two-tab enrollment of #312').digest('hex');

/** The sealed key the inbox stores under this label, or undefined when it stores none. */
function stored(inbox: TestInbox, label: string): OtpSeal | undefined {
  const store = (inbox.server.inbox as unknown as { store: Storage }).store;
  return store.get<{ box?: OtpSeal }>('otpsealed', label)?.box;
}

/** The opening secret IndexedDB holds for this browser, as the page reads it. */
async function heldBy(page: import('@playwright/test').Page): Promise<string | undefined> {
  return page.evaluate(() => new Promise<string | undefined>((resolve, reject) => {
    const open = indexedDB.open('your-attention-codes', 1);
    open.onsuccess = () => {
      const db = open.result;
      const get = db.transaction('device', 'readonly').objectStore('device').get('kek');
      get.onsuccess = () => resolve((get.result as { kek?: string } | undefined)?.kek);
      get.onerror = () => reject(get.error);
    };
    open.onerror = () => reject(open.error);
  }));
}

test('two tabs of one browser enroll at once, and every stored key opens with the secret after a reload', async ({ browser }) => {
  const inbox = await startInbox({ otpKeys: (store) => sealedOtpKeys(store) });
  const context = await browser.newContext();
  try {
    const tabs = [await context.newPage(), await context.newPage()];
    const dialogs = [];
    for (const page of tabs) {
      await inbox.open(page);
      const dialog = await openDialog(page, 'One-time codes');
      await expect(dialog.getByRole('form', { name: 'Paste the opening secret' })).toBeVisible();
      dialogs.push(dialog);
    }
    // Both tabs keep the secret and enroll, each at its own moment, and the two moments overlap.
    await Promise.all(dialogs.map(async (dialog) => {
      await dialog.getByRole('textbox', { name: 'The opening secret' }).fill(KEK);
      await dialog.getByRole('button', { name: 'Keep it in this browser' }).click();
      await expect(dialog.getByRole('form', { name: 'Enroll a one-time code key' })).toBeVisible();
    }));
    await Promise.all(tabs.map(async (page, i) => {
      const dialog = page.getByRole('dialog', { name: 'One-time codes' });
      await dialog.getByLabel('Label').fill(LABELS[i]!);
      await dialog.getByLabel('Key, hidden').fill(base32Encode(KEYS[i]!));
      await dialog.getByLabel('The code your authenticator shows now').fill(await totp(KEYS[i]!, Date.now()));
      await dialog.getByRole('button', { name: `Enroll ${LABELS[i]}` }).click();
      await expect(dialog.getByText(LABELS[i]!, { exact: true })).toBeVisible();
    }));

    // A reload keeps the browser's copy, and the page offers the enroll form rather than the paste form.
    const reopened = await context.newPage();
    await inbox.open(reopened);
    const dialog = await openDialog(reopened, 'One-time codes');
    await expect(dialog.getByRole('form', { name: 'Paste the opening secret' })).toHaveCount(0);
    await expect(dialog.getByRole('form', { name: 'Enroll a one-time code key' })).toBeVisible();
    for (const label of LABELS) await expect(dialog.getByText(label, { exact: true })).toBeVisible();

    // Every key the inbox stores opens with the secret this browser holds, and gives back the bytes it was sealed from.
    const held = await heldBy(reopened);
    expect(held).toBe(KEK);
    for (const [i, label] of LABELS.entries()) {
      const box = stored(inbox, label);
      expect(box, `the inbox stores no key under ${label}`).toBeDefined();
      const opened = await openOtpKey(held!, label, box!);
      expect(new TextDecoder().decode(opened)).toBe(new TextDecoder().decode(KEYS[i]!));
    }
  } finally {
    await context.close();
    await inbox.close();
  }
});
