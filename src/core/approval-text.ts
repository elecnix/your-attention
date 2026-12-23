// The rules of a sentence the inbox types into a pane. The agent's sentence, the person's edit of it and the text a
// carrier opens all pass this one function, so none of them can hold what another could not.
import { InboxError } from './errors.ts';

export const MAX_APPROVAL_CHARS = 1000;

/** The sentence as given, or a refusal that starts with `at`, such as `approval 1`. It changes nothing in the text. */
export function approvalText(text: unknown, at: string): string {
  if (typeof text !== 'string' || !text.trim()) throw new InboxError(400, `${at}: text must be the message to send`);
  if (text.length > MAX_APPROVAL_CHARS) throw new InboxError(400, `${at}: text must be at most 1,000 characters`);
  // herdr reads an argument that starts with a dash as an option, and takes no -- before the text.
  if (text.startsWith('-')) throw new InboxError(400, `${at}: text must not start with a dash`);
  return text;
}
