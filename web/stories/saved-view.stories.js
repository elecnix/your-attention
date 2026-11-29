// Saved templates and widgets, as the person browses them from the top bar: the list, a template drawn with sample values
// beside its source, and a widget. Fetch answers from these fixtures, and nothing reaches an inbox.
import { TemplatesLink } from '../saved-view.js';
import { h } from '../env.js';

export default { title: 'Page/Saved templates and widgets' };

const day = 24 * 3600_000;
const now = Date.parse('2026-11-29T12:00:00Z');

const PLAN = `root = Card([goal, steps])
goal = TextContent({{goal}})
steps = Form("plan", buttons, [step])
buttons = Buttons([])
step = FormControl("What should the run do next?", RadioGroup("next", [now, later]))
now = RadioItem("Run it tonight", "", "tonight")
later = RadioItem("Wait for the review", "", "review")`;

const PR = `root = Card([line, head, state, open])
line = Separator()
head = CardHeader({{title}}, {{repo}})
state = TextContent({{state}}, "small")
open = Buttons([link], "row")
link = Button("Open the pull request", @OpenUrl({{url}}), "secondary")`;

const TEMPLATES = [
  {
    name: 'plan', versions: [
      { version: 1, source: PLAN, at: now - 20 * day, agent: 'claude:nightly-eval' },
      { version: 2, source: PLAN.replace('What should the run do next?', 'When should the run go?'), feedback: 'Shorter: say when, not what.', at: now - 6 * day, agent: 'claude:nightly-eval' },
    ],
  },
  {
    name: 'release-notes', versions: [
      { version: 1, source: 'root = TextContent("Nothing yet")', at: now - 30 * day },
      { version: 2, source: 'root = Card([notes])\nnotes = TextContent({{notes}})', feedback: 'Start with what the person can do, not with the refactor.', at: now - 2 * day, agent: 'pi:release' },
    ],
  },
];

const WIDGETS = [
  { name: 'mermaid', builtin: true, versions: [{ version: 1, source: 'root = Mermaid({{source}})', at: 0 }] },
  {
    name: 'pull-request', versions: [
      { version: 1, source: PR, at: now - 9 * day, agent: 'claude:review' },
      { version: 2, source: PR, feedback: 'Show the state in the header line.', when: 'When a card reviews, merges or reports on a pull request.', response: 'The answer goes to the agent as {{merge}}.', at: now - day, agent: 'claude:review' },
    ],
  },
];

/** The body the inbox would answer with: the source with each placeholder filled with its sample value, as the preview
 * request fills it, with each placeholder set to its own name. */
const filled = (source, vars) => source.replace(/\{\{(\w+)\}\}/g, (_, k) => JSON.stringify(vars[k] ?? k));

function stand() {
  window.fetch = async (url, init) => {
    const path = String(url);
    if (path.endsWith('/v1/templates')) return Response.json(TEMPLATES);
    if (path.endsWith('/v1/widgets')) return Response.json(WIDGETS);
    if (/\/v1\/templates\//.test(path)) return Response.json(TEMPLATES.find((t) => path.endsWith(t.name)) || TEMPLATES[0]);
    if (/\/v1\/widgets\//.test(path)) return Response.json(WIDGETS.find((w) => path.endsWith(w.name)) || WIDGETS[1]);
    if (path.endsWith('/v1/preview')) {
      const sent = JSON.parse(String(init && init.body)).card;
      if (sent.template) return Response.json({ body: filled(TEMPLATES.find((t) => t.name === sent.template.name).versions[sent.template.version - 1].source, sent.template.vars) });
      // A widget is placed at the version the request names, with each placeholder set to its own name.
      const at = Number(/@(\d+)/.exec(sent.body)[1]);
      return Response.json({ body: filled(WIDGETS[1].versions[at - 1].source, {}) });
    }
    return Response.json({});
  };
}

function view(props) {
  stand();
  const root = document.createElement('div');
  window.__OpenUI.createRoot(root).render(h(TemplatesLink, { cards: [], presence: {}, ...props }));
  return root;
}

export const List = { render: () => view({ startOpen: true }) };

export const TemplateDetail = { render: () => view({ startOpen: true, startPick: { kind: 'template', name: 'release-notes', latest: 2 } }) };

export const WidgetDetail = { render: () => view({ startOpen: true, startPick: { kind: 'widget', name: 'pull-request', latest: 2 } }) };
