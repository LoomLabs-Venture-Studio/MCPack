/**
 * The `upstream` check (21A-13b; contracts draft §1.3 "A proxy upstream's launch chain", §1.4 row `upstream`, §1.6). In
 * a proxy deployment each upstream is judged before it starts, so before any secret file is read (§1.5 steps 2 and 3):
 * - `config.enforce.upstreamCode` is given (in watch mode `config.enforce` isn't, so the check fails and reports it);
 * - `command` is an absolute path, and its name, as given and as resolved, isn't on the refused list
 *   (`src/enforce/refused-names.ts`), unless it leads to the gate's own Node (21A-fix15: `nodejs` on Debian and Ubuntu,
 *   a versioned `node22`), which is the Node form whatever its name;
 * - `upstreams[].env` names no launch-sensitive variable but `HOME` (§1.2);
 * - the working directory is the upstream's `cwd` when given (absolute), else `launcher.cwd`, which `launcher` checked
 *   is the gate's; every operand is resolved against it, then through its links. Given or inherited, it joins the sets
 *   by owner (below);
 * - the program is positively identified: the Node form (`command` resolves to `process.execPath`, or to a native file
 *   named `node` that `upstreamCode` names itself) or the native form (a file `upstreamCode` names itself that starts
 *   with this machine's own ELF or Mach-O header, `src/enforce/binary.ts`). Anything else is an unsupported loader;
 * - the Node form's options are §1.2's allow-list, and its entry point, resolved as Node resolves it, is a regular file
 *   `upstreamCode` names or that lies inside a listed directory;
 * - each of the program's own arguments (after the entry point; every argument of the native form), whole and each part
 *   of it split on `:`, that resolves to an existing path is root's or the gate user's, never another user's; one that
 *   doesn't exist is judged by its nearest existing directory by the same rule (21A-fix17).
 * The first failure, in that order, is the check's detail.
 *
 * A declared program (`config.enforce.declaredPrograms`, board decision of 2026-12-16) overrides the program rules for
 * its upstream only: the refused list (both name checks), the form's identification and the Node option allow-list
 * are skipped, and the rest is applied as for the native form. Its `program` must lead, through its links, to the file
 * `command` leads to; the program joins the trusted set as a leaf and each `code` path as an `upstreamCode` entry
 * does. When no upstream fails and one was judged under a declaration, the check is `declared`: the operator's word,
 * not MCPack's. For a declared upstream only (21A-29a), an absolute path written inside an option argument
 * ({@link optionPaths}), before `--`, is judged as an absolute argument is.
 *
 * The code trees and operands this finds join the sets `owner` and `mode` judge (`src/enforce/paths.ts`): each
 * `upstreamCode` root and the directory of each file it names; the entry point and its directory (with every
 * `node_modules` and `package.json` above it); the selected Node's `<prefix>/lib/node`; the CommonJS global folders
 * under the upstream's `HOME`; the upstream's working directory, each existing argument and a missing one's nearest
 * existing directory, by owner (root's: trusted; the gate user's: private, a nearest directory through the missing path
 * below it, 21A-fix18). So root-owned code isn't enough: it must not be writable by group or others either.
 *
 * An HTTP upstream (21B contracts §5.1) has no program, argument, working directory or environment to judge, and the
 * check doesn't use the network: `upstreamCode` isn't required when the only upstream is one, and the check is
 * `declared`, never `pass`, in both modes: MCPack can't see what the server runs.
 *
 * Not a proxy deployment (no `config.upstreams`), the check passes and adds nothing: `upstreamCode` names no code that
 * runs.
 *
 * @since v2.0 (Phase 21)
 */
import { posix } from 'node:path';
import { escapeForDisplay } from '../../display.js';
import { nativeHeader, systemCommandHeader } from '../binary.js';
import type { CommandHeaderRead } from '../binary.js';
import type { EnforceCheckResult } from '../check.js';
import type { DeclaredProgram, EnforceSnapshot } from '../config.js';
import { launchSensitive } from '../names.js';
import { scanNodeOptions } from '../node-options.js';
import type { PathCheckInput, PathCheckIo, PathFacts } from '../paths.js';
import { refusedProgram } from '../refused-names.js';
import { argumentName, inside, MISSING_ARGUMENT_FIX, resolvePath, showPath, systemLstat, systemReadlink } from '../walk.js';
import type { MissingArgument, PathStat, PrivatePath, TrustedPath } from '../walk.js';

