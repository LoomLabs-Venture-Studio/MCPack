/**
 * The release rehearsal (22-2): `scripts/release-check.mjs` passes packages
 * and a repository that are ready, and fails on each thing it names. Each
 * case runs the script in its own process on small made-up packages, with
 * `--static`: the install and run checks need the npm registry and run in
 * `.github/workflows/release-check.yml`.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SCRIPT = join(ROOT, 'scripts', 'release-check.mjs');

// Each case packs tarballs and starts Node: room for a slow runner.
vi.setConfig({ testTimeout: 30_000 });

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mcpack-release-check-test-'));
  dirs.push(dir);
  return dir;
}
function write(root: string, files: Record<string, string>): void {
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), content);
  }
}

// ─── Made-up packages that pass ──────────────────────────────────────────────

type Pkg = Record<string, any>;
interface Fixture {
  pkg: Pkg;
  files: Record<string, string>;
}
type Key = 'core' | 'oidc' | 'embeddings';

const entry = (at: string): Pkg => ({ types: `./dist/${at}.d.ts`, import: `./dist/${at}.js` });
const module_ = (at: string): Record<string, string> => ({ [`dist/${at}.js`]: 'export {};\n', [`dist/${at}.d.ts`]: 'export {};\n' });

function fixtures(version = '2.0.0'): Record<Key, Fixture> {
  const common = (name: string, v: string): Pkg => ({
    name,
    version: v,
    type: 'module',
    main: 'dist/index.js',
    types: 'dist/index.d.ts',
    exports: { '.': entry('index') },
    engines: { node: '>=22.13.0' },
    license: 'MIT',
    repository: { type: 'git', url: 'git+https://github.com/LoomLabs-Venture-Studio/MCPack.git' },
  });
  const base = { 'README.md': '# A package\n', LICENSE: 'MIT\n', ...module_('index') };
  return {
    core: {
      pkg: {
        ...common('@llvs/mcpack', version),
        exports: { '.': entry('index'), './conformance': entry('conformance/index') },
        bin: { 'mcpack-approve': 'dist/bin/mcpack-approve.js', mcpack: 'dist/bin/mcpack.js' },
        peerDependencies: {
          '@modelcontextprotocol/client': '^2.4.0',
          '@modelcontextprotocol/node': '^2.1.2',
          '@modelcontextprotocol/server': '^2.4.0',
        },
        peerDependenciesMeta: { '@modelcontextprotocol/client': { optional: true }, '@modelcontextprotocol/node': { optional: true } },
      },
      files: { ...base, ...module_('conformance/index'), ...module_('bin/mcpack'), ...module_('bin/mcpack-approve') },
    },
    oidc: {
      pkg: { ...common('@llvs/mcpack-oidc', version), peerDependencies: { '@modelcontextprotocol/server': '^2.4.0' } },
      files: { ...base },
    },
    embeddings: {
      pkg: {
        ...common('@llvs/mcpack-embeddings', '1.2.0'),
        engines: { node: '>=18.0.0' },
        peerDependencies: { '@llvs/mcpack': '^1.1.0 || ^2.0.0' },
        dependencies: { '@huggingface/transformers': '^4.0.0' },
      },
      files: { ...base },
    },
  };
}

/** A repository that is ready to release 2.0.0. */
const REPO: Record<string, string> = {
  'mkdocs.yml': 'site_url: https://example.github.io/MCPack/\n',
  'README.md': '# MCPack\n\nA compaction in progress finishes first.\n',
  'CHANGELOG.md': [
    '## [Unreleased]',
    '',
    '## [2.0.0] - 2027-01-15',
    '',
    'Breaking changes on unreleased `main` are listed elsewhere.',
    '',
    '[Unreleased]: https://example.com/compare/v2.0.0...HEAD',
    '[2.0.0]: https://example.com/releases/tag/v2.0.0',
    '',
  ].join('\n'),
  'SECURITY.md': '| Version | Fixes until |\n|---|---|\n| 2.x | current |\n| 1.1.x | 2027-07-15 |\n',
  'docs/journal.md': 'A write in progress is dropped.\n',
};

interface Run {
  status: number | null;
  out: string;
  failed: string[];
}

/** One made-up package as a `.tgz` file under `root`. */
function packTo(root: string, key: string, fixture: Fixture, name = `${key}.tgz`): string {
  const at = join(root, key, 'package');
  write(at, { ...fixture.files, 'package.json': JSON.stringify(fixture.pkg, null, 2) });
  const tarball = join(root, name);
  expect(spawnSync('tar', ['-czf', tarball, '-C', join(root, key), 'package']).status).toBe(0);
  return tarball;
}

