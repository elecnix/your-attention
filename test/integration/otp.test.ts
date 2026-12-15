// A one-time code end to end on a real `your-attention serve`: the owner enrolls the RFC 6238 test key through the CLI,
// a session posts an otp card with card_post, the owner approves it, the session redeems the ticket with card_otp, and
// a command gets the code in its environment. Then the code is looked for in everything the inbox printed, every file
// under its home, and every row that touches a one-time code, each time as a value of its own: a millisecond time or an
// id holds six digits only inside a longer run, so a leak is what this finds and chance is not.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, it } from 'node:test';
import { Client, describeAnswer } from '../../src/client.ts';
import { base32Encode, totp, verifyTotp, type OtpApproval } from '../../src/core/otp.ts';
import type { AgentEvent } from '../../src/core/types.ts';
import { runTool } from '../../src/integrations/run-tool.ts';
import { SecretRequests } from '../../src/integrations/secrets.ts';
import { filesHolding, filesHoldingAlone, standsAlone } from '../files-holding.ts';
import { runCli, runCliWithInput, serveForTest, until, type CliServer } from './harness.ts';

// The RFC 6238 test key for SHA-1, not anyone's authenticator key.
const KEY = new TextEncoder().encode('12345678901234567890');
const KEY_TEXT = base32Encode(KEY);
const SESSION = 'otp-it-session';
const output: string[] = [];
let s: CliServer;

before(async () => { s = await serveForTest('ya-otp-', undefined, { output }); });
// An inbox that never started leaves nothing to close, and its own error is the one to report.
after(async () => { await (s as CliServer | undefined)?.close(); });

/** Run the CLI in this inbox's home, with lines on its standard input, as a pipe answers the hidden questions. */
const cliWithInput = (input: string, ...args: string[]) => runCliWithInput(s.env, input, ...args);

/** The collections a one-time code touches, and the only rows a leak could put the code in. */
const OTP_COLLECTIONS = ['cards', 'answers', 'otptickets', 'otpkeys', 'otpsealed'] as const;

/** Every row of those collections as the JSON the inbox stored, with the collection and id that hold it. Opens the
 * database read-only, so the check reads the rows through the write-ahead log and changes nothing. */
const otpRows = (): { where: string; value: string }[] => {
  const db = new DatabaseSync(path.join(s.env['YOUR_ATTENTION_HOME']!, 'inbox.sqlite'), { readOnly: true, timeout: 5000 });
  try {
    const rows = db.prepare(`SELECT collection, id, value FROM docs WHERE collection IN (${OTP_COLLECTIONS.map((c) => `'${c}'`).join(', ')}) ORDER BY collection, id`).all() as { collection: string; id: string; value: string }[];
    return rows.map((r) => ({ where: `${r.collection}/${r.id}`, value: r.value }));
  } finally {
    db.close();
  }
};

