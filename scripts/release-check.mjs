#!/usr/bin/env node
/**
 * The release rehearsal (Phase 22, piece 22-2): check the three packages as
 * a user would get them, without publishing anything.
 *
 * For each package it takes a package folder (built, then packed), a `.tgz`
 * file (as staged packages are downloaded) or a version on npm (downloaded
 * with `npm pack`), so the same checks run before the release, on the staged
 * files and on what npm serves. It then:
 * - checks each packed package: file list, `exports`, commands, engines,
 *   peers and dependencies (core has no runtime dependency);
 * - installs them in an empty project with the SDK peers at their floor and
 *   at the latest, starts a server, calls a tool through an SDK client, runs
 *   `mcpack` and `mcpack-approve`, and compiles a small TypeScript user;
 * - with `--docs`, builds the docs site strictly (MkDocs must be installed:
 *   `pip install -r scripts/docs-requirements.txt`);
 * - with `--release X.Y.Z`, fails on a version, a date or an "in progress"
 *   note that the release left over.
 *
 * It runs on the Node that runs it; CI uses 22.13.0, the engines floor.
 * It never publishes, stages, tags or signs in. Node built-ins only.
 *
 * Usage: node scripts/release-check.mjs [options]
 *   --core <source>        default: the repository root
 *   --oidc <source|none>   default: packages/mcpack-oidc
 *   --embeddings <source|none>  default: packages/mcpack-embeddings (run
 *                          `npm install` there first when it is a folder)
 *   --from <folder>        take the three `.tgz` files from this folder
 *   --sdk floor|latest|both     default: both
 *   --release <version>    also check that this release is ready
 *   --docs                 also build the docs strictly
 *   --static               skip the install and run checks
 *   --repo <folder>        the repository whose docs and notes are checked
 *   --keep                 keep the temporary folder
 *
 * A source is a folder, a `.tgz` file, or an npm version or tag (`2.0.0`,
 * `latest`). Exit 0: every check passed. Exit 1: a check failed. Exit 2:
 * bad arguments.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const HERE = fileURLToPath(new URL('..', import.meta.url));
const SITE_URL_PATH = '/MCPack/';

/** What each published package must hold. A deliberate change is made here too. */
const PACKAGES = {
  core: {
    name: '@llvs/mcpack',
    folder: '.',
    engines: '>=22.13.0',
    exports: ['.', './conformance'],
    bin: { mcpack: 'dist/bin/mcpack.js', 'mcpack-approve': 'dist/bin/mcpack-approve.js' },
    peers: {
      '@modelcontextprotocol/client': { range: '^2.4.0', optional: true },
      '@modelcontextprotocol/node': { range: '^2.1.2', optional: true },
      '@modelcontextprotocol/server': { range: '^2.4.0', optional: false },
    },
    dependencies: [],
  },
  oidc: {
    name: '@llvs/mcpack-oidc',
    folder: 'packages/mcpack-oidc',
    engines: '>=22.13.0',
    exports: ['.'],
    bin: {},
    peers: { '@modelcontextprotocol/server': { range: '^2.4.0', optional: false } },
    dependencies: [],
  },
  embeddings: {
    name: '@llvs/mcpack-embeddings',
    folder: 'packages/mcpack-embeddings',
    engines: '>=18.0.0',
    exports: ['.'],
    bin: {},
    // The range itself changes with the releases; it must accept the core being checked.
    peers: { '@llvs/mcpack': { range: null, optional: false } },
    dependencies: ['@huggingface/transformers'],
  },
};

/** Notes that must be gone at a release. Each is a claim about MCPack's own status. */
const LEFTOVERS = [
  /\bin progress\s*\)/i,
  /\bstatus\b[^\n]{0,10}\bin progress\b/i,
  /\b(?:MCPack|v?2\.0(?:\.0)?)\b[^.\n]{0,40}\bis in progress\b/i,
  /\bnot (?:yet )?on npm\b/i,
  /\bnot (?:yet )?published\b|\bnot published yet\b|\bnothing here is published\b/i,
  /\bunreleased\b(?! `main`)/i,
  /\b(?:installs|serves|npm is still) 1\.1\.(?:x|\d)/i,
  /\b2\.0\.0-(?:dev|rc|alpha|beta)\b/i,
];

let failures = 0;
function check(ok, what, detail) {
  if (ok) {
    console.log(`ok    ${what}`);
  } else {
    failures += 1;
    console.log(`FAIL  ${what}${detail ? `: ${detail}` : ''}`);
  }
  return ok;
}

