/**
 * The programs a proxy upstream's native form may never run (21A-13b; contracts draft §1.3 "A proxy upstream's launch
 * chain", "The native form") [DOCUMENTED; the list only grows]: shells, `env`, other languages' interpreters, other
 * JavaScript runtimes, package runners, container runtimes' clients, process wrappers and the dynamic loader. Each
 * runs code or another program it is given, so a file `config.enforce.upstreamCode` names itself is still refused when
 * its name, as given or as resolved, is on this list: a mistaken listing doesn't override it.
 *
 * The entries are the draft's, exactly as §1.3 names them. An entry ending `*` matches every name that starts with
 * what precedes it (`python*`: `python3`, `python3.12`).
 *
 * @since v2.0 (Phase 21)
 */

/**
 * The refused names by the draft's categories. One constant: the board's additions are a line each, here.
 *
 * @since v2.0 (Phase 21)
 */
export const REFUSED_PROGRAMS = Object.freeze({
  shells: Object.freeze(['sh', 'bash', 'dash', 'zsh', 'ksh', 'fish']),
  env: Object.freeze(['env']),
  interpreters: Object.freeze(['python*', 'ruby', 'perl', 'php', 'java', 'lua', 'Rscript', 'tclsh', 'awk', 'gawk']),
  // Pending the board's answer of 2026-12-16: the draft names this category but none of its programs, so it holds
  // none yet (21A-13b's SUMMARY, "Pending the board (2026-12-16)").
  javascriptRuntimes: Object.freeze([] as string[]),
  packageRunners: Object.freeze(['npm', 'npx', 'pnpm', 'yarn', 'uv', 'uvx', 'pipx']),
  // Pending the board's answer of 2026-12-16: the draft names this category but none of its programs, so it holds
  // none yet (21A-13b's SUMMARY, "Pending the board (2026-12-16)").
  containerClients: Object.freeze([] as string[]),
  processWrappers: Object.freeze([
    'timeout',
    'nice',
    'ionice',
    'nohup',
    'stdbuf',
    'setsid',
    'setpriv',
    'chrt',
    'taskset',
    'numactl',
    'flock',
    'xargs',
    'time',
    'chroot',
    'unshare',
    'nsenter',
    'runuser',
    'su',
    'sudo',
    'doas',
    'systemd-run',
    'firejail',
    'bwrap',
    'strace',
    'ltrace',
    'gdb',
    'valgrind',
    'busybox',
    'toybox',
  ]),
  dynamicLoader: Object.freeze(['ld.so', 'ld-linux*', 'ld64.so*', 'dyld']),
} satisfies Record<string, readonly string[]>);

/** Every entry, in the draft's order. */
const ENTRIES: readonly string[] = Object.values(REFUSED_PROGRAMS).flat();

/**
 * Whether a program's file name is on the refused list. Compared without regard to case: macOS's file systems
 * usually ignore it, so `/usr/bin/Timeout` there is `timeout`.
 *
 * @since v2.0 (Phase 21)
 */
export function refusedProgram(name: string): boolean {
  const lower = name.toLowerCase();
  return ENTRIES.some((entry) => {
    const pattern = entry.toLowerCase();
    return pattern.endsWith('*') ? lower.startsWith(pattern.slice(0, -1)) : lower === pattern;
  });
}