/** The seam members this check reads beyond the walk's (`src/enforce/io.ts` declares them for the gate). */
export interface UpstreamIo extends PathCheckIo {
  readonly commandHeader?: CommandHeaderRead;
}

/**
 * What the check found: its detail when it fails, else its detail when an upstream was judged under a declaration
 * (`declared`, absent otherwise), and the paths it adds to the sets.
 *
 * @since v2.0 (Phase 21)
 */
export interface UpstreamLaunch {
  readonly failure: string | undefined;
  readonly declared?: string;
  readonly trusted: readonly TrustedPath[];
  readonly private: readonly PrivatePath[];
}

/** §1.6's `<detail>` texts for `upstream`. Each value shown is display-escaped. */
export const UPSTREAM_DETAIL = Object.freeze({
  noCode: "config.enforce.upstreamCode isn't given; a proxy deployment needs it in enforce mode",
  relative: (id: string, command: string) => `upstream "${id}": its command ${command} isn't an absolute path`,
  unsupported: (id: string, command: string) =>
    `upstream "${id}" runs ${command}, which isn't Node or a native executable inside config.enforce.upstreamCode`,
  wrongMachine: (id: string, command: string, wanted: string) =>
    `upstream "${id}" runs ${command}, which isn't an executable for this machine (${wanted})`,
  notNamed: (id: string, command: string) => `upstream "${id}" runs ${command}, which config.enforce.upstreamCode doesn't name itself`,
  refused: (id: string, command: string) =>
    `upstream "${id}" runs ${command}, an interpreter, launcher or process wrapper MCPack refuses in enforce mode`,
  option: (id: string, option: string, why?: string) =>
    `upstream "${id}": Node option ${option} isn't on the allow-list${why === undefined ? '' : `: ${why}`}`,
  entry: (id: string, path: string) => `upstream "${id}": its entry point ${path} isn't inside config.enforce.upstreamCode`,
  argument: (id: string, path: string, uid: number) => `upstream "${id}": its argument ${path} belongs to user ${uid}`,
  // A missing argument whose nearest existing directory is another user's (the draft's amendments of 2026-12-22, text 1).
  // `path`, unescaped, only when it may be shown.
  missingArgument: (id: string, index: number, path: string | undefined, dir: string, uid: number) =>
    `upstream "${id}": ${argumentName(index, path)} would be created in ${dir}, which belongs to user ${uid}: ${MISSING_ARGUMENT_FIX}`,
  env: (id: string, name: string) => `upstream "${id}": env names ${name}, a launch-sensitive variable`,
  unexaminable: (id: string, path: string, code: string) => `upstream "${id}": ${path} can't be examined (${code})`,
  // Declared programs (board decision of 2026-12-16; the draft's amendment of that date).
  declaredElsewhere: (id: string, program: string, command: string) =>
    `upstream "${id}": config.enforce.declaredPrograms names ${program}, which doesn't lead to its command ${command}`,
  declared: (id: string, program: string) => `upstream "${id}" runs ${program}, which the operator vouches for (config.enforce.declaredPrograms)`,
  remote: (id: string, origin: string, credential: boolean) =>
    `upstream "${id}" is a server at ${origin}; MCPack can't see what it runs${credential ? '' : '; no credential is sent'}`,
});

/** How many characters of a declared program or a server's origin the `declared` detail shows, escaped (as `ancestor_user` shows a name). */
const DECLARED_SHOWN = 128;

/** A declared program or an origin as the `declared` detail shows it: escaped, at most {@link DECLARED_SHOWN} characters. */
function shortPath(path: string): string {
  const escaped = showPath(path);
  return escaped.length > DECLARED_SHOWN ? `${escaped.slice(0, DECLARED_SHOWN - 1)}…` : escaped;
}

/** Whether a character code is an ASCII letter or digit: what a short option, or a cluster of them, is made of. */
function optionLetter(code: number): boolean {
  return (code >= 0x61 && code <= 0x7a) || (code >= 0x41 && code <= 0x5a) || (code >= 0x30 && code <= 0x39);
}