class UsageError extends Error {}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 600_000, ...options });
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}${result.error ? String(result.error) : ''}`;
  return { ok: result.status === 0, status: result.status, stdout: result.stdout ?? '', output };
}

/** As {@link run}, but a failure stops the whole check: nothing after it would mean anything. */
function must(command, args, options) {
  const result = run(command, args, options);
  if (!result.ok) throw new Error(`\`${command} ${args.join(' ')}\` failed (exit ${result.status}):\n${result.output.slice(-4000)}`);
  return result;
}

const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));

function filesUnder(root) {
  if (!existsSync(root)) return [];
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(root, join(entry.parentPath, entry.name)).split('\\').join('/'));
}

// ─── Getting each package as a tarball ───────────────────────────────────────

/** Turn a source (folder, .tgz, npm version or tag) into an unpacked package. */
function obtain(key, source, work) {
  const spec = PACKAGES[key];
  const out = join(work, key);
  mkdirSync(out);
  const path = resolve(source);
  const isFolder = existsSync(path) && statSync(path).isDirectory();
  let tarball;
  if (isFolder) {
    if (readJson(join(path, 'package.json')).scripts?.build) must('npm', ['run', 'build'], { cwd: path });
    // `dist` keeps the output of deleted sources, which would be packed too.
    const stale = filesUnder(join(path, 'dist')).filter(
      (file) => file.endsWith('.js') && existsSync(join(path, 'src')) && !existsSync(join(path, 'src', file.replace(/js$/, 'ts'))),
    );
    check(stale.length === 0, `${spec.name}: dist has no file without a source`, `delete dist and build again (${stale.slice(0, 5).join(', ')})`);
    must('npm', ['pack', '--pack-destination', out], { cwd: path });
  } else if (source.endsWith('.tgz')) {
    if (!existsSync(path)) throw new UsageError(`no such file: ${source}`);
    tarball = path;
  } else if (/^(\d+\.\d+\.\d+(-[\w.]+)?|latest|next|v\d+)$/.test(source)) {
    // From an empty folder, so no local package or .npmrc stands in for the registry's.
    must('npm', ['pack', `${spec.name}@${source}`, '--pack-destination', out], { cwd: out });
  } else {
    throw new UsageError(`--${key}: ${source} is not a folder, a .tgz file or an npm version`);
  }
  tarball ??= join(out, readdirSync(out).find((name) => name.endsWith('.tgz')));
  must('tar', ['-xzf', tarball, '-C', out]);
  const root = join(out, 'package');
  console.log(`      ${spec.name} from ${isFolder ? 'folder' : source.endsWith('.tgz') ? 'file' : 'npm'} ${source}`);
  return { key, spec, tarball, root, pkg: readJson(join(root, 'package.json')), files: filesUnder(root) };
}

/** `--from`: the one tarball of each package in a folder. */
function tarballsIn(folder) {
  const names = readdirSync(folder);
  const found = {};
  for (const [key, spec] of Object.entries(PACKAGES)) {
    const prefix = spec.name.replace('@', '').replace('/', '-');
    const matches = names.filter((name) => new RegExp(`^${prefix}-\\d.*\\.tgz$`).test(name));
    if (matches.length !== 1) throw new UsageError(`--from needs exactly one ${prefix}-<version>.tgz in ${folder}, found ${matches.length}`);
    found[key] = join(folder, matches[0]);
  }
  return found;
}

// ─── What the packed files say ───────────────────────────────────────────────

/** True when `version` satisfies a range made of `^x.y.z` alternatives joined by `||`. */
function satisfies(version, range) {
  const parse = (text) => /^(\d+)\.(\d+)\.(\d+)$/.exec(text)?.slice(1).map(Number);
  const v = parse(version.split('-')[0]);
  return range.split('||').some((part) => {
    const floor = parse(part.trim().replace(/^\^/, ''));
    if (!floor || !v || !part.trim().startsWith('^') || floor[0] === 0) return false;
    return v[0] === floor[0] && (v[1] > floor[1] || (v[1] === floor[1] && v[2] >= floor[2]));
  });
}

const same = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());

