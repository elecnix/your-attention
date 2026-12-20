// The Claude Code channel: an MCP server that gives the session tools to post
// cards, and pushes each answer into the session the moment it is saved.
// The answer is marked read once it appears in the session transcript, which
// is where Claude Code records what the model receives. A push that the
// transcript never shows is sent once more, and then typed into the session's
// own herdr pane, so an answer is never left waiting unnoticed.
// stdout carries the MCP protocol, so logs go to stderr.
import { execFile } from 'node:child_process';
import { machineOriginOrNone } from '../../node/machine-key.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { Client, describeAdvice, describeAnswer, describeBundledGuidance, describeHandedOver, describeOpenCards, describeReassigned, describeReturned, describeSentCard, loadConfig, NO_INBOX, waitForConfig } from '../../client.ts';
import { sealedFields } from '../../core/sealed.ts';
import { saveAnswerImages } from '../images.ts';
import { SecretRequests, type GrantDelivery, secretMaxAge } from '../secrets.ts';
import { claudeDelivery, readPluginCarrier } from './carrier.ts';
import { serveSecrets } from './secret-socket.ts';
import { runTool } from '../run-tool.ts';
import { jsonLine } from '../json-line.ts';
import { SessionName, claudeProjectsDir } from './session-name.ts';
import { agentHandle } from './agent-handle.ts';
import { CardAsks } from '../card-asks.ts';
import { envRequireCard, holdsCard, minuteMs, NO_CARD, ruleFromView } from '../require-card.ts';
import { fileStore, stretchFile } from './card-stretch.ts';
import { channelEnabled, channelOffNote, harnessArgs } from './channel-flag.ts';
import { boxState, runHerdr } from '../herdr/approve.ts';
import { herdrPlace, workspaceWatch } from '../herdr/place.ts';
import { cardTools } from '../tools.ts';
import { sealKeyDir } from '../seal-keys.ts';

const log = (...a: unknown[]): void => console.error('[your-attention]', ...a);
// A session can resume while its inbox is stopped, and Claude Code never starts a channel that closed: it reports the
// server as CONNECTION_CLOSED and the session spends the rest of its life without answers. So a channel that finds no
// inbox completes the handshake anyway and waits for one, and its tools say the inbox is not running.
const started = loadConfig();
let inbox: Client | undefined = started ? new Client(started) : undefined;
/** The inbox, for the calls that only make sense once one is known: the stream and the tools. */
const need = (): Client => {
  if (!inbox) throw new Error(NO_INBOX);
  return inbox;
};
const session = process.env['CLAUDE_CODE_SESSION_ID'] ?? `pid-${process.ppid}`;
const agent = `claude:${session}`;
const pane = process.env['HERDR_PANE_ID'];
// Each card's seal key also waits on disk, so an answer that reaches a channel of this session started after this one, by a
// reboot, a resume or a plugin restart, still opens.
const secrets = new SecretRequests(Date.now, { keyDir: sealKeyDir(), maxAgeMs: secretMaxAge() });
/** The plugin Claude Code started this channel from, as its own files on disk read: Claude Code exports its root to an
 * MCP server of the plugin. It is read once, because a plugin update moves the files and restarts the sessions that load
 * them, so this session keeps what it loaded. Undefined when the channel runs outside a plugin, or the folder is gone. */
const pluginCarrier = readPluginCarrier(process.env['CLAUDE_PLUGIN_ROOT']);
/** The session's name, read again from the transcript on each use: Claude Code titles a session after its first
 * prompts, and the person can rename it with /rename. A read costs a stat, plus the bytes the transcript gained. */
const sessionName = new SessionName(session);
const origin = { harness: 'claude-code', session, host: os.hostname(), ...machineOriginOrNone(), cwd: process.env['CLAUDE_PROJECT_DIR'] ?? process.cwd(), herdrPane: pane };
/** What this session reports about itself: its name, which a /rename changes while it runs, and the handle an identity
 * plugin gave it at session start. Both are read again on each use, so a rename or a file written after this channel
 * started still reaches the inbox, and neither is invented when the inbox knows neither. */