describe('a one-time code on your own inbox', () => {
  it('names itself your own in GET /v1/info, with the key list mode a client reads before it enrolls', async () => {
    const info = (await (await fetch(`${s.url}/v1/info`)).json()) as { kind?: unknown };
    assert.equal(info.kind, 'own');
    const keys = (await (await fetch(`${s.url}/v1/otp/keys`, { headers: { authorization: `Bearer ${s.read('owner-token')}` } })).json()) as { mode?: unknown };
    assert.equal(keys.mode, 'file');
  });

  it('enrolls a key from a pipe, gives an approved session a fresh code in its commands, and the digits appear nowhere else', async () => {
    const cliOut: string[] = [];
    // A wrong code is refused, and nothing is stored.
    const now = await totp(KEY, Date.now());
    const refused = await cliWithInput(`${KEY_TEXT}\n${now === '000000' ? '000001' : '000000'}\n`, 'otp', 'enroll', 'npm', '--allow', SESSION);
    assert.notEqual(refused.code, 0);
    assert.match(refused.stderr, /does not match the key/);
    const enrolled = await cliWithInput(`${KEY_TEXT}\n${await totp(KEY, Date.now())}\n`, 'otp', 'enroll', 'npm', '--allow', SESSION);
    assert.equal(enrolled.code, 0, enrolled.stderr);
    assert.match(enrolled.stdout, /Enrolled npm\. The inbox checked your code against it\. Sessions that may ask for it: otp-it-session\./);
    cliOut.push(refused.stdout, refused.stderr, enrolled.stdout, enrolled.stderr);
    const keyFile = path.join(s.env['YOUR_ATTENTION_HOME']!, 'otp-keys.json');
    if (process.platform !== 'win32') assert.equal(fs.statSync(keyFile).mode & 0o777, 0o600);

    const client = new Client({ url: s.url, token: s.read('agent-token') });
    const events: AgentEvent[] = [];
    const ctl = new AbortController();
    const ended = client.stream(SESSION, (e) => { events.push(e); }, ctl.signal);
    try {
      const secrets = new SecretRequests();
      const ctx = { inbox: client, secrets, agent: SESSION, origin: async () => undefined, arrival: 'later' };
      const body = `root = Card([npm])\nnpm = widget otp ${JSON.stringify({ name: 'NPM_OTP', key: 'npm', purpose: 'npm stage publish your-attention@1.4.0' })}`;
      const posted = await runTool(ctx, 'card_post', { id: 'otp-card', title: 'Publish 1.4.0 to npm?', body });
      assert.match(posted, /Posted card otp-card/);
      // A session the key does not list is refused, with the command that adds it.
      await assert.rejects(runTool({ ...ctx, agent: 'stray' }, 'card_post', { id: 'stray-card', title: 'Publish?', body }), /`your-attention otp allow npm stray`/);

      const owner = s.read('owner-token');
      const res = await s.call(owner, 'POST', '/v1/cards/otp-card/answer', { values: { NPM_OTP: 'approve' }, version: 1 });
      assert.equal(res.status, 200, await res.clone().text());
      const ev = await until(() => events.find((e): e is Extract<AgentEvent, { type: 'answer' }> => e.type === 'answer' && e.card.id === 'otp-card'));
      const said = describeAnswer(ev.card, ev.answer);
      const ticket = (ev.answer.values['NPM_OTP'] as OtpApproval).ticket;
      // A session that never received the answer, as after a restart, refuses before it spends the ticket.
      await assert.rejects(runTool({ ...ctx, secrets: new SecretRequests() }, 'card_otp', { ticket }), /has no key for ticket .* The ticket is not used/);
      // The harness hands each answer to the session first, as the channel and the pi extension do.
      const received = await secrets.receive(ev.card, ev.answer);
      const redeemed = await runTool(ctx, 'card_otp', { ticket });
      const code = secrets.env(SESSION)['NPM_OTP']!;
      assert.equal(await verifyTotp(KEY, code, Date.now()), true, 'the session holds a code that verifies now');
      // A command gets it in its environment, never in its arguments: npm reads a field named npm_config_otp the same way.
      const cmd = spawnSync(process.execPath, ['-e', 'if (/^\\d{6}$/.test(process.env.NPM_OTP ?? "")) console.log("got a code of six digits")'], { env: { ...process.env, ...secrets.env(SESSION) }, encoding: 'utf8' });
      assert.equal(cmd.stdout.trim(), 'got a code of six digits');
      // The ticket gives one code.
      await assert.rejects(runTool(ctx, 'card_otp', { ticket }), /was used at .* UTC: a ticket gives one code/);

      const list = await runCli(s.env, 'otp', 'list');
      assert.match(list.stdout, /Keys kept by your own inbox on.*otp-keys\.json, which only its user reads:\n  npm: enrolled .* UTC, last code issued .* UTC\. Sessions that may ask for it: otp-it-session\./);
      cliOut.push(list.stdout, list.stderr);
      const state = await (await s.call(owner, 'GET', '/v1/state')).text();
      const asAgent = await (await s.call(s.read('agent-token'), 'GET', '/v1/cards/otp-card')).text();
      const places: Record<string, string> = {
        'what serve printed': output.join(''),
        'what the CLI printed': cliOut.join('\n'),
        'the agent stream': JSON.stringify(events),
        'the answer text for the model': `${said}\n${received}`,
        'the card_otp result': redeemed,
        'the owner state': state,
        'the card as the agent reads it': asAgent,
      };
      for (const [where, text] of Object.entries(places)) assert.ok(!standsAlone(text, code), `the code appears in ${where}`);
      // A leak would put the code in a row that touches a one-time code, as the value of one field. Every stored row is
      // JSON, so this asks for the code as a whole value there, which a stored time or id cannot be.
      const rows = otpRows();
      assert.ok(rows.some((r) => r.where.startsWith('otptickets/')), 'the store holds the ticket the redemption updated');
      assert.ok(rows.some((r) => r.where === 'answers/otp-card'), 'the store holds the answer the person gave');
      for (const row of rows) assert.ok(!standsAlone(row.value, code), `the row ${row.where} holds the code`);
      assert.deepEqual(filesHoldingAlone(s.home, code), [], 'no file under the home holds the code as a value');
      // The key is in its own file and nowhere else: not in the database, nor in what anything printed.
      assert.deepEqual(filesHolding(s.home, KEY_TEXT), [keyFile]);
      for (const [where, text] of Object.entries(places)) assert.ok(!text.includes(KEY_TEXT), `the key appears in ${where}`);
    } finally {
      ctl.abort();
      await ended.catch(() => {});
    }
  });
});