function checkPackage({ spec, pkg, files }, coreVersion) {
  const { name } = spec;
  const has = (target) => typeof target === 'string' && files.includes(target.replace(/^\.\//, ''));
  check(pkg.name === name, `${name}: name`, `it is ${pkg.name}`);
  check(pkg.type === 'module', `${name}: ES module`);
  check(pkg.engines?.node === spec.engines, `${name}: engines.node is ${spec.engines}`, `it is ${pkg.engines?.node}`);

  const extra = files.filter((f) => !(['package.json', 'README.md', 'LICENSE'].includes(f) || /^dist\/.*(\.js|\.d\.ts|\.js\.map|\.d\.ts\.map)$/.test(f)));
  check(extra.length === 0, `${name}: only dist, README.md, LICENSE and package.json are packed`, extra.slice(0, 5).join(', '));
  for (const file of ['README.md', 'LICENSE']) check(files.includes(file), `${name}: ${file} is packed`);
  const untyped = files.filter((f) => f.startsWith('dist/') && f.endsWith('.js') && !files.includes(f.replace(/js$/, 'd.ts')));
  check(untyped.length === 0, `${name}: every .js has its .d.ts`, untyped.slice(0, 5).join(', '));

  const exports = pkg.exports ?? {};
  check(same(Object.keys(exports), spec.exports), `${name}: exports are ${spec.exports.join(', ')}`, `they are ${Object.keys(exports).join(', ')}`);
  for (const [entry, target] of Object.entries(exports)) {
    check(has(target?.types) && has(target?.import), `${name}: export "${entry}" points at packed files`, JSON.stringify(target));
  }
  check(has(pkg.main) && has(pkg.types), `${name}: main and types point at packed files`);

  const bin = pkg.bin ?? {};
  check(same(Object.entries(bin).map(String), Object.entries(spec.bin).map(String)), `${name}: commands`, JSON.stringify(bin));
  for (const [command, target] of Object.entries(spec.bin)) {
    const file = files.includes(target);
    check(file, `${name}: command ${command} is packed`, target);
  }

  const peers = pkg.peerDependencies ?? {};
  check(same(Object.keys(peers), Object.keys(spec.peers)), `${name}: peers are ${Object.keys(spec.peers).join(', ')}`, `they are ${Object.keys(peers).join(', ')}`);
  for (const [peer, want] of Object.entries(spec.peers)) {
    const range = peers[peer];
    const optional = pkg.peerDependenciesMeta?.[peer]?.optional === true;
    if (want.range !== null) check(range === want.range, `${name}: peer ${peer} is ${want.range}`, `it is ${range}`);
    else check(typeof range === 'string' && satisfies(coreVersion, range), `${name}: peer ${peer} accepts core ${coreVersion}`, `the range is ${range}`);
    check(optional === want.optional, `${name}: peer ${peer} is ${want.optional ? 'optional' : 'required'}`);
  }
  const dependencies = Object.keys(pkg.dependencies ?? {});
  check(same(dependencies, spec.dependencies), `${name}: runtime dependencies are ${spec.dependencies.join(', ') || 'none'}`, dependencies.join(', '));
  const more = ['optionalDependencies', 'bundleDependencies', 'bundledDependencies'].filter((field) => Object.keys(pkg[field] ?? {}).length > 0);
  check(more.length === 0, `${name}: no optional or bundled dependencies`, more.join(', '));
  const hooks = ['preinstall', 'install', 'postinstall'].filter((hook) => pkg.scripts?.[hook] !== undefined);
  check(hooks.length === 0, `${name}: no install script`, hooks.join(', '));
}

// ─── The packages in an empty project ────────────────────────────────────────

const SERVER = `
import { createMCPackServer } from '@llvs/mcpack';

const { serveStdio } = await createMCPackServer({
  name: 'release-check',
  version: '1.0.0',
  roles: { agent: { tools: ['add_numbers'] } },
  defaultRole: 'agent',
  tools: [
    {
      name: 'add_numbers',
      description: 'Add two numbers together',
      inputSchema: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } }, required: ['a', 'b'] },
      handler: async (args) => 'sum=' + (args.a + args.b),
    },
  ],
});
await serveStdio();
`;

/** An SDK client that starts the server above; `IMPORTS` imports each installed package. */
const CLIENT = (imports) => `
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
${imports}

const fail = (text) => { console.error(text); process.exit(1); };
const client = new Client({ name: 'release-check-client', version: '1.0.0' });
await client.connect(new StdioClientTransport({ command: process.execPath, args: ['server.mjs'] }));
const names = (await client.listTools()).tools.map((tool) => tool.name).sort().join(',');
if (names !== 'call_tool,declare_intent,search_tools') fail('tools/list: ' + names);
const found = await client.callTool({ name: 'search_tools', arguments: { query: 'add two numbers' } });
if (!JSON.stringify(found).includes('add_numbers')) fail('search_tools: ' + JSON.stringify(found));
const sum = await client.callTool({ name: 'add_numbers', arguments: { a: 2, b: 3 } });
if (sum.isError === true || !JSON.stringify(sum.content).includes('sum=5')) fail('add_numbers: ' + JSON.stringify(sum));
await client.close();
console.log('called');
process.exit(0);
`;

/** The exports a user imports by name, per package: a missing one fails the import. */
const IMPORTS = {
  core: [
    "import { mcpack, createMCPackServer as build, createMCPackProxy, fileKeyProvider, fileEvidenceSink, verifyEvidenceChain } from '@llvs/mcpack';",
    "import { checkRiskEngine, checkEvidenceSink, checkCheckpointStore } from '@llvs/mcpack/conformance';",
  ],
  oidc: ["import { createOidcVerifier } from '@llvs/mcpack-oidc';"],
  embeddings: ["import { createMiniLMProvider } from '@llvs/mcpack-embeddings';"],
};

/** A small TypeScript user. The `@ts-expect-error` lines fail if a type has become `any`. */
function typescriptUser(keys) {
  const lines = [
    "import { createMCPackServer, createMCPackProxy, mcpack, fileEvidenceSink } from '@llvs/mcpack';",
    "import type { EvidenceSink, MCPackServer, MCPackServerConfig, MCPackToolDefinition } from '@llvs/mcpack';",
    "import { checkEvidenceSink } from '@llvs/mcpack/conformance';",
    'const tool: MCPackToolDefinition = {',
    "  name: 'ping', description: 'Ping', inputSchema: { type: 'object', properties: {} },",
    '  handler: async (_args, ctx) => ctx.role,',
    '};',
    'export const config: MCPackServerConfig = {',
    "  name: 'user', version: '1.0.0', roles: { agent: { tools: ['ping'] } }, defaultRole: 'agent', tools: [tool],",
    '};',
    'export const start = (): Promise<MCPackServer> => createMCPackServer(config);',
    "export const sink: EvidenceSink = fileEvidenceSink({ dir: '/tmp/evidence' });",
    'export const others = [mcpack, createMCPackProxy, checkEvidenceSink];',
    '// @ts-expect-error a role list is not a number',
    'export const bad: MCPackServerConfig = { ...config, roles: 42 };',
  ];
  if (keys.includes('oidc')) {
    lines.push(
      "import { createOidcVerifier } from '@llvs/mcpack-oidc';",
      "export const verifier = createOidcVerifier({ issuers: [{ issuer: 'https://id.example', audiences: ['https://api.example/mcp'] }] });",
      '// @ts-expect-error issuers are required',
      'export const noIssuers = createOidcVerifier({});',
    );
  }
  if (keys.includes('embeddings')) {
    lines.push(
      "import { createMiniLMProvider } from '@llvs/mcpack-embeddings';",
      "import type { EmbeddingProvider } from '@llvs/mcpack';",
      'export const provider = async (): Promise<EmbeddingProvider> => createMiniLMProvider();',
    );
  }
  return `${lines.join('\n')}\n`;
}

/** The peers' declared floor, or the newest release of the floor's major version. */
function sdkVersions(corePkg, which) {
  return Object.entries(corePkg.peerDependencies ?? {}).map(([name, range]) => {
    const floor = range.replace(/^\^/, '');
    return { name, version: which === 'floor' ? floor : floor.split('.')[0] };
  });
}

function smoke(packages, which, work) {
  const label = `SDK ${which}`;
  const project = join(work, `project-${which}`);
  mkdirSync(project);
  writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'release-check-user', private: true, type: 'module' }));
  const core = packages.find((p) => p.key === 'core');
  const sdk = sdkVersions(core.pkg, which);
  const specs = [...packages.map((p) => p.tarball), ...sdk.map((s) => `${s.name}@${s.version}`), 'typescript@~5.8.3', '@types/node@22'];
  const install = run('npm', ['install', '--no-audit', '--no-fund', ...specs], { cwd: project });
  if (!check(install.ok, `${label}: npm install in an empty project`, install.output.slice(-3000))) return;

  const installed = (name) => readJson(join(project, 'node_modules', name, 'package.json')).version;
  for (const p of packages) check(installed(p.spec.name) === p.pkg.version, `${label}: ${p.spec.name} ${p.pkg.version} is installed`);
  for (const s of sdk) {
    const got = installed(s.name);
    check(which === 'floor' ? got === s.version : got.split('.')[0] === s.version, `${label}: ${s.name} ${got}`, `wanted ${s.version}`);
  }

  const keys = packages.map((p) => p.key);
  writeFileSync(join(project, 'server.mjs'), SERVER);
  writeFileSync(join(project, 'client.mjs'), CLIENT(keys.flatMap((key) => IMPORTS[key]).join('\n')));
  const called = run(process.execPath, ['client.mjs'], { cwd: project, timeout: 120_000 });
  check(called.ok && called.stdout.includes('called'), `${label}: packages import, a server starts, a tool is called`, called.output.slice(-3000));

  for (const command of Object.keys(PACKAGES.core.bin)) {
    const help = run(join(project, 'node_modules', '.bin', command), ['--help'], { cwd: project, timeout: 60_000 });
    check(help.ok && help.stdout.includes(command), `${label}: ${command} --help runs`, help.output.slice(-1000));
  }

  writeFileSync(join(project, 'user.ts'), typescriptUser(keys));
  writeFileSync(
    join(project, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: { target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext', strict: true, noEmit: true, types: ['node'], skipLibCheck: false },
      files: ['user.ts'],
    }),
  );
  const tsc = run(join(project, 'node_modules', '.bin', 'tsc'), ['-p', 'tsconfig.json'], { cwd: project });
  check(tsc.ok, `${label}: a TypeScript user compiles`, tsc.output.slice(-3000));
}