// The workspace the pane sits in, read ahead: this origin is built synchronously on each stream tick, and the same label
// rides on every card, so the Agents section groups this session where it runs.
const workspaceOf = workspaceWatch(pane);
const reported = () => {
  const [name, handle, workspace] = [sessionName.read(), agentHandle(session), workspaceOf()];
  return { ...origin, ...(name ? { name } : {}), ...(handle ? { handle } : {}), ...(workspace ? { herdrWorkspace: workspace } : {}) };
};
// Claude Code discards every channel notification of a session started without one of its two channels options, so
// the inbox shows that this session cannot receive an answer. An unreadable command line claims nothing.
const channelOff = channelEnabled(harnessArgs(process.ppid)) === false;
/** The sentence a post ends with in a session whose channel is off, which says whether an answer can still reach it. */
const channelOffSentence = channelOffNote(process.env['CLAUDE_PLUGIN_ROOT'], Boolean(pane));
/** How long a pushed answer waits in the transcript before the channel sends it again. */
const retryMs = Number(process.env['YOUR_ATTENTION_CHANNEL_RETRY_MS']);
const RETRY_MS = retryMs > 0 ? retryMs : 60_000;/** A client that never asks for a tool still gets its answers, so a push waits for registration at most this long. */
const REGISTER_WAIT_MS = 30_000;

const mcp = new Server(
  { name: 'your-attention', version: '0.1.0' },
  {
    capabilities: { experimental: { 'claude/channel': {} }, tools: {} },
    instructions: [
      `Events from this channel are answers the person saved on cards in their inbox${inbox ? ` at ${inbox.url}` : ''}.`,
      'Post a card with card_post when you need a decision from the person and can keep working meanwhile. Give a goal, the options you weighed, and your recommendation.',
      'An AskUserQuestion you ask also becomes a card in that inbox, and triage may send a weak one back before the person sees it: state the goal, the options you weighed, and your recommendation, and ask again if it comes back.',
      'Search past answers with card_search before you post, so you never ask twice.',
      'Each event carries card_id. Act on the answer. The person reads the inbox, not this chat.',
      'Call card_close to retract a card you no longer need or to answer it yourself. Read receipts are automatic.',
    ].join(' '),
  },
);

// Claude Code registers channel notifications just after it finishes connecting, and drops anything pushed
// before that, including the answers a resumed session waited for. So a push waits for the client's first
// request after the initialized notification, which is a tool call it can only make once it is connected.
let initialized = false;
let registered!: () => void;
const connected = new Promise<void>((resolve) => { registered = resolve; });
mcp.oninitialized = () => { initialized = true; };
const clientReady = (): void => { if (initialized) registered(); };
const registerTimer = setTimeout(registered, REGISTER_WAIT_MS);
registerTimer.unref();

async function notify(content: string, meta: Record<string, string>): Promise<void> {
  await connected;
  await mcp.notification({ method: 'notifications/claude/channel', params: { content, meta } });
}

mcp.setRequestHandler(ListToolsRequestSchema, async () => {
  clientReady();
  return { tools: cardTools.map(({ name, description, schema }) => ({ name, description, inputSchema: schema })) };
});
mcp.setRequestHandler(CallToolRequestSchema, async (req) => {
  clientReady();
  // Whether this call answers an ask is read first: a card_post ends the stretch, and with it the record that the turn
  // in progress is the one an ask started, which is what marks the card.
  const answeringAsk = asks.ours();
  // A tool call means the session is at work. In the turn an ask started it is not activity, unless it posts a card.
  if (req.params.name === 'card_post') asks.activity();
  else asks.began();
  const args = (req.params.arguments ?? {}) as Record<string, unknown>;
  const text = (t: unknown) => ({ content: [{ type: 'text' as const, text: jsonLine(t) }] });
  try {
    const place = async () => ({ ...reported(), ...(await herdrPlace(pane)) });
    // A one-time code becomes a grant inside card_otp, and the Bash hooks read it from the socket the first grant opens.
    const deliver = async () => {
      const delivery = await grantDelivery();
      return delivery.state === 'environment' ? undefined : delivery.text;
    };
    const arrival = channelOff ? 'on the card in the inbox' : 'as a channel event';
    const reply = await runTool({ inbox: need(), secrets, agent, origin: place, arrival, deliverGrants: deliver, asked: () => answeringAsk }, req.params.name, args);
    const answer = text(channelOff && req.params.name === 'card_post' ? `${reply} ${channelOffSentence}` : reply);
    // A card that asks for a secret opens the socket too, so the hook can refuse a command that reads the name before
    // the person answers. A failure is logged and does not fail the post.
    // The open is awaited: the person answers, and the session's next command reads the name, so a command that arrives
    // before the socket exists would run without the refusal.
    if (req.params.name === 'card_post' && secrets.askedFor) await openSecretSocket();
    return answer;
  } catch (e) {
    return { ...text(String((e as Error).message)), isError: true };
  }
});

