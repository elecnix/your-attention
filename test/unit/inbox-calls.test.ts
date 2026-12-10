// Every client calls the inbox through the one function that opens a sealed inbox (#513, criterion 2). A call that
// signs in and reaches the inbox with a bare fetch would meet a 428 from a locked inbox and fail, so a new one fails
// here instead, with the place it is. The source is read, not run, so the check covers code no test exercises.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const ROOT = path.resolve(import.meta.dirname, '..', '..');

/** The code that is not a client of an inbox: the inbox itself, the hosted build, and the opener. */
const NOT_A_CLIENT = ['src/core/', 'src/cloudflare/', 'src/node/server.ts', 'src/inbox-key.ts'];
/** A proxy forwards a client's request as it came, so the client behind it meets the 428 and opens the inbox with its
 * own key. A proxy holds no key, by design. */
const PROXIES = ['src/node/links.ts'];

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const rel = path.posix.join(dir, e.name);
    if (e.isDirectory()) out.push(...sources(rel));
    else if (e.name.endsWith('.ts')) out.push(rel);
  }
  return out;
}

/** Each `fetch(` call in `text`, from the name to its closing parenthesis, with the line it starts on. */
function calls(text: string, name: RegExp): { line: number; call: string }[] {
  const found: { line: number; call: string }[] = [];
  for (const m of text.matchAll(name)) {
    let depth = 0;
    let end = m.index + m[0].length - 1;
    for (; end < text.length; end++) {
      const c = text[end];
      if (c === '(') depth++;
      else if (c === ')' && --depth === 0) break;
    }
    found.push({ line: text.slice(0, m.index).split('\n').length, call: text.slice(m.index, end + 1) });
  }
  return found;
}

const clients = sources('src').filter((f) => !NOT_A_CLIENT.some((p) => f.startsWith(p)) && !PROXIES.includes(f));

test('every call that signs in to the inbox goes through the opener, so a locked inbox opens', () => {
  const bare: string[] = [];
  for (const f of clients) {
    const text = fs.readFileSync(path.join(ROOT, f), 'utf8');
    // A bare `fetch(`, not `opener.fetch(` or `this.opener.fetch(`.
    for (const { line, call } of calls(text, /(?<![.\w])fetch\(/g)) {
      if (/authorization|Bearer/.test(call)) bare.push(`${f}:${line}`);
    }
  }
  assert.deepEqual(bare, [], 'call the inbox with inboxFetch, or with an InboxOpener, which opens a sealed inbox on 428');
});

test('every socket a client opens to the inbox first opens a locked inbox, since its upgrade gets 428', () => {
  const unguarded: string[] = [];
  for (const f of clients) {
    const text = fs.readFileSync(path.join(ROOT, f), 'utf8');
    for (const { line } of calls(text, /new WebSocket\(/g)) {
      // The guard comes earlier in the same file: the stream loop that calls the socket, before every transport, or
      // the terminal client's connect.
      const before = text.split('\n').slice(0, line).join('\n');
      if (!/openIfLocked\(/.test(before)) unguarded.push(`${f}:${line}`);
    }
  }
  assert.deepEqual(unguarded, [], 'call InboxOpener.openIfLocked before the socket connects');
});

test('the check finds a bare call, so an empty list above means something', () => {
  const sample = "const r = await fetch(`${url}/v1/state`, {\n  headers: { authorization: `Bearer ${t}` },\n});\nawait this.opener.fetch(url, '/v1/x', { headers: { authorization: 'b' } });";
  const hits = calls(sample, /(?<![.\w])fetch\(/g).filter((c) => /authorization/.test(c.call));
  assert.deepEqual(hits.map((h) => h.line), [1]);
});