/** Pack the fixtures as `.tgz` files and run the script on them. */
function runCheck(packages: Record<Key, Fixture>, repo: Record<string, string> = REPO, extra: string[] = []): Run {
  const root = tempDir();
  const args: string[] = [];
  for (const [key, fixture] of Object.entries(packages)) args.push(`--${key}`, packTo(root, key, fixture));
  write(join(root, 'repo'), repo);
  const run = spawnSync(process.execPath, [SCRIPT, ...args, '--static', '--repo', join(root, 'repo'), ...extra], { encoding: 'utf8' });
  const out = `${run.stdout}${run.stderr}`;
  return { status: run.status, out, failed: out.split('\n').filter((line) => line.startsWith('FAIL')) };
}

const RELEASE = ['--release', '2.0.0'];

function expectOneFailure(run: Run, text: string): void {
  expect(run.failed, run.out).toHaveLength(1);
  expect(run.failed[0]).toContain(text);
  expect(run.status).toBe(1);
}

describe('release-check: the packed packages', () => {
  it('passes packages that are as expected, in release mode too', () => {
    const run = runCheck(fixtures(), REPO, RELEASE);
    expect(run.failed, run.out).toEqual([]);
    expect(run.status).toBe(0);
  });

  const cases: [string, (f: Record<Key, Fixture>) => void, string][] = [
    ['a source file is packed', (f) => (f.core.files['dist/index.ts'] = 'x'), 'only dist, README.md, LICENSE and package.json are packed'],
    ['LICENSE is missing', (f) => delete f.oidc.files['LICENSE'], '@llvs/mcpack-oidc: LICENSE is packed'],
    ['a .js has no types', (f) => (f.core.files['dist/extra.js'] = 'x'), 'every .js has its .d.ts'],
    ['an export is dropped', (f) => delete f.core.pkg.exports['./conformance'], 'exports are ., ./conformance'],
    ['an export points at nothing', (f) => (f.oidc.pkg.exports['.'].import = './dist/gone.js'), 'export "." points at packed files'],
    ['a command is dropped', (f) => delete f.core.pkg.bin.mcpack, '@llvs/mcpack: commands'],
    ['a peer range moves', (f) => (f.core.pkg.peerDependencies['@modelcontextprotocol/server'] = '^2.5.0'), 'peer @modelcontextprotocol/server is ^2.4.0'],
    ['an optional peer becomes required', (f) => delete f.core.pkg.peerDependenciesMeta['@modelcontextprotocol/client'], 'peer @modelcontextprotocol/client is optional'],
    ['core gets a runtime dependency', (f) => (f.core.pkg.dependencies = { zod: '^4.0.0' }), 'runtime dependencies are none'],
    ['an install script appears', (f) => (f.core.pkg.scripts = { postinstall: 'node x.js' }), 'no install script'],
    ['the Node floor moves', (f) => (f.oidc.pkg.engines.node = '>=24'), 'engines.node is >=22.13.0'],
    ['an undeclared package is imported', (f) => (f.core.files['dist/index.js'] = "import { z } from 'zod';\n"), 'imports only what it declares'],
    ['an undeclared package is imported lazily', (f) => (f.core.files['dist/index.js'] = "export const a = () => import('left-pad');\n"), 'imports only what it declares'],
    ['an optional peer is imported statically', (f) => (f.core.files['dist/index.js'] = "import { Client } from '@modelcontextprotocol/client';\n"), 'imports only what it declares'],
    ['a local path is packed', (f) => (f.core.files['dist/index.js.map'] = JSON.stringify({ sources: [['', 'Users', 'someone', 'x.ts'].join('/')] })), 'a local path'],
    ['source text is packed in a map', (f) => (f.oidc.files['dist/index.js.map'] = '{"sourcesContent":["x"]}'), 'sourcesContent'],
    ['a token is packed', (f) => (f.oidc.files['dist/index.js'] = `export const t = 'npm_${'a'.repeat(36)}';\n`), 'an npm token'],
    ['a test file is packed', (f) => Object.assign(f.core.files, module_('a.test')), 'a test file'],
    ['the README is empty', (f) => (f.core.files['README.md'] = '\n'), 'README.md is not empty'],
    ['the LICENSE is empty', (f) => (f.core.files['LICENSE'] = ''), 'LICENSE is not empty'],
    ['the README has a relative link', (f) => (f.oidc.files['README.md'] = '[docs](docs/a.md)\n'), 'has no relative link'],
    ['the adapter refuses the core', (f) => (f.embeddings.pkg.peerDependencies['@llvs/mcpack'] = '^1.1.0'), 'accepts core 2.0.0'],
  ];
  it.each(cases)('fails when %s', (_what, change, text) => {
    const packages = fixtures();
    change(packages);
    expectOneFailure(runCheck(packages), text);
  });

  it('fails on a dist file left over from a deleted source', () => {
    const root = tempDir();
    const { pkg, files } = fixtures().oidc;
    write(root, { ...files, ...module_('old'), 'src/index.ts': 'export {};\n', 'package.json': JSON.stringify({ ...pkg, files: ['dist'] }) });
    const run = spawnSync(process.execPath, [SCRIPT, '--core', root, '--oidc', 'none', '--embeddings', 'none', '--static'], { encoding: 'utf8' });
    expect(run.stdout).toContain('FAIL  @llvs/mcpack: dist has no file without a source: delete dist and build again (old.js)');
    expect(run.status).toBe(1);
  });

  it('fails when an entry point lacks a name its source exports', () => {
    const run = runCheck(fixtures(), { ...REPO, 'src/index.ts': "export { mcpack } from './wrap.js';\n" });
    expectOneFailure(run, 'exports what its source does: missing mcpack');
  });

  it('fails when a package is not at the version in the repository', () => {
    const run = runCheck(fixtures(), { ...REPO, 'packages/mcpack-oidc/package.json': '{"version":"1.9.9"}' });
    expectOneFailure(run, "the version is the repository's 1.9.9");
  });

  it('compares each file with a local pack (--same-as)', () => {
    const local = tempDir();
    for (const [key, fixture] of Object.entries(fixtures())) {
      packTo(local, key, fixture, `${fixture.pkg.name.slice(1).replace('/', '-')}-${fixture.pkg.version}.tgz`);
    }
    expect(runCheck(fixtures(), REPO, ['--same-as', local]).failed).toEqual([]);
    const changed = fixtures();
    changed.core.files['dist/index.js'] = 'export const injected = 1;\n';
    expectOneFailure(runCheck(changed, REPO, ['--same-as', local]), 'same files as the local pack: dist/index.js differs');
  });

  it('takes the three files from a folder', () => {
    const run = spawnSync(process.execPath, [SCRIPT, '--from', tempDir(), '--static'], { encoding: 'utf8' });
    expect(run.stderr).toContain('--from needs exactly one llvs-mcpack-<version>.tgz');
    expect(run.status).toBe(2);
  });

  it.each([[['--sdk', 'newest']], [['--release', '2.0.0', '--oidc', 'none']], [['--release', 'v2']], [['--core', 'none']], [['--core', 'no-such-thing']], [['--bogus']]])(
    'exits 2 on bad arguments %j',
    (args) => {
      expect(spawnSync(process.execPath, [SCRIPT, ...args, '--static'], { encoding: 'utf8' }).status).toBe(2);
    },
  );
});

