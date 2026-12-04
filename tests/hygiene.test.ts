import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  BINARY_ALLOW,
  checkEmbeddedImages,
  checkForbiddenPath,
  checkIdentity,
  checkLocalPaths,
  checkMarkdownLinks,
  checkSecrets,
  checkUnicode,
  collectAnchors,
  formatFinding,
  MAX_FILE_BYTES,
  NotAGitWorkTreeError,
  isInsideGitWorkTree,
  runChecks,
  shannonEntropy,
  slugify,
  UNICODE_ALLOW,
} from '../scripts/ci/check-hygiene';

// All data here is synthetic. Fake secrets and paths are assembled at run time so this file does not
// contain a literal that the hygiene checker itself would flag.

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = join(REPO_ROOT, 'scripts/ci/check-hygiene.ts');
const fakeKey = (prefix = 'sk-') => prefix + 'Z'.repeat(8) + 'y'.repeat(8) + 'X'.repeat(8);
const GIT_TIMEOUT_MS = 30_000;
const CLI_TIMEOUT_MS = 90_000;
const tempDirs: string[] = [];
after(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

/** Temporary git repository (nothing committed, like a fresh clone before its first commit). Files are untracked-but-not-ignored. */
function tempRepo(files: Record<string, string | Buffer>): string {
  const dir = mkdtempSync(join(tmpdir(), 'hygiene-test-'));
  tempDirs.push(dir);
  execFileSync('git', ['init', '-q', dir], { stdio: 'ignore', timeout: GIT_TIMEOUT_MS });
  execFileSync('git', ['-C', dir, 'config', 'user.name', 'Zed Fakeperson'], { stdio: 'ignore', timeout: GIT_TIMEOUT_MS });
  execFileSync('git', ['-C', dir, 'config', 'user.email', 'zed.fakeperson@mail.invalid'], { stdio: 'ignore', timeout: GIT_TIMEOUT_MS });
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), content);
  }
  return dir;
}

const messages = (r: ReturnType<typeof runChecks>) => r.findings.map(formatFinding);

describe('slugify / collectAnchors', () => {
  it('follows GitHub slug rules', () => {
    assert.equal(slugify('Hello, World!'), 'hello-world');
    assert.equal(slugify('Avaliação — Resultados (v2)'), 'avaliação--resultados-v2');
    assert.equal(slugify('snake_case stays'), 'snake_case-stays');
  });

  it('de-duplicates, strips inline markup, ignores code fences, accepts html ids', () => {
    const md = ['# Title', '## `code` and [link](x.md)', '## Same', '## Same', '```', '# not a heading', '```', '<a id="Manual"></a>', 'Setext', '======'].join('\n');
    const a = collectAnchors(md);
    for (const expected of ['title', 'code-and-link', 'same', 'same-1', 'manual', 'setext']) assert.ok(a.has(expected), expected);
    assert.ok(!a.has('not-a-heading'));
  });
});

describe('checkMarkdownLinks', () => {
  const versioned = ['README.md', 'docs/a.md', 'docs/b.md', 'src/x.ts'];
  const run = (readme: string, a = '# A\n\n## Section Two\n') =>
    checkMarkdownLinks(
      [
        { file: 'README.md', text: readme },
        { file: 'docs/a.md', text: a },
      ],
      versioned,
    ).map(formatFinding);

  it('accepts valid file, directory and anchor links and ignores external schemes', () => {
    const readme = [
      '[a](docs/a.md) [sec](docs/a.md#section-two) [dir](docs/) [code](src/x.ts#L10)',
      '[ext](https://example.invalid/x#y) [mail](mailto:a@b.invalid) [self](#top)',
      '# Top',
    ].join('\n');
    assert.deepEqual(run(readme), []);
  });

  it('reports missing files, missing anchors and escaping links with line:column', () => {
    const out = run('# T\n[x](docs/missing.md)\n[y](docs/a.md#nope)\n[z](../outside.md)\n[w](#absent)');
    assert.equal(out.length, 4);
    assert.match(out[0], /^\[markdown-link\] README\.md:2:\d+ broken link/);
    assert.match(out[1], /^\[markdown-link\] README\.md:3:\d+ broken anchor "#nope"/);
    assert.match(out[2], /escapes the repository/);
    assert.match(out[3], /^\[markdown-link\] README\.md:5:\d+ broken anchor "#absent"/);
  });

  it('ignores links inside code fences and inline code, and checks reference definitions', () => {
    const out = run('```\n[x](nope.md)\n```\n`[y](nope2.md)`\n[ref]: docs/gone.md');
    assert.equal(out.length, 1);
    assert.match(out[0], /README\.md:5:1 broken link "docs\/gone\.md"/);
  });

  it('treats a link to a file that is not in the versioned set as broken', () => {
    assert.equal(checkMarkdownLinks([{ file: 'README.md', text: '[l](private.md)' }], ['README.md']).length, 1);
  });
});

