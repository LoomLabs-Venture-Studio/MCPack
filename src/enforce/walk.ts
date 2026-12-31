/**
 * The path walk behind the `owner` and `mode` checks (21A-12a; contracts draft §1.4: the `owner` and `mode` rows, "The
 * private set", "The trusted set" and "Each path"; T-J5).
 *
 * Every path is walked as the kernel resolves it: each component as given is `lstat`ed from `/` down, a `..` goes to
 * the parent of where the walk physically is, and a symbolic link is followed one hop at a time (`readlink`, at most
 * 40 hops), each hop's target walked the same way. A directory passed through is a component: root's (or, among a
 * private path's parents, the gate user's) and not writable by group or others, the sticky `/tmp` included; only above a
 * secret's file may it be a sticky directory of root's in memory, such as `/dev/shm` ({@link PrivatePath.secret}). A link
 * met on the way is judged by its owner and by its parent, a component already judged; its own mode bits never are
 * (Linux shows every link as 0777). So `/bin`, a root-owned 0777 link in the root-owned `/`, passes, as do macOS's
 * `/var` and `/tmp`.
 *
 * Then the leaf: a private path is the gate user's with no group or other access and is never a link; a private tree
 * (the journal directory, a reference file sink's directory) is that and every entry below it, no links, directories
 * exactly 0700; a trusted path is root's and not writable by group or others (a CA file is a regular file, never a link); a code tree is a trusted directory and
 * every entry below it, its links followed only into the trusted roots, at most 100,000 entries in all.
 *
 * It fails closed: a path that can't be examined (an error other than a vanished entry, a file type other than a file,
 * a directory or, in the private set, a socket, a name that isn't UTF-8), a listing that can't be read, on WSL a
 * mount table that can't be read or a file system that isn't classified as Linux storage, and on macOS an ACL that
 * can't be listed or read fail. Both checks are judged in one walk, which stops once each has failed.
 *
 * Reads go through the seam's members (draft §1.10): tests give fixture trees and fake stat results, never the
 * real system's ownership.
 *
 * @since v2.0 (Phase 21)
 */
import { lstatSync, readdirSync, readFileSync, readlinkSync } from 'node:fs';
import type { BigIntStats } from 'node:fs';
import { posix } from 'node:path';
import { escapeForDisplay } from '../display.js';
import { judgeAcl, queryMacAcls } from './acl-macos.js';
import type { AclTest } from './acl-macos.js';

/** What `lstat` tells the walk about one path. */
export type PathType = 'file' | 'directory' | 'symlink' | 'socket' | 'fifo' | 'block' | 'character' | 'unknown';

/**
 * One `lstat` answer: the path's type, owner and mode (`st_mode`), and on macOS its device and inode (the ACL listing
 * is matched to paths by inode). Decimal strings, so a 64-bit inode keeps every digit.
 */
export interface PathStat {
  readonly type: PathType;
  readonly uid: number;
  readonly mode: number;
  readonly dev?: string;
  readonly ino?: string;
}

/** A read that failed: the error's code (`ENOENT`, `EACCES`, …). */
export interface PathError {
  readonly error: string;
}

/** One path whose macOS ACL is wanted. */
export interface AclQuery {
  readonly path: string;
  readonly dev?: string;
  readonly ino?: string;
}

/** A path's ACL entry lines as `/bin/ls -lde` prints them (`0: group:everyone deny delete`), or `'unreadable'`. */
export type AclAnswer = readonly string[] | 'unreadable';

/**
 * The reads the path checks make (draft §1.10), each replaceable by a test. Absent, each reads the system.
 */
export interface PathIo {
  readonly lstat?: (path: string) => PathStat | PathError;
  readonly readlink?: (path: string) => string | PathError;
  readonly readdir?: (path: string) => readonly string[] | PathError;
  readonly macAcls?: (queries: readonly AclQuery[]) => ReadonlyMap<string, AclAnswer>;
  readonly mountinfo?: () => string | PathError;
}

/**
 * The upstream argument an entry of the sets is judged for: one whose path doesn't exist yet, so its nearest existing
 * directory is judged in its place (21A-fix19). A failure found while judging that directory, or one above it, names it.
 *
 * @since v2.0 (Phase 21)
 */
export interface MissingArgument {
  /** The upstream's ID, already display-escaped. */
  readonly upstream: string;
  /** The argument's place in `upstreams[].args` as configured, from 0. */
  readonly index: number;
  /** The path judged, when the argument is a plain absolute path; absent otherwise: its text may hold a secret (21A-fix20). */
  readonly path?: string;
}

/**
 * A path the gate user must own with no group or other access (draft §1.4, "The private set").
 *
 * @since v2.0 (Phase 21)
 */
