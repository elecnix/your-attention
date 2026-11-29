import type { Template } from '../src/core/types.ts';

/** One row of the list: a template or a widget, its newest version, and who saved that version. */
export interface SavedRow {
  kind: 'template' | 'widget';
  name: string;
  /** The newest version's number. */
  version: number;
  /** How many versions the name keeps. */
  versions: number;
  /** The agent that saved the newest version, or null for one saved before the inbox kept it. */
  agent: string | null;
  /** When the newest version was saved, in epoch milliseconds. */
  at: number;
}

/** The rows of the list, one kind at a time, the name saved most recently first. A built-in widget belongs to the inbox,
 * so no agent saved it and it earns no row. */
export function savedRows(templates: readonly Template[] | undefined | null, widgets: readonly Template[] | undefined | null): { templates: SavedRow[]; widgets: SavedRow[] };

/** Each `{{name}}` of a source, once, in the order the source first uses it. */
export function placeholders(source: string): string[];

/** A made-up value for each placeholder. Its own name, so a reader sees where each value landed. */
export function sampleValues(source: string): Record<string, string>;

/** What the page sends to `POST /v1/preview` to see a version filled in. */
export function previewRequest(kind: SavedRow['kind'], name: string, version: number, source: string): { card: { title: string; template?: { name: string; version: number; vars: Record<string, string> }; body?: string } };
