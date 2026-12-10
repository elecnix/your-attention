// Checks a Mermaid diagram with mermaid's own parser, the version the page draws with.
// It runs in Node only: your own inbox checks with it, and for a hosted inbox the posting client does. The Worker never
// imports it, so neither mermaid nor the Node logger below reaches the Durable Object's bundle.
// It loads mermaid on the first diagram, so an inbox that never sees one never pays for it.
import type { DiagramCheck } from '../core/diagrams.ts';
import { createLog } from '../log.ts';

/** Pinned exactly in package.json. web/components.js loads the same version. */
export const MERMAID_VERSION = '12.4.0';
/** The settings the page draws with. The theme changes only colors, so the check leaves it out. Mermaid 12 lays out with
 * ELK by default, so both builds name dagre to draw as 11 did. */
export const MERMAID_CONFIG = { startOnLoad: false, securityLevel: 'strict', layout: 'dagre', look: 'classic' } as const;

type Mermaid = (typeof import('mermaid'))['default'];
let loading: Promise<Mermaid> | undefined;
// mermaid keeps the diagram it parses in module state, so one parse runs at a time.
let queue: Promise<unknown> = Promise.resolve();
// A patch checks the card's other diagrams again, so recent results are kept.
const recent = new Map<string, string | undefined>();
const RECENT = 200;
const log = createLog('mermaid-check');

/** Mermaid's own words for a diagram it refuses, or undefined when the parse crashed and so judged nothing. Mermaid
 * reports a diagram's fault with an Error of its own: a parse error, an unknown diagram type or a limit. An error the
 * JavaScript engine raised, such as the ReferenceError a box's color throws where Node has no `window`, is a fault of
 * this check, not of the diagram, and the agent never reads it. */
export function mermaidFault(e: unknown): string | undefined {
  if (e instanceof ReferenceError || e instanceof TypeError || e instanceof RangeError) return undefined;
  return String((e as Error)?.message ?? e).trim();
}

async function load(): Promise<Mermaid> {
  // Without a DOM, DOMPurify has neither sanitize nor addHook, and mermaid's parser calls both on labels.
  // A DOMPurify that finds no usable DOM returns the text it gets, and these do the same. They change no global.
  const { default: DOMPurify } = await import('dompurify');
  if (!DOMPurify.isSupported) Object.assign(DOMPurify, { sanitize: (dirty: string) => dirty, addHook: () => {} });
  const { default: mermaid } = await import('mermaid');
  mermaid.initialize(MERMAID_CONFIG);
  return mermaid;
}

/** The diagram type mermaid detects, such as sequence, so a crash that a later mermaid brings names the parser it hit. */
function diagramType(mermaid: Mermaid, source: string): string {
  try {
    return mermaid.detectType(source);
  } catch {
    return 'undetected';
  }
}

async function parse(source: string): Promise<string | undefined> {
  const mermaid = await (loading ??= load());
  // The page refuses to draw a diagram over maxTextSize, and the parser does not check it.
  const max = mermaid.mermaidAPI.getConfig().maxTextSize ?? 50_000;
  if (source.length > max) return `A diagram takes at most ${max} characters, and this one has ${source.length}.`;
  try {
    await mermaid.parse(source);
    return undefined;
  } catch (e) {
    const fault = mermaidFault(e);
    // A crash lets the diagram through: the page draws it, and a page that cannot sends the card back to its agent.
    if (fault === undefined) log(`mermaid ${MERMAID_VERSION} crashed on a ${diagramType(mermaid, source)} diagram of ${source.length} characters, which goes to the page unchecked:`, `${(e as Error).name}: ${(e as Error).message}`);
    return fault;
  }
}

export const checkMermaid: DiagramCheck = Object.assign(async (source: string): Promise<string | undefined> => {
  if (recent.has(source)) return recent.get(source);
  const next = queue.then(() => parse(source));
  queue = next.catch(() => undefined);
  const result = await next;
  recent.set(source, result);
  if (recent.size > RECENT) recent.delete(recent.keys().next().value as string);
  return result;
}, { version: MERMAID_VERSION });
