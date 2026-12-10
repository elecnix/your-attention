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

/** How far above a socket its guard may sit. */
const GUARD_LINES = 12;

/** The lines of each socket in `text` whose guard does not sit in the lines just above it, in the function that makes
 * it, with no other socket between. */
function unguardedSockets(text: string): number[] {
  const lines = text.split('\n');
  return calls(text, /new WebSocket\(/g).map((c) => c.line).filter((line) => {
    const above = lines.slice(Math.max(0, line - 1 - GUARD_LINES), line).join('\n');
    const socket = above.lastIndexOf('new WebSocket(');
    const guard = above.lastIndexOf('openIfLocked(', socket);
    if (guard < 0) return true;
    const between = above.slice(guard, socket);
    if (between.includes('new WebSocket(')) return true;
    // The block that holds the guard must still be open at the socket: a brace that closes it ends that function.
    let depth = 0;
    for (const ch of between) {
      if (ch === '{') depth++;
      else if (ch === '}' && --depth < 0) return true;
    }
    return false;
  });
}

const clients = sources('src').filter((f) => !NOT_A_CLIENT.some((p) => f.startsWith(p)) && !PROXIES.includes(f));

/** Each place in the client sources where `find` reports a line, as `file:line`. */
const across = (find: (text: string) => number[]): string[] =>
  clients.flatMap((f) => find(fs.readFileSync(path.join(ROOT, f), 'utf8')).map((line) => `${f}:${line}`));

/** The lines of each bare `fetch(` in `text`, not `opener.fetch(`, that sends a token. */
const bareCalls = (text: string): number[] =>
  calls(text, /(?<![.\w])fetch\(/g).filter((c) => /authorization|Bearer/.test(c.call)).map((c) => c.line);

test('every call that signs in to the inbox goes through the opener, so a locked inbox opens', () => {
  assert.deepEqual(across(bareCalls), [], 'call the inbox with inboxFetch, or with an InboxOpener, which opens a sealed inbox on 428');
});

test('every socket a client opens to the inbox first opens a locked inbox, since its upgrade gets 428', () => {
  assert.deepEqual(across(unguardedSockets), [], 'call InboxOpener.openIfLocked before the socket connects');
});

test('the check finds a bare call, so an empty list above means something', () => {
  const sample = "const r = await fetch(`${url}/v1/state`, {\n  headers: { authorization: `Bearer ${t}` },\n});\nawait this.opener.fetch(url, '/v1/x', { headers: { authorization: 'b' } });";
  assert.deepEqual(bareCalls(sample), [1]);
});

test('the socket check refuses a guard far above, or one that an earlier socket already used', () => {
  const far = `await opener.openIfLocked(url);\n${'x();\n'.repeat(GUARD_LINES + 1)}const ws = new WebSocket(u);`;
  const near = 'await opener.openIfLocked(url);\nconst ws = new WebSocket(u);';
  const second = 'await opener.openIfLocked(url);\nconst a = new WebSocket(u);\nconst b = new WebSocket(v);';
  assert.deepEqual(unguardedSockets(far), [GUARD_LINES + 3]);
  assert.deepEqual(unguardedSockets(near), []);
  assert.deepEqual(unguardedSockets(second), [3]);
  // A guard that ends one function does not guard a socket in the next one.
  const nextFunction = 'function a() {\n  await opener.openIfLocked(url);\n}\nfunction b() {\n  const ws = new WebSocket(u);\n}';
  assert.deepEqual(unguardedSockets(nextFunction), [5]);
  const nested = 'async function c() {\n  await opener.openIfLocked(url);\n  return new Promise(() => {\n    const ws = new WebSocket(u);\n  });\n}';
  assert.deepEqual(unguardedSockets(nested), []);
});