// ─── Docs and release notes ──────────────────────────────────────────────────

function checkDocs(repo, work) {
  const siteUrl = /^site_url:\s*(\S+)/m.exec(readFileSync(join(repo, 'mkdocs.yml'), 'utf8'))?.[1] ?? '';
  // GitHub Pages paths are case-sensitive: the lower-case one answers 404.
  check(siteUrl.endsWith(SITE_URL_PATH), `docs: site_url ends ${SITE_URL_PATH}`, siteUrl);
  const built = run('python3', ['-m', 'mkdocs', 'build', '--strict', '--site-dir', join(work, 'site')], { cwd: repo });
  check(built.ok, 'docs: mkdocs build --strict', built.output.slice(-3000));
}

/** The files a reader of the release sees, under the repository. */
function releaseTexts(repo) {
  const out = ['README.md', 'CHANGELOG.md', 'SECURITY.md', 'CONTRIBUTING.md', 'mkdocs.yml'].filter((f) => existsSync(join(repo, f)));
  out.push(...filesUnder(join(repo, 'docs')).filter((f) => f.endsWith('.md')).map((f) => `docs/${f}`));
  out.push(...filesUnder(join(repo, 'overrides')).filter((f) => f.endsWith('.html')).map((f) => `overrides/${f}`));
  if (existsSync(join(repo, 'packages'))) {
    for (const name of readdirSync(join(repo, 'packages'))) {
      if (existsSync(join(repo, 'packages', name, 'README.md'))) out.push(`packages/${name}/README.md`);
    }
  }
  return out;
}

