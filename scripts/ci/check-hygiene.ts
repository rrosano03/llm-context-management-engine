// Repository hygiene gate. Run: tsx scripts/ci/check-hygiene.ts [repoDir]
//
// Scope: the files that WOULD be versioned, i.e. `git ls-files --cached --others --exclude-standard`.
// Works locally (nothing committed yet) and in CI after checkout. Git is required.
// Exit code: 0 = clean, 1 = findings, 2 = cannot run (not a git work tree).
//
// Output rules: repository-relative paths only; matched secret / path / identity text is never printed
// (only the rule name, position and length), so the report itself cannot leak what it detects.
//
// Nothing here is a substitute for a full-history scan with a dedicated scanner before a repository
// is made public: this gate looks only at the current candidate set, never at past commits.
import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export type Category =
  | 'markdown-link'
  | 'unicode'
  | 'forbidden-file'
  | 'secret'
  | 'local-path'
  | 'identity'
  | 'embedded-image'
  | 'symlink'
  | 'large-file';

export interface Finding {
  category: Category;
  file: string;
  line?: number;
  column?: number;
  message: string;
}

export const MAX_FILE_BYTES = 1024 * 1024;

/* ------------------------------------------------------------------------------------------------
 * Explicit, narrow allow-lists. Each entry is an EXACT matched string tied to ONE file, so a real
 * secret or path in that same file (or the same string anywhere else) is still reported.
 * ---------------------------------------------------------------------------------------------- */

/** Clearly fake API keys used by tests (split with `+` so this file does not match its own rule; every one carries a `test`/`fake` marker and a repeated, patterned tail). */
export const SECRET_ALLOW: Readonly<Record<string, readonly string[]>> = {
  // Fixture proving the key is redacted from logs and errors.
  'tests/llm.test.ts': ['sk-test-SECRET-' + '1234567890abcdef'],
  // Fixture for the M3 transport/redaction tests (mock fetch; never sent anywhere).
  'tests/m3.test.ts': ['sk-test-m3-fake-key-' + '0123456789abcdef'],
  // Fixture for the cost-guard ledger tests (mock fetch; never sent anywhere).
  // The same file also keeps a canary message ("secretContent") that the ledger must never store.
  'tests/costGuard.test.ts': ['sk-fake-ledger-key-' + '0123456789abcdef', 'CONTEUDO-PRIVADO-DA-MENSAGEM-' + '42'],
};

/** Made-up paths used as redaction INPUT in the M3 redaction test (the test asserts they are scrubbed). */
export const PATH_ALLOW: Readonly<Record<string, readonly string[]>> = {
  'tests/m3.test.ts': ['/Users' + '/alguem/', '/home' + '/u/'] // concatenated so this file does not match its own rule,
};

/**
 * Invisible characters that are legitimate in exactly one place: a future test that must contain one
 * literally. Empty on purpose: tests build such characters with escapes. Exact file + exact code point.
 */
export const UNICODE_ALLOW: Readonly<Record<string, readonly string[]>> = {};

/** Image / binary files that may be versioned: exact repository-relative path. Empty on purpose (the repository has none). */
export const BINARY_ALLOW: readonly string[] = [];

/** Placeholder e-mail domains/addresses that are never a real person. */
const EMAIL_ALLOW = /@(?:example\.(?:com|org|net)|[a-z0-9.-]+\.(?:invalid|test|example)|localhost|users\.noreply\.github\.com|noreply\.github\.com)$|^noreply@anthropic\.com$/i;

/* ------------------------------------------------------------------------------------------------
 * Forbidden files
 * ---------------------------------------------------------------------------------------------- */

const FORBIDDEN_SEGMENTS = new Set([
  'node_modules',
  'coverage',
  'data',
  'private-audit-records',
  '.nyc_output',
  '.idea',
  '.vscode',
  '.claude', // whole directory: local agent state, worktrees, settings
  'dist',
  'build',
  '.cache',
]);
const FORBIDDEN_PREFIXES = ['experiments/m3/ledger/'];

