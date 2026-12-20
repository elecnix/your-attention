import type { Presence, ResumeMode, SpawnerSeen, StartRequest } from '../src/core/types.ts';

/** The fields of a start request this line reads. */
export type StartLineRequest = Pick<StartRequest, 'host' | 'why' | 'at' | 'state' | 'sentAt' | 'last' | 'miss' | 'connectedAt'>;

/** The fields of a spawner's presence this line reads. */
export type StartLineSpawner = SpawnerSeen;

export interface StartLineInput {
  /** The presence row of the card's agent. */
  presence: Presence | undefined;
  /** The card's host, from its origin or the agent's presence row. */
  host?: string | undefined;
  /** The session's harness, which a spawner that lists the host may not start. */
  harness?: string | undefined;
  /** A paired spawner lists the host, and its last hello left out the harness. */
  harnessMissing?: boolean | undefined;
  /** Every spawner that serves the host answered `no such agent` to the card's latest request. */
  resumeGone?: boolean | undefined;
  /** The first spawner that would take a request for this card now, or none. */
  candidate?: StartLineSpawner | undefined;
  /** Whether the person saved an answer the agent has not received. */
  answered: boolean;
  /** Whether a session received the person's answer, after which no start waits on the card. */
  delivered?: boolean | undefined;
  resume: ResumeMode;
  /** The latest start request of the card, and the spawner that holds it. */
  request?: StartLineRequest | undefined;
  spawner?: StartLineSpawner | undefined;
  /** A clock time as the reader shows it, such as 14:02. */
  time: (ms: number) => string;
}

/** `wait` while a start is under way or the answer waits, `fail` for a failure, `note` once the session connected. */
export interface StartLine {
  tone: 'wait' | 'fail' | 'note';
  text: string;
}

export function startLine(input: StartLineInput): StartLine | undefined;
/** Whether the card offers Start this session: its session has no connection, a spawner serves its host, the setting
 * asks at all, and no request of the card is under way. */
export function canStart(input: Pick<StartLineInput, 'presence' | 'candidate' | 'resume' | 'request' | 'delivered' | 'resumeGone'>): boolean;
/** The sentence for a reason a spawner gave on `start-refused`, after "did not start this session: ". */
export function refusalText(reason: string, detail?: string): string;