describe('checkUnicode', () => {
  it('flags bidi override, zero-width, TAG, soft hyphen and C0 controls with line:column and code point', () => {
    const cases: Array<[number, string]> = [
      [0x202e, 'U+202E'],
      [0x200b, 'U+200B'],
      [0xe0041, 'U+E0041'],
      [0x00ad, 'U+00AD'],
      [0xfeff, 'U+FEFF'],
      [0x0007, 'U+0007'],
      [0x034f, 'U+034F'],
      [0x115f, 'U+115F'],
      [0x1160, 'U+1160'],
      [0x3164, 'U+3164'],
      [0xffa0, 'U+FFA0'],
      [0x2800, 'U+2800'],
      [0x2028, 'U+2028'],
      [0x2029, 'U+2029'],
      [0x00a0, 'U+00A0'],
    ];
    for (const [cp, label] of cases) {
      const out = checkUnicode('f.txt', `ok\nab${String.fromCodePoint(cp)}cd\n`);
      assert.equal(out.length, 1, label);
      assert.equal(out[0].line, 2);
      assert.equal(out[0].column, 3);
      assert.ok(out[0].message.includes(label), label);
    }
  });

  it('has no Unicode allow-list entries: U+034F and U+3164 are flagged in every file', () => {
    assert.deepEqual(Object.keys(UNICODE_ALLOW), []);
    const text = `a${String.fromCodePoint(0x034f)}b`;
    assert.equal(checkUnicode('tests/terminal.test.ts', text).length, 1);
    assert.equal(checkUnicode('src/other.ts', text).length, 1);
    assert.equal(checkUnicode('tests/terminal.test.ts', `a${String.fromCodePoint(0x3164)}b`).length, 1);
  });

  it('allows newline, tab, CR and ordinary accented/emoji text', () => {
    assert.deepEqual(checkUnicode('f.txt', 'a\tb\r\nconteúdo — ação ✓ 🙂\n'), []);
  });
});

