// What a tool call got wrong, said in the caller's terms. A harness gives a tool the arguments the model wrote, and a
// model writing a large call can send one argument as the text of a list with the rest of the call swallowed into it.
// The inbox refuses such a call correctly, but its own words name only what is missing. These name the argument that is
// the wrong shape, and say what the string holds, so the next call is fixed after one read.
import type { CardTool } from './tools.ts';

type Schema = Record<string, unknown>;
type JsonType = 'string' | 'number' | 'boolean' | 'object' | 'array' | 'null';

const JSON_TYPES: readonly JsonType[] = ['array', 'object', 'string', 'number', 'boolean', 'null'];

/** Every type a property accepts: its own `type`, or those of the alternatives of its `oneOf` or `anyOf`. */
function declaredTypes(property: Schema): JsonType[] {
  const found: JsonType[] = [];
  const read = (schema: unknown): void => {
    if (!schema || typeof schema !== 'object') return;
    const s = schema as Schema;
    const type = s['type'];
    if (typeof type === 'string' && (JSON_TYPES as readonly string[]).includes(type)) found.push(type as JsonType);
    for (const alternatives of ['oneOf', 'anyOf']) {
      if (Array.isArray(s[alternatives])) for (const one of s[alternatives] as unknown[]) read(one);
    }
  };
  read(property);
  return [...new Set(found)];
}

/** Whether a value is what a property takes. A number as digits and a number where a string goes are both kept, because
 * the handlers convert those without losing anything. A string where true or false goes is refused, because every one of
 * those is compared with `=== true` or `=== false`, so a string would be read as the argument being absent. */
function accepts(types: JsonType[], value: unknown): boolean {
  if (!types.length) return true;
  switch (typeof value) {
    case 'string': return types.includes('string') || (types.includes('number') && value.trim() !== '' && Number.isFinite(Number(value)));
    case 'number': return types.includes('number') || types.includes('string');
    case 'boolean': return types.includes('boolean');
    case 'object':
      if (value === null) return types.includes('null');
      return Array.isArray(value) ? types.includes('array') : types.includes('object');
    default: return false;
  }
}

/** What a property takes, in the words a caller reads: `a list of objects`, or `an object or a list`. */
function typesPhrase(property: Schema): string {
  const name = (t: JsonType): string => {
    switch (t) {
      case 'array': {
        const items = property['items'] as Schema | undefined;
        const objects = items !== undefined && (items['type'] === 'object' || (items['type'] === undefined && items['properties'] !== undefined));
        return objects ? 'a list of objects' : 'a list';
      }
      case 'object': return 'an object';
      case 'string': return 'a string';
      case 'number': return 'a number';
      case 'boolean': return 'true or false';
      default: return 'null';
    }
  };
  const names = [...new Set(declaredTypes(property).filter((t) => t !== 'null').map(name))];
  if (!names.length) return 'a value';
  return names.length === 1 ? names[0]! : `${names.slice(0, -1).join(', ')} or ${names[names.length - 1]}`;
}

/** What a value is, in the words a caller reads: `a string of 1072 characters`. */
function valuePhrase(value: unknown): string {
  if (typeof value === 'string') return `a string of ${value.length} character${value.length === 1 ? '' : 's'}`;
  if (typeof value === 'number') return `the number ${value}`;
  if (typeof value === 'boolean') return `the boolean ${value}`;
  if (Array.isArray(value)) return `a list of ${value.length} item${value.length === 1 ? '' : 's'}`;
  if (value === null) return 'null';
  return 'an object';
}

/** What a string holds of one JSON value: nothing complete, a value that closes at `end`, or a closer that does not pair
 * with the opener it meets. A bracket inside one of the value's strings does not count, so a description holding a `[`
 * does not end the scan early. */
type Scan =
  | { kind: 'none' }
  | { kind: 'closed'; end: number }
  | { kind: 'unpaired'; opened: '[' | '{'; closed: ']' | '}' };

function scanValue(text: string): Scan {
  const start = text.search(/\S/);
  if (start < 0 || (text[start] !== '[' && text[start] !== '{')) return { kind: 'none' };
  const open: string[] = [];
  let inString = false;
  let escape = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      if (escape) escape = false;
      else if (ch === '\\') escape = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '[' || ch === '{') open.push(ch);
    else if (ch === ']' || ch === '}') {
      const opened = open.pop();
      if (opened === undefined) return { kind: 'none' };
      if (ch !== (opened === '[' ? ']' : '}')) return { kind: 'unpaired', opened: opened as '[' | '{', closed: ch };
      if (!open.length) return { kind: 'closed', end: i + 1 };
    }
  }
  return { kind: 'none' };
}

/** The start of a string, on one line, for a message that says it does not parse. */
function head(text: string): string {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length > 60 ? `${one.slice(0, 60)}…` : one;
}

