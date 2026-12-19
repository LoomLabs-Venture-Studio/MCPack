/**
 * The programs a proxy upstream's native form may never run (21A-13b; contracts draft §1.3 "A proxy upstream's launch
 * chain", "The native form") [DOCUMENTED; the list only grows]: shells, `env`, other languages' interpreters, other
 * JavaScript runtimes, package runners, container runtimes' clients, process wrappers and the dynamic loader. Each
 * runs code or another program it is given, so a file `config.enforce.upstreamCode` names itself is still refused when
 * its name, as given or as resolved, is on this list: a mistaken listing doesn't override it.
 *
 * The entries are the draft's plus the board's additions of 2026-12-16 (decision Q1, `21-CONTEXT.md`, "Board decision:
 * Q1"). Two pattern forms, both compared without regard to case:
 * - an entry ending `*` matches every name that starts with what precedes it, that prefix itself included
 *   (`python*`: `python`, `python3`, `python3.12`);
 * - an entry ending `+` matches every name that starts with what precedes it and has at least one more character, the
 *   bare prefix excluded (`node+`: `nodejs`, `node20`, `node-v22`, never `node`: `node` is the Node form's name and
 *   isn't refused, but a renamed Node would skip that form's option allow-list). The gate's own Node, whatever its
 *   name, is the Node form and never compared with this list (`src/enforce/checks/upstream.ts`).
 *
 * @since v2.0 (Phase 21)
 */

/**
 * The refused names by the draft's categories. One constant: the board's additions are a line each, here.
 *
 * @since v2.0 (Phase 21)
 */
export const REFUSED_PROGRAMS = Object.freeze({
  shells: Object.freeze(['sh', 'bash', 'dash', 'zsh', 'ksh', 'fish', 'ash', 'mksh', 'csh', 'tcsh', 'rbash', 'pwsh']),
  env: Object.freeze(['env']),
  interpreters: Object.freeze([
    'python*',
    'pypy*',
    'ruby*',
    'perl*',
    'php*',
    'java',
    'lua*',
    'Rscript',
    'tclsh*',
    'awk',
    'gawk',
    'mawk',
    'nawk',
  ]),
  // Board decision Q1 (2026-12-16): `node+` is every `node…` name but `node` itself, which is the Node form.
  javascriptRuntimes: Object.freeze(['nodejs', 'node+', 'deno', 'bun', 'qjs']),
  packageRunners: Object.freeze(['npm', 'npx', 'pnpm', 'yarn', 'uv', 'uvx', 'pipx']),
  // Board decision Q1 (2026-12-16).
  containerClients: Object.freeze(['docker', 'podman', 'nerdctl', 'ctr', 'crictl', 'runc', 'crun', 'kubectl']),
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
    'setarch',
    'i386',
    'x86_64',
    'linux32',
    'linux64',
    'prlimit',
    'script',
    'watch',
    'sg',
    'newgrp',
    'dbus-run-session',
    'ip',
    'find',
    'capsh',
    'pkexec',
    'arch',
    'sandbox-exec',
    'caffeinate',
    'osascript',
  ]),
  dynamicLoader: Object.freeze(['ld.so', 'ld-linux*', 'ld64.so*', 'dyld']),
} satisfies Record<string, readonly string[]>);

/** Every entry, in the draft's order (the board's additions after each category's draft names). */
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
    if (pattern.endsWith('*')) return lower.startsWith(pattern.slice(0, -1));
    if (pattern.endsWith('+')) return lower.length > pattern.length - 1 && lower.startsWith(pattern.slice(0, -1));
    return lower === pattern;
  });
}