describe('checkForbiddenPath', () => {
  const bad = [
    '.env',
    '.env.local',
    'a/b.db',
    'x.sqlite',
    'x.sqlite3',
    'x.sqlite-wal',
    'ledger-wal',
    'ledger-shm',
    'x-journal',
    'run.log',
    'k.pem',
    'k.key',
    '.npmrc',
    '.envrc',
    'node_modules/pkg/index.js',
    'coverage/lcov.info',
    'data/chat.db',
    'tests/data/x.json',
    'experiments/m3/ledger/ledger.sqlite',
    'private-audit-records/M1.md',
    'notes.private.md',
    'dump.dump',
    'a.sql.gz',
    'a.tmp',
    'a.swp',
    'backup~',
    '.DS_Store',
    'sub/.DS_Store',
    'Thumbs.db',
    '.idea/workspace.xml',
    '.vscode/settings.json',
    '.env-local',
    '.env_local',
    'prod.env',
    'config/staging.env',
    'id_rsa',
    'id_rsa.pub',
    'id_ed25519',
    'keys/id_ed25519_work',
    'cert.p12',
    'cert.pfx',
    'credentials.json',
    'credentials-prod.json',
    'service-account.json',
    'service-account-ci.json',
    '.mcp.json',
    '.claude/worktrees/x/a.ts',
    '.claude/settings.json',
    'CLAUDE.local.md',
    'dist/index.js',
    'build/out.js',
    '.cache/x',
    'tsconfig.tsbuildinfo',
    'Screenshot 2026-12-04 at 10.00.00.png',
    'docs/Screenshot-notes.md',
    'Screen Shot 2026-12-04.jpg',
    'Captura de Tela 2026-12-04 as 10.00.00.png',
    'Captura de ecr' + String.fromCodePoint(0x00e3) + ' 2026-12-04.png',
    'Captura de ecra' + String.fromCodePoint(0x0303) + ' 2026-12-04.png',
    'docs/diagram.svg',
    'a.png',
    'a.JPG',
    'a.jpeg',
    'a.gif',
    'a.webp',
    'a.heic',
    'a.heif',
    'a.bmp',
    'a.tiff',
    'favicon.ico',
  ];
  for (const p of bad) {
    it(`rejects ${p}`, () => assert.ok(checkForbiddenPath(p).length > 0, p));
  }
  for (const ok of ['.env.example', '.claude-notes.md', 'docs/build-system.md', 'src/distance.ts', 'README.md', 'src/db/index.ts', 'experiments/m3/results/ledger.csv', 'tests/fixtures/ledgerWorker.ts', '.gitignore']) {
    it(`accepts ${ok}`, () => assert.deepEqual(checkForbiddenPath(ok), []));
  }
  it('has no image or binary allow-list entries (the repository has no images)', () => {
    assert.deepEqual(BINARY_ALLOW, []);
  });
  it('rejects invisible characters in a file name', () => {
    assert.equal(checkForbiddenPath(`a${String.fromCodePoint(0x202e)}b.md`).length, 1);
  });
});