export interface PrivatePath {
  readonly path: string;
  /**
   * `leaf`: the path itself. `tree`: a directory, mode 0700, and every existing entry below it (no links, files
   * without group or other bits, directories 0700): the journal directory, a reference file sink's directory. `acl`:
   * only its macOS ACLs, that it isn't a link, and `regularFile` (the key file: the rest is its provider's to check).
   */
  readonly kind: 'leaf' | 'tree' | 'acl';
  /** It may not exist yet: then its parent, a component, is what is judged (the journal directory before creation). */
  readonly mayBeMissing?: boolean;
  /**
   * A key's or credential's file, or its directory. A directory **above** it may be writable by others when it is
   * root's, in memory and sticky: there only an entry's owner or root can rename or remove the entry, and each entry on
   * the way is root's or the gate user's (`owner`). The path itself is judged like any other private path.
   */
  readonly secret?: boolean;
  /** The path must be a regular file, as its reader wants. A link is judged as for any other private path. */
  readonly regularFile?: boolean;
  /** The missing upstream argument this entry is judged for; it changes a failure's text, never a verdict. */
  readonly missingArgument?: MissingArgument;
}

/**
 * A path root must own, not writable by group or others (draft §1.4, "The trusted set").
 *
 * @since v2.0 (Phase 21)
 */
export interface TrustedPath {
  readonly path: string;
  /** `leaf`: the path itself. `tree`: a code tree, walked in full. */
  readonly kind: 'leaf' | 'tree';
  /** Judged only when present (a `node_modules`, a `package.json`, a CommonJS global folder). */
  readonly optional?: boolean;
  /**
   * Node resolves modules from this directory: every existing `node_modules` in it and in each ancestor up to `/`
   * joins as a code tree, and each ancestor's `package.json` as a path, from the path as given and from where it
   * resolves.
   */
  readonly nodeScope?: boolean;
  /** The path itself must be a regular file, not a link to one (a CA file, as startup's own read of it wants). */
  readonly regularFile?: boolean;
  /** The missing upstream argument this entry is judged for; it changes a failure's text, never a verdict. */
  readonly missingArgument?: MissingArgument;
}

/** Both sets, in the order they are judged. @since v2.0 (Phase 21) */
export interface PathSets {
  readonly private: readonly PrivatePath[];
  readonly trusted: readonly TrustedPath[];
}

/** Whom the private set belongs to: the gate's user (the process's own, or `--gate-user`'s; plan check m2). */
export interface PathSubject {
  readonly uid: number;
}

/** What the walk reads besides the files: macOS has ACLs, Linux on WSL a mount table to judge. */
export interface JudgeOptions {
  readonly platform: string;
  /** Linux only: WSL's marks found (or unreadable, judged as WSL), so each path's file system is judged. */
  readonly wsl: boolean | 'unreadable';
  /** Whether the system says that this directory is in memory (asked for {@link PrivatePath.secret}). Left out: none is. */
  readonly inMemory?: (dir: string) => boolean;
}

/** A failure both checks share. */
export type SharedFinding =
  | { readonly kind: 'unexaminable'; readonly path: string; readonly code: string }
  | { readonly kind: 'limit' };

/** What a finding adds when it was made while judging a missing upstream argument's nearest directory (21A-fix19). */
interface ForArgument {
  readonly missingArgument?: MissingArgument;
}

/** Why `owner` fails (its `<detail>`, draft §1.6). */
export type OwnerFinding =
  | ({ readonly kind: 'owner'; readonly path: string; readonly uid: number; readonly expected: number | 'root' } & ForArgument)
  | { readonly kind: 'link'; readonly path: string }
  | ({ readonly kind: 'component'; readonly path: string; readonly uid: number } & ForArgument)
  | { readonly kind: 'outside'; readonly path: string }
  | { readonly kind: 'windows'; readonly path: string }
  /** A missing upstream argument whose path isn't shown lies in a code tree (the draft's Amendment 2, text 6). */
  | { readonly kind: 'argument-in-trusted'; readonly missingArgument: MissingArgument }
  | SharedFinding;

/** Why `mode` fails (its `<detail>`, draft §1.6). */
export type ModeFinding =
  | { readonly kind: 'mode'; readonly path: string; readonly mode: number }
  | ({ readonly kind: 'writable'; readonly path: string } & ForArgument)
  | ({ readonly kind: 'acl'; readonly path: string } & ForArgument)
  | { readonly kind: 'acl-unlisted'; readonly path: string }
  | SharedFinding;

/**
 * The two checks' verdicts from one walk: each check's first failure in walk order, or none; and how many of the
 * sets' paths were judged (`owner pass (12 paths)`).
 */
export interface PathVerdicts {
  readonly paths: number;
  readonly owner?: OwnerFinding;
  readonly mode?: ModeFinding;
}

