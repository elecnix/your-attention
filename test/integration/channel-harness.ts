// The Claude Code channel as Claude Code starts it: an MCP server over stdio, in the home of a test's inbox. More than
// one test file connects one, and a resumed session connects a second channel of the same session, so the connection
// lives here.
import path from 'node:path';
import { Client as McpClient } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ROOT, type Harness } from './harness.ts';

/** What one channel notification carries: the text the session reads, and the meta it routes on. */
export type ChannelNote = { content: string; meta: { card_id: string; receipt: string } };

/** Connect the channel of `h.home` for `session`, with the environment Claude Code gives it plus `extra`. `notified`
 * receives each channel notification the session would get. A session makes a request once the channel connects, which
 * is also when the channel starts to push. */
export async function connectChannel(
  h: Harness,
  session: string,
  extra: Record<string, string> = {},
  notified: (note: ChannelNote) => void = () => {},
): Promise<McpClient> {
  const client = new McpClient({ name: 'test', version: '1' });
  client.fallbackNotificationHandler = async (n) => {
    if (n.method === 'notifications/claude/channel') notified(n.params as ChannelNote);
  };
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: ['--disable-warning=ExperimentalWarning', path.join(ROOT, 'src/cli.ts'), 'claude-channel'],
    env: { ...process.env, YOUR_ATTENTION_HOME: h.home, HOME: h.home, USERPROFILE: h.home, CLAUDE_CODE_SESSION_ID: session, HERDR_PANE_ID: '', ...extra } as Record<string, string>,
    stderr: 'ignore',
  }));
  await client.listTools();
  return client;
}
