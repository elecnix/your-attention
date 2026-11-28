// Reads a GitHub Actions workflow, which has two or three jobs and no reusable structure worth a YAML dependency.
// A Windows checkout may turn the line ends into CRLF.
export function workflowJobs(workflow: string): Map<string, string> {
  const text = workflow.replace(/\r\n/g, '\n');
  const body = text.slice(text.indexOf('\njobs:\n') + 7);
  const out = new Map<string, string>();
  for (const m of body.matchAll(/^ {2}([\w-]+):\n((?:(?: {4}.*)?\n)*)/gm)) out.set(m[1]!, m[2]!);
  return out;
}