describe('checkSecrets', () => {
  it('detects OpenAI-like, project, AWS, GitHub tokens, private key blocks and bearer tokens without echoing them', () => {
    const samples: Record<string, string> = {
      'sk-': `key=${fakeKey()}`,
      'sk-proj-': `key=${fakeKey('sk-proj-')}`,
      aws: `id=AKIA${'Q'.repeat(16)}`,
      ghp: `t=ghp_${'a'.repeat(36)}`,
      gho: `t=gho_${'b'.repeat(36)}`,
      pat: `t=github_pat_${'c'.repeat(30)}`,
      pem: `-----BEGIN ${'RSA '}PRIVATE KEY-----`,
      bearer: `Authorization: Bearer ${'t'.repeat(10)}${'0'.repeat(14)}`,
    };
    for (const [name, text] of Object.entries(samples)) {
      const out = checkSecrets('src/a.ts', `line1\n${text}\n`);
      assert.ok(out.length >= 1, name);
      assert.equal(out[0].line, 2, name);
      for (const f of out) assert.ok(!formatFinding(f).includes(text.split('=').pop() as string) || name === 'pem', name);
    }
  });

  it('detects JWT, URL credentials, token query parameters, stripe, google, slack and generic assignments', () => {
    const b64 = (c: string, n = 12) => c.repeat(n);
    const samples: Record<string, string> = {
      jwt: `t=ey${'J'}${b64('h')}.ey${'J'}${b64('p')}.${b64('s')}`,
      'url credentials': `url=postgres://admin:${b64('p', 10)}@db.example.invalid/x`,
      'query token': `GET /x?${'access'}_token=${b64('a', 20)}`,
      'query api_key': `GET /x?a=1&${'api'}_key=${b64('b', 20)}`,
      'query token short name': `https://h.invalid/p?${'tok'}en=${b64('c', 20)}`,
      'stripe sk': `k=${'sk'}_live_${b64('d', 20)}`,
      'stripe rk': `k=${'rk'}_live_${b64('e', 20)}`,
      google: `k=${'AI'}za${b64('f', 35)}`,
      slack: `t=${'xo'}xb-${b64('1', 12)}-${b64('g', 12)}`,
      'generic KEY': `export ${'MY_API_'}${'KEY'}="aB3dE5gH7jK9mN1pQ3sT5vX7zC9bF2"`,
      'generic secret json': `{"client${'_sec'}ret": "Zq8Wx3Lm5Pv7Rt9Yb2Nc4Hd6Jf1Ka0S"}`,
      'generic password': `${'pass'}word = 'Xk29fLq0Zr71MbT83vWc5HsN4yDa'`,
      'generic token camel': `const authT${'oken'} = "Qa7Zs2Wx9Ed4Rf6Tg1Yh3Uj5Ik8Ol0P";`,
    };
    for (const [name, text] of Object.entries(samples)) {
      const out = checkSecrets('src/a.ts', `line1\n${text}\n`);
      assert.ok(out.length >= 1, name);
      assert.equal(out[0].line, 2, name);
      for (const f of out) {
        assert.equal(f.category, 'secret', name);
        assert.match(f.message, /value not shown/, name);
      }
    }
  });

  it('generic rule stays conservative: short, low-entropy, non-secret names, placeholders, checksums and file-name keys', () => {
    const clean = [
      'const apiKey = process.env.OPENAI_API_KEY;',
      'const token = "short-token-123";',
      'password = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"', // low entropy
      'const secretName = "thisIsJustALongIdentifierName";', // no digit
      'const hash = "' + 'ab12'.repeat(16) + '";', // not a secret-like name
      '"src/context/estimateTokens.ts": "' + 'ab12cd34'.repeat(8) + '"', // path key holding a checksum
      'KEY=<your-key-here>',
      'https://${USER}:${PASS}@host.invalid/',
      'https://example.invalid/page?token=${TOKEN}&x=1',
      'https://example.invalid/page?token=abc',
      'keyboard = "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG"',
      'eyJhbGciOiJIUzI1NiJ9 is only a header',
    ].join('\n');
    assert.deepEqual(checkSecrets('src/a.ts', clean), []);
    assert.ok(shannonEntropy('aaaa') < 0.1);
    assert.ok(shannonEntropy('aB3dE5gH7jK9mN1pQ3sT5vX7zC9bF2') > 3.5);
  });

  it('allow-list also covers the canary value of costGuard and nothing else in that file', () => {
    const canary = 'CONTEUDO-PRIVADO-DA-MENSAGEM-' + '42';
    assert.deepEqual(checkSecrets('tests/costGuard.test.ts', `const secretContent = '${canary}';`), []);
    assert.equal(checkSecrets('tests/other.test.ts', `const secretContent = '${canary}';`).length, 1);
    assert.equal(checkSecrets('tests/costGuard.test.ts', `const secretContent = '${canary}X9';`).length, 1);
  });

  it('does not flag short fakes, template placeholders or words ending in "sk-"', () => {
    const text = ['sk-test-fake', 'Bearer ${TOKEN}', 'Bearer abc', 'risk-assessment-for-the-whole-system-design', 'task-' + 'x'.repeat(30)].join('\n');
    assert.deepEqual(checkSecrets('src/a.ts', text), []);
  });

  it('allow-list is exact and bound to one file', () => {
    const allowed = 'sk-test-m3-fake-key-' + '0123456789abcdef';
    assert.deepEqual(checkSecrets('tests/m3.test.ts', `const K = '${allowed}';`), []);
    assert.equal(checkSecrets('src/other.ts', `const K = '${allowed}';`).length, 1);
    assert.equal(checkSecrets('tests/m3.test.ts', `const K = '${fakeKey()}';`).length, 1);
  });
});

