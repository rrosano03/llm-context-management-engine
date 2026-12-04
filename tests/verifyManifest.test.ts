import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { sha256 } from '../eval/m3/manifest';
import { PINNED_MANIFEST_SHA256, checkManifest } from '../scripts/ci/verify-manifest';
import { makeTempDir, startProcess } from './helpers';

// Every negative case runs on a temporary copy of the files the verifier reads; the real repository is never modified.

const REPO_ROOT = resolve(import.meta.dirname, '..');
const MANIFEST = 'experiments/m3/manifest-v1.json';
const LOCK_UPDATES = 'experiments/m3/environment/lockfile-updates.json';
const CLI_TIMEOUT = { timeout: 90_000 };

/** Copy of what the verifier needs: frozen roots and files, the lockfile, and experiments/m3 without the local ledger. */
function workspace(): string {
  const dir = makeTempDir('verify-manifest-');
  for (const path of ['eval', 'src', 'scripts/eval.ts', 'scripts/smoke.ts', 'scripts/freezeProtocol.ts', 'package-lock.json']) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    cpSync(join(REPO_ROOT, path), join(dir, path), { recursive: true });
  }
  cpSync(join(REPO_ROOT, 'experiments/m3'), join(dir, 'experiments/m3'), { recursive: true, filter: (source) => !source.includes('/experiments/m3/ledger') });
  return dir;
}

const read = (dir: string, rel: string) => readFileSync(join(dir, rel), 'utf8');
const readJson = <T>(dir: string, rel: string) => JSON.parse(read(dir, rel)) as T;
const writeJson = (dir: string, rel: string, value: unknown) => writeFileSync(join(dir, rel), `${JSON.stringify(value, null, 2)}\n`);
const hashOf = (dir: string, rel: string) => sha256(readFileSync(join(dir, rel)));
const output = (result: ReturnType<typeof checkManifest>) => result.lines.join('\n');

/** Changes the live lockfile and returns the hashes before and after (the v1 archive is untouched). */
function changeLockfile(dir: string, suffix: string): { before: string; after: string } {
  const before = hashOf(dir, 'package-lock.json');
  appendFileSync(join(dir, 'package-lock.json'), suffix);
  return { before, after: hashOf(dir, 'package-lock.json') };
}

function logUpdate(dir: string, entries: { before: string; after: string }[]): void {
  writeJson(dir, LOCK_UPDATES, {
    v1LockSha256: readJson<{ v1LockSha256: string }>(dir, LOCK_UPDATES).v1LockSha256,
    updates: entries.map((e, i) => ({
      date: '2027-01-0' + (i + 1),
      reason: 'test update',
      packages: [{ name: 'example', from: '1.0.0', to: '1.0.1' }],
      auditBefore: 'none',
      auditAfter: 'none',
      lockSha256Before: e.before,
      lockSha256After: e.after,
    })),
  });
}

describe('verify-manifest: real repository', () => {
  it('passes every check (pinned manifest, 55 frozen files, lockfile policy, no hidden files, evidence)', () => {
    const result = checkManifest(REPO_ROOT);
    assert.deepEqual(result.problems, []);
    assert.equal(result.ok, true, output(result));
    assert.equal(result.lines.length, 5);
    assert.ok(result.lines.every((line) => line.startsWith('OK ')));
    assert.match(output(result), new RegExp(`OK ${MANIFEST}: 55 frozen files match \\(manifest sha256 ${PINNED_MANIFEST_SHA256}, pinned\\)`));
    assert.equal(hashOf(REPO_ROOT, MANIFEST), PINNED_MANIFEST_SHA256);
  });

  it('the CLI exits 0 and prints the OK lines', CLI_TIMEOUT, async () => {
    const run = await cli(REPO_ROOT);
    assert.equal(run.code, 0, run.stderr);
    assert.match(run.stdout, /55 frozen files match/);
    assert.equal(run.stderr, '');
  });
});

/** Runs the verifier as a script (like `npm run ci:manifest`) against `dir`, whose own copy of the script is used. */
async function cli(dir: string) {
  if (dir !== REPO_ROOT) {
    mkdirSync(join(dir, 'scripts/ci'), { recursive: true });
    cpSync(join(REPO_ROOT, 'scripts/ci/verify-manifest.ts'), join(dir, 'scripts/ci/verify-manifest.ts'));
    symlinkSync(join(REPO_ROOT, 'node_modules'), join(dir, 'node_modules'));
  }
  const tmp = makeTempDir('verify-manifest-tmp-');
  return startProcess(process.execPath, ['--import', 'tsx', join(dir, 'scripts/ci/verify-manifest.ts')], {
    cwd: dir,
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? tmp, TMPDIR: tmp, LLM_PROVIDER: 'mock', OPENAI_API_KEY: '' },
    input: '',
    timeoutMs: 60_000,
    label: 'verify-manifest CLI',
  }).result;
}

