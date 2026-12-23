// A real inbox for one spec file, helpers to act as agents on it, and the way a spec opens a dialog of the page.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, type FrameLocator, type Page } from '@playwright/test';
import { Client } from '../../src/client.ts';
import type { TypingClient } from '../../src/core/inbox.ts';
import type { PreviewClient } from '../../src/core/previews.ts';
import type { OtpKeyStore } from '../../src/core/otp.ts';
import type { PrivilegedRunner } from '../../src/core/privileged.ts';
import type { Storage } from '../../src/core/storage.ts';
import type { AgentEvent, Answer, Card, Origin, Presence } from '../../src/core/types.ts';
import { serve, type RunningServer } from '../../src/node/server.ts';

/** The HTML card's frame, once it has painted. Chromium drops a click on a sandboxed frame before its first paint, and
 * Playwright does not wait for that paint, so wait here before a click inside the card. */
export async function htmlCardFrame(page: Page): Promise<FrameLocator> {
  await page.locator('iframe.html-card').scrollIntoViewIfNeeded();
  const frame = page.frameLocator('iframe.html-card');
  await frame.locator('body').evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  return frame;
}

/** How many files of the page's text font the browser has loaded, once none is still on its way. */
export const plexLoaded = (page: Page) => page.evaluate(async () => {
  await document.fonts.ready;
  return [...document.fonts].filter((f) => f.family.includes('IBM Plex Sans') && f.status === 'loaded').length;
});

/** The WCAG contrast of two colors, each as red, green and blue from 0 to 255. */
export function contrast(a: number[], b: number[]): number {
  const light = (c: number[]) => { const [r, g, b] = c.map((v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4)); return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!; };
  const [low, high] = [light(a), light(b)].sort((x, y) => x - y);
  return (high! + 0.05) / (low! + 0.05);
}

/** Open the dialog that the button of that name in the bar opens, and return it once its content shows. */
export async function openDialog(page: Page, name: string) {
  await page.getByRole('button', { name }).click();
  const dialog = page.getByRole('dialog', { name });
  await expect(dialog).toBeVisible();
  return dialog;
}

/** The colour a CSS declaration resolves to on the page, measured on a probe placed inside `within`. A custom property or a
 * `color-mix()` reads back unresolved in the rule that declares it, so a test compares a drawn colour through a probe. */
export async function resolvedColor(page: Page, declared: string, within = 'body'): Promise<string> {
  return page.evaluate(({ declared, within }) => {
    const probe = document.createElement('span');
    probe.style.background = declared;
    (document.querySelector(within) || document.body).append(probe);
    const color = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return color;
  }, { declared, within });
}

export interface TestInbox {
  server: RunningServer;
  agent: Client;
  home: string;
  /** Open the page signed in, as the owner. */
  open(page: Page): Promise<void>;
  /** Open the page signed in, then the card with this title from the queue, and wait until the card pane shows it. */
  openCard(page: Page, title: string): Promise<void>;
  /** The whole cards and answers, as the inbox stores them. The page reads summaries from GET /v1/state, and each card it opens. */
  state(): Promise<{ cards: Card[]; states: Record<string, string>; answers: Record<string, { values: Record<string, unknown>; comment: string }> }>;
  /** One card and its answer, as the owner's `GET /v1/cards/<id>` returns them, draft included. */
  detail(id: string): Promise<{ card: Card; answer?: Answer }>;
  /** Store replies on a card, as an inbox wrote them before linked follow-ups. Nothing posts a reply now. Call it before the page opens. */
  /** Move a card's last change back, as an inbox that saw it earlier would have it. Call it before the page opens. */
  backdate(id: string, at: number): void;
  seedReplies(id: string, texts: string[]): void;
  /** Keep a presence row as a connection that closed left it, for a session gone days ago. Call it before the page opens. */
  putPresence(row: Presence): void;
  /** Receive answers for one agent, into a list the test reads. `origin` is what the connection reports about its
   * session, which the inbox keeps on the agent's presence. */
  listen(agentId: string, origin?: Origin): { events: AgentEvent[]; stop(): void };
  /** The keys to this inbox, as the owner's own route lists them: one per browser, phone and paired machine. */
  tokens(): Promise<{ id: string; name: string; role: string }[]>;
  close(): Promise<void>;
}

