/**
 * The sets of paths the `owner` and `mode` checks judge (21A-12a; contracts draft §1.4, "The private set" and "The
 * trusted set"), built from the configuration snapshot, and the one walk both checks share.
 *
 * The private set (the gate user's, no group or other access): the journal directory and every entry below it (its
 * `JOURNAL_SUBDIRS` included); `fileKeyProvider`'s key-file directory, and the key file's type, that it isn't a link, and its macOS ACLs; the manifest;
 * `config.enforce.paths`; a reference file sink's directory and its entries when it lies outside the journal; and
 * each proxy upstream's `secretFiles` or `secretHeaders` files and their directories (21A-13a and 21B, through
 * {@link PATH_CONTRIBUTORS}). The key file, those credential files and their directories are marked `secret`, and nothing
 * else is: a sticky directory of root's in memory may be above them (`src/enforce/walk.ts`).
 *
 * The trusted set (root's, not writable by group or others): `process.execPath`; `launcher.wrapper` and
 * `serviceFile`; each `PATH` directory of `launcher.env`; each proxy upstream's absolute `command` or `caFile`; and the code trees,
 * walked in full: the script's directory and MCPack's own package directory, with every existing `node_modules` in
 * each and in each of their ancestors up to `/` and each ancestor's `package.json`; CommonJS's global folders
 * (`$HOME/.node_modules`, `$HOME/.node_libraries`, `<prefix>/lib/node`) when present; and the code trees that depend on
 * a proxy upstream (`upstreamCode`, a second Node: 21A-13b, through {@link PATH_CONTRIBUTORS}).
 *
 * The launch facts come from the snapshot: in enforce mode the `launcher` check requires the process's working
 * directory, command line and environment to equal `config.enforce.launcher`'s, so `PATH`, `HOME` and the script are
 * read there. Without `config.enforce` (watch mode) they aren't known, and the paths they name aren't judged; the
 * `launcher` check fails for it.
 *
 * @since v2.0 (Phase 21)
 */
import { posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fileSinkDirectory } from '../evidence/file-sink.js';
import { judgeUpstreams } from './checks/upstream.js';
import type { UpstreamIo, UpstreamLaunch } from './checks/upstream.js';
import type { EnforceSnapshot } from './config.js';
import { scanNodeOptions } from './node-options.js';
import { snapshotFacts } from './snapshot.js';
import { storageOf } from './storage.js';
import type { StorageIo } from './storage.js';
import { inside, judgePaths, systemLstat, systemReaddir, systemText } from './walk.js';
import type { PathError, PathIo, PathSets, PathStat, PathSubject, PathVerdicts, PrivatePath, TrustedPath } from './walk.js';

/**
 * What the walk needs to know of the gate's process: each read from the process unless the seam gives it.
 *
 * @since v2.0 (Phase 21)
 */
export interface PathFacts {
  /** `process.platform`: the walk judges `linux` and `darwin`; any other fails both checks. */
  readonly platform: string;
  /** On Linux: whether WSL's marks are found (`'unreadable'`: a mark couldn't be read; judged as WSL). */
  readonly wsl: boolean | 'unreadable';
  /** `process.geteuid()`: the user the gate's files must belong to, unless the input names a subject. */
  readonly uid: number | undefined;
  /** `process.execPath`. */
  readonly execPath: string;
  /** `process.cwd()`: what a relative key-file path is read against. */
  readonly cwd: string;
  /** MCPack's own package directory, from `import.meta.url`. */
  readonly packageDir: string;
}

/** The seam members the path checks read (`src/enforce/io.ts` declares them for the gate). */
export interface PathCheckIo extends PathIo, StorageIo {
  readonly pathFacts?: Partial<PathFacts>;
}

