// A test reporter that writes one JSON line per top-level suite or test of a run: its file, its name and its
// milliseconds. The unit tier runs every file in one process, so the spec and TAP reports name no file, and this one
// is how a run says what each file cost on that runner. CI writes it beside the TAP report of each unit job and keeps it
// as an artifact; `scripts/unit-weights-from-times.ts` turns those files into the table that splits the tier.
import type { TestEvent } from 'node:test/reporters';

export default async function* timingReporter(source: AsyncIterable<TestEvent>): AsyncGenerator<string> {
  for await (const event of source) {
    if ((event.type !== 'test:pass' && event.type !== 'test:fail') || event.data.nesting !== 0 || event.data.file === undefined) continue;
    yield `${JSON.stringify({ file: event.data.file, name: event.data.name, ms: event.data.details.duration_ms })}\n`;
  }
}
