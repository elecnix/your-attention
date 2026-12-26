// How a card becomes OpenUI Lang, and how a filled form becomes the answer. The page and the terminal client share
// this file, so both send the same values for the same card. It touches no browser API.
const J = JSON.stringify;

// Every row of buttons ends with Dismiss. It closes the card without the agent hearing anything, and the page keeps what
// the person had typed. The button's name is also its tooltip and its accessible label.
export const DISMISS = 'Dismiss without telling the agent';
const dismissButton = (name) => `${name} = IconButton(${J(DISMISS)}, Icon("eye-off"), @ToAssistant("dismiss"), "secondary")`;

// What a secret field says in place of its input when the agent has closed the card. The close took the request back, and
// a value sealed on it now would open in no session: the key that opens it lives only in the process that posted the card.
// The inbox answers the same sentence to an answer a stale tab sends anyway.
export const CLOSED_SECRET = 'This card is closed, so the inbox takes no value for this field. Ask the agent to post the card again.';

// What a secret field says in place of its input when the card's answer goes to no stream. The agent stream is the one
// reader that gets a sealed value, so a card whose `deliver` is `none` has no session to open it. The inbox answers the
// same sentence to an answer a stale tab sends anyway.
export const NOWHERE_SECRET = 'This card sends its answer to no session, so the inbox takes no value for this field. Ask the agent to post a card that waits for an answer.';

/** Why a value sealed on this card would open in no session: its agent closed it and took the request back, or it
 * delivers its answer to no stream. Null when the session that asked still receives the answer, as it does on a card the
 * person dismissed, which the agent never hears of. A card stored before the field has no `deliver`, which reads as the
 * default stream, as `presenceOf` in queue.js does. The inbox refuses a value with the same reason. */
export function sealedNowhere(card) {
  const kind = card.closed && card.closed.kind;
  if (kind && kind !== 'dismissed') return CLOSED_SECRET;
  if (card.deliver === 'none') return NOWHERE_SECRET;
  return null;
}

// The same sentence the inbox refuses such an answer with, shown on the button before the person presses it.
export const ANSWER_STAYS = 'Send this answer first: it holds a field only the agent that asked can use.';

/** The actions a card offers besides an answer. A forward sends a copy, so every card but one of the inbox's own offers it.
 * A hand-over moves the card: a blocked or dialog card keeps its own session, whose prompt takes the answer. */
export const offersForward = (c) => !c.archivedAt && c.kind !== 'system';
export const offersHandOver = (c) => offersForward(c) && !c.dialog && c.kind !== 'blocked' && c.deliver !== 'none';

/** The statements of those buttons and their names, which every row of buttons puts before Dismiss. */
function outwardButtons(c, prefix = '') {
  const all = [
    offersForward(c) && ['forward', 'Forward', 'forward'],
    offersHandOver(c) && ['handOver', 'Hand over', 'hand over'],
  ].filter(Boolean).map(([name, label, message]) => [prefix ? `${prefix}${name[0].toUpperCase()}${name.slice(1)}` : name, label, message]);
  return {
    names: all.map(([name]) => `${name}, `).join(''),
    lines: all.map(([name, label, message]) => `${name} = Button(${J(label)}, @ToAssistant(${J(message)}), "secondary")`),
  };
}

/** Whether a value of an answer says anything: a box left off, an empty field and an empty list say nothing. */
export const isFilled = (v) => (v && typeof v === 'object' ? Object.values(v).some(isFilled) : v !== undefined && v !== null && v !== '' && v !== false);

/** What a forward or a hand-over is about to do with the card and with what the person filled in. `nowhere` is a card
 * that delivers its answer to no agent, which only a forward takes. */
export function outwardWords({ handOver, answer, stays, holder, picked = 'the agent you pick', nowhere = false }) {
  if (answer && nowhere) return `Your answers are saved on this card, which sends its answer to no agent. ${picked} receives a copy with the same answers and your note. The card stays with ${holder}.`;
  if (answer) {
    return handOver
      ? `Your answers go with the card to ${picked}, which receives them as the card's answer. ${holder} hears that the card moved, and never receives the answers.`
      : `Your answers go with the card. ${holder} receives them as your answer, and ${picked} receives a copy with the same answers and your note. The card stays with ${holder}.`;
  }
  const none = stays ? `Your answers stay on this card: it holds a field only ${holder} can use.` : 'You have filled in nothing, so no answer goes with the card.';
  if (nowhere) return `${none} A copy goes to ${picked}, with your note. The card stays with ${holder}, and sends its answer to no agent.`;
  return handOver
    ? `${none} The card moves to ${picked}, and its answer goes there now. ${holder} hears that it moved, and stops waiting for the answer.`
    : `${none} A copy goes to ${picked}, with your note. The card stays with ${holder}, which still receives its answer, and nothing tells it that the card moved.`;
}

