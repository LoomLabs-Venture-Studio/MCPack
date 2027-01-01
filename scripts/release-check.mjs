#!/usr/bin/env node
/**
 * The release rehearsal (Phase 22, piece 22-2): check the three packages as
 * a user would get them, without publishing anything.
 *
 * For each package it takes a package folder (built, then packed), a `.tgz`
 * file (as staged packages are downloaded) or a version on npm (downloaded
 * with `npm pack`), so the same checks run before the release, on the staged
 * files and on what npm serves. It then:
 * - reads the files in each tarball, writes them again as `npm pack` does and
 *   refuses any other byte: npm could unpack it to other files than those read;
 * - checks each packed package: file list, `exports`, commands, engines,
 *   peers and dependencies (core has no runtime dependency);
 * - installs them in an empty project with the SDK peers at their floor and
 *   at the latest, starts a server, calls a tool through an SDK client, runs
 *   `mcpack` and `mcpack-approve`, and compiles a small TypeScript user, also
 *   in a project with core's required peer alone. The
 *   files npm installed must be the ones it checked. The embeddings adapter
 *   isn't installed beside a pre-release of core: its peer range takes none.
 *   Once a check of what a package holds or says has failed, nothing is
 *   installed or run. An install that failed on the network is tried again,
 *   twice at most, and each try is said;
 * - for a version on npm, compares npm's own record of the package, which an
 *   install follows for dependencies, with the packed `package.json`;
 * - with `--docs`, builds the docs site strictly (MkDocs must be installed:
 *   `pip install -r scripts/docs-requirements.txt`);
 * - with `--release X.Y.Z`, fails on a version, a date, package metadata or an
 *   "in progress" note that the release left over;
 * - with `--same-as <folder>`, compares the path, bytes and mode of everything
 *   in each package with the tarballs in the folder, packed locally from the
 *   tagged source.
 *
 * Release steps 9 (the staged files) and 11 (what npm serves) run it with
 * `--release X.Y.Z` and `--same-as <folder of local packs>`: without
 * `--same-as`, nothing compares the files with the source.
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
 *   --retry-wait <seconds> before an install that failed on the network is
 *                          tried again (default: 15)
 *   --release <version>    also check that this release is ready (no `none` package)
 *   --same-as <folder>     the same paths, bytes and modes as in the `.tgz` files here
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
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { crc32, inflateRawSync } from 'node:zlib';

const HERE = fileURLToPath(new URL('..', import.meta.url));
const SITE_URL_PATH = '/MCPack/';
const REPOSITORY = 'git+https://github.com/LoomLabs-Venture-Studio/MCPack.git';
/** The adapter's version on npm before this release; its next one must be newer. */
const EMBEDDINGS_PUBLISHED = '1.1.0';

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
  /\buntil (?:[^.\n]|\.(?=\d)){0,30}?(?:released|published)\b/i,
  /\b(?:isn't|is not|not|has not been|has not yet been) (?:yet )?(?:on npm|released|published)\b/i,
  /\bstill to come before 2\.0/i,
  /\brefuses to publish 2\.0/i,
  /llvs-mcpack[\w-]*-1\.1\.\d\.tgz/,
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

// ─── Reading a tarball ───────────────────────────────────────────────────────

/** Unzip a `.tgz` that is one gzip member and nothing after it: readers differ on what follows. */
function gunzipOnly(file) {
  // The ten bytes npm starts with on every system: no name, comment, extra field or time.
  if (file.length < 18 || file.toString('hex', 0, 10) !== '1f8b08000000000002ff') throw new Error("it does not start as npm's gzip files do");
  // The compressed bytes themselves aren't compared with npm's: they differ between versions of zlib.
  const { buffer, engine } = inflateRawSync(file.subarray(10), { info: true });
  const end = 10 + engine.bytesWritten;
  if (file.length !== end + 8) throw new Error('something follows the gzip data');
  if (file.readUInt32LE(end) !== crc32(buffer) || file.readUInt32LE(end + 4) !== buffer.length) throw new Error('its checksum or its length field is wrong');
  return buffer;
}

/**
 * One file as `npm pack` writes it into the tar: header, bytes and padding. The values are those of
 * npm 10.9.2 (which packs our releases), 10.9.9 and 11.21.3: no owner, one fixed time, plain files.
 */
function packed(path, mode, bytes) {
  const octal = (value, length) => `${value.toString(8).padStart(length - 2, '0')} \0`;
  const field = (text, length) => text.padEnd(length, '\0');
  // A path of 100 bytes or more is cut at the last "/" that has at most 155 bytes before it.
  const cut = path.length < 100 ? -1 : path.lastIndexOf('/', 155);
  const header = (checksum) => Buffer.from([
    field(path.slice(cut + 1), 100), octal((mode | 0o600) & 0o755, 8), field('', 16), octal(bytes.length, 12),
    octal(Date.UTC(1985, 9, 26, 8, 15) / 1000, 12), checksum, field('0', 101), field('ustar\x0000', 72),
    octal(0, 8), octal(0, 8), field(path.slice(0, Math.max(cut, 0)), 167),
  ].join(''), 'latin1');
  const sum = header(' '.repeat(8)).reduce((total, byte) => total + byte, 0);
  return Buffer.concat([header(octal(sum, 8)), bytes, Buffer.alloc(-bytes.length & 511)]);
}

/** `npm pack` sorts by extension, then by file name, then by path. */
function npmOrder(a, b) {
  const [x, y] = [a, b].map((path) => [/(\.[^./]*)?$/.exec(path)[0].toLowerCase(), /[^/]*$/.exec(path)[0].toLowerCase(), path]);
  return x[0].localeCompare(y[0], 'en') || x[1].localeCompare(y[1], 'en') || x[2].localeCompare(y[2], 'en');
}

/** A part of a path as `npm pack` writes ours. Not `..`, nothing empty, and nothing that a file system may read as another name. */
const PATH_PART = /^[\w-]+(\.[\w-]+)*$/;

/**
 * What a package's tarball holds, by its path under `package/`, and every reason to refuse it.
 * Only each file's path, mode and bytes are taken from it; every other byte must be the one that
 * `npm pack` writes for them. So nothing in it goes unseen, and only the paths are left to judge.
 */
function readTarball(file) {
  const entries = new Map();
  const problems = [];
  try {
    const tar = gunzipOnly(file);
    /** Every file, and every folder with its "/", by its lower-case form: `a` and `A` are one on many disks. */
    const taken = new Map();
    for (let at = 0; !tar.subarray(at).equals(Buffer.alloc(1024)); ) {
      const text = (from, length) => tar.toString('latin1', at + from, at + from + length).split('\0', 1)[0];
      const path = `${text(345, 155)}/${text(0, 100)}`.replace(/^\//, '');
      const shown = path === '' ? 'the end' : `"${path.replace(/[^ -~]/g, '?')}"`;
      if (text(156, 1) === 'x') throw new Error(`${shown} is a pax record: npm pack writes one for a name that is too long or not plain ASCII, and ours have none`);
      const inside = path.slice(path.indexOf('/') + 1);
      const mode = parseInt(text(100, 8), 8);
      const size = parseInt(text(124, 12), 8);
      // Such a size takes 11 digits: `packed()` would write a header of 513 bytes, which no reader takes.
      if (size >= 8 ** 10) throw new Error(`${shown} says it has 8^10 bytes or more, which npm pack's header has no room for`);
      const bytes = tar.subarray(at + 512, at + 512 + size);
      const again = packed(`package/${inside}`, mode, bytes);
      const differs = again.findIndex((byte, i) => byte !== tar[at + i]);
      if (differs >= 0) throw new Error(`byte ${at + differs} of the tar, in ${shown}, is not what npm pack writes`);

      if (!path.split('/').every((part) => PATH_PART.test(part))) problems.push(`${shown} is an odd name`);
      for (const { index } of `${path}/`.matchAll(/\//g)) {
        const [name, key] = [path.slice(0, index + 1), path.slice(0, index).toLowerCase()];
        if ((taken.get(key) ?? name) !== name) problems.push(`${shown} is one name with "${taken.get(key)}" on some disks`);
        taken.set(key, name);
      }
      if (npmOrder([...entries.keys()].at(-1) ?? '', inside) >= 0) problems.push(`${shown} is there twice, or not in npm's order`);
      entries.set(inside, { mode, bytes });
      at += again.length;
    }
  } catch (error) {
    problems.push(error.message);
  }
  return { entries, problems };
}

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** What differs between two maps of path to a text that stands for what is there. */
function differences(a, b, describe = () => 'differs') {
  return [...new Set([...a.keys(), ...b.keys()])]
    .filter((path) => a.get(path) !== b.get(path))
    .map((path) => `${path} ${!a.has(path) ? 'is missing' : !b.has(path) ? 'is extra' : describe(a.get(path), b.get(path))}`)
    .slice(0, 8)
    .join(', ');
}

// ─── Getting each package as a tarball ───────────────────────────────────────

/** What npm's own record of a version says that an install or a reader goes by. It is sent beside the tarball, so the tarball's checksum doesn't cover it. */
const RECORD = [
  'name', 'version', 'dependencies', 'optionalDependencies', 'peerDependencies', 'peerDependenciesMeta',
  'bundleDependencies', 'bin', 'scripts', 'engines', 'os', 'cpu', 'libc',
];

function checkRecord(name, record, pkg) {
  const plain = (value) =>
    JSON.stringify(value ?? {}, (_key, v) => (v !== null && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort()) : v));
  const differ = RECORD.filter((field) => plain(record[field]) !== plain(pkg[field]));
  check(differ.length === 0, `${name}: npm's record says what the packed package.json does`, differ.map((field) => `${field} is ${plain(record[field])}`).join('; '));
}

/** Turn a source (folder, .tgz, npm version or tag) into an unpacked package, or undefined if its tarball isn't one to unpack. */
function obtain(key, source, work) {
  const spec = PACKAGES[key];
  const out = join(work, key);
  mkdirSync(out);
  const path = resolve(source);
  const isFolder = existsSync(path) && statSync(path).isDirectory();
  let tarball;
  let record;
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
    record = JSON.parse(must('npm', ['view', `${spec.name}@${source}`, '--json'], { cwd: out }).stdout);
  } else {
    throw new UsageError(`--${key}: ${source} is not a folder, a .tgz file or an npm version`);
  }
  tarball ??= join(out, readdirSync(out).find((name) => name.endsWith('.tgz')));
  console.log(`      ${spec.name} from ${isFolder ? 'folder' : source.endsWith('.tgz') ? 'file' : 'npm'} ${source}`);
  const { entries, problems } = readTarball(readFileSync(tarball));
  const what = `${spec.name}: the tar is, byte for byte, what npm pack writes for the files in it`;
  if (!check(problems.length === 0, what, problems.slice(0, 8).join('; '))) return undefined;
  const root = join(out, 'package');
  const files = [...entries.keys()];
  for (const path of files) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), entries.get(path).bytes);
  }
  const pkg = readJson(join(root, 'package.json'));
  if (record !== undefined) checkRecord(spec.name, record, pkg);
  return { key, spec, tarball, root, pkg, files, entries };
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