/** Dismiss the open AskUserQuestion dialog with Escape, in this session's own herdr pane only. */
function closeOwnDialog(cardPane: string | undefined): Promise<boolean> {
  if (!pane || cardPane !== pane) return Promise.resolve(false);
  return new Promise((resolve) => {
    execFile(process.env['HERDR_BIN_PATH'] ?? 'herdr', ['agent', 'send-keys', pane, 'escape'], (err) => {
      if (err) { log('escape failed:', err.message); return resolve(false); }
      setTimeout(() => resolve(true), 400);
    });
  });
}

/** An answer or a notice the session has not shown in its transcript, and what the channel has left to try. */
interface Push {
  card: string;
  /** Tells the inbox the session has it: the answer's acknowledgment, or the notice's. */
  ack: () => Promise<void>;
  /** A notice that the card changed hands, or a card the person sent. A missed one stays unacknowledged, and the inbox
   * sends it again on the next connection, so it never marks the card as not seen. */
  notice?: boolean;
  /** Lets the inbox's next copy of a missed notice through the client, which drops a copy it already handed on. */
  release?: () => void;
  body: string;
  meta: { card_id: string; receipt: string };
  /** When this push went out, or when the transcript last grew after it. The retry waits for this to age. */
  at: number;
  /** A push that is still waiting for the client to finish connecting, so the retry leaves it alone. */
  pushing: boolean;
  /** 1 after the first push, 2 after the second. */
  pushes: number;
}

// Receipt id -> the answer or notice pushed but not yet seen in the transcript.
const pending = new Map<string, Push>();
/** Cards whose page says the agent did not see the answer, with the label this channel put there. */
const notSeen = new Map<string, string>();
const transcriptDir = claudeProjectsDir();
let transcript: string | undefined;
let offset = 0;

function findTranscript(): string | undefined {
  try {
    for (const dir of fs.readdirSync(transcriptDir)) {
      const f = path.join(transcriptDir, dir, `${session}.jsonl`);
      if (fs.existsSync(f)) return f;
    }
  } catch {}
  return undefined;
}

function transcriptSize(): number {
  if (!transcript) return 0;
  try { return fs.statSync(transcript).size; } catch { return 0; }
}

function scanTranscript(): void {
  if (!pending.size) return;
  transcript ??= findTranscript();
  try {
    const size = transcriptSize();
    if (transcript && size > offset) {
      const fd = fs.openSync(transcript, 'r');
      const chunk = Buffer.alloc(size - offset);
      fs.readSync(fd, chunk, 0, chunk.length, offset);
      fs.closeSync(fd);
      offset = size;
      const added = chunk.toString('utf8');
      for (const [receipt, push] of pending) {
        // The session wrote something and this receipt was not in it: it is at work, so the retry waits.
        if (!added.includes(receipt)) { push.at = Date.now(); continue; }
        pending.delete(receipt);
        void push.ack();
      }
    }
  } catch (e) {
    log('transcript read failed:', (e as Error).message);
  }
  const now = Date.now();
  for (const [receipt, push] of [...pending]) {
    if (push.pushing || now - push.at < RETRY_MS) continue;
    if (push.pushes === 1) void pushAgain(receipt, push);
    else void fallback(receipt, push);
  }
}

