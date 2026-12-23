// The example triage agent: it dials in on the card.created hook, runs the checks in ./checks.ts on each new card, and
// passes the card or returns it to its agent with the reason. Run it with
//   node examples/triage-agent/triage-agent.ts [--config FILE] [--name NAME]
import { parseArgs } from 'node:util';
import { Client, loadConfig as loadAgentConfig, loadExtensionConfig } from '../../src/client.ts';
import { runCardHook } from '../../src/extensions/card-hook.ts';
import { checkCard, defaultConfigPath, hookTimeoutMs, loadConfig } from './checks.ts';
import { outageCard, type Outage } from './outage.ts';
import { TriageState } from './state.ts';

const { values } = parseArgs({
  options: {
    config: { type: 'string' },
    name: { type: 'string', default: 'triage-example' },
    'screen-open': { type: 'boolean', default: false },
  },
});
const name = values.name;
const log = (...a: unknown[]): void => console.error(new Date().toISOString(), `[${name}]`, ...a);
const inbox = loadExtensionConfig();
if (!inbox) {
  log('No inbox found: start one with `your-attention serve`, or set YOUR_ATTENTION_URL and YOUR_ATTENTION_TOKEN to an extension token.');
  process.exit(1);
}
const configFile = values.config ?? defaultConfigPath();
const cfg = loadConfig(configFile, log);
// `--screen-open` takes the open cards that have no triage verdict yet on this connection. A restart without it goes
// back to screening new cards only.
const screen = values['screen-open'] ? 'open' : cfg.screen;
log(`config ${configFile}: vale ${JSON.stringify(cfg.vale)}, classifier ${JSON.stringify(cfg.classifier)}, PR verdict ${cfg.prVerdict ? JSON.stringify(cfg.prVerdict.command) : 'off'}, PR status ${cfg.prStatus === false ? 'off' : JSON.stringify(cfg.prStatus.gh)}, policy ${JSON.stringify(cfg.policy)}, at most ${cfg.maxReturns} returns, screening ${screen === 'open' ? 'the open cards too' : 'new cards only'}, rulings log ${cfg.logFile}`);
const state = new TriageState(cfg.stateFile);
if (state.warning) log(state.warning);
const stop = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => stop.abort());
// The inbox takes no card from an extension token, so the card about a broken check goes out with this machine's agent
// token. It reads the file that gave the extension its inbox, so a pairing in client.json can't send the card elsewhere.
// Without an agent token there, the log alone says it.
const reportOutage = async (outage: Outage): Promise<void> => {
  const agent = loadAgentConfig(undefined, { only: inbox.source ?? 'server.json' });
  if (!agent || agent.token === inbox.token) { log(`no agent token for ${inbox.url}, so no card says that ${outage.check} fails: ${outage.reason}`); return; }
  const posted = await new Client(agent).post(outageCard(outage, name, state, configFile));
  log(`posted card ${posted.id}: ${outage.check} fails on card after card`);
};
await runCardHook({ ...inbox, name, timeoutMs: hookTimeoutMs(cfg), screen, log }, (ev, _call, signal) => checkCard(ev.card, cfg, (...a) => log(...a), { signal, state, deadline: ev.deadline, reportOutage }), stop.signal);
