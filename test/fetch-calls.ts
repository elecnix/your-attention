// A stand-in for the network in a test that reads what the inbox sent: each call is recorded, and the answer is the
// test's. Webhook, push and subscribe tests all need the same few lines, so they share them here.
export interface RecordedCall {
  url: string;
  headers: Headers;
  body: string;
}

/** A `fetch` that records each call into `calls` and answers `answer`, 204 by default, which most deliveries accept. A
 * webhook that reads a JSON body gets one from `answer.body`. */
export function recordingFetch(calls: RecordedCall[], answer: { status?: number; body?: string } = {}): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), headers: new Headers(init?.headers), body: String(init?.body ?? '') });
    return new Response(answer.body ?? null, { status: answer.status ?? 204 });
  }) as typeof fetch;
}
