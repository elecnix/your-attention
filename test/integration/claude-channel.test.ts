// Runs the Claude Code channel as Claude Code does: an MCP server over stdio.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { Client as McpClient } from '@modelcontextprotocol/sdk/client/index.js';
import { DEFAULT_GUIDANCE, DEFAULT_GUIDANCE_VERSION } from '../../src/core/inbox.ts';
import type { Card } from '../../src/core/types.ts';
import { seal } from '../../web/sealed.js';
import { connectChannel, type ChannelNote } from './channel-harness.ts';
import { runHook, start, until, type Harness } from './harness.ts';
import { filesHolding } from '../files-holding.ts';

let h: Harness;
let mcp: McpClient;
const notes: ChannelNote[] = [];
const SESSION = 'test-session-1';
/** The runtime folder of the channel's socket, so the test leaves nothing in the system's. macOS's temp folder is long
 * enough that a socket path under a folder made inside it passes the 104 bytes macOS allows, as XDG_RUNTIME_DIR would
 * not on a real machine. */
const RUNTIME = fs.mkdtempSync(path.join(process.platform === 'darwin' ? '/tmp' : os.tmpdir(), 'ya-rt-'));

/** A resumed session in another terminal starts a second channel of the same session, with the same home, token and
 * session id, so its socket takes the path the session's commands read. */
const secondChannel = (heard: string[]): Promise<McpClient> =>
  connectChannel(h, SESSION, { XDG_RUNTIME_DIR: RUNTIME }, (note) => heard.push(note.content));

before(async () => {
  h = await start();
  mcp = await connectChannel(h, SESSION, { XDG_RUNTIME_DIR: RUNTIME }, (note) => notes.push(note));
});
after(async () => {
  await mcp.close();
  await h.stop();
  fs.rmSync(RUNTIME, { recursive: true, force: true });
});

/** Post a card with one secret field through `client`, then answer it with a sealed value, as the person does. */
async function sealThrough(client: McpClient, id: string, name: string, value: string): Promise<void> {
  const posted = await client.callTool({ name: 'card_post', arguments: { id, title: `Need ${name}`, text: 'To set the CI secret.', body: `root = Card([key])\nkey = widget secret {"name": "${name}"}` } });
  assert.match(JSON.stringify(posted.content), new RegExp(`Posted card ${id}`));
  const card = ((await h.stored()) as { cards: Card[] }).cards.find((c) => c.id === id);
  const publicKey = JSON.parse(JSON.parse(new RegExp(`SecretInput\\("${name}", ("(?:[^"\\\\]|\\\\.)*")\\)`).exec(card!.body!)![1]!)) as JsonWebKey;
  const answer = await h.owner('POST', `/v1/cards/${id}/answer`, { version: card!.version, values: { [name]: await seal(publicKey, value) } });
  assert.equal(answer.status, 200, await answer.text());
}

