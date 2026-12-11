// Loaded with `--import` in the diagnostic for the slow Windows shard of #561. It samples how late the event loop runs
// every 10 ms, and writes the histogram to the file `LOOP_DELAY_OUT` names when the process exits, in milliseconds.
import fs from 'node:fs';
import { monitorEventLoopDelay } from 'node:perf_hooks';

const histogram = monitorEventLoopDelay({ resolution: 10 });
histogram.enable();
process.on('exit', () => {
  histogram.disable();
  const ms = (nanoseconds: number): number => Math.round(nanoseconds / 1e4) / 100;
  const out = process.env['LOOP_DELAY_OUT'];
  if (out) fs.writeFileSync(out, `${JSON.stringify({ mean: ms(histogram.mean), p50: ms(histogram.percentile(50)), p99: ms(histogram.percentile(99)), max: ms(histogram.max) })}\n`);
});
