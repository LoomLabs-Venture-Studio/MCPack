/**
 * The release rehearsal (22-2): `scripts/release-check.mjs` passes packages
 * and a repository that are ready, and fails on each thing it names. Each
 * case runs the script in its own process on small made-up packages, with
 * `--static`: the install and run checks need the npm registry and run in
 * `.github/workflows/release-check.yml`. The tarballs are written here, byte
 * by byte, so that a case can hold what `npm pack` never writes. Where npm
 * itself runs, it installs from a file or from a made-up registry on loopback.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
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

interface Entry {
  name: string;
  body?: string;
  type?: string;
  mode?: number;
  /** The size the header gives, when it isn't the body's. */
  size?: string;
  link?: string;
  prefix?: string;
  checksum?: number;
}

/** One header block and its body, as `npm pack` writes them unless the entry says otherwise. */
function block({ name, body = '', type = '0', mode = 0o644, size, link = '', prefix = '', checksum }: Entry): Buffer {
  const bytes = Buffer.from(body);
  const header = Buffer.alloc(512);
  header.write(name, 0);
  header.write(`${mode.toString(8).padStart(6, '0')} \0`, 100);
  header.write(size ?? `${bytes.length.toString(8).padStart(10, '0')} \0`, 124, 'latin1');
  header.write('        ', 148);
  header.write(type, 156);
  header.write(link, 157);
  header.write('ustar\x0000', 257);
  header.write(prefix, 345);
  const sum = checksum ?? header.reduce((total, byte) => total + byte, 0);
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  return Buffer.concat([header, bytes, Buffer.alloc((512 - (bytes.length % 512)) % 512)]);
}
const END = Buffer.alloc(1024);
const tar = (entries: Entry[]): Buffer => Buffer.concat([...entries.map(block), END]);

/** The files of a made-up package, as `npm pack` would name them. */
const entriesOf = ({ pkg, files }: Fixture): Entry[] =>
  Object.entries({ ...files, 'package.json': JSON.stringify(pkg, null, 2) }).map(([name, body]) => ({ name: `package/${name}`, body }));

