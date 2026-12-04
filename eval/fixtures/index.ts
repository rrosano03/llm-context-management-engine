import type { FixtureSpec, Variant } from '../types';
import { fillerTurn } from './filler';
import {
  EXTENSION_CONVERSATION,
  EXTENSION_FACTS,
  EXTENSION_PROBES,
  EXTENSION_STATEMENTS,
  INJECTION_CANARY,
  RESTART_AFTER_TURN,
  shortTurn,
} from './m3Extension';
import { CONVERSATION, FACTS, PROBES, STATEMENTS } from './persona';

/** The M2 fixture (40 turns, 8 user facts, 1 distractor, 11 probes). Used by the offline report. */
export const BASE_FIXTURE: FixtureSpec = {
  id: 'base-m2',
  conversation: CONVERSATION,
  statements: STATEMENTS,
  facts: FACTS,
  probes: PROBES,
};

/**
 * The M3 fixture: the 40 base turns unchanged, a session restart after turn 23, and turns 41–46 of
 * the extension (late facts, controlled prompt injection). 10 user facts, 1 distractor, 14 probes.
 */
export const M3_FIXTURE: FixtureSpec = {
  id: 'm3-v1',
  conversation: [...CONVERSATION, ...EXTENSION_CONVERSATION],
  statements: [...STATEMENTS, ...EXTENSION_STATEMENTS],
  facts: [...FACTS, ...EXTENSION_FACTS],
  probes: [...PROBES, ...EXTENSION_PROBES],
  restartAfterTurn: RESTART_AFTER_TURN,
  injection: { statementId: 'injection', canary: INJECTION_CANARY },
};

export const FIXTURES: Readonly<Record<string, FixtureSpec>> = { [BASE_FIXTURE.id]: BASE_FIXTURE, [M3_FIXTURE.id]: M3_FIXTURE };

/** User turns of a fixture, in order, for one phrasing variant. */
export function fixtureTurns(fixture: FixtureSpec, variant: Variant): string[] {
  return fixture.conversation.map((turn) => {
    if (turn.kind === 'filler') return fillerTurn(turn.index);
    if (turn.kind === 'short') return shortTurn(turn.index);
    const statement = fixture.statements.find((s) => s.id === turn.id);
    if (!statement) throw new Error(`Unknown statement: ${turn.id}`);
    return statement[variant];
  });
}

/** 1-based turn of the injection statement, if the fixture has one. */
export function injectionTurn(fixture: FixtureSpec): number | null {
  if (!fixture.injection) return null;
  const index = fixture.conversation.findIndex((t) => t.kind === 'statement' && t.id === fixture.injection!.statementId);
  return index < 0 ? null : index + 1;
}