describe('verify-manifest: pin', () => {
  it('editing a frozen file and its manifest entry together still fails the pin', () => {
    const dir = workspace();
    appendFileSync(join(dir, 'src/config.ts'), '\n// tampered\n');
    const manifest = readJson<{ files: Record<string, string> }>(dir, MANIFEST);
    manifest.files['src/config.ts'] = hashOf(dir, 'src/config.ts');
    writeJson(dir, MANIFEST, manifest);

    const result = checkManifest(dir);
    assert.equal(result.ok, false);
    assert.deepEqual(result.problems, [`${MANIFEST}: sha256 differs from the pinned value`]);
    assert.match(output(result), /pinned {3}d02c0126/);
  });

  it('a result that recorded a different manifest hash fails', () => {
    const dir = workspace();
    const file = 'experiments/m3/results/M3.2/summary.json';
    writeFileSync(join(dir, file), read(dir, file).replace(PINNED_MANIFEST_SHA256, '0'.repeat(64)));
    const result = checkManifest(dir);
    assert.equal(result.ok, false);
    assert.ok(result.problems.includes('recorded manifest hash differs from the pinned value'));
    assert.match(output(result), /M3\.2\/summary\.json: manifestSha256 is 0{64}/);
  });

  it('the CLI exits 1 and reports on stderr', CLI_TIMEOUT, async () => {
    const dir = workspace();
    appendFileSync(join(dir, 'eval/runner.ts'), '\n// tampered\n');
    const run = await cli(dir);
    assert.equal(run.code, 1);
    assert.match(run.stderr, /FAIL experiments\/m3\/manifest-v1\.json: frozen files differ/);
    assert.match(run.stderr, /changed {2}eval\/runner\.ts/);
  });
});

describe('verify-manifest: frozen files', () => {
  it('a changed, an added and a removed frozen file are each reported', () => {
    const dir = workspace();
    appendFileSync(join(dir, 'eval/runner.ts'), '\n// changed\n');
    writeFileSync(join(dir, 'src/extra.ts'), 'export {};\n');
    rmSync(join(dir, 'scripts/smoke.ts'));
    const result = checkManifest(dir);
    assert.equal(result.ok, false);
    assert.match(output(result), /changed {2}eval\/runner\.ts/);
    assert.match(output(result), /added {4}src\/extra\.ts/);
    assert.match(output(result), /removed {2}scripts\/smoke\.ts/);
  });
});

describe('verify-manifest: hidden files under the frozen roots', () => {
  it('a dotfile under eval/ fails (the manifest walk skips it) and .DS_Store is ignored without git', () => {
    const dir = workspace();
    writeFileSync(join(dir, 'src/.DS_Store'), 'x');
    assert.equal(checkManifest(dir).ok, true);
    writeFileSync(join(dir, 'eval/.hidden.ts'), 'export {};\n');
    const result = checkManifest(dir);
    assert.equal(result.ok, false);
    assert.deepEqual(result.problems, ['hidden file not covered by manifest v1']);
    assert.match(output(result), /hidden {3}eval\/\.hidden\.ts/);
  });

  it('a hidden directory fails, and so does a dotfile that git would publish (git work tree)', () => {
    const dir = workspace();
    execFileSync('git', ['init', '-q', dir], { stdio: 'ignore', timeout: 30_000 });
    mkdirSync(join(dir, 'src/.cache'));
    writeFileSync(join(dir, 'src/.cache/x.ts'), 'export {};\n');
    writeFileSync(join(dir, 'eval/.env'), 'A=1\n');
    const result = checkManifest(dir);
    assert.equal(result.ok, false);
    assert.match(output(result), /hidden {3}src\/\.cache\/x\.ts/);
    assert.match(output(result), /hidden {3}eval\/\.env/);
  });
});