/** What the path checks read of the check's input. */
export interface PathCheckInput {
  readonly enforce: EnforceSnapshot | undefined;
  /** The configuration snapshot (`src/enforce/snapshot.ts`); undefined: only `config.enforce`'s paths are known. */
  readonly config?: object;
  /** Whose the private set must be: the process's own user by default; `mcpack enforce check --gate-user`'s (21A-15). */
  readonly subject?: PathSubject;
  /** Trusted roots the gate's own configuration doesn't name: `mcpack enforce check --upstream-code` (21A-15). */
  readonly extraTrusted?: readonly TrustedPath[];
  /** Credential files the gate's own configuration doesn't name: `mcpack enforce check --secret`. */
  readonly extraSecrets?: readonly string[];
}

/**
 * The script element of `config.enforce.launcher.command` (§1.2: element 0 is `process.execPath`, then Node's
 * options, ended by `--` or by the first element that isn't one, then the script), as the allow-list reads it
 * (`src/enforce/node-options.ts`, shared with the `launcher` check). Undefined when there is none, or when an option
 * isn't on the list: the `launcher` check fails then, and judges the command itself.
 */
export function scriptOf(command: readonly string[]): string | undefined {
  const scan = scanNodeOptions(command, 1);
  return scan.kind === 'script' ? command[scan.index] : undefined;
}

/** The reads WSL's marks take. */
export interface WslReads {
  readonly text: (path: string) => string | PathError;
  readonly readdir: (path: string) => readonly string[] | PathError;
  readonly lstat: (path: string) => PathStat | PathError;
}

const SYSTEM_WSL_READS: WslReads = { text: systemText, readdir: systemReaddir, lstat: systemLstat };

/**
 * WSL's marks (as the `wsl` check reads them, draft §1.4): `osrelease` or `/proc/version` holding `WSL` or
 * `microsoft`, an entry of `/proc/sys/fs/binfmt_misc/` starting `WSLInterop` (any case), or `/run/WSL`. A mark found is
 * WSL; one that can't be read (other than missing) is `'unreadable'`, which the walk judges as WSL.
 */
export function detectWsl(reads: WslReads = SYSTEM_WSL_READS): boolean | 'unreadable' {
  const absent = (code: string): boolean => code === 'ENOENT' || code === 'ENOTDIR';
  let unreadable = false;
  for (const path of ['/proc/sys/kernel/osrelease', '/proc/version']) {
    const text = reads.text(path);
    if (typeof text === 'string') {
      if (/wsl|microsoft/i.test(text)) return true;
    } else if (!absent(text.error)) unreadable = true;
  }
  const entries = reads.readdir('/proc/sys/fs/binfmt_misc');
  if (Array.isArray(entries)) {
    if ((entries as readonly string[]).some((name) => /^wslinterop/i.test(name))) return true;
  } else if (!absent((entries as PathError).error)) unreadable = true;
  const run = reads.lstat('/run/WSL');
  if (!('error' in run)) return true;
  return unreadable || !absent(run.error) ? 'unreadable' : false;
}

/** The process's facts, each replaced by the seam's when given. */
export function pathFactsOf(io: PathCheckIo): PathFacts {
  const given = io.pathFacts ?? {};
  const platform = given.platform ?? process.platform;
  return {
    platform,
    wsl: given.wsl ?? (platform === 'linux' ? detectWsl() : false),
    uid: 'uid' in given ? given.uid : process.geteuid?.(),
    execPath: given.execPath ?? process.execPath,
    cwd: given.cwd ?? process.cwd(),
    packageDir: given.packageDir ?? posix.resolve(fileURLToPath(new URL('../..', import.meta.url))),
  };
}

/**
 * Where a contributor adds to the sets. 21A-13a adds each proxy upstream's `secretFiles` and their directories with
 * `addPrivatePaths`; 21A-13b the `upstreamCode` roots and an upstream's code trees with `addTrustedRoots`.
 *
 * @since v2.0 (Phase 21)
 */
export interface PathSetBuilder {
  addPrivatePaths(entries: readonly PrivatePath[]): void;
  addTrustedRoots(entries: readonly TrustedPath[]): void;
}