/** Link hops followed on one path before it fails (`ELOOP`), as Linux's own limit. */
export const MAX_LINK_HOPS = 40;
/** Entries the code trees may hold in all (draft §1.4, "The trusted set"). */
export const CODE_TREE_ENTRY_LIMIT = 100_000;
/** Windows storage seen from WSL (draft §1.3, "Installs"): owners and modes Linux doesn't enforce. */
export const WINDOWS_STORAGE: readonly string[] = Object.freeze(['9p', 'drvfs']);
/**
 * The file systems counted as the distribution's own Linux storage on WSL. Anything else (another Windows transport
 * such as `virtiofs`, an `overlay` whose lower layer can't be seen, FUSE, a network file system) can't be classified
 * and fails.
 */
export const LINUX_STORAGE: readonly string[] = Object.freeze(['ext2', 'ext3', 'ext4', 'xfs', 'btrfs', 'tmpfs']);

/** A path as a detail prints it: display-escaped; an empty one as `""`. */
export function showPath(path: string): string {
  return path === '' ? '""' : escapeForDisplay(path);
}

/** The detail of a failure both checks share. */
export function sharedDetail(finding: SharedFinding): string {
  return finding.kind === 'limit'
    ? `the code trees have more than ${CODE_TREE_ENTRY_LIMIT.toLocaleString('en-US')} entries`
    : `${showPath(finding.path)} can't be examined (${escapeForDisplay(finding.code)})`;
}

/** The fix every detail about a missing upstream argument ends with (the draft's amendment of 2026-12-22). */
export const MISSING_ARGUMENT_FIX = "use a folder owned by the gate's user that no one else can write to";

/** An upstream's argument as a detail names it: its place, and its path when that may be shown (21A-fix20). */
export function argumentName(index: number, path?: string): string {
  return path === undefined ? `args[${index}]` : `args[${index}] (${showPath(path)})`;
}

/**
 * What `owner`'s and `mode`'s details add after §1.6's text when the finding was made for a missing upstream argument
 * (the draft's amendments of 2026-12-22, text 2); nothing for any other finding.
 */
export function argumentSuffix({ missingArgument: missing }: ForArgument): string {
  return missing === undefined
    ? ''
    : `; upstream "${missing.upstream}" ${argumentName(missing.index, missing.path)} would be created below it: ${MISSING_ARGUMENT_FIX}`;
}

/** A mode as the details print it: `0644`, `01777`. */
export function octal(mode: number): string {
  return `0${(mode & 0o7777).toString(8).padStart(3, '0')}`;
}

/** `path` is `root` or inside it. */
export function inside(path: string, root: string): boolean {
  return root === '/' || path === root || path.startsWith(`${root}/`);
}

// ---------------------------------------------------------------------------------------------------------------
// The system's reads.

/** A system read's error as its code (`ENOENT`, `EACCES`, …); `EIO` when it has none. @internal */
export function codeOf(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : 'EIO';
}

const UTF8 = new TextDecoder('utf-8', { fatal: true });

/** Bytes as UTF-8, or `EILSEQ`: a name that isn't UTF-8 is never judged under another spelling. */
function utf8(bytes: Uint8Array): string | PathError {
  try {
    return UTF8.decode(bytes);
  } catch {
    return { error: 'EILSEQ' };
  }
}

const TYPE_TESTS: readonly (readonly [PathType, (stats: BigIntStats) => boolean])[] = [
  ['symlink', (stats) => stats.isSymbolicLink()],
  ['directory', (stats) => stats.isDirectory()],
  ['file', (stats) => stats.isFile()],
  ['socket', (stats) => stats.isSocket()],
  ['fifo', (stats) => stats.isFIFO()],
  ['block', (stats) => stats.isBlockDevice()],
  ['character', (stats) => stats.isCharacterDevice()],
];

/** `lstat` of the system. @internal */
export function systemLstat(path: string): PathStat | PathError {
  try {
    const stats = lstatSync(path, { bigint: true });
    const type = TYPE_TESTS.find(([, test]) => test(stats))?.[0] ?? 'unknown';
    return { type, uid: Number(stats.uid), mode: Number(stats.mode), dev: String(stats.dev), ino: String(stats.ino) };
  } catch (error) {
    return { error: codeOf(error) };
  }
}

/** `readlink` of the system. @internal */
export function systemReadlink(path: string): string | PathError {
  try {
    return utf8(readlinkSync(path, { encoding: 'buffer' }));
  } catch (error) {
    return { error: codeOf(error) };
  }
}

/** A directory's entries, from the system. A name that isn't UTF-8 makes the listing unreadable. @internal */
export function systemReaddir(path: string): readonly string[] | PathError {
  try {
    const names: string[] = [];
    for (const raw of readdirSync(path, { encoding: 'buffer' })) {
      const name = utf8(raw);
      if (typeof name !== 'string') return name;
      names.push(name);
    }
    return names;
  } catch (error) {
    return { error: codeOf(error) };
  }
}

/** A text file of the system (`/proc`), whole. @internal */
export function systemText(path: string): string | PathError {
  try {
    return utf8(readFileSync(path));
  } catch (error) {
    return { error: codeOf(error) };
  }
}

/** The process's mount table. @internal */
export function systemMountinfo(): string | PathError {
  return systemText('/proc/self/mountinfo');
}

