// The setting `resume` says when the inbox asks a spawner to start a session that has no connection: at the answer
// (`answer`, the default), only when the person presses Start this session (`command`), or never (`off`).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Inbox, InboxError } from '../../src/core/inbox.ts';
import { MemoryStorage } from '../../src/core/storage.ts';

describe('the resume setting', () => {
  it('reads answer until the owner chooses, and the inbox stores no default', () => {
    const store = new MemoryStorage();
    const inbox = new Inbox(store, () => 1);
    assert.equal(inbox.settings().resume, 'answer');
    assert.equal(store.get<{ resume?: string }>('meta', 'settings')?.resume, undefined);
  });

  it('keeps command and off', () => {
    const inbox = new Inbox(new MemoryStorage(), () => 1);
    assert.equal(inbox.setSettings({ resume: 'command' }).resume, 'command');
    assert.equal(inbox.settings().resume, 'command');
    assert.equal(inbox.setSettings({ resume: 'off' }).resume, 'off');
    assert.equal(inbox.setSettings({ allowHtml: true }).resume, 'off', 'a write that names another setting keeps this one');
  });

  it('refuses any other value with a sentence that names the three', () => {
    const inbox = new Inbox(new MemoryStorage(), () => 1);
    assert.throws(() => inbox.setSettings({ resume: 'always' as never }), (e: unknown) => e instanceof InboxError && e.status === 400 && /resume must be answer, command or off/.test(e.message));
  });
});