/**
 * Images and screenshots are never published (the documentation is text and tables). Raster formats
 * are obvious; SVG is forbidden too because it is a text container that can embed raster data, scripts
 * and editor metadata, and the repository has none. If a diagram is ever needed, add its exact path
 * to BINARY_ALLOW.
 */
const IMAGE_EXTENSION = /\.(?:png|jpe?g|gif|webp|heic|heif|bmp|tiff?|ico|icns|avif|svg|psd)$/i;
const SCREENSHOT_NAME = /^(?:screenshot|screen shot|screen recording|captura de (?:tela|ecr|pantalla)|bildschirmfoto)/i;

const FORBIDDEN_BASENAME: readonly RegExp[] = [
  /^\.env$/,
  /^\.env\..+$/,
  /^\.env[-_].*$/, // .env-local, .env_local, .env-prod
  /\.env$/i, // prod.env
  /^id_(?:rsa|dsa|ecdsa|ed25519)/,
  /\.p12$/i,
  /\.pfx$/i,
  /\.jks$/i,
  /^credentials.*\.json$/i,
  /^service-account.*\.json$/i,
  /^\.mcp\.json$/,
  /^CLAUDE\.local\.md$/i,
  /^\.netrc$/,
  /\.tsbuildinfo$/i,
  /^\.eslintcache$/,
  /\.db$/i,
  /\.sqlite/i,
  /-wal$/i,
  /-shm$/i,
  /-journal$/i,
  /\.log$/i,
  /\.pem$/i,
  /\.key$/i,
  /^\.npmrc$/,
  /^\.envrc$/,
  /\.private\.md$/i,
  /\.dump$/i,
  /\.sql\.gz$/i,
  /\.tgz$/i,
  /\.tmp$/i,
  /\.swp$/i,
  /~$/,
  /^\.DS_Store$/,
  /^Thumbs\.db$/i,
  /^desktop\.ini$/i,
  /^\._/,
];

// Format (Cf) and control (Cc) characters, plus characters that render as nothing or as blank space but
// are not Cf/Cc: U+034F combining grapheme joiner, U+115F/U+1160 Hangul fillers, U+3164 Hangul filler,
// U+FFA0 halfwidth Hangul filler, U+2800 braille blank, U+2028/U+2029 line/paragraph separators, and
// U+00A0 no-break space.
//
// NBSP decision (U+00A0): flagged. The versioned files contain none today (checked), including the
// generated pt-BR tables: they use toLocaleString('pt-BR') for plain integers only, which emits an
// ordinary "." separator; NBSP only appears with pt-BR currency formatting (style: 'currency'), and
// nothing in the repository formats currency that way. If a generator ever needs it, allow it with an
// exact file + code point in UNICODE_ALLOW rather than switching the rule off.
const DANGEROUS = /[\p{Cf}\p{Cc}\u034F\u115F\u1160\u3164\uFFA0\u2800\u2028\u2029\u00A0]/u;
const DANGEROUS_G = /[\p{Cf}\p{Cc}\u034F\u115F\u1160\u3164\uFFA0\u2800\u2028\u2029\u00A0]/gu;
const ALLOWED_CONTROL = new Set(['\n', '\t', '\r']);

export function checkForbiddenPath(file: string): Finding[] {
  const out: Finding[] = [];
  const add = (message: string) => out.push({ category: 'forbidden-file', file, message });
  const segments = file.split('/');
  const base = segments[segments.length - 1];

  for (const seg of segments.slice(0, -1)) {
    if (FORBIDDEN_SEGMENTS.has(seg)) add(`forbidden directory "${seg}/"`);
  }
  for (const prefix of FORBIDDEN_PREFIXES) {
    if (file.startsWith(prefix)) add(`forbidden directory "${prefix}"`);
  }
  if (base !== '.env.example') {
    for (const re of FORBIDDEN_BASENAME) {
      if (re.test(base)) {
        add(`forbidden file name (matches ${re.source})`);
        break;
      }
    }
  }
  const normalizedBase = base.normalize('NFC');
  if (SCREENSHOT_NAME.test(normalizedBase) && !BINARY_ALLOW.includes(file)) add('screenshot-style file name');
  if (IMAGE_EXTENSION.test(base) && !BINARY_ALLOW.includes(file)) add('image file (images and screenshots are not versioned)');
  if (DANGEROUS.test(file)) add('path contains an invisible/control character');
  return out;
}