/**
 * The absolute paths written inside one option argument (21A-29a; judged for a declared upstream only, before `--`,
 * which ends the options). A small parse, not any program's own, and stricter than the draft's amendment of
 * 2026-12-16 ("an argument that carries a path inside an option isn't a path"):
 * - an argument that starts with `-` (other than `-` and `--`): the value after its first `=`, when it starts with `/`
 *   (`--import=/x`, `-Mlib=/x`, `-Xpycache_prefix=/x`);
 * - an argument that is `-`, then one or more ASCII letters or digits, then `/`: the value from that `/` (`-I/x`; a
 *   cluster such as Perl's `-wI/x` too).
 * A value that doesn't start with `/` (a relative path, a URL, `:/x`), a long option's value without `=`
 * (`--name /x` is two arguments, and `/x` is judged as one) and an argument that isn't an option (`NAME=/x`) give
 * none. A list (`/a:/b`) is one value, judged whole. Each path is returned once, in that order.
 *
 * @since v2.0 (Phase 21)
 */
export function optionPaths(arg: string): readonly string[] {
  if (arg.length < 2 || arg.charCodeAt(0) !== 0x2d || arg === '--') return [];
  const found: string[] = [];
  let end = 1;
  while (end < arg.length && optionLetter(arg.charCodeAt(end))) end += 1;
  if (end > 1 && arg.charCodeAt(end) === 0x2f) found.push(arg.slice(end));
  const equals = arg.indexOf('=');
  if (equals !== -1 && arg.charCodeAt(equals + 1) === 0x2f && !found.includes(arg.slice(equals + 1))) found.push(arg.slice(equals + 1));
  return found;
}

/**
 * Whether an argument, as configured, is a plain absolute path: the only one whose text a detail shows when nothing is
 * there (the draft's Amendment 2 of 2026-12-22). Any other (a `:` list, an option, `NAME=value`, a word) may hold a secret.
 */
function plainArgument(arg: string): boolean {
  return arg.startsWith('/') && !/[:=]/.test(arg);
}

/** What the Node form's detail shows for an entry point that isn't there (`node`, `node --`: the REPL reads stdin). */
export const NO_ENTRY_POINT = '(none)';

const NOT_PROXY: UpstreamLaunch = Object.freeze({ failure: undefined, trusted: Object.freeze([]), private: Object.freeze([]) });

/** A path that can't be examined: where, and why (an error's code, or a type that isn't the one wanted). */
class Unexaminable extends Error {
  constructor(
    readonly path: string,
    readonly code: string,
  ) {
    super(code);
  }
}

function member(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null && Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
}

/** An HTTP upstream: a server MCPack reaches by URL and doesn't start. */
function isRemote(upstream: unknown): boolean {
  return member(upstream, 'transport') === 'http';
}

/** The `declared` detail's part for an HTTP upstream (21B contracts §5.1). `readUpstreams` has validated its URL. */
function remoteDetail(upstream: unknown): string {
  const url = member(upstream, 'url');
  const origin = typeof url === 'string' && URL.canParse(url) ? `https://${new URL(url).host}` : 'an address that can\'t be read';
  const headers = member(upstream, 'secretHeaders');
  // An empty `secretHeaders` counts as not given.
  const credential = typeof headers === 'object' && headers !== null && Object.keys(headers).length > 0;
  return UPSTREAM_DETAIL.remote(escapeForDisplay(String(member(upstream, 'id'))), shortPath(origin), credential);
}

function strings(value: unknown): readonly string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function codeOf(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : 'error';
}

/** Where a path leads, through every link: an existing file or directory, or nothing there. */
type Place = { readonly kind: 'found'; readonly physical: string; readonly stat: PathStat } | { readonly kind: 'missing'; readonly physical: string };

/** The `upstreamCode` entries as they resolve: the files each names itself, and the directories. */
interface CodeRoots {
  readonly files: ReadonlySet<string>;
  readonly dirs: readonly string[];
}

/** One check run's judgment of every upstream; it reads through the seam and never throws. */
class LaunchJudge {
  readonly trusted: TrustedPath[] = [];
  readonly private: PrivatePath[] = [];
  /** The `declared` detail's part for each upstream that passed under a declaration, in order. */
  readonly declared: string[] = [];
  private readonly lstat: (path: string) => PathStat | { readonly error: string };
  private readonly readlink: (path: string) => string | { readonly error: string };
  private readonly header: CommandHeaderRead;
  private facts: PathFacts | undefined;
  private roots: CodeRoots | undefined;

