// The terminal client's picker for Forward and Hand over: the agents, the person's note, and the answer that goes with the
// card. It holds state and reads keys. view.ts draws it and app.ts sends it, as the page's ForwardDialog does.
import type { Card } from '../core/types.ts';
import type { KeyEvent } from './input.ts';
import { graphemes, sanitize } from './text.ts';

/** The longest note the inbox takes, which the page's dialog caps at the same length. */
export const MAX_NOTE = 2000;

export interface PassAgent { id: string; name: string; facts: string; state: string }
export type PassingAnswer = { values: Record<string, unknown>; comment: string; version: number };

export interface Pass {
  mode: 'forward' | 'hand-over';
  card: Card;
  /** The name of the agent that has the card. */
  holder: string;
  agents: PassAgent[];
  /** The row the person picked, or -1 before they pick one, so a second Enter on the card's button sends nothing. */
  picked: number;
  note: string;
  answer: PassingAnswer | null;
  /** The form holds a field only the asking session can use, so the answer stays on the card. */
  stays: boolean;
  busy: boolean;
  error?: string | undefined;
}

/** A name as the picker draws it, on one line: an agent reports its own, so it may hold anything. */
const oneLine = (s: string): string => sanitize(s).replace(/\n/g, ' ');

export const newPass = (p: Pick<Pass, 'mode' | 'card' | 'holder' | 'agents' | 'answer' | 'stays' | 'note'>): Pass => ({
  ...p,
  holder: oneLine(p.holder),
  agents: p.agents.map((a) => ({ id: a.id, name: oneLine(a.name), facts: oneLine(a.facts), state: oneLine(a.state) })),
  note: p.note.slice(0, MAX_NOTE),
  picked: -1,
  busy: false,
});

/** What a key does to the picker: send it, close it, or draw it again. */
export function passKey(p: Pass, ev: KeyEvent): 'send' | 'close' | 'draw' {
  if (ev.name === 'escape') return 'close';
  if (p.busy) return 'draw';
  if (ev.name === 'enter') {
    if (p.agents[p.picked]) return 'send';
    p.error = 'Pick an agent with ↑ ↓ first.';
    return 'draw';
  }
  if (ev.name === 'up' || ev.name === 'down') {
    p.picked = Math.max(0, Math.min(p.agents.length - 1, p.picked + (ev.name === 'down' ? 1 : -1)));
    p.error = undefined;
  } else if (ev.name === 'backspace') p.note = graphemes(p.note).slice(0, -1).join('');
  else if (ev.text && !ev.ctrl && !ev.alt) passText(p, ev.text);
  return 'draw';
}

/** Typed or pasted text joins the note, on one line. */
export function passText(p: Pass, text: string): void {
  // eslint-disable-next-line no-control-regex
  p.note = (p.note + text.replace(/[\x00-\x1f\x7f]+/g, ' ')).slice(0, MAX_NOTE);
}
