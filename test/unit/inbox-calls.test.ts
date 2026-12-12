// Every client calls the inbox through the one function that opens a sealed inbox (#513, criterion 2). A call that
// signs in and reaches the inbox with a bare fetch would meet a 428 from a locked inbox and fail, so a new one fails
// here instead, with the place it is. The source is read, not run, so the check covers code no test exercises.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const ROOT = path.resolve(import.meta.dirname, '..', '..');

/** The code that is not a client of an inbox: the inbox itself, the hosted build, and the opener. `src/inbox-key.ts`
 * also holds `pairWithInbox`, which is no client either: a pairing has no token or key yet, so it asks `POST /v1/pair`
 * and reads `GET /v1/pair/<id>` itself and waits for the inbox to be opened. */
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
function calls(text: string, name: RegExp): { line: number; call: string; start: number; end: number }[] {
  const found: { line: number; call: string; start: number; end: number }[] = [];
  for (const m of text.matchAll(name)) {
    let depth = 0;
    let end = m.index + m[0].length - 1;
    for (; end < text.length; end++) {
      const c = text[end];
      if (c === '(') depth++;
      else if (c === ')' && --depth === 0) break;
    }
    found.push({ line: text.slice(0, m.index).split('\n').length, call: text.slice(m.index, end + 1), start: m.index, end });
  }
  return found;
}

/** `text` with its comments blanked, line for line, so a comment that names a call is not the call. One pass reads
 * strings, template literals and escapes as it goes, so a `/*` or a `//` inside one of them starts no comment. With
 * `strings`, the text inside each string and template literal is blanked too, but not a template's `${}` code. */
function code(text: string, { strings = false }: { strings?: boolean } = {}): string {
  const out = text.split('');
  const blank = (from: number, to: number): void => {
    for (let k = from; k < to; k++) if (out[k] !== '\n') out[k] = ' ';
  };
  // Each open template literal, with the depth of braces its current `${` has reached.
  const templates: number[] = [];
  let i = 0;
  const quoted = (q: string): void => {
    const from = i + 1;
    for (i++; i < text.length && text[i] !== q && text[i] !== '\n'; i++) if (text[i] === '\\') i++;
    if (strings) blank(from, Math.min(i, text.length));
    i++;
  };
  const template = (): void => {
    const from = i;
    const close = (): void => { if (strings) blank(from, i); };
    for (; i < text.length; i++) {
      if (text[i] === '\\') { i++; continue; }
      if (text[i] === '`') { close(); templates.pop(); i++; return; }
      if (text[i] === '$' && text[i + 1] === '{') { close(); templates[templates.length - 1] = 1; i += 2; return; }
    }
    close();
  };
  // A `/` starts a regex literal where an expression can begin, and its quotes and backticks are not string delimiters.
  const regexCanStart = (): boolean => {
    const before = out.slice(0, i).join('').trimEnd();
    if (before === '') return true;
    const last = before[before.length - 1]!;
    if ('(,=:[!&|?{};'.includes(last)) return true;
    return /(?:^|\s)(?:return|typeof|case|of|in|new|delete|void|throw)$/.test(before);
  };
  const regexEnd = (from: number): number => {
    let inClass = false;
    for (let k = from + 1; k < text.length; k++) {
      const ch = text[k];
      if (ch === '\\') { k++; continue; }
      if (ch === '\n') return k;
      if (ch === '[') inClass = true;
      else if (ch === ']') inClass = false;
      else if (ch === '/' && !inClass) return k + 1;
    }
    return text.length;
  };
  while (i < text.length) {
    const c = text[i];
    const inExpression = templates.length > 0 && templates[templates.length - 1]! > 0;
    if (c === '\\') i += 2;
    else if (c === '/' && text[i + 1] === '/') { const end = text.indexOf('\n', i); blank(i, end < 0 ? text.length : end); i = end < 0 ? text.length : end; }
    else if (c === '/' && text[i + 1] === '*') { const end = text.indexOf('*/', i + 2); const stop = end < 0 ? text.length : end + 2; blank(i, stop); i = stop; }
    else if (c === '/' && regexCanStart()) { const stop = regexEnd(i); blank(i, stop); i = stop; }
    else if (c === "'" || c === '"') quoted(c);
    else if (c === '`') { templates.push(0); i++; template(); }
    else if (inExpression && c === '{') { templates[templates.length - 1]!++; i++; }
    else if (inExpression && c === '}') { i++; if (--templates[templates.length - 1]! === 0) template(); }
    else i++;
  }
  return out.join('');
}

/** How far above a socket its guard may sit. */
const GUARD_LINES = 12;

/** The starts of the blocks that enclose `at`, innermost first, or none for top-level code. */
function enclosingAt(text: string, at: number): number[] {
  const enclosing = (from: number): number => {
    let depth = 0;
    for (let i = from - 1; i >= 0; i--) {
      const ch = text[i];
      if (ch === '}') depth++;
      else if (ch === '{') { if (depth === 0) return i; depth--; }
    }
    return -1;
  };
  const chain: number[] = [];
  for (let b = enclosing(at); b >= 0; b = enclosing(b)) chain.push(b);
  return chain;
}