  constructor(
    private readonly input: PathCheckInput,
    private readonly enforce: EnforceSnapshot,
    private readonly code: readonly string[],
    private readonly gate: () => PathFacts,
    io: UpstreamIo,
  ) {
    this.lstat = io.lstat ?? systemLstat;
    this.readlink = io.readlink ?? systemReadlink;
    this.header = io.commandHeader ?? systemCommandHeader;
    this.trusted.push(...code.map((path) => ({ path, kind: 'tree' as const })));
  }

  /** One upstream's first failure, or undefined. */
  judge(upstream: unknown): string | undefined {
    const id = escapeForDisplay(typeof member(upstream, 'id') === 'string' ? (member(upstream, 'id') as string) : '');
    const declared = this.enforce.declaredPrograms?.find((entry) => entry.upstream === member(upstream, 'id'));
    try {
      if (isRemote(upstream)) {
        // `upstreamCode`'s paths are judged as for a stdio upstream, though none is needed.
        this.codeRoots();
        this.declared.push(remoteDetail(upstream));
        return undefined;
      }
      const failure = this.launch(id, upstream, declared);
      if (failure === undefined && declared !== undefined) this.declared.push(UPSTREAM_DETAIL.declared(id, shortPath(declared.program)));
      return failure;
    } catch (error) {
      return error instanceof Unexaminable
        ? UPSTREAM_DETAIL.unexaminable(id, showPath(error.path), escapeForDisplay(error.code))
        : UPSTREAM_DETAIL.unexaminable(id, '/', escapeForDisplay(codeOf(error)));
    }
  }

  /** One upstream, under its declaration when it has one (`declared`): its first failure, or undefined. */
  private launch(id: string, upstream: unknown, declared: DeclaredProgram | undefined): string | undefined {
    const given = member(upstream, 'command');
    const command = typeof given === 'string' ? given : '';
    const shown = showPath(command);
    if (!command.startsWith('/')) return UPSTREAM_DETAIL.relative(id, shown);
    // A declared program skips the refused list (both name checks), the form's identification and the option allow-list.
    // The list is the native form's: a command that leads to the gate's own Node is the Node form, judged by its rules,
    // whatever its file's name, so neither name check refuses it (21A-fix15).
    const refused = (name: string): boolean => declared === undefined && refusedProgram(name) && !this.gateNode(command);
    if (refused(posix.basename(command))) return UPSTREAM_DETAIL.refused(id, shown);
    const env = strings(member(upstream, 'env'));
    const sensitive = env.find((name) => launchSensitive(name, 'upstreamEnv'));
    if (sensitive !== undefined) return UPSTREAM_DETAIL.env(id, escapeForDisplay(sensitive));

    const cwd = this.workingDirectory(member(upstream, 'cwd'));
    const program = this.where(command);
    if (program.kind === 'missing') throw new Unexaminable(program.physical, 'ENOENT');
    if (program.stat.type !== 'file') throw new Unexaminable(program.physical, program.stat.type);
    if (refused(posix.basename(program.physical))) return UPSTREAM_DETAIL.refused(id, shown);

    const roots = this.codeRoots();
    let node = false;
    if (declared !== undefined) {
      // Judged as the native form from here: every argument, no entry point, no option scan.
      const failure = this.declaredProgram(id, declared, program.physical, shown);
      if (failure !== undefined) return failure;
    } else {
      node = program.physical === this.where(this.facts!.execPath).physical;
      if (!node) {
        const header = this.header(program.physical);
        if (!(header instanceof Uint8Array)) throw new Unexaminable(program.physical, header.error);
        const verdict = nativeHeader(header);
        if (!verdict.native) {
          return verdict.wanted === undefined ? UPSTREAM_DETAIL.unsupported(id, shown) : UPSTREAM_DETAIL.wrongMachine(id, shown, verdict.wanted);
        }
        if (!roots.files.has(program.physical)) return UPSTREAM_DETAIL.notNamed(id, shown);
        node = posix.basename(program.physical) === 'node';
      }
    }

    // The upstream gets the gate's `HOME`, which `launcher` checked is `launcher.env.HOME`, when `env` names it.
    const home = env.includes('HOME') ? (this.enforce.launcher.env.HOME ?? '') : '';
    if (home !== '') {
      this.trusted.push(
        { path: posix.join(home, '.node_modules'), kind: 'tree', optional: true },
        { path: posix.join(home, '.node_libraries'), kind: 'tree', optional: true },
      );
    }
    const args = strings(member(upstream, 'args'));
    if (!node) return this.arguments(id, cwd, args, 0, declared !== undefined);

    // The selected Node's own global folder, whether or not it is the gate's (§1.3).
    this.trusted.push({ path: posix.join(posix.resolve(program.physical, '..', '..'), 'lib', 'node'), kind: 'tree', optional: true });
    const scan = scanNodeOptions(args, 0);
    if (scan.kind === 'refused') return UPSTREAM_DETAIL.option(id, escapeForDisplay(scan.option), scan.why);
    if (scan.kind === 'none') return UPSTREAM_DETAIL.entry(id, NO_ENTRY_POINT);
    // As Node resolves its entry point: against its working directory (`path.resolve`), then through every link.
    const configured = args[scan.index] as string;
    const entryPath = posix.resolve(cwd, configured);
    // A stray `NAME=value` or `name:value` read as the script may hold a secret: only its place is shown (Amendment 2, text 7).
    const unexaminable = (at: string, code: string): Unexaminable => new Unexaminable(/[:=]/.test(configured) ? argumentName(scan.index) : at, code);
    let entry: Place;
    try {
      entry = this.where(entryPath);
    } catch (error) {
      throw error instanceof Unexaminable ? unexaminable(error.path, error.code) : error;
    }
    if (entry.kind === 'missing') throw unexaminable(entry.physical, 'ENOENT');
    if (entry.stat.type !== 'file') throw unexaminable(entry.physical, entry.stat.type);
    if (!roots.files.has(entry.physical) && !roots.dirs.some((dir) => inside(entry.physical, dir))) {
      return UPSTREAM_DETAIL.entry(id, showPath(entry.physical));
    }
    this.trusted.push({ path: entryPath, kind: 'leaf' }, { path: posix.dirname(entry.physical), kind: 'tree', nodeScope: true });
    return this.arguments(id, cwd, args, scan.index + 1);
  }