/** One made-up package as a `.tgz` file under `root`. */
function packTo(root: string, key: string, fixture: Fixture, name = `${key}.tgz`): string {
  const tarball = join(root, name);
  writeFileSync(tarball, gzipSync(tar(entriesOf(fixture))));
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
    ["the package has a tag, which beats the upload's", (f) => (f.oidc.pkg.tag = 'latest'), 'package.json has no "tag": it is "latest"'],
    ['the package has a setting for its upload', (f) => (f.oidc.pkg.publishConfig = { access: 'public', tag: 'latest' }), 'publishConfig is at most {"access":"public"}'],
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

    // Beyond the files' bytes: a mode, and an empty folder.
    const core = entriesOf(fixtures().core);
    const executable = core.map((e) => (e.name === 'package/dist/bin/mcpack.js' ? { ...e, mode: 0o755 } : e));
    expectOneFailure(checkCore(gzipSync(tar(executable)), ['--same-as', local]), 'same files as the local pack: dist/bin/mcpack.js differs');
    const folder = [...core, { name: 'package/dist/empty/', type: '5', mode: 0o755 }];
    expectOneFailure(checkCore(gzipSync(tar(folder)), ['--same-as', local]), 'same files as the local pack: dist/empty is extra');
  });

  /** The guide's own commands, as somebody in a hurry would paste them. */
  const GUIDE = readFileSync(join(ROOT, '.planning/phases/22-hardening-docs-and-release/22-NPM-RELEASE.md'), 'utf8');
  it.each([
    ['release day', '2.0.0', /node scripts\/release-check\.mjs (--from release .*)$/m],
    ['the trial', '2.0.0-rc.1', /node scripts\/release-check\.mjs (--core release\/.*)$/m],
  ])("passes with the guide's command for %s, and only for the same files", (_what, version, command) => {
    const args = command.exec(GUIDE)![1]!.split(' ');
    const cwd = tempDir();
    write(cwd, Object.fromEntries(Object.entries(REPO).map(([file, text]) => [`repo/${file}`, text])));
    for (const folder of ['release', 'local']) {
      mkdirSync(join(cwd, folder));
      for (const [key, fixture] of Object.entries(fixtures(version))) {
        packTo(join(cwd, folder), key, fixture, `${fixture.pkg.name.slice(1).replace('/', '-')}-${fixture.pkg.version}.tgz`);
      }
    }
    const check = (): ReturnType<typeof spawnSync> => spawnSync(process.execPath, [SCRIPT, ...args, '--static', '--repo', 'repo'], { cwd, encoding: 'utf8' });
    const run = check();
    expect(run.status, `${run.stdout}${run.stderr}`).toBe(0);
    writeFileSync(join(cwd, `release/llvs-mcpack-${version}.tgz`), SECOND_ROOT);
    expect(check().status).toBe(1);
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

// ─── Tarballs that npm would unpack to something else ────────────────────────

/** Check this file as the core package, beside the good adapters. */
function checkCore(tgz: Buffer, extra: string[] = []): Run {
  const root = tempDir();
  const { core: _core, ...adapters } = fixtures();
  writeFileSync(join(root, 'core.tgz'), tgz);
  write(join(root, 'repo'), REPO);
  const others = Object.entries(adapters).flatMap(([key, fixture]) => [`--${key}`, packTo(root, key, fixture)]);
  const run = spawnSync(process.execPath, [SCRIPT, '--core', join(root, 'core.tgz'), ...others, '--static', '--repo', join(root, 'repo'), ...extra], { encoding: 'utf8' });
  const out = `${run.stdout}${run.stderr}`;
  return { status: run.status, out, failed: out.split('\n').filter((line) => line.startsWith('FAIL')) };
}

const OTHER = "console.log('other code ran');\n";
const good = (): Entry[] => entriesOf(fixtures().core);
const added = (...more: Entry[]): Buffer => gzipSync(tar([...good(), ...more]));
/** QA's file (#64): npm drops the first folder, whatever its name, so this one replaces `dist/index.js`. */
const SECOND_ROOT = added({ name: 'extra/dist/index.js', body: OTHER });

describe('release-check: a tarball that holds more than npm pack writes', () => {
  const pax = (key: string, value: string): string => {
    const text = ` ${key}=${value}\n`;
    return `${text.length + 2}${text}`;
  };
  /** A good file with some bits of one byte turned, counted from the end if `at` is negative. */
  const turned = (at: number, bits: number): Buffer => {
    const tgz = gzipSync(tar(good()));
    tgz[at < 0 ? tgz.length + at : at]! ^= bits;
    return tgz;
  };

  const refused: [what: string, tgz: () => Buffer, reason: string][] = [
    ['another first folder', () => SECOND_ROOT, '"extra/dist/index.js" is outside package/'],
    ['a first folder in capitals', () => added({ name: 'Package/dist/other.js', body: OTHER }), '"Package/dist/other.js" is outside package/'],
    ['a file beside package/', () => added({ name: 'index.js', body: OTHER }), '"index.js" is outside package/'],
    ['a file in the place of package/', () => gzipSync(tar([{ name: 'package', body: OTHER }])), '"package" is outside package/'],
    ['a path twice', () => added({ name: 'package/dist/index.js', body: OTHER }), '"package/dist/index.js" is there twice'],
    ['a path twice but for its case', () => added({ name: 'package/dist/INDEX.js', body: OTHER }), 'is one name with "package/dist/index.js"'],
    ['a folder twice but for its case', () => added({ name: 'package/Dist/other.js', body: OTHER }), 'is one name with "package/dist"'],
    ['a folder twice', () => added({ name: 'package/a/', type: '5' }, { name: 'package/a/', type: '5' }), '"package/a/" is there twice'],
    ['a file that is also a folder', () => added({ name: 'package/dist/index.js/a.js', body: OTHER }), 'is one name with "package/dist/index.js"'],
    ['a folder that is also a file', () => added({ name: 'package/dist', body: OTHER }), '"package/dist" is there twice'],
    ['a name in one Unicode form', () => added({ name: 'package/dist/\u00e9.js', body: OTHER }), '"package/dist/??.js" is an odd name'],
    ['a name in the other Unicode form', () => added({ name: 'package/dist/e\u0301.js', body: OTHER }), '"package/dist/e??.js" is an odd name'],
    ['a way up', () => added({ name: 'package/../package/dist/index.js', body: OTHER }), 'is an odd name'],
    ['an absolute path', () => added({ name: '/package/dist/index.js', body: OTHER }), 'is an odd name'],
    ['a dot before the path', () => added({ name: './dist/index.js', body: OTHER }), 'is an odd name'],
    ['an empty part', () => added({ name: 'package//dist/index.js', body: OTHER }), 'is an odd name'],
    ['a dot at the end, which Windows drops', () => added({ name: 'package/dist/index.js.', body: OTHER }), 'is an odd name'],
    ['a backslash', () => added({ name: 'package/dist\\index.js', body: OTHER }), 'is an odd name'],
    ['a file whose name ends as a folder', () => added({ name: 'package/dist/index.js/', body: OTHER }), 'is an odd name'],
    // npm's tar library reads on after the zero when a line break follows; C programs stop there.
    ['a name that goes on after a zero byte', () => added({ name: 'package/dist/a.js\0\n/dist/index.js', body: OTHER }), 'is an odd name'],
    ['an entry without a name', () => added({ name: '', body: OTHER }), 'does not end where its last entry does'],
    ['a symbolic link', () => added({ name: 'package/dist/a.js', type: '2', link: 'index.js' }), '"package/dist/a.js" is not a plain file or folder'],
    ['a hard link', () => added({ name: 'package/dist/a.js', type: '1', link: 'package/dist/index.js' }), 'is not a plain file or folder'],
    ['a file with a link target', () => added({ name: 'package/dist/a.js', link: 'index.js' }), 'is not a plain file or folder'],
    ['a device', () => added({ name: 'package/dist/a.js', type: '3' }), 'is not a plain file or folder'],
    ['a kind of its own', () => added({ name: 'package/dist/a.js', type: '7', body: OTHER }), 'is not a plain file or folder'],
    ['a record that renames the next entry (pax)', () => added({ name: 'package/x', type: 'x', body: pax('path', 'package/dist/index.js') }), '"package/x" is not a plain file or folder'],
    ['a record for all entries after it (pax)', () => added({ name: 'package/x', type: 'g', body: pax('path', 'package/dist/index.js') }), 'is not a plain file or folder'],
    ['a long name (GNU)', () => added({ name: 'package/x', type: 'L', body: 'package/dist/index.js\0' }), 'is not a plain file or folder'],
    ['a long link (GNU)', () => added({ name: 'package/x', type: 'K', body: 'package/dist/index.js\0' }), 'is not a plain file or folder'],
    ['a start of the name in another field', () => added({ name: 'package/a.js', prefix: 'package/dist', body: OTHER }), 'is not a plain file or folder'],
    ['a folder with a body', () => added({ name: 'package/a/', type: '5', body: OTHER }), 'is not a plain file or folder'],
    ['a set-user-ID file', () => added({ name: 'package/dist/a.js', mode: 0o4755, body: OTHER }), '"package/dist/a.js" has an odd mode'],
    ['a wrong header checksum', () => added({ name: 'package/dist/a.js', body: OTHER, checksum: 1 }), 'the header of "package/dist/a.js" is damaged'],
    ['a size past the end', () => added({ name: 'package/dist/a.js', size: '7777777777 \0' }), 'the header of "package/dist/a.js" is damaged'],
    ['a size that is not octal', () => added({ name: 'package/dist/a.js', size: `\x80${'\0'.repeat(11)}` }), 'the header of "package/dist/a.js" is damaged'],
    ['an entry after the end', () => gzipSync(Buffer.concat([tar(good()), tar([{ name: 'package/dist/a.js', body: OTHER }])])), 'does not end where its last entry does'],
    ['an entry after one empty block', () => gzipSync(Buffer.concat([...good().map(block), Buffer.alloc(512), tar([{ name: 'package/dist/a.js', body: OTHER }])])), 'does not end where'],
    ['no end', () => gzipSync(Buffer.concat(good().map(block))), 'does not end where its last entry does'],
    ['half a block at the end', () => gzipSync(Buffer.concat([tar(good()), Buffer.alloc(100)])), 'does not end where its last entry does'],
    ['a second gzip member', () => Buffer.concat([gzipSync(tar(good())), gzipSync(tar([{ name: 'package/dist/a.js', body: OTHER }]))]), 'something follows the gzip data'],
    ['bytes after the gzip data', () => Buffer.concat([gzipSync(tar(good())), Buffer.from('more')]), 'something follows the gzip data'],
    ['an extra gzip field', () => turned(3, 4), 'it is not a plain gzip file'],
    ["another format's first byte", () => turned(0, 1), 'it is not a plain gzip file'],
    ['a wrong gzip checksum', () => turned(-8, 1), 'its checksum is wrong'],
    ['no gzip', () => tar(good()), 'it is not a plain gzip file'],
  ];
  it.each(refused)('refuses %s', (_what, tgz, reason) => {
    const run = checkCore(tgz());
    expectOneFailure(run, `@llvs/mcpack: the tarball holds plain files under package/, each once, and nothing else: `);
    expect(run.failed[0]).toContain(reason);
    expect(run.out).toContain('not installed: a tarball was refused');
    expect(run.out).not.toContain('passed');
  });

  it('takes what npm pack writes, listed folders too, and a gzip file name', () => {
    const named = gzipSync(tar([{ name: 'package/', type: '5', mode: 0o755 }, { name: 'package/dist/', type: '5', mode: 0o755 }, ...good()]));
    named[3] = 8;
    const run = checkCore(Buffer.concat([named.subarray(0, 10), Buffer.from('core.tar\0'), named.subarray(10)]));
    expect(run.failed, run.out).toEqual([]);
    expect(run.status).toBe(0);
  });

  it('refuses one in every mode, and among the local packs too', () => {
    const reason = '"extra/dist/index.js" is outside package/';
    expectOneFailure(checkCore(SECOND_ROOT, RELEASE), reason);
    const local = tempDir();
    for (const [key, fixture] of Object.entries(fixtures())) {
      packTo(local, key, fixture, `${fixture.pkg.name.slice(1).replace('/', '-')}-${fixture.pkg.version}.tgz`);
    }
    expectOneFailure(checkCore(SECOND_ROOT, ['--same-as', local]), reason);
    writeFileSync(join(local, 'llvs-mcpack-2.0.0.tgz'), SECOND_ROOT);
    expectOneFailure(checkCore(added(), ['--same-as', local]), reason);
  });
});

/**
 * An `npm` in front of the real one that leaves a file when it is asked to
 * install. With `writes`, the install succeeds and puts only each package's
 * `package.json` there; without it, it fails.
 */
function standInNpm(writes?: Record<Key, Fixture>): { env: NodeJS.ProcessEnv; installed: string } {
  const bin = tempDir();
  const installed = join(bin, 'installed');
  const real = process.env['PATH']!.split(delimiter).map((folder) => join(folder, 'npm')).find((file) => existsSync(file))!;
  const packages = Object.values(writes ?? {}).map((f) => f.pkg);
  const script = `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] !== 'install') {
  const run = require('node:child_process').spawnSync(${JSON.stringify(real)}, args, { stdio: 'inherit' });
  process.exit(run.status ?? 1);
}
fs.appendFileSync(${JSON.stringify(installed)}, 'install\\n');
for (const pkg of ${JSON.stringify(packages)}) {
  fs.mkdirSync('node_modules/' + pkg.name, { recursive: true });
  fs.writeFileSync('node_modules/' + pkg.name + '/package.json', JSON.stringify(pkg));
}
process.exit(${writes ? 0 : 1});
`;
  writeFileSync(join(bin, 'npm'), script, { mode: 0o755 });
  return { env: { ...process.env, PATH: `${bin}${delimiter}${process.env['PATH']}` }, installed };
}

describe('release-check: nothing is installed from a package that failed', () => {
  /** The full check, install and all, with a stand-in for npm. */
  function checkInstalling(packages: Record<Key, Fixture>, npm: { env: NodeJS.ProcessEnv }, extra: string[] = []): Run {
    const root = tempDir();
    const args = Object.entries(packages).flatMap(([key, fixture]) => [`--${key}`, packTo(root, key, fixture)]);
    write(join(root, 'repo'), REPO);
    const run = spawnSync(process.execPath, [SCRIPT, ...args, '--repo', join(root, 'repo'), ...extra], { encoding: 'utf8', env: npm.env });
    const out = `${run.stdout}${run.stderr}`;
    return { status: run.status, out, failed: out.split('\n').filter((line) => line.startsWith('FAIL')) };
  }
  const localPacks = (): string => {
    const local = tempDir();
    for (const [key, fixture] of Object.entries(fixtures())) {
      packTo(local, key, fixture, `${fixture.pkg.name.slice(1).replace('/', '-')}-${fixture.pkg.version}.tgz`);
    }
    return local;
  };

  it('installs an honest one', () => {
    const npm = standInNpm();
    const run = checkInstalling(fixtures(), npm, ['--same-as', localPacks()]);
    expect(run.out).not.toContain('not installed');
    expect(existsSync(npm.installed), run.out).toBe(true);
  });

  it.each<[string, (f: Record<Key, Fixture>) => void, string]>([
    ['differs from the local pack', (f) => (f.core.files['dist/index.js'] = OTHER), 'same files as the local pack'],
    ['has an install script', (f) => (f.core.pkg.scripts = { postinstall: 'node x.js' }), 'no install script'],
    ['has a tag', (f) => (f.core.pkg.tag = 'latest'), 'has no "tag"'],
  ])('installs nothing when a package %s', (_what, change, text) => {
    const npm = standInNpm();
    const packages = fixtures();
    change(packages);
    const run = checkInstalling(packages, npm, ['--same-as', localPacks()]);
    expect(run.failed.join('\n')).toContain(text);
    expect(run.out).toContain('not installed: a check of the packages failed');
    expect(run.status).toBe(1);
    expect(existsSync(npm.installed)).toBe(false);
  });

  it('installs nothing when one tarball is refused, and still reads the others', () => {
    const npm = standInNpm();
    const root = tempDir();
    const packages = fixtures();
    packages.oidc.pkg.scripts = { postinstall: 'node x.js' };
    writeFileSync(join(root, 'core.tgz'), SECOND_ROOT);
    write(join(root, 'repo'), REPO);
    const args = ['--core', join(root, 'core.tgz'), '--oidc', packTo(root, 'oidc', packages.oidc), '--embeddings', packTo(root, 'embeddings', packages.embeddings)];
    const run = spawnSync(process.execPath, [SCRIPT, ...args, '--repo', join(root, 'repo')], { encoding: 'utf8', env: npm.env });
    expect(run.stdout).toContain('FAIL  @llvs/mcpack-oidc: no install script');
    expect(run.stdout).toContain('not installed: a tarball was refused');
    expect(run.status).toBe(1);
    expect(existsSync(npm.installed)).toBe(false);
  });

  it('runs nothing, and installs no more, when npm wrote other files than the checked ones', () => {
    const npm = standInNpm(fixtures());
    const run = checkInstalling(fixtures(), npm);
    expect(run.failed, run.out).toHaveLength(3);
    expect(run.out).toContain('not installed: npm wrote other files');
    expect(run.out).not.toContain('a tool is called');
    expect(readFileSync(npm.installed, 'utf8')).toBe('install\n');
    expect(run.status).toBe(1);
  });
});

describe('release-check: what npm does with the same file', () => {
  /** Install this file with the real npm, no script and no registry; return the package's files as npm wrote them. */
  function npmInstalls(tgz: Buffer): Record<string, string> {
    const user = tempDir();
    write(user, { 'package.json': '{"private":true}' });
    writeFileSync(join(user, 'core.tgz'), tgz);
    const flags = ['--ignore-scripts', '--offline', '--legacy-peer-deps', '--no-audit', '--no-fund', '--cache', join(user, 'cache')];
    const run = spawnSync('npm', ['install', './core.tgz', ...flags], { cwd: user, encoding: 'utf8' });
    expect(run.status, run.stderr).toBe(0);
    return filesIn(join(user, 'node_modules/@llvs/mcpack'));
  }
  const filesIn = (root: string): Record<string, string> =>
    Object.fromEntries(
      readdirSync(root, { recursive: true, withFileTypes: true })
        .filter((e) => e.isFile())
        .map((e) => join(e.parentPath, e.name))
        .sort()
        .map((file) => [file.slice(root.length + 1), readFileSync(file, 'utf8')]),
    );

  it('installs exactly the files that were checked', () => {
    const { out } = checkCore(added(), ['--keep']);
    const kept = /^kept: (.*)$/m.exec(out)![1]!;
    dirs.push(kept);
    const checked = filesIn(join(kept, 'core/package'));
    expect(Object.keys(checked)).toHaveLength(good().length);
    expect(npmInstalls(added())).toEqual(checked);
  });

  it("puts a second root's file in the place of a checked one, which is why it is refused", () => {
    expect(npmInstalls(SECOND_ROOT)['dist/index.js']).toBe(OTHER);
  });
});

describe("release-check: npm's record of a version", () => {
  /** Check core 2.0.0 as a made-up registry serves it, with these changes to the record beside the honest tarball. */
  async function checkServed(change: Pkg, mode = ['--static'], extraEnv: NodeJS.ProcessEnv = {}): Promise<Run> {
    const { pkg } = fixtures().core;
    const tgz = added();
    const server = createServer((request, response) => {
      if (request.url!.endsWith('.tgz')) return void response.end(tgz);
      const dist = { tarball: `${registry}core.tgz`, integrity: `sha512-${createHash('sha512').update(tgz).digest('base64')}` };
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ name: pkg.name, 'dist-tags': { latest: '2.0.0' }, versions: { '2.0.0': { ...pkg, ...change, dist } } }));
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const registry = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    const root = tempDir();
    write(root, REPO);
    const args = ['--core', '2.0.0', '--oidc', 'none', '--embeddings', 'none', ...mode, '--repo', root];
    const env = { ...process.env, ...extraEnv, npm_config_registry: registry, npm_config_cache: tempDir() };
    const child = spawn(process.execPath, [SCRIPT, ...args], { env });
    let out = '';
    child.stdout.on('data', (d: Buffer) => (out += d));
    child.stderr.on('data', (d: Buffer) => (out += d));
    const status = await new Promise<number | null>((done) => child.on('close', done));
    server.close();
    return { status, out, failed: out.split('\n').filter((line) => line.startsWith('FAIL')) };
  }

  it('installs nothing from a package whose record is false', async () => {
    const npm = standInNpm();
    const run = await checkServed({ dependencies: { 'added-dependency': '1.0.0' } }, ['--sdk', 'floor'], npm.env);
    expectOneFailure(run, "npm's record says");
    expect(run.out).toContain('not installed: a check of the packages failed');
    expect(existsSync(npm.installed)).toBe(false);
  });

  it('passes a record that says what the tarball does', async () => {
    const run = await checkServed({ dependencies: {}, scripts: {} });
    expect(run.failed, run.out).toEqual([]);
    expect(run.out).toContain("ok    @llvs/mcpack: npm's record says what the packed package.json does");
    expect(run.status).toBe(0);
  });

  it.each<[string, unknown]>([
    ['dependencies', { 'added-dependency': '1.0.0' }],
    ['optionalDependencies', { 'added-dependency': '1.0.0' }],
    ['peerDependencies', { '@modelcontextprotocol/server': '*' }],
    ['peerDependenciesMeta', {}],
    ['bundleDependencies', ['added-dependency']],
    ['bin', { mcpack: 'dist/index.js' }],
    ['scripts', { postinstall: 'node x.js' }],
    ['engines', { node: '>=18' }],
    ['os', ['linux']],
  ])('fails on other %s in the record alone', async (field, value) => {
    expectOneFailure(await checkServed({ [field]: value }), `npm's record says what the packed package.json does: ${field} is `);
  });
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