/** A list of names as a sentence names them: `a, b and c`. */
function andList(names: string[]): string {
  return names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/** The keys a swallowed tail names, in the order it names them, among the arguments this tool takes. */
function namedKeys(tail: string, arguments_: string[]): string[] {
  const named = [...tail.matchAll(/"([A-Za-z_][\w-]*)"\s*:?/g)].map((m) => m[1]!).filter((n) => arguments_.includes(n));
  return [...new Set(named)];
}

/** What a string that should have been a list or an object holds: JSON for the right value, JSON for another one, or one
 * complete value followed by the rest of the call swallowed into it. It is never repaired, only described. */
function stringSays(value: string, property: Schema, expected: string, arguments_: string[]): string {
  const text = value.trim();
  const kind = text.startsWith('{') ? 'object' : 'list';
  try {
    const parsed: unknown = JSON.parse(text);
    return accepts(declaredTypes(property), parsed)
      ? `The string is JSON for that ${kind}: send it as the ${kind} itself, not as text inside a string.`
      : `The string is JSON for ${valuePhrase(parsed)}, and ${expected} is needed: send each argument as its own key.`;
  } catch {
    // Not one value, so it may be one value and then more of the call.
  }
  const scan = scanValue(text);
  if (scan.kind === 'unpaired') {
    const thing = scan.opened === '{' ? 'object' : 'list';
    return `Its brackets do not pair: a ${scan.closed} closes the ${thing} that a ${scan.opened} opened.`;
  }
  if (scan.kind === 'none') {
    return text.startsWith('[') || text.startsWith('{')
      ? `It is not complete JSON: it stops before the ${kind} is closed.`
      : `It does not parse as JSON: it begins "${head(text)}".`;
  }
  const end = scan.end;
  const rest = text.slice(end).trim();
  // The bracket closes at `end`, so a fault with nothing after it sits inside the value: the list is closed, and sending
  // the caller after a missing bracket it already wrote costs another call.
  if (!rest) return `The ${kind} is closed, and it does not parse as JSON: fix what sits inside it.`;
  // A first value that brackets close but JSON refuses is not JSON, and saying it begins as JSON would be a guess.
  let opens = false;
  try {
    JSON.parse(text.slice(0, end));
    opens = true;
  } catch {
    // Said below: the bracket closes, and what sits inside it does not parse.
  }
  if (!opens) return `It begins with a ${kind} that does not parse as JSON, and then goes on past it. Send each argument as its own key.`;
  const keys = namedKeys(rest, arguments_);
  const swallowed = keys.length ? `other arguments of this tool, ${andList(keys)}` : `the rest of the call: ${head(rest)}`;
  const last = /"([A-Za-z_][\w-]*)"\s*$/.exec(rest);
  const cut = last && arguments_.includes(last[1]!) ? ` It stops after the name ${last[1]}, with no value.` : ' It stops partway through.';
  return `The string begins as JSON for a ${kind} and then continues into what look like ${swallowed}.${cut} Send each argument as its own key.`;
}

/** What is wrong with a call, in one message, or undefined when nothing is. */
export function argProblem(tool: CardTool, args: Record<string, unknown>): string | undefined {
  const schema = tool.schema as { properties?: Record<string, Schema>; required?: unknown };
  const properties = schema.properties ?? {};
  const names = Object.keys(properties);
  const required = (Array.isArray(schema.required) ? schema.required : []).filter((k): k is string => typeof k === 'string');
  const own = (key: string): Schema | undefined => (Object.hasOwn(properties, key) ? properties[key] : undefined);
  const problems: string[] = [];
  for (const [key, value] of Object.entries(args)) {
    const property = own(key);
    if (!property || value === undefined) continue;
    // null is a caller saying it has none. That reads as absent on an optional field, and a required one that arrives
    // null is reported as the value it is, rather than left for the inbox's own sentence about a missing field.
    if (value === null && (!required.includes(key) || declaredTypes(property).includes('null'))) continue;
    const types = declaredTypes(property);
    if (accepts(types, value)) continue;
    const says = typeof value === 'string' && (types.includes('array') || types.includes('object'))
      ? ` ${stringSays(value, property, key, names)}`
      : '';
    problems.push(`${key} must be ${typesPhrase(property)}, and it arrived as ${valuePhrase(value)}.${says}`);
  }
  const missing = required.filter((k) => args[k] === undefined);
  if (missing.length) {
    const carried = Object.keys(args).filter((k) => args[k] !== undefined);
    const named = missing.length === 1 ? missing[0]! : andList(missing);
    problems.push(`${named} ${missing.length === 1 ? 'is' : 'are'} missing, and the call carried ${carried.length ? andList(carried) : 'no arguments'}.`);
  }
  const unknown = Object.keys(args).filter((k) => !Object.hasOwn(properties, k));
  if (unknown.length) problems.push(`${tool.name} does not take ${unknown.join(', ')}. It takes ${names.join(', ')}.`);
  if (!problems.length) return undefined;
  return `${problems.join('\n')}\n${tool.name === 'card_post' ? 'Nothing was posted.' : 'Nothing was sent.'}`;
}