async function pushAgain(receipt: string, push: Push): Promise<void> {
  push.pushing = true;
  const sent = await notify(push.body, push.meta).then(() => true, (e: Error) => { log('second push failed:', e.message); return false; });
  push.pushing = false;
  if (!sent) return void fallback(receipt, push);
  push.pushes = 2;
  push.at = Date.now();
  log('pushed again', push.card, receipt);
}

/** The second push missed too: type the answer into the session's own pane, or say on the card that it was not seen. */
async function fallback(receipt: string, push: Push): Promise<void> {
  if (!pending.delete(receipt)) return;
  if (pane) {
    try {
      await typeIntoOwnPane(pane, push.body);
      log('typed the answer into pane', pane, 'for', push.card);
      void push.ack();
      return;
    } catch (e) {
      log('no herdr send for', push.card, '-', (e as Error).message);
      if (push.notice) return push.release?.();
      return markNotSeen(push.card, (e as Error).message);
    }
  }
  if (push.notice) {
    push.release?.();
    return log('notice not seen, the inbox sends it again on the next connection:', push.card);
  }
  await markNotSeen(push.card, channelOff ? 'its channel is off' : 'channel dropped it twice');
}

/** Type the answer into this session's own pane, under the rule an approval follows: never over a draft the person
 * is typing, and never into a pane without an input box. The reason is short because a card's status is 60 characters. */
async function typeIntoOwnPane(at: string, text: string): Promise<void> {
  let exists = false;
  try { exists = Boolean((JSON.parse(await runHerdr('pane', 'get', at)) as { result?: { pane?: unknown } }).result?.pane); } catch { exists = false; }
  if (!exists) throw new Error(`herdr has no pane ${at}`);
  const box = boxState(await runHerdr('pane', 'read', at, '--lines', '40', '--source', 'visible', '--format', 'ansi'));
  if (box.state === 'NO-BOX') throw new Error('the pane shows no input box');
  if (box.state === 'DRAFT') throw new Error('the pane holds a draft');
  // herdr reads an argument that opens with a dash as an option, as an approval refuses such text for the same reason.
  // The answer opens with the card's line, and a leading space keeps herdr from reading it as an option if it ever does not.
  await runHerdr('agent', 'prompt', at, text.startsWith('-') ? ` ${text}` : text);
}

async function markNotSeen(card: string, reason: string): Promise<void> {
  const label = `Not seen by the agent: ${reason}`;
  notSeen.set(card, label);
  log('not seen:', card, reason);
  try { await need().status(card, label); } catch (e) { log('status failed:', (e as Error).message); }
}

/** Once the answer does arrive another way, such as a force-send, the card stops saying it was not seen. */
async function clearNotSeen(card: string): Promise<void> {
  const label = notSeen.get(card);
  if (label === undefined) return;
  notSeen.delete(card);
  try {
    const { card: current } = await need().get(card);
    if (current.status === label) await need().status(card, '');
  } catch { /* the card is gone, or a revision owns its status now */ }
}

// The asks for a card. The Stop hook writes the stretch when a turn ends, and this process times the asks from it, so a
// channel that restarts finds a stretch already under way in the file and asks at the same minutes.
const MINUTE_MS = minuteMs(process.env);
const asks = new CardAsks({
  store: fileStore(session),
  // A value in the environment decides for the whole session, so the inbox's rule is not read at all.
  rule: async () => envRequireCard(process.env) ?? ruleFromView(await need().requireCard(agent)),
  hasOpenCard: async () => holdsCard((await need().list()).results, agent),
  ask: () => notify(NO_CARD, { request: 'card' }),
  minuteMs: MINUTE_MS,
  log,
});

