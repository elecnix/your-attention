// Reads a GitHub Actions workflow, which has two or three jobs and no reusable structure worth a YAML dependency.
// A Windows checkout may turn the line ends into CRLF.
export function workflowJobs(workflow: string): Map<string, string> {
  const text = workflow.replace(/\r\n/g, '\n');
  const body = text.slice(text.indexOf('\njobs:\n') + 7);
  const out = new Map<string, string>();
  for (const m of body.matchAll(/^ {2}([\w-]+):\n((?:(?: {4}.*)?\n)*)/gm)) out.set(m[1]!, m[2]!);
  return out;
}

/**
 * The lines of a job block that run something, with its comment lines dropped. A step that puts a file on the PATH may
 * name it on the dash line, on the line after `run:`, or inside a `run: |` block, so a check for a name reads every
 * line that is not a comment, rather than one shape of a `run:` line.
 */
export function commands(block: string): string {
  return block.split('\n').filter((line) => !/^\s*#/.test(line)).join('\n');
}
