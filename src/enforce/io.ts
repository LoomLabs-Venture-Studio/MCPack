/**
 * The enforce check's test seam (21A-09a; contracts draft §1.10). [INTERNAL]
 *
 * It rides the same internal input as `journalIo` and `evidenceIo`: `assemble`'s second argument, which only MCPack's
 * own tests build. The package exports map exposes only `.` and `./conformance`, `src/index.ts` re-exports nothing from
 * this module, and `createMCPackServer`, `mcpack` and `createMCPackProxy` build their input themselves, without it. There
 * is no option, environment variable or flag that reaches it: "No public option enforces as the same user" (Q2 (a)).
 *
 * Each check has the members its own reads need (the operating-system reads of §1.10). A member left out reads the real
 * system ({@link SYSTEM_READS}). No member makes a check pass: MCPack's own tests enforce through a seam whose every
 * read answers as a correctly installed gate would (`test/support/enforce.ts`).
 *
 * @since v2.0 (Phase 21)
 */
import { execFileSync } from 'node:child_process';
import { closeSync, constants, fstatSync, openSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { parseIdOutput } from './sudo/nss.js';

/**
 * A text file as a check reads it (§1.1, §1.10): its text, or why there is none. `missing` is `ENOENT` (or `ENOTDIR`: a
 * component isn't a directory), so the file doesn't exist; `unreadable` is `EACCES` or `EPERM` on a file that exists;
 * `failed` is anything else (another error, or something that isn't a regular file), which no check can judge.
 */
export type EnforceTextRead = { readonly text: string } | 'missing' | 'unreadable' | 'failed';

/** A directory listing (an `@includedir`): the names of its regular files, or why there are none (as a file read, but `ENOTDIR` is `failed`). */
export type EnforceListing = { readonly names: readonly string[] } | 'missing' | 'unreadable' | 'failed';

/** A user as NSS answers for it (`/usr/bin/id <user>`): its name, its ID and its groups, primary first. */
export interface EnforceUser {
  readonly name: string;
  readonly uid: number;
  readonly groups: readonly { readonly gid: number; readonly name?: string }[];
}

/** A user looked up: found, `missing` (no such user), or `unreadable` (the lookup failed, so nothing can be judged). */
export type EnforceUserRead = EnforceUser | 'missing' | 'unreadable';

export interface EnforceIo {
  // 21A-11: the account checks' reads (`root`, `privileges`, `ancestor_user`, `wsl`; draft §1.4, §1.10). A member left
  // out is read from the operating system (`src/enforce/checks/account-io.ts`).
  /** `process.platform`: `linux` reads `/proc`, `darwin` runs `/bin/ps`; any other platform fails the checks that read either. */
  readonly platform?: string;
  /** `process.getuid()` and `process.geteuid()`; `'unreadable'` where Node has neither. */
  readonly userIds?: () => { readonly real: number; readonly effective: number } | 'unreadable';
  /** `process.getgid()`, `process.getegid()` and `process.getgroups()` (which may omit the primary group); `'unreadable'`. */
  readonly groupIds?: () => { readonly real: number; readonly effective: number; readonly supplementary: readonly number[] } | 'unreadable';
  /**
   * `/usr/bin/id -Gn`'s standard output (given a user, `/usr/bin/id -Gn -- <user>`, for `mcpack enforce check
   * --gate-user`); `'unreadable'` when it can't run, exits non-zero or times out.
   */
  readonly groupNames?: (user?: string) => string | 'unreadable';
  /** `process.ppid`: where the walk of the gate's ancestors starts. */
  readonly parentPid?: () => number;
  /**
   * `/proc/<pid>/status` (`'self'`: the gate's own). `'vanished'`: the process is gone; `'unreadable'`: it exists and
   * its status is hidden from the gate (`hidepid`; `EACCES`, `EPERM`); `'error'`: any other failure.
   */
  readonly processStatus?: (pid: number | 'self') => string | 'unreadable' | 'vanished' | 'error';
  /** `/bin/ps -o <fields> -p <pid>` (macOS): its standard output; `'vanished'`: no such process; `'error'`: any other failure. */
  readonly ps?: (fields: string, pid: number) => string | 'vanished' | 'error';
  /** `/proc/sys/kernel/osrelease` or `/proc/version`; `'missing'`, or `'unreadable'` for any other failure. */
  readonly kernelText?: (path: '/proc/sys/kernel/osrelease' | '/proc/version') => string | 'missing' | 'unreadable';
  /** The names in `/proc/sys/fs/binfmt_misc/`; `'missing'` when the directory doesn't exist, `'unreadable'` for any other failure. */
  readonly binfmtEntries?: () => readonly string[] | 'missing' | 'unreadable';
  /** Whether `/run/WSL` exists: `'present'`, `'missing'`, or `'unreadable'` when it can't be examined. */
  readonly runWsl?: () => 'present' | 'missing' | 'unreadable';

  // 21A-12a: the path checks' reads (`owner`, `mode`; draft §1.4, §1.10). A member left out reads the operating system
  // (`src/enforce/walk.ts`, `src/enforce/acl-macos.ts`, `src/enforce/paths.ts`).
  /** `lstat` of one path: its type, owner, mode, device and inode, or the error's code. */
  readonly lstat?: import('./walk.js').PathIo['lstat'];
  /** `readlink` of one link: its target, or the error's code. */
  readonly readlink?: import('./walk.js').PathIo['readlink'];
  /** A directory's entry names, or the error's code (a name that isn't UTF-8: `EILSEQ`). */
  readonly readdir?: import('./walk.js').PathIo['readdir'];
  /** macOS: each path's ACL entry lines as `/bin/ls -lde` prints them, or `'unreadable'`. */
  readonly macAcls?: import('./walk.js').PathIo['macAcls'];
  /** `/proc/self/mountinfo`'s text, or the error's code (judged on WSL only). */
  readonly mountinfo?: import('./walk.js').PathIo['mountinfo'];
  /** The process's facts the walk reads: platform, WSL's marks, user ID, `execPath`, working and package directories. */
  readonly pathFacts?: import('./paths.js').PathCheckIo['pathFacts'];

  /** `sudo` (21A-14): a text file: `sudoers` and its includes, `doas.conf`, `nsswitch.conf`. */
  readonly readTextFile?: (path: string) => EnforceTextRead;
  /** `sudo` (21A-14): the regular files of a directory (`@includedir`). */
  readonly listDirectory?: (path: string) => EnforceListing;
  /** `sudo` (21A-14): a user by name or ID through NSS, with its groups (the gate's user, a run-as user, a `doas` target). */
  readonly lookupUser?: (user: string) => EnforceUserRead;
  /** `sudo` (21A-14): the user running the gate (its name and ID), or `unreadable` when it has no account entry. */
  readonly processUser?: () => { readonly name: string; readonly uid: number } | 'unreadable';

  // 21A-13a: the `launcher` check's reads (draft §1.4 row `launcher`, §1.10). A member left out reads the process
  // (`src/enforce/checks/launcher.ts`).
  /** The gate's process as Node started it: `process.cwd()`, `execPath`, `execArgv`, `argv` and `env`. */
  readonly launch?: import('./checks/launcher.js').LauncherIo['launch'];
  /** Whether the script (`argv[1]`) is a regular file itself (`lstat`: a link isn't). */
  readonly scriptIsFile?: import('./checks/launcher.js').LauncherIo['scriptIsFile'];

  /**
   * The `secrets` check's read, and the readers' second look (`src/enforce/storage.ts`): the file system a path is on, or,
   * given a descriptor, an open file: `statfs`'s type, or the error's code. Asked only where `platform` is `linux`.
   */
  readonly fileSystem?: import('./storage.js').FileSystemRead;

  // 21A-13b: the `upstream` check's read beyond the walk's (draft §1.4 row `upstream`, §1.10). Left out, the file is read
  // (`src/enforce/binary.ts`).
  /** A proxy upstream's command: its first bytes (an ELF or Mach-O header, a `#!` line), or the error's code. */
  readonly commandHeader?: import('./binary.js').CommandHeaderRead;
}

function errorCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : undefined;
}