/** The seam's members, each defaulting to the system's read. */
export function pathIo(io: PathIo): Required<PathIo> {
  return {
    lstat: io.lstat ?? systemLstat,
    readlink: io.readlink ?? systemReadlink,
    readdir: io.readdir ?? systemReaddir,
    macAcls: io.macAcls ?? queryMacAcls,
    mountinfo: io.mountinfo ?? systemMountinfo,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The mount table (WSL).

/** One mount: where, and its file system type. */
export interface Mount {
  readonly point: string;
  readonly type: string;
}

/** `/proc/self/mountinfo`'s mount point escapes (`\040` a space, `\011` a tab, `\012` a newline, `\134` a backslash). */
function unescapeMount(text: string): string {
  return text.replace(/\\([0-7]{3})/g, (_, digits: string) => String.fromCharCode(parseInt(digits, 8)));
}

/**
 * Parse `/proc/self/mountinfo` (proc(5): ID, parent, device, root, mount point, options, optional fields, `-`, type,
 * source, super options), in order; undefined when a line doesn't have that shape.
 */
export function parseMountinfo(text: string): readonly Mount[] | undefined {
  const mounts: Mount[] = [];
  for (const line of text.split('\n')) {
    if (line === '') continue;
    const fields = line.split(' ');
    const dash = fields.indexOf('-', 6);
    if (dash === -1 || dash + 3 >= fields.length) return undefined;
    const point = unescapeMount(fields[4] as string);
    const type = fields[dash + 1] as string;
    if (!point.startsWith('/') || type === '') return undefined;
    mounts.push(Object.freeze({ point, type }));
  }
  return Object.freeze(mounts);
}

/** The mount `path` is on: the longest mount point above it, the later of two on one point (mounted over it). */
export function mountOf(mounts: readonly Mount[], path: string): Mount | undefined {
  let best: Mount | undefined;
  for (const mount of mounts) {
    if (inside(path, mount.point) && (best === undefined || mount.point.length >= best.point.length)) best = mount;
  }
  return best;
}

// ---------------------------------------------------------------------------------------------------------------
// Resolving one path.

/**
 * Where resolving one path ended: a path that exists (its physical place and `lstat`), a link that ends it (only when
 * the last link isn't followed), or the first component that doesn't exist (`deep`: more components followed it).
 *
 * @since v2.0 (Phase 21)
 */
export type Resolved =
  | { readonly kind: 'found'; readonly physical: string; readonly stat: PathStat }
  | { readonly kind: 'link'; readonly physical: string }
  | { readonly kind: 'missing'; readonly physical: string; readonly deep: boolean };

/**
 * What resolving reads, and whom it tells: the walk judges each directory and link it passes through (`component`,
 * `link`); the `upstream` check (21A-13b) only wants where a path leads. `fail` never returns.
 *
 * @since v2.0 (Phase 21)
 */
export interface ResolveSteps {
  readonly lstat: (path: string) => PathStat | PathError;
  readonly readlink: (path: string) => string | PathError;
  /** A path that can't be resolved (any error but a missing component, a loop, a file passed through). */
  readonly fail: (path: string, code: string) => never;
  /** A directory passed through, `/` first. */
  readonly component?: (path: string, stat: PathStat) => void;
  /** A link passed through, before it is followed. */
  readonly link?: (path: string, stat: PathStat) => void;
}

/**
 * Resolve `given` as the kernel does (draft §1.4, "Each path"): each component as given is `lstat`ed from `/` down, a
 * `..` goes to the parent of where the walk physically is, and a link is followed one hop at a time (at most
 * {@link MAX_LINK_HOPS}), its target resolved the same way. `finalLink: 'stop'`: a link as the last component ends it
 * (a private leaf can't be one); `'follow'`: it is followed. The one resolver: the walk and the `upstream` check share it.
 *
 * @since v2.0 (Phase 21)
 */
export function resolvePath(given: string, finalLink: 'follow', steps: ResolveSteps): Exclude<Resolved, { kind: 'link' }>;
export function resolvePath(given: string, finalLink: 'stop' | 'follow', steps: ResolveSteps): Resolved;
export function resolvePath(given: string, finalLink: 'stop' | 'follow', steps: ResolveSteps): Resolved {
  if (!given.startsWith('/')) steps.fail(given, 'not an absolute path');
  const passed = (path: string, stat: PathStat): void => {
    if (stat.type !== 'directory') steps.fail(path, 'ENOTDIR');
    steps.component?.(path, stat);
  };
  const root = steps.lstat('/');
  if ('error' in root) steps.fail('/', root.error);
  passed('/', root);
  const done: string[] = [];
  let queue = partsOf(given);
  let hops = 0;
  for (;;) {
    const name = queue.shift();
    if (name === undefined) {
      // The path ended on a directory already passed through (`/`, or a trailing `..`).
      const physical = joined(done);
      const stat = steps.lstat(physical);
      if ('error' in stat) steps.fail(physical, stat.error);
      return { kind: 'found', physical, stat };
    }
    if (name === '..') {
      done.pop();
      continue;
    }
    const path = joined([...done, name]);
    const stat = steps.lstat(path);
    if ('error' in stat) {
      if (stat.error === 'ENOENT') return { kind: 'missing', physical: path, deep: queue.length > 0 };
      steps.fail(path, stat.error);
    }
    if (stat.type === 'symlink') {
      if (queue.length === 0 && finalLink === 'stop') return { kind: 'link', physical: path };
      steps.link?.(path, stat);
      if (++hops > MAX_LINK_HOPS) steps.fail(given, 'ELOOP');
      const target = steps.readlink(path);
      if (typeof target !== 'string') steps.fail(path, target.error);
      if (target === '') steps.fail(path, 'ENOENT');
      if (target.startsWith('/')) done.length = 0;
      queue = [...partsOf(target), ...queue];
      continue;
    }
    done.push(name);
    if (queue.length === 0) return { kind: 'found', physical: path, stat };
    passed(path, stat);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The walk.

/** Thrown inside the walk once both checks have failed: nothing left to learn. */
class Settled extends Error {}

type Role = 'private' | 'trusted';

/** A private path's physical place, kept to compare with the trusted set. */
interface PrivatePlace {
  readonly physical: string;
  readonly tree: boolean;
  readonly stat?: PathStat;
  /** The missing upstream argument it is judged for. */
  readonly missingArgument?: MissingArgument;
}

const PRIVATE_TYPES: ReadonlySet<PathType> = new Set(['file', 'directory', 'socket']);
const TRUSTED_TYPES: ReadonlySet<PathType> = new Set(['file', 'directory']);

function partsOf(path: string): string[] {
  return path.split('/').filter((part) => part !== '' && part !== '.');
}

function joined(parts: readonly string[]): string {
  return `/${parts.join('/')}`;
}

function child(dir: string, name: string): string {
  return dir === '/' ? `/${name}` : `${dir}/${name}`;
}

const NO_ARGUMENT: ForArgument = Object.freeze({});

/** What a finding made while judging `entry` adds. */
function foundFor(entry: PrivatePath | TrustedPath): ForArgument {
  return entry.missingArgument === undefined ? NO_ARGUMENT : { missingArgument: entry.missingArgument };
}

/** Every directory from `dir` up to `/`. */
function ancestors(dir: string): string[] {
  const out: string[] = [];
  for (let at = dir; ; at = posix.dirname(at)) {
    out.push(at);
    if (at === '/') return out;
  }
}

class PathJudge {
  private owner: OwnerFinding | undefined;
  private mode: ModeFinding | undefined;
  private readonly io: Required<PathIo>;
  private readonly stats = new Map<string, PathStat | PathError>();
  private readonly judged = new Set<string>();
  private readonly stored = new Set<string>();
  private readonly acls = new Map<string, { test: AclTest; query: AclQuery; found: ForArgument }>();
  private readonly counted = new Set<string>();
  private readonly privates: PrivatePlace[] = [];
  private readonly trustedLeaves: string[] = [];
  private roots: readonly string[] = [];
  private mounts: readonly Mount[] | null | undefined;
  private entries = 0;
  /** What a finding made now adds: the missing argument the entry being judged is for, else nothing. */
  private found: ForArgument = NO_ARGUMENT;
  /** Whether the entry being judged is a secret's file or its directory. */
  private secret = false;

  constructor(
    private readonly subject: PathSubject,
    private readonly options: JudgeOptions,
    io: PathIo,
  ) {
    this.io = pathIo(io);
  }

  run(sets: PathSets): PathVerdicts {
    try {
      if (this.options.platform !== 'linux' && this.options.platform !== 'darwin') {
        this.failBoth({ kind: 'unexaminable', path: '/', code: `platform ${this.options.platform}` });
      }
      for (const entry of sets.private) {
        this.found = foundFor(entry);
        this.secret = entry.secret === true;
        this.privatePath(entry);
      }
      this.secret = false;
      const trees: string[] = [];
      for (const entry of sets.trusted) {
        this.found = foundFor(entry);
        this.trustedPath(entry, trees);
      }
      this.found = NO_ARGUMENT;
      // A root inside another is walked as part of it.
      const sorted = [...new Set(trees)].sort((a, b) => a.length - b.length);
      this.roots = sorted.filter((root, index) => !sorted.slice(0, index).some((outer) => inside(root, outer)));
      this.crossCheck();
      for (const root of this.roots) this.codeTree(root);
      this.aclPhase();
    } catch (error) {
      if (!(error instanceof Settled)) throw error;
    }
    return Object.freeze({
      paths: this.counted.size,
      ...(this.owner === undefined ? {} : { owner: this.owner }),
      ...(this.mode === undefined ? {} : { mode: this.mode }),
    });
  }

  // -- findings

  private settleIfDone(): void {
    if (this.owner !== undefined && this.mode !== undefined) throw new Settled();
  }

  private failOwner(finding: OwnerFinding): void {
    this.owner ??= finding;
    this.settleIfDone();
  }

  private failMode(finding: ModeFinding): void {
    this.mode ??= finding;
    this.settleIfDone();
  }

  /** A path that can't be examined fails both checks, and so ends the walk. */
  private failBoth(finding: SharedFinding): never {
    this.owner ??= finding;
    this.mode ??= finding;
    throw new Settled();
  }

  // -- reads

  /** `lstat`, once per path; a path examined for the first time has its file system judged (WSL). */
  private lstat(path: string): PathStat | PathError {
    let answer = this.stats.get(path);
    if (answer === undefined) {
      answer = this.io.lstat(path);
      this.stats.set(path, answer);
      if (!('error' in answer)) this.storage(path);
    }
    return answer;
  }

  /** A directory's entries, sorted; a vanished directory has none; any other error fails both checks. */
  private list(dir: string): readonly string[] {
    const names = this.io.readdir(dir);
    if (!Array.isArray(names)) {
      const code = (names as PathError).error;
      if (code === 'ENOENT') return [];
      this.failBoth({ kind: 'unexaminable', path: dir, code });
    }
    const sorted = [...(names as readonly string[])].sort();
    if (sorted.some((name) => name === '' || name === '.' || name === '..' || name.includes('/') || name.includes('\0'))) {
      this.failBoth({ kind: 'unexaminable', path: dir, code: 'EINVAL' });
    }
    return sorted;
  }

  /** On WSL, the file system `path` is on must be Linux storage (draft §1.4, `owner`). */
  private storage(path: string): void {
    if (this.options.platform !== 'linux' || this.options.wsl === false || this.stored.has(path)) return;
    this.stored.add(path);
    if (this.mounts === undefined) {
      const text = this.io.mountinfo();
      const parsed = typeof text === 'string' ? parseMountinfo(text) : undefined;
      this.mounts = parsed ?? null;
      if (parsed === undefined) {
        const code = typeof text === 'string' ? 'malformed' : text.error;
        this.failOwner({ kind: 'unexaminable', path: '/proc/self/mountinfo', code });
      }
    }
    if (this.mounts === null) return;
    const mount = mountOf(this.mounts, path);
    if (mount === undefined) this.failOwner({ kind: 'unexaminable', path, code: 'no mount' });
    else if (WINDOWS_STORAGE.includes(mount.type)) this.failOwner({ kind: 'windows', path });
    else if (!LINUX_STORAGE.includes(mount.type)) this.failOwner({ kind: 'unexaminable', path, code: `file system ${mount.type}` });
  }

  /**
   * macOS: queue the path's ACL; a private path's test (no allow entry at all) outranks a component's. The argument a
   * finding would name is kept with the test it was queued by.
   */
  private acl(path: string, stat: PathStat, test: AclTest): void {
    if (this.options.platform !== 'darwin') return;
    const known = this.acls.get(path);
    if (known !== undefined && (known.test === 'private' || test === 'write')) return;
    this.acls.set(path, { test, found: this.found, query: { path, ...(stat.dev === undefined ? {} : { dev: stat.dev }), ...(stat.ino === undefined ? {} : { ino: stat.ino }) } });
  }

  // -- components

  /**
   * A directory passed through (the resolver has seen it is one): root's, or among a private path's parents the gate
   * user's; no group or other write, but for {@link stickyAboveSecret}.
   */
  private component(path: string, role: Role, stat: PathStat): void {
    const key = `${role}:${path}`;
    if (this.judged.has(key)) return;
    const writable = (stat.mode & 0o022) !== 0;
    const excepted = writable && this.stickyAboveSecret(path, stat);
    // An exception holds for this entry only: a path that is no secret has the directory judged again.
    if (!excepted) this.judged.add(key);
    if (!this.allowedOwner(stat.uid, role)) this.failOwner({ kind: 'component', path, uid: stat.uid, ...this.found });
    if (writable && !excepted) this.failMode({ kind: 'writable', path, ...this.found });
    this.acl(path, stat, 'write');
  }

  /** The one directory others may write: above a secret's file, root's, sticky and in memory ({@link PrivatePath.secret}). */
  private stickyAboveSecret(path: string, stat: PathStat): boolean {
    return this.secret && stat.uid === 0 && (stat.mode & 0o1000) !== 0 && this.options.inMemory?.(path) === true;
  }

  /** A link on the way: judged by its owner (its parent was judged as a component); its own mode bits never are. */
  private linkComponent(path: string, role: Role, stat: PathStat): void {
    const key = `${role}:${path}`;
    if (this.judged.has(key)) return;
    this.judged.add(key);
    if (!this.allowedOwner(stat.uid, role)) this.failOwner({ kind: 'component', path, uid: stat.uid, ...this.found });
    this.acl(path, stat, 'write');
  }

  private allowedOwner(uid: number, role: Role): boolean {
    return uid === 0 || (role === 'private' && uid === this.subject.uid);
  }

  /**
   * Walk `given` as the kernel resolves it ({@link resolvePath}), judging every directory and link on the way.
   * `links` collects every link met.
   */
  private resolve(given: string, role: Role, finalLink: 'stop' | 'follow', links?: string[]): Resolved {
    return resolvePath(given, finalLink, {
      lstat: (path) => this.lstat(path),
      readlink: (path) => this.io.readlink(path),
      fail: (path, code) => this.failBoth({ kind: 'unexaminable', path, code }),
      component: (path, stat) => this.component(path, role, stat),
      link: (path, stat) => {
        this.linkComponent(path, role, stat);
        links?.push(path);
      },
    });
  }

  /** Whether `given` leads to a regular file and can be opened (not with a slash or `/.` behind it); else `owner` fails. */
  private regularFile(given: string, stat: PathStat): boolean {
    if (stat.type === 'file' && !/\/\.?$/.test(given)) return true;
    this.failOwner({ kind: 'unexaminable', path: given, code: 'not a regular file' });
    return false;
  }

  // -- the private set

  private privatePath(entry: PrivatePath): void {
    const resolved = this.resolve(entry.path, 'private', 'stop');
    // Created since the `upstream` check looked: what is found from here is about the path itself, not its directory.
    if (resolved.kind !== 'missing') this.found = NO_ARGUMENT;
    if (entry.regularFile === true && resolved.kind === 'found') this.regularFile(entry.path, resolved.stat);
    if (entry.kind === 'acl') {
      // The key file: its owner and mode are its provider's, which refuses a missing file itself. A link fails here too,
      // as it does for every private path, so `enforce check` doesn't pass what the gate refuses.
      if (resolved.kind === 'link') {
        this.counted.add(resolved.physical);
        this.failOwner({ kind: 'link', path: resolved.physical });
      }
      if (resolved.kind === 'found' && resolved.stat.type === 'file') this.acl(resolved.physical, resolved.stat, 'private');
      return;
    }
    if (resolved.kind === 'link') {
      this.counted.add(resolved.physical);
      this.failOwner({ kind: 'link', path: resolved.physical });
      return;
    }
    if (resolved.kind === 'missing') {
      if (entry.mayBeMissing !== true || resolved.deep) this.failBoth({ kind: 'unexaminable', path: resolved.physical, code: 'ENOENT' });
      // Not created yet: its parent, a component, was judged on the way; what MCPack creates is 0700, this user's.
      this.counted.add(resolved.physical);
      this.privates.push({ physical: resolved.physical, tree: entry.kind === 'tree', ...this.found });
      return;
    }
    this.counted.add(resolved.physical);
    this.privates.push({ physical: resolved.physical, tree: entry.kind === 'tree', stat: resolved.stat });
    if (entry.kind === 'leaf') {
      this.privateObject(resolved.physical, resolved.stat, false);
      return;
    }
    if (resolved.stat.type !== 'directory') this.failBoth({ kind: 'unexaminable', path: resolved.physical, code: 'ENOTDIR' });
    this.privateObject(resolved.physical, resolved.stat, true);
    const stack = [resolved.physical];
    while (stack.length > 0) {
      const dir = stack.pop() as string;
      for (const name of this.list(dir)) {
        const path = child(dir, name);
        const stat = this.lstat(path);
        if ('error' in stat) {
          if (stat.error === 'ENOENT') continue; // vanished since the listing: nothing left to judge
          this.failBoth({ kind: 'unexaminable', path, code: stat.error });
        }
        if (stat.type === 'symlink') {
          this.failOwner({ kind: 'link', path });
          continue;
        }
        this.privateObject(path, stat, true);
        if (stat.type === 'directory') stack.push(path);
      }
    }
  }

  /** The gate user's, of a type the private set holds, no group or other access (a directory in a tree exactly 0700). */
  private privateObject(path: string, stat: PathStat, inTree: boolean): void {
    if (stat.uid !== this.subject.uid) this.failOwner({ kind: 'owner', path, uid: stat.uid, expected: this.subject.uid });
    if (!PRIVATE_TYPES.has(stat.type)) this.failBoth({ kind: 'unexaminable', path, code: stat.type });
    const open = inTree && stat.type === 'directory' ? (stat.mode & 0o777) !== 0o700 : (stat.mode & 0o077) !== 0;
    if (open) this.failMode({ kind: 'mode', path, mode: stat.mode });
    this.acl(path, stat, 'private');
  }

  // -- the trusted set

  private trustedPath(entry: TrustedPath, trees: string[]): void {
    const resolved = this.resolve(entry.path, 'trusted', entry.regularFile === true ? 'stop' : 'follow');
    if (resolved.kind === 'link') {
      this.counted.add(resolved.physical);
      this.failOwner({ kind: 'link', path: resolved.physical });
      return;
    }
    if (resolved.kind !== 'found') {
      if (entry.optional === true) return;
      this.failBoth({ kind: 'unexaminable', path: resolved.physical, code: 'ENOENT' });
    }
    this.counted.add(resolved.physical);
    if (entry.regularFile === true && !this.regularFile(entry.path, resolved.stat)) return;
    this.trustedObject(resolved.physical, resolved.stat);
    if (entry.kind === 'tree' && resolved.stat.type === 'directory') trees.push(resolved.physical);
    else this.trustedLeaves.push(resolved.physical);
    if (entry.nodeScope !== true) return;
    const dirs = new Set([...ancestors(posix.resolve(entry.path)), ...ancestors(resolved.physical)]);
    for (const dir of dirs) {
      this.trustedPath({ path: child(dir, 'node_modules'), kind: 'tree', optional: true }, trees);
      this.trustedPath({ path: child(dir, 'package.json'), kind: 'leaf', optional: true }, trees);
    }
  }

  /** Root's, a file or a directory, not writable by group or others. */
  private trustedObject(path: string, stat: PathStat): void {
    if (stat.uid !== 0) this.failOwner({ kind: 'owner', path, uid: stat.uid, expected: 'root', ...this.found });
    if (!TRUSTED_TYPES.has(stat.type)) this.failBoth({ kind: 'unexaminable', path, code: stat.type });
    if ((stat.mode & 0o022) !== 0) this.failMode({ kind: 'writable', path, ...this.found });
    this.acl(path, stat, 'write');
  }

  /** No path is in both sets, and no private path lies in a code tree (draft §1.4, `owner`). */
  private crossCheck(): void {
    for (const place of this.privates) {
      const clash =
        this.trustedLeaves.some((leaf) => leaf === place.physical || (place.tree && inside(leaf, place.physical))) ||
        this.roots.some((root) => inside(place.physical, root) || (place.tree && inside(root, place.physical)));
      if (!clash) continue;
      // One the gate user owns is named as the code tree's rule would judge it (root's); a missing one by the clash.
      const missing = place.missingArgument;
      if (missing !== undefined && missing.path === undefined) this.failOwner({ kind: 'argument-in-trusted', missingArgument: missing });
      else if (place.stat === undefined) this.failOwner({ kind: 'unexaminable', path: place.physical, code: 'in the trusted set' });
      else this.failOwner({ kind: 'owner', path: place.physical, uid: place.stat.uid, expected: 'root' });
    }
  }

  private codeTree(root: string): void {
    const stack = [root];
    while (stack.length > 0) {
      const dir = stack.pop() as string;
      for (const name of this.list(dir)) {
        if (++this.entries > CODE_TREE_ENTRY_LIMIT) this.failBoth({ kind: 'limit' });
        const path = child(dir, name);
        const stat = this.lstat(path);
        if ('error' in stat) {
          if (stat.error === 'ENOENT') continue; // vanished since the listing
          this.failBoth({ kind: 'unexaminable', path, code: stat.error });
        }
        if (stat.type === 'symlink') {
          this.codeLink(path);
          continue;
        }
        this.trustedObject(path, stat);
        if (stat.type === 'directory') stack.push(path);
      }
    }
  }

  /**
   * A link in a code tree is followed only into the trusted roots: every link on its way and where it ends must lie
   * in one. What it leads to is judged with the tree it lies in. A link whose target is missing ends where the walk
   * stopped: inside a root only root could create it.
   */
  private codeLink(path: string): void {
    const links: string[] = [];
    const resolved = this.resolve(path, 'trusted', 'follow', links);
    const out = [...links, resolved.physical].some((place) => !this.roots.some((root) => inside(place, root)));
    if (out) this.failOwner({ kind: 'outside', path });
  }

  // -- macOS ACLs

  /**
   * macOS (draft §1.4, `mode`): no ACL allow entry on a private path, and none giving a write-class right on a trusted
   * path or any component; deny entries are ignored. Read after the walk, in batches, and only while `mode` stands.
   */
  private aclPhase(): void {
    if (this.options.platform !== 'darwin' || this.mode !== undefined || this.acls.size === 0) return;
    const answers = this.io.macAcls([...this.acls.values()].map((value) => value.query));
    for (const [path, { test, found }] of this.acls) {
      const verdict = judgeAcl(answers.get(path) ?? 'unreadable', test);
      if (verdict === 'ok') continue;
      this.failMode(verdict === 'allow' ? { kind: 'acl', path, ...found } : { kind: 'acl-unlisted', path });
      return;
    }
  }
}

/**
 * Judge both sets for `subject`, in one walk: `owner`'s and `mode`'s first failures and how many paths were judged.
 *
 * @since v2.0 (Phase 21)
 */
export function judgePaths(sets: PathSets, subject: PathSubject, options: JudgeOptions, io: PathIo = {}): PathVerdicts {
  return new PathJudge(subject, options, io).run(sets);
}
