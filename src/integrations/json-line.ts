/** A tool result as the model reads it: a string as it is, and anything else as JSON on one line, since indentation
 * costs tokens and tells a model nothing. */
export const jsonLine = (value: unknown): string => (typeof value === 'string' ? value : JSON.stringify(value) ?? 'null');
