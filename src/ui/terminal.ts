// Evaluated at call time so NO_COLOR / TTY changes (e.g. in-process tests) are honored.
const colorEnabled = () => !!process.stdout.isTTY && !process.env.NO_COLOR;

const paint = (code: number) => (text: string) => (colorEnabled() ? `\u001b[${code}m${text}\u001b[0m` : text);

export const color = {
  bold: paint(1),
  dim: paint(2),
  red: paint(31),
  green: paint(32),
  yellow: paint(33),
  blue: paint(34),
  magenta: paint(35),
  cyan: paint(36),
};

export const fmt = (n: number) => n.toLocaleString('pt-BR');

export const shortId = (id: string) => id.slice(0, 8);

export const oneLine = (text: string, size = 80) => {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > size ? `${flat.slice(0, size - 3)}...` : flat;
};

export function table(headers: string[], rows: string[][]): string {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? '').length)));
  const line = (cells: string[]) => cells.map((c, i) => (c ?? '').padEnd(widths[i])).join('  ');
  return [color.bold(line(headers)), ...rows.map(line)].join('\n');
}

const ESC = '\\u001b';
const ST = `(?:\\u0007|${ESC}\\\\|\\u009c)`;
// OSC (titles, hyperlinks) and device control strings (DCS/SOS/PM/APC): up to the terminator or the end of the line.
const CONTROL_STRING = new RegExp(`(?:${ESC}[\\]P^_X]|[\\u0090\\u0098\\u009d\\u009e\\u009f])[^\\n]*?(?:${ST}|(?=\\n)|$)`, 'g');
// CSI (colors, cursor, clear screen): ESC [ or the C1 U+009B, parameters, intermediates and final byte.
const CSI = new RegExp(`(?:${ESC}\\[|\\u009b)[\\u0030-\\u003f]*[\\u0020-\\u002f]*[\\u0040-\\u007e]`, 'g');
// Remaining sequences of two or more bytes starting with ESC (e.g. ESC c, ESC ( B).
const ESC_SEQUENCE = new RegExp(`${ESC}[\\u0020-\\u002f]*[\\u0030-\\u007e]`, 'g');
// A lone ESC, C0 (except \n and \t), DEL, C1, and invisible/bidi characters used to deceive the reader:
// soft hyphen U+00AD, combining grapheme joiner U+034F, bidi marks, zero-width characters, word joiner and
// invisible operators, BOM, and the TAG block U+E0000-U+E007F (beyond the BMP, hence the `u` flag).
const INVISIBLE = new RegExp(
  `[${ESC}\\u0000-\\u0008\\u000b-\\u001f\\u007f-\\u009f\\u00ad\\u034f\\u061c\\u200b-\\u200f\\u202a-\\u202e\\u2060-\\u206f\\ufeff\\u{e0000}-\\u{e007f}]`,
  'gu',
);

/**
 * Neutralizes text coming from the model or the database before it reaches the terminal: removes ANSI/CSI/OSC
 * sequences, ESC, C0 controls (except \n and \t), C1 controls and invisible/bidi/zero-width characters. Keeps
 * text, accents and line breaks. For streaming deltas, removing ESC already stops a sequence split across
 * deltas from being interpreted.
 */
export function toTerminalSafe(text: string): string {
  return text.replace(CONTROL_STRING, '').replace(CSI, '').replace(ESC_SEQUENCE, '').replace(INVISIBLE, '');
}
