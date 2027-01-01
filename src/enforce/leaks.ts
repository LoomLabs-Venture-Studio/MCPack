/**
 * The warning about keys in memory reaching a disk ("Keys at rest" in docs/enforce-mode.md): swap, and core dumps.
 *
 * It refuses nothing. MCPack can't tell encrypted swap from plain, and a container reads its host's swap. A file that
 * can't be read gives no reason.
 *
 * A `core_pattern` that starts with `|` pipes dumps to a program, and one that starts with `@` (newer kernels) sends
 * them to a socket. The soft limit isn't taken to hold either back (not tried for the socket). For a pipe: apport stores the memory at a limit of 0. systemd-coredump stores no memory then, but its source shows it still
 * writes the process's environment to the journal, so it counts like any other.
 *
 * @since v2.0 (Phase 21)
 */
import { SYSTEM_READS } from './io.js';
import type { EnforceIo } from './io.js';

/** The operator's line for one enforce start, or undefined. Linux only. */
export function memoryLeakWarning(io: EnforceIo): string | undefined {
  if ((io.platform ?? process.platform) !== 'linux') return undefined;
  const read = io.readTextFile ?? SYSTEM_READS.readTextFile;
  const text = (path: string): string => {
    const got = read(path);
    return typeof got === 'string' ? '' : got.text;
  };
  const reasons: string[] = [];
  // One header line, then one line for each swap area.
  const [header, ...areas] = text('/proc/swaps').split('\n');
  if (header!.startsWith('Filename') && areas.some((line) => line.trim() !== '')) reasons.push('it has swap');
  const collected = /^[|@]/.test(text('/proc/sys/kernel/core_pattern'));
  // The soft limit: a number of bytes, or `unlimited`.
  const soft = /^Max core file size\s+(\d+|unlimited)\s/m.exec(text('/proc/self/limits'))?.[1];
  if (collected || (soft !== undefined && soft !== '0')) reasons.push('the gate may leave a core dump');
  if (reasons.length === 0) return undefined;
  return `MCPack: warning: keys in memory could reach this machine's disk: ${reasons.join(' and ')}. See docs/enforce-mode.md.`;
}
