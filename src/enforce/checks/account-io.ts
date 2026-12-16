/**
 * The account checks' operating-system reads (21A-11; contracts draft §1.4, §1.10): what `root`, `privileges`,
 * `ancestor_user` and `wsl` read when the test seam doesn't answer. Every read is total: it returns the text it read
 * or one of the seam's answers (`'unreadable'`, `'missing'`, `'vanished'`, `'error'`), and never throws, so a check
 * always decides. Commands run by absolute path with argument arrays and a fixed environment, never through a shell.
 *
 * Nothing here reads MCPack's own environment or arguments, and nothing is cached: each start reads afresh.
 *
 * @since v2.0 (Phase 21)
 */
import { spawnSync } from 'node:child_process';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import type { EnforceIo } from '../io.js';

/** How long `id` or `ps` may take before the read counts as failed (an NSS or directory-service lookup that hangs). */
export const COMMAND_TIMEOUT_MS = 5_000;
/** The commands' environment: fixed, so no variable of the gate's reaches them, and `C` messages. */
const COMMAND_ENV: Readonly<Record<string, string>> = Object.freeze({ LC_ALL: 'C', PATH: '/usr/bin:/bin' });
const COMMAND_MAX_BYTES = 64 * 1_024;

/** An error's `code`, when it is text. */
export function codeOf(error: unknown): string | undefined {
  const code: unknown = Object(error).code;
  return typeof code === 'string' ? code : undefined;
}

/** `process.getuid()` and `process.geteuid()`. */
export function systemUserIds(): { readonly real: number; readonly effective: number } | 'unreadable' {
  try {
    if (typeof process.getuid !== 'function' || typeof process.geteuid !== 'function') return 'unreadable';
    return { real: process.getuid(), effective: process.geteuid() };
  } catch {
    return 'unreadable';
  }
}

/** `process.getgid()`, `process.getegid()` and `process.getgroups()`. */
export function systemGroupIds(): { readonly real: number; readonly effective: number; readonly supplementary: readonly number[] } | 'unreadable' {
  try {
    if (typeof process.getgid !== 'function' || typeof process.getegid !== 'function' || typeof process.getgroups !== 'function') {
      return 'unreadable';
    }
    return { real: process.getgid(), effective: process.getegid(), supplementary: process.getgroups() };
  } catch {
    return 'unreadable';
  }
}

/** Run `file` with `args`, no shell, the fixed environment and a timeout. */
function run(file: string, args: readonly string[]): { readonly status: number | null; readonly stdout: string; readonly stderr: string } | 'error' {
  const result = spawnSync(file, args, {
    encoding: 'utf8',
    env: COMMAND_ENV,
    maxBuffer: COMMAND_MAX_BYTES,
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: COMMAND_TIMEOUT_MS,
  });
  if (result.error !== undefined) return 'error';
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

/**
 * `/usr/bin/id -Gn` (`file` is for MCPack's own tests), or `id -Gn -- <user>` for another account: the group names, or
 * `'unreadable'` on any failure.
 */
export function systemGroupNames(file = '/usr/bin/id', user?: string): string | 'unreadable' {
  const result = run(file, user === undefined ? ['-Gn'] : ['-Gn', '--', user]);
  return result !== 'error' && result.status === 0 ? result.stdout : 'unreadable';
}

/**
 * `/bin/ps -o <fields> -p <pid>` (`file` is for MCPack's own tests). Exit 1 with no output at all is how `ps` says
 * the process doesn't exist (`'vanished'`); anything else that isn't exit 0 is `'error'`.
 */
export function systemPs(fields: string, pid: number, file = '/bin/ps'): string | 'vanished' | 'error' {
  const result = run(file, ['-o', fields, '-p', String(pid)]);
  if (result === 'error') return 'error';
  if (result.status === 0) return result.stdout;
  return result.status === 1 && result.stdout.trim() === '' && result.stderr.trim() === '' ? 'vanished' : 'error';
}

/** Whether a process exists: `kill(pid, 0)`. `EPERM` means it exists and is another user's; undefined: can't tell. */
export function processExists(pid: number): boolean | undefined {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    const code = codeOf(error);
    return code === 'ESRCH' ? false : code === 'EPERM' ? true : undefined;
  }
}

/**
 * `<root>/<pid>/status` (`root` is for MCPack's own tests). Hidden (`hidepid`; an LSM) is `'unreadable'`: `EACCES`
 * or `EPERM`, or no entry while `kill(pid, 0)` says the process exists. No entry and no process is `'vanished'`.
 * The gate's own status (`'self'`) never vanishes, and every other failure is `'error'`.
 */
export function systemProcessStatus(pid: number | 'self', root = '/proc'): string | 'unreadable' | 'vanished' | 'error' {
  try {
    return readFileSync(`${root}/${pid === 'self' ? 'self' : String(pid)}/status`, 'utf8');
  } catch (error: unknown) {
    const code = codeOf(error);
    if (code === 'EACCES' || code === 'EPERM') return 'unreadable';
    if (pid !== 'self' && (code === 'ENOENT' || code === 'ESRCH')) {
      const exists = processExists(pid);
      return exists === undefined ? 'error' : exists ? 'unreadable' : 'vanished';
    }
    return 'error';
  }
}

