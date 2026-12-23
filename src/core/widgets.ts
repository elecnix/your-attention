// Widgets are saved parts of a card body, in OpenUI Lang, such as a pull request.
// A body or a template places one with a line of its own:
//
//   pr = widget pull-request {"title": "Add stop", "repo": "your-attention", "ci": "green"}
//
// The inbox replaces that line with the widget's statements, filled from the JSON
// the way a template is. The widget's root takes the placed name, and its other
// names get the placed name as a prefix, so one widget can appear twice in a card.
import { InboxError } from './inbox.ts';
import type { Template } from './types.ts';

/** Widgets every inbox has. The page draws the components they place. */
export const BUILTIN_WIDGETS: Template[] = [{
  name: 'mermaid',
  builtin: true,
  versions: [{
    version: 1,
    source: 'root = Mermaid({{source}})',
    when: 'A diagram drawn from Mermaid source, such as a flowchart, a sequence or a state diagram. Put the source in `source`, or write `name = Mermaid("flowchart TD\\n  A --> B")` in the body. In card text, a ```mermaid block draws the same diagram. The inbox parses each diagram with mermaid when the card is posted or patched, and answers 400 with mermaid\'s error for one it cannot draw.',
    at: 0,
  }],
}, {
  name: 'file-diff',
  builtin: true,
  versions: [{
    version: 1,
    source: 'root = FileDiff({{file}}, {{before}}, {{after}}, {{patch}})',
    when: 'A file diff with the changed words colored inside each line, such as an edited paragraph, a config change or the diff of a commit. For one file, give its two texts: `edit = widget file-diff {"file": "docs/setup.md", "before": "...", "after": "..."}`. For several files, or when you have a diff already, give the output of `git diff` in `patch`: `edit = widget file-diff {"patch": "diff --git a/..."}`. The person picks the layout, inline or side by side. In card text, a ```diff block draws the same diff.',
    at: 0,
  }],
}, {
  name: 'secret',
  builtin: true,
  versions: [{
    version: 1,
    source: 'root = Form({{name}}, buttons, [field])\nbuttons = Buttons([])\nfield = FormControl({{name}}, SecretInput({{name}}, {{publicKey}}))',
    when: 'A value the person must not paste into the conversation, such as an API key or the credential one deploy needs. Place it in the card body of a card_post call, on a card of any kind: `key = widget secret {"name": "OLLAMA_API_KEY", "purpose": "the release deploy"}`. Give `name`, a variable name, and `purpose`, one line that says what the value is for, which the answer and a refusal repeat. card_post fills `publicKey`, and the private key stays in your session. The person\'s browser seals the value, and for the next hour each command you run gets it as $OLLAMA_API_KEY, with the name you gave. A command that reads it while no live grant holds it fails and names the card, so the value never arrives as an empty variable. A tool that accepts only a path reads it from a pipe rather than a file: `deploy --token-file <(printf %s \"$OLLAMA_API_KEY\")`. You never see the value: write "$OLLAMA_API_KEY" in a command and never print it.',
    at: 0,
  }],
}, {
  name: 'secret_access',
  builtin: true,
  versions: [{
    version: 1,
    source: 'root = Form({{name}}, buttons, [field])\nbuttons = Buttons([])\nfield = FormControl({{name}}, SecretAccess({{name}}, {{publicKey}}, {{candidates}}))',
    when: 'A secret that a source on the person\'s computer already keeps, such as a database address or an API key, which this session needs for a while. Place it in the card body of a card_post call, once per secret: `db = widget secret_access {"name": "DATABASE_URL", "query": {"name": "DATABASE_URL"}}`. `name` is the variable your commands read, and `query` takes `name`, `type` or `host`. card_post looks up the candidates and fills `candidates` and `publicKey`, and the private key stays in your session. The person grants one candidate for a time, declines, or types a value. The source seals the value to your session, and the answer gives the case id and the deadline, never the value. Each command you run then gets `$NAME` until the grant ends or the person revokes it.',
    at: 0,
  }],
}, {
  name: 'privileged_action',
  builtin: true,
  versions: [{
    version: 1,
    source: 'root = Form({{name}}, buttons, [field])\nbuttons = Buttons([])\nfield = FormControl({{name}}, PrivilegedAction({{name}}, {{command}}, {{machine}}, {{changes}}))',
    when: 'A command that needs the person\'s password, such as one run with sudo, which you must never see. Place it in the card body of a card_post call: `restart = widget privileged_action {"name": "restart_nginx", "command": "systemctl restart nginx", "machine": "office-pc", "changes": "Restarts nginx, which drops open connections"}`. `command` is the exact command, which reads the password on its standard input as `sudo -S` does, `machine` the machine the inbox runs it on, and `changes` one sentence about what it changes. On the inbox\'s own machine, the shell runs the command. Another machine is one the person listed in machines.jsonl: there the inbox runs it through ssh and sudo, so give the command as an absolute path and its arguments, with no sudo and no shell syntax, exactly as that machine allows it. A card for a machine the inbox doesn\'t serve, or a command its rule doesn\'t cover, is refused with the reason. The person reads the command and types the password, or approves it on a machine that needs none. The page seals it to the inbox\'s broker. The inbox runs that one command on that one machine, and the answer gives you only what it printed, with the exit code. When the connection fails, nothing runs anywhere. The command runs once: ask on a new card to run it again.',
    at: 0,
  }],
}, {
  name: 'otp_enroll',
  builtin: true,
  versions: [{
    version: 1,
    source: 'root = Form({{name}}, buttons, [field])\nbuttons = Buttons([])\nfield = FormControl({{name}}, OtpEnroll({{name}}, {{key}}, {{allow}}, {{purpose}}))',
    when: "A card that asks the person to enrol a one-time code key, such as the npm authenticator key a publish needs, so a later publish is approved on a card instead of digits typed into a shell. Place it in the card body of a card_post call: `enrol = widget otp_enroll {\"name\": \"enrol_npm\", \"key\": \"npm\", \"allow\": \"release-session\", \"purpose\": \"the npm publish of your-attention@1.4.0\"}`. `key` is the label the key takes, 1 to 40 lowercase letters, digits, dots, dashes or underscores, `allow` names the sessions that may later ask for a code from it, separated by spaces or commas, and `purpose` one line that says what the key is for. The page draws a form: the person pastes the key the service showed, and the code their authenticator shows now. Send answer checks that code against the key, seals the key under the opening secret this client holds, and the answer names the key and never carries it.",
    response: "The card asked for the one-time code key {{key}}, to be enrolled for {{purpose}}. The answer field {{name}} holds the label of that key when the person enrolled it: the page checked the code their authenticator showed and sealed the key under the opening secret that client holds, which the inbox reads for one code and never keeps. A field with no value means the person sent no key and nothing was enrolled, so ask again when they are ready. Post the otp widget for {{key}} when a command needs a code; approving that card is what releases it, so every publish passes through the person.",
    at: 0,
  }],
}, {
  name: 'otp',
  builtin: true,
  versions: [{
    version: 1,
    source: 'root = Form({{name}}, buttons, [field])\nbuttons = Buttons([])\nfield = FormControl({{name}}, OneTimeCode({{name}}, {{key}}, {{purpose}}, {{publicKey}}))',
    when: 'A one-time code from an authenticator key the person enrolled in the inbox, such as the npm key for a publish that asks for --otp. Place it in the card body of a card_post call: `npm = widget otp {"name": "npm_config_otp", "key": "npm", "purpose": "npm stage publish your-attention@1.4.0"}`. `name` is the variable your command reads: npm_config_otp is the one npm reads with no --otp flag, which keeps the code out of the command\'s arguments, where ps shows it to every user. `key` is the label the person enrolled, and `purpose` one line that says what the code is for, which the person reads before approving. card_post fills `publicKey`. The person approves or declines, and never reads digits. An approval gives you a ticket, never a code: call card_otp with it right before the command, and that command gets a fresh code in its environment. A ticket gives one code and lasts 10 minutes from the approval. Only a session the person allowed for that key may post the card.',
    at: 0,
  }],
}];