describe('the Claude Code channel', () => {
  it('offers the card tools', async () => {
    const { tools } = await mcp.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), ['card_close', 'card_guidance', 'card_otp', 'card_patch', 'card_post', 'card_read', 'card_search', 'card_status', 'card_tag', 'card_tags', 'card_template_save', 'card_triage_feedback', 'card_widget_save', 'secret_revoke', 'settings']);
  });

  it('tells the session that its AskUserQuestion also becomes a card, and triage may send a weak one back', () => {
    const instructions = mcp.getInstructions() ?? '';
    assert.match(instructions, /An AskUserQuestion you ask also becomes a card in that inbox, and triage may send a weak one back before the person sees it/);
    assert.match(instructions, /state the goal, the options you weighed, and your recommendation, and ask again if it comes back/);
  });

  it('posts a card, pushes the answer into the session, and marks it read from the transcript', async () => {
    const transcript = path.join(h.home, '.claude', 'projects', '-repo', `${SESSION}.jsonl`);
    fs.mkdirSync(path.dirname(transcript), { recursive: true });
    fs.writeFileSync(transcript, '{"type":"start"}\n');
    const res = await mcp.callTool({ name: 'card_post', arguments: { id: 'cc-1', title: 'Use SQLite?', options: ['Yes', 'No'], recommendation: 'Yes: one file.' } });
    assert.match(JSON.stringify(res.content), /Posted card cc-1/);
    const state = async () => (await h.stored()) as { cards: Card[]; states: Record<string, string> };
    const card = (await state()).cards.find((c) => c.id === 'cc-1');
    assert.equal(card?.agent, `claude:${SESSION}`);
    assert.equal(card?.origin?.harness, 'claude-code');
    await until(async () => ((await h.stored()) as { presence: Record<string, { online: boolean }> }).presence[`claude:${SESSION}`]?.online);

    await h.owner('POST', '/v1/cards/cc-1/answer', { values: { choice: 'o1' }, comment: 'agreed' });
    const note = await until(() => notes.find((n) => n.meta.card_id === 'cc-1'));
    assert.match(note.content, /\[[\w-]{4}\] choice: Yes\n\[[\w-]{4}\] Comment: agreed/);
    assert.equal((await state()).states['cc-1'], 'delivered');

    // Claude Code writes the event into the transcript when the model receives it.
    fs.appendFileSync(transcript, `${JSON.stringify({ type: 'user', receipt: note.meta.receipt })}\n`);
    await until(async () => (await state()).states['cc-1'] === 'read' || undefined);
  });

  it('refuses a call whose options arrived as text, and says what the string swallowed and which keys did arrive', async () => {
    // The call that was refused six times with `400 title is required`: one large argument was sent as text, with the
    // rest of the call inside it. Its name and address are masked, and its options string is the one that arrived.
    const mangled = JSON.parse(fs.readFileSync(new URL('../fixtures/card-post-mangled.json', import.meta.url), 'utf8')) as Record<string, unknown>;
    const before = ((await h.stored()) as { cards: Card[] }).cards.length;
    const res = await mcp.callTool({ name: 'card_post', arguments: mangled });
    const said = (res.content as { text: string }[]).map((c) => c.text).join('\n');
    assert.equal(res.isError, true, said);
    assert.match(said, /options must be a list of objects, and it arrived as a string of 1072 characters/);
    assert.match(said, /continues into what look like other arguments of this tool, priority and tags/);
    assert.match(said, /stops after the name tags, with no value/);
    assert.match(said, /title is missing, and the call carried body, follows, from and options/);
    assert.equal(((await h.stored()) as { cards: Card[] }).cards.length, before, 'the refused call posted nothing');
  });

  it('posts the combined shape: a widget body, six options, tags and a card it follows', async () => {
    const res = await mcp.callTool({
      name: 'card_post',
      arguments: {
        id: 'cc-combined',
        title: 'Request review on the dashboard?',
        text: 'The dashboard is ready.',
        body: 'root = Card([req])\nreq = widget mermaid {"source": "flowchart TD\\n  A --> B"}',
        options: Array.from({ length: 6 }, (_, i) => ({ label: `Option ${i + 1}`, description: `What ${i + 1} does.`, ...(i === 0 ? { recommended: true } : {}) })),
        tags: { repo: 'acme/api', area: 'queue' },
        follows: '0123456789abcdef',
      },
    });
    assert.match(JSON.stringify(res.content), /Posted card cc-combined/);
    const card = ((await h.stored()) as { cards: Card[] }).cards.find((c) => c.id === 'cc-combined');
    assert.equal(card?.options?.length, 6);
    assert.deepEqual(card?.tags, { repo: 'acme/api', area: 'queue' });
    assert.equal(card?.follows, '0123456789abcdef');
  });

  it('refuses the inbox\'s priority key as a default tag, so no session can post a level beside the card\'s own', async () => {
    // First's session carried a default of `priority=P4`, and every card it posted at soon or later stored P4 beside the
    // level. The key belongs to the inbox now, and the caller hears why instead of silently losing it.
    const set = await mcp.callTool({ name: 'card_tags', arguments: { tags: { repo: 'acme/api', priority: 'P4' } } });
    assert.equal(set.isError, true, JSON.stringify(set.content));
    assert.match((set.content as { text: string }[]).map((c) => c.text).join('\n'), /priority tag belongs to the inbox/);
    const repo = await mcp.callTool({ name: 'card_tags', arguments: { tags: { repo: 'acme/api' } } });
    assert.match((repo.content as { text: string }[]).map((c) => c.text).join('\n'), /repo: acme\/api \(from card_tags\)/);
    const posted = await mcp.callTool({ name: 'card_post', arguments: { id: 'cc-later', title: 'Migrate the queue later?', text: 'No tags of mine.', priority: 'later' } });
    assert.match(JSON.stringify(posted.content), /It took the default tags repo\./);
    const card = ((await h.stored()) as { cards: Card[] }).cards.find((c) => c.id === 'cc-later');
    assert.equal(card?.priority, 'later');
    assert.deepEqual(card?.tags, { repo: 'acme/api' }, 'the level is the card\'s own, and no tag repeats it');
  });

  it('reports the handle an identity plugin gave the session, so a card does not name the checkout every session shares', async () => {
    // The identity plugin's SessionStart hook writes the handle under the home the channel runs in, and Claude Code names
    // the session after the last part of its working directory: every session in a `main` checkout is called `main-9c`.
    const handles = path.join(h.home, '.claude', 'handles');
    fs.mkdirSync(handles, { recursive: true });
    fs.writeFileSync(path.join(handles, SESSION), 'cc-keen-serval-92\n');
    await mcp.callTool({ name: 'card_post', arguments: { id: 'cc-handle', title: 'Which release tag?', text: 'A card.' } });
    const card = ((await h.stored()) as { cards: Card[] }).cards.find((c) => c.id === 'cc-handle');
    assert.equal(card?.origin?.handle, 'cc-keen-serval-92');
  });

  it('ends the stretch of inactivity when the person sends the session a card, since that turn may post one back', async () => {
    // The Stop hook keeps the stretch in a file, and the channel times its asks for a card from it.
    const asks = path.join(h.home, 'claude', `${SESSION}.card-ask`);
    fs.mkdirSync(path.dirname(asks), { recursive: true });
    fs.writeFileSync(asks, JSON.stringify({ since: Date.now(), asks: 3 }));
    const res = await h.owner('POST', '/v1/send', { agent: `claude:${SESSION}`, text: 'Post the deploy card before you carry on.' });
    assert.equal(res.status, 201);
    const note = await until(() => notes.find((n) => n.content.includes('sent this session a card')));
    // The note asks for a reply card, which is the card the reset budget lets this session post.
    assert.match(note.content, /Post the deploy card before you carry on\./);
    assert.equal(fs.existsSync(asks), false, 'a sent card starts a turn, as an answer does, so the stretch ends');
  });

  it('closes its own card', async () => {
    await mcp.callTool({ name: 'card_post', arguments: { id: 'cc-2', title: 'Still needed?', text: 'A card.' } });
    await mcp.callTool({ name: 'card_close', arguments: { card_id: 'cc-2', kind: 'self-answered', outcome: 'Found it in the README.' } });
    const s = (await h.stored()) as { states: Record<string, string> };
    assert.equal(s.states['cc-2'], 'closed');
  });

  it('pushes a card the person sent this session, and acknowledges it once the transcript shows it', async () => {
    const res = await h.owner('POST', '/v1/send', { agent: `claude:${SESSION}`, text: 'Please rebase on main.' });
    assert.equal(res.status, 201);
    const { id } = (await res.json()) as { id: string };
    const note = await until(() => notes.find((n) => n.meta.card_id === id));
    assert.match(note.content, /The person sent this session a card/);
    // Only the session's acknowledgment stops the inbox sending the card to each new connection, and the channel
    // acknowledges once the model has the card, which the transcript shows, not when the push returns.
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(h.server.inbox.sent(id)?.readAt, null);
    const transcript = path.join(h.home, '.claude', 'projects', '-repo', `${SESSION}.jsonl`);
    fs.appendFileSync(transcript, `${JSON.stringify({ type: 'user', receipt: note.meta.receipt })}\n`);
    await until(() => h.server.inbox.sent(id)?.readAt ?? undefined);
  });

  it('pushes the notice of a card reassigned to this session, and acknowledges it once the transcript shows it', async () => {
    // A child session on this machine posted the card with the same agent token, then retired.
    const posted = await h.postAsAgent({ id: 'cc-moved', agent: 'claude:retired-child', title: 'Which schema?' });
    assert.equal(posted.status, 201);
    const moved = await h.owner('POST', '/v1/cards/cc-moved/reassign', { to: `claude:${SESSION}`, why: 'fix-login retired' });
    assert.equal(moved.status, 200);
    const note = await until(() => notes.find((n) => n.meta.card_id === 'cc-moved'));
    assert.match(note.content, /was reassigned to you because fix-login retired/);
    // Only the session's acknowledgment stops the inbox sending the notice to each new connection, and the channel
    // acknowledges once the model has the notice, which the transcript shows, not when the push returns.
    const entry = async () => (await h.card('cc-moved'))?.reassignedFrom?.at(-1);
    assert.equal((await entry())?.noticeReadAt, undefined);
    const transcript = path.join(h.home, '.claude', 'projects', '-repo', `${SESSION}.jsonl`);
    fs.appendFileSync(transcript, `${JSON.stringify({ type: 'user', receipt: note.meta.receipt })}\n`);
    await until(async () => (await entry())?.noticeReadAt);
    await mcp.callTool({ name: 'card_close', arguments: { card_id: 'cc-moved', kind: 'retracted', outcome: 'test over' } });
  });

  it('gives each Bash command the secret through the hooks, once per token, masks it in the output, and writes no file', async () => {
    const res = await mcp.callTool({ name: 'card_post', arguments: { id: 'cc-key', title: 'Need the demo key', text: 'To set the CI secret.', body: 'root = Card([key])\nkey = widget secret {"name": "DEMO_API_KEY"}' } });
    assert.match(JSON.stringify(res.content), /Posted card cc-key\..*each command you run gets each secret as a variable of its name/);
    const id = 'cc-key';
    const card = ((await h.stored()) as { cards: Card[] }).cards.find((c) => c.id === id);
    assert.deepEqual(card?.secrets, ['DEMO_API_KEY']);
    // Claude Code runs the plugin's PostToolUse hooks after the card_post, and secret-post's call is what tells the
    // channel that this session's hooks run: the answer says commands get the value only after one has called in.
    assert.equal((await runHook(h, 'secret-post', { session_id: SESSION, tool_name: 'mcp__your-attention__card_post', tool_input: { id }, tool_response: { content: res.content } }, { env: { XDG_RUNTIME_DIR: RUNTIME } })).out, '');
    const publicKey = JSON.parse(JSON.parse(/SecretInput\("DEMO_API_KEY", ("(?:[^"\\]|\\.)*")\)/.exec(card!.body!)![1]!)) as JsonWebKey;
    await h.owner('POST', `/v1/cards/${id}/answer`, { version: 1, values: { DEMO_API_KEY: await seal(publicKey, 'demo-value-not-real') } });
    const note = await until(() => notes.find((n) => n.meta.card_id === id));
    assert.doesNotMatch(note.content, /demo-value-not-real/);
    assert.match(note.content, /DEMO_API_KEY: \(sealed\)/);
    // Windows serves no Unix socket its commands can read, so the session has no carrier there and the answer says so,
    // rather than promising a variable that no command gets.
    if (process.platform === 'win32') {
      assert.match(note.content, /No command in this session gets it: this session has no carrier for a granted value/);
      assert.doesNotMatch(note.content, /Every command you run from now/);
      return;
    }
    assert.match(note.content, /DEMO_API_KEY is available to this session until .* \(case [0-9a-f]+\)\. Every command you run from now gets it as \$DEMO_API_KEY/);

    const env = { XDG_RUNTIME_DIR: RUNTIME };
    const socketDir = path.join(RUNTIME, `your-attention-${process.getuid!()}`);
    assert.equal(fs.statSync(socketDir).mode & 0o777, 0o700);
    for (const f of fs.readdirSync(socketDir)) assert.equal(fs.statSync(path.join(socketDir, f)).mode & 0o777, 0o600);

    const input = { command: 'cd / && printf "%s|%s" "$DEMO_API_KEY" "${#DEMO_API_KEY}"', description: 'Print the key', timeout: 60000 };
    const pre = await runHook(h, 'secret-pre', { session_id: SESSION, tool_name: 'Bash', tool_input: input }, { env });
    const rewritten = (JSON.parse(pre.out) as { hookSpecificOutput: { hookEventName: string; updatedInput: typeof input } }).hookSpecificOutput;
    assert.equal(rewritten.hookEventName, 'PreToolUse');
    assert.equal(rewritten.updatedInput.description, 'Print the key', 'updatedInput replaces the whole input, so the other fields go back');
    assert.doesNotMatch(rewritten.updatedInput.command, /demo-value-not-real/, 'the value is never in argv');
    const run = spawnSync('bash', ['-c', rewritten.updatedInput.command], { encoding: 'utf8' });
    // The command saw the value, 19 characters, and its output passed through the masker before anyone read it.
    assert.equal(run.stdout, '[secret DEMO_API_KEY]|19', run.stderr);
    const again = spawnSync('bash', ['-c', rewritten.updatedInput.command], { encoding: 'utf8' });
    assert.equal(again.stdout, '', 'a token works once, so the command never ran');
    // The rewritten command reports the failure as text and ends with status 0, so secret-post still runs on it.
    assert.equal(again.status, 0);
    assert.match(again.stderr, /did not reach the command: this token is unknown, used or expired\nExit code 1\n$/);

    const post = await runHook(h, 'secret-post', { session_id: SESSION, tool_name: 'Bash', tool_input: rewritten.updatedInput, tool_response: { stdout: 'demo-value-not-real|19', stderr: '', interrupted: false, isImage: false } }, { env });
    const masked = (JSON.parse(post.out) as { hookSpecificOutput: { hookEventName: string; updatedToolOutput: { stdout: string; isImage: boolean } } }).hookSpecificOutput;
    assert.equal(masked.hookEventName, 'PostToolUse');
    assert.deepEqual(masked.updatedToolOutput, { stdout: '[secret DEMO_API_KEY]|19', stderr: '', interrupted: false, isImage: false });

    const elsewhere = await runHook(h, 'secret-pre', { session_id: 'another-session', tool_name: 'Bash', tool_input: input }, { env });
    assert.equal(elsewhere.out, '', 'a session with no channel socket runs its command as written');
    for (const dir of [h.home, RUNTIME]) assert.deepEqual(filesHolding(dir, 'demo-value-not-real'), [], `no file under ${dir} holds the value`);
  });

  it('refuses a Bash command that reads a secret before the person answers, and names the card', { skip: process.platform === 'win32' ? 'the session\'s commands read a Unix socket, which Windows does not serve' : false }, async () => {
    const body = 'root = Card([key])\nkey = widget secret {"name": "GUARDED_TOKEN", "purpose": "the release deploy"}';
    const posted = await mcp.callTool({ name: 'card_post', arguments: { id: 'cc-guard', title: 'Deploy token', text: 'For the release deploy.', body } });
    assert.match(JSON.stringify(posted.content), /Posted card cc-guard/);
    const env = { XDG_RUNTIME_DIR: RUNTIME };
    // Posting the card opens the socket the hook asks, so the very first command that reads the name is refused.
    const pre = await runHook(h, 'secret-pre', { session_id: SESSION, tool_name: 'Bash', tool_input: { command: 'printf %s "$GUARDED_TOKEN"' } }, { env });
    const verdict = (JSON.parse(pre.out) as { hookSpecificOutput: { permissionDecision?: string; permissionDecisionReason?: string } }).hookSpecificOutput;
    assert.equal(verdict.permissionDecision, 'deny');
    assert.match(verdict.permissionDecisionReason ?? '', /GUARDED_TOKEN, waiting on card cc-guard for the release deploy/);
    // A command that reads no secret runs as written.
    const plain = await runHook(h, 'secret-pre', { session_id: SESSION, tool_name: 'Bash', tool_input: { command: 'echo fine' } }, { env });
    assert.doesNotMatch(plain.out, /permissionDecision/);
    // Once the person answers, the same command reads the value.
    const card = ((await h.stored()) as { cards: Card[] }).cards.find((c) => c.id === 'cc-guard');
    const publicKey = JSON.parse(JSON.parse(/SecretInput\("GUARDED_TOKEN", ("(?:[^"\\]|\\.)*")\)/.exec(card!.body!)![1]!)) as JsonWebKey;
    assert.equal((await h.owner('POST', '/v1/cards/cc-guard/answer', { version: 1, values: { GUARDED_TOKEN: await seal(publicKey, 'guarded-value-not-real') } })).status, 200);
    await until(() => notes.find((n) => n.meta.card_id === 'cc-guard'));
    const second = await runHook(h, 'secret-pre', { session_id: SESSION, tool_name: 'Bash', tool_input: { command: 'printf %s "$GUARDED_TOKEN"' } }, { env });
    assert.match((JSON.parse(second.out) as { hookSpecificOutput: { updatedInput?: { command: string } } }).hookSpecificOutput.updatedInput?.command ?? '', /^eval "\$\(/);
  });

  it('refuses a secret sealed after the agent closed the card, so the person is never told a key arrived', async () => {
    const posted = await mcp.callTool({ name: 'card_post', arguments: { id: 'cc-late-key', title: 'Need the demo key', text: 'To set the CI secret.', body: 'root = Card([key])\nkey = widget secret {"name": "LATE_API_KEY"}' } });
    assert.match(JSON.stringify(posted.content), /Posted card cc-late-key/);
    // The agent finds the key another way and takes the card back before the person seals anything.
    await mcp.callTool({ name: 'card_close', arguments: { card_id: 'cc-late-key', kind: 'self-answered', outcome: 'The key is no longer needed.' } });
    assert.equal(((await h.stored()) as { states: Record<string, string> }).states['cc-late-key'], 'closed');
    const card = ((await h.stored()) as { cards: Card[] }).cards.find((c) => c.id === 'cc-late-key');
    const publicKey = JSON.parse(JSON.parse(/SecretInput\("LATE_API_KEY", ("(?:[^"\\]|\\.)*")\)/.exec(card!.body!)![1]!)) as JsonWebKey;
    const answer = await h.owner('POST', '/v1/cards/cc-late-key/answer', { version: 1, values: { LATE_API_KEY: await seal(publicKey, 'late-value-not-real') } });
    assert.equal(answer.status, 409);
    assert.match(((await answer.json()) as { error: string }).error, /this card is closed, so the inbox takes no value for this field/);
    // The session hears nothing, so nothing tells it or the person that a value arrived.
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(notes.find((n) => n.meta.card_id === 'cc-late-key'), undefined);
  });

  it('takes the session\'s secret socket back from another process of the session, so its command gets the value', { skip: process.platform === 'win32' ? 'the session\'s commands read a Unix socket, which Windows does not serve' : false }, async () => {
    // A grant in this process opens its socket, which is the path the session's Bash commands read.
    await sealThrough(mcp, 'cc-sock-1', 'FIRST_KEY', 'first-value-not-real');
    assert.match((await until(() => notes.find((n) => n.meta.card_id === 'cc-sock-1'))).content, /FIRST_KEY is available to this session/);
    // A resumed session in another terminal starts a second channel of the same session; its own grant takes the path.
    const other: string[] = [];
    const second = await secondChannel(other);
    try {
      await sealThrough(second, 'cc-sock-2', 'SECOND_KEY', 'second-value-not-real');
      // Its grant is the one that opened its socket on the session's path, so the commands would read its values now.
      assert.ok((await until(() => other.find((t) => /SECOND_KEY is available to this session/.test(t)))), 'the second channel serves the session');
      // This process's next grant takes the path back from the channel that holds none of its values, and its command
      // reads this process's value: the promise the event makes is the one the shell keeps.
      await sealThrough(mcp, 'cc-sock-3', 'THIRD_KEY', 'third-value-not-real');
      const note = await until(() => notes.find((n) => n.meta.card_id === 'cc-sock-3'));
      assert.match(note.content, /THIRD_KEY is available to this session/);
      assert.doesNotMatch(note.content, /could not open the socket/);
      const input = { command: 'printf "%s|%s" "$THIRD_KEY" "${#THIRD_KEY}"', description: 'Print the key', timeout: 60000 };
      const pre = await runHook(h, 'secret-pre', { session_id: SESSION, tool_name: 'Bash', tool_input: input }, { env: { XDG_RUNTIME_DIR: RUNTIME } });
      const rewritten = (JSON.parse(pre.out) as { hookSpecificOutput: { updatedInput: typeof input } }).hookSpecificOutput;
      const run = spawnSync('bash', ['-c', rewritten.updatedInput.command], { encoding: 'utf8' });
      assert.equal(run.stdout, `[secret THIRD_KEY]|${'third-value-not-real'.length}`, run.stderr);
    } finally {
      await second.close();
    }
  });

  it('saves a pasted image to a private file and names its path in the event', async () => {
    await mcp.callTool({ name: 'card_post', arguments: { id: 'cc-img', title: 'Which layout?', text: 'A card.' } });
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    await h.owner('POST', '/v1/cards/cc-img/answer', { values: {}, comment: 'like this', images: [{ src: png, name: 'mock.png', field: 'comment' }] });
    const note = await until(() => notes.find((n) => n.meta.card_id === 'cc-img'));
    const file = /Image pasted in comment: (\S+)/.exec(note.content)?.[1];
    assert.ok(file, note.content);
    assert.equal(fs.readFileSync(file).length, 70);
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  });

  it('answers a call to the removed card_ask_secret with the widget that replaces it', async () => {
    const res = await mcp.callTool({ name: 'card_ask_secret', arguments: { name: 'K', title: 'Key?' } });
    assert.match(JSON.stringify(res.content), /card_ask_secret was removed.*widget secret/);
  });

  it('searches earlier answers', async () => {
    const res = await mcp.callTool({ name: 'card_search', arguments: { query: 'agreed' } });
    assert.match(JSON.stringify(res.content), /cc-1/);
  });

  it('lists cards by a filter, with each result carrying its state, tags, agent and times', async () => {
    await mcp.callTool({ name: 'card_post', arguments: { id: 'cc-filter-open', title: 'Still waiting?', text: 'A card.', tags: { repo: 'search-test' } } });
    await mcp.callTool({ name: 'card_post', arguments: { id: 'cc-filter-done', title: 'Settled?', text: 'A card.', tags: { repo: 'search-test' } } });
    await h.owner('POST', '/v1/cards/cc-filter-done/answer', { values: {} });
    type Row = { id: string; state: string; tags: Record<string, string>; agent: string; posted: string; updated: string };
    const reply = async (args: Record<string, unknown>): Promise<{ results: Row[]; next_cursor?: string }> => {
      const res = await mcp.callTool({ name: 'card_search', arguments: args });
      return JSON.parse((res.content as { type: string; text: string }[])[0]?.text ?? '{}') as { results: Row[] };
    };
    const open = await reply({ state: 'open', tags: ['repo=search-test'] });
    assert.deepEqual(open.results.map((r) => r.id), ['cc-filter-open']);
    assert.equal(open.results[0]?.state, 'open');
    assert.deepEqual(open.results[0]?.tags, { repo: 'search-test' });
    assert.equal(open.results[0]?.agent, `claude:${SESSION}`);
    assert.ok(open.results[0]?.posted && open.results[0]?.updated, 'each result says when the card was posted and last changed');
    // A filter lifts the tool's default of answered cards, so no query and no state lists both.
    const both = await reply({ tags: ['repo=search-test'] });
    const states = Object.fromEntries(both.results.map((r) => [r.id, r.state]));
    assert.equal(states['cc-filter-open'], 'open');
    assert.ok(['answered', 'delivered', 'read'].includes(states['cc-filter-done'] ?? ''), `the answered card comes back too, and reads as ${states['cc-filter-done']}`);
  });
});

describe('the batch of card model tools', () => {
  it('posts a card with a local file, patches it, labels it, and saves a template', async () => {
    const file = path.join(h.home, 'plan.md');
    fs.writeFileSync(file, '# Plan\n\n- ship the bridge');
    const res = await mcp.callTool({ name: 'card_post', arguments: { id: 'cc-files', title: 'Read the plan', text: 'Draft one', attachments: [{ path: file }] } });
    assert.match(JSON.stringify(res.content), /Posted card cc-files/);
    const s = (await h.stored()) as { cards: Card[] };
    const card = s.cards.find((c) => c.id === 'cc-files');
    assert.equal(card?.attachments?.[0]?.name, 'plan.md');
    assert.equal(card?.attachments?.[0]?.type, 'text/markdown');
    const bytes = await (await h.owner('GET', `/v1/attachments/${card!.attachments![0]!.id}`)).text();
    assert.equal(bytes, '# Plan\n\n- ship the bridge');
    assert.match(JSON.stringify((await mcp.callTool({ name: 'card_patch', arguments: { card_id: 'cc-files', edits: [{ old: 'one', new: 'two' }] } })).content), /version 2/);
    await mcp.callTool({ name: 'card_status', arguments: { card_id: 'cc-files', status: 'drafting' } });
    assert.match(JSON.stringify((await mcp.callTool({ name: 'card_template_save', arguments: { name: 'plan', source: 'root = Card([TextContent({{x}})])' } })).content), /version 1/);
    assert.match(JSON.stringify((await mcp.callTool({ name: 'card_guidance', arguments: {} })).content), new RegExp(`version ${DEFAULT_GUIDANCE_VERSION}`));
    assert.match(JSON.stringify((await mcp.callTool({ name: 'card_widget_save', arguments: { name: 'pr', source: 'root = Card([head])\nhead = CardHeader({{title}}, {{repo}})' } })).content), /widget pr version 1/);
    // The page names the agent that saved each version, so a bad one has a session to ask.
    const saved = await h.owner('GET', '/v1/templates/plan');
    assert.equal(((await saved.json()) as { versions: { agent?: string }[] }).versions[0]!.agent, `claude:${SESSION}`);
    assert.equal(((await (await h.owner('GET', '/v1/widgets/pr')).json()) as { versions: { agent?: string }[] }).versions[0]!.agent, `claude:${SESSION}`);
    await mcp.callTool({ name: 'card_post', arguments: { id: 'cc-widget', title: 'Merge it?', body: 'root = Card([one])\none = widget pr {"title": "Add stop", "repo": "your-attention"}' } });
    const placed = ((await h.stored()) as { cards: Card[] }).cards.find((c) => c.id === 'cc-widget');
    assert.match(placed?.body ?? '', /one_head = CardHeader\("Add stop", "your-attention"\)/);
    const after = ((await h.stored()) as { cards: Card[] }).cards.find((c) => c.id === 'cc-files');
    assert.equal(after?.text, 'Draft two');
    assert.equal(after?.status, 'drafting');
  });

  it('tells the session about guidance the person approved', async () => {
    const first = DEFAULT_GUIDANCE.split('\n')[0]!;
    const proposed = await mcp.callTool({ name: 'card_guidance', arguments: { edits: [{ old: first, new: `${first}\nAttach a screenshot to every UI card.` }], message: 'Adds the screenshot rule.' } });
    const id = /card (\S+)\./.exec(JSON.stringify(proposed.content))?.[1];
    await h.owner('POST', `/v1/cards/${id}/answer`, { values: { choice: 'approve', wake: true } });
    const note = await until(() => notes.find((n) => n.content.includes('Attach a screenshot')));
    // One past the default text's own version, which is the version this approval replaces.
    assert.match(note.content, new RegExp(`version ${DEFAULT_GUIDANCE_VERSION + 1}`));
  });

  it('queues guidance the person approved without waking anyone, and carries it with the next answer', async () => {
    const before = DEFAULT_GUIDANCE_VERSION + 1;
    // Another agent proposes it, so the answer to the proposal is not the message this session hears.
    const proposed = await h.owner('POST', '/v1/guidance', { edits: [{ old: 'Attach a screenshot to every UI card.', new: 'Attach a screenshot to every UI card.\nName the tradeoff in every recommendation.' }], message: 'Adds the tradeoff rule.', agent: 'someone-else' });
    const { id } = (await proposed.json()) as { id: string };
    const seen = notes.length;
    // No wake: the person ticked nothing, and a session of this agent is connected and idle.
    assert.equal((await h.owner('POST', `/v1/cards/${id}/answer`, { values: { choice: 'approve', agents: [`claude:${SESSION}`] } })).status, 200);
    await new Promise((r) => setTimeout(r, 600));
    assert.deepEqual(notes.slice(seen).map((n) => n.content.slice(0, 200)), [], 'a low update pushes nothing into an idle session');
    // The next normal notification carries it, in the same message.
    await mcp.callTool({ name: 'card_post', arguments: { id: 'cc-bundle', title: 'Bundle it?', options: ['Yes', 'No'], recommendation: 'Yes.' } });
    await h.owner('POST', '/v1/cards/cc-bundle/answer', { values: { choice: 'o1' } });
    const note = await until(() => notes.find((n) => n.meta.card_id === 'cc-bundle'));
    assert.match(note.content, /choice: Yes/);
    assert.match(note.content, new RegExp(`approved new card guidance, version ${before + 1}`));
    assert.match(note.content, /Name the tradeoff in every recommendation\./);
    assert.equal(notes.filter((n) => n.content.includes('Name the tradeoff')).length, 1, 'one message carries both');
  });
});
