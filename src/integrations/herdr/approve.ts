// Types a sentence the person approved on a card into a herdr pane, as the person's own message.
// It types only into a pane herdr knows, and only when that pane's input box holds no text.
import { execFile } from 'node:child_process';
import { PANE_ID } from '../../core/capabilities/approvals.ts';
import { TypeRefusal, type PaneTyper } from '../../core/typing.ts';
import type { ApprovalPlace } from '../../core/types.ts';
import type { Herdr } from './blocked.ts';

/** Run one herdr command, for the integrations that send into a pane. */
export const runHerdr: Herdr = (...args) => new Promise((resolve, reject) => {
  execFile(process.env['HERDR_BIN_PATH'] ?? 'herdr', args, { timeout: 5000, maxBuffer: 8 << 20 }, (err, out) => (err ? reject(err) : resolve(out)));
});

/** Footer hints that reuse the input box glyph, and are not the box. */
const HINTS = [/^Press up to edit queued/, /^ctrl\+enter to send now/, /^paste again to expand/];

/** Whether the escape sequences turn on faint, SGR 2. In 38;2;r;g;b and 48;2;r;g;b the 2 picks a color model instead. */
function faint(raw: string): boolean {
  for (const m of raw.matchAll(/\x1b\[([0-9;]*)m/g)) {
    const ps = (m[1] ?? '').split(';');
    for (let i = 0; i < ps.length; i++) {
      if (ps[i] === '38' || ps[i] === '48' || ps[i] === '58') { i += ps[i + 1] === '2' ? 4 : ps[i + 1] === '5' ? 2 : 0; continue; }
      if (ps[i] === '2') return true;
    }
  }
  return false;
}

/** What an input box holds: the person's DRAFT, which no send may overwrite, the harness's own faint GHOST, an EMPTY
 * box, or no box at all. */
export type BoxState = { state: 'EMPTY' | 'GHOST' | 'DRAFT' | 'NO-BOX'; text: string };

const plain = (line: string): string => line.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');

/** A line of box drawing: a composer's border, which may carry a status, such as pi's "── ⠸ Retrying ... ──". */
const RULE = /^─+$|^─+ .* ─+$/;

/** The visible width of a rule, or 0 for a line that is no rule. A composer's two borders span the pane, so a line of
 * dashes short of that, such as a draft the person typed, is no border. */
const ruleWidth = (line: string): number => {
  const text = plain(line).trim();
  return RULE.test(text) && text.length >= 12 ? text.length : 0;
};

/** What a pi pane's composer holds. pi draws no glyph and no suggestion line: the box is the block between its last two
 * rules, and the line the person edits keeps a reverse-video cursor block that strips to nothing. */
export function piBoxState(ansi: string): BoxState {
  const lines = ansi.split(/\r?\n/);
  let bottom = -1;
  for (let i = lines.length - 1; i >= 0; i--) if (ruleWidth(lines[i] ?? '')) { bottom = i; break; }
  const width = bottom < 0 ? 0 : ruleWidth(lines[bottom] ?? '');
  let top = -1;
  for (let i = bottom - 1; i >= 0; i--) if (Math.abs(ruleWidth(lines[i] ?? '') - width) <= 2) { top = i; break; }
  // A pane too short to show both borders, or one whose borders do not span it, has no box this can read, so nothing is
  // sent there.
  if (bottom < 0 || top < 0) return { state: 'NO-BOX', text: '' };
  const body = lines.slice(top + 1, bottom);
  const text = body.map((line) => plain(line).trim()).filter(Boolean).join('\n');
  if (!text) return { state: 'EMPTY', text: '' };
  return { state: body.every((line) => !plain(line).trim() || faint(line)) ? 'GHOST' : 'DRAFT', text };
}

/** What a pane's input box holds, read the way its harness draws it. Claude Code and Codex draw a `❯` or `›`, and a
 * suggestion faint, so a faint line is a GHOST the send may replace and any other text is the person's DRAFT; the box is
 * the last line with the glyph, since the earlier ones are past messages. pi draws its composer between two rules. */
export function boxState(ansi: string, agent?: string): BoxState {
  if (agent === 'pi') return piBoxState(ansi);
  let found: { state: 'EMPTY' | 'GHOST' | 'DRAFT'; text: string } | undefined;
  for (const line of ansi.split(/\r?\n/)) {
    const m = /(?:❯|›)(.*)$/.exec(line);
    if (!m) continue;
    const raw = m[1] ?? '';
    const text = plain(raw).trim();
    if (HINTS.some((h) => h.test(text))) continue;
    found = { state: text === '' ? 'EMPTY' : faint(raw) ? 'GHOST' : 'DRAFT', text };
  }
  return found ?? { state: 'NO-BOX', text: '' };
}

/** How often, and how many times, a send reads the box again while it still shows the text sent before. */
const SETTLE_MS = 100;
const SETTLE_READS = 30;

const words = (s: string): string => s.replace(/\s+/g, ' ').trim();

/** Whether the box shows `sent`, or its first line when the text wraps. */
const shows = (box: string, sent: string | undefined): boolean => !!sent && !!words(box) && words(sent).startsWith(words(box));

export function herdrTyper(herdr: Herdr = runHerdr, opts: { pause?: (ms: number) => Promise<void> } = {}): PaneTyper {
  const pause = opts.pause ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  // The last text typed into each pane. `agent prompt` returns once the pane accepts it, and the box keeps showing it a
  // moment longer, so a second approval to the same pane waits for the box to clear instead of reading it as busy.
  const sent = new Map<string, string>();
  const readBox = async (pane: string, agent: string | undefined) => boxState(await herdr('pane', 'read', pane, '--lines', '40', '--source', 'visible', '--format', 'ansi'), agent);
  const paneInfo = async (pane: string): Promise<Record<string, string | undefined>> => {
    if (!PANE_ID.test(pane)) throw new Error(`${pane} is not a herdr pane id`);
    return (JSON.parse(await herdr('pane', 'get', pane)) as { result: { pane: Record<string, string | undefined> } }).result.pane;
  };
  return {
    async open(pane, text) {
      let agent: string | undefined;
      try { agent = (await paneInfo(pane))['agent']; } catch { throw new TypeRefusal('no-pane', `herdr has no pane ${pane}`); }
      let box = await readBox(pane, agent);
      for (let n = 0; box.state === 'DRAFT' && shows(box.text, sent.get(pane)) && n < SETTLE_READS; n++) {
        await pause(SETTLE_MS);
        box = await readBox(pane, agent);
      }
      if (box.state === 'NO-BOX') throw new TypeRefusal('wrong-harness', `pane ${pane} shows no input box, so nothing was sent`);
      if (box.state === 'DRAFT' && shows(box.text, sent.get(pane))) throw new TypeRefusal('busy', `the input box in pane ${pane} still shows the approval sent before, so nothing was sent: once it clears, answer again`);
      if (box.state === 'DRAFT') throw new TypeRefusal('busy', `the input box in pane ${pane} holds a draft you typed, so nothing was sent: send or clear it, then answer again`);
      return async () => {
        await herdr('agent', 'prompt', pane, text);
        sent.set(pane, text);
      };
    },
    async describe(pane) {
      try {
        const p = await paneInfo(pane);
        const label = async (kind: 'tab' | 'workspace', id: string | undefined): Promise<string | undefined> => {
          if (!id) return undefined;
          try { return (JSON.parse(await herdr(kind, 'get', id)) as { result: Record<string, { label?: string }> }).result[kind]?.label || undefined; } catch { return undefined; }
        };
        const place: ApprovalPlace = { agent: p['agent'] || undefined, title: p['terminal_title_stripped'] || undefined, tab: await label('tab', p['tab_id']), workspace: await label('workspace', p['workspace_id']) };
        return Object.fromEntries(Object.entries(place).filter(([, v]) => v)) as ApprovalPlace;
      } catch {
        return {};
      }
    },
  };
}
