// What a card's attachments are called, the type a name gives, and how many a card takes. A type that an agent states or
// an address answers with is in attachment-type.ts.
import { statedAttachmentType } from './attachment-type.ts';
import { InboxError } from './errors.ts';
import type { Attachment, NewAttachment } from './types.ts';

const MAX_ATTACHMENTS = 10;

/** A Map, because an extension comes from an agent, and an object would answer `constructor` with one of its own members. */
const TYPES_BY_EXTENSION = new Map(Object.entries({
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', pdf: 'application/pdf',
  md: 'text/markdown', markdown: 'text/markdown', txt: 'text/plain', log: 'text/plain', csv: 'text/csv', json: 'application/json',
  html: 'text/html', htm: 'text/html',
}));

/** Refuses what is not a list, and a list longer than a card takes. */
export function checkAttachmentCount(files: unknown): asserts files is NewAttachment[] {
  if (!Array.isArray(files) || files.length > MAX_ATTACHMENTS) throw new InboxError(400, `a card takes at most ${MAX_ATTACHMENTS} attachments`);
}

/** The file a `ref` stands for: one the card has, as the card stores it, or one of `uploaded`. A post and a preview
 * refuse any other in the same words. */
export function refAttachment(ref: Attachment, at: string, stored: Attachment[] | undefined, uploaded?: ReadonlySet<string>): Attachment {
  const kept = stored?.find((a) => a.id !== undefined && a.id === ref.id);
  if (kept) return kept;
  if (ref.id && uploaded?.has(ref.id)) return ref;
  throw new InboxError(400, `${at}: ref must name a file this card already has`);
}

/** The name an agent gives a file, with no path or control characters, or nothing when it gives none. */
export function cleanName(name: unknown): string {
  return name ? String(name).replace(/[\\/\x00-\x1f]/g, '_').slice(0, 120) : '';
}

/** The name a URL attachment takes from its address when the agent gave none: the last segment of its path, decoded,
 * or `file`. A segment the inbox cannot decode throws, and the post is refused. */
export function attachmentName(src: string): string {
  return decodeURIComponent(new URL(src).pathname.split('/').pop() || 'file');
}

/** The attachments a post would store, by name and type, as far as the card alone says: a client reads them before it
 * sends the card, and the inbox asks an address nothing, so an address with no type or extension reads as no picture. */
export function plannedAttachments(files: NewAttachment[], stored?: Attachment[]): { name: string; type: string }[] {
  return files.flatMap((f, i) => {
    if (!f || typeof f !== 'object') return [];
    const src = String(f.src ?? '');
    // A post stores the bytes of a data: entry, and passes over any `ref` beside them.
    if (f.ref && !/^data:/.test(src)) return [refAttachment(f.ref, `attachment ${i + 1}`, stored)];
    let name = cleanName(f.name);
    if (!name) {
      try { name = /^data:/.test(src) ? `attachment-${i + 1}` : attachmentName(src); } catch { return []; }
    }
    return [{ name, type: statedAttachmentType(f.type) ?? (/^data:([\w.+-]+\/[\w.+-]+)/.exec(src)?.[1]?.toLowerCase() ?? typeFromName(name)) }];
  });
}

/** Each attachment of a card by name and type, which a body's Image check reads: a name a picture holds draws there, and a
 * name another attachment holds is refused in its own words. */
export function namedAttachments(files: { name: string; type?: string }[]): { name: string; type: string }[] {
  return files.map((f) => ({ name: f.name, type: attachmentType(f) }));
}

/** The type of a file by its extension, or application/octet-stream for an extension the inbox does not know. */
export function typeFromName(name: string): string {
  return TYPES_BY_EXTENSION.get(name.split('.').pop()?.toLowerCase() ?? '') ?? 'application/octet-stream';
}

/** A file's type, or the type its name gives when an agent sent it as application/octet-stream. */
export function attachmentType(file: { name: string; type?: string }): string {
  return !file.type || file.type === 'application/octet-stream' ? typeFromName(file.name) : file.type;
}
