/**
 * The `root` check (21A-11; contracts draft §1.4 row `root`, §1.6). The gate's real, effective, saved and file-system
 * user IDs: none may be 0, and all must be equal (a set-user-ID start leaves them different, and a saved ID of 0 can
 * be taken back). Linux: `getuid`, `geteuid` and the four of `/proc/self/status`'s `Uid:`; macOS: `getuid`, `geteuid`
 * and `/bin/ps -o svuid= -p <pid>` (macOS has no file-system user ID). One that can't be read fails: `root` has no
 * `unreadable` status (§1.1).
 *
 * @since v2.0 (Phase 21)
 */
import type { EnforceCheckInput, EnforceCheckResult } from '../check.js';
import type { EnforceIo } from '../io.js';
import { accountReads, fourIds, statusFields, textOf, userIdsOf } from './account-io.js';

/** §1.6's `<detail>` texts for `root`. */
export const ROOT_DETAIL = Object.freeze({
  root: 'the gate runs as root',
  differ: "the gate's real, effective, saved and file-system users differ",
  unreadable: "the gate's user IDs can't be read",
});

/** One user ID of the subject, or `'unreadable'`. */
export type UserIdReading = number | 'unreadable';

function outcome(status: 'pass' | 'fail', detail: string): EnforceCheckResult {
  return Object.freeze({ id: 'root', status, detail });
}

/**
 * The gate process's own user IDs, as `root` judges them: `getuid`, `geteuid`, then on Linux the four of
 * `/proc/self/status`'s `Uid:` line, on macOS the saved ID from `ps`. On another platform the saved ID can't be read.
 */
export function gateUserIds(io: EnforceIo): readonly UserIdReading[] {
  const reads = accountReads(io);
  const own = userIdsOf(reads.userIds());
  const ids: UserIdReading[] = own === undefined ? ['unreadable'] : [own.real, own.effective];
  if (reads.platform === 'linux') {
    const text = textOf(reads.processStatus('self'));
    const fields = text === undefined ? undefined : statusFields(text);
    ids.push(...(fourIds(fields?.get('Uid')) ?? ['unreadable' as const]));
  } else if (reads.platform === 'darwin') {
    const text = textOf(reads.ps('svuid=', process.pid));
    ids.push(text !== undefined && /^\s*\d{1,10}\s*$/.test(text) ? Number(text.trim()) : 'unreadable');
  } else {
    ids.push('unreadable');
  }
  return ids;
}

/**
 * Judge a subject's user IDs (the gate passes its own, {@link gateUserIds}; `mcpack enforce check --gate-user` the
 * named user's): `fail` when one is 0, when one can't be read, or when they differ; `pass` otherwise. An ID of 0 is
 * named first, since it is a finding and not a gap.
 */
export function judgeRoot(ids: readonly UserIdReading[]): EnforceCheckResult {
  const valid = ids.map((id) => (typeof id === 'number' && Number.isSafeInteger(id) && id >= 0 ? id : 'unreadable'));
  if (valid.includes(0)) return outcome('fail', ROOT_DETAIL.root);
  if (valid.length === 0 || valid.includes('unreadable')) return outcome('fail', ROOT_DETAIL.unreadable);
  if (new Set(valid).size > 1) return outcome('fail', ROOT_DETAIL.differ);
  return outcome('pass', '');
}

/** The `root` check: the gate process's own user IDs. */
export function rootCheck(_input: EnforceCheckInput, io: EnforceIo): EnforceCheckResult {
  return judgeRoot(gateUserIds(io));
}