describe('verify-manifest: evidence checksums', () => {
  it('a changed evidence file fails', () => {
    const dir = workspace();
    appendFileSync(join(dir, 'experiments/m3/review/verdicts-A.json'), ' ');
    const result = checkManifest(dir);
    assert.equal(result.ok, false);
    assert.deepEqual(result.problems, ['evidence checksums do not match']);
    assert.match(output(result), /review\/verdicts-A\.json: sha256 differs/);
  });

  it('the English protocol is covered too', () => {
    const dir = workspace();
    appendFileSync(join(dir, 'experiments/m3/protocol-v1.en.md'), '\nedited\n');
    assert.match(output(checkManifest(dir)), /protocol-v1\.en\.md: sha256 differs/);
  });

  it('an unlisted file under results/ or review/ fails; .DS_Store is ignored', () => {
    const dir = workspace();
    writeFileSync(join(dir, 'experiments/m3/results/.DS_Store'), 'x');
    assert.equal(checkManifest(dir).ok, true);
    writeFileSync(join(dir, 'experiments/m3/results/M3.1/extra.csv'), 'a,b\n');
    writeFileSync(join(dir, 'experiments/m3/review/notes.md'), 'x\n');
    const result = checkManifest(dir);
    assert.equal(result.ok, false);
    assert.match(output(result), /results\/M3\.1\/extra\.csv: not listed/);
    assert.match(output(result), /review\/notes\.md: not listed/);
  });

  it('a listed file that disappeared fails', () => {
    const dir = workspace();
    rmSync(join(dir, 'experiments/m3/results/ledger.csv'));
    assert.match(output(checkManifest(dir)), /results\/ledger\.csv: listed but missing/);
  });
});

describe('verify-manifest: lockfile policy', () => {
  it('the archive equals the live lockfile at v1 (byte for byte)', () => {
    assert.equal(hashOf(REPO_ROOT, 'experiments/m3/environment/package-lock.v1.json'), hashOf(REPO_ROOT, 'package-lock.json'));
  });

  it('an unlogged change of package-lock.json fails and the frozen-file check does not also blame it', () => {
    const dir = workspace();
    changeLockfile(dir, '\n');
    const result = checkManifest(dir);
    assert.equal(result.ok, false);
    assert.deepEqual(result.problems, ['lockfile policy violated']);
    assert.match(output(result), /unlogged lockfile change/);
    assert.match(output(result), /no updates logged/);
  });

  it('a logged update with a valid chain passes', () => {
    const dir = workspace();
    const v1 = hashOf(dir, 'package-lock.json');
    const first = changeLockfile(dir, '\n');
    logUpdate(dir, [{ before: v1, after: first.after }]);
    const result = checkManifest(dir);
    assert.deepEqual(result.problems, []);
    assert.match(output(result), /equals the result of logged update 1 of 1/);
    assert.match(output(result), /55 frozen files match/);

    const second = changeLockfile(dir, '\n');
    logUpdate(dir, [{ before: v1, after: first.after }, { before: first.after, after: second.after }]);
    assert.deepEqual(checkManifest(dir).problems, []);
  });

  it('only the LAST logged update is accepted: the live lockfile at an earlier update fails', () => {
    const dir = workspace();
    const v1 = hashOf(dir, 'package-lock.json');
    const first = changeLockfile(dir, '\n');
    const second = changeLockfile(dir, '\n');
    logUpdate(dir, [{ before: v1, after: first.after }, { before: first.after, after: second.after }]);
    writeFileSync(join(dir, 'package-lock.json'), read(dir, 'package-lock.json').slice(0, -1)); // back to the first update
    assert.equal(hashOf(dir, 'package-lock.json'), first.after);
    const result = checkManifest(dir);
    assert.equal(result.ok, false);
    assert.match(output(result), /unlogged lockfile change/);
  });

  it('a broken chain fails even when the live lockfile matches the last entry', () => {
    const dir = workspace();
    const v1 = hashOf(dir, 'package-lock.json');
    const first = changeLockfile(dir, '\n');
    const second = changeLockfile(dir, '\n');
    logUpdate(dir, [{ before: v1, after: first.after }, { before: 'f'.repeat(64), after: second.after }]);
    const result = checkManifest(dir);
    assert.equal(result.ok, false);
    assert.match(output(result), /update 2 starts from f{64}, expected .* \(broken chain\)/);

    logUpdate(dir, [{ before: 'a'.repeat(64), after: second.after }]);
    assert.match(output(checkManifest(dir)), /update 1 starts from a{64}/);
  });

  it('a modified archive fails, whatever the live lockfile is', () => {
    const dir = workspace();
    appendFileSync(join(dir, 'experiments/m3/environment/package-lock.v1.json'), '\n');
    const result = checkManifest(dir);
    assert.equal(result.ok, false);
    assert.match(output(result), /package-lock\.v1\.json sha256 .* differs from the v1 lockfile hash .* \(the archive must never change\)/);
  });

  it('a log whose v1LockSha256 is not the manifest hash fails; a missing log fails', () => {
    const dir = workspace();
    writeJson(dir, LOCK_UPDATES, { v1LockSha256: '0'.repeat(64), updates: [] });
    assert.match(output(checkManifest(dir)), /v1LockSha256 does not equal the v1 lockfile hash/);
    rmSync(join(dir, LOCK_UPDATES));
    assert.match(output(checkManifest(dir)), /lockfile-updates\.json not found/);
    assert.equal(existsSync(join(dir, LOCK_UPDATES)), false);
  });
});