const stop = new AbortController();
// The hooks read the session's grants from this socket. It opens with the first grant, so the plugin runner can skip
// the hooks on every tool call of a session that never received one.
let secretSocket: Awaited<ReturnType<typeof serveSecrets>> | undefined;
let socketError = '';
// An answer and a card_otp call can ask at the same moment, so they share one open rather than start two sockets.
let opening: Promise<boolean> | undefined;
/** The socket the session's Bash commands read secrets from, and whether this process serves it. A resumed session in
 * another terminal replaces that socket with one that holds none of this process's grants, so a grant checks rather
 * than assumes: the process that is about to hold a value takes the path, and serves it. */
const openSecretSocket = (): Promise<boolean> => {
  if (secretSocket?.owns()) return Promise.resolve(true);
  // The work starts inside the dedupe, so two grants that arrive together share one rebind instead of two that unlink
  // each other's socket.
  opening ??= (secretSocket
    ? secretSocket.rebind()
    : serveSecrets(secrets, agent, session).then((s) => { secretSocket = s; return s.owns(); })
  ).then((owns) => {
    // A path taken again between the open and the check is the reason, not an empty one.
    socketError = owns ? '' : `another channel of the session serves the socket at ${secretSocket?.path ?? session}`;
    return owns;
  }, (e: unknown) => {
    socketError = (e as Error).message;
    log('no socket for secrets:', socketError);
    // A failed open may succeed later, such as once a folder exists, so the next grant tries again.
    return false;
  }).finally(() => { opening = undefined; });
  return opening;
};
/** How a granted value reaches this session's commands, as the answer must state it: the socket this channel serves, which
 * a hook of the session must read, and which hooks the plugin that started this channel registers. A socket that will not
 * open is its own answer: the carrier is there and nothing can hand a value over, so no command gets it, and a plugin that
 * registers no hook is the same case from the other side. */
async function grantDelivery(): Promise<{ state: GrantDelivery; text?: string }> {
  if (!(await openSecretSocket())) {
    return {
      state: pluginCarrier?.pre && pluginCarrier?.post ? 'unknown' : 'none',
      text: `This session could not open the socket its Bash commands read secrets from (${socketError}), so commands do not get these variables. Tell the person.`,
    };
  }
  return claudeDelivery(secretSocket?.heard() ?? { pre: false, post: false }, pluginCarrier);
}
const quit = (): void => { stop.abort(); asks.stop(); secretSocket?.close(); process.exit(0); };
// Exit with the session: a leftover server would show the agent as listening.
process.stdin.on('end', quit);
process.stdin.on('close', quit);
mcp.onclose = quit;

await mcp.connect(new StdioServerTransport());
transcript = findTranscript();
offset = transcriptSize();
setInterval(scanTranscript, Math.min(500, Math.max(50, Math.floor(RETRY_MS / 4))));
// The hooks change the file from their own processes: a stat of it notices, at a fraction of a minute of the schedule.
fs.watchFile(stretchFile(session), { interval: Math.min(1000, Math.max(20, Math.floor(MINUTE_MS / 10))), persistent: false }, () => asks.resync());

/** Push an event the inbox sends again until the session acknowledges it: a notice, or a card the person sent. It takes
 * the answer's path, with a receipt, the transcript check, one more push and then the pane, and acknowledges only once
 * the transcript shows the receipt. A missed one is released, so the inbox's next copy gets through. */
async function pushUntilSeen(what: string, card: string, receipt: string, body: string, acknowledge: () => Promise<unknown>, release: () => void): Promise<void> {
  const ack = (): Promise<void> => acknowledge().then(() => log(`${what} read`, card), (e: Error) => log(`${what} not acknowledged:`, e.message));
  const push: Push = { card, ack, notice: true, release, body, meta: { card_id: card, receipt }, at: Date.now(), pushing: true, pushes: 1 };
  pending.set(receipt, push);
  try {
    await notify(push.body, push.meta);
    push.at = Date.now();
    log(`pushed ${what}`, card, receipt);
  } catch (e) {
    log('push failed:', (e as Error).message);
  } finally {
    push.pushing = false;
  }
}

