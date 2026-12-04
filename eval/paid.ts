import { parseArgs } from 'node:util';

/**
 * Command line of `npm run eval`. Nothing here performs network calls.
 *
 *   (no flags)                                  offline evaluation → docs/AVALIACAO.md
 *   --provider openai [--stage M3.x]            plan of the paid stages (dry-run, no calls)
 *   --provider openai --stage M3.x --confirm-paid [--ledger PATH]
 *                                               paid stage under the frozen protocol and the cost guard
 *   --export-ledger [--ledger PATH]             ledger → experiments/m3/results/ledger.csv
 *   --export-review --stage M3.x                blind semantic review files
 *
 * The API key is never a command-line argument: the paid runner reads it from the configuration
 * (OPENAI_API_KEY in .env.local).
 */

export interface EvalArgs {
  provider: 'offline' | 'openai';
  stage: string | null;
  ledger: string | null;
  confirmPaid: boolean;
  exportLedger: boolean;
  exportReview: boolean;
}

export class EvalArgsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EvalArgsError';
  }
}

/** Flags of the M2 paid mode, replaced by the protocol's caps and the persistent ledger. */
const LEGACY = ['max-calls', 'max-tokens', 'max-estimated-tokens', 'max-output-tokens', 'strategies', 'variants', 'assumed-reply-tokens'] as const;

const OPTIONS = {
  provider: { type: 'string' },
  stage: { type: 'string' },
  ledger: { type: 'string' },
  'confirm-paid': { type: 'boolean' },
  'export-ledger': { type: 'boolean' },
  'export-review': { type: 'boolean' },
  ...Object.fromEntries(LEGACY.map((flag) => [flag, { type: 'string' }])),
} as const;

export function parseEvalArgs(argv: string[]): EvalArgs {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, strict: true, options: OPTIONS });
  } catch (error) {
    throw new EvalArgsError(error instanceof Error ? error.message : String(error));
  }
  const values = parsed.values as Record<string, string | boolean | undefined>;
  const legacy = LEGACY.filter((flag) => values[flag] !== undefined);
  if (legacy.length) {
    throw new EvalArgsError(
      `${legacy.map((f) => `--${f}`).join(', ')}: opção do modo pago antigo, substituída pelo protocolo pré-registrado (experiments/m3/protocol-v1.json): etapas, combinações, max_completion_tokens e tetos vêm do protocolo e o gasto é controlado pelo ledger (--ledger).`,
    );
  }
  const provider = (values.provider as string | undefined) ?? 'offline';
  if (provider !== 'offline' && provider !== 'openai') throw new EvalArgsError('--provider aceita apenas "offline" ou "openai".');
  if (typeof values.ledger === 'string' && !values.ledger.trim()) throw new EvalArgsError('--ledger precisa de um caminho.');
  return {
    provider,
    stage: (values.stage as string | undefined) ?? null,
    ledger: (values.ledger as string | undefined) ?? null,
    confirmPaid: values['confirm-paid'] === true,
    exportLedger: values['export-ledger'] === true,
    exportReview: values['export-review'] === true,
  };
}

export type RunDecision =
  | { mode: 'offline' }
  | { mode: 'plan'; stage: string | null }
  | { mode: 'paid'; stage: string; ledger: string | null }
  | { mode: 'export-ledger'; ledger: string | null }
  | { mode: 'export-review'; stage: string };

export class PaidRunRefusedError extends Error {
  constructor(readonly reasons: string[]) {
    super(`Execução recusada:\n${reasons.map((r) => `  - ${r}`).join('\n')}`);
    this.name = 'PaidRunRefusedError';
  }
}

const KNOWN_STAGES = ['M3.0', 'M3.1', 'M3.2', 'M3.3'];

/** Pure decision. A paid run needs --provider openai, a paid stage and --confirm-paid; anything else never calls the API. */
export function decideRun(args: EvalArgs): RunDecision {
  const modes = [args.exportLedger, args.exportReview, args.confirmPaid].filter(Boolean).length;
  if (modes > 1) throw new PaidRunRefusedError(['--export-ledger, --export-review e --confirm-paid não podem ser combinados.']);
  if (args.stage !== null && !KNOWN_STAGES.includes(args.stage)) {
    throw new PaidRunRefusedError([`--stage inválido: ${args.stage}. Etapas: ${KNOWN_STAGES.join(', ')}.`]);
  }
  if (args.exportLedger) return { mode: 'export-ledger', ledger: args.ledger };
  if (args.exportReview) {
    if (!args.stage || args.stage === 'M3.0') throw new PaidRunRefusedError(['--export-review exige --stage M3.1, M3.2 ou M3.3.']);
    return { mode: 'export-review', stage: args.stage };
  }
  if (args.provider === 'offline') {
    if (args.confirmPaid) throw new PaidRunRefusedError(['--confirm-paid só faz sentido com --provider openai.']);
    if (args.stage || args.ledger) throw new PaidRunRefusedError(['--stage e --ledger só se aplicam a --provider openai.']);
    return { mode: 'offline' };
  }
  if (!args.confirmPaid) return { mode: 'plan', stage: args.stage };
  if (!args.stage) throw new PaidRunRefusedError(['informe --stage M3.1, M3.2 ou M3.3 (uma etapa por execução).']);
  if (args.stage === 'M3.0') throw new PaidRunRefusedError(['o M3.0 (smoke) é executado com npm run smoke.']);
  return { mode: 'paid', stage: args.stage, ledger: args.ledger };
}
