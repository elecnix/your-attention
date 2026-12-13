// Measurement pipeline of the trial, without snapshots. `@cloudflare/ci` snapshots every successful runner to R2, cache
// or not, so until the Worker has R2 keys this Workflow drives the same sandbox image through the Sandbox SDK: two
// runners in parallel, each with its own checkout and `npm ci`, then typecheck or the unit tier.
import { cloudflareArtifacts } from '@cloudflare/ci/worker/source-control';
import { getSandbox } from '@cloudflare/sandbox';
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';

const MINUTE = 60 * 1000;

export class Measure extends WorkflowEntrypoint<any> {
  override async run(event: WorkflowEvent<unknown>, step: WorkflowStep) {
    const adapter = cloudflareArtifacts({ owner: 'ya-ci-trial', repo: 'your-attention-trial' });
    const parsed = await adapter
      .create(this.env)
      .receiveEvent({ body: JSON.stringify(event.payload), headers: new Headers() });
    if (parsed?.type !== 'run') throw new Error('not a push of the trial repository');
    const { owner, repo, sha, providerData } = parsed.params;

    const runner = (name: string, command: string) =>
      step.do(name, { retries: { limit: 0, delay: 1000 }, timeout: 25 * MINUTE }, async () => {
        const at: Record<string, number> = { stepStart: Date.now() };
        const { remote, token } = (await adapter
          .create(this.env)
          .getSourceCheckout({ owner, repo, sha, providerData })) as { remote: string; token: string };
        const sandbox = getSandbox(this.env.SANDBOX, `${name}-${crypto.randomUUID()}`, {
          transport: 'rpc',
          enableDefaultSession: false,
          containerTimeouts: { portReadyTimeoutMS: MINUTE },
        });
        const run = async (label: string, script: string, env?: Record<string, string>) => {
          const proc = await sandbox.startProcess(`(${script}) > /tmp/${label}.log 2>&1`, {
            cwd: '/',
            env: { CI: 'true', ...env },
            autoCleanup: false,
          });
          const { exitCode } = await proc.waitForExit(20 * MINUTE);
          at[label] = Date.now();
          const tail = (await sandbox.exec(`tail -c 6000 /tmp/${label}.log`, { cwd: '/' })).stdout;
          if (exitCode !== 0) throw new Error(`${name}: ${label} exited ${exitCode} at ${JSON.stringify(at)}\n${tail}`);
          return tail;
        };
        try {
          const spec = (await sandbox.exec('nproc; grep MemTotal /proc/meminfo; node -v', { cwd: '/' })).stdout;
          at['boot'] = Date.now();
          // The same checkout as the SDK's: a depth-1 fetch of the commit, copied to /workspace without .git.
          await run(
            'source',
            [
              'git init -q /tmp/ci-source',
              `git -C /tmp/ci-source remote add origin '${remote}'`,
              `git -c http.extraHeader="Authorization: Bearer $SOURCE_CONTROL_TOKEN" -C /tmp/ci-source fetch --depth=1 origin ${sha}`,
              'git -C /tmp/ci-source checkout -q --detach FETCH_HEAD',
              'mkdir -p /workspace',
              'tar --exclude=.git -C /tmp/ci-source -cf - . | tar -C /workspace -xf -',
            ].join(' && '),
            { SOURCE_CONTROL_TOKEN: token },
          );
          await run('install', 'cd /workspace && npm ci');
          const tail = await run('command', `cd /workspace && ${command}`);
          return { sha, spec, at, tail };
        } finally {
          await sandbox.destroy();
        }
      });

    return await Promise.all([runner('typecheck', 'npm run typecheck'), runner('unit', 'npm run test:unit')]);
  }
}