// OpenUI Lang for a card that brings no body of its own.
export function cardSource(c) {
  // A secret card that an older inbox stored asks for one value, in the field `sealed`, as the secret widget draws it.
  if (c.kind === 'secret' && c.secret) {
    return withAnswerFooter([
      'root = Form("secret", secretButtons, [secretField])',
      'secretButtons = Buttons([])',
      `secretField = FormControl(${J(c.secret.name)}, SecretInput("sealed", ${J(JSON.stringify(c.secret.publicKey))}))`,
    ].join('\n'), c);
  }
  // A body with forms of its own keeps them where the agent placed them, and gets the comment and buttons below.
  // So does a body with no form and no options or questions, so the card stays answerable.
  if (keepsOwnForm(c)) return withAnswerFooter(c.body, c);
  const out = outwardButtons(c);
  if (c.kind === 'blocked' && c.options && c.options.length) {
    // The sidecar read these choices from the agent's dialog, and presses the one you pick in that pane.
    return [
      'root = Card([screen, form])',
      `screen = CodeBlock("text", ${J(c.screen || '(screen unavailable)')})`,
      `form = Form(${J(c.id)}, buttons, [fcChoice])`,
      'fcChoice = FormControl("Your answer", choice)',
      `choice = OptionCards("choice", "single", [${c.options.map((_, j) => `c${j}`).join(', ')}])`,
      ...c.options.map((o, j) => `c${j} = OptionCard(${J(optionValue(o))}, ${J(o.label)}, "")`),
      `buttons = Buttons([save, go, skip, ${out.names}dismiss], "row")`,
      'save = Button("Press it in the session", @ToAssistant("send answer"), "primary")',
      'go = Button("Open session", @ToAssistant("open session"), "secondary")',
      'skip = Button("Skip for now", @ToAssistant("skip"), "secondary")',
      ...out.lines,
      dismissButton('dismiss'),
    ].join('\n');
  }
  if (c.kind === 'blocked') {
    return [
      'root = Card([screen, buttons])',
      `screen = CodeBlock("text", ${J(c.screen || '(screen unavailable)')})`,
      `buttons = Buttons([go, skip, ${out.names}dismiss], "row")`,
      'go = Button("Open session", @ToAssistant("open session"), "primary")',
      'skip = Button("Skip for now", @ToAssistant("skip"), "secondary")',
      ...out.lines,
      dismissButton('dismiss'),
    ].join('\n');
  }
  // The page shows the title above the text and attachments, so a generated card has no header.
  const parts = [];
  const L = [];
  if (c.body) { parts.push('custom'); L.push(c.body.replace(/^\s*root\s*=/m, 'custom =')); }
  // Each question is a section of its own: the question as a heading, its text, its options and a comment field, so the
  // person answers it while it is in mind. Each section is a form without buttons, and Send answer carries every form.
  (c.questions || []).forEach((q, i) => {
    parts.push(`qt${i}`, `qf${i}`);
    L.push(`qt${i} = TextContent(${J([`### ${q.question}`, q.text].filter(Boolean).join('\n\n'))})`);
    const opts = (q.options || []).map((o, j) => [`o${i}_${j}`, o]);
    if (!opts.length) {
      L.push(`qf${i} = Form(${J(`${c.id}:q${i}`)}, qb${i}, [fc${i}])`, `qb${i} = Buttons([])`, `fc${i} = FormControl("Your answer", TextArea("q${i}", "", 3))`);
      return;
    }
    L.push(`qf${i} = Form(${J(`${c.id}:q${i}`)}, qb${i}, [fc${i}, fcc${i}])`, `qb${i} = Buttons([])`);
    L.push(`fc${i} = FormControl(${J(q.multiSelect ? 'Your answers' : 'Your answer')}, q${i})`);
    L.push(`q${i} = OptionCards("q${i}", ${J(q.multiSelect ? 'multiple' : 'single')}, [${opts.map(([r]) => r).join(', ')}])`);
    opts.forEach(([r, o]) => L.push(`${r} = OptionCard(${J(o.label)}, ${J(o.label)}, ${J(o.description || '')})`));
    L.push(`fcc${i} = FormControl("Comment on this question", TextArea(${J(`q${i}_comment`)}, "Why, or anything to add", 2))`);
  });
  const controls = [];
  if (c.options && c.options.length) {
    controls.push('fcChoice');
    L.push('fcChoice = FormControl("Your answer", choice)');
    L.push(`choice = OptionCards("choice", ${J(c.multiple ? 'multiple' : 'single')}, [${c.options.map((_, j) => `c${j}`).join(', ')}])`);
    c.options.forEach((o, j) => L.push(`c${j} = OptionCard(${J(optionValue(o))}, ${J(o.label)}, ${J(o.description || '')})`));
  }
  controls.push('fcComment');
  L.push('fcComment = FormControl("Comment", comment)', 'comment = TextArea("comment", "Anything to add?", 3)');
  parts.push('form');
  L.push(`form = Form(${J(c.id)}, buttons, [${controls.join(', ')}])`,
    `buttons = Buttons([save, skip, ${out.names}dismiss], "row")`,
    'save = Button("Send answer", @ToAssistant("send answer"), "primary")',
    'skip = Button("Skip for now", @ToAssistant("skip"), "secondary")',
    ...out.lines,
    dismissButton('dismiss'));
  return [`root = Card([${parts.join(', ')}])`, ...L].join('\n');
}

// Every card ends with the page's comment box, Send answer and Skip. The page's statements start with ya, so they leave
// the agent's names alone. A body with a field of its own named comment keeps it, and the answer joins both texts.
function withAnswerFooter(body, card) {
  const out = outwardButtons(card, 'ya');
  return [
    'root = Card([yaBody, yaAnswer])',
    body.replace(/^\s*root\s*=/m, 'yaBody ='),
    'yaAnswer = Form("yaAnswer", yaButtons, [yaFcComment])',
    'yaFcComment = FormControl("Comment", yaComment)',
    'yaComment = TextArea("comment", "Anything to add?", 3)',
    `yaButtons = Buttons([yaSave, yaSkip, ${out.names}yaDismiss], "row")`,
    'yaSave = Button("Send answer", @ToAssistant("send answer"), "primary")',
    'yaSkip = Button("Skip for now", @ToAssistant("skip"), "secondary")',
    ...out.lines,
    dismissButton('yaDismiss'),
  ].join('\n');
}

/** The statements of OpenUI Lang source, by name: each `name = Call(args)` with its strings, numbers and references. */
export function parseSource(source) {
  const out = {};
  for (const line of String(source || '').split('\n')) {
    const m = /^\s*(\w+)\s*=\s*(\w+)\((.*)\)\s*$/.exec(line);
    if (!m) continue;
    try { out[m[1]] = { call: m[2], args: parseArgs(m[3]) }; } catch {}
  }
  return out;
}

function parseArgs(text) {
  let i = 0;
  const space = () => { while (/\s/.test(text[i] || '')) i++; };
  const value = () => {
    space();
    const ch = text[i];
    if (ch === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      const s = JSON.parse(text.slice(i, j + 1));
      i = j + 1;
      return s;
    }
    if (ch === '[') { i++; const list = items(']'); return list; }
    if (ch === '{') {
      // An object inside the arguments, such as rules: skip to the matching close.
      const close = '}';
      let depth = 0;
      for (; i < text.length; i++) { if (text[i] === ch) depth++; else if (text[i] === close && --depth === 0) { i++; break; } else if (text[i] === '"') { i++; while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1; } }
      return null;
    }
    const m = /^[@$]?[\w.-]+/.exec(text.slice(i));
    if (!m) throw new Error(`cannot read ${text.slice(i, i + 10)}`);
    i += m[0].length;
    space();
    if (text[i] === '(') { i++; return { call: m[0], args: items(')') }; }
    return /^-?\d/.test(m[0]) ? Number(m[0]) : { ref: m[0] };
  };
  const items = (end) => {
    const list = [];
    space();
    if (text[i] === end) { i++; return list; }
    for (;;) {
      list.push(value());
      space();
      if (text[i] === ',') { i++; continue; }
      if (text[i] === end) { i++; return list; }
      throw new Error('expected a comma');
    }
  };
  text += '\u0000';
  return items('\u0000');
}

/** What each field of a card's own forms asks, and the label of each choice, read from the card's source. */
function fieldLabels(source) {
  const st = parseSource(source);
  // An argument is a reference to another statement, or a call written in place.
  const get = (v) => (v && v.ref ? st[v.ref] : v && v.call ? v : undefined);
  const fields = {};
  const field = (s, label) => {
    if (!s || typeof s.args[0] !== 'string') return;
    const choices = {};
    // The items are the list argument: second for most fields, third for OptionCards.
    for (const it of s.args.find(Array.isArray) ?? []) {
      const item = get(it);
      if (!item) continue;
      const [a0, , a2] = item.args;
      if (item.call === 'RadioItem') choices[a2] = a0;
      else if (item.call === 'SelectItem') choices[a0] = item.args[1];
      else if (item.call === 'OptionCard') choices[a0] = item.args[1];
      else if (item.call === 'CheckBoxItem' || item.call === 'SwitchItem') choices[a2] = a0;
    }
    fields[s.args[0]] = { label: label ?? fields[s.args[0]]?.label, choices };
  };
  for (const s of Object.values(st)) if (/^(RadioGroup|Select|OptionCards|CheckBoxGroup|SwitchGroup|Input|TextArea|Slider|DatePicker)$/.test(s.call)) field(s);
  for (const s of Object.values(st)) if (s.call === 'FormControl') field(get(s.args[1]), s.args[0]);
  return fields;
}

// The name a pick and the page's lookups use for an option: its id, or its label when the card has none, as a card
// stored before the inbox gave every option an id does.
// The card a link points at when it is this inbox's own card address, such as http://host:4815/#card=<id>, or a bare
// #card=<id>. The page opens it in place: a new tab would carry the cookie but not the unlock, so a PIN-locked inbox would
// ask again there. Any other address is a link off the page.
export function ownCardId(href, here) {
  let url;
  let base;
  try { base = new URL(here); url = new URL(String(href), base); } catch { return undefined; }
  if (url.origin !== base.origin || url.pathname !== base.pathname) return undefined;
  return /^#card=([\w.:-]{1,80})$/.exec(url.hash)?.[1];
}

export const optionId = (o) => o.id ?? o.label;
// A pick names the option and its label both, so a pick stays only while the revised card still offers that option.
export const optionValue = (o) => `${optionId(o)}:${o.label}`;

/** The card as a client draws it. A card stored before the inbox checked `options` can hold a value that is not a list, or
 * an entry with no label, and such a card draws as one without options. */
export const readableCard = (c) => (c.options === undefined || (Array.isArray(c.options) && c.options.every((o) => typeof o?.label === 'string')) ? c : { ...c, options: undefined });
const keepsOwnForm = (c) => !!c.body && (/\bForm\(/.test(c.body) || (!c.options?.length && !c.questions?.length));
// The page draws a card's options as boxes unless the card brings its own HTML, form or kind of form.
const drawsOptions = (c) => !!c.options?.length && c.html === undefined && !c.broadcast && !keepsOwnForm(c);
// Markdown emphasis out, so "**Go ahead.**" reads as "Go ahead.". An underscore inside a word, as in MY_KEY, stays.
const plain = (s) => String(s ?? '').replace(/\*+/g, '').replace(/(^|[^\p{L}\p{N}])_+|_+(?=[^\p{L}\p{N}]|$)/gu, '$1').trim();
const ENDS_CLAUSE = /^[.!?,:]/;

/** Whether a recommendation starts with this label, then a sentence end, a comma, a colon or the end of the text. Case and emphasis do not count. */
export function recommendationNames(recommendation, label) {
  const rec = plain(recommendation).toLowerCase();
  const name = plain(label).toLowerCase();
  if (!name || !rec.startsWith(name)) return false;
  const rest = rec.slice(name.length);
  return rest.trim() === '' || ENDS_CLAUSE.test(rest) || ENDS_CLAUSE.test(name.slice(-1));
}

/**
 * The recommendation without the label it starts with, as the option that shows that label draws it: the label, the
 * emphasis around it, and the punctuation and spaces after it go, and what remains starts with a capital. A recommendation
 * that does not start with the label stays as it is.
 */
export function recommendationRest(recommendation, label) {
  const rec = String(recommendation ?? '');
  if (!recommendationNames(rec, label)) return rec;
  const name = plain(label);
  let at = /^\s*/.exec(rec)[0].length;
  // The label as the recommendation spells it. Each emphasis mark it opens, before or inside the label, closes after it.
  let open = 0;
  for (let seen = 0; seen < name.length && at < rec.length; at++) {
    if (/[*_]/.test(rec[at]) && rec[at] !== name[seen]) open++;
    else seen++;
  }
  let rest = rec.slice(at);
  while (rest && (/^[.!?,:]/.test(rest) || (open > 0 && /^[*_]/.test(rest)))) {
    if (/^[*_]/.test(rest)) open--;
    rest = rest.slice(1);
  }
  return rest.trim().replace(/^([*_]*)(\p{Ll})/u, (_, marks, c) => marks + c.toUpperCase());
}

/**
 * The options a card recommends: the ones it marks, else the one its recommendation starts with, the longest label first.
 * `inside` says the recommendation goes inside that option, when there is one such option, and `text` is what it shows there. The page and the terminal
 * client draw both from this, and leave the recommendation in its own box otherwise.
 */
export function recommendedOptions(c) {
  if (!drawsOptions(c)) return { ids: [], inside: false, text: '' };
  let ids = c.options.filter((o) => o.recommended === true).map(optionId);
  if (!ids.length && c.recommendation) {
    const best = c.options.filter((o) => recommendationNames(c.recommendation, o.label)).sort((a, b) => plain(b.label).length - plain(a.label).length)[0];
    if (best) ids = [optionId(best)];
  }
  const inside = ids.length === 1 && !!c.recommendation;
  // Inside the option, the recommendation drops the option's label, so the box says the pick once.
  const text = inside ? recommendationRest(c.recommendation, c.options.find((o) => optionId(o) === ids[0]).label) : '';
  return { ids, inside, text };
}

// The fields the page builds for a card's questions: q0 for the first one's answer, q0_comment for its comment.
const QUESTION_FIELD = /^q(\d+)(_comment)?$/;

/** The answer to each question, in order: the question, what the person picked or wrote, and the comment. */
export function questionAnswers(card, values) {
  // A body with forms of its own draws no questions, so none has an answer.
  if (keepsOwnForm(card)) return [];
  return (card.questions || []).map((q, i) => {
    const v = [values[`q${i}`] ?? []].flat().map(String).filter((x) => x.trim());
    const comment = String(values[`q${i}_comment`] ?? '').trim();
    return { question: q.question, answer: v.length ? v.join(', ') : q.options?.length ? '(no option picked)' : '(no answer)', comment };
  });
}

/** The answer text for a card's questions, one line per question and an indented line per comment. The page and the
 * agent read the same lines, and the agent's lines start with each field's ID when `ids` maps field names to them. */
export function questionLines(card, values, ids = {}) {
  const tag = (name) => (ids[name] ? `[${ids[name]}] ` : '');
  return questionAnswers(card, values).flatMap((a, i) => [`${tag(`q${i}`)}${a.question} ${a.answer}`, ...(a.comment ? [`  ${tag(`q${i}_comment`)}Comment: ${a.comment}`] : [])]);
}

/** The options each question recommends, by field name: {q0: ['SQLite']}. The page and the terminal client tag them. */
export function questionRecommendations(card) {
  const out = {};
  (card.questions || []).forEach((q, i) => {
    const labels = (q.options || []).filter((o) => o.recommended === true).map((o) => o.label);
    if (labels.length) out[`q${i}`] = labels;
  });
  return out;
}

/** The picks the card still offers, by option id. A revision that dropped or relabeled an option drops its pick. */
export function answerValues(card, values) {
  const out = { ...values };
  const keep = (key, lookup) => {
    if (!(key in out)) return;
    const picked = [out[key]].flat().filter((v) => lookup.has(v)).map((v) => lookup.get(v));
    if (Array.isArray(out[key])) out[key] = picked;
    else if (picked.length) out[key] = picked[0];
    else delete out[key];
  };
  keep('choice', new Map((card.options || []).map((o) => [optionValue(o), optionId(o)])));
  // A question without options takes its answer as text, and an empty comment says nothing.
  (card.questions || []).forEach((q, i) => {
    if (q.options?.length) keep(`q${i}`, new Map(q.options.map((o) => [o.label, o.label])));
    for (const k of q.options?.length ? [`q${i}_comment`] : [`q${i}`]) if (k in out && !String(out[k] ?? '').trim()) delete out[k];
  });
  // A pick or comment for a question a revision removed goes too.
  if (card.questions) for (const k of Object.keys(out)) { const m = QUESTION_FIELD.exec(k); if (m && Number(m[1]) >= card.questions.length) delete out[k]; }
  return out;
}

/** The most characters an approval takes. The inbox enforces it, and the page counts to it. */
export const APPROVAL_CHARS = 1000;

/** The text in the field of approval `i`: the person's edit, or the agent's sentence. An edit counts only for the pane it
 * was written for, so a revision that sends the approval elsewhere starts from the agent's words. */
export function approvalEdit(card, i, edits) {
  const a = card.approvals[i];
  const edit = edits && edits[i];
  return edit && edit.pane === a.pane && typeof edit.text === 'string' ? edit.text : a.text;
}

/** One approval_<i> value per approval on the card: true for each the person turned on as the agent wrote it, their own
 * text for one they edited, and false for the rest. An emptied one approves nothing. */
export function approvalValues(card, picks, edits) {
  return Object.fromEntries((card.approvals || []).map((a, i) => {
    const text = approvalEdit(card, i, edits);
    return [`approval_${i}`, !!(picks && picks[i]) && !!text.trim() && (text === a.text || text)];
  }));
}

/** The line under an approval that names its pane, and the agent and tab when herdr knew them. */
export function approvalPlace(a) {
  const p = a.place || {};
  const who = [p.agent, p.title].filter(Boolean).join(', ');
  const where = p.tab ? `tab ${p.tab}${p.workspace ? ` in workspace ${p.workspace}` : ''}` : p.workspace ? `workspace ${p.workspace}` : '';
  return [`Pane ${a.pane}`, who, where].filter(Boolean).join(' · ');
}

/** What the inbox did with one approval, or '' for one it did not touch. */
export function approvalResult(a, r) {
  if (!r) return '';
  if (r.sentAt) {
    const sent = `Sent to ${a.pane} at ${new Date(r.sentAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
    // An approval a carrier typed has the digest of what the passkey signed, and the carrier reports the digest of what it
    // typed. The two differ only when the pane got something else.
    if (!r.digest || r.digest === r.typedDigest) return sent;
    return r.typedDigest ? `${sent}, but the carrier reports other text than you signed. Check the pane` : `${sent}. The carrier did not confirm the text`;
  }
  if (r.sendingAt) return `Sending to ${a.pane}`;
  if (r.reason === 'uncertain') return `Maybe sent to ${a.pane}: ${r.error}`;
  return `Not sent to ${a.pane}: ${r.error}`;
}

// Form values by field name, without the comment.
export function formValues(formState) {
  const values = {};
  // A body's own comment field comes first, and the page's comment box under the card comes last.
  const comments = [];
  const walk = (o, footer) => {
    if (!o || typeof o !== 'object') return;
    for (const [k, v] of Object.entries(o)) {
      if (v && typeof v === 'object' && 'value' in v) {
        if (k === 'comment') comments.push([footer, String(v.value || '').trim()]);
        else values[k] = v.value;
      } else walk(v, footer || k === 'yaAnswer');
    }
  };
  walk(formState, false);
  const comment = comments.sort((a, b) => Number(a[0]) - Number(b[0])).map(([, t]) => t).filter(Boolean).join('\n');
  return { values, comment };
}

/** The fields of a card that take only a sealed value, as the inbox's sealedFields reads them: the card's `secrets`, or
 * `sealed` on a secret card that an older inbox stored. */
export const secretFieldsOf = (c) => [...(c.secrets ?? (c.kind === 'secret' && c.secret ? ['sealed'] : [])), ...(c.privileged ?? []), ...(c.otp ?? [])];

/** Whether an answer value is the approval of a one-time code: the ticket the inbox minted, never a code. */
export const isOtpValue = (v) => !!v && typeof v === 'object' && !Array.isArray(v) && typeof v.ticket === 'string' && typeof v.key === 'string';

/** Whether an answer value is a privileged action that ran: the command, the machine, and what it printed. */
export const isRunValue = (v) => !!v && typeof v === 'object' && !Array.isArray(v) && typeof v.audit === 'string' && typeof v.command === 'string';

// A secret_access field: SecretAccess(name, publicKey, candidates). The person grants one candidate, declines, or types
// a value that the client seals. SPEC.md#the-secret_access-widget states the values.
const GRANT_DEFAULT_MS = 60 * 60_000;
const GRANT_MAX_MS = 24 * 60 * 60_000;
/** The ceilings a card offers: how long a grant lasts at most, whatever its use. */
export const CEILINGS = [
  { ms: 30 * 60_000, label: '30 minutes' },
  { ms: GRANT_DEFAULT_MS, label: '1 hour' },
  { ms: 4 * 3600_000, label: '4 hours' },
  { ms: 8 * 3600_000, label: '8 hours' },
  { ms: GRANT_MAX_MS, label: '24 hours' },
];
export const DEFAULT_CEILING = GRANT_DEFAULT_MS;

/** The candidates a SecretAccess call gives as JSON text. A candidate without a status is ready. Text that is not a list
 * of candidates gives none, since the inbox refuses such a card. */
export function accessCandidates(json) {
  let list;
  try { list = JSON.parse(json); } catch { return []; }
  if (!Array.isArray(list)) return [];
  const str = (v) => typeof v === 'string' && v !== '';
  return list.filter((c) => c && typeof c === 'object' && ['id', 'source', 'instance', 'label'].every((k) => str(c[k])))
    .map((c) => ({ ...c, status: c.status || 'ready', ready: !c.status || c.status === 'ready' }));
}

/** One candidate's key on the card: an id is unique only within its source, and two instances may run the same source. */
export const candidateKey = (c) => `${c.instance}/${c.source}/${c.id}`;

/** The candidates by instance, in the order the inbox listed them, so the safest one stays first. */
export function candidateGroups(candidates) {
  const groups = [];
  for (const c of candidates) {
    const g = groups.find((x) => x.instance === c.instance);
    if (g) g.candidates.push(c);
    else groups.push({ instance: c.instance, candidates: [c] });
  }
  return groups;
}

/** What one candidate shows under its label: its source and instance, then its store, type and host when it has them.
 * The store tells apart two candidates with one label, such as two age files of one name in two folders. */
export const candidateDetail = (c) => [`${c.source} on ${c.instance}`, c.store, c.type, c.host].filter(Boolean).join(' · ');

/** The value of a SecretAccess field for what the person chose: a grant until `now` plus the ceiling, capped at 24 hours,
 * or a decline. Nothing for an untouched field, for a candidate that is not ready, or for a typed value, which the
 * client seals itself. */
export function accessValue(choice, candidates, now) {
  if (!choice || !choice.pick) return undefined;
  if (choice.pick === 'decline') return { decline: true };
  const c = candidates.find((x) => candidateKey(x) === choice.pick);
  if (!c || !c.ready) return undefined;
  const ceiling = Math.min(Math.max(0, Number(choice.ceiling) || GRANT_DEFAULT_MS), GRANT_MAX_MS);
  return { grant: c.id, source: c.source, instance: c.instance, until: now + ceiling };
}

const isGrantValue = (v) => !!v && typeof v === 'object' && typeof v.grant === 'string' && typeof v.until === 'number';
/** A time of day as hours and minutes, as a grant's end shows. */
export const clock = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

/** The granted fields of an answer that the person can still revoke: not revoked, and before their ceiling. */
export function revocableGrants(answer, now) {
  return Object.entries((answer && answer.values) || {}).filter(([, v]) => isGrantValue(v) && !v.revokedAt && v.until > now).map(([field, value]) => ({ field, value }));
}

/** Whether an answer value is a secret the page sealed. */
const isSealedValue = (v) => !!v && typeof v === 'object' && !Array.isArray(v) && typeof v.alg === 'string' && typeof v.data === 'string';

export function describe(card, a) {
  if (!a) return '';
  let fields;
  const values = a.values || {};
  const asked = card.questions?.length ? questionLines(card, values) : [];
  const picks = Object.entries(values).map(([k, v]) => {
    const list = [].concat(v);
    if (k === 'choice' && card.options) return list.map((x) => (card.options.find((o) => optionId(o) === x) || {}).label || x).join(', ');
    const ai = /^approval_(\d+)$/.exec(k);
    // The approval itself shows both sentences of an edited one on the page, so the summary, which the terminal prints too,
    // says neither.
    if (ai && typeof v === 'string' && v && (card.approvals || a.approvalResults || (card.history || []).some((x) => x.approvals))) return `Approval ${Number(ai[1]) + 1}: Approved with your edit`;
    if (ai && card.approvals) { const ap = card.approvals[Number(ai[1])]; return v === true && ap ? `Approved: ${ap.label || ap.text}` : ''; }
    if (asked.length && QUESTION_FIELD.test(k)) return '';
    const f = (fields ??= fieldLabels(card.body))[k];
    // A grant shows what it let the agent read, and until when, never the ciphertext it stores.
    // Only a secret field answers a grant or a decline: a check group with an item named `decline` lists its boxes.
    const secret = secretFieldsOf(card).includes(k);
    // A privileged action shows that its command ran, where, and how it ended, never a password.
    // A one-time code shows the approval and when the inbox issued the code, never which code.
    if (secret && isOtpValue(v)) return `${(f && f.label) || k}: Approved one code from ${v.key}, ${v.issuedAt ? `issued at ${clock(v.issuedAt)}` : `not issued yet; the ticket ends at ${clock(v.expiresAt)}`}`;
    if (secret && isRunValue(v)) return `${(f && f.label) || k}: Ran on ${v.machine}, ${v.exitCode === null ? (v.ended || 'stopped') : `exit code ${v.exitCode}`}`;
    if (secret && isGrantValue(v)) return `${(f && f.label) || k}: Granted ${v.grant} from ${v.source} on ${v.instance} until ${clock(v.until)}${v.case ? `, case ${v.case}` : ''}${v.revokedAt ? `, revoked at ${clock(v.revokedAt)}` : ''}`;
    if (secret && v && typeof v === 'object' && v.decline === true) return `${(f && f.label) || k}: Declined`;
    // A sealed secret shows that it went, never its ciphertext.
    if (isSealedValue(v)) return `${(f && f.label) || (card.secret && k === 'sealed' ? card.secret.name : k)}: Sent sealed`;
    // A check box or switch group answers with each item on or off: the summary lists the ones turned on.
    const picked = v && typeof v === 'object' && !Array.isArray(v) ? Object.keys(v).filter((x) => v[x]) : list;
    const shown = picked.map((x) => (f && f.choices[x]) || x).join(', ');
    if (!shown) return '';
    // A field without a label keeps its name, unless its choices carry the labels, as a switch group's do.
    const label = (f && f.label) || (f && Object.keys(f.choices).length ? '' : k);
    return label ? `${label}: ${shown}` : shown;
  });
  // A secret card an older inbox stored, answered without a value, declined the request.
  if (card.kind === 'secret' && card.secret && !isSealedValue(values.sealed)) picks.unshift(`${card.secret.name}: Declined`);
  // An answer to a version the card has since left says so first, on the card, where the person reads the answer.
  const earlier = typeof a.version === 'number' && a.version < card.version ? `(to version ${a.version}, before the agent revised the card to version ${card.version})` : '';
  // Each remark says which words of the card it is about, as the agent reads it, so the person sees what will be read.
  const remarks = (a.comments || []).map(remarkLine);
  const text = [...asked, ...picks, a.comment && (asked.length ? `Comment: ${a.comment}` : a.comment), ...remarks].filter(Boolean).join('\n') || 'Empty answer';
  return earlier ? `${earlier}\n${text}` : text;
}

/** The longest quote a remark keeps whole. A longer one keeps its first and last QUOTE_SIDE characters, and the count of
 * the characters between them, as src/core/inbox.ts cuts it. */
export const MAX_QUOTE = 2000;
const QUOTE_SIDE = 1000;
/** The longest quote the agent's line shows whole. A longer one shows its first and last SHOWN_SIDE characters. */
const SHOWN_WHOLE = 300;
const SHOWN_SIDE = 120;

/** The first `n` code units of a text, or one fewer where the last would be the first half of a surrogate pair, so a cut
 * never splits a character such as an emoji. */
export const headOf = (text, n) => { const c = text.charCodeAt(n - 1); return text.slice(0, c >= 0xd800 && c <= 0xdbff ? n - 1 : n); };
/** The last `n` code units of a text, or one fewer where the first would be the second half of a surrogate pair. */
export const tailOf = (text, n) => { const c = text.charCodeAt(text.length - n); return c >= 0xdc00 && c <= 0xdfff ? text.slice(text.length - n + 1) : text.slice(-n); };

/** A selection as a remark keeps it: whole up to MAX_QUOTE characters, or else its two ends and how many characters lie
 * between them, so the three add up to the selection's length. */
export function cutQuote(quote) {
  if (quote.length <= MAX_QUOTE) return { quote };
  const head = headOf(quote, QUOTE_SIDE);
  const tail = tailOf(quote, QUOTE_SIDE);
  return { quote: head, quoteEnd: tail, omitted: quote.length - head.length - tail.length };
}

/** A remark's quote as the agent and the person read it: whole when it is short, and otherwise its first and last
 * characters with the count of those between them. */
export function shownQuote(c) {
  const total = c.quote.length + (c.omitted || 0) + (c.quoteEnd ? c.quoteEnd.length : 0);
  if (!c.quoteEnd && total <= SHOWN_WHOLE) return c.quote;
  const head = headOf(c.quote, SHOWN_SIDE);
  const tail = tailOf(c.quoteEnd || c.quote, SHOWN_SIDE);
  return `${head} [… ${(total - head.length - tail.length).toLocaleString('en-US')} characters …] ${tail}`;
}

/** A remark's quote inside the words around it, marked as a CriticMarkup highlight, when the page sent them. A side of the
 * full 32 characters was cut from a longer text, so it carries an ellipsis. */
export function anchoredQuote(c) {
  const quote = shownQuote(c);
  if (!c.prefix && !c.suffix) return quote;
  const before = c.prefix ? `${c.prefix.length >= 32 ? '…' : ''}${c.prefix}` : '';
  const after = c.suffix ? `${c.suffix}${c.suffix.length >= 32 ? '…' : ''}` : '';
  return `${before}{==${quote}==}${after}`;
}

const FIELD_WORDS = { title: 'the title', text: 'the text', recommendation: 'the recommendation', body: 'the body', html: 'the HTML page' };
const BLOCK_WORDS = { heading: 'in a heading', list: 'in a list', code: 'in a code block' };

/** Where a remark is on the card, in words: the part of the card, the heading above it, and its block, with the row and
 * column of a table. */
export function placeWords(where) {
  // Only the object's own keys are parts of a card: an ID such as toString names a field, not an inherited member.
  const parts = [where.file !== undefined ? `the attached file "${where.file}"` : Object.hasOwn(FIELD_WORDS, where.field) ? FIELD_WORDS[where.field] : `field [${where.field}]`];
  if (where.under) parts.push(`under "${where.under}"`);
  if (where.kind === 'table') {
    // A selection that starts in the header row has no row of its own, and may end in one below it.
    const rows = where.row === undefined ? (where.rowEnd === undefined ? '' : ` header to row ${where.rowEnd}`)
      : where.rowEnd === undefined ? ` row ${where.row}` : ` rows ${where.row} to ${where.rowEnd}`;
    const columns = where.column === undefined ? '' : where.columnEnd === undefined ? `column "${where.column}"` : `columns "${where.column}" to "${where.columnEnd}"`;
    if (!rows && !columns) parts.push('in a table');
    else parts.push(`table${rows}`, ...(columns ? [columns] : []));
  } else if (Object.hasOwn(BLOCK_WORDS, where.kind)) parts.push(BLOCK_WORDS[where.kind]);
  return parts.join(', ');
}

/** The line a remark reads as, to the agent, to an answer webhook's reader, in the terminal client and on the page: the
 * place, when the page sent one, then the quote in its context, then what the person said. A line break inside it starts
 * an indented line, so the remark stays one item of the answer. */
export function remarkLine(c) {
  // A remark in an attached file reads "in the attached file", since the file is a place the agent opens, not a part of the card.
  const head = c.where ? `Comment ${c.where.file !== undefined ? 'in' : 'on'} ${placeWords(c.where)}, on "${anchoredQuote(c)}"` : `Comment on "${anchoredQuote(c)}"`;
  return `${head}: ${String(c.text)}`.split('\n').join('\n  ');
}

// What changed since the version before, line by line.
const FIELDS = [['title', 'Title'], ['text', 'Text'], ['recommendation', 'Recommendation'], ['body', 'Body'], ['html', 'HTML']];
function diff(before, after) {
  const b = String(before ?? '').split('\n');
  const a = String(after ?? '').split('\n');
  return { removed: b.filter((l) => l && !a.includes(l)), added: a.filter((l) => l && !b.includes(l)) };
}

/** Every revision, newest first: for each one, the lines it removed and added in each field. */
/** The key of one triage pushback row. Two extensions can pass one card with advice in the same write, so their entries
 * share the version and the time, and only the extension and the kind tell them apart. */
export function pushbackKey(p) {
  return `${p.version}:${p.at}:${p.kind}:${p.by}`;
}

/** How the page and the terminal client word an agent's verdict on a triage pushback. */
export const FEEDBACK_WORD = { agree: 'agrees', disagree: 'disagrees', partly: 'partly agrees' };

export function changeSteps(card) {
  const versions = [...(card.history || []), card];
  const steps = [];
  for (let i = versions.length - 1; i > 0; i--) {
    const before = versions[i - 1];
    const after = versions[i];
    const fields = FIELDS.map(([k, label]) => ({ label, ...diff(before[k], after[k]) })).filter((f) => f.removed.length || f.added.length);
    if (fields.length) steps.push({ version: after.version, fields });
  }
  return steps;
}

// The words that differ between a removed line and the added line that replaced it,
// from the longest common run of words. Lines that share no word, or are very long,
// get no word marks: the whole line changed.
export function wordDiff(before, after) {
  const x = before.split(/(\s+)/);
  const y = after.split(/(\s+)/);
  if (x.length * y.length > 250000) return null;
  const t = Array.from({ length: x.length + 1 }, () => new Uint16Array(y.length + 1));
  for (let i = x.length - 1; i >= 0; i--) for (let j = y.length - 1; j >= 0; j--) t[i][j] = x[i] === y[j] ? t[i + 1][j + 1] + 1 : Math.max(t[i + 1][j], t[i][j + 1]);
  const del = [];
  const add = [];
  let i = 0;
  let j = 0;
  while (i < x.length && j < y.length) {
    if (x[i] === y[j]) { del.push([x[i++], false]); add.push([y[j++], false]); }
    else if (t[i + 1][j] >= t[i][j + 1]) del.push([x[i++], true]);
    else add.push([y[j++], true]);
  }
  while (i < x.length) del.push([x[i++], true]);
  while (j < y.length) add.push([y[j++], true]);
  if (!del.some(([w, changed]) => !changed && w.trim())) return null;
  return { del, add };
}

// The proposed guidance against the current guidance, line by line in order, from the longest common run of lines.
// A run of removed lines and the run of added lines after it pair up, line by line, for word marks, as Changes pairs
// them. With `base`, the guidance the proposal started from, a removed line is marked `undone` when the current guidance
// has more copies of it than `base`: it came after the proposal, and approving removes it.
export function guidanceDiff(current, proposed, base) {
  const x = String(current ?? '').split('\n');
  const y = String(proposed ?? '').split('\n');
  // The lines both texts start and end with need no table, and a proposal usually changes a few lines in the middle.
  let head = 0;
  while (head < x.length && head < y.length && x[head] === y[head]) head++;
  let tail = 0;
  while (tail < x.length - head && tail < y.length - head && x[x.length - 1 - tail] === y[y.length - 1 - tail]) tail++;
  const xm = x.slice(head, x.length - tail);
  const ym = y.slice(head, y.length - tail);
  const rows = x.slice(0, head).map((text) => ({ kind: 'same', text }));
  const w = ym.length + 1;
  // One flat table of at most four million cells, 16 MB. Past that the middle shows as removed, then added.
  if ((xm.length + 1) * w > 4000000) {
    for (const text of xm) rows.push({ kind: 'del', text });
    for (const text of ym) rows.push({ kind: 'add', text });
  } else {
    const t = new Uint32Array((xm.length + 1) * w);
    for (let i = xm.length - 1; i >= 0; i--) for (let j = ym.length - 1; j >= 0; j--) t[i * w + j] = xm[i] === ym[j] ? t[(i + 1) * w + j + 1] + 1 : Math.max(t[(i + 1) * w + j], t[i * w + j + 1]);
    let i = 0;
    let j = 0;
    while (i < xm.length && j < ym.length) {
      if (xm[i] === ym[j]) { rows.push({ kind: 'same', text: xm[i++] }); j++; }
      else if (t[(i + 1) * w + j] >= t[i * w + j + 1]) rows.push({ kind: 'del', text: xm[i++] });
      else rows.push({ kind: 'add', text: ym[j++] });
    }
    while (i < xm.length) rows.push({ kind: 'del', text: xm[i++] });
    while (j < ym.length) rows.push({ kind: 'add', text: ym[j++] });
  }
  for (const text of x.slice(x.length - tail)) rows.push({ kind: 'same', text });
  for (let k = 0; k < rows.length;) {
    if (rows[k].kind !== 'del') { k++; continue; }
    let d = k;
    while (d < rows.length && rows[d].kind === 'del') d++;
    let e = d;
    while (e < rows.length && rows[e].kind === 'add') e++;
    for (let n = 0; n < Math.min(d - k, e - d); n++) {
      const w = wordDiff(rows[k + n].text, rows[d + n].text);
      if (w) { rows[k + n].words = w.del; rows[d + n].words = w.add; }
    }
    k = e;
  }
  if (base !== undefined && base !== current) {
    const gained = new Map();
    for (const l of x) gained.set(l, (gained.get(l) || 0) + 1);
    for (const l of String(base).split('\n')) gained.set(l, (gained.get(l) || 0) - 1);
    for (const r of rows) {
      if (r.kind !== 'del' || !r.text.trim() || !(gained.get(r.text) > 0)) continue;
      r.undone = true;
      gained.set(r.text, gained.get(r.text) - 1);
    }
  }
  return rows;
}