  /**
   * Whether `command` leads, through its links, to the file `process.execPath` leads to: the gate's own Node. A path that
   * can't be examined isn't shown to be it; resolving it again fails in its own place.
   */
  private gateNode(command: string): boolean {
    try {
      const program = this.where(command);
      return program.kind === 'found' && program.physical === this.where(this.facts!.execPath).physical;
    } catch {
      return false;
    }
  }

  /**
   * The upstream's `cwd` (absolute), else `launcher.cwd`, where it runs then. Either way root's joins the trusted set and
   * any other the private set (21A-fix15: the inherited one was judged by nothing).
   */
  private workingDirectory(given: unknown): string {
    const path = given === undefined ? this.enforce.launcher.cwd : typeof given === 'string' ? given : '';
    if (!path.startsWith('/')) throw new Unexaminable(path, 'not an absolute path');
    const place = this.where(path);
    if (place.kind === 'missing') throw new Unexaminable(place.physical, 'ENOENT');
    if (place.stat.type !== 'directory') throw new Unexaminable(place.physical, place.stat.type);
    if (place.stat.uid === 0) this.trusted.push({ path, kind: 'leaf' });
    else this.private.push({ path, kind: 'leaf' });
    return place.physical;
  }

  /**
   * The program's own arguments: `args`, the upstream's as configured, from `first` on (21A-fix17). Each is split on
   * `:` and judged whole and part by part (one without `:` is its own only part), so a list (`.:/a.jar`) is judged
   * whatever its first part. Each is resolved: an absolute one as is, a relative one against the working directory,
   * then through its links; a relative one both as the kernel resolves it (`..` from where its links lead) and as
   * `path.resolve` writes it, where they differ. With `options` (a declared upstream, 21A-29a), each absolute path
   * written inside an option argument before `--` ({@link optionPaths}) is judged after its argument in the same way.
   * Each such path:
   * - that exists is root's (a trusted leaf) or the gate user's (a private leaf), never another user's;
   * - that doesn't exist, or passes through a file, is judged by where it could be created: its nearest existing
   *   directory, where resolving it stopped (a broken link is followed to where it points), and every directory and
   *   link on the way that isn't above that one (left through `..` or a link), each by owner as an existing path is:
   *   root's a trusted leaf, the gate user's a private leaf, another user's a failure (a link, whose directory is
   *   judged, by its owner alone). The nearest directory, when the gate user's, is judged as an existing path's
   *   directories are (21A-fix18): not writable by group or others, through the first missing path below it, a private
   *   leaf that may be missing; through a file, that file's directory stays a private leaf. So it can appear later only
   *   where the agent can't create it. A failure found for the nearest directory names the argument (21A-fix19): this
   *   check's own, and through the set entry's `missingArgument` the walk's.
   *
   * A failure here, and the argument a walk's failure names, shows a path that exists or a plain argument's
   * ({@link plainArgument}); any other argument is only its place, `args[<n>]` (21A-fix20).
   */
  private arguments(id: string, cwd: string, args: readonly string[], first: number, options = false): string | undefined {
    const uid = this.input.subject?.uid ?? this.facts!.uid;
    let ended = false;
    for (const [index, arg] of args.entries()) {
      if (index < first) continue;
      const forms = new Set<string>();
      const add = (value: string): void => {
        const parts = value.split(':');
        for (const part of parts.length > 1 ? [value, ...parts] : parts) {
          if (part.startsWith('/')) forms.add(part).add(posix.resolve(part));
          else forms.add(`${cwd}/${part}`).add(posix.resolve(cwd, part));
        }
      };
      add(arg);
      if (options && !ended) {
        for (const path of optionPaths(arg)) add(path);
      }
      if (arg === '--') ended = true;
      for (const path of forms) {
        const failure = this.argumentPath(id, index, path, plainArgument(arg), uid);
        if (failure !== undefined) return failure;
      }
    }
    return undefined;
  }

