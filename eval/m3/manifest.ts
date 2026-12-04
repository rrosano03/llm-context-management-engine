import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { PROTOCOL_VERSION } from './protocol';

/**
 * Freeze manifest of the experiment: SHA-256 of every file that can change what a paid run sends,
 * measures or reports. The paid runner recomputes it and refuses to run if any frozen file changed,
 * appeared or disappeared (a deliberate change requires a new protocol version).
 */

/** Directories frozen recursively (every regular file). */
const FROZEN_DIRS = ['eval', 'src'];
/** Excluded from the frozen directories: the interactive CLI/UI are not part of the experiment. */
const EXCLUDED = ['src/cli.ts', 'src/ui'];
const FROZEN_FILES = [
  'scripts/eval.ts',
  'scripts/smoke.ts',
  'scripts/freezeProtocol.ts',
  'package-lock.json',
  `experiments/m3/protocol-${PROTOCOL_VERSION}.json`,
  `experiments/m3/protocol-${PROTOCOL_VERSION}.md`,
];

export interface Manifest {
  protocolVersion: string;
  algorithm: 'sha256';
  frozenAt: string;
  files: Record<string, string>;
}

const toPosix = (path: string) => path.split(sep).join('/');

function walk(root: string, dir: string, out: string[]): void {
  const abs = join(root, dir);
  if (!existsSync(abs)) return;
  for (const name of readdirSync(abs).sort()) {
    const rel = toPosix(join(dir, name));
    if (EXCLUDED.some((e) => rel === e || rel.startsWith(`${e}/`))) continue;
    const st = statSync(join(root, rel));
    if (st.isDirectory()) walk(root, rel, out);
    else if (st.isFile() && !name.startsWith('.')) out.push(rel);
  }
}

/** Relative POSIX paths of every frozen file that currently exists, sorted. */
export function frozenFiles(root: string): string[] {
  const files: string[] = [];
  for (const dir of FROZEN_DIRS) walk(root, dir, files);
  for (const file of FROZEN_FILES) if (existsSync(join(root, file))) files.push(file);
  return [...new Set(files)].sort();
}

export const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');

export function computeManifest(root: string, frozenAt = new Date().toISOString()): Manifest {
  const files: Record<string, string> = {};
  for (const file of frozenFiles(root)) files[file] = sha256(readFileSync(join(root, file)));
  return { protocolVersion: PROTOCOL_VERSION, algorithm: 'sha256', frozenAt, files };
}

export interface ManifestDiff {
  changed: string[];
  added: string[];
  removed: string[];
}

export function diffManifests(frozen: Pick<Manifest, 'files'>, current: Pick<Manifest, 'files'>): ManifestDiff {
  const changed: string[] = [];
  const removed: string[] = [];
  for (const [file, hash] of Object.entries(frozen.files)) {
    if (!(file in current.files)) removed.push(file);
    else if (current.files[file] !== hash) changed.push(file);
  }
  const added = Object.keys(current.files).filter((f) => !(f in frozen.files));
  return { changed, added, removed };
}

export const isEmptyDiff = (d: ManifestDiff) => !d.changed.length && !d.added.length && !d.removed.length;

export class ManifestMismatchError extends Error {
  constructor(
    message: string,
    readonly diff?: ManifestDiff,
  ) {
    super(message);
    this.name = 'ManifestMismatchError';
  }
}

export function describeDiff(d: ManifestDiff): string {
  const parts = [
    ...d.changed.map((f) => `alterado: ${f}`),
    ...d.added.map((f) => `novo: ${f}`),
    ...d.removed.map((f) => `removido: ${f}`),
  ];
  return parts.join('; ');
}

/**
 * Recomputes the hashes and compares them with the frozen manifest. Returns the SHA-256 of the
 * manifest file (recorded in every result for traceability).
 */
export function verifyManifest(root: string, manifestPath: string): string {
  const abs = fromRoot(root, manifestPath);
  if (!existsSync(abs)) {
    throw new ManifestMismatchError(`Manifesto ${manifestPath} não encontrado: congele o protocolo (npm run protocol:freeze) antes de qualquer chamada paga.`);
  }
  const raw = readFileSync(abs);
  let frozen: Manifest;
  try {
    frozen = JSON.parse(raw.toString('utf8')) as Manifest;
  } catch {
    throw new ManifestMismatchError(`Manifesto ${manifestPath} ilegível.`);
  }
  if (frozen.protocolVersion !== PROTOCOL_VERSION || frozen.algorithm !== 'sha256' || !frozen.files) {
    throw new ManifestMismatchError(`Manifesto ${manifestPath} não corresponde ao protocolo ${PROTOCOL_VERSION}.`);
  }
  const diff = diffManifests(frozen, computeManifest(root));
  if (!isEmptyDiff(diff)) {
    throw new ManifestMismatchError(
      `Arquivos congelados do protocolo ${PROTOCOL_VERSION} mudaram (${describeDiff(diff)}). Execução paga recusada: uma correção metodológica exige um novo protocolo (protocol-v2) e um novo manifesto.`,
      diff,
    );
  }
  return sha256(raw);
}

/** Manifest path relative to the project root, for logs and results (never absolute). */
export const relativePath = (root: string, path: string) => toPosix(relative(root, path));

/** A path from the protocol (relative to the project root) or an absolute one (tests). */
export const fromRoot = (root: string, path: string) => (isAbsolute(path) ? path : join(root, path));