export interface WidgetSource {
  name: string;
  version: number;
  source: string;
  /** Text for the agent, filled from the person's answer. */
  response?: string;
}

/** A placed widget's response, with the values the card placed it with. */
export interface PlacedResponse {
  widget: string;
  version: number;
  template: string;
  values: Record<string, unknown>;
}

/** Whether an answer value counts as yes: true, text, a list or a check box group with an item on. */
function truthy(v: unknown): boolean {
  if (Array.isArray(v)) return v.length > 0;
  if (v && typeof v === 'object') return Object.values(v).some(truthy);
  return typeof v === 'string' ? v.trim() !== '' : Boolean(v);
}

/** Fill a response from the answer, and where the answer has no value, from the values the card placed the widget with.
 * {{name}} is the value as text, {{#name}}...{{/name}} shows when the value counts as yes, and {{^name}}...{{/name}} when it does not. */
export function respond(template: string, answer: Record<string, unknown>, placed: Record<string, unknown>): string {
  const value = (k: string): unknown => (k in answer && answer[k] !== undefined && answer[k] !== '' ? answer[k] : placed[k]);
  const text = (v: unknown): string => (v === undefined || v === null ? '' : typeof v === 'object' ? (Array.isArray(v) ? v.join(', ') : Object.keys(v).filter((x) => truthy((v as Record<string, unknown>)[x])).join(', ')) : String(v));
  const sections = template.replace(/\{\{([#^])(\w+)\}\}([\s\S]*?)\{\{\/\2\}\}/g, (_, kind: string, k: string, inner: string) => (truthy(value(k)) === (kind === '#') ? inner : ''));
  return sections.replace(/\{\{(\w+)\}\}/g, (_, k: string) => text(value(k))).trim();
}

const PLACE = /^(\s*)([A-Za-z_]\w*)\s*=\s*widget\s+([\w.-]+)(?:@(\d+))?\s*(.*)$/;
const STRING = /("(?:[^"\\]|\\.)*")/;

/** The lines of a body or a field, split on any line ending. A Windows client, or an agent whose JSON carries `\r\n`,
 * ends each line with a carriage return, and a placement that ends that way is still a placement. */
const linesOf = (text: string): string[] => text.split(/\r\n|\n|\r/);

/** The widget placements a field holds on lines of its own. The inbox fills a placement in the body only, and the page
 * draws every other field as prose, so a placement there reads as text and the person sees no field for it. A fenced
 * block is an example the page draws as code, so its lines are not placements. */
export function placementsIn(source: unknown): { name: string; widget: string }[] {
  if (source === undefined || source === null || source === '') return [];
  const out: { name: string; widget: string }[] = [];
  let fenced = false;
  for (const line of linesOf(String(source))) {
    if (/^\s*```/.test(line)) { fenced = !fenced; continue; }
    if (fenced) continue;
    const m = PLACE.exec(line);
    if (m) out.push({ name: m[2]!, widget: m[3]! });
  }
  return out;
}

/** The refusal for a card that places a widget in a field the page draws as prose, naming the field, the widget and the
 * field the placement belongs in. A card the inbox took with the line in place would draw no field for it. */
export function placementMessage(field: string, placements: { name: string; widget: string }[]): string {
  const first = placements[0]!;
  const line = `${first.name} = widget ${first.widget} {...}`;
  const more = placements.length > 1 ? ` The ${field} places ${placements.length} widgets this way, and none of them draws.` : '';
  return `the ${field} places the widget ${first.widget} with a line of its own, \`${line}\`, and the page draws the ${field} as prose: that line would read as text, and the person would see no field for it. A widget placement goes in body, the field the page draws as OpenUI Lang: move \`${line}\` into body and name it in the body's root list, and card_post fills the widget's values there.${more}`;
}

/** The values each line of the body that places `widget` gives, in order. A line whose values aren't a JSON object is left out. */
export function placementValues(body: string, widget: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  addToPlacements(body, widget, (vars) => { out.push(vars); return {}; });
  return out;
}

/** Set `values` on each line of the body that places `widget`, over any the line gives. `values` may be a function of
 * the line's own values and its index among the placements. Returns the new body and how many lines it set. The
 * integrations fill a secret widget's public key this way. */
export function addToPlacements(body: string, widget: string, values: Record<string, unknown> | ((vars: Record<string, unknown>, index: number) => Record<string, unknown>)): { body: string; count: number } {
  let count = 0;
  const lines = linesOf(body).map((line) => {
    const m = PLACE.exec(line);
    if (!m || m[3] !== widget) return line;
    let vars: unknown = {};
    try { vars = m[5]!.trim() ? JSON.parse(m[5]!) : {}; } catch { return line; }
    if (!vars || typeof vars !== 'object' || Array.isArray(vars)) return line;
    const add = typeof values === 'function' ? values(vars as Record<string, unknown>, count) : values;
    count++;
    return `${m[1]}${m[2]} = widget ${m[3]}${m[4] === undefined ? '' : `@${m[4]}`} ${JSON.stringify({ ...vars, ...add })}`;
  });
  return { body: lines.join('\n'), count };
}
const MAX_DEPTH = 8;
// Depth alone does not bound the work: eight widgets that each place the next fifty times would expand 50^7 times.
const MAX_PLACEMENTS = 100;

/** Each widget and version once, in the order the card first placed it. */
export function distinctWidgets(list: { name: string; version: number }[]): { name: string; version: number }[] {
  const seen = new Set<string>();
  return list.filter((w) => !seen.has(`${w.name}@${w.version}`) && Boolean(seen.add(`${w.name}@${w.version}`)));
}

/** Fill a source's {{name}} placeholders, each with the JSON string of its value. */
export function fill(source: string, vars: Record<string, unknown>): string {
  return source.replace(/\{\{(\w+)\}\}/g, (_, k: string) => JSON.stringify(String(vars[k] ?? '')));
}

/** Rename the names a widget defines, outside string literals. */
function rename(source: string, placed: string): string {
  const defined = new Set([...source.matchAll(/^\s*([A-Za-z_]\w*)\s*=/gm)].map((m) => m[1]!));
  const to = (n: string) => (n === 'root' ? placed : `${placed}_${n}`);
  return source.split(STRING).map((part, i) => (i % 2 ? part : part.replace(/(?<![@\w])[A-Za-z_]\w*/g, (n) => (defined.has(n) ? to(n) : n)))).join('');
}

export function expandWidgets(body: string, find: (name: string, version?: number) => WidgetSource, stack: string[] = [], budget = { left: MAX_PLACEMENTS }): { body: string; used: { name: string; version: number }[]; responses: PlacedResponse[] } {
  const used: { name: string; version: number }[] = [];
  const responses: PlacedResponse[] = [];
  const lines = linesOf(body).map((line) => {
    const m = PLACE.exec(line);
    if (!m) return line;
    const [, indent, placed, name, version, json] = m as unknown as [string, string, string, string, string | undefined, string];
    if (stack.includes(name)) throw new InboxError(400, `widget ${name} places itself`);
    if (stack.length >= MAX_DEPTH) throw new InboxError(400, `widgets nest at most ${MAX_DEPTH} deep`);
    if (--budget.left < 0) throw new InboxError(400, `a card places at most ${MAX_PLACEMENTS} widgets, counting the widgets inside widgets`);
    let vars: unknown = {};
    if (json.trim()) {
      try { vars = JSON.parse(json); } catch { vars = null; }
    }
    if (!vars || typeof vars !== 'object' || Array.isArray(vars)) throw new InboxError(400, `widget ${name}: the values after its name must be a JSON object`);
    const w = find(name, version === undefined ? undefined : Number(version));
    const inner = expandWidgets(fill(w.source, vars as Record<string, unknown>), find, [...stack, name], budget);
    used.push({ name: w.name, version: w.version }, ...inner.used);
    if (w.response) responses.push({ widget: w.name, version: w.version, template: w.response, values: vars as Record<string, unknown> });
    responses.push(...inner.responses);
    return rename(inner.body.trim(), placed).split('\n').map((l) => indent + l.trimStart()).join('\n');
  });
  return { body: lines.join('\n'), used, responses };
}
