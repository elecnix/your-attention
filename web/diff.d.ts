export type DiffPart = ['same' | 'del' | 'add', string];
export type DiffRow =
  | { kind: 'same' | 'del' | 'add'; text: string; o?: number; n?: number }
  | { kind: 'edit'; o?: number; n?: number; before: string; after: string; parts: DiffPart[] }
  /** Unchanged lines out of view. `rows` holds them when the diff has them. */
  | { kind: 'gap'; count: number; rows?: DiffRow[]; section?: string };
export interface FileDiff {
  path: string;
  oldPath?: string;
  status: 'changed' | 'added' | 'removed' | 'renamed';
  added: number;
  removed: number;
  rows: DiffRow[];
  /** The file's part of the patch, which Copy gives. */
  copy: string;
  /** What to show in place of rows, such as for a binary file. */
  note?: string;
  /** False when the text gave no line numbers. */
  numbers?: false;
}
export const CONTEXT: number;
export const LARGE_ROWS: number;
export const DIFF_PREFERENCES: import('./preferences.js').PreferenceOwner;
export function wordParts(before: string, after: string): DiffPart[] | null;
export function textDiff(path: string, before: string, after: string): FileDiff;
export function parsePatch(source: string): FileDiff[] | undefined;
export function filesOf(input: { file?: string; before?: string; after?: string; patch?: string }): FileDiff[] | undefined;
export function isProse(path: string): boolean;