  /** One path an argument names, judged as {@link arguments} says (`plain`: its text may be shown): its failure, or undefined. */
  private argumentPath(id: string, index: number, path: string, plain: boolean, uid: number | undefined): string | undefined {
    const missing = plain ? path : argumentName(index);
    const byOwner = (at: string, owner: number, named = missing): string | undefined => {
      if (owner === 0) this.trusted.push({ path: at, kind: 'leaf' });
      else if (owner === uid) this.private.push({ path: at, kind: 'leaf' });
      else return UPSTREAM_DETAIL.argument(id, showPath(named), owner);
      return undefined;
    };
    const dirs = new Map<string, number>();
    const links: number[] = [];
    let place: Place;
    let throughFile = false;
    try {
      place = this.where(path, (at, stat) => (stat.type === 'symlink' ? links.push(stat.uid) : dirs.set(at, stat.uid)));
    } catch (error) {
      // A component that isn't a directory: nothing can be there until that file's directory changes.
      if ((error as Unexaminable).code !== 'ENOTDIR') {
        throw plain || !(error instanceof Unexaminable) ? error : new Unexaminable(argumentName(index), error.code);
      }
      place = { kind: 'missing', physical: (error as Unexaminable).path };
      throughFile = true;
    }
    if (place.kind === 'found') return byOwner(path, place.stat.uid, path);
    const other = links.find((owner) => owner !== 0 && owner !== uid);
    if (other !== undefined) return UPSTREAM_DETAIL.argument(id, showPath(missing), other);
    // The nearest existing directory was passed on the way, last; the walk judges each directory above it with it.
    const nearest = posix.dirname(place.physical);
    for (const [dir, owner] of dirs) {
      const failure = inside(nearest, dir) ? undefined : byOwner(dir, owner);
      if (failure !== undefined) return failure;
    }
    const owner = dirs.get(nearest)!;
    if (throughFile) return byOwner(nearest, owner);
    if (owner !== 0 && owner !== uid) return UPSTREAM_DETAIL.missingArgument(id, index, plain ? path : undefined, showPath(nearest), owner);
    const missingArgument: MissingArgument = { upstream: id, index, ...(plain ? { path } : {}) };
    if (owner === 0) {
      this.trusted.push({ path: nearest, kind: 'leaf', missingArgument });
      return undefined;
    }
    // The gate user's: judged as an existing path's directories are (21A-fix18), through the first missing path below
    // it, which the walk sees isn't there yet one level down; so that directory is a component, never a private leaf.
    this.private.push({ path: place.physical, kind: 'leaf', mayBeMissing: true, missingArgument });
    return undefined;
  }

