// The pi extension: card tools for the agent, and each answer delivered into
// the session as a user message, steering the current turn or starting a new
// one. The answer is marked read when it reaches the model context.
import os from 'node:os';
import { machineOriginOrNone } from '../../node/machine-key.ts';
import { Type } from 'typebox';
import { Client, describeAdvice, describeAnswer, describeBundledGuidance, describeHandedOver, describeOpenCards, describeReassigned, describeReturned, describeSentCard, loadConfig, NO_INBOX, waitForConfig } from '../../client.ts';
import type { NewCard } from '../../core/types.ts';
import { sealedFields } from '../../core/sealed.ts';
import { herdrPlace, workspaceWatch } from '../herdr/place.ts';
import { saveAnswerImages } from '../images.ts';
import { createPromptCards, type PromptEvent } from './prompt.ts';
import { SecretRequests, type GrantDelivery, secretMaxAge } from '../secrets.ts';
import { sealKeyDir } from '../seal-keys.ts';
import { installSecretBash, loadPiTools, type PiTools } from './secret-bash.ts';
import { SHELL_TOOLS, shellToolsLeftOut, startSecretShell, whoRunsBash, type SecretShell, type ToolInfo } from './secret-shell.ts';
import { runTool } from '../run-tool.ts';
import { parseTagsFlag } from '../tags.ts';
import { CardAsks, memoryStore } from '../card-asks.ts';
import { type CardRule, envRequireCard, holdsCard, minuteMs, NO_CARD, ruleFromView } from '../require-card.ts';
import { cardTools } from '../tools.ts';
import { createLog } from '../../log.ts';

// The session's screen is not a log sink: pi draws the session on the terminal behind stderr without capturing it, so
// a record goes to `<home>/pi-extension.log`, and to stderr only when YOUR_ATTENTION_DEBUG asks for it.
const log = createLog('pi-extension');

/**
 * The rule this session obeys. A value in YOUR_ATTENTION_REQUIRE_CARD decides for the whole session and never reads the
 * inbox, so a change there cannot mix with it; starting without the value hands the session back to the inbox.
 */
async function requireCardRule(inbox: Client, agent: string): Promise<CardRule> {
  // A value in the environment decides the session without asking the inbox, so a session cut off from it still
  // behaves the way it was started.
  const forced = envRequireCard(process.env);
  if (forced) return forced;
  try {
    return ruleFromView(await inbox.requireCard(agent));
  } catch (e) {
    log('could not read the card rule:', (e as Error).message);
    return { on: false, delays: [] };
  }
}

// The parts of pi's ExtensionAPI this extension uses.
interface PiContext {
  isIdle(): boolean;
  sessionManager: { getSessionId(): string; getCwd(): string; getSessionName?(): string | undefined };
}
interface ToolResult {
  content: { type: 'text'; text: string }[];
  details: unknown;
}
interface PiApi {
  on(event: 'session_start' | 'session_shutdown', handler: (event: unknown, ctx: PiContext) => void | Promise<void>): void;
  on(event: 'context', handler: (event: { messages: unknown[] }, ctx: PiContext) => void | Promise<void>): void;
  on(event: 'agent_start', handler: (event: unknown, ctx: PiContext) => void | Promise<void>): void;
  on(event: 'agent_settled', handler: (event: { aborted?: boolean }, ctx: PiContext) => void | Promise<void>): void;
  // A prompt that an extension drew in the terminal: the session waits until that prompt is answered.
  on(event: 'ui_prompt_start', handler: (event: PromptEvent, ctx: PiContext) => void | Promise<void>): void;
  on(event: 'ui_prompt_end', handler: (event: PromptEvent, ctx: PiContext) => void | Promise<void>): void;
  // Each tool's result before the model reads it. A handler that returns content replaces it.
  on(event: 'tool_result', handler: (event: ToolResultEvent, ctx: PiContext) => ToolResultChange | undefined | Promise<ToolResultChange | undefined>): void;
  // Each call before the tool runs. A handler can rewrite the input, or block the call with a reason.
  on(event: 'tool_call', handler: (event: ToolCallEvent, ctx: PiContext) => ToolCallBlock | undefined | void | Promise<ToolCallBlock | undefined | void>): void;
  /** Every tool pi knows, with the source of its registration. Absent from a pi older than the field. */
  getAllTools?(): ToolInfo[];
  registerTool(tool: {
    name: string;
    label: string;
    description: string;
    parameters: unknown;
    execute(id: string, params: Record<string, unknown>, signal: AbortSignal | undefined, onUpdate: unknown, ctx: PiContext): Promise<ToolResult>;
  }): void;
  sendUserMessage(content: string, options?: { deliverAs?: 'steer' | 'followUp' }): void | Promise<void>;
  /** A message of this extension's own, which pi records as `role: "custom"` with the type it carries. */
  sendMessage(message: { customType: string; content: string; display: boolean; details?: unknown }, options?: { triggerTurn?: boolean; deliverAs?: 'steer' | 'followUp' | 'nextTurn' }): void;
}