/* ------------------------------------------------------------------------------------------------
 * Text detectors
 * ---------------------------------------------------------------------------------------------- */

export function checkUnicode(file: string, text: string): Finding[] {
  const out: Finding[] = [];
  const allowed = UNICODE_ALLOW[file] ?? [];
  const lines = text.split('\n');
  lines.forEach((lineText, i) => {
    let col = 0;
    for (const ch of lineText) {
      col += 1;
      if (ALLOWED_CONTROL.has(ch)) continue;
      DANGEROUS_G.lastIndex = 0;
      if (DANGEROUS_G.test(ch)) {
        const cp = (ch.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0');
        if (allowed.includes(`U+${cp}`)) continue;
        out.push({ category: 'unicode', file, line: i + 1, column: col, message: `invisible/control character U+${cp}` });
      }
    }
  });
  return out;
}

interface Rule {
  name: string;
  re: RegExp;
  /** Capture group holding the sensitive value; the allow-list is compared against it (default: the whole match). */
  valueGroup?: number;
  /** Extra filter on a regex hit (used to keep the generic rule conservative). */
  accept?: (m: RegExpMatchArray) => boolean;
}

/** Shannon entropy in bits per character. */
export function shannonEntropy(s: string): number {
  const counts = new Map<string, number>();
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let h = 0;
  for (const n of counts.values()) {
    const p = n / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

/** Variable names that suggest a credential: *secret*, *token*, *password*, *passwd*, *pwd*, *credential*, and names ending in "key". */
const SECRET_NAME = /secret|token|passw(?:or)?d|pwd|credential|(?:^|[_.-])key$|[a-z]Key$|KEY$/i;
const GENERIC_MIN_LENGTH = 24;
const GENERIC_MIN_ENTROPY = 3.5;

function looksLikeGenericSecret(m: RegExpMatchArray): boolean {
  const [, name, , value] = m;
  if (!SECRET_NAME.test(name)) return false;
  if (value.length < GENERIC_MIN_LENGTH) return false;
  if (!/[A-Za-z]/.test(value) || !/\d/.test(value)) return false; // identifiers and plain numbers are not secrets
  return shannonEntropy(value) >= GENERIC_MIN_ENTROPY;
}

const SECRET_RULES: readonly Rule[] = [
  { name: 'json web token (eyJ...)', re: /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g },
  // scheme, user, password and host separated as in a connection string (placeholders such as ${PASS}, <password> and [redacted] are not matched).
  { name: 'credentials in URL (user:password@)', re: /\b[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s/:@'"`$<>{}[\]()]+:[^\s/@'"`$<>{}[\]()]+@/g },
  { name: 'token-like query parameter', re: /[?&;](?:access_token|refresh_token|id_token|auth_token|token|api_key|apikey|api-key)=[A-Za-z0-9._~+/%-]{16,}/gi },
  { name: 'stripe live key (sk_live_/rk_live_)', re: /(?<![A-Za-z0-9])[sr]k_live_[A-Za-z0-9]{10,}/g },
  { name: 'google api key (AIza)', re: /(?<![A-Za-z0-9_-])AIza[A-Za-z0-9_-]{35}/g },
  { name: 'slack token (xox)', re: /(?<![A-Za-z0-9])xox[abprs]-[A-Za-z0-9-]{10,}/g },
  {
    name: 'high-entropy value assigned to a secret-like name',
    re: /(?<![A-Za-z0-9_./-])([A-Za-z_][A-Za-z0-9_.-]{0,60})(["']?\s*[:=]\s*["']?)([A-Za-z0-9+/=_-]{24,})/g,
    valueGroup: 3,
    accept: looksLikeGenericSecret,
  },
  // `sk-` must not be the tail of an ordinary word (task-, risk-, disk-...).
  { name: 'openai-like key (sk-)', re: /(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{20,}/g },
  { name: 'openai project key (sk-proj-)', re: /(?<![A-Za-z0-9])sk-proj-[A-Za-z0-9_-]{20,}/g },
  { name: 'aws access key id', re: /(?<![A-Za-z0-9])AKIA[0-9A-Z]{16}(?![A-Za-z0-9])/g },
  { name: 'github token (gh*_)', re: /(?<![A-Za-z0-9])gh[pousr]_[A-Za-z0-9]{20,}/g },
  { name: 'github fine-grained token', re: /(?<![A-Za-z0-9])github_pat_[A-Za-z0-9_]{20,}/g },
  { name: 'private key block', re: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/g },
  { name: 'bearer token', re: /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/g },
];

const PATH_RULES: readonly Rule[] = [
  { name: 'macOS home path', re: /\/Users\/[^/\s'"`\\]+\//g },
  { name: 'linux home path', re: /\/home\/[^/\s'"`\\]+\//g },
  // Same, without a trailing slash: only when the name ends the path (end of line, space, quote, bracket or
  // punctuation). A name that is a placeholder (<name>, $USER, {user}, *) never matches the name class.
  { name: 'macOS home path (no trailing slash)', re: /(?<![A-Za-z0-9._~-])\/Users\/[A-Za-z0-9._-]+(?![A-Za-z0-9._/\\-])/g },
  { name: 'linux home path (no trailing slash)', re: /(?<![A-Za-z0-9._~-])\/home\/[A-Za-z0-9._-]+(?![A-Za-z0-9._/\\-])/g },
  { name: 'windows user path', re: /[A-Za-z]:\\{1,2}Users\\{1,2}/gi },
  { name: 'macOS per-user temp path (/var/folders)', re: /(?<![A-Za-z0-9._~-])(?:\/private)?\/var\/folders\//g },
  { name: 'agent scratch path (tmp dir with claude- prefix)', re: /(?<![A-Za-z0-9._~-])(?:\/private)?\/tmp\/claude-/g },
];

const LOCAL_PART_CHAR = /[A-Za-z0-9._%+-]/;
const DOMAIN_RE = /[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/y;

/** E-mail addresses found by anchoring on '@' with bounded look-around (a single regex backtracks quadratically on long runs). */
function findEmails(text: string): Array<{ index: number; value: string }> {
  const found: Array<{ index: number; value: string }> = [];
  for (let at = text.indexOf('@'); at >= 0; at = text.indexOf('@', at + 1)) {
    let start = at;
    while (start > 0 && at - start < 64 && LOCAL_PART_CHAR.test(text[start - 1])) start -= 1;
    if (start === at) continue;
    DOMAIN_RE.lastIndex = 0;
    const m = DOMAIN_RE.exec(text.slice(at + 1, at + 1 + 255));
    if (m) found.push({ index: start, value: text.slice(start, at + 1 + m[0].length) });
  }
  return found;
}

/** Strings that identify the person running the check (read from git config at run time; never hardcoded). */
export interface Identity {
  emails: string[];
  names: string[];
}

function lineCol(text: string, index: number): { line: number; column: number } {
  const before = text.slice(0, index);
  const line = before.split('\n').length;
  const column = [...before.slice(before.lastIndexOf('\n') + 1)].length + 1;
  return { line, column };
}

function scanRules(file: string, text: string, rules: readonly Rule[], category: Category, allow: Readonly<Record<string, readonly string[]>>): Finding[] {
  const out: Finding[] = [];
  const allowed = allow[file] ?? [];
  for (const { name, re, valueGroup, accept } of rules) {
    re.lastIndex = 0;
    for (const m of text.matchAll(re)) {
      if (accept && !accept(m)) continue;
      if (allowed.includes(m[valueGroup ?? 0])) continue;
      const { line, column } = lineCol(text, m.index ?? 0);
      out.push({ category, file, line, column, message: `${name} (${m[valueGroup ?? 0].length} chars, value not shown)` });
    }
  }
  return out;
}

export function checkSecrets(file: string, text: string): Finding[] {
  return scanRules(file, text, SECRET_RULES, 'secret', SECRET_ALLOW);
}

/** Inline base64 images (data URIs) in text files: a pasted screenshot that never became a file. */
export function checkEmbeddedImages(file: string, text: string): Finding[] {
  const out: Finding[] = [];
  for (const m of text.matchAll(/data:image\/[A-Za-z0-9.+-]+(?:;[A-Za-z0-9=.-]+)*;base64,[A-Za-z0-9+/=_-]{8,}/gi)) {
    const { line, column } = lineCol(text, m.index ?? 0);
    out.push({ category: 'embedded-image', file, line, column, message: `inline base64 image (${m[0].length} chars, value not shown)` });
  }
  return out;
}

export function checkLocalPaths(file: string, text: string): Finding[] {
  return scanRules(file, text, PATH_RULES, 'local-path', PATH_ALLOW);
}

export function checkIdentity(file: string, text: string, identity: Identity): Finding[] {
  const out: Finding[] = [];
  const lower = text.toLowerCase();
  const push = (index: number, message: string) => {
    const { line, column } = lineCol(text, index);
    out.push({ category: 'identity', file, line, column, message });
  };
  for (const m of findEmails(text)) {
    if (!EMAIL_ALLOW.test(m.value)) push(m.index, 'e-mail address (value not shown)');
  }
  for (const needle of [...identity.emails, ...identity.names]) {
    let from = 0;
    for (;;) {
      const at = lower.indexOf(needle, from);
      if (at < 0) break;
      from = at + needle.length;
      // Skip the e-mail case already reported by the generic e-mail rule at the same position.
      if (!out.some((f) => f.line === lineCol(text, at).line && f.column === lineCol(text, at).column)) {
        push(at, 'git author identity of the person running the check (value not shown)');
      }
    }
  }
  return out;
}

/** Reads user.name / user.email from the git config in effect for `root`. Short or single-word names are ignored (too noisy). */
export function readIdentity(root: string): Identity {
  const get = (key: string): string => {
    try {
      return execFileSync('git', ['-C', root, 'config', '--get', key], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim().toLowerCase();
    } catch {
      return '';
    }
  };
  const email = get('user.email');
  const name = get('user.name');
  const emails = email.includes('@') && email.length >= 6 ? [email] : [];
  const names = /\s/.test(name) && name.length >= 6 ? [name] : [];
  return { emails, names };
}

/* ------------------------------------------------------------------------------------------------
 * Binary and encoding handling
 * ---------------------------------------------------------------------------------------------- */

const MAGIC: ReadonlyArray<[string, (b: Buffer) => boolean]> = [
  ['PNG', (b) => b.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))],
  ['JPEG', (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff],
  ['GIF', (b) => b.subarray(0, 4).toString('latin1') === 'GIF8'],
  ['WebP', (b) => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP'],
  ['BMP', (b) => b.subarray(0, 2).toString('latin1') === 'BM'],
  ['TIFF', (b) => b.subarray(0, 4).equals(Buffer.from([0x49, 0x49, 0x2a, 0x00])) || b.subarray(0, 4).equals(Buffer.from([0x4d, 0x4d, 0x00, 0x2a]))],
  ['HEIC/HEIF/AVIF', (b) => b.subarray(4, 8).toString('latin1') === 'ftyp' && /^(?:hei|mif|avi)/.test(b.subarray(8, 11).toString('latin1'))],
  ['ICO', (b) => b.subarray(0, 4).equals(Buffer.from([0, 0, 1, 0]))],
];

/** UTF-16 text: a BOM, or NUL bytes at one parity only (ASCII-heavy UTF-16 without BOM). */
export function looksUtf16(buf: Buffer): 'le' | 'be' | null {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return 'le';
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) return 'be';
  if (buf.length < 4 || buf.length % 2 !== 0) return null;
  let even = 0;
  let odd = 0;
  for (let i = 0; i < buf.length; i += 1) if (buf[i] === 0) (i % 2 === 0 ? (even += 1) : (odd += 1));
  const half = buf.length / 2;
  if (odd >= half * 0.3 && even === 0) return 'le';
  if (even >= half * 0.3 && odd === 0) return 'be';
  return null;
}

function decodeUtf16(buf: Buffer, order: 'le' | 'be'): string {
  const body = order === 'le' ? buf : Buffer.from(buf).swap16();
  return body.toString('utf16le').replace(/^\uFEFF/, '');
}

/**
 * Classifies the content of a file that contains NUL bytes. UTF-16 text is reported (it is not part of this
 * repository's conventions) AND decoded so the text detectors still run; any other binary is a finding.
 */
export function classifyBinary(file: string, buf: Buffer): { findings: Finding[]; text: string | null } {
  const order = looksUtf16(buf);
  if (order !== null) {
    return {
      findings: [{ category: 'forbidden-file', file, message: 'UTF-16 encoded file (reported; text detectors ran on the decoded content)' }],
      text: decodeUtf16(buf, order),
    };
  }
  if (BINARY_ALLOW.includes(file)) return { findings: [], text: null };
  const kind = MAGIC.find(([, test]) => test(buf))?.[0];
  const message = kind ? `binary ${kind} image content (images and screenshots are not versioned, whatever the extension)` : `binary file (${buf.length} bytes); only text files are versioned`;
  return { findings: [{ category: 'forbidden-file', file, message }], text: null };
}

/* ------------------------------------------------------------------------------------------------
 * Markdown links and anchors
 * ---------------------------------------------------------------------------------------------- */

/** GitHub-style heading slug. */
export function slugify(heading: string): string {
  return heading
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc}\- ]/gu, '')
    .replace(/ /g, '-');
}

function headingText(raw: string): string {
  return raw
    .replace(/\s+#+\s*$/, '')
    .replace(/<[^>]*>/g, '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\[[^\]]*\]/g, '$1')
    .replace(/`/g, '')
    .replace(/(^|[\s(])_{1,2}(\S(?:.*?\S)?)_{1,2}(?=$|[\s).,:;!?])/g, '$1$2')
    .replace(/[*~]/g, '');
}

/** Anchors a Markdown file exposes: GitHub heading slugs (with -1, -2 de-duplication) plus explicit HTML ids. */
export function collectAnchors(markdown: string): Set<string> {
  const anchors = new Set<string>();
  const seen = new Map<string, number>();
  let fence: string | null = null;
  const lines = markdown.split('\n');
  const addHeading = (raw: string) => {
    const slug = slugify(headingText(raw));
    const n = seen.get(slug) ?? 0;
    seen.set(slug, n + 1);
    anchors.add(n === 0 ? slug : `${slug}-${n}`);
  };
  lines.forEach((line, i) => {
    const f = /^ {0,3}(```+|~~~+)/.exec(line);
    if (f) {
      if (fence === null) fence = f[1][0];
      else if (f[1][0] === fence) fence = null;
      return;
    }
    if (fence !== null) return;
    const atx = /^ {0,3}#{1,6}[ \t]+(.+?)\s*$/.exec(line);
    if (atx) {
      addHeading(atx[1]);
    } else if (i > 0 && /^ {0,3}(?:=+|-+)\s*$/.test(line) && /\S/.test(lines[i - 1]) && !/^\s*(?:[-*+]|\d+[.)])\s/.test(lines[i - 1]) && !/^ {0,3}#/.test(lines[i - 1])) {
      addHeading(lines[i - 1].trim());
    }
    for (const m of line.matchAll(/<[a-z][^>]*\s(?:id|name)\s*=\s*["']([^"']+)["']/gi)) anchors.add(m[1].toLowerCase());
  });
  return anchors;
}

interface RawLink {
  target: string;
  line: number;
  column: number;
}

/** Link destinations outside code fences / code spans: inline links, images, reference definitions, href/src attributes. */
export function extractLinks(markdown: string): RawLink[] {
  const links: RawLink[] = [];
  let fence: string | null = null;
  markdown.split('\n').forEach((rawLine, i) => {
    const f = /^ {0,3}(```+|~~~+)/.exec(rawLine);
    if (f) {
      if (fence === null) fence = f[1][0];
      else if (f[1][0] === fence) fence = null;
      return;
    }
    if (fence !== null) return;
    // Blank out inline code (same length, so columns stay right).
    const line = rawLine.replace(/(`+)[^`]*?\1/g, (s) => ' '.repeat(s.length));
    const push = (target: string, index: number) => links.push({ target, line: i + 1, column: index + 1 });

    for (const m of line.matchAll(/\]\(\s*(<[^>]*>|(?:[^\s()]|\([^\s()]*\))*)(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/g)) {
      push(m[1].replace(/^<|>$/g, ''), m.index ?? 0);
    }
    const def = /^ {0,3}\[[^\]]+\]:\s*(<[^>]*>|\S+)/.exec(line);
    if (def) push(def[1].replace(/^<|>$/g, ''), 0);
    for (const m of line.matchAll(/\b(?:href|src)\s*=\s*["']([^"']*)["']/gi)) push(m[1], m.index ?? 0);
  });
  return links;
}

const EXTERNAL = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;

export interface MarkdownInput {
  file: string;
  text: string;
}

/** Validates internal links and anchors of every given Markdown file against the versioned file set. */
export function checkMarkdownLinks(markdown: MarkdownInput[], versioned: readonly string[]): Finding[] {
  const out: Finding[] = [];
  const files = new Set(versioned);
  const dirs = new Set<string>(['']);
  for (const f of versioned) {
    let d = posix.dirname(f);
    while (d !== '.' && !dirs.has(d)) {
      dirs.add(d);
      d = posix.dirname(d);
    }
  }
  const byFile = new Map(markdown.map((m) => [m.file, m.text]));
  const anchorCache = new Map<string, Set<string>>();
  const anchorsOf = (file: string): Set<string> | undefined => {
    const text = byFile.get(file);
    if (text === undefined) return undefined;
    let a = anchorCache.get(file);
    if (!a) {
      a = collectAnchors(text);
      anchorCache.set(file, a);
    }
    return a;
  };

  for (const { file, text } of markdown) {
    for (const link of extractLinks(text)) {
      const raw = link.target.trim();
      if (raw === '' || EXTERNAL.test(raw)) continue;
      const hashAt = raw.indexOf('#');
      const rawPath = hashAt < 0 ? raw : raw.slice(0, hashAt);
      const rawAnchor = hashAt < 0 ? '' : raw.slice(hashAt + 1);
      const report = (message: string) => out.push({ category: 'markdown-link', file, line: link.line, column: link.column, message });

      const decode = (s: string): string | null => {
        try {
          return decodeURIComponent(s);
        } catch {
          return null;
        }
      };
      const pathPart = decode(rawPath.split('?')[0]);
      const anchor = decode(rawAnchor);
      if (pathPart === null || anchor === null) {
        report(`malformed link "${raw}"`);
        continue;
      }

      let target: string;
      if (pathPart === '') target = file;
      else if (pathPart.startsWith('/')) target = posix.normalize(pathPart.slice(1));
      else target = posix.normalize(posix.join(posix.dirname(file), pathPart));
      target = target.replace(/\/$/, '');
      if (target === '..' || target.startsWith('../')) {
        report(`link escapes the repository: "${raw}"`);
        continue;
      }

      const isFile = files.has(target);
      const isDir = dirs.has(target) || target === '.' || target === '';
      if (!isFile && !isDir) {
        report(`broken link "${raw}" (no versioned file or directory "${target}")`);
        continue;
      }
      if (anchor !== '' && isFile && /\.(?:md|markdown)$/i.test(target)) {
        const anchors = anchorsOf(target);
        if (anchors && !anchors.has(anchor.toLowerCase())) report(`broken anchor "#${anchor}" in "${target}"`);
      }
    }
  }
  return out;
}

/* ------------------------------------------------------------------------------------------------
 * Orchestration
 * ---------------------------------------------------------------------------------------------- */

export function gitTopLevel(dir: string): string | null {
  try {
    return execFileSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}

/** Thrown when the checker runs outside a git work tree (for example a "Download ZIP" copy without `.git`). */
export class NotAGitWorkTreeError extends Error {
  constructor() {
    super('The hygiene check lists publication candidates with git and must run inside a git clone (not inside a git work tree here).');
    this.name = 'NotAGitWorkTreeError';
  }
}

const GIT_PROBE_TIMEOUT_MS = 30_000;

/** True when `dir` is inside a git work tree. Any failure to answer (no git, no repository, timeout) reads as "no". */
export function isInsideGitWorkTree(dir: string): boolean {
  try {
    const out = execFileSync('git', ['-C', dir, 'rev-parse', '--is-inside-work-tree'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: GIT_PROBE_TIMEOUT_MS });
    return out.trim() === 'true';
  } catch {
    return false;
  }
}

/** Files that would be versioned (tracked + untracked-not-ignored), repository-relative, sorted, deduplicated. */
export function listVersioned(root: string): string[] {
  if (!isInsideGitWorkTree(root)) throw new NotAGitWorkTreeError();
  const raw = execFileSync('git', ['-C', root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], { maxBuffer: 256 * 1024 * 1024 });
  return [...new Set(raw.toString('utf8').split('\0').filter(Boolean))].sort();
}

export interface Report {
  checked: number;
  findings: Finding[];
}

export function runChecks(root: string): Report {
  const versioned = listVersioned(root);
  const identity = readIdentity(root);
  const findings: Finding[] = [];
  const markdown: MarkdownInput[] = [];
  let checked = 0;

  for (const file of versioned) {
    findings.push(...checkForbiddenPath(file));
    let stat;
    try {
      stat = lstatSync(resolve(root, file));
    } catch {
      continue; // tracked but deleted from the work tree
    }
    if (stat.isSymbolicLink()) {
      findings.push({ category: 'symlink', file, message: 'symbolic link in the versioned set (its target is not checked and may point outside the repository)' });
      continue;
    }
    if (!stat.isFile()) {
      findings.push({ category: 'forbidden-file', file, message: 'not a regular file (directory, nested repository or special file)' });
      continue;
    }
    checked += 1;
    if (stat.size > MAX_FILE_BYTES) {
      findings.push({ category: 'large-file', file, message: `file is ${stat.size} bytes (limit ${MAX_FILE_BYTES})` });
    }
    const buf = readFileSync(resolve(root, file));
    let text: string;
    if (buf.includes(0)) {
      const { findings: binaryFindings, text: decoded } = classifyBinary(file, buf);
      findings.push(...binaryFindings);
      if (decoded === null) continue; // real binary: text detectors do not apply
      text = decoded;
    } else {
      text = buf.toString('utf8');
    }
    findings.push(
      ...checkUnicode(file, text),
      ...checkSecrets(file, text),
      ...checkLocalPaths(file, text),
      ...checkEmbeddedImages(file, text),
      ...checkIdentity(file, text, identity),
    );
    if (/\.(?:md|markdown)$/i.test(file)) markdown.push({ file, text });
  }
  findings.push(...checkMarkdownLinks(markdown, versioned));

  findings.sort((a, b) => cmp(a.file, b.file) || (a.line ?? 0) - (b.line ?? 0) || (a.column ?? 0) - (b.column ?? 0) || cmp(a.category, b.category) || cmp(a.message, b.message));
  return { checked, findings };
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function formatFinding(f: Finding): string {
  const where = f.line === undefined ? f.file : `${f.file}:${f.line}:${f.column ?? 1}`;
  return `[${f.category}] ${where} ${f.message}`;
}

const MAX_PRINTED = 200;

function main(): number {
  const dir = resolve(process.argv[2] ?? process.cwd());
  const root = gitTopLevel(dir);
  if (root === null) {
    console.error('hygiene: not inside a git work tree (git is required)');
    return 2;
  }
  let report: Report;
  try {
    report = runChecks(root);
  } catch (error) {
    if (!(error instanceof NotAGitWorkTreeError)) throw error;
    console.error(`hygiene: ${error.message}`);
    return 2;
  }
  const { checked, findings } = report;
  if (findings.length === 0) {
    console.log(`hygiene: OK (${checked} files checked)`);
    return 0;
  }
  for (const f of findings.slice(0, MAX_PRINTED)) console.log(formatFinding(f));
  if (findings.length > MAX_PRINTED) console.log(`... ${findings.length - MAX_PRINTED} more finding(s) not shown`);
  console.log(`hygiene: FAILED (${findings.length} finding(s) in ${new Set(findings.map((f) => f.file)).size} file(s); ${checked} files checked)`);
  return 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
