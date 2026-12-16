/**
 * The enforce check's test seam (21A-09a; contracts draft §1.10). [INTERNAL]
 *
 * It rides the same internal input as `journalIo` and `evidenceIo`: `assemble`'s second argument, which only MCPack's
 * own tests build. The package exports map exposes only `.` and `./conformance`, `src/index.ts` re-exports nothing from
 * this module, and `createMCPackServer`, `mcpack` and `createMCPackProxy` build their input themselves, without it. There
 * is no option, environment variable or flag that reaches it: "No public option enforces as the same user" (Q2 (a)).
 *
 * Each check plan adds the members its own reads need (the operating-system reads of §1.10) and deletes its stub.
 *
 * @since v2.0 (Phase 21)
 */
export interface EnforceIo {
  /**
   * The checks no plan has built yet fail closed (a stub that reports `not built`); with this set they pass, so MCPack's
   * own tests can enforce. 21A-15 deletes this member and asserts no stub is left.
   */
  readonly unbuiltChecksPass?: boolean;

  // 21A-11: the account checks' reads (`root`, `privileges`, `ancestor_user`, `wsl`; draft §1.4, §1.10). A member left
  // out is read from the operating system (`src/enforce/checks/account-io.ts`).
  /** `process.platform`: `linux` reads `/proc`, `darwin` runs `/bin/ps`; any other platform fails the checks that read either. */
  readonly platform?: string;
  /** `process.getuid()` and `process.geteuid()`; `'unreadable'` where Node has neither. */
  readonly userIds?: () => { readonly real: number; readonly effective: number } | 'unreadable';
  /** `process.getgid()`, `process.getegid()` and `process.getgroups()` (which may omit the primary group); `'unreadable'`. */
  readonly groupIds?: () => { readonly real: number; readonly effective: number; readonly supplementary: readonly number[] } | 'unreadable';
  /** `/usr/bin/id -Gn`'s standard output; `'unreadable'` when it can't run, exits non-zero or times out. */
  readonly groupNames?: () => string | 'unreadable';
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
}