describe('checkLocalPaths', () => {
  const mac = '/Users' + '/someone/project/x.db';
  const linux = '/home' + '/someone/x';
  const win = 'C:\\' + 'Users\\someone\\x';
  it('flags macOS, linux and windows user paths without echoing them', () => {
    for (const p of [mac, linux, win]) {
      const out = checkLocalPaths('docs/a.md', `see ${p}`);
      assert.equal(out.length, 1, p);
      assert.ok(!formatFinding(out[0]).includes('someone'));
    }
  });
  it('allow-list covers only the redaction fixture file and its exact strings', () => {
    const fixture = `erro em ${'/Users' + '/alguem/'}x.db e ${'/home' + '/u/'}k`;
    assert.deepEqual(checkLocalPaths('tests/m3.test.ts', fixture), []);
    assert.equal(checkLocalPaths('tests/other.test.ts', fixture).length, 2);
    assert.equal(checkLocalPaths('tests/m3.test.ts', `em ${mac}`).length, 1);
  });
  it('flags home paths without a trailing slash, per-user temp dirs and agent scratch paths', () => {
    const cases: Record<string, string> = {
      'mac bare': `cwd is ${'/Users' + '/someone'}`,
      'mac quoted': `cwd="${'/Users' + '/someone'}"`,
      'linux bare': `HOME=${'/home' + '/someone'}\n`,
      'private var folders': `tmp ${'/private/var' + '/folders/zz/abc123/T/x'}`,
      'var folders': `tmp ${'/var' + '/folders/zz/abc123/T/x'}`,
      'claude tmp': `see ${'/tmp' + '/claude-501/x'}`,
      'private claude tmp': `see ${'/private/tmp' + '/claude-501/x'}`,
    };
    for (const [name, text] of Object.entries(cases)) {
      const out = checkLocalPaths('docs/a.md', text);
      assert.equal(out.length, 1, name);
      assert.equal(out[0].category, 'local-path', name);
      assert.ok(!formatFinding(out[0]).includes('someone'), name);
    }
  });
  it('does not flag placeholder names, relative lookalikes or the slash form twice', () => {
    for (const text of ['/Users' + '/<name>', '/home' + '/$USER and /home' + '/{user}', 'src/Users/list.ts', 'src/home/x', 'docs/tmp/claude-notes.md', 'my/var/folders/x']) {
      assert.deepEqual(checkLocalPaths('docs/a.md', text), [], text);
    }
    assert.equal(checkLocalPaths('docs/a.md', '/Users' + '/someone/x').length, 1);
  });
  it('does not flag relative paths or generic mentions', () => {
    assert.deepEqual(checkLocalPaths('a.md', 'edit src/users/list.ts, see ~/notes and /etc/hosts'), []);
  });
});

describe('checkIdentity', () => {
  const identity = { emails: ['zed.fakeperson@mail.invalid'], names: ['zed fakeperson'] };
  it('flags real-looking e-mails and the git identity, but not placeholder domains', () => {
    assert.equal(checkIdentity('a.md', 'contact: someone' + '@company.io', { emails: [], names: [] }).length, 1);
    assert.deepEqual(checkIdentity('a.md', 'noreply@anthropic.com me@example.com x@y.invalid', { emails: [], names: [] }), []);
    assert.equal(checkIdentity('a.md', 'by Zed Fakeperson, 2026', identity).length, 1);
    const both = checkIdentity('a.md', 'zed.fakeperson@mail.invalid', identity);
    assert.equal(both.length, 1);
    assert.ok(!formatFinding(both[0]).toLowerCase().includes('fakeperson'));
  });
});