function checkPackage({ spec, pkg, root, files }, coreVersion) {
  const { name } = spec;
  const has = (target) => typeof target === 'string' && files.includes(target.replace(/^\.\//, ''));
  check(pkg.name === name, `${name}: name`, `it is ${pkg.name}`);
  check(pkg.type === 'module', `${name}: ES module`);
  check(pkg.engines?.node === spec.engines, `${name}: engines.node is ${spec.engines}`, `it is ${pkg.engines?.node}`);

  const extra = files.filter((f) => !(['package.json', 'README.md', 'LICENSE'].includes(f) || /^dist\/.*(\.js|\.d\.ts|\.js\.map|\.d\.ts\.map)$/.test(f)));
  check(extra.length === 0, `${name}: only dist, README.md, LICENSE and package.json are packed`, extra.slice(0, 5).join(', '));
  for (const file of ['README.md', 'LICENSE']) {
    const text = files.includes(file) ? readFileSync(join(root, file), 'utf8') : '';
    check(files.includes(file), `${name}: ${file} is packed`);
    check(!files.includes(file) || text.trim() !== '', `${name}: ${file} is not empty`);
    // npmjs.com shows the README away from the repository: a relative link leads nowhere.
    const relativeLinks = file === 'README.md' ? [...text.matchAll(/\]\((?!https?:|mailto:|#)([^)\s]+)/g)].map((m) => m[1]) : [];
    check(relativeLinks.length === 0, `${name}: README.md has no relative link`, relativeLinks.slice(0, 5).join(', '));
  }
  const untyped = files.filter((f) => f.startsWith('dist/') && f.endsWith('.js') && !files.includes(f.replace(/js$/, 'd.ts')));
  check(untyped.length === 0, `${name}: every .js has its .d.ts`, untyped.slice(0, 5).join(', '));

  const exports = pkg.exports ?? {};
  check(same(Object.keys(exports), spec.exports), `${name}: exports are ${spec.exports.join(', ')}`, `they are ${Object.keys(exports).join(', ')}`);
  for (const [entry, target] of Object.entries(exports)) {
    check(has(target?.types) && has(target?.import), `${name}: export "${entry}" points at packed files`, JSON.stringify(target));
  }
  check(has(pkg.main) && has(pkg.types), `${name}: main and types point at packed files`);

  const bin = pkg.bin ?? {};
  // As JSON, not as text: `["a.js"]` reads as `a.js` there, and npm drops the command.
  const commands = (map) => Object.entries(map).map((entry) => JSON.stringify(entry));
  check(same(commands(bin), commands(spec.bin)), `${name}: commands`, JSON.stringify(bin));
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
    // No core version: core's tarball was refused and no release was named.
    else if (coreVersion !== undefined) check(typeof range === 'string' && satisfies(coreVersion, range), `${name}: peer ${peer} accepts core ${coreVersion}`, `the range is ${range}`);
    check(optional === want.optional, `${name}: peer ${peer} is ${want.optional ? 'optional' : 'required'}`);
  }
  const dependencies = Object.keys(pkg.dependencies ?? {});
  check(same(dependencies, spec.dependencies), `${name}: runtime dependencies are ${spec.dependencies.join(', ') || 'none'}`, dependencies.join(', '));
  const more = ['optionalDependencies', 'bundleDependencies', 'bundledDependencies'].filter(
    // `true` has no keys and bundles every dependency, so for the bundle fields being there is enough.
    (field) => (field === 'optionalDependencies' ? Object.keys(pkg[field] ?? {}).length > 0 : pkg[field] !== undefined),
  );
  check(more.length === 0, `${name}: no optional or bundled dependencies`, more.join(', '));
  const hooks = ['preinstall', 'install', 'postinstall'].filter((hook) => pkg.scripts?.[hook] !== undefined);
  check(hooks.length === 0, `${name}: no install script`, hooks.join(', '));
  // What a package can change about its own upload: npm takes a `tag` field before the command's `--tag next`,
  // makes a command of every file in `directories.bin`, fails a global install on a `man` entry it can't use, and takes any setting in `publishConfig` that the command doesn't give.
  for (const field of ['tag', 'directories', 'man']) check(pkg[field] === undefined, `${name}: package.json has no "${field}"`, `it is ${JSON.stringify(pkg[field])}`);
  const publish = JSON.stringify(pkg.publishConfig ?? {});
  check(['{}', '{"access":"public"}'].includes(publish), `${name}: publishConfig is at most {"access":"public"}`, publish);
}

// ─── What the packed code holds ──────────────────────────────────────────────

/** Imports and re-exports with a specifier: static, side-effect only, and `import()`. */
const STATIC_IMPORT = /^[ \t]*(?:import|export)\b[\w\s{},*$]*?\bfrom[ \t]*['"]([^'"\n]+)['"]|^[ \t]*import[ \t]*['"]([^'"\n]+)['"]/gm;
const DYNAMIC_IMPORT = /\b(?:import|require)\([ \t]*['"]([^'"\n]+)['"]/g;

const SECRETS = [
  [/(?:\/Users|\/home)\/[\w.-]+/, 'a local path'],
  [/\bnpm_[A-Za-z0-9]{30,}/, 'an npm token'],
  [/-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/, 'a private key'],
  [/sourcesContent/, 'sourcesContent'],
];

function scanPackage({ spec, pkg, root, files }) {
  const { name } = spec;
  const declared = new Set([...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.peerDependencies ?? {})]);
  const imports = [];
  const held = [];
  for (const file of files) {
    if (/\.test\./.test(file)) held.push(`${file} (a test file)`);
    const text = readFileSync(join(root, file), 'utf8');
    for (const [pattern, what] of SECRETS) if (pattern.test(text)) held.push(`${file} (${what})`);
    if (!/^dist\/.*(\.js|\.d\.ts)$/.test(file)) continue;
    const code = text.split('\n').map((line) => (/^\s*(\*|\/\/|\/\*)/.test(line) ? '' : line)).join('\n');
    for (const [pattern, dynamic] of [[STATIC_IMPORT, false], [DYNAMIC_IMPORT, true]]) {
      for (const match of code.matchAll(pattern)) {
        const specifier = match[1] ?? match[2];
        if (specifier.startsWith('node:') || specifier.startsWith('.')) continue;
        const dependency = specifier.split('/').slice(0, specifier.startsWith('@') ? 2 : 1).join('/');
        const typeOnly = file.endsWith('.d.ts') || /^\s*(?:import|export) type\b/.test(match[0]);
        if (!declared.has(dependency)) imports.push(`${file} imports ${specifier}, which is not declared`);
        else if (!dynamic && !typeOnly && pkg.peerDependenciesMeta?.[dependency]?.optional === true) {
          imports.push(`${file} imports the optional peer ${specifier} statically`);
        }
      }
    }
  }
  check(imports.length === 0, `${name}: the code imports only what it declares`, imports.slice(0, 5).join('; '));
  check(held.length === 0, `${name}: no local path, token, key, source text or test file is packed`, held.slice(0, 5).join(', '));
}

/** The names a module exports by name, from its source or its `.d.ts`. */
function exportedNames(text) {
  const code = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const names = new Set();
  for (const [, list] of code.matchAll(/^export (?:type )?\{([^}]*)\}/gm)) {
    for (const item of list.replace(/\/\/.*$/gm, '').split(',')) {
      const exported = item.trim().split(/\s+as\s+/).at(-1)?.replace(/^type /, '');
      if (exported) names.add(exported);
    }
  }
  for (const [, declared] of code.matchAll(/^export (?:declare )?(?:async )?(?:function|const|class|interface|type|enum) (\w+)/gm)) names.add(declared);
  return names;
}

/** Against the repository: the version, and every name each entry point's source exports. */
function checkAgainstSource({ spec, pkg, root, files }, repo) {
  const folder = join(repo, spec.folder);
  if (existsSync(join(folder, 'package.json'))) {
    const { version } = readJson(join(folder, 'package.json'));
    check(pkg.version === version, `${spec.name}: the version is the repository's ${version}`, `it is ${pkg.version}`);
  }
  for (const entry of spec.exports) {
    const at = entry === '.' ? 'index' : `${entry.slice(2)}/index`;
    const source = join(folder, 'src', `${at}.ts`);
    if (!existsSync(source) || !files.includes(`dist/${at}.d.ts`)) continue;
    const packed = exportedNames(readFileSync(join(root, 'dist', `${at}.d.ts`), 'utf8'));
    const missing = [...exportedNames(readFileSync(source, 'utf8'))].filter((n) => !packed.has(n));
    check(missing.length === 0, `${spec.name}: "${entry}" exports what its source does`, `missing ${missing.slice(0, 8).join(', ')}`);
  }
}

/** `--same-as`: the same paths, and the same bytes and mode at each, as the local pack. */
function checkSame(p, other) {
  const all = ({ entries }) => new Map([...entries].map(([path, { mode, bytes }]) => [path, `${mode.toString(8)} ${sha256(bytes)}`]));
  // A pack made under another umask has other modes and the same bytes: say which of the two it is.
  const differ = differences(all(p), all(other), (mine, theirs) => {
    const [[mode, hash], [localMode, localHash]] = [mine.split(' '), theirs.split(' ')];
    return hash === localHash ? `differs in mode only (${mode}, ${localMode} in the local pack)` : 'differs';
  });
  check(differ === '', `${p.spec.name}: same files as the local pack`, differ);
}

// ─── The packages in an empty project ────────────────────────────────────────

/** Serve stdio, and on the client's leaving shut the gate down so the journal is complete. */
const SERVE = `
let stopping;
const stop = () => (stopping ??= handle.destroy().then(() => process.exit(0)));
process.stdin.once('end', stop);
process.on('SIGTERM', stop);
await serveStdio();
`;

const ADD_TOOL = `{
  name: 'add_numbers',
  description: 'Add two numbers together',
  inputSchema: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } }, required: ['a', 'b'] },
  handler: async (args) => 'sum=' + (args.a + args.b),
}`;

const ROLES = (tool) => `roles: { agent: { tools: ['${tool}'] } }, defaultRole: 'agent'`;

const BUILD_SERVER = `
import { createMCPackServer } from '@llvs/mcpack';

const { handle, serveStdio } = await createMCPackServer({ name: 'release-check', version: '1.0.0', ${ROLES('add_numbers')}, tools: [${ADD_TOOL}] });
${SERVE}`;

/** A plain SDK server: what `mcpack()` wraps and the proxy starts. */
const PING = `
import { McpServer } from '@modelcontextprotocol/server';
const server = new McpServer({ name: 'ping', version: '1.0.0' });
server.registerTool('ping', { description: 'Ping the server' }, async () => ({ content: [{ type: 'text', text: 'pong' }] }));
`;

const UPSTREAM = `${PING}
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
await server.connect(new StdioServerTransport());
`;

const WRAP_SERVER = `${PING}
import { mcpack } from '@llvs/mcpack';
const { handle, serveStdio } = await mcpack(server, { ${ROLES('ping')} });
${SERVE}`;

const PROXY_SERVER = `
import { createMCPackProxy } from '@llvs/mcpack';
const { handle, serveStdio } = await createMCPackProxy({
  ${ROLES('up.ping')},
  upstreams: [{ id: 'up', transport: 'stdio', command: process.execPath, args: ['upstream.mjs'] }],
});
${SERVE}`;

/** Build mode with keys, a sealed manifest and the journal; writes the manifest first. */
const JOURNAL_SERVER = `
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { createMCPackServer, fileKeyProvider, manifestToolPins } from '@llvs/mcpack';

const tool = ${ADD_TOOL};
const mcpackBin = 'node_modules/@llvs/mcpack/dist/bin/mcpack.js';
execFileSync(process.execPath, [mcpackBin, 'keys', 'init', 'keys.json']);
writeFileSync('manifest.json', JSON.stringify({
  mcpackManifest: 1,
  deployment: { id: 'release-check', generation: 1 },
  evidence: { profile: 'facts' },
  rulebook: { version: 1, planApproverRole: 'agent', planCaps: {}, tools: { add_numbers: { needsPlan: false, sideEffects: 'none' } } },
  tools: manifestToolPins([tool], 'local'),
}));
const hash = execFileSync(process.execPath, [mcpackBin, 'manifest', 'hash', 'manifest.json'], { encoding: 'utf8' }).trim();
const { handle, serveStdio } = await createMCPackServer({
  name: 'release-check', version: '1.0.0', ${ROLES('add_numbers')}, tools: [tool],
  manifest: { file: process.cwd() + '/manifest.json', hash },
  keys: fileKeyProvider({ path: process.cwd() + '/keys.json' }),
  journal: { dir: process.cwd() + '/journal' },
});
${SERVE}`;

/** The HTTP listener starts and refuses a request without a token. */
const HTTP_CHECK = `
import { createMCPackServer } from '@llvs/mcpack';

const port = await new Promise((done) => {
  import('node:net').then(({ createServer }) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => done(port)); });
  });
});
const url = 'http://127.0.0.1:' + port + '/mcp';
const { handle, createHttpListener } = await createMCPackServer({
  name: 'release-check', version: '1.0.0', roles: { agent: { tools: ['add_numbers'] } }, tools: [${ADD_TOOL}],
  identity: {
    issuers: [{ issuer: 'https://id.example', namespace: 'id', tenant: 'single', person: { claim: 'oid' } }],
    resources: { mcp: url },
    verifier: { verifyAccessToken: async () => { throw new Error('no'); } },
  },
  roleMapping: () => 'agent',
});
const listener = await createHttpListener();
await new Promise((done) => listener.server.listen(port, '127.0.0.1', done));
const answer = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
if (answer.status !== 401) throw new Error('HTTP ' + answer.status);
await listener.close();
await handle.destroy();
console.log('called');
process.exit(0);
`;

/** An SDK client that starts `server` and calls `tool`; `imports` imports each installed package. */
const CLIENT = (server, tool, args, expect, imports = '') => `
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
${imports}

const fail = (text) => { console.error(text); process.exit(1); };
const client = new Client({ name: 'release-check-client', version: '1.0.0' });
await client.connect(new StdioClientTransport({ command: process.execPath, args: ['${server}'], stderr: 'inherit' }));
const names = (await client.listTools()).tools.map((tool) => tool.name).sort().join(',');
if (names !== 'call_tool,declare_intent,search_tools') fail('tools/list: ' + names);
const found = await client.callTool({ name: 'search_tools', arguments: { tools: ['${tool}'] } });
if (!JSON.stringify(found).includes('${tool}')) fail('search_tools: ' + JSON.stringify(found));
const answer = await client.callTool({ name: '${tool}', arguments: ${JSON.stringify(args)} });
if (answer.isError === true || !JSON.stringify(answer.content).includes('${expect}')) fail('${tool}: ' + JSON.stringify(answer));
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

/** What a TypeScript user installs beside the packages. */
const COMPILER = ['typescript@~5.8.3', '@types/node@22'];

/** Typecheck {@link typescriptUser} in a project, its libraries' declarations included. */
function compiles(project, keys, what) {
  writeFileSync(join(project, 'user.ts'), typescriptUser(keys));
  writeFileSync(
    join(project, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: { target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext', strict: true, noEmit: true, types: ['node'], skipLibCheck: false },
      files: ['user.ts'],
    }),
  );
  const tsc = run(join(project, 'node_modules', '.bin', 'tsc'), ['-p', 'tsconfig.json'], { cwd: project });
  check(tsc.ok, what, tsc.output.slice(-3000));
}

/** The peers' declared floor, or the newest release of the floor's major version. */
function sdkVersions(corePkg, which) {
  return Object.entries(corePkg.peerDependencies ?? {}).map(([name, range]) => {
    const floor = range.replace(/^\^/, '');
    return { name, version: which === 'floor' ? floor : floor.split('.')[0] };
  });
}

/** What npm and Node call a connection that failed. An HTTP answer isn't one, whatever its status. */
const NETWORK_ERRORS = 'ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|ENOTFOUND|EAI_AGAIN|ERR_SOCKET_TIMEOUT';
const INSTALL_TRIES = 3;

/**
 * The network error a failed `npm install` ended with, if it did: npm's own, or the one a dependency's install script
 * ended with (onnxruntime-node's downloads from a server outside npm; ours have none, which is checked). Only npm's
 * error lines count: a warning about a download that npm tried again itself doesn't say why the install failed.
 */
function networkError(output) {
  const errors = output.split('\n').filter((line) => line.startsWith('npm error ')).join('\n');
  const code = /^npm error code (\S+)$/m.exec(errors)?.[1] ?? '';
  if (new RegExp(`^(?:${NETWORK_ERRORS})$`).test(code)) return code;
  // A number is the exit code of an install script, whose own error Node prints.
  return /^\d+$/.test(code) ? new RegExp(`\\bcode: '(${NETWORK_ERRORS})'`).exec(errors)?.[1] : undefined;
}

/** `npm install` in a new project; again in another new one when it failed on the network, and only then. */
function installIn(project, specs, label, retryWait) {
  for (let tried = 1; ; tried += 1) {
    rmSync(project, { recursive: true, force: true });
    mkdirSync(project);
    writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'release-check-user', private: true, type: 'module' }));
    const install = run('npm', ['install', '--no-audit', '--no-fund', ...specs], { cwd: project });
    const network = install.ok ? undefined : networkError(install.output);
    if (network === undefined || tried === INSTALL_TRIES) return install;
    console.log(`retry ${label}: npm install failed on the network (${network}), try ${tried} of ${INSTALL_TRIES}; again in ${retryWait} s\n${install.output.slice(-3000)}`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, retryWait * 1_000);
  }
}

/** False when npm installed other files than the checked ones: none of them is then run. */
function smoke(packages, which, work, retryWait) {
  const label = `SDK ${which}`;
  const project = join(work, `project-${which}`);
  const core = packages.find((p) => p.key === 'core');
  const sdk = sdkVersions(core.pkg, which);
  const specs = [...packages.map((p) => p.tarball), ...sdk.map((s) => `${s.name}@${s.version}`), ...COMPILER];
  const install = installIn(project, specs, label, retryWait);
  if (!check(install.ok, `${label}: npm install in an empty project`, install.output.slice(-3000))) return true;

  const installed = (name) => readJson(join(project, 'node_modules', name, 'package.json')).version;
  let asChecked = true;
  for (const p of packages) {
    check(installed(p.spec.name) === p.pkg.version, `${label}: ${p.spec.name} ${p.pkg.version} is installed`);
    const at = join(project, 'node_modules', p.spec.name);
    const there = filesUnder(at).filter((f) => !f.startsWith('node_modules/'));
    const differ = differences(
      new Map(there.map((f) => [f, sha256(readFileSync(join(at, f)))])),
      new Map(p.files.map((f) => [f, sha256(p.entries.get(f).bytes)])),
    );
    if (!check(differ === '', `${label}: npm installed the files of ${p.spec.name} that were checked`, differ)) asChecked = false;
  }
  if (!asChecked) return false;
  for (const s of sdk) {
    const got = installed(s.name);
    check(which === 'floor' ? got === s.version : got.split('.')[0] === s.version, `${label}: ${s.name} ${got}`, `wanted ${s.version}`);
  }

  const keys = packages.map((p) => p.key);
  const script = (file, text) => writeFileSync(join(project, file), text);
  const node = (file) => run(process.execPath, [file], { cwd: project, timeout: 120_000 });
  const works = (file, what) => {
    const result = node(file);
    check(result.ok && result.stdout.includes('called'), `${label}: ${what}`, result.output.slice(-3000));
    return result.ok;
  };
  script('upstream.mjs', UPSTREAM);
  const sum = ['add_numbers', { a: 2, b: 3 }, 'sum=5'];
  const ping = ['ping', {}, 'pong'];
  for (const [mode, server, call, what, imports] of [
    ['build', BUILD_SERVER, sum, 'packages import, a server starts, a tool is called', keys.flatMap((key) => IMPORTS[key]).join('\n')],
    ['wrap', WRAP_SERVER, ping, 'mcpack() wraps a server and a tool is called'],
    ['proxy', PROXY_SERVER, ['up.ping', {}, 'pong'], 'createMCPackProxy() starts and a tool is called'],
    ['journal', JOURNAL_SERVER, sum, 'a call with keys, a manifest and the journal'],
  ]) {
    script(`${mode}-server.mjs`, server);
    script(`${mode}-client.mjs`, CLIENT(`${mode}-server.mjs`, ...call, imports));
    works(`${mode}-client.mjs`, what);
  }
  const verify = run(join(project, 'node_modules', '.bin', 'mcpack'), ['journal', 'verify', join(project, 'journal')], { cwd: project });
  check(verify.ok, `${label}: mcpack journal verify reads that journal`, verify.output.slice(-2000));
  script('http.mjs', HTTP_CHECK);
  works('http.mjs', 'the HTTP listener starts and refuses a request without a token');

  // The core with only its required peer: a static import of an optional one fails here.
  const bare = join(work, `bare-${which}`);
  mkdirSync(bare);
  writeFileSync(join(bare, 'package.json'), JSON.stringify({ name: 'release-check-bare', private: true, type: 'module' }));
  const server = sdk.find((s) => s.name === '@modelcontextprotocol/server');
  const added = run('npm', ['install', '--no-audit', '--no-fund', core.tarball, `${server.name}@${server.version}`, ...COMPILER], { cwd: bare });
  writeFileSync(join(bare, 'import.mjs'), "import '@llvs/mcpack';\nimport '@llvs/mcpack/conformance';\n");
  const imported = added.ok ? run(process.execPath, ['import.mjs'], { cwd: bare, timeout: 60_000 }) : added;
  const optional = ['client', 'node'].filter((n) => existsSync(join(bare, 'node_modules', '@modelcontextprotocol', n)));
  check(imported.ok && optional.length === 0, `${label}: the core imports with the server peer alone`, `${optional.join(', ')} ${imported.output.slice(-2000)}`);
  // Nor may a published declaration name one: with `skipLibCheck: false` that user couldn't compile.
  if (added.ok) compiles(bare, [], `${label}: a TypeScript user with the server peer alone compiles`);

  for (const command of Object.keys(PACKAGES.core.bin)) {
    const help = run(join(project, 'node_modules', '.bin', command), ['--help'], { cwd: project, timeout: 60_000 });
    check(help.ok && help.stdout.includes(command), `${label}: ${command} --help runs`, help.output.slice(-1000));
  }

  compiles(project, keys, `${label}: a TypeScript user compiles`);
  return true;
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
  // Keep a Changelog's empty heading and its link stay after a release. Bold marks and hard
  // line breaks within a paragraph don't hide a note.
  const joined = text
    .replace(/^## \[Unreleased\][ \t]*$|^\[Unreleased\]:.*$/gm, '')
    .replaceAll('**', '')
    .replace(/(?<=\S)[ \t]*\n[ \t>]*(?=[^\s>])/g, '\u0001');
  const found = [];
  const flat = joined.replaceAll('\u0001', ' ');
  for (const pattern of LEFTOVERS) {
    for (const match of flat.matchAll(new RegExp(pattern.source, `g${pattern.flags}`))) {
      // Every joined or kept line break before the match counts as a line.
      const line = joined.slice(0, match.index).split(/[\n\u0001]/).length;
      found.push(`${label}:${line} "${match[0]}"`);
    }
  }
  return [...new Set(found)];
}

const isDate = (text) => !Number.isNaN(Date.parse(text)) && new Date(text).toISOString().startsWith(text);

const newer = (a, b) => a.localeCompare(b, 'en', { numeric: true }) > 0;

function checkRelease(release, packages, repo) {
  for (const p of packages) {
    const { pkg } = p;
    const { name } = p.spec;
    check(pkg.license === 'MIT', `release: ${name}'s license is MIT`, `it is ${pkg.license}`);
    check(pkg.repository?.url === REPOSITORY, `release: ${name}'s repository is ${REPOSITORY}`, `it is ${pkg.repository?.url}`);
    check(pkg.private === undefined, `release: ${name} is not private`);
    // The embeddings adapter has its own version numbers.
    if (p.key === 'embeddings') {
      const ok = /^\d+\.\d+\.\d+$/.test(pkg.version) && newer(pkg.version, EMBEDDINGS_PUBLISHED);
      check(ok, `release: ${name} has a final version newer than ${EMBEDDINGS_PUBLISHED}`, `it is ${pkg.version}`);
    } else check(p.pkg.version === release, `release: ${p.spec.name} is ${release}`, `it is ${p.pkg.version}`);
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
  const released = dated?.[1];
  check(!until || !released || until > released, `release: SECURITY.md's 1.1.x end date is after ${release}'s date`, `${until} is not after ${released}`);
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
        'retry-wait': { type: 'string', default: '15' },
        release: { type: 'string' },
        'same-as': { type: 'string' },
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
  if (!/^\d{1,3}$/.test(values['retry-wait'])) throw new UsageError('--retry-wait is a number of seconds, 0 to 999');
  if (values.release !== undefined && !/^\d+\.\d+\.\d+$/.test(values.release)) throw new UsageError('--release is a version such as 2.0.0');
  if (values.release !== undefined && [values.oidc, values.embeddings].includes('none')) {
    throw new UsageError('--release checks all three packages: none is not allowed');
  }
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
  const local = values['same-as'] === undefined ? undefined : tarballsIn(values['same-as']);
  const work = mkdtempSync(join(tmpdir(), 'mcpack-release-check-'));
  try {
    console.log(`release check on Node ${process.version}`);
    const packages = Object.entries(PACKAGES)
      .filter(([key]) => given[key] !== 'none')
      .map(([key, spec]) => obtain(key, given[key] ?? join(repo, spec.folder), work));
    const other = join(work, 'same-as');
    mkdirSync(other);
    const locals = local === undefined ? [] : packages.map((p) => p && obtain(p.key, local[p.key], other));
    // A refused tarball has nothing more to read; every other package is still checked.
    const refused = [...packages, ...locals].includes(undefined);
    const readable = packages.filter(Boolean);
    const coreVersion = packages[0]?.pkg.version;
    for (const p of readable) {
      checkPackage(p, values.release ?? coreVersion);
      scanPackage(p);
      checkAgainstSource(p, repo);
    }
    locals.forEach((pack, i) => pack && packages[i] && checkSame(packages[i], pack));
    if (values.release !== undefined) checkRelease(values.release, readable, repo);
    // Every failure so far is about what a package holds or says. The docs' come after.
    const untrusted = failures > 0 || refused;
    if (values.docs) checkDocs(repo, work);
    if (untrusted && (refused || !values.static)) {
      console.log(`not installed: ${refused ? 'a tarball was refused, so what it holds was not checked' : 'a check of the packages failed'}`);
    } else if (!values.static) {
      // The adapter's range `^2.0.0` takes no pre-release: npm would refuse to install both.
      const together = packages.filter((p) => p.key !== 'embeddings' || !coreVersion.includes('-'));
      for (const which of values.sdk === 'both' ? ['floor', 'latest'] : [values.sdk]) {
        if (!smoke(together, which, work, Number(values['retry-wait']))) {
          console.log('not installed: npm wrote other files than the checked ones, so nothing more is installed or run');
          break;
        }
      }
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
