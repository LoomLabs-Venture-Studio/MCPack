/**
 * The enforce check's test seam (21A-09a; contracts draft §1.10). [INTERNAL]
 *
 * It rides the same internal input as `journalIo` and `evidenceIo`: `assemble`'s second argument, which only MCPack's
 * own tests build. The package exports map exposes only `.` and `./conformance`, `src/index.ts` re-exports nothing from
 * this module, and `createMCPackServer`, `mcpack` and `createMCPackProxy` build their input themselves, without it. There
 * is no option, environment variable or flag that reaches it: "No public option enforces as the same user" (Q2 (a)).
 *
 * Each check plan adds the members its own reads need (the operating-system reads of §1.10) and deletes its stub. A
 * member left out reads the real system ({@link SYSTEM_READS}).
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
  /**
   * The checks no plan has built yet fail closed (a stub that reports `not built`); with this set they pass, so MCPack's
   * own tests can enforce. 21A-15 deletes this member and asserts no stub is left.
   */
  readonly unbuiltChecksPass?: boolean;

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
