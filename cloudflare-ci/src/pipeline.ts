// The pipeline of the trial: one cached install, then typecheck and the unit tier in parallel from its snapshot.
// Each command prints a UTC time when it starts and when it ends, so the time a runner needs to boot and check out the
// source can be read against the start of its Workflow step.
import { CIWorkflow, cloudflareArtifacts } from '@cloudflare/ci';
import type { CiContext, CiParams, CloudflareArtifacts } from '@cloudflare/ci';
import type { WorkflowEvent, WorkflowStep } from 'cloudflare:workers';

const timed = (command: string) =>
  `date -u '+start %FT%T.%3NZ' && ${command} && date -u '+end %FT%T.%3NZ'`;

// The SDK keeps only the end of a failed runner's output, so a failing test printed earlier is lost. This runs the
// command into a file, prints the whole file, then prints each failure and the totals again as the last lines.
const failuresLast = (command: string) =>
  `( ${command} > /tmp/check.log 2>&1; rc=$?; cat /tmp/check.log; echo '=== failures, repeated'; ` +
  `grep -A25 -E '^ *not ok [0-9]+ - ' /tmp/check.log | grep -v '# SKIP' | head -n 200; ` +
  `grep -E '^# (tests|pass|fail|skipped|duration_ms) ' /tmp/check.log; exit $rc )`;

// No retries: a retried step would hide a flaky test and count its time twice.
const config = { retries: { limit: 0, delay: 1000 }, timeout: 20 * 60 * 1000 };

export class CI extends CIWorkflow {
  static override getProvider() {
    return cloudflareArtifacts({ owner: 'ya-ci-trial', repo: 'your-attention-trial' });
  }

  protected override async pipeline(
    _event: WorkflowEvent<CiParams<CloudflareArtifacts>>,
    _step: WorkflowStep,
    ci: CiContext,
  ): Promise<void> {
    const deps = await ci.runner({
      name: 'install',
      command: timed('npm ci'),
      cache: { inputs: ['package.json', 'package-lock.json'] },
      config,
    });
    await Promise.all([
      deps.runner({ name: 'typecheck', command: timed('ci-run npm run typecheck'), config }),
      deps.runner({ name: 'unit', command: timed(failuresLast('ci-run npm run test:unit')), config }),
    ]);
  }
}