describe('release-check: release mode', () => {
  const repoCases: [string, Record<string, string>, string][] = [
    ['the README still says in progress', { 'README.md': '## MCPack 2.0 (in progress)\n' }, 'left-over note'],
    ['a page says 2.0 is not on npm', { 'docs/proxy.md': '> v2.0 is in progress and not on npm yet.\n' }, 'left-over note'],
    ['a page says npm serves 1.1', { 'docs/evidence.md': '`npm install @llvs/mcpack` installs 1.1.x.\n' }, 'left-over note'],
    ['an adapter page says unreleased', { 'packages/mcpack-oidc/README.md': '**Unreleased (Phase 17).**\n' }, 'left-over note'],
    ['the CHANGELOG entry has no date', { 'CHANGELOG.md': REPO['CHANGELOG.md']!.replace(' - 2027-01-15', ' - 2027-XX-XX') }, '"## [2.0.0] - <date>"'],
    ['the CHANGELOG date is not a day', { 'CHANGELOG.md': REPO['CHANGELOG.md']!.replace('2027-01-15', '2027-02-30') }, '"## [2.0.0] - <date>"'],
    ['the version has no link', { 'CHANGELOG.md': REPO['CHANGELOG.md']!.replace(/^\[2\.0\.0\]:.*$/m, '') }, 'CHANGELOG links [2.0.0]'],
    ['[Unreleased] compares from an old version', { 'CHANGELOG.md': REPO['CHANGELOG.md']!.replace('compare/v2.0.0', 'compare/v1.1.0') }, 'compares [Unreleased]'],
    ['1.1.x has no end date', { 'SECURITY.md': '| 1.1.x | six months |\n' }, 'gives 1.1.x an end date'],
    ['1.1.x ends before the release', { 'SECURITY.md': '| 1.1.x | 2026-07-15 |\n' }, "end date is after 2.0.0's date"],
    ['a page waits for the release', { 'docs/a.md': 'Until 2.0 is published, use 1.1.\n' }, 'left-over note'],
    ['a page says not released yet', { 'docs/a.md': 'It is not released yet.\n' }, 'left-over note'],
    ['a note is in bold', { 'docs/a.md': 'v2.0 is **in progress**.\n' }, 'left-over note'],
    ['a note runs over two lines', { 'docs/a.md': '> v2.0 is in\n> progress.\n' }, 'left-over note'],
    ['a page names the old tarball', { 'docs/a.md': 'Install `llvs-mcpack-1.1.1.tgz`.\n' }, 'left-over note'],
    ['SECURITY.md keeps a placeholder', { 'SECURITY.md': '| 1.1.x | 2027-07-15 |\nReleased: TBD\n' }, 'no placeholder'],
  ];
  it.each(repoCases)('fails when %s, and only in release mode', (_what, change, text) => {
    const repo = { ...REPO, ...change };
    expectOneFailure(runCheck(fixtures(), repo, RELEASE), text);
    expect(runCheck(fixtures(), repo).status).toBe(0);
  });

  it('fails when SECURITY.md is missing', () => {
    const { 'SECURITY.md': _gone, ...repo } = REPO;
    expectOneFailure(runCheck(fixtures(), repo, RELEASE), 'SECURITY.md exists');
  });

  it('fails on a version left behind', () => {
    const packages = fixtures();
    packages.oidc.pkg.version = '2.0.0-dev.0';
    const run = runCheck(packages, REPO, RELEASE);
    expect(run.failed.join('\n')).toContain('release: @llvs/mcpack-oidc is 2.0.0: it is 2.0.0-dev.0');
    expect(run.failed.join('\n')).toContain('package.json:3 "2.0.0-dev"');
  });

  const metadata: [string, Pkg, string][] = [
    ['another license', { license: 'ISC' }, "license is MIT"],
    ['another repository', { repository: { url: 'git+https://example.com/x.git' } }, "repository is"],
    ['private', { private: true }, 'is not private'],
    ['a beta tag', { publishConfig: { tag: 'beta' } }, 'publishConfig'],
    ['restricted access', { publishConfig: { access: 'restricted' } }, 'publishConfig'],
    ['another registry', { publishConfig: { registry: 'https://example.com' } }, 'publishConfig'],
  ];
  it.each(metadata)('fails on %s', (_what, change, text) => {
    const packages = fixtures();
    Object.assign(packages.oidc.pkg, change);
    expectOneFailure(runCheck(packages, REPO, RELEASE), text);
  });

  it('wants a newer embeddings version than the published one', () => {
    const packages = fixtures();
    packages.embeddings.pkg.version = '1.1.0';
    expectOneFailure(runCheck(packages, REPO, RELEASE), 'newer than 1.1.0: it is 1.1.0');
  });

  it('fails on a note in a packed README', () => {
    const packages = fixtures();
    packages.core.files['README.md'] = 'Status: in progress, not on npm.\n';
    expectOneFailure(runCheck(packages, REPO, RELEASE), "@llvs/mcpack's packed files have no left-over note");
  });
});

