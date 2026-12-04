// A stand-in for the harness session a spawner resumes: it waits for the test's go file, then connects to the inbox as
// `claude:<session>` and writes each answer it receives as one line of JSON. The reference spawner starts it through the
// stand-in tmux of spawner-start.test.ts, as it would start `claude --resume <session>`.
import fs from 'node:fs';
import { Client } from '../../src/client.ts';

const [session, dir] = process.argv.slice(2);
if (!session || !dir) throw new Error('usage: spawned-session-fixture.ts <session> <dir>');
fs.writeFileSync(`${dir}/session.pid`, String(process.pid));
while (!fs.existsSync(`${dir}/go`)) await new Promise((r) => setTimeout(r, 50));
const client = new Client({ url: process.env['YOUR_ATTENTION_URL'] ?? '', token: process.env['YOUR_ATTENTION_TOKEN'] ?? '' });
const stop = new AbortController();
process.on('SIGTERM', () => { stop.abort(); process.exit(0); });
await client.stream(`claude:${session}`, async (ev) => {
  if (ev.type !== 'answer') return;
  fs.appendFileSync(`${dir}/answers.jsonl`, `${JSON.stringify({ card: ev.card.id, comment: ev.answer.comment, version: ev.answer.version })}\n`);
  await client.ack(ev.card.id);
}, stop.signal, 'auto', { origin: { harness: 'claude', session, host: 'hawthorne' } });
