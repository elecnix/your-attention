// When a card last changed, and the group a person's last-modified view puts it in. A card's last change is a revision,
// an answer, a close or the status label its agent set. The groups follow the person's own calendar: Today starts at
// local midnight, and This week at local midnight of the first day of the week.

/** The headings of the last-modified groups, newest first. */
export const RECENCY_GROUPS = ['Last hour', 'Today', 'This week', 'Earlier'];

const HOUR = 3_600_000;
const DAY = 86_400_000;

/** When the card last changed, in epoch milliseconds: the newest of its revision, its agent's status label, the answer
 * the person saved and its close. A status label keeps its own moment, so a label set while a revision stayed put moves
 * the card up the list without rewriting the card's version. */
export function lastModified(card, answer) {
  const times = [card.updatedAt, card.statusAt, answer && answer.savedAt, card.closed && card.closed.at];
  return Math.max(0, ...times.filter((t) => Number.isFinite(t)));
}

// A calendar part of one moment, read in a time zone. The formatter is the one place a time zone is resolved, so a day
// boundary follows the person's own calendar across a daylight saving change, and a browser without a date library lands
// on the same day as the terminal client.
const formatters = new Map();
function parts(ms, timeZone) {
  // An empty or missing zone means this runtime's, and Intl takes undefined for that but refuses ''.
  const key = timeZone || '';
  let f = formatters.get(key);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: timeZone || undefined, year: 'numeric', month: 'numeric', day: 'numeric' });
    formatters.set(key, f);
  }
  const out = {};
  for (const p of f.formatToParts(ms)) out[p.type] = p.value;
  return out;
}

/** The day a moment falls on, as a whole number that rises by one at each local midnight. Two moments share a day
 * exactly when their local dates agree, whatever the offset was at either of them. */
function dayNumber(ms, timeZone) {
  const p = parts(ms, timeZone);
  return Math.round(Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day)) / DAY);
}

/** The locale the runtime reads when a caller names none, such as this browser's or this machine's. */
function runtimeLocale() {
  try { return new Intl.DateTimeFormat().resolvedOptions().locale; } catch { return 'en'; }
}

/** The first day of the week as the locale names it, with 0 for Sunday and 1 for Monday. A runtime that answers no
 * week information, or a locale string it cannot read, gets Monday, which is ISO 8601's first day. */
export function firstDayOfWeek(locale) {
  try {
    const l = new Intl.Locale(locale || runtimeLocale());
    const info = (l.getWeekInfo && l.getWeekInfo()) || l.weekInfo;
    const day = info && Number(info.firstDay);
    // Intl names the days 1 (Monday) to 7 (Sunday), so Sunday is 7 there and 0 here.
    if (day >= 1 && day <= 7) return day % 7;
  } catch { /* a locale the runtime cannot read falls through to Monday */ }
  return 1;
}

/** The groups for one drawing of the list, as a function from a card's last change to its heading. The clock, the time
 * zone and the first day of the week are read once, and a card that shares a moment with another costs one lookup. */
export function recencyBuckets(opts = {}) {
  const now = opts.now ?? Date.now();
  const timeZone = opts.timeZone;
  const firstDay = opts.firstDay === undefined ? firstDayOfWeek() : opts.firstDay;
  const today = dayNumber(now, timeZone);
  const back = (new Date(today * DAY).getUTCDay() - ((firstDay % 7) + 7) % 7 + 7) % 7;
  const weekStart = today - back;
  const days = new Map();
  return (at) => {
    // A clock that runs a little behind the inbox's never puts a card in the future: it reads as new.
    if (now - at < HOUR) return 'Last hour';
    let day = days.get(at);
    if (day === undefined) { day = dayNumber(at, timeZone); days.set(at, day); }
    if (day >= today) return 'Today';
    return day >= weekStart ? 'This week' : 'Earlier';
  };
}

/** The group a card belongs to, given its last-modified moment. `now` is the page's clock, `timeZone` its zone, and
 * `firstDay` the locale's first day with 0 for Sunday; each defaults to this runtime's. */
export function recencyGroup(at, opts) {
  return recencyBuckets(opts)(at);
}