function leftoversIn(label, text) {
  const found = [];
  text.split('\n').forEach((line, index) => {
    // Keep a Changelog's empty heading and its link stay after a release.
    if (/^## \[Unreleased\]\s*$/.test(line) || /^\[Unreleased\]:/.test(line)) return;
    const pattern = LEFTOVERS.find((p) => p.test(line));
    if (pattern) found.push(`${label}:${index + 1} "${pattern.exec(line)[0]}"`);
  });
  return found;
}

const isDate = (text) => !Number.isNaN(Date.parse(text)) && new Date(text).toISOString().startsWith(text);

function checkRelease(release, packages, repo) {
  for (const p of packages) {
    // The embeddings adapter has its own version numbers.
    if (p.key === 'embeddings') check(/^\d+\.\d+\.\d+$/.test(p.pkg.version), `release: ${p.spec.name} has a final version`, p.pkg.version);
    else check(p.pkg.version === release, `release: ${p.spec.name} is ${release}`, `it is ${p.pkg.version}`);
    const notes = ['README.md', 'package.json']
      .filter((f) => p.files.includes(f))
      .flatMap((f) => leftoversIn(f, readFileSync(join(p.root, f), 'utf8')));
    check(notes.length === 0, `release: ${p.spec.name}'s packed files have no left-over note`, notes.slice(0, 5).join('; '));
  }

  const left = releaseTexts(repo).flatMap((f) => leftoversIn(f, readFileSync(join(repo, f), 'utf8')));
  check(left.length === 0, 'release: the docs and notes have no left-over note', `${left.length} found\n        ${left.join('\n        ')}`);

  const changelog = existsSync(join(repo, 'CHANGELOG.md')) ? readFileSync(join(repo, 'CHANGELOG.md'), 'utf8') : '';
  const escaped = release.replaceAll('.', '\\.');
  const dated = new RegExp(`^## \\[${escaped}\\] - (\\d{4}-\\d{2}-\\d{2})\\s*$`, 'm').exec(changelog);
  check(dated !== null && isDate(dated[1]), `release: CHANGELOG has "## [${release}] - <date>"`);
  check(new RegExp(`^\\[${escaped}\\]: https://\\S+`, 'm').test(changelog), `release: CHANGELOG links [${release}]`);
  check(new RegExp(`^\\[Unreleased\\]: \\S+/compare/v${escaped}\\.\\.\\.HEAD\\s*$`, 'm').test(changelog), `release: CHANGELOG compares [Unreleased] from v${release}`);

  const security = existsSync(join(repo, 'SECURITY.md')) ? readFileSync(join(repo, 'SECURITY.md'), 'utf8') : undefined;
  if (!check(security !== undefined, 'release: SECURITY.md exists')) return;
  const row = security.split('\n').find((line) => line.startsWith('|') && /\b1\.1(\.x)?\b/.test(line));
  const until = /\d{4}-\d{2}-\d{2}/.exec(row ?? '')?.[0];
  check(until !== undefined && isDate(until), 'release: SECURITY.md gives 1.1.x an end date', row ?? 'no table row names 1.1');
  const blank = /\bTBD\b|\bTODO\b|YYYY-MM-DD|<date>/i.exec(security)?.[0];
  check(blank === undefined, 'release: SECURITY.md has no placeholder', blank);
}

// ─── Main ────────────────────────────────────────────────────────────────────

function options() {
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        core: { type: 'string' },
        oidc: { type: 'string' },
        embeddings: { type: 'string' },
        from: { type: 'string' },
        sdk: { type: 'string', default: 'both' },
        release: { type: 'string' },
        docs: { type: 'boolean', default: false },
        static: { type: 'boolean', default: false },
        repo: { type: 'string', default: HERE },
        keep: { type: 'boolean', default: false },
      },
    }));
  } catch (error) {
    throw new UsageError(error.message);
  }
  if (!['floor', 'latest', 'both'].includes(values.sdk)) throw new UsageError('--sdk is floor, latest or both');
  if (values.release !== undefined && !/^\d+\.\d+\.\d+$/.test(values.release)) throw new UsageError('--release is a version such as 2.0.0');
  if (values.core === 'none') throw new UsageError('--core cannot be none');
  if (values.from !== undefined && (values.core ?? values.oidc ?? values.embeddings) !== undefined) {
    throw new UsageError('--from cannot be combined with --core, --oidc or --embeddings');
  }
  return values;
}