/** The lines of each socket in `text` whose guard does not sit in the lines just above it, in a block that still
 * encloses the socket, with no other socket between. */
function unguardedSockets(text: string): number[] {
  // The guard has to be code: neither a comment nor a string that names it counts.
  const bare = code(text, { strings: true });
  const starts: number[] = [0];
  for (let i = 0; i < bare.length; i++) if (bare[i] === '\n') starts.push(i + 1);
  return calls(bare, /new WebSocket\(/g).filter((c) => {
    const from = starts[Math.max(0, c.line - 1 - GUARD_LINES)] ?? 0;
    const socket = c.start;
    const at = bare.lastIndexOf('openIfLocked(', socket);
    if (at < from || at < 0) return true;
    const between = bare.slice(at, socket);
    if (between.includes('new WebSocket(')) return true;
    // The guard must sit in a block that still encloses the socket, so its line runs before the socket does: a guard in
    // a function that closed, or in a sibling arrow that never runs, leaves the socket where it does not reach it.
    const chain = enclosingAt(bare, socket);
    const held = enclosingAt(bare, at);
    const outer = held[0] ?? -1;
    if (outer < 0 ? chain.length > 0 : !chain.includes(outer)) return true;
    // The guard has to be a call this line makes. A guard held in a name, as `const g = () => openIfLocked(u)` writes it,
    // runs only when something calls `g`, and nothing checks that it does, so it is refused.
    // The call's own line, and a previous line that runs into this one, so a binding whose arrow wraps onto the next
    // line is read as well; a previous line that ended with `;` is a statement of its own, not this call's binding.
    const lineStart = bare.lastIndexOf('\n', at) + 1;
    const own = bare.slice(lineStart, at);
    if (/=>/.test(own) && /=/.test(own)) return true;
    const prevStart = bare.lastIndexOf('\n', Math.max(0, lineStart - 2)) + 1;
    const prev = bare.slice(prevStart, Math.max(prevStart, lineStart - 1)).trim();
    return prev.endsWith('=>');
  }).map((c) => c.line);
}

const clients = sources('src').filter((f) => !NOT_A_CLIENT.some((p) => f.startsWith(p)) && !PROXIES.includes(f));

/** Each place in the client sources where `find` reports a line, as `file:line`. */
const across = (find: (text: string) => number[]): string[] =>
  clients.flatMap((f) => find(fs.readFileSync(path.join(ROOT, f), 'utf8')).map((line) => `${f}:${line}`));

/** The lines of each `fetch(` in `text` but the opener's own, `opener.fetch(`, whatever object it is called on. Only a read of `/v1/info`, which takes no token and
 * which a locked inbox answers, may skip the opener; a token can come in a variable, so no other call is trusted. */
/** Each bare call in `text`, with its line and the text as written. */
function bareCallsWithText(text: string): { line: number; call: string }[] {
  // Parentheses are counted in code, so a `(` inside a string closes nothing, and the filter reads the text as written,
  // so the route shows. Only a call whose own route is the info read is exempt: a mention of it anywhere else is not.
  const bare = code(text, { strings: true });
  const written = code(text);
  return calls(bare, /(?<![\w$])(?:[\w$]+\s*\.\s*)*fetch\(/g)
    .filter((c) => {
      const raw = text.slice(c.start, c.end + 1);
      const head = text.slice(c.start, c.start + c.call.indexOf('(') + 1);
      // The route is the first argument, read with its comments blanked, so a comment that names the info read exempts
      // nothing, and without a query, so `/v1/cards?from=/v1/info` is not one either.
      const route = (written.slice(c.start, c.end + 1).slice(raw.indexOf('(') + 1).split(',')[0] ?? '').replace(/\s*\)\s*$/, '');
      return !/(?:^|\.)opener\s*\.\s*fetch\($/.test(head) && !/^[^?]*\/v1\/info`?\s*$/.test(route);
    })
    .map((c) => ({ line: c.line, call: text.slice(c.start, c.end + 1) }));
}

const bareCalls = (text: string): number[] => bareCallsWithText(text).map((c) => c.line);

/** Bare calls that read `/v1/info` through an address built elsewhere, each with where the address comes from. */
const INFO_READS: { file: string; call: RegExp; why: string }[] = [
  { file: 'src/cli.ts', call: /fetch\(target, \{ signal: AbortSignal\.timeout\(2000\) \}\)/, why: 'probeReach builds target as `${url}/v1/info` just above, and sends no token' },
];

test('an exemption covers the one call it names, not every call on its line', () => {
  const two = "await fetch(target, { signal }); await fetch(`${url}/v1/state`, { headers });";
  const found = bareCallsWithText(two);
  assert.equal(found.length, 2);
  const exempted = found.filter((c) => /fetch\(target,/.test(c.call));
  assert.equal(found.length - exempted.length, 1, 'the authenticated call on the same line is still reported');
});

test('every call that signs in to the inbox goes through the opener, so a locked inbox opens', () => {
  // Each exemption names one call, not its line: a second call beside the probe is still reported.
  const bare = clients.flatMap((file) => bareCallsWithText(fs.readFileSync(path.join(ROOT, file), 'utf8')).map((c) => ({ file, ...c })));
  const exempt = (c: { file: string; call: string }): boolean => INFO_READS.some((r) => r.file === c.file && r.call.test(c.call));
  assert.deepEqual(bare.filter((c) => !exempt(c)).map((c) => `${c.file}:${c.line}`), [], 'call the inbox with inboxFetch, or with an InboxOpener, which opens a sealed inbox on 428');
});

test('every socket a client opens to the inbox first opens a locked inbox, since its upgrade gets 428', () => {
  assert.deepEqual(across(unguardedSockets), [], 'call InboxOpener.openIfLocked before the socket connects');
});

test('the check finds a bare call, so an empty list above means something', () => {
  const sample = "const r = await fetch(`${url}/v1/state`, {\n  headers: { authorization: `Bearer ${t}` },\n});\nawait this.opener.fetch(url, '/v1/x', { headers: { authorization: 'b' } });";
  assert.deepEqual(bareCalls(sample), [1]);
  // A token passed in a variable is still a token: only the unauthenticated read of /v1/info may skip the opener.
  const viaVariable = "const headers = { authorization: t };\nawait fetch(`${url}/v1/state`, { headers });\nawait fetch(`${url}/v1/info`);";
  assert.deepEqual(bareCalls(viaVariable), [2]);
  // Only the opener's own method skips the check: another member call is still a bare call.
  assert.deepEqual(bareCalls('await globalThis.fetch(`${url}/v1/state`, { headers });\nawait this.opener.fetch(url, r, {});'), [1]);
  // A `/*` inside a line comment or a string starts no comment, so the call after it is still read.
  const hidden = "// forwards /v1/* as it came\nconst p = '/*';\nawait fetch(`${url}/v1/state`, { headers });\n/** A doc. */\nconst re = /^https?:\\/\\//;\nawait fetch(`${url}/v1/cards`, { headers });";
  assert.deepEqual(bareCalls(hidden), [3, 6]);
  // A parenthesis inside a string argument closes nothing, so the call after it is still the call that is read.
  const parens = "await fetch(`${url}/v1/cards`, { body: '(' });\nawait fetch(`${url}/v1/info`);";
  assert.deepEqual(bareCalls(parens), [1]);
  // A backtick inside a regex literal opens no template, so the call after it is still read.
  const regex = "const r = text.split(/`/);\nawait fetch(`${url}/v1/state`, { headers });";
  assert.deepEqual(bareCalls(regex), [2]);
  // A route that merely mentions the info read is not the info read: only the route itself exempts.
  const mention = "await fetch(`${url}/v1/cards?from=/v1/info`, { headers });\nawait fetch(`${url}/v1/info`);";
  assert.deepEqual(bareCalls(mention), [1]);
  // Neither does a comment that names it.
  const commentedRoute = "await fetch(`${url}/v1/state` /* /v1/info */, { headers });";
  assert.deepEqual(bareCalls(commentedRoute), [1]);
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
  // A comment that names the guard is not the guard.
  const commented = '// openIfLocked(url) runs first\nconst ws = new WebSocket(u);';
  assert.deepEqual(unguardedSockets(commented), [2]);
  // A string that names the guard is not the guard either.
  const quoted = "const why = 'openIfLocked(url) runs first';\nconst ws = new WebSocket(u);";
  // A guard in a sibling arrow that never runs is not this socket's guard.
  const sibling = "const open = () => opener.openIfLocked(url);\nfunction connect() {\n  const ws = new WebSocket(u);\n}";
  assert.deepEqual(unguardedSockets(sibling), [3]);
  // A guard bound to a name is not a call this line makes, however it is written.
  const bound = "const g = () => opener.openIfLocked(u);\nconst ws = new WebSocket(u);";
  assert.deepEqual(unguardedSockets(bound), [2]);
  // A binding whose arrow starts on the line before the call is still a name, not a call this line makes.
  const wrapped = "const g = () =>\n  opener.openIfLocked(u);\nconst ws = new WebSocket(u);";
  assert.deepEqual(unguardedSockets(wrapped), [3]);
  // A guard as the first line of an arrow's body is a call the same body makes.
  const arrowBody = "const connect = async () => {\n  await opener.openIfLocked(url);\n  const ws = new WebSocket(u);\n};";
  assert.deepEqual(unguardedSockets(arrowBody), []);
  // An arrow defined earlier in the same body says nothing about a guard that runs after it.
  const earlier = "function s() {\n  const f = () => 1;\n  await opener.openIfLocked(url);\n  const ws = new WebSocket(u);\n}";
  assert.deepEqual(unguardedSockets(earlier), []);
  assert.deepEqual(unguardedSockets(quoted), [2]);
  const templated = "log(`openIfLocked(${url})`);\nconst ws = new WebSocket(u);";
  assert.deepEqual(unguardedSockets(templated), [2]);
});