/** Follow the inbox for answers. The stream reconnects by itself after an inbox restart and across a new link. */
function listen(client: Client): void {
  log('connected to', client.url, 'as', agent, channelOff ? '(channel off: the session started without a channels option naming this plugin)' : '');
  asks.resync();
  void client.stream(agent, async (ev) => {
    // Each event the channel pushes starts a turn the session did not ask for: activity, which ends the stretch.
    if (ev.type === 'guidance' || ev.type === 'returned' || ev.type === 'advice' || ev.type === 'card' || ev.type === 'reassigned' || ev.type === 'handed-over' || ev.type === 'forwarded' || ev.type === 'answer') asks.activity();
    // A new rule may move the next ask, or turn the asks on or off.
    if (ev.type === 'settings') return asks.resync();
    if (ev.type === 'guidance') {
      await notify(`The person approved new card guidance, version ${ev.guidance.version}. Follow it from now on:\n${ev.guidance.text}`, { guidance: String(ev.guidance.version) });
      return;
    }
    if (ev.type === 'returned') {
      // The inbox sends the verdict on each connection until the session acknowledges it, so the acknowledgment waits
      // until Claude Code holds the notification, as it waits for a departure's. A push the session never shows is not
      // acknowledged, and the next connection carries the verdict again.
      // The acknowledgment names the return this notice tells of, which is the notice's own moment: a card handed over
      // and returned again has a later close than the return this session is reading, and that close belongs to another
      // session's notice.
      const at = ev.at;
      if (at === undefined) { await notify(describeReturned(ev), { card_id: ev.card.id }); return; }
      // The note names the receipt, as every other notice this channel pushes does, so the transcript check finds it.
      await pushUntilSeen('return', ev.card.id, ev.id, `[your-attention ${ev.id}] ${describeReturned(ev)}`, () => client.ackReturn({ card: { id: ev.card.id }, at }, ev), () => client.releaseReturn(ev));
      return;
    }
    if (ev.type === 'advice') {
      await notify(describeAdvice(ev), { card_id: ev.card.id });
      return;
    }
    if (ev.type === 'card') {
      // The inbox sends the card again on each connection until this session acknowledges it, so the card takes the
      // notice's path below.
      log('sent card', ev.card.id);
      await pushUntilSeen('sent card', ev.card.id, ev.id, describeSentCard(ev, client.url), () => client.ackSent(ev), () => client.releaseSent(ev));
      return;
    }
    if (ev.type === 'reassigned') {
      // The inbox sends the notice again on each connection until this session acknowledges it, so the acknowledgment
      // waits until Claude Code has the notification. The log lines show where a notice stopped.
      // So the notice takes the answer's path: a receipt, the transcript check, one more push, then the pane.
      log('reassigned', ev.card.id, 'from', ev.from);
      await pushUntilSeen('notice', ev.card.id, ev.id, describeReassigned(ev), () => client.ackNotice(ev), () => client.releaseNotice(ev));
      return;
    }
    if (ev.type === 'handed-over' || ev.type === 'forwarded') {
      // The person moved this session's card elsewhere. The same path as the notice of a card arriving: the acknowledgment
      // waits until Claude Code holds it, and a notice that never showed goes again on the next connection. An inbox of
      // an earlier release still calls the notice `forwarded`, and it is the same notice.
      log(ev.type, ev.card.id, 'to', ev.to);
      await pushUntilSeen('notice', ev.card.id, ev.id, describeHandedOver(ev), () => client.ackDeparture(ev), () => client.releaseDeparture(ev));
      return;
    }
    if (ev.type === 'revoke') {
      // A revoke for a grant this session doesn't hold, such as one the inbox kept across a restart, changes nothing.
      // Only a revoke that ends a grant pushes a turn, so only that one counts as activity.
      if (!secrets.revoke(ev.case)) return;
      asks.activity();
      await notify(`The person revoked ${ev.field} on card ${ev.card.id} (case ${ev.case}). Commands no longer get $${ev.field}.`, { card_id: ev.card.id });
      return;
    }
    if (ev.type === 'secret') {
      const note = secrets.ended(ev.secret, ev.reason);
      if (!note) return;
      asks.activity();
      await notify(note, { card_id: ev.secret.card });
      return;
    }
    if (ev.type !== 'answer') return;
    const { card, answer } = ev;
    const dismissed = card.dialog ? await closeOwnDialog(card.origin?.herdrPane) : false;
    const receipt = ev.id;
    const head = card.dialog
      ? `The person answered your AskUserQuestion in the inbox. Treat this as their answer${dismissed ? ' and ignore the cancelled dialog' : ''}:`
      : `The person answered card "${card.title}":`;
    const urgency = answer.delivery === 'force' ? ' They force-sent it: act on it now.' : '';
    // Whether a command of this session gets the value is stated before the answer is written, because the line about each
    // granted value says how it arrives, and only the session's own plugin and hooks know that. A card with no sealed
    // field and no one-time code grants nothing, and neither does another channel of this session's card, which holds no
    // key for it: only the channel that posted the card takes the socket its commands read.
    const carries = secrets.canOpenCard(card.id, card.agent) && (sealedFields(card).length > 0 || (card.otp?.length ?? 0) > 0);
    const delivery = carries ? await grantDelivery() : undefined;
    const received = await secrets.receiveDetail(card, answer, delivery?.state);
    let sealed = received.text;
    if (received.granted.length && delivery?.text) sealed += `\n${delivery.text}`;
    const body = `${head}${urgency}\n${describeAnswer(card, answer, await saveAnswerImages(client, agent, answer))}${sealed ? `\n${sealed}` : ''}${describeOpenCards(ev.openCards)}${describeBundledGuidance(ev.guidance)}`;
    // A newer answer to the same card replaces the one the channel is still trying to deliver.
    for (const [older, push] of pending) if (push.card === card.id && !push.notice) pending.delete(older);
    const ack = (): Promise<void> => need().ack(card.id).then(() => { log('read', card.id); secrets.consumed(card.id); void clearNotSeen(card.id); }, (e: Error) => log('ack failed:', e.message));
    const push: Push = { card: card.id, ack, body, meta: { card_id: card.id, receipt }, at: Date.now(), pushing: true, pushes: 1 };
    pending.set(receipt, push);
    try {
      await notify(body, push.meta);
      push.at = Date.now();
      log('pushed', card.id, receipt);
    } catch (e) {
      log('push failed:', (e as Error).message);
    } finally {
      push.pushing = false;
    }
  }, stop.signal, 'auto', { channelOff, origin: reported }).catch((e: Error) => log('stream stopped:', e.message));
}

