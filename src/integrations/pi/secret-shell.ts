// How pi's commands reach a session's grants. pi runs the first tool an extension registers under a name, so the `bash`
// this extension registers runs only until another extension leaves its own `bash` registered first, and pi-bg-tasks,
// which an operator installs for its background jobs, does exactly that. A session whose `bash` belongs to another
// extension reads from that tool's shell instead, so this module gives it the grants there: the shell reads them from
// this process's socket, once, with a one-time token, and every byte the command prints goes through a masker, the same
// way the Claude Code channel serves its own Bash tool. The value crosses the socket into the shell's memory, and never
// touches a file, argv, or the extension's own environment.
import { spawn } from 'node:child_process';
import { READER_SCRIPT } from '../claude/secret-env-paths.ts';
import { ask, shellQuote, serveSecrets } from '../claude/secret-socket.ts';
import { READER } from '../claude/secret-hook.ts';
import type { SecretRequests } from '../secrets.ts';

/** One tool as pi reports it to `getAllTools()`, with the extension that registered it. */
export interface ToolInfo {
  name: string;
  sourceInfo?: { path?: string };
}

/** Which extension's `bash` pi runs, from the source of each registration pi reports to `getAllTools()`. */
export type BashOwner = 'ours' | 'another' | 'unknown';

/** Whether pi runs this extension's `bash`. pi keeps the first registration of a name across extensions, so when the
 * `bash` pi would run answers another extension's source, this extension's tool never runs. `unknown` covers a pi that
 * cannot say: an older one, or one that lists no `bash` at all. */
export function whoRunsBash(tools: ToolInfo[]): BashOwner {
  const bash = tools.find((t) => t.name === 'bash')?.sourceInfo?.path;
  const mine = tools.find((t) => t.name === 'card_post')?.sourceInfo?.path;
  if (!bash || !mine) return 'unknown';
  return bash === mine ? 'ours' : 'another';
}

/** The tools that run a shell command of the model's: pi's `bash`, and the `bash_bg` that pi-bg-tasks adds for a job
 * that outlives the turn. A grant reaches a command through whichever of them the session runs. */
export const SHELL_TOOLS = ['bash', 'bash_bg'];

/** The shell tools pi lists whose registration is not this extension's own, so its spawn hook never reaches them. */
export function shellToolsLeftOut(tools: ToolInfo[]): string[] {
  const mine = tools.find((t) => t.name === 'card_post')?.sourceInfo?.path;
  return tools
    .filter((t) => SHELL_TOOLS.includes(t.name) && t.sourceInfo?.path !== mine)
    .map((t) => t.name)
    .sort();
}

/** Whether this process can run the reader and the masker of a rewritten command: a Node or Bun that strips types runs
 * them from a checkout, and the standalone executable a package manager builds cannot, since it runs pi again. */
export function canRunReader(execPath: string = process.execPath): boolean {
  const name = execPath.split(/[\\/]/).pop()?.toLowerCase().replace(/\.exe$/, '') ?? '';
  return name === 'node' || name === 'nodejs' || name === 'bun';
}

/** A shell that reads the session's grants for whichever `bash` pi runs. */
export interface SecretShell {
  /** `command` rewritten to read the session's grants first, or undefined while the session holds none, so a command
   * that needs no secret runs as the model wrote it. `maskOutput` adds the masker process that pi's foreground bash
   * cannot use, since it stops reading at the shell's exit: a foreground command relies on the extension's
   * `tool_result` mask, and a background job, whose output lands in a log, passes through the masker. Throws, with the
   * reason to show the model, when a grant is live and the command cannot read it: running on without it fails as an
   * expired login, not as an absent code. */
  apply(command: string, maskOutput: boolean): Promise<string | undefined>;
  close(): void;
}

/** Whether the reader runs on this machine at all, before a grant depends on it: it runs once with no token and prints
 * the line that fails a command, which needs the same runtime and the same masker script a real command does. */
function readerRuns(): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(READER[0]!, [READER_SCRIPT, '', ''], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    const timer = setTimeout(() => { child.kill(); resolve(false); }, 10_000);
    child.stdout?.on('data', (d) => { out += String(d); });
    child.on('error', () => { clearTimeout(timer); resolve(false); });
    child.on('close', () => { clearTimeout(timer); resolve(out.includes('did not reach the command')) });
  });
}

/** Serve the grants of `agent` on the socket of the session, for a `bash` that another extension owns. `why` is set
 * when this machine cannot place a value where the answer says it goes, so the answer can say so. */
export async function startSecretShell(secrets: SecretRequests, session: string, agent: string): Promise<{ shell: SecretShell } | { why: string }> {
  if (process.platform === 'win32') return { why: 'this pi runs on Windows, where the session reads secrets from no socket' };
  if (!canRunReader()) return { why: 'this pi runs as a compiled executable, so its commands cannot run the script that reads a secret' };
  // The socket of a pi session, keyed apart from a Claude Code session that happens to share its id.
  let served;
  try {
    served = await serveSecrets(secrets, agent, `pi:${session}`);
  } catch (e) {
    return { why: (e as Error).message };
  }
  if (!(await readerRuns())) {
    served.close();
    return { why: 'the script that reads a secret does not run under this pi' };
  }
  const reader = READER.map(shellQuote).join(' ');
  return {
    shell: {
      async apply(command: string, maskOutput: boolean): Promise<string | undefined> {
        if (!secrets.holds(agent)) return undefined;
        // A resumed pi in another terminal serves the same path with grants that are not ours, since the path is the
        // session's. The process that is about to hand over a value takes it back, so the command above reads it.
        if (!served.owns() && !(await served.rebind())) throw new Error('another process of this session holds the secrets socket, and this one could not take it back');
        const reply = await ask(served.path, { op: 'token' });
        const token = reply?.['token'];
        if (typeof token !== 'string') throw new Error('the process that holds the secrets of this session did not answer, so the command would have run without its variables');
        // The token goes into a variable of the command, so a `set -x` or a printed command shows its name rather than
        // its value, and the shell expands it once. The socket hands it out once, and forgets it after 30 minutes.
        // The command keeps its own shell, so a `cd` or a function it defines behaves as before.
        return `__ya_token=${shellQuote(token)}\neval "$(${reader} ${shellQuote(served.path)} "$__ya_token"${maskOutput ? '' : ' no-mask'})" && {\n${command}\n}\nunset __ya_token`;
      },
      close(): void { served.close(); },
    },
  };
}
