import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ManifestMismatchError, computeManifest, sha256, verifyManifest } from '../../eval/m3/manifest';

/**
 * Read-only check of the frozen M3 experiment. It writes nothing, never calls a provider and prints only
 * project-relative paths and hashes. Exits 1 on any problem (2 is not used: every failure is a failed check).
 *
 *   a. the manifest itself is pinned (a constant below) and every result that recorded its hash agrees;
 *   b. the frozen files match the manifest (55 files; package-lock.json is governed by c.);
 *   c. lockfile policy: an immutable archive of the v1 lockfile plus an append-only log of later updates;
 *   d. no hidden file under the frozen roots (the manifest walk skips dotfiles, so they would go unnoticed);
 *   e. checksums of the published evidence (results, blind review, English protocol).
 *
 * `checkManifest` is the testable core and does not touch the process; the CLI entry runs only as the main script.
 * Run from the project root: npm run ci:manifest
 */

const MANIFEST = 'experiments/m3/manifest-v1.json';

/**
 * SHA-256 of experiments/m3/manifest-v1.json. The manifest cannot vouch for itself: editing a frozen file and its
 * manifest entry together would pass a plain manifest check, so the manifest's own hash is pinned here and in
 * every result that recorded it (manifestSha256). Changing it requires a new protocol version.
 */
export const PINNED_MANIFEST_SHA256 = 'd02c0126b0f4d6af1be800730f82673d54f55889160bb11d0006dff1a595c5a3';

const RECORDED_PIN_FILES = ['experiments/m3/results/M3.0/smoke.json', 'experiments/m3/results/M3.1/summary.json', 'experiments/m3/results/M3.2/summary.json', 'experiments/m3/results/M3.3/summary.json'];

const LOCKFILE = 'package-lock.json';
const LOCK_ARCHIVE = 'experiments/m3/environment/package-lock.v1.json';
const LOCK_UPDATES = 'experiments/m3/environment/lockfile-updates.json';

/**
 * Evidence checksums. experiments/m3/evidence-v1.sha256 was created on 2026-12-04, AFTER the M3 run of 2026-12-03,
 * so it attests the state of the evidence from that date onward, not at run time. It is plain `shasum -a 256`
 * output, so `shasum -a 256 -c experiments/m3/evidence-v1.sha256` works from the project root.
 */
const EVIDENCE = 'experiments/m3/evidence-v1.sha256';
const EVIDENCE_DIRS = ['experiments/m3/results', 'experiments/m3/review'];
const EVIDENCE_REQUIRED = ['experiments/m3/protocol-v1.en.md'];
const HIDDEN_ROOTS = ['eval', 'src'];

const GIT_TIMEOUT_MS = 30_000;
const HASH = /^[0-9a-f]{64}$/;

export interface ManifestCheck {
  ok: boolean;
  /** Lines to print, in order: `OK ...` for each passed check and `FAIL ...` / indented details for problems. */
  lines: string[];
  /** One entry per problem (the `FAIL` headlines), for tests and summaries. */
  problems: string[];
}

interface LockUpdate {
  date?: unknown;
  lockSha256Before?: unknown;
  lockSha256After?: unknown;
}

const isDotName = (name: string) => name.startsWith('.');
const isIgnoredName = (name: string) => name === '.DS_Store';
const sha256File = (root: string, rel: string) => sha256(readFileSync(join(root, rel)));

function insideGitWorkTree(root: string): boolean {
  try {
    return execFileSync('git', ['-C', root, 'rev-parse', '--is-inside-work-tree'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: GIT_TIMEOUT_MS }).trim() === 'true';
  } catch {
    return false;
  }
}

function walkFiles(root: string, dir: string, out: string[]): void {
  const abs = join(root, dir);
  if (!existsSync(abs)) return;
  for (const name of readdirSync(abs).sort()) {
    if (isIgnoredName(name)) continue;
    const rel = `${dir}/${name}`;
    if (statSync(join(root, rel)).isDirectory()) walkFiles(root, rel, out);
    else out.push(rel);
  }
}

/**
 * Files under `paths` that would be published: `git ls-files --cached --others --exclude-standard` inside a work
 * tree (the ignored ledger and local junk are not listed), a filesystem walk without .DS_Store otherwise.
 */
function listPublishable(root: string, paths: string[]): string[] {
  if (insideGitWorkTree(root)) {
    const raw = execFileSync('git', ['-C', root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...paths], { timeout: GIT_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 });
    return [...new Set(raw.toString('utf8').split('\0').filter(Boolean))].filter((f) => !f.split('/').some(isIgnoredName)).sort();
  }
  const out: string[] = [];
  for (const path of paths) {
    if (existsSync(join(root, path)) && statSync(join(root, path)).isFile()) out.push(path);
    else walkFiles(root, path, out);
  }
  return [...new Set(out)].sort();
}