describe('release-check: the repository', () => {
  const read = (path: string): string => readFileSync(join(ROOT, path), 'utf8');

  it('builds the docs for the path GitHub Pages serves', () => {
    expect(read('mkdocs.yml')).toContain('\nsite_url: https://loomlabs-venture-studio.github.io/MCPack/\n');
  });

  it('pins the docs tools once, for both workflows, and builds strictly', () => {
    for (const line of read('scripts/docs-requirements.txt').split('\n').filter((l) => l !== '' && !l.startsWith('#'))) {
      expect(line).toMatch(/^[A-Za-z-]+==\d+\.\d+(\.\d+)?$/);
    }
    for (const workflow of ['.github/workflows/docs.yml', '.github/workflows/release-check.yml']) {
      expect(read(workflow)).toContain('pip install -r scripts/docs-requirements.txt');
      expect(read(workflow)).not.toMatch(/pip install mkdocs/);
    }
    expect(read('.github/workflows/docs.yml')).toContain('mkdocs gh-deploy --force --strict');
  });

  it('rehearses on the engines floor, and never publishes', () => {
    const workflow = read('.github/workflows/release-check.yml');
    expect(workflow).toContain('node-version: 22.13.0');
    expect(workflow).toContain('node scripts/release-check.mjs --sdk both --docs');
    expect(`${workflow}\n${read('scripts/release-check.mjs')}`).not.toMatch(/npm (publish|stage|login|adduser)|git tag/);
  });
});