/** A test inbox sends no usage counts and shows no notice, unless a test passes `usage` to check them.
 * It never offers to set a PIN, unless a test passes `pinPrompt` to check the offer. `otpKeys` starts an inbox that
 * keeps one-time code keys the way the hosted inbox does, which is what a test of the page's sealing needs. */
export async function startInbox(opts: { usage?: boolean; pinPrompt?: boolean; typing?: TypingClient; previews?: PreviewClient; fetch?: typeof fetch; privileged?: PrivilegedRunner | PrivilegedRunner[]; otpKeys?: (store: Storage) => OtpKeyStore } = {}): Promise<TestInbox> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-browser-'));
  const server = await serve({ port: 0, host: '127.0.0.1', home, mdns: false, watch: false, log: () => {}, ...(opts.typing ? { typing: opts.typing } : {}), ...(opts.fetch ? { fetch: opts.fetch } : {}), ...(opts.previews ? { previews: opts.previews } : {}), ...(opts.privileged ? { privileged: opts.privileged } : {}), ...(opts.otpKeys ? { otpKeys: opts.otpKeys } : {}), telemetry: { url: 'http://127.0.0.1:9/v1/report', ...(opts.usage ? {} : { blocked: 'a test inbox sends nothing' }) } });
  if (!opts.pinPrompt) server.inbox.pin.setNeverAsk(true);
  const agent = new Client({ url: server.url, token: fs.readFileSync(path.join(home, 'agent-token'), 'utf8').trim() });
  const stops: (() => void)[] = [];
  const open = async (page: Page) => {
    await page.goto(`${server.url}/#token=${server.ownerToken}`);
    await page.locator('.bar .pill.on').waitFor();
  };
  return {
    server,
    agent,
    home,
    open,
    async openCard(page, title) {
      await open(page);
      await page.locator('.q', { hasText: title }).click();
      await page.locator('.card-title').filter({ hasText: title }).first().waitFor();
    },
    async state() {
      return server.inbox.state() as unknown as Awaited<ReturnType<TestInbox['state']>>;
    },
    async detail(id) {
      const res = await fetch(`${server.url}/v1/cards/${encodeURIComponent(id)}`, { headers: { authorization: `Bearer ${server.ownerToken}` } });
      return (await res.json()) as { card: Card; answer?: Answer };
    },
    /** Move a card's last change back, as an inbox that saw it earlier would have it. Call it before the page opens. */
  backdate(id, at) {
    const store = (server.inbox as unknown as { store: Storage }).store;
    const card = store.get<Card>('cards', id)!;
    store.put('cards', id, { ...card, createdAt: Math.min(card.createdAt, at), updatedAt: at });
  },
  seedReplies(id, texts) {
      const store = (server.inbox as unknown as { store: Storage }).store;
      const card = store.get<Card>('cards', id)!;
      store.put('cards', id, { ...card, replies: texts.map((text, i) => ({ text, at: i + 1, seenAt: null })) });
    },
    putPresence(row) {
      const store = (server.inbox as unknown as { store: Storage }).store;
      store.put('presence', row.agent, row);
    },
    async tokens() {
      const res = await fetch(`${server.url}/v1/tokens`, { headers: { authorization: `Bearer ${server.ownerToken}` } });
      return (await res.json()) as { id: string; name: string; role: string }[];
    },
    listen(agentId, origin) {
      const events: AgentEvent[] = [];
      const ctl = new AbortController();
      void agent.stream(agentId, (e) => { events.push(e); }, ctl.signal, 'auto', origin ? { origin } : {});
      stops.push(() => ctl.abort());
      return { events, stop: () => ctl.abort() };
    },
    async close() {
      for (const s of stops) s();
      await server.close();
      fs.rmSync(home, { recursive: true, force: true });
    },
  };
}