function readJson(root: string, rel: string): { ok: true; value: unknown } | { ok: false; reason: string } {
  if (!existsSync(join(root, rel))) return { ok: false, reason: `${rel} not found` };
  try {
    return { ok: true, value: JSON.parse(readFileSync(join(root, rel), 'utf8')) };
  } catch {
    return { ok: false, reason: `${rel} is not valid JSON` };
  }
}

export function checkManifest(root: string): ManifestCheck {
  const lines: string[] = [];
  const problems: string[] = [];
  const fail = (headline: string, ...details: string[]) => {
    problems.push(headline);
    lines.push(`FAIL ${headline}`, ...details.map((d) => `  ${d}`));
  };

  // a. pin -----------------------------------------------------------------------------------------------------
  let manifestFiles: Record<string, string> | null = null;
  let manifestHash: string | null = null;
  if (!existsSync(join(root, MANIFEST))) {
    fail(`${MANIFEST}: not found (protocol v1 manifest is required)`);
  } else {
    manifestHash = sha256File(root, MANIFEST);
    const parsed = readJson(root, MANIFEST);
    if (parsed.ok && typeof parsed.value === 'object' && parsed.value !== null && 'files' in parsed.value) manifestFiles = (parsed.value as { files: Record<string, string> }).files;
  }
  if (manifestHash !== null && manifestHash !== PINNED_MANIFEST_SHA256) {
    fail(`${MANIFEST}: sha256 differs from the pinned value`, `pinned   ${PINNED_MANIFEST_SHA256}`, `current  ${manifestHash}`);
  }
  const recordedProblems: string[] = [];
  for (const file of RECORDED_PIN_FILES) {
    const parsed = readJson(root, file);
    if (!parsed.ok) {
      recordedProblems.push(`${file}: ${parsed.reason}`);
      continue;
    }
    const recorded = (parsed.value as { manifestSha256?: unknown } | null)?.manifestSha256;
    if (recorded !== PINNED_MANIFEST_SHA256) recordedProblems.push(`${file}: manifestSha256 is ${typeof recorded === 'string' ? recorded : '(missing)'}`);
  }
  if (recordedProblems.length) fail('recorded manifest hash differs from the pinned value', ...recordedProblems);
  else if (manifestHash === PINNED_MANIFEST_SHA256) {
    lines.push(`OK ${RECORDED_PIN_FILES.length} result files record the pinned manifest sha256 (${PINNED_MANIFEST_SHA256}).`);
  }

  // b. frozen files --------------------------------------------------------------------------------------------
  let frozenOk = true;
  let lockfileDiffers = false;
  try {
    verifyManifest(root, MANIFEST);
  } catch (error) {
    const diff = error instanceof ManifestMismatchError ? error.diff : undefined;
    if (diff && manifestFiles) {
      lockfileDiffers = diff.changed.includes(LOCKFILE); // judged by the lockfile policy (c.), not here
      const changed = diff.changed.filter((f) => f !== LOCKFILE);
      if (changed.length || diff.added.length || diff.removed.length) {
        frozenOk = false;
        const current = computeManifest(root).files;
        fail(
          `${MANIFEST}: frozen files differ from the manifest`,
          ...changed.map((f) => `changed  ${f} (frozen ${manifestFiles![f]}, current ${current[f]})`),
          ...diff.added.map((f) => `added    ${f} (current ${current[f]})`),
          ...diff.removed.map((f) => `removed  ${f} (frozen ${manifestFiles![f]})`),
        );
      }
    } else {
      frozenOk = false;
      fail(`${MANIFEST}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (frozenOk) {
    const count = Object.keys(computeManifest(root).files).length;
    const pinned = manifestHash === PINNED_MANIFEST_SHA256 ? ', pinned' : '';
    const note = lockfileDiffers ? `; ${LOCKFILE} is judged by the lockfile policy` : '';
    lines.push(`OK ${MANIFEST}: ${count} frozen files match (manifest sha256 ${manifestHash}${pinned})${note}.`);
  }

  // c. lockfile policy -----------------------------------------------------------------------------------------
  const v1Lock = manifestFiles?.[LOCKFILE];
  const lockProblems: string[] = [];
  let lockVerdict = '';
  if (!v1Lock) {
    lockProblems.push(`${MANIFEST} has no ${LOCKFILE} entry`);
  } else {
    if (!existsSync(join(root, LOCK_ARCHIVE))) lockProblems.push(`${LOCK_ARCHIVE} not found`);
    else if (sha256File(root, LOCK_ARCHIVE) !== v1Lock) lockProblems.push(`${LOCK_ARCHIVE} sha256 ${sha256File(root, LOCK_ARCHIVE)} differs from the v1 lockfile hash ${v1Lock} (the archive must never change)`);

    const log = readJson(root, LOCK_UPDATES);
    let updates: LockUpdate[] = [];
    if (!log.ok) lockProblems.push(log.reason);
    else {
      const value = log.value as { v1LockSha256?: unknown; updates?: unknown } | null;
      if (value?.v1LockSha256 !== v1Lock) lockProblems.push(`${LOCK_UPDATES}: v1LockSha256 does not equal the v1 lockfile hash ${v1Lock}`);
      if (!Array.isArray(value?.updates)) lockProblems.push(`${LOCK_UPDATES}: "updates" must be an array`);
      else updates = value.updates as LockUpdate[];
    }
    let expectedBefore: string = v1Lock;
    updates.forEach((update, index) => {
      const before = update?.lockSha256Before;
      const after = update?.lockSha256After;
      if (typeof before !== 'string' || typeof after !== 'string' || !HASH.test(before) || !HASH.test(after)) {
        lockProblems.push(`${LOCK_UPDATES}: update ${index + 1} needs 64-hex lockSha256Before and lockSha256After`);
        return;
      }
      if (before !== expectedBefore) lockProblems.push(`${LOCK_UPDATES}: update ${index + 1} starts from ${before}, expected ${expectedBefore} (broken chain)`);
      expectedBefore = after;
    });

    if (!existsSync(join(root, LOCKFILE))) lockProblems.push(`${LOCKFILE} not found`);
    else if (!lockProblems.length) {
      const live = sha256File(root, LOCKFILE);
      if (live === v1Lock) lockVerdict = `${LOCKFILE} equals the v1 lockfile`;
      else if (updates.length && live === expectedBefore) lockVerdict = `${LOCKFILE} equals the result of logged update ${updates.length} of ${updates.length}`;
      else lockProblems.push(`unlogged lockfile change: ${LOCKFILE} sha256 ${live} is neither the v1 hash ${v1Lock} nor the lockSha256After of the last entry in ${LOCK_UPDATES}${updates.length ? ` (${expectedBefore})` : ' (no updates logged)'}`);
    }
  }
  if (lockProblems.length) fail('lockfile policy violated', ...lockProblems);
  else lines.push(`OK ${lockVerdict}; archive ${LOCK_ARCHIVE} matches the manifest.`);

  // d. hidden files under the frozen roots ---------------------------------------------------------------------
  const hidden = listPublishable(root, HIDDEN_ROOTS).filter((f) => f.split('/').some(isDotName));
  if (hidden.length) fail('hidden file not covered by manifest v1', ...hidden.map((f) => `hidden   ${f}`));
  else lines.push(`OK no hidden files under ${HIDDEN_ROOTS.join(', ')}.`);

  // e. evidence checksums --------------------------------------------------------------------------------------
  const evidenceProblems: string[] = [];
  const listed = new Set<string>();
  if (!existsSync(join(root, EVIDENCE))) {
    evidenceProblems.push(`${EVIDENCE} not found`);
  } else {
    readFileSync(join(root, EVIDENCE), 'utf8')
      .split('\n')
      .forEach((line, index) => {
        if (!line.trim()) return;
        const match = /^([0-9a-f]{64}) [ *](.+)$/.exec(line);
        if (!match) {
          evidenceProblems.push(`${EVIDENCE}:${index + 1}: not in "<sha256>  <path>" format`);
          return;
        }
        const [, hash, rel] = match;
        if (isAbsolute(rel) || rel.split('/').includes('..')) {
          evidenceProblems.push(`${EVIDENCE}:${index + 1}: path outside the project (${rel})`);
          return;
        }
        listed.add(rel);
        if (!existsSync(join(root, rel)) || !statSync(join(root, rel)).isFile()) evidenceProblems.push(`${rel}: listed but missing`);
        else if (sha256File(root, rel) !== hash) evidenceProblems.push(`${rel}: sha256 differs from ${EVIDENCE}`);
      });
    for (const file of listPublishable(root, EVIDENCE_DIRS)) if (!listed.has(file)) evidenceProblems.push(`${file}: not listed in ${EVIDENCE}`);
    for (const file of EVIDENCE_REQUIRED) if (!listed.has(file)) evidenceProblems.push(`${file}: required but not listed in ${EVIDENCE}`);
  }
  if (evidenceProblems.length) fail('evidence checksums do not match', ...evidenceProblems);
  else lines.push(`OK ${EVIDENCE}: ${listed.size} evidence files match; no unlisted file under ${EVIDENCE_DIRS.join(', ')}.`);

  return { ok: problems.length === 0, lines, problems };
}

// Resolve symlinks on both sides (a temporary directory may be one, e.g. /var -> /private/var on macOS): a failed
// "am I the main script" test must never turn into a silent success.
if (process.argv[1] && realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))) {
  const result = checkManifest(join(import.meta.dirname, '..', '..'));
  for (const line of result.lines) (line.startsWith('OK ') ? console.log : console.error)(line);
  process.exit(result.ok ? 0 : 1);
}