describe('checkEmbeddedImages', () => {
  const marker = 'data:' + 'image/';
  it('flags inline base64 images in Markdown and HTML without echoing them', () => {
    const payload = 'iVBORw0KGgo' + 'A'.repeat(40);
    for (const text of [`![x](${marker}png;base64,${payload})`, `<img src="${marker}jpeg;base64,${payload}">`, `${marker}svg+xml;charset=utf-8;base64,${payload}`]) {
      const out = checkEmbeddedImages('README.md', `a\n${text}\n`);
      assert.equal(out.length, 1, text);
      assert.equal(out[0].category, 'embedded-image');
      assert.equal(out[0].line, 2);
      assert.ok(!formatFinding(out[0]).includes('iVBOR'));
    }
  });
  it('ignores the notation without a payload and non-image data URIs', () => {
    assert.deepEqual(checkEmbeddedImages('a.md', `the ${marker}...;base64,... notation, and data:text/plain;base64,QUJD`), []);
  });
});

describe('binary, UTF-16 and symlink handling in runChecks', () => {
  const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52]);
  it('reports image content hidden behind a text-like name and any other binary file', () => {
    const dir = tempRepo({ 'notes.txt': pngHeader, 'blob.dat': Buffer.from([1, 2, 0, 3, 4, 0, 5]) });
    const out = messages(runChecks(dir));
    assert.equal(out.length, 2, out.join('\n'));
    assert.ok(out.some((m) => /notes\.txt .*binary PNG image content/.test(m)), out.join('\n'));
    assert.ok(out.some((m) => /blob\.dat .*binary file \(7 bytes\)/.test(m)), out.join('\n'));
  });
  it('reports screenshots and image extensions as findings of the repository run', () => {
    const dir = tempRepo({ 'Screenshot 2026-12-04.png': pngHeader, 'docs/chart.svg': '<svg/>\n' });
    const joined = messages(runChecks(dir)).join('\n');
    assert.match(joined, /\[forbidden-file\] Screenshot 2026-12-04\.png screenshot-style file name/);
    assert.match(joined, /\[forbidden-file\] docs\/chart\.svg image file/);
  });
  it('reports UTF-16 files (instead of skipping them) and still scans the decoded text', () => {
    const body = `key=${fakeKey()}\n`;
    const bom = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(body, 'utf16le')]);
    const noBom = Buffer.from(body, 'utf16le');
    const be = Buffer.from(noBom).swap16();
    const dir = tempRepo({ 'a.txt': bom, 'b.txt': noBom, 'c.txt': be });
    const out = messages(runChecks(dir));
    for (const f of ['a.txt', 'b.txt', 'c.txt']) {
      assert.ok(out.some((m) => m.startsWith(`[forbidden-file] ${f} UTF-16`)), `${f} reported: ${out.join('\n')}`);
      assert.ok(out.some((m) => m.startsWith(`[secret] ${f}:1:`)), `${f} scanned: ${out.join('\n')}`);
    }
  });
  it('reports symbolic links in the versioned set', () => {
    const dir = tempRepo({ 'real.md': '# Real\n' });
    symlinkSync('real.md', join(dir, 'alias.md'));
    symlinkSync('/nonexistent-target', join(dir, 'dangling'));
    const out = messages(runChecks(dir));
    assert.ok(out.some((m) => m.startsWith('[symlink] alias.md ')), out.join('\n'));
    assert.ok(out.some((m) => m.startsWith('[symlink] dangling ')), out.join('\n'));
    assert.ok(!out.some((m) => m.includes('real.md')));
  });
  it('flags every new text detector through runChecks and prints no values', () => {
    const dir = tempRepo({
      'docs/data.md': `![x](${'data:' + 'image/'}png;base64,${'iVBORw0KGgo' + 'A'.repeat(30)})\n`,
      'docs/paths.md': `see ${'/private/var' + '/folders/zz/q/T/'} and ${'/Users' + '/someone'}\n`,
      'src/k.ts': `const clientSec${'ret'} = 'Zq8Wx3Lm5Pv7Rt9Yb2Nc4Hd6Jf1Ka0S';\n`,
      'src/u.txt': `a${String.fromCodePoint(0x3164)}b\n`,
    });
    const joined = messages(runChecks(dir)).join('\n');
    for (const cat of ['embedded-image', 'local-path', 'secret', 'unicode']) assert.ok(joined.includes(`[${cat}]`), cat);
    assert.ok(!joined.includes('Zq8W') && !joined.includes('someone') && !joined.includes('iVBOR'));
  });
});

