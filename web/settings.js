// The settings pane, which takes the card column at #settings, and the top-bar icons that took the place of the queue's
// foot: the gear that opens the pane, the passkeys panel and the tab lock.
import { ICONS, h, store } from './env.js';
import { WIDGET_PREFERENCES } from './markdown.js';
import { onPreference, preferenceValue, setPreference, staleKeys } from './preferences.js';
import { BarDialog, WHAT_COUNTS } from './components.js';
import { PasskeyForm } from './pin.js';

const { React } = window.__OpenUI;

/** The words of the resume setting's row, which said the same on hover when the setting sat at the queue's foot. */
export const SPAWNER_NOTE = 'A spawner is a program on a machine that starts sessions there. It never reads a card or its answer.';

/** A Lucide icon from ICONS, drawn at the size and weight of the other top-bar icons. */
const LucideIcon = ({ name }) => h('svg', { viewBox: '0 0 24 24', width: 22, height: 22, 'aria-hidden': 'true', fill: 'none', stroke: 'currentColor', strokeWidth: 2.25, strokeLinecap: 'round', strokeLinejoin: 'round' },
  ICONS[name].map((d) => h('path', { key: d, d })));

/** A top-bar icon that names its action in aria-label and in the styled tooltip, which shows under the bar. */
export function BarTipButton({ className, label, icon, onClick, pressed }) {
  return h('button', { type: 'button', className: `bar-tip ${className}`, onClick, 'aria-label': label, 'data-tip': label, ...(pressed === undefined ? {} : { 'aria-pressed': pressed }) },
    h(LucideIcon, { name: icon }));
}

/** The passkeys of this inbox, in a panel like the one its one-time codes neighbour opens. */
export function PasskeysLink() {
  const [open, setOpen] = React.useState(false);
  const ref = React.useRef(null);
  React.useEffect(() => { if (open && ref.current && !ref.current.open) ref.current.showModal(); }, [open]);
  const close = () => { ref.current?.close(); setOpen(false); };
  return h(React.Fragment, null,
    h(BarTipButton, { className: 'passkeys-open', label: 'Passkeys', icon: 'fingerprint', onClick: () => setOpen(true) }),
    open && h(BarDialog, { dialogRef: ref, className: 'dialog-frame passkeys-dialog', titleId: 'passkeys-title', title: 'Passkeys', onClose: close },
      h(PasskeyForm, { onClose: close, className: 'pin-form' })));
}

/** One setting: its name and what it does on the left, its control on the right. */
function SettingRow({ name, nameId, description, children }) {
  return h('div', { className: 'setting-row' },
    h('div', { className: 'setting-text' },
      h('div', { className: 'setting-name', id: nameId }, name),
      description && h('p', { className: 'setting-desc' }, description)),
    h('div', { className: 'setting-control' }, children));
}

/** What the usage switch does on this inbox: a hosted inbox always sends the counts, and a blocked one never does. */
function usageNote(t) {
  if (!t) return 'This inbox sends no usage counts.';
  if (t.alwaysOn) return `A hosted inbox always sends them. Once a day, it sends the operator of this service ${WHAT_COUNTS}. Never card text or answers.`;
  if (t.blocked) return `This inbox sends nothing: ${t.blocked}.`;
  return `Once a day, send the maintainers an anonymous report: ${WHAT_COUNTS}. Never card text or answers.`;
}

function PreferenceRow({ preference: p }) {
  const value = React.useSyncExternalStore(onPreference, () => preferenceValue(store, p));
  return h(SettingRow, { name: p.label, nameId: `setting-${p.name}` },
    h('select', { value, 'aria-labelledby': `setting-${p.name}`, onChange: (e) => setPreference(store, p, e.target.value) },
      p.values.map((v) => h('option', { key: v.id, value: v.id }, v.label))));
}

/** One row for each preference the page's own renderers declare. Opening the pane forgets the values of any that are gone. */
export function WidgetPreferences({ preferences = WIDGET_PREFERENCES }) {
  React.useEffect(() => { staleKeys(store.keys(), preferences).forEach((k) => store.del(k)); }, [preferences]);
  return preferences.length > 0 && h(React.Fragment, null,
    h('h3', { className: 'setting-kicker' }, 'Widgets, in this browser only'),
    preferences.map((p) => h(PreferenceRow, { key: p.name, preference: p })));
}

/** The settings pane. `pinForm` is the PIN form when the person opened it from the PIN row, which then shows it in place
 * of its button. */
export function SettingsPane({ resume, onResume, telemetry: t, onTelemetry, pin, pinForm, onPin, onClose }) {
  return h('section', { className: 'settings-pane', 'aria-labelledby': 'settings-title' },
    h('div', { className: 'settings-head' },
      h('h2', { id: 'settings-title' }, 'Settings'),
      h('button', { type: 'button', className: 'icon-btn settings-close', 'aria-label': 'Close settings', 'data-tip': 'Esc  Close settings', 'aria-keyshortcuts': 'Escape', onClick: onClose },
        h('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true' }, ICONS.x.map((d) => h('path', { key: d, d }))))),
    h('h3', { className: 'setting-kicker' }, 'Sessions'),
    h(SettingRow, { name: 'Start a session with no connection', nameId: 'setting-resume', description: SPAWNER_NOTE },
      h('select', { value: resume || 'answer', 'aria-labelledby': 'setting-resume', onChange: (e) => onResume(e.target.value) },
        h('option', { value: 'answer' }, 'when you answer'),
        h('option', { value: 'command' }, 'only from Start this session'),
        h('option', { value: 'off' }, 'never'))),
    h(WidgetPreferences),
    h('h3', { className: 'setting-kicker' }, 'Privacy'),
    h(SettingRow, { name: 'Usage counts', description: usageNote(t) },
      h('input', { type: 'checkbox', role: 'switch', className: 'setting-switch', 'aria-label': 'Send anonymous usage counts',
        checked: !!t && (t.alwaysOn || (t.enabled && !t.blocked)), disabled: !t || t.alwaysOn || !!t.blocked,
        onChange: (e) => onTelemetry({ enabled: e.target.checked }) })),
    h('h3', { className: 'setting-kicker' }, 'Security'),
    h(SettingRow, { name: 'PIN', description: pin && pin.set
      ? 'Each new tab asks for the PIN before it shows a card. Changing it needs the current one.'
      : 'Without a PIN, anyone who gets this inbox\'s address or a sign-in link can answer your agents\' cards.' },
      !pinForm && h('button', { type: 'button', className: 'btn', disabled: !pin, onClick: onPin }, pin && pin.set ? 'Change PIN' : 'Set a PIN')),
    pinForm);
}