/** A kernel text file (`/proc/sys/kernel/osrelease`, `/proc/version`): its text, `'missing'` or `'unreadable'`. */
export function systemKernelText(path: string): string | 'missing' | 'unreadable' {
  try {
    return readFileSync(path, 'utf8');
  } catch (error: unknown) {
    return codeOf(error) === 'ENOENT' ? 'missing' : 'unreadable';
  }
}

/** The names in `dir` (`/proc/sys/fs/binfmt_misc`): `'missing'` when it doesn't exist, `'unreadable'` otherwise. */
export function systemBinfmtEntries(dir = '/proc/sys/fs/binfmt_misc'): readonly string[] | 'missing' | 'unreadable' {
  try {
    return readdirSync(dir);
  } catch (error: unknown) {
    return codeOf(error) === 'ENOENT' ? 'missing' : 'unreadable';
  }
}

/** Whether `path` (`/run/WSL`) exists, of any type: `'present'`, `'missing'` or `'unreadable'`. */
export function systemRunWsl(path = '/run/WSL'): 'present' | 'missing' | 'unreadable' {
  try {
    lstatSync(path);
    return 'present';
  } catch (error: unknown) {
    const code = codeOf(error);
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'unreadable';
  }
}

/** The account checks' reads, every member answered: the seam's where it gives one, else the operating system's. */
export interface AccountReads {
  readonly platform: string;
  readonly userIds: NonNullable<EnforceIo['userIds']>;
  readonly groupIds: NonNullable<EnforceIo['groupIds']>;
  readonly groupNames: NonNullable<EnforceIo['groupNames']>;
  readonly parentPid: NonNullable<EnforceIo['parentPid']>;
  readonly processStatus: NonNullable<EnforceIo['processStatus']>;
  readonly ps: NonNullable<EnforceIo['ps']>;
  readonly kernelText: NonNullable<EnforceIo['kernelText']>;
  readonly binfmtEntries: NonNullable<EnforceIo['binfmtEntries']>;
  readonly runWsl: NonNullable<EnforceIo['runWsl']>;
}

/** The reads one check makes, for `io`. */
export function accountReads(io: EnforceIo): AccountReads {
  return {
    platform: io.platform ?? process.platform,
    userIds: io.userIds ?? systemUserIds,
    groupIds: io.groupIds ?? systemGroupIds,
    groupNames: io.groupNames ?? ((user) => systemGroupNames(undefined, user)),
    parentPid: io.parentPid ?? (() => process.ppid),
    processStatus: io.processStatus ?? ((pid) => systemProcessStatus(pid)),
    ps: io.ps ?? ((fields, pid) => systemPs(fields, pid)),
    kernelText: io.kernelText ?? systemKernelText,
    binfmtEntries: io.binfmtEntries ?? (() => systemBinfmtEntries()),
    runWsl: io.runWsl ?? (() => systemRunWsl()),
  };
}

/** The text a read answered, or undefined for any of the seam's answers (or anything that isn't text). */
export function textOf(answer: unknown): string | undefined {
  if (typeof answer !== 'string') return undefined;
  return answer === 'unreadable' || answer === 'missing' || answer === 'vanished' || answer === 'error' ? undefined : answer;
}

const isId = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** The real and effective user IDs a read answered, or undefined for `'unreadable'` or anything malformed. */
export function userIdsOf(answer: unknown): { readonly real: number; readonly effective: number } | undefined {
  if (typeof answer !== 'object' || answer === null) return undefined;
  const { real, effective } = answer as { real?: unknown; effective?: unknown };
  return isId(real) && isId(effective) ? { real, effective } : undefined;
}

/** The group IDs a read answered (real, effective, then the supplementary ones), or undefined. */
export function groupIdsOf(answer: unknown): readonly number[] | undefined {
  if (typeof answer !== 'object' || answer === null) return undefined;
  const { real, effective, supplementary } = answer as { real?: unknown; effective?: unknown; supplementary?: unknown };
  if (!Array.isArray(supplementary)) return undefined;
  const ids: unknown[] = [real, effective, ...(supplementary as unknown[])];
  return ids.every(isId) ? ids : undefined;
}

/**
 * A `/proc/<pid>/status` file's fields, name to value (`Uid: 1000 1000 1000 1000`). Undefined when a name appears
 * twice: the kernel never writes that, so the text isn't a status file and can't be judged.
 */
export function statusFields(text: string): ReadonlyMap<string, string> | undefined {
  const fields = new Map<string, string>();
  for (const line of text.split('\n')) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const name = line.slice(0, colon);
    if (fields.has(name)) return undefined;
    fields.set(name, line.slice(colon + 1).trim());
  }
  return fields;
}

/** A status line of exactly four decimal IDs (`Uid:`, `Gid:`: real, effective, saved, file-system), else undefined. */
export function fourIds(value: string | undefined): readonly number[] | undefined {
  if (value === undefined) return undefined;
  const parts = value.split(/\s+/);
  if (parts.length !== 4 || !parts.every((part) => /^\d{1,10}$/.test(part))) return undefined;
  return parts.map(Number);
}
