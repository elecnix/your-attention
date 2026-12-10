// Reads server-sent events out of a stream's text. It lives apart from the integration harness, so a unit test can use it
// without the harness, whose leak check would judge the whole unit process.

/** One complete server-sent event out of a buffer, and what follows it, or undefined while none has arrived whole. A chunk
 * of a stream can carry several frames, so a reader takes what it holds before it reads again. `data` is undefined for a
 * frame that carries no value, such as a keepalive comment or an empty one, which a reader skips. */
export function takeFrame(buf: string): { data: string; rest: string } | undefined {
  // A keepalive comment or an empty frame carries no event. A reader skips those and looks at the next one, so a chunk
  // that starts with one still yields the event behind it.
  for (;;) {
    const end = buf.indexOf('\n\n');
    if (end < 0) return undefined;
    const line = buf.slice(0, end).split('\n').find((l) => l.startsWith('data: '));
    const data = line === undefined ? '' : line.slice(6);
    const rest = buf.slice(end + 2);
    if (data) return { data, rest };
    buf = rest;
  }
}