function main() {
  const values = options();
  const repo = resolve(values.repo);
  const given = values.from === undefined ? values : tarballsIn(values.from);
  const work = mkdtempSync(join(tmpdir(), 'mcpack-release-check-'));
  try {
    console.log(`release check on Node ${process.version}`);
    const packages = Object.entries(PACKAGES)
      .filter(([key]) => given[key] !== 'none')
      .map(([key, spec]) => obtain(key, given[key] ?? join(repo, spec.folder), work));
    const coreVersion = packages[0].pkg.version;
    for (const p of packages) checkPackage(p, values.release ?? coreVersion);
    if (values.release !== undefined) checkRelease(values.release, packages, repo);
    if (values.docs) checkDocs(repo, work);
    if (!values.static) {
      for (const which of values.sdk === 'both' ? ['floor', 'latest'] : [values.sdk]) smoke(packages, which, work);
    }
  } finally {
    if (values.keep) console.log(`kept: ${work}`);
    else rmSync(work, { recursive: true, force: true });
  }
  console.log(failures === 0 ? 'release check: passed' : `release check: ${failures} check(s) FAILED`);
  process.exitCode = failures === 0 ? 0 : 1;
}

try {
  main();
} catch (error) {
  console.error(`release check: ${error.message}`);
  process.exitCode = error instanceof UsageError ? 2 : 1;
}
