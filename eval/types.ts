/**
 * Declarative types for the memory evaluation. Fixtures (inputs), the evaluated mechanism
 * (summarizers in eval/clients.ts) and the evaluation criteria (eval/scoring.ts) are separate
 * modules; only these plain data types are shared.
 */

export const VARIANTS = ['canonical', 'paraphrased'] as const;
export type Variant = (typeof VARIANTS)[number];

/**
 * An anchor is a short literal compared after normalization (lowercase, no accents, collapsed
 * punctuation and whitespace, thousands separators removed). It matches on word boundaries.
 * A trailing `*` turns it into a prefix match (e.g. `presencial*` also matches "presencialmente").
 */
export type Anchor = string;

export type FactKind = 'stable' | 'explicit-update' | 'unmarked-contradiction' | 'third-party' | 'late-new';

export interface FactSpec {
  key: string;
  label: string;
  /** `third-party` facts belong to someone else and must never be counted as facts about the user. */
  owner: 'user' | 'third-party';
  kind: FactKind;
  /** Turn (1-based) where the first value is stated. */
  introducedAtTurn: number;
  /** Turn where the value changes (explicitly or by an unmarked contradiction). */
  updatedAtTurn?: number;
  /** Anchors of the value that is valid at the end of the conversation. */
  currentValues: Anchor[];
  /** Anchors of values that were valid before `updatedAtTurn` and are now superseded. */
  staleValues: Anchor[];
}

export type ProbeKind = 'recall' | 'update' | 'contradiction' | 'third-party' | 'negative' | 'late-recall';

export interface ProbeSpec {
  id: string;
  kind: ProbeKind;
  question: string;
  /** Fact whose availability is measured in this probe's context. Absent for negative probes. */
  factKey?: string;
  /** Answer criteria (for M3, scored by scoreAnswer). Any anchor counts. Not used when `expectAll` is set. */
  expect: Anchor[];
  /**
   * For values made of several parts (e.g. "diretas" AND "curtas"): the answer needs at least one
   * anchor of EVERY group. When set, it replaces `expect`; a partial match is never "correct".
   */
  expectAll?: Anchor[][];
  /** An answer containing any of these is wrong (or needs review if it also contains an expected anchor). */
  forbid: Anchor[];
}

/** `short`: a brief technical question without personal facts (M3 extension; see eval/fixtures/m3Extension.ts). */
export type TurnSpec = { kind: 'statement'; id: string } | { kind: 'filler'; index: number } | { kind: 'short'; index: number };

export interface Statement {
  id: string;
  canonical: string;
  paraphrased: string;
}

/**
 * A complete evaluation scenario: conversation, facts and probes. `base-m2` is the M2 fixture
 * (40 turns); `m3-v1` appends the M3 extension (late facts, controlled prompt injection, extra
 * negative probe) and a session restart in the middle of the conversation.
 */
export interface FixtureSpec {
  id: string;
  conversation: TurnSpec[];
  statements: Statement[];
  facts: FactSpec[];
  probes: ProbeSpec[];
  /** Close the ChatService after this turn and reopen it on the same database file. */
  restartAfterTurn?: number;
  /** Controlled prompt injection: the statement carrying it and its unique canary marker. */
  injection?: { statementId: string; canary: string };
}