// A session that started while its inbox was stopped waits here, and connects when one starts, with no restart of the
// session. A config that appears but cannot be used, such as a server.json written halfway, is read again.
function waitForInbox(): void {
  log('no inbox yet: this session connects when one starts');
  void waitForConfig({ signal: stop.signal }).then((config) => {
    if (!config || stop.signal.aborted) return;
    inbox = new Client(config);
    configSource = config.source;
    listen(inbox);
  });
}

if (inbox) listen(inbox);
else waitForInbox();

// A session outlives the inbox's address. A serve restart can rewrite server.json with the address it serves now, and
// Claude Code never restarts a channel the session already loaded, so a client built at startup keeps calling an address
// that no longer answers. Each attempt of the stream, and every tool call, reads the client's links, so a re-read here
// moves this session to where the inbox answers now (#546). Only the source this session began with can move it: a
// client.json that appears mid-session names another inbox, which the person pairs on purpose and no restart follows.
let configSource = started?.source;
const followInbox = setInterval(() => {
  // The session's own source, not the first one `loadConfig` answers: a pairing written mid-session outranks
  // server.json, and the session still belongs to the inbox it began with.
  const config = configSource === undefined ? undefined : loadConfig(undefined, { only: configSource });
  if (!config || !inbox) return;
  if (inbox.follow(config)) log('the inbox moved to', config.url, 'so this session follows it');
}, 10_000);
followInbox.unref?.();
stop.signal.addEventListener('abort', () => clearInterval(followInbox), { once: true });