describe('runChecks on a temporary git repository', () => {
  it('passes on a clean repository (untracked files count as versioned) and ignores gitignored files', () => {
    const dir = tempRepo({
      '.gitignore': 'secret.log\n',
      'README.md': '# Title\n\nSee [guide](docs/guide.md#usage).\n',
      'docs/guide.md': '## Usage\n',
      'secret.log': `${fakeKey()}\n`,
    });
    const report = runChecks(dir);
    assert.deepEqual(messages(report), []);
    assert.equal(report.checked, 3);
  });

  it('reports every category with deterministic relative paths', () => {
    const dir = tempRepo({
      'README.md': '[x](nope.md)\n',
      'src/a.ts': `const k = '${fakeKey()}'; // /home${'/someone/'}x\n`,
      'src/b.txt': `hid${String.fromCodePoint(0x200b)}den\n`,
      'notes.private.md': 'x\n',
      'docs/id.md': 'by Zed Fakeperson\n',
      'big.txt': Buffer.alloc(MAX_FILE_BYTES + 1, 97),
    });
    const first = messages(runChecks(dir));
    const second = messages(runChecks(dir));
    assert.deepEqual(first, second);
    const joined = first.join('\n');
    for (const cat of ['markdown-link', 'secret', 'local-path', 'unicode', 'forbidden-file', 'identity', 'large-file']) {
      assert.ok(joined.includes(`[${cat}]`), cat);
    }
    assert.ok(!joined.includes(dir), 'no absolute paths in output');
    assert.ok(!joined.includes('someone'));
    assert.ok(!joined.includes('ZZZZZZZZ'));
  });

  it('CLI exits 0 when clean, 1 on findings, 2 outside a git work tree', () => {
    const run = (dir: string) => spawnSync(process.execPath, ['--import', 'tsx', SCRIPT, dir], { cwd: REPO_ROOT, encoding: 'utf8', timeout: CLI_TIMEOUT_MS });
    const clean = run(tempRepo({ 'README.md': '# Ok\n' }));
    assert.equal(clean.status, 0, clean.stdout + clean.stderr);
    assert.match(clean.stdout, /hygiene: OK \(1 files checked\)/);

    const dirty = run(tempRepo({ '.env': 'A=1\n' }));
    assert.equal(dirty.status, 1);
    assert.match(dirty.stdout, /\[forbidden-file\] \.env /);

    const outside = mkdtempSync(join(tmpdir(), 'hygiene-nogit-'));
    tempDirs.push(outside);
    const nogit = run(outside);
    assert.equal(nogit.status, 2);
    assert.match(nogit.stderr, /hygiene: .*git/);
  });

  it('runChecks throws a typed error (not a raw git failure) outside a git work tree', () => {
    const outside = mkdtempSync(join(tmpdir(), 'hygiene-nogit-'));
    tempDirs.push(outside);
    writeFileSync(join(outside, 'README.md'), '# Copy without .git\n');
    assert.equal(isInsideGitWorkTree(outside), false);
    assert.throws(() => runChecks(outside), (error: unknown) => error instanceof NotAGitWorkTreeError && /must run inside a git clone/.test(error.message));
    assert.equal(isInsideGitWorkTree(tempRepo({ 'README.md': '# Ok\n' })), true);
  });
});

describe('real repository', () => {
  it('has no hygiene findings (full check inside a git clone; a typed error in a copy without .git)', () => {
    if (isInsideGitWorkTree(REPO_ROOT)) {
      const report = runChecks(REPO_ROOT);
      assert.deepEqual(messages(report), []);
      assert.ok(report.checked > 50);
    } else {
      // "Download ZIP" copy: the checker lists publication candidates with git, so it refuses with a clear error.
      assert.throws(() => runChecks(REPO_ROOT), NotAGitWorkTreeError);
    }
  });
});