function failure(error: unknown): 'missing' | 'unreadable' | 'failed' {
  const code = errorCode(error);
  if (code === 'ENOENT' || code === 'ENOTDIR') return 'missing';
  if (code === 'EACCES' || code === 'EPERM') return 'unreadable';
  return 'failed';
}

/** Read a regular file as UTF-8. Opened without blocking, so a FIFO planted where a file is expected can't hang startup. */
function readTextFile(path: string): EnforceTextRead {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (error) {
    return failure(error);
  }
  try {
    if (!fstatSync(fd).isFile()) return 'failed';
    return { text: readFileSync(fd, 'utf8') };
  } catch (error) {
    return failure(error);
  } finally {
    closeSync(fd);
  }
}

/**
 * The regular files of a directory, as `sudo` reads an `@includedir`: entries that aren't regular files are skipped.
 * Only `ENOENT` is a missing directory: `ENOTDIR` (the path is a file) is an error `sudo` itself refuses, so `failed`.
 */
function listDirectory(path: string): EnforceListing {
  let names: string[];
  try {
    names = readdirSync(path);
  } catch (error) {
    return errorCode(error) === 'ENOTDIR' ? 'failed' : failure(error);
  }
  return {
    names: names.filter((name) => {
      try {
        return statSync(join(path, name)).isFile();
      } catch {
        // Kept: reading it says why it can't be read.
        return true;
      }
    }),
  };
}

/** `/usr/bin/id <user>` in the C locale; a "no such user" answer is `missing`, any other failure `unreadable`. */
function lookupUser(user: string): EnforceUserRead {
  let out: string;
  try {
    out = execFileSync('/usr/bin/id', ['--', user], {
      encoding: 'utf8',
      env: { LC_ALL: 'C' },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 10_000,
      maxBuffer: 1 << 20,
    });
  } catch (error) {
    const stderr = (error as { stderr?: unknown } | null)?.stderr;
    return typeof stderr === 'string' && /no such user/i.test(stderr) ? 'missing' : 'unreadable';
  }
  return parseIdOutput(out) ?? 'unreadable';
}

function processUser(): { readonly name: string; readonly uid: number } | 'unreadable' {
  try {
    const info = userInfo();
    return { name: info.username, uid: info.uid };
  } catch {
    return 'unreadable';
  }
}

/** The real system's reads, for every member a caller of the seam leaves out. */
export const SYSTEM_READS = Object.freeze({ readTextFile, listDirectory, lookupUser, processUser });