/** The type pi records with a message this extension sent, as Bellwether sends its own under `bellwether`. */
const ANNOUNCEMENT = 'your-attention';

interface ToolResultEvent { toolName: string; content: unknown[]; structuredContent?: unknown; details?: unknown }
interface ToolResultChange { content?: unknown[]; structuredContent?: unknown; details?: unknown }
interface ToolCallEvent { toolName: string; input: Record<string, unknown> }
interface ToolCallBlock { block: true; reason: string; terminate?: boolean }

const result = (text: string): ToolResult => ({ content: [{ type: 'text', text }], details: undefined });

/** `tools` loads pi's tools module, which pi maps for its extensions. A test hands in its own. */
export default function yourAttention(pi: PiApi, tools: () => Promise<PiTools | undefined> = loadPiTools): void {
  let inbox: Client | undefined;
  let agent = '';
  /** The session pi runs, as pi names it. */
  let session = '';
  let origin: NewCard['origin'];
  /** The session's name now: /name renames a session while it runs, so each use asks pi again. */
  let sessionName: () => string | undefined = () => undefined;
  /**
   * The handle an identity extension gave this session, such as `ripe-snake-11`. That extension writes it into pi's own
   * environment, and this one may load before or after it, so each use reads the variable rather than the value the
   * session started with. A session with no identity extension has none, and its name stands in.
   */
  const handle = (): string | undefined => process.env['PI_AGENT_NAME']?.trim() || undefined;
  // The workspace the pane sits in, read ahead: the origin is built synchronously every 20 seconds, and a card carries
  // the same label, so the Agent section groups this session where it runs.
  const workspaceOf = workspaceWatch(process.env['HERDR_PANE_ID']);
  const here = (): NewCard['origin'] => origin && { ...origin, name: sessionName(), ...(workspaceOf() ? { herdrWorkspace: workspaceOf() } : {}), ...(handle() ? { handle: handle() } : {}) };
  /**
   * An announcement from this extension, never the person's own words. pi records it as a message of this extension's
   * type, so a session reads it as a note from a tool and the transcript says who sent it, and an idle session is not
   * started for one: the model reads it at its next turn. A session in the middle of a turn reads it once that turn
   * ends, as it read a note queued behind the turn before.
   */
  const announce = (content: string, details: Record<string, unknown> = {}): void => {
    pi.sendMessage({ customType: ANNOUNCEMENT, content, display: true, details }, { deliverAs: 'followUp' });
  };
  /**
   * A message in the person's own words into the session. `deliverAs` goes with every one of them: pi ignores it while
   * nothing streams, and a turn that starts between the reading of the idle state and this call is a turn that refuses
   * a message naming no way to queue it. A refusal is retried once as a follow-up, which queues behind that turn, and a
   * message pi still refuses is written to the extension's log, because the error pi shows is not a record a person can
   * read later. It answers whether the session took the message, so the caller never acknowledges what never arrived.
   */
  const deliver = async (text: string, deliverAs: 'steer' | 'followUp', what: string): Promise<boolean> => {
    const attempt = async (as: 'steer' | 'followUp'): Promise<Error | undefined> => {
      try {
        await pi.sendUserMessage(text, { deliverAs: as });
        return undefined;
      } catch (e) {
        return e as Error;
      }
    };
    const first = await attempt(deliverAs);
    if (!first) return true;
    log(`could not deliver ${what} as ${deliverAs}, retrying it as a follow-up:`, first.message);
    const retried = await attempt('followUp');
    if (!retried) return true;
    log(`could not deliver ${what}:`, retried.message);
    return false;
  };
  let stop: AbortController | undefined;
  // Receipt id -> card id, for answers sent but not yet in the model context.
  // Receipt id -> the acknowledgment to send once the model's context holds that receipt: an answer's, or a notice's.
  const pending = new Map<string, () => Promise<unknown>>();
  // Each card's seal key also waits on disk, so an answer that reaches this session after pi restarted still opens.
  const secrets = new SecretRequests(Date.now, { keyDir: sealKeyDir(), maxAgeMs: secretMaxAge() });
  /** The socket a `bash` that another extension owns reads, and null once this session cannot have one. */
  let shell: SecretShell | null = null;
  /** Whether pi runs this extension's `bash`, whose spawn hook puts the grants in each command's environment. */
  let bashIsOurs = false;
  /** What became of a grant: the way the value arrives, which the answer about it states, the sentence the model reads
   * when some tool of the session doesn't get it, and whether no command does, which is the case that must keep a
   * one-time ticket unspent. */
  interface Delivery { state: GrantDelivery; text?: string; refuses: boolean }
  const delivered: Delivery = { state: 'environment', refuses: false };
  /** Whether this session's commands get the grants, which they do from the first grant on. */
  let secretBashOn: Promise<Delivery> | undefined;
  /** A `bash` that another extension registered first is the one pi runs, so the session gets its grants through a
   * socket this process serves instead. pi names the source of the registration it runs, so the two ways never both
   * claim a command: this extension's own `bash` puts the grants in the shell's environment, and the socket serves the
   * session's shell otherwise. The promise answers what became of the grant, and a failure is not kept, so the next one
   * tries again. */
  const deliverGrants = (cwd: string): Promise<Delivery> => {
    secretBashOn ??= (async (): Promise<Delivery> => {
      const rebuilt = await installSecretBash(tools, cwd, secrets, () => agent, (bash) => {
        pi.registerTool({ ...bash, execute: (id: string, params: unknown, signal?: AbortSignal, onUpdate?: unknown) => bash.execute(id, params, signal, onUpdate) } as unknown as Parameters<PiApi['registerTool']>[0]);
      }, (message) => log(message));
      const all = pi.getAllTools?.() ?? [];
      // pi runs another extension's `bash` when that one registered first, and this extension's spawn hook then never
      // reaches a command. pi that cannot name the source of the registration it runs keeps the tool just registered.
      bashIsOurs = rebuilt && whoRunsBash(all) !== 'another';
      const leftOut = shellToolsLeftOut(all);
      if (bashIsOurs && !leftOut.length) return delivered;
      const started = await startSecretShell(secrets, session, agent);
      if ('shell' in started) {
        shell = started.shell;
        return delivered;
      }
      // This extension's own `bash` keeps the grants from its spawn hook, so only a session without that one loses them
      // all, and only that session must keep a one-time ticket unspent. Either way the model hears which tool has none.
      log(`the commands of ${bashIsOurs ? leftOut.join(' and ') : 'this session'} do not get a granted secret: ${started.why}`);
      const text = bashIsOurs
        ? `The commands you run through ${leftOut.join(' or ')} do not get the value where the answer says it goes: ${started.why}. The \`bash\` tool still does. Tell the person.`
        : `The commands of this session do not get the value where the answer says it goes: ${started.why}. Tell the person.`;
      // A session with no carrier at all tells the person to restart it. A session whose carrier is installed, and whose
      // commands nothing confirmed to read the store, is a different defect, and says so rather than promising a restart
      // that would not fix it. `rebuilt` is installSecretBash's own answer, so the state never drifts from it.
      return { state: bashIsOurs ? 'environment' : rebuilt ? 'unknown' : 'none', refuses: !bashIsOurs, text };
    })().then((delivery) => { if (delivery.text !== undefined) secretBashOn = undefined; return delivery; });
    return secretBashOn;
  };
  // A session waiting on a prompt draws no output, so only pi's own lifecycle tells it apart from a session that
  // thinks. One card reports the span, and an answer on it is typed into this session's pane.
  const prompts = createPromptCards(() => (inbox && origin ? { inbox, agent, origin: here() } : undefined));

  pi.on('session_start', async (_event, ctx) => {
    // A session that starts again in this process keeps the grants it holds while its id stays the same, so the socket
    // that serves them and the flags that describe it stay too. Another session's id ends them: they were that agent's.
    const next = ctx.sessionManager.getSessionId();
    if (next !== session) {
      shell?.close();
      shell = null;
      bashIsOurs = false;
      secretBashOn = undefined;
    }
    session = next;
    agent = `pi:${session}`;
    sessionName = () => ctx.sessionManager.getSessionName?.();
    origin = { harness: 'pi', session, name: sessionName(), host: os.hostname(), ...machineOriginOrNone(), cwd: ctx.sessionManager.getCwd(), herdrPane: process.env['HERDR_PANE_ID'] };
    stop?.abort();
    stop = new AbortController();
    const mine = stop;
    // A session that starts while its inbox is stopped waits for one rather than staying without answers for good.
    const connect = async (client: Client): Promise<void> => {
      inbox = client;
      // The launcher's --tags value gives every card this session posts its default tags. The inbox keeps them, so a
      // compaction or a restart leaves them in place.
      const launched = process.env['YOUR_ATTENTION_TAGS'];
      // The write is awaited, so a card this session posts next finds the defaults already in the inbox.
      if (launched) {
        try {
          const tags = parseTagsFlag(launched);
          if (tags) await client.setDefaultTags(agent, { tags, from: 'YOUR_ATTENTION_TAGS' }).catch((e: Error) => log('could not set the default tags:', e.message));
        } catch (e) {
          log('ignoring YOUR_ATTENTION_TAGS:', (e as Error).message);
        }
      }
      void client.stream(agent, async (ev) => {
        // A new rule may move the next ask, or turn the asks on or off.
        if (ev.type === 'settings') return asks.resync();
        if (ev.type === 'guidance') {
          // Guidance is reference material the model follows when it next acts, so it waits for that turn.
          announce(`[your-attention] The person approved new card guidance, version ${ev.guidance.version}. Follow it from now on:\n${ev.guidance.text}`, { guidance: String(ev.guidance.version) });
          return;
        }
        if (ev.type === 'returned' || ev.type === 'advice') {
          // A return asks the session to revise the card and post it again, and advice may ask it to patch the card, so
          // each starts a turn on an idle session, as the Claude Code channel's push does. An announcement would wait for
          // a turn that an idle session never starts, and the card would wait on a revision nobody knows is due.
          // A return's note names its receipt, as an answer's and a notice's do, because the acknowledgment waits until that
          // text appears in the model's context.
          const note = ev.type === 'returned' ? `[your-attention ${ev.id}] ${describeReturned(ev)}` : `[your-attention] ${describeAdvice(ev)}`;
          // A return reaches this session on each connection until the model's context holds its notice, as a notice of a
          // change of hands does, so the acknowledgment waits for the receipt instead of going out with the message.
          // The notice's own return, not the card's newest close: the card may have been handed over and returned again
          // since, and that later close names another session's notice.
          if (ev.type === 'returned') {
            const at = ev.at;
            if (at !== undefined) pending.set(ev.id, () => client.ackReturn({ card: { id: ev.card.id }, at }, ev));
          }
          const what = ev.type === 'returned' ? `the return of card ${ev.card.id}` : `the advice on card ${ev.card.id}`;
          // A message the session never took is never acknowledged, so the inbox sends the return again on the next connection.
          if (!await deliver(note, ctx.isIdle() ? 'steer' : 'followUp', what)) pending.delete(ev.id);
          return;
        }
        if (ev.type === 'card' || ev.type === 'reassigned' || ev.type === 'handed-over' || ev.type === 'forwarded') {
          // A card the person sent this session from the inbox page, a copy they forwarded to it, one the inbox gave it
          // because its agent retired, and the notice that a card was handed away from this session: a message to act
          // on, not a question to answer. The inbox sends either again on each connection until the session
          // acknowledges it, so each carries a receipt, and the acknowledgment waits until the model's context holds it,
          // as an answer's does: a follow-up queued in a turn may never run.
          if (ev.type === 'reassigned') pending.set(ev.id, () => client.ackNotice(ev).catch((e: Error) => log('notice not acknowledged:', e.message)));
          if (ev.type === 'handed-over' || ev.type === 'forwarded') pending.set(ev.id, () => client.ackDeparture(ev).catch((e: Error) => log('notice not acknowledged:', e.message)));
          if (ev.type === 'card') pending.set(`card ${ev.id}`, () => client.ackSent(ev).catch((e: Error) => log('sent card not acknowledged:', e.message)));
          const note = ev.type === 'card' ? `[your-attention card ${ev.id}] ${describeSentCard(ev, client.url)}`
            : ev.type === 'handed-over' || ev.type === 'forwarded' ? `[your-attention notice ${ev.id}] ${describeHandedOver(ev)}`
              : `[your-attention notice ${ev.id}] ${describeReassigned(ev)}`;
          const what = ev.type === 'card' ? `the sent card ${ev.id}` : `the notice ${ev.id}`;
          const receipt = ev.type === 'card' ? `card ${ev.id}` : ev.id;
          // A message the session never took is never acknowledged: no receipt it would answer for is in the context.
          if (!await deliver(note, ctx.isIdle() ? 'steer' : 'followUp', what)) pending.delete(receipt);
          return;
        }
        if (ev.type === 'revoke') {
          // A revoke for a grant this session doesn't hold, such as one the inbox kept across a restart, changes nothing.
          if (!secrets.revoke(ev.case)) return;
          const note = `[your-attention] The person revoked ${ev.field} on card ${ev.card.id} (case ${ev.case}). Commands no longer get $${ev.field}.`;
          announce(note, { card_id: ev.card.id });
          return;
        }
        if (ev.type === 'secret') {
          // A record this session never held, such as one the inbox kept across a restart, changes nothing here.
          const note = secrets.ended(ev.secret, ev.reason);
          if (!note) return;
          announce(`[your-attention] ${note}`, { card_id: ev.secret.card });
          return;
        }
        if (ev.type !== 'answer') return;
        // An answer to a prompt card is typed into the pane, and the model hears nothing: the prompt already asked it.
        // Guidance the inbox bundled with it goes to the model in a message of its own, and the card is acknowledged,
        // which ends the guidance's place in the queue, only once the model holds that message.
        if (prompts.owns(ev.card.id)) {
          await prompts.answered(ev.card, ev.answer, !!ev.guidance);
          if (!ev.guidance) return;
          pending.set(ev.id, () => client.ack(ev.card.id));
          const note = `[your-attention answer ${ev.id}]${describeBundledGuidance(ev.guidance)}`;
          if (!await deliver(note, ctx.isIdle() ? 'steer' : 'followUp', `the guidance with card ${ev.card.id}`)) pending.delete(ev.id);
          return;
        }
        pending.set(ev.id, () => client.ack(ev.card.id).then(() => secrets.consumed(ev.card.id)));
        // The carrier goes in before the answer is written, because the line about each granted value states how that
        // value arrives, and only installSecretBash's own answer says so. A card with no sealed field grants nothing.
        const carries = sealedFields(ev.card).length > 0 || (ev.card.otp?.length ?? 0) > 0;
        const delivery = carries ? await deliverGrants(ctx.sessionManager.getCwd()) : undefined;
        const received = await secrets.receiveDetail(ev.card, ev.answer, delivery?.state);
        let sealed = received.text;
        if (received.granted.length && delivery?.text) sealed += `\n${delivery.text}`;
        const what = `The person answered card "${ev.card.title}" (id ${ev.card.id}):\n${describeAnswer(ev.card, ev.answer, await saveAnswerImages(client, agent, ev.answer))}${sealed ? `\n${sealed}` : ''}${describeOpenCards(ev.openCards)}${describeBundledGuidance(ev.guidance)}`;
        const text = `[your-attention answer ${ev.id}] ${what}`;
        // Steer by default; a follow-up queues behind the turn when the person asked for one. pi ignores the choice while
        // nothing streams, and a turn that starts in the meantime needs one.
        const deliverAs: 'steer' | 'followUp' = ctx.isIdle() || ev.answer.delivery !== 'followUp' ? 'steer' : 'followUp';
        if (!await deliver(text, deliverAs, `the answer to card ${ev.card.id}`)) pending.delete(ev.id);
      }, mine.signal, 'auto', { origin: here }).catch((e: Error) => log('stream stopped:', e.message));
    };
    const config = loadConfig();
    if (config) { await connect(new Client(config)); return; }
    log('no inbox yet: this session connects when one starts');
    void waitForConfig({ signal: mine.signal }).then(async (found) => {
      if (!found || mine.signal.aborted) return;
      await connect(new Client(found));
    }).catch((e: Error) => log('the wait for an inbox stopped:', e.message));
  });

  pi.on('session_shutdown', () => {
    asks.stop();
    void prompts.shutdown();
    shell?.close();
    shell = null;
    bashIsOurs = false;
    secretBashOn = undefined;
    stop?.abort();
    stop = undefined;
  });

  // pi draws the prompt and then waits, so the card goes up while nothing moves on the screen. A nested prompt is part
  // of the same span, which pi reports with one start and one end. Both handlers resolve: pi catches neither promise,
  // so a card that fails to post or to close says why on stderr rather than ending the process as an unhandled
  // rejection nobody waits for.
  pi.on('ui_prompt_start', (event) => prompts.started(event).catch((e: Error) => log('the prompt card was not posted:', e.message)));
  pi.on('ui_prompt_end', () => prompts.ended().catch((e: Error) => log('the prompt card was not closed:', e.message)));

  // The person can hold every agent they want to hear from to one rule: a session that goes inactive with no open card
  // is asked for one at the minutes the rule names, counted from when its run settled. The extension lives as long as
  // the session, so the stretch lives in memory.
  const asks = new CardAsks({
    store: memoryStore(),
    rule: async () => (inbox ? requireCardRule(inbox, agent) : { on: false, delays: [] }),
    hasOpenCard: async () => Boolean(inbox && holdsCard((await inbox.list()).results, agent)),
    // The ask starts a run of its own, which agent_start below tells apart from activity. A message pi refuses never
    // left, so throwing here lets the asks schedule treat it as unsent and move on to its next delay.
    ask: async () => {
      if (!await deliver(NO_CARD, 'steer', 'the ask for a card')) throw new Error('pi refused the ask for a card');
    },
    minuteMs: minuteMs(process.env),
    log,
  });
  // A run that starts for any reason but an ask is activity: the person typing, an answer, a card the person sent.
  pi.on('agent_start', () => asks.began());
  pi.on('agent_settled', (_event, ctx) => {
    if (!inbox || !ctx.isIdle()) return;
    asks.ended();
  });

  // A shell that cannot read a live grant fails the command with the reason, because running it with the variable
  // empty reports an expired login, not an absent code. A command that needs no secret runs as the model wrote it.
  pi.on('tool_call', async (event) => {
    if (!SHELL_TOOLS.includes(event.toolName)) return undefined;
    const command = event.input['command'];
    if (typeof command !== 'string') return undefined;
    // A command that reads a name this session asked for, with no live grant behind it, fails here and names the card:
    // a value that never arrived must not reach the person as the tool's own authentication error.
    const missing = secrets.missingIn(command, agent);
    if (missing) return { block: true, reason: missing };
    if (!shell) return undefined;
    // This extension's own `bash` already gets the grants from its spawn hook, with no token and no second process.
    if (event.toolName === 'bash' && bashIsOurs) return undefined;
    // A background job's output lands in a log nobody masks later, so its shell masks as it writes. pi's foreground bash
    // stops reading at the shell's exit, where a masker process would still hold the output, so that path masks the tool
    // result instead, which the extension already does for every tool.
    const background = event.toolName === 'bash_bg' || event.input['run_in_background'] === true;
    let rewritten: string | undefined;
    try {
      rewritten = await shell.apply(command, background);
    } catch (e) {
      return { block: true, reason: (e as Error).message };
    }
    if (rewritten !== undefined) event.input['command'] = rewritten;
    return undefined;
  });

  // A value a command printed reaches the model as [secret NAME], whichever tool read it.
  pi.on('tool_result', (event) => {
    if (!secrets.received) return undefined;
    const content = secrets.maskDeep(event.content);
    const structuredContent = secrets.maskDeep(event.structuredContent);
    const details = secrets.maskDeep(event.details);
    const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
    if (same(content, event.content) && same(structuredContent, event.structuredContent) && same(details, event.details)) return undefined;
    return { content, ...(event.structuredContent === undefined ? {} : { structuredContent }), details };
  });

  pi.on('context', (event) => {
    if (!pending.size || !inbox) return;
    const seen = JSON.stringify(event.messages);
    for (const [receipt, ack] of pending) {
      if (!seen.includes(receipt)) continue;
      pending.delete(receipt);
      ack().catch(() => {});
    }
  });

  const need = (): Client => {
    if (!inbox) throw new Error(NO_INBOX);
    return inbox;
  };

  for (const tool of cardTools) {
    pi.registerTool({
      name: tool.name,
      label: tool.name.replace('_', ' '),
      description: tool.description,
      parameters: Type.Unsafe(tool.schema),
      async execute(_id, args, _signal, _onUpdate, ctx) {
        // A one-time code becomes a grant inside the tool, so the shell that delivers grants is built here as well. A
        // tool that loses a background command keeps its ticket: the command that spends the code runs through bash.
        const deliver = async (): Promise<string | undefined> => {
          const delivery = await deliverGrants(ctx?.sessionManager.getCwd() ?? process.cwd());
          return delivery.refuses ? delivery.text : undefined;
        };
        return result(await runTool({ inbox: need(), secrets, agent, origin: async () => (origin && { ...here(), ...(await herdrPlace(origin.herdrPane)) }), arrival: 'as a user message', deliverGrants: deliver, asked: () => asks.ours() }, tool.name, args));
      },
    });
  }
}