/**
 * What a contributor reads: the snapshot, `config.enforce` as normalised, the gate process's facts, and the `upstream`
 * check's judgment of each proxy upstream (21A-13b; undefined: nothing to add).
 */
export interface PathContext {
  readonly config: Readonly<Record<string, unknown>>;
  readonly enforce: EnforceSnapshot | undefined;
  readonly gate: PathFacts;
  readonly upstream?: UpstreamLaunch;
}

/** One contributor to the sets. */
export type PathContributor = (context: PathContext, builder: PathSetBuilder) => void;

function member(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null && Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/**
 * A file's path as its reader opens it: as written, a relative one below the working directory. Never folded with
 * `resolve`: behind a link, a `..` leads to the parent of the directory the link leads to.
 */
export function asOpened(path: string, cwd: string): string {
  return path.startsWith('/') ? path : `${cwd}/${path}`;
}

/** The gate's own private paths (draft §1.4, "The private set"). */
const gatePrivatePaths: PathContributor = ({ config, enforce, gate }, builder) => {
  const journalDir = nonEmpty(member(config.journal, 'dir'));
  if (journalDir !== undefined) {
    // As given, and folded: the journal is made and opened there (`prepareJournalDir`).
    const places = new Set([journalDir, posix.normalize(journalDir)]);
    builder.addPrivatePaths([...places].map((path) => ({ path, kind: 'tree' as const, mayBeMissing: true })));
  }
  const keyFile = snapshotFacts(config).keyFilePath;
  if (keyFile !== undefined) {
    const opened = asOpened(keyFile, gate.cwd);
    builder.addPrivatePaths([
      { path: posix.dirname(opened), kind: 'leaf', secret: true },
      { path: opened, kind: 'acl', secret: true, regularFile: true },
    ]);
  }
  const manifest = nonEmpty(member(config.manifest, 'file'));
  if (manifest !== undefined) builder.addPrivatePaths([{ path: manifest, kind: 'leaf' }]);
  builder.addPrivatePaths((enforce?.paths ?? []).map((path) => ({ path, kind: 'leaf' as const })));
  const sinkDir = fileSinkDirectory(member(config.evidence, 'sink'));
  if (sinkDir !== undefined && (journalDir === undefined || !inside(posix.resolve(sinkDir), posix.resolve('/', journalDir)))) {
    builder.addPrivatePaths([{ path: sinkDir, kind: 'tree' }]);
  }
};

/** The gate's own trusted paths and code trees (draft §1.4, "The trusted set"). */
const gateTrustedPaths: PathContributor = ({ config, enforce, gate }, builder) => {
  builder.addTrustedRoots([{ path: gate.execPath, kind: 'leaf' }]);
  const launcher = enforce?.launcher;
  if (launcher !== undefined) {
    if (launcher.wrapper !== undefined) builder.addTrustedRoots([{ path: launcher.wrapper, kind: 'leaf' }]);
    if (launcher.serviceFile !== undefined) builder.addTrustedRoots([{ path: launcher.serviceFile, kind: 'leaf' }]);
    const path = launcher.env.PATH;
    if (path !== undefined) builder.addTrustedRoots(path.split(':').map((dir) => ({ path: dir, kind: 'leaf' as const })));
  }
  const upstreams = member(config, 'upstreams');
  for (const upstream of Array.isArray(upstreams) ? upstreams : []) {
    // A relative or bare command is the `upstream` check's to refuse (21A-13b).
    const command = nonEmpty(member(upstream, 'command'));
    if (command?.startsWith('/') === true) builder.addTrustedRoots([{ path: command, kind: 'leaf' }]);
  }
  const script = launcher === undefined ? undefined : scriptOf(launcher.command);
  if (script !== undefined) builder.addTrustedRoots([{ path: posix.dirname(script), kind: 'tree', nodeScope: true }]);
  builder.addTrustedRoots([{ path: gate.packageDir, kind: 'tree', nodeScope: true }]);
  const home = nonEmpty(launcher?.env.HOME);
  if (home !== undefined) {
    builder.addTrustedRoots([
      { path: posix.join(home, '.node_modules'), kind: 'tree', optional: true },
      { path: posix.join(home, '.node_libraries'), kind: 'tree', optional: true },
    ]);
  }
  builder.addTrustedRoots([{ path: posix.join(posix.resolve(gate.execPath, '..', '..'), 'lib', 'node'), kind: 'tree', optional: true }]);
};

/** A credential's file and its directory, the directory first. */
function secretFile(path: string): readonly PrivatePath[] {
  return [
    { path: posix.dirname(path), kind: 'leaf', secret: true },
    { path, kind: 'leaf', secret: true, regularFile: true },
  ];
}

/**
 * Each proxy upstream's secret files and their directories (21A-13a; draft §1.3 "A proxy upstream's credentials",
 * §1.4 "The private set"): the directory first, so its parents are judged before the file. The gate reads each file
 * only after the check (§1.5 step 3), so in enforce mode a file whose directory another user owns or can write is
 * refused before it is opened.
 */
const upstreamSecretFiles: PathContributor = ({ config }, builder) => {
  const upstreams = member(config, 'upstreams');
  for (const upstream of Array.isArray(upstreams) ? upstreams : []) {
    const files = member(upstream, 'secretFiles');
    if (typeof files !== 'object' || files === null) continue;
    for (const name of Object.keys(files)) {
      const path = nonEmpty(member(files, name));
      if (path !== undefined) builder.addPrivatePaths(secretFile(path));
    }
  }
};

/**
 * An HTTP upstream's files (21B contracts §5.2), judged as {@link upstreamSecretFiles} judges a stdio upstream's: each
 * credential file and its directory are the gate user's; the CA file is root's and not a link, as startup's own read
 * of it wants (`src/http-upstream.ts`).
 */
const httpUpstreamFiles: PathContributor = ({ config }, builder) => {
  const upstreams = member(config, 'upstreams');
  for (const upstream of Array.isArray(upstreams) ? upstreams : []) {
    const headers = member(upstream, 'secretHeaders');
    for (const name of typeof headers === 'object' && headers !== null ? Object.keys(headers) : []) {
      const path = nonEmpty(member(member(headers, name), 'file'));
      if (path !== undefined) builder.addPrivatePaths(secretFile(path));
    }
    const ca = nonEmpty(member(upstream, 'caFile'));
    if (ca !== undefined) builder.addTrustedRoots([caFilePath(ca)]);
  }
};

/** A CA file in the trusted set: the gate's own (`caFile`), or `mcpack enforce check --ca`'s. */
export function caFilePath(path: string): TrustedPath {
  return { path, kind: 'leaf', regularFile: true };
}

/**
 * Each proxy upstream's code trees and operands (21A-13b; draft §1.3 "A proxy upstream's launch chain", §1.4): the
 * `upstreamCode` roots and the directories of the files it names, the entry point and its directory, the selected
 * Node's `<prefix>/lib/node`, the CommonJS global folders under the upstream's `HOME`, a declared program and its `code`
 * paths (board decision of 2026-12-16), and the upstream's `cwd` and existing arguments by owner. The `upstream` check
 * found them (`src/enforce/checks/upstream.ts`).
 */
const upstreamLaunchPaths: PathContributor = ({ upstream }, builder) => {
  if (upstream === undefined) return;
  builder.addTrustedRoots(upstream.trusted);
  builder.addPrivatePaths(upstream.private);
};

/**
 * Everything that adds to the sets, in the order judged. 21A-13a, 21A-13b and 21B each add one entry here.
 *
 * @since v2.0 (Phase 21)
 */
export const PATH_CONTRIBUTORS: readonly PathContributor[] = Object.freeze([
  gatePrivatePaths,
  gateTrustedPaths,
  upstreamSecretFiles,
  httpUpstreamFiles,
  upstreamLaunchPaths,
]);

/**
 * Both sets for one configuration snapshot.
 *
 * @since v2.0 (Phase 21)
 */
export function gatePathSets(context: PathContext, contributors: readonly PathContributor[] = PATH_CONTRIBUTORS): PathSets {
  const privatePaths: PrivatePath[] = [];
  const trusted: TrustedPath[] = [];
  const builder: PathSetBuilder = {
    addPrivatePaths: (entries) => privatePaths.push(...entries),
    addTrustedRoots: (entries) => trusted.push(...entries),
  };
  for (const contribute of contributors) contribute(context, builder);
  return Object.freeze({ private: Object.freeze(privatePaths), trusted: Object.freeze(trusted) });
}

const NO_CONFIG: Readonly<Record<string, unknown>> = Object.freeze({});

/** Each check run's verdicts, so `owner` and `mode` share one walk: by input, then by seam. */
const VERDICTS = new WeakMap<object, WeakMap<object, PathVerdicts>>();

/** Each check run's judgment of the proxy upstreams, so the walk and the `upstream` check share it: by input, then by seam. */
const LAUNCHES = new WeakMap<object, WeakMap<object, UpstreamLaunch>>();

/**
 * The `upstream` check's judgment for one check run (21A-13b), made once: the walk adds what it found to the sets,
 * and the check reports its failure. `gate`: the process's facts when the caller has read them.
 *
 * @since v2.0 (Phase 21)
 */
export function upstreamLaunch(input: PathCheckInput, io: UpstreamIo, gate?: PathFacts): UpstreamLaunch {
  let byIo = LAUNCHES.get(input);
  if (byIo === undefined) {
    byIo = new WeakMap();
    LAUNCHES.set(input, byIo);
  }
  let launch = byIo.get(io);
  if (launch === undefined) {
    launch = judgeUpstreams(input, io, () => gate ?? pathFactsOf(io));
    byIo.set(io, launch);
  }
  return launch;
}

function codeOf(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : 'error';
}

/** Both checks failed by one finding, before any path is judged. */
function unexaminable(code: string): PathVerdicts {
  const finding = Object.freeze({ kind: 'unexaminable' as const, path: '/', code });
  return Object.freeze({ paths: 0, owner: finding, mode: finding });
}

function walk(input: PathCheckInput, io: PathCheckIo): PathVerdicts {
  try {
    const gate = pathFactsOf(io);
    const uid = input.subject?.uid ?? gate.uid;
    if (uid === undefined) return unexaminable('no user ID');
    const config = (input.config ?? NO_CONFIG) as Readonly<Record<string, unknown>>;
    const gated = gatePathSets({ config, enforce: input.enforce, gate, upstream: upstreamLaunch(input, io, gate) });
    const sets: PathSets = Object.freeze({
      private: Object.freeze([...gated.private, ...(input.extraSecrets ?? []).flatMap(secretFile)]),
      trusted: Object.freeze([...gated.trusted, ...(input.extraTrusted ?? [])]),
    });
    const inMemory = (dir: string): boolean => storageOf(dir, io) === 'memory';
    return judgePaths(sets, { uid }, { platform: gate.platform, wsl: gate.wsl, inMemory }, io);
  } catch (error) {
    // A check never throws: a read that threw instead of answering fails both, as one that can't be examined.
    return unexaminable(codeOf(error));
  }
}

/**
 * The verdicts of one check run: both sets judged once, whichever of `owner` and `mode` asks first.
 *
 * @since v2.0 (Phase 21)
 */
export function pathVerdicts(input: PathCheckInput, io: PathCheckIo): PathVerdicts {
  let byIo = VERDICTS.get(input);
  if (byIo === undefined) {
    byIo = new WeakMap();
    VERDICTS.set(input, byIo);
  }
  let verdicts = byIo.get(io);
  if (verdicts === undefined) {
    verdicts = walk(input, io);
    byIo.set(io, verdicts);
  }
  return verdicts;
}
