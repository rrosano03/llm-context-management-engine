import { BLOCKED_INPUT_TERMS, OUTPUT_POLICY_PHRASES } from '../config';
import { STRATEGIES, type Strategy } from '../types';

export type ValidationResult = {
  isValid: boolean;
  errors: string[];
};

export class ValidationError extends Error {
  constructor(readonly errors: string[]) {
    super(errors.join(' '));
    this.name = 'ValidationError';
  }
}

/**
 * Control characters (Unicode Cc, except tab and line breaks), format characters (Cf: zero-width,
 * bidirectional controls, soft hyphen, TAG characters used for "ASCII smuggling") and the combining
 * grapheme joiner. Unicode property classes avoid invisible literals in the source code.
 */
const INVISIBLE_OR_CONTROL = new RegExp(`(?![\\t\\n\\r])[\\p{Cc}\\p{Cf}]|${String.fromCodePoint(0x34f)}`, 'gu');

const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Lowercase, without accents, for keyword matching only (never for storage). */
const fold = (text: string) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

/** Whole-word match, accent-insensitive, accepting a simple plural ("senhas"). */
const containsTerm = (text: string, term: string) =>
  new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRegex(fold(term))}(e?s)?($|[^\\p{L}\\p{N}])`, 'u').test(fold(text));

export function sanitize(text: string): string {
  return text.replace(INVISIBLE_OR_CONTROL, '').trim();
}

/**
 * Demonstrative input policy: rejects empty or oversized messages and a short list of sensitive
 * keywords. Keyword filters are easy to bypass (paraphrase, digits only, other languages); this is
 * not a data-loss-prevention control.
 */
export function validateInput(
  input: string,
  blocked: readonly string[] = BLOCKED_INPUT_TERMS,
  maxLength = 2000,
): ValidationResult {
  const errors: string[] = [];
  const text = sanitize(input ?? '');

  if (!text) errors.push('A mensagem não pode estar vazia.');

  const found = blocked.filter((term) => containsTerm(text, term));
  if (found.length) {
    errors.push(`A mensagem contém dados sensíveis bloqueados (${found.join(', ')}). Não compartilhe esse tipo de informação.`);
  }

  if (text.length > maxLength) errors.push(`A mensagem passou do limite de ${maxLength} caracteres.`);

  return { isValid: errors.length === 0, errors };
}

/**
 * Demonstrative output policy: rejects empty answers and a few phrases of unsolicited prescriptive
 * advice. It does not detect hallucinations or unsafe content in general.
 */
export function validateOutput(response: string, phrases: readonly string[] = OUTPUT_POLICY_PHRASES): ValidationResult {
  const errors: string[] = [];
  const text = sanitize(response ?? '');

  if (!text) errors.push('O modelo retornou uma resposta vazia.');

  const found = phrases.filter((phrase) => fold(text).includes(fold(phrase)));
  if (found.length) errors.push(`A resposta violou a política de saída (conselho não solicitado: "${found.join('", "')}").`);

  return { isValid: errors.length === 0, errors };
}

export function parseSessionId(raw: string): string {
  const id = raw.trim().toLowerCase();
  if (!/^[0-9a-f-]{4,36}$/.test(id)) {
    throw new ValidationError(['Identificador de sessão inválido. Use o UUID (ou os primeiros caracteres dele).']);
  }
  return id;
}

export function parseStrategy(raw: string): Strategy {
  const value = raw.trim().toLowerCase();
  if (!(STRATEGIES as readonly string[]).includes(value)) {
    throw new ValidationError([`Estratégia inválida. Opções: ${STRATEGIES.join(', ')}.`]);
  }
  return value as Strategy;
}

export const MAX_PROFILE_CHARS = 1000;

/** The profile is user-provided text that is sent on every request, so it gets the same input policy. */
export function parseProfile(raw: string | null): string | null {
  const text = sanitize(raw ?? '');
  if (!text) return null;
  const result = validateInput(text, undefined, MAX_PROFILE_CHARS);
  if (!result.isValid) throw new ValidationError(result.errors);
  return text;
}
