// Checks the principles that a test can read off the source.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { check, principleHeadings } from '../../scripts/check-principle-links.ts';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const core = fs.readdirSync(path.join(ROOT, 'src/core'), { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts'));
const read = (f: string): string => fs.readFileSync(path.join(ROOT, 'src/core', f), 'utf8');

describe('principles', () => {
  it('the core uses web standards only', () => {
    for (const f of core) {
      const imports = [...read(f).matchAll(/from '([^']+)'/g)].map((m) => m[1] ?? '');
      for (const i of imports) {
        const inside = /^\.\.?\//.test(i) && !path.relative('src/core', path.join('src/core', path.dirname(f), i)).startsWith('..');
        assert.ok(inside, `${f} imports ${i}: the core may import only other core files`);
      }
      assert.doesNotMatch(read(f), /\b(process|Buffer|require)\b[.(]/, `${f} uses a Node global`);
    }
  });

  it('the inbox keeps no timers: timeouts come from the platform alarm', () => {
    assert.doesNotMatch(read('inbox.ts'), /set(Timeout|Interval)\(/);
  });

  it('the page shows an agent as connected only from presence, and keeps no list of its own', () => {
    // DP18 and DP34: presence comes from the connections an inbox holds right now. A list the page remembered would
    // show a session that has ended as connected, and the person would send a card that goes nowhere.
    const panel = fs.readFileSync(path.join(ROOT, 'web/agents.js'), 'utf8');
    assert.doesNotMatch(panel, /\b(localStorage|sessionStorage|store)\b/, 'the agent list lives in GET /v1/state only');
    assert.doesNotMatch(panel, /online:\s*true/, 'only a presence row makes an agent online');
  });

  it('a card that waited for an offline agent goes out when that agent connects', () => {
    // DP19: the inbox keeps what it cannot deliver yet, and hands it over when the session comes back.
    const connect = /connect\(caller: Caller[\s\S]*?\n  \}/.exec(read('inbox.ts'))?.[0] ?? '';
    assert.match(connect, /this\.deliverSent\(agent(, \{ to: send \})?\);/, 'a connection takes the cards that waited for its agent');
  });

  it('each row of the agent list shows what presence says about that agent, before the person writes', () => {
    // DP18: the person sees whether an agent is listening or offline before starting to write to it, and the row reads
    // it from the agent list that presence fills, not from a state of its own. The field shows the agents online now and
    // reads every agent through the search, and every row sends only to its own agent, so a card never goes to a name the
    // section does not show.
    const panel = fs.readFileSync(path.join(ROOT, 'web/components.js'), 'utf8');
    const section = /export function AllAgents[\s\S]*?\n}\n/.exec(panel)?.[0] ?? '';
    const row = /function AgentRow[\s\S]*?\n}\n/.exec(panel)?.[0] ?? '';
    const list = fs.readFileSync(path.join(ROOT, 'web/agents.js'), 'utf8');
    const shown = /export function visibleAgents[\s\S]*?\n}\n/.exec(list)?.[0] ?? '';
    assert.match(section, /const matches = visibleAgents\(agents, query, writing\)/, 'the field shows the rows the list picks, and keeps the open row');
    assert.match(shown, /query\.trim\(\) \? searchAgents\(agents, query\) : agents\.filter\(\(a\) => a\.online\)/, 'an empty field shows the agents online now, and a search reads every agent');
    assert.match(shown, /a\.id === keep/, 'the row a message is written in stays while its field is open');
    assert.match(row, /\$\{agent\.status\}/, 'the state line is that row agent\'s, from the presence list');
    assert.doesNotMatch(section + row, /pickedAgent|h\('select'/, 'no drop-down and no pick stands between a row and its own agent');
  });

  it('refuses a sealed value on a card the agent closed, since no process would be left to open it', () => {
    // DP21: a closed card still takes an answer, but a secret sealed on it would be stored and opened by nobody. The key
    // pair lives only in the memory of the process that posted the card, and the close took the request back.
    const answer = /async takeAnswer\(id: string[\s\S]*?\n  \}\n/.exec(read('inbox.ts'))?.[0] ?? '';
    // An exact `else if` with the guard alone, after the decline branch: a widened condition, or a negation, moves it and
    // stops this matching.
    const decline = answer.indexOf('isDecline(v)) values[field] = { decline: true }');
    const refusal = answer.indexOf('else if (agentClosed(posted)) throw new InboxError(409');
    assert.ok(decline >= 0, 'the field keeps the decline');
    assert.ok(refusal > decline, 'the refusal follows the decline, and tests the closed card alone');
  });

  it('the agent chip on a card sends a message the same way the agents section does', () => {
    // DP24: a message to an agent is a card on its stream, never a chat and never a second route. The chip on a card and
    // the row of the agents section send through one function, and one message says why a send failed.
    const panel = fs.readFileSync(path.join(ROOT, 'web/components.js'), 'utf8');
    const sender = /async function sendAgentCard[\s\S]*?\n}\n/.exec(panel)?.[0] ?? '';
    assert.match(sender, /v1\/send/, 'the one send path is POST /v1/send');
    const dialog = /export function AgentMessageDialog[\s\S]*?\n}\n/.exec(panel)?.[0] ?? '';
    assert.match(dialog, /sendAgentCard\(agent, draft,/, 'the dialog sends through the function the section uses');
    assert.doesNotMatch(dialog + sender, /v1\/(cards|message|chat)/, 'no second route delivers a message');
    assert.match(dialog, /title: `Send a card to \$\{name\}`/, 'the dialog names the agent it sends to');
  });

  it('the agent search reads every fact the section shows of an agent', () => {
    // DP18 and DP43: a person remembers a fragment of a session name, a directory, or the pane a session runs in, so
    // the search reads all of them, anywhere in the field, and the pane comes from the connection presence keeps.
    const panel = fs.readFileSync(path.join(ROOT, 'web/agents.js'), 'utf8');
    const search = /export function searchAgents[\s\S]*?\n}\n/.exec(panel)?.[0] ?? '';
    assert.match(search, /\[a\.name, a\.id, a\.cwd, a\.pane, a\.workspaceLabel\]/, 'the search reads the name, the id, the directory, the pane and the workspace the section groups by');
    assert.match(search, /includes\(q\)/, 'a match reads anywhere in a field, not only at its start');
    assert.match(panel, /p\.origin\.herdrPane/, 'the pane of a row is the one its presence carries');
  });

  it('the guidance card labels each row from presence, and opens the pane a connection reported', () => {
    // DP14 and DP43: the person picks the agents that get the guidance by the name each session reports, not by an id
    // they cannot place, and a session in a herdr pane is one click away even when it posted no card.
    const panel = fs.readFileSync(path.join(ROOT, 'web/components.js'), 'utf8');
    const form = /export function BroadcastForm[\s\S]*?\n}\n/.exec(panel)?.[0] ?? '';
    assert.match(form, /pickerName\(a, cards, presence\)/, 'a row reads its name from presence, then from the cards, then the id');
    assert.match(form, /https:\/\/herdr\.invalid\/v1\/pane\/\$\{pane\}/, 'a row of a session in a pane opens that pane');
  });

  it('a connection carries its origin onto the presence row', () => {
    // DP34: presence comes from the connections an inbox holds, so the name and the pane a session reports arrive with
    // the connection, and a session with no card in the inbox still has a name.
    const source = read('inbox.ts');
    assert.match(source, /this\.setPresence\(agent, true, opts\.channelOff, opts\.origin, caller\.token, series \?\? null\);/, 'connect passes the origin it was given to the presence, the token it connected with, and its series');
    assert.match(source, /connectionOrigin\(reported\) \?\? before\?\.origin/, 'a connection that reports none keeps the origin the row had');
  });

  it('the panel that sends a card names each agent from the presence row, then from its cards', () => {
    // DP43: a card shows the session name and where it runs, and the list the person picks from names the same
    // session the same way. Most sessions have posted no card, so a list that read only cards named them by an id.
    const list = fs.readFileSync(path.join(ROOT, 'web/agents.js'), 'utf8');
    assert.match(list, /name: pickerName\(id, cards, presence\)/, 'a row reads its name from presence, then from the cards, then the id');
    assert.doesNotMatch(list, /reported\.name/, 'no other rule names a row');
  });

  it('a pin groups by the property it names, a tag value or an agent', () => {
    // DP15: a pin lifts what the card itself carries, so a tag pin reads that tag and an agent pin the agent that
    // posted the card. An agent's heading is the name presence and the cards give it, never a list the page kept.
    const queue = fs.readFileSync(path.join(ROOT, 'web/queue.js'), 'utf8');
    assert.match(queue, /Array\.isArray\(pin\) \? tagOf\(c, pin\[0\]\) === tagSide\(pin\[1\], chars\)/, 'a tag pin matches the card tag, and an agent pin the agent that posted it');
    assert.match(queue, /agentName\(pin\?\.agent/, 'an agent pin is named the way the inbox names that agent');
  });

  it('a guidance proposal diffs only the editable text, so the catalog never reads as removed', () => {
    // DP14: the widget catalog and the tag values reach an agent beside the guidance text, so an approval card that
    // compared anything more would show them as lines the person deletes by approving.
    const guidance = / {2}guidance\(\): Guidance \{[\s\S]*?\n {2}\}/.exec(read('inbox.ts'))?.[0] ?? '';
    assert.match(guidance, /guidanceTextOnly\(stored\.text/, 'the stored text reads back as the guidance alone');
    assert.match(guidance, /this\.store\.put\('meta', 'guidance', repaired\)/, 'the repair is stored, so every read gives the same text');
    for (const f of ['web/components.js', 'src/tui/cardview.ts']) {
      const diff = fs.readFileSync(path.join(ROOT, f), 'utf8');
      assert.match(diff, /guidanceDiff\(current\.text, b\.text/, `${f} diffs the two guidance texts, and nothing beside them`);
    }
  });

  it('a pi prompt becomes a card from pi\'s own events, and its answer is typed into that session\'s pane', () => {
    // DP16: a harness blocker blocks the agent until the person answers. The block comes from the lifecycle pi reports,
    // since a screen shows the same thing for a session that thinks, and the answer goes to the pane the session
    // reports about itself, never to a pane an answer or a card names.
    const extension = fs.readFileSync(path.join(ROOT, 'src/integrations/pi/extension.ts'), 'utf8');
    assert.match(extension, /pi\.on\('ui_prompt_start'/, 'the wait is read from the event pi sends when a prompt opens');
    assert.match(extension, /pi\.on\('ui_prompt_end'/, 'the card closes from the event that says the wait is over');
    // DP16 continues: pi catches neither promise, so each handler settles its own, with the reason on stderr.
    for (const event of ['ui_prompt_start', 'ui_prompt_end']) {
      // The whole registration, wherever its lines end: the call may wrap and its catch may sit on any of those lines.
      const start = extension.indexOf(`pi.on('${event}'`);
      assert.ok(start >= 0, `the ${event} registration is read`);
      // The call ends where its parentheses balance, so nothing after it counts, whether another call follows or not.
      let depth = 0;
      let handler = extension.slice(start);
      for (let i = start; i < extension.length; i++) {
        if (extension[i] === '(') depth++;
        else if (extension[i] === ')' && --depth === 0) {
          handler = extension.slice(start, i + 1);
          break;
        }
      }
      assert.match(handler, /\.catch\(/, `the ${event} handler resolves, so a prompt card that fails leaves no rejection nobody holds`);
    }
    const prompt = fs.readFileSync(path.join(ROOT, 'src/integrations/pi/prompt.ts'), 'utf8');
    assert.match(prompt, /kind: 'blocked'/, 'the prompt posts the blocked kind a harness gets');
    assert.match(prompt, /send-keys', open\.pane,/, 'keys go to the pane this session reported');
    assert.doesNotMatch(prompt, /card\.origin/, 'the pane of a card never decides where a keystroke goes');
  });

  it('a tag added to a card after it posted reaches search at once', () => {
    // DP13: search reads the card's tags, so a change to them re-indexes the card rather than waiting for another post.
    const tag = / {2}tagCard\(caller: Caller[\s\S]*?\n {2}\}/.exec(read('inbox.ts'))?.[0] ?? '';
    assert.match(tag, /this\.store\.index\(id,/, 'the tag route re-indexes the card it changed');
  });

  it('every principle in PRINCIPLES.md has a statement and a reason', () => {
    const text = fs.readFileSync(path.join(ROOT, 'PRINCIPLES.md'), 'utf8').replace(/\r\n/g, '\n');
    const sections = text.split('\n### ').slice(1);
    assert.ok(sections.length >= 40, `found ${sections.length} principles`);
    for (const s of sections) {
      const paragraphs = s.split('\n## ')[0]!.split('\n\n').slice(1).filter((p) => p.trim());
      assert.ok(paragraphs.length >= 2, `principle "${s.split('\n')[0]}" needs a statement and a reason`);
    }
  });

  it('every principle is numbered, in document order', () => {
    const headings = principleHeadings(ROOT);
    assert.deepEqual(
      headings.map((h) => h.title.match(/^DP(\d+): /)?.[1]),
      headings.map((_, i) => String(i + 1)),
      'each heading reads DP1, DP2, … in document order',
    );
  });

  it('every link to a principle reaches a heading', () => {
    const { headings, links, broken, mismatched } = check(ROOT);
    assert.ok(links.length >= 3, `found ${links.length} links to a principle`);
    assert.deepEqual(
      broken.map((l) => `${l.file}:${l.line}: ${l.text}`),
      [],
      'each link names an anchor of a heading in PRINCIPLES.md',
    );
    assert.deepEqual(
      mismatched.map((l) => `${l.file}:${l.line}: ${l.text}`),
      [],
      'each link that shows a number shows the number of the heading it reaches',
    );
    assert.equal(new Set(headings.map((h) => h.anchor)).size, headings.length, 'every heading has its own anchor');
  });
});
