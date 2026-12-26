import type { AnchoredComment, Answer, ApprovalResult, Card, RemarkPlace } from '../src/core/types.ts';
/** The tooltip and accessible label of the icon button that dismisses a card, which sits at the end of its buttons row. */
export const DISMISS: string;
/** What a secret field says in place of its input on a card its agent closed, since a value sealed on it would open in no
 * session. The inbox answers the same sentence to an answer a stale tab sends anyway. */
export const CLOSED_SECRET: string;
/** What a secret field says in place of its input on a card that delivers its answer to no stream, since no session would
 * open a value sealed on it. The inbox answers the same sentence to an answer a stale tab sends anyway. */
export const NOWHERE_SECRET: string;
/** Why a value sealed on this card would open in no session, or null when the session that asked still receives the
 * answer: its agent closed it, or it delivers its answer to no stream. */
export function sealedNowhere(card: { closed?: { kind: string } | undefined; deliver?: string | undefined }): string | null;
/** OpenUI Lang for a card: its own body with the page's answer footer, or a form built from its options and questions. */
export const ANSWER_STAYS: string;
export function offersForward(card: Card): boolean;
export function offersHandOver(card: Card): boolean;
export function isFilled(value: unknown): boolean;
export function outwardWords(of: { handOver: boolean; answer: unknown; stays: boolean; holder: string; picked?: string | undefined; nowhere?: boolean | undefined }): string;
export function cardSource(card: Card): string;
/** The statements of OpenUI Lang source, by name. */
export function parseSource(source: string | undefined): Record<string, { call: string; args: unknown[] }>;
/** The picks the card still offers, by option id. */
export function answerValues(card: Card, values: Record<string, unknown>): Record<string, unknown>;
/** The answer text for a card's questions: a line per question with its answer, and an indented line per comment. */
/** The first `n` code units of a text, or one fewer where the cut would split a surrogate pair. */
export function headOf(text: string, n: number): string;
/** The last `n` code units of a text, or one fewer where the cut would split a surrogate pair. */
export function tailOf(text: string, n: number): string;
/** The longest quote a remark keeps whole. */
export const MAX_QUOTE: number;
/** A selection as a remark keeps it: whole up to MAX_QUOTE characters, or its two ends and the count between them. */
export function cutQuote(quote: string): Pick<AnchoredComment, 'quote' | 'quoteEnd' | 'omitted'>;
/** A remark's quote as the agent and the person read it: whole when short, or its two ends and the count between them. */
export function shownQuote(c: Pick<AnchoredComment, 'quote' | 'quoteEnd' | 'omitted'>): string;
/** A remark's quote inside the words around it, marked as a CriticMarkup highlight, as the agent and the person read it. */
export function anchoredQuote(c: AnchoredComment): string;
/** Where a remark is on the card, in words. */
export function placeWords(where: RemarkPlace): string;
/** The line a remark reads as, everywhere an answer is shown: the place, the quote in its context, and the remark. */
export function remarkLine(c: AnchoredComment): string;
export function questionLines(card: Pick<Card, 'questions'>, values: Record<string, unknown>, ids?: Record<string, string>): string[];
/** The options each question recommends, by field name, such as {q0: ['SQLite']}. */
export function questionRecommendations(card: Pick<Card, 'questions'>): Record<string, string[]>;
/** Form values by field name, and the comments joined, from the renderer's state: {form: {field: {value}}}. */
/** The most characters an approval takes, as src/core/approval-text.ts enforces it. */
export const APPROVAL_CHARS: number;
/** The edits of a card's approvals, by index, each with the pane it was written for. */
export type ApprovalEdits = Record<number, { pane: string; text: string }>;
export function approvalEdit(card: Pick<Card, 'approvals'>, i: number, edits?: ApprovalEdits): string;
export function approvalValues(card: Pick<Card, 'approvals'>, picks?: Record<number, boolean>, edits?: ApprovalEdits): Record<string, boolean | string>;
/** What the inbox did with one approval, or '' for one it did not touch. */
export function approvalResult(a: { pane: string }, r: ApprovalResult | undefined): string;
export function formValues(formState: unknown): { values: Record<string, unknown>; comment: string };
/** An answer as a person reads it. */
export function describe(card: Card, answer: Answer | undefined): string;
/** Every revision, newest first: for each one, the lines it removed and added in each field. */
export function pushbackKey(p: { version: number; at: number; kind: string; by: string }): string;
export const FEEDBACK_WORD: Record<'agree' | 'disagree' | 'partly', string>;
export function changeSteps(card: Card): { version: number; fields: { label: string; removed: string[]; added: string[] }[] }[];
/** The name a pick and the page's lookups use for an option: its id, or its label when it has none. */
/** The card id of a link to this inbox's own card address, such as http://host:4815/#card=<id>, else undefined. */
export function ownCardId(href: string, here: string): string | undefined;
export function optionId(option: { id?: string; label: string }): string;
/** The card without `options` a client cannot draw. */
export function readableCard<T extends { options?: unknown }>(card: T): T;
/** A pick's value: the option's id and its label. */
export function optionValue(option: { id?: string; label: string }): string;
/** Whether a recommendation starts with this label, then a sentence end, a comma, a colon or the end of the text. */
export function recommendationNames(recommendation: string | undefined, label: string): boolean;
/** The ids of the options a card recommends, and whether its recommendation goes inside the one it recommends. */
export function recommendedOptions(card: Pick<Card, 'options'> & Partial<Card>): { ids: string[]; inside: boolean; text: string };
/** The recommendation without the label it starts with, capitalized, or as it is when it does not start with the label. */
export function recommendationRest(recommendation: string | undefined, label: string): string;
/** The words of a removed line and of the added line that replaced it, each marked changed or not, or null when they share no word. */
export function wordDiff(before: string, after: string): { del: [string, boolean][]; add: [string, boolean][] } | null;
/** One line of a guidance diff: unchanged, removed or added, with its words marked when it pairs with a changed line. */
export interface GuidanceRow { kind: 'same' | 'del' | 'add'; text: string; words?: [string, boolean][]; undone?: boolean }
/** The proposed guidance against the current one, line by line in order. With `base`, a removed line the proposal never saw is `undone`. */
export function guidanceDiff(current: string, proposed: string, base?: string): GuidanceRow[];
/** A candidate of a secret_access field, as the page reads it: `ready` is false for one whose source is not ready. */
export interface AccessCandidate { id: string; label: string; source: string; instance: string; type?: string; host?: string; store?: string; status: string; reason?: string; ready: boolean }
/** What the person chose on a secret_access field: a candidate key, `decline`, or `type` with the value to seal. */
export interface AccessChoice { pick?: string; ceiling?: number; value?: string }
/** The idle window of a grant, which each use restarts. */
/** The ceilings a card offers, from 30 minutes to 24 hours. */
export const CEILINGS: { ms: number; label: string }[];
/** The ceiling a field starts with: one hour. */
export const DEFAULT_CEILING: number;
/** The candidates a SecretAccess call gives as JSON text; none for text that is not a list of candidates. */
export function accessCandidates(json: string): AccessCandidate[];
/** A candidate's key on the card, unique across sources and instances. */
export function candidateKey(c: Pick<AccessCandidate, 'id' | 'source' | 'instance'>): string;
/** The candidates by instance, in the order given. */
export function candidateGroups(candidates: AccessCandidate[]): { instance: string; candidates: AccessCandidate[] }[];
/** The source and instance of a candidate, then its store, type and host. */
export function candidateDetail(c: AccessCandidate): string;
/** The answer value for a choice, or undefined for none and for a typed value, which the client seals. */
export function accessValue(choice: AccessChoice | undefined, candidates: AccessCandidate[], now: number): { grant: string; source: string; instance: string; until: number } | { decline: true } | undefined;
/** The granted fields of an answer that can still be revoked. */
export function revocableGrants(answer: Answer | undefined, now: number): { field: string; value: { grant: string; source: string; instance: string; until: number; case?: string } }[];
/** A time of day as hours and minutes, as a grant's end shows. */
export function clock(t: number): string;
