/** What the OpenUI parser reads of a body: what @openuidev/lang-core's parse returns, and the page's Renderer reports. */
export interface Parsed {
  root: unknown;
  meta: { incomplete: boolean; statementCount: number; unresolved: string[]; errors: { statementId?: string; message: string }[] };
}
export function bodyFaults(body: string, parsed: Parsed): string[];
export function fallbackSources(body: string, parsed: Parsed): { partial: string | undefined; whole: string };
/** The pictures a body draws with Image, wherever they sit in the tree. A prop that is no literal reads as undefined. */
export function bodyImages(parsed: Parsed): { statement: string; alt: unknown; src: unknown; width: unknown }[];
/** What keeps a FileDiff from drawing a diff. */
export function diffFaults(parsed: Parsed): string[];
/** What keeps an Image from drawing a picture, given every attachment of the card by name and type. */
export function imageFaults(parsed: Parsed, files: { name: string; type: string }[] | undefined): string[];
