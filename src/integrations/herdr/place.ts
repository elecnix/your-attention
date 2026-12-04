// The herdr workspace and tab a pane sits in, by the labels herdr shows, so a card
// can tell the person where to find its agent when "Open session" does not work.
import { execFile } from 'node:child_process';
import type { Origin } from '../../core/types.ts';
import type { Herdr } from './blocked.ts';

const runHerdr: Herdr = (...args) => new Promise((resolve, reject) => {
  execFile(process.env['HERDR_BIN_PATH'] ?? 'herdr', args, { timeout: 2000 }, (err, out) => (err ? reject(err) : resolve(out)));
});

/** Looked up at each post, because the person can move or rename tabs while the agent runs. Empty when herdr does not answer. */
export async function herdrPlace(pane: string | undefined, herdr: Herdr = runHerdr): Promise<Pick<Origin, 'herdrWorkspace' | 'herdrTab'>> {
  if (!pane || !/^[\w:]+$/.test(pane)) return {};
  try {
    const at = (JSON.parse(await herdr('pane', 'current', '--pane', pane)) as { result: { pane: { tab_id: string; workspace_id: string } } }).result.pane;
    const tab = (JSON.parse(await herdr('tab', 'get', at.tab_id)) as { result: { tab: { label?: string } } }).result.tab;
    const workspace = (JSON.parse(await herdr('workspace', 'get', at.workspace_id)) as { result: { workspace: { label?: string } } }).result.workspace;
    return { herdrWorkspace: workspace.label || undefined, herdrTab: tab.label || undefined };
  } catch {
    return {};
  }
}

/** How often a watch reads the pane again, so a session the person moves to another workspace is grouped where it runs
 * now. The label a person reads moves rarely, and each read is three herdr calls. */
const WATCH_EVERY_MS = 60_000;

/** The workspace label of a pane, read ahead of the moment it is asked for: a connection builds its origin synchronously
 * every 20 seconds, and herdr answers over a child process. The first call starts a read, a call after the interval starts
 * another, and the getter answers the last label it saw, or nothing before the first answer and after a pane herdr cannot
 * place. Nothing is asked of herdr without a pane. */
export function workspaceWatch(pane: string | undefined, herdr: Herdr = runHerdr, everyMs = WATCH_EVERY_MS): () => string | undefined {
  let label: string | undefined;
  let readAt = Number.NEGATIVE_INFINITY;
  let reading = false;
  const read = (): void => {
    if (!pane || reading) return;
    reading = true;
    herdrPlace(pane, herdr).then((place) => { label = place.herdrWorkspace; }, () => {})
      .finally(() => { reading = false; readAt = Date.now(); });
  };
  read();
  return () => {
    if (Date.now() - readAt >= everyMs) read();
    return label;
  };
}
