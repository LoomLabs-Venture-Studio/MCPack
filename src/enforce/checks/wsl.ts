/**
 * The `wsl` check (21A-11; contracts draft §1.4 row `wsl`, the paragraph after the table, §1.6, §1.11 item 3). Under
 * WSL a Windows process may start one in the distribution as any Linux user (`wsl.exe -u`, unverified), so only the
 * operator's statement `windowsSideTrusted` answers it: `declared`. Any of four marks is WSL: `osrelease` or
 * `/proc/version` containing `WSL` or `microsoft`, an entry of `/proc/sys/fs/binfmt_misc/` starting `WSLInterop`
 * (all three in any case), or `/run/WSL`. A read that fails fails the check (§1.1: `wsl` has no `unreadable`
 * status). macOS isn't WSL and is read nothing. A kernel that hides WSL's marks isn't detected:
 * `agentCannotBecomeGateUser` names the Windows host, so the declaration covers it (C21A-6).
 *
 * @since v2.0 (Phase 21)
 */
import type { EnforceCheckInput, EnforceCheckResult } from '../check.js';
import type { EnforceIo } from '../io.js';
import { accountReads, textOf } from './account-io.js';

/**
 * `<detail>` texts for `wsl`: §1.6's two, and one this plan adds for `/run/WSL`, which isn't under `/proc`
 * (21A-11-SUMMARY).
 */
export const WSL_DETAIL = Object.freeze({
  untrusted: "this is WSL, and config.enforce.declaration.windowsSideTrusted isn't true",
  procUnreadable: "/proc can't be read",
  runUnreadable: "/run/WSL can't be examined",
  declared: 'this is WSL; config.enforce.declaration.windowsSideTrusted covers it',
});

const KERNEL_MARK = /wsl|microsoft/i;
const BINFMT_MARK = /^wslinterop/i;

function outcome(status: 'pass' | 'fail' | 'declared', detail: string): EnforceCheckResult {
  return Object.freeze({ id: 'wsl', status, detail });
}

/** The `wsl` check: the machine's marks, and the operator's `windowsSideTrusted`. */
export function wslCheck(input: EnforceCheckInput, io: EnforceIo): EnforceCheckResult {
  const reads = accountReads(io);
  if (reads.platform === 'darwin') return outcome('pass', '');
  if (reads.platform !== 'linux') return outcome('fail', WSL_DETAIL.procUnreadable);
  const osrelease = textOf(reads.kernelText('/proc/sys/kernel/osrelease'));
  const version = textOf(reads.kernelText('/proc/version'));
  const binfmt = reads.binfmtEntries();
  // A missing binfmt_misc directory is a kernel without it: no mark. Every other failure fails.
  if (osrelease === undefined || version === undefined || (binfmt !== 'missing' && !Array.isArray(binfmt))) {
    return outcome('fail', WSL_DETAIL.procUnreadable);
  }
  const run = reads.runWsl();
  if (run !== 'present' && run !== 'missing') return outcome('fail', WSL_DETAIL.runUnreadable);
  const wsl =
    KERNEL_MARK.test(osrelease) ||
    KERNEL_MARK.test(version) ||
    (Array.isArray(binfmt) && binfmt.some((entry) => BINFMT_MARK.test(String(entry)))) ||
    run === 'present';
  if (!wsl) return outcome('pass', '');
  return input.enforce?.declaration?.windowsSideTrusted === true ? outcome('declared', WSL_DETAIL.declared) : outcome('fail', WSL_DETAIL.untrusted);
}