  /**
   * A declared program (board decision of 2026-12-16): `program` must lead, through its links, to `physical`, the file
   * `command` leads to (a missing one leads nowhere). Then it joins the trusted set as a leaf, and each `code` path as
   * an `upstreamCode` entry does: a tree (a missing one is `owner`'s to fail), and a file's directory a tree too.
   */
  private declaredProgram(id: string, declared: DeclaredProgram, physical: string, command: string): string | undefined {
    const program = this.where(declared.program);
    if (program.kind === 'missing' || program.physical !== physical) {
      return UPSTREAM_DETAIL.declaredElsewhere(id, showPath(declared.program), command);
    }
    this.trusted.push({ path: declared.program, kind: 'leaf' });
    for (const path of declared.code) {
      this.trusted.push({ path, kind: 'tree' });
      const place = this.where(path);
      if (place.kind === 'found' && place.stat.type === 'file') this.trusted.push({ path: posix.dirname(place.physical), kind: 'tree' });
    }
    return undefined;
  }

  /** The `upstreamCode` entries resolved once; the directory of each file entry joins the code trees. */
  private codeRoots(): CodeRoots {
    if (this.roots !== undefined) return this.roots;
    const files = new Set<string>();
    const dirs: string[] = [];
    for (const path of this.code) {
      const place = this.where(path);
      if (place.kind === 'missing') continue; // `owner` fails a missing root
      if (place.stat.type === 'file') {
        files.add(place.physical);
        this.trusted.push({ path: posix.dirname(place.physical), kind: 'tree' });
      } else dirs.push(place.physical);
    }
    this.roots = { files, dirs };
    return this.roots;
  }

  /**
   * Where `path` leads (`src/enforce/walk.ts`'s resolver); one that can't be examined throws {@link Unexaminable}.
   * `passed` hears each directory and link on the way, in order.
   */
  private where(path: string, passed: (at: string, stat: PathStat) => void = () => {}): Place {
    this.facts ??= this.gate();
    const resolved = resolvePath(path, 'follow', {
      lstat: this.lstat,
      readlink: this.readlink,
      fail: (at, code) => {
        throw new Unexaminable(at, code);
      },
      component: passed,
      link: passed,
    });
    return resolved.kind === 'missing' ? { kind: 'missing', physical: resolved.physical } : resolved;
  }
}

/**
 * Judge every proxy upstream of the input's snapshot. `gate` gives the process's facts, read only when an upstream is
 * judged.
 *
 * @since v2.0 (Phase 21)
 */
export function judgeUpstreams(input: PathCheckInput, io: UpstreamIo, gate: () => PathFacts): UpstreamLaunch {
  const upstreams = member(input.config, 'upstreams');
  if (upstreams === undefined) return NOT_PROXY;
  const enforce = input.enforce;
  const code = enforce?.upstreamCode;
  const entries: readonly unknown[] = Array.isArray(upstreams) ? upstreams : [upstreams];
  if (enforce === undefined || code === undefined) {
    const nothing = { trusted: Object.freeze([]), private: Object.freeze([]) };
    // Watch mode comes here too, whatever its upstreams are.
    return entries.length > 0 && entries.every(isRemote)
      ? Object.freeze({ failure: undefined, declared: entries.map(remoteDetail).join('; '), ...nothing })
      : Object.freeze({ failure: UPSTREAM_DETAIL.noCode, ...nothing });
  }
  const judge = new LaunchJudge(input, enforce, code, gate, io);
  let failure: string | undefined;
  for (const upstream of entries) failure ??= judge.judge(upstream);
  // A failure in any upstream is the check's; otherwise one judged under a declaration, or remote, makes it `declared`.
  const declared = failure === undefined && judge.declared.length > 0 ? judge.declared.join('; ') : undefined;
  return Object.freeze({
    failure,
    ...(declared === undefined ? {} : { declared }),
    trusted: Object.freeze(judge.trusted),
    private: Object.freeze(judge.private),
  });
}

/**
 * The check's result from its judgment: `fail` with the first failure; else `declared` when an upstream was judged
 * under a declaration, naming each such upstream and its program, or is a remote server; else `pass`.
 *
 * @since v2.0 (Phase 21)
 */
export function upstreamResult(launch: UpstreamLaunch): EnforceCheckResult {
  if (launch.failure !== undefined) return Object.freeze({ id: 'upstream', status: 'fail', detail: launch.failure });
  return launch.declared === undefined
    ? Object.freeze({ id: 'upstream', status: 'pass', detail: '' })
    : Object.freeze({ id: 'upstream', status: 'declared', detail: launch.declared });
}
