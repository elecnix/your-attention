// The error every refusal of the inbox is, with the HTTP status the handler answers. It has its own file so a
// capability module can throw it without loading inbox.ts, which loads the list of capabilities.

export class InboxError extends Error {
  readonly status: number;
  /** Seconds until a refused request may succeed, for a 429's retry-after header. */
  readonly retryAfter: number | undefined;
  constructor(status: number, message: string, retryAfter?: number) {
    super(message);
    this.status = status;
    this.retryAfter = retryAfter;
  }
}
