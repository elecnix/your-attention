// The tail of the staging Worker, kept as it arrives. `wrangler tail --format json` prints each event as JSON over many
// lines, so this cuts the stream into events and writes each one at once: the whole event on one line of the raw file,
// which the parsers read and which stays on the runner, and a short redacted line in the folder the workflow uploads.
// A step that fails a moment after the tail attaches still leaves what the Worker said about it.
import fs from 'node:fs';
import { redact } from './measure-sealed-lib.ts';

/** Takes the stream in any pieces and calls `event` with each whole JSON object in it. Text between objects is dropped. */
export function eventSplitter(event: (e: Record<string, any>) => void): (chunk: string) => void {
  let text = '';
  let depth = 0;
  let quoted = false;
  let escaped = false;
  return (chunk) => {
    for (const c of chunk) {
      if (depth === 0) {
        if (c === '{') { depth = 1; text = c; }
        continue;
      }
      text += c;
      if (quoted) {
        if (escaped) escaped = false;
        else if (c === '\\') escaped = true;
        else if (c === '"') quoted = false;
        continue;
      }
      if (c === '"') quoted = true;
      else if (c === '{') depth++;
      else if (c === '}' && --depth === 0) {
        try { event(JSON.parse(text)); } catch { /* braces in a message that is no event */ }
        text = '';
      }
    }
  };
}

/**
 * What the artifact keeps of an event: enough to say why a request failed, and no header, query or body. A run of the
 * repository can be downloaded by anyone signed in to GitHub, so each secret of the run and anything as long as a token
 * is replaced.
 */
export function evidence(e: Record<string, any>, secrets: string[]): Record<string, unknown> {
  const clean = (v: unknown): string => redact(typeof v === 'string' ? v : JSON.stringify(v) ?? '', secrets).replace(/[A-Za-z0-9_-]{32,}/g, '***');
  const req = e.event?.request;
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(req?.headers ?? {})) headers[k.toLowerCase()] = String(v);
  let path: string | undefined;
  try { path = clean(new URL(req.url).pathname); } catch { /* an alarm or a socket message has no address */ }
  return {
    at: e.eventTimestamp,
    method: req?.method,
    path,
    id: headers['x-measure-id'],
    status: e.event?.response?.status,
    outcome: e.outcome,
    cpuMs: e.cpuTime ?? e.cpuTimeMs,
    exceptions: (e.exceptions ?? []).map((x: any) => ({ name: clean(x?.name), message: clean(x?.message) })),
    logs: (e.logs ?? []).map((l: any) => ({ level: l?.level, message: clean(l?.message) })),
  };
}

/** A writer of both files. Each line reaches the disk before the next event is read. */
export function tailWriter(rawFile: string, evidenceFile: string, secrets: string[]): (chunk: string) => void {
  return eventSplitter((e) => {
    fs.appendFileSync(rawFile, `${JSON.stringify(e)}\n`, { mode: 0o600 });
    fs.appendFileSync(evidenceFile, `${JSON.stringify(evidence(e, secrets))}\n`);
  });
}
