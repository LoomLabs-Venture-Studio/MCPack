/**
 * The `ancestor_user` check (21A-11; contracts draft §1.4 row `ancestor_user`, the paragraph after the table, §1.6;
 * T-J4 (i)). No process from the gate's parent up to the top may run as the gate's user: a stdio client of the gate's
 * own user, a launcher that doesn't `exec`, the gate user's shell or user-level service manager all show here. Each
 * ancestor's real, effective, saved and file-system user IDs are compared with the gate's real and effective ones:
 * Linux reads `/proc/<pid>/status`; macOS runs `/bin/ps -o ppid=,uid=,ruid=,svuid=,comm= -p <pid>` (the draft's
 * fields, with `comm` last for the detail's name). PID 1 ends the walk and isn't judged, nor is what lies above a
 * PID namespace (a parent ID of 0): a gate reparented to PID 1 or a subreaper shows no starter, and one in a PID
 * namespace sees only that namespace; `config.enforce.declaration` covers both.
 *
 * Statuses (§1.1): `fail` on a match, on a process that vanishes mid-walk three walks running, and on anything else
 * it can't read; `unreadable` only when an ancestor's IDs are hidden from the gate (`/proc` mounted `hidepid`, under
 * which the gate user's own processes stay visible), which `noAgentRunsAsGateUser` covers.
 *
 * @since v2.0 (Phase 21)
 */
import { escapeForDisplay } from '../../display.js';
import type { EnforceCheckInput, EnforceCheckResult } from '../check.js';
import type { EnforceIo } from '../io.js';
import type { AccountReads } from './account-io.js';
import { accountReads, fourIds, statusFields, textOf, userIdsOf } from './account-io.js';

/** Walks before a process vanishing mid-walk fails the check (§1.4: "three walks running"). */
export const ANCESTOR_WALKS = 3;
/** Ancestors one walk visits at most: past this the tree is changing under the walk, as when a process vanishes. */
export const ANCESTOR_LIMIT = 4_096;
/** The `ps` fields read on macOS: the parent, the effective, real and saved user IDs, and the command's name last. */
export const PS_ANCESTOR_FIELDS = 'ppid=,uid=,ruid=,svuid=,comm=';

/**
 * `<detail>` texts for `ancestor_user`. The first is §1.6's; §1.6 names no text for the other failures §1.4 lists, so
 * these are this plan's (21A-11-SUMMARY, for the CTO and docs/enforce-mode.md).
 */
export const ANCESTOR_DETAIL = Object.freeze({
  match: (pid: number, name: string, uid: number): string =>
    `process ${pid} ("${shortName(name)}"), an ancestor, runs as the gate's user ${uid}; start the gate through the launcher, which must exec Node`,
  vanished: `the gate's ancestors changed during each of ${ANCESTOR_WALKS} walks (a process vanished mid-walk)`,
  unreadableProcess: (pid: number): string => `process ${pid}, an ancestor, can't be read`,
  gateUnreadable: "the gate's user IDs can't be read",
  hidden: (pid: number): string =>
    `process ${pid}, an ancestor, hides its user IDs (/proc is mounted hidepid); config.enforce.declaration.noAgentRunsAsGateUser covers it`,
});

/** A name as the detail shows it: escaped, at most 128 characters. */
function shortName(name: string): string {
  const escaped = escapeForDisplay(name);
  return escaped.length > 128 ? `${escaped.slice(0, 127)}…` : escaped;
}

function outcome(status: 'pass' | 'fail' | 'unreadable', detail: string): EnforceCheckResult {
  return Object.freeze({ id: 'ancestor_user', status, detail });
}

/** One ancestor as read: its user IDs, its parent and its name. */
interface Ancestor {
  readonly ids: readonly number[];
  readonly parent: number;
  readonly name: string;
}

function readLinux(reads: AccountReads, pid: number): Ancestor | 'unreadable' | 'vanished' | 'error' {
  const answer = reads.processStatus(pid);
  const text = textOf(answer);
  if (text === undefined) return answer === 'unreadable' || answer === 'vanished' ? answer : 'error';
  const fields = statusFields(text);
  if (fields === undefined) return 'error';
  const ids = fourIds(fields.get('Uid'));
  const parent = fields.get('PPid');
  if (ids === undefined || parent === undefined || !/^\d{1,10}$/.test(parent)) return 'error';
  return { ids, parent: Number(parent), name: fields.get('Name') ?? '' };
}

const PS_LINE = /^[ \t]*(\d{1,10})[ \t]+(\d{1,10})[ \t]+(\d{1,10})[ \t]+(\d{1,10})(?:[ \t]+([^\n]*?))?[ \t]*\n?$/;

function readDarwin(reads: AccountReads, pid: number): Ancestor | 'vanished' | 'error' {
  const answer = reads.ps(PS_ANCESTOR_FIELDS, pid);
  const text = textOf(answer);
  if (text === undefined) return answer === 'vanished' ? 'vanished' : 'error';
  const line = PS_LINE.exec(text);
  if (line === null) return 'error';
  return { ids: [Number(line[2]), Number(line[3]), Number(line[4])], parent: Number(line[1]), name: line[5] ?? '' };
}

/** One walk from the parent to the top: a result, or `'vanished'` when the tree changed under it. */
function walk(reads: AccountReads, gate: readonly number[]): EnforceCheckResult | 'vanished' {
  const seen = new Set<number>();
  let pid = reads.parentPid();
  while (pid !== 1 && pid !== 0) {
    if (!Number.isSafeInteger(pid) || pid < 0) return outcome('fail', ANCESTOR_DETAIL.unreadableProcess(pid));
    // A process met twice, or a walk past the limit, means IDs were reused while the walk ran.
    if (seen.has(pid) || seen.size >= ANCESTOR_LIMIT) return 'vanished';
    seen.add(pid);
    const ancestor = reads.platform === 'darwin' ? readDarwin(reads, pid) : readLinux(reads, pid);
    if (ancestor === 'vanished') return 'vanished';
    if (ancestor === 'unreadable') return outcome('unreadable', ANCESTOR_DETAIL.hidden(pid));
    if (ancestor === 'error') return outcome('fail', ANCESTOR_DETAIL.unreadableProcess(pid));
    const uid = gate.find((id) => ancestor.ids.includes(id));
    if (uid !== undefined) return outcome('fail', ANCESTOR_DETAIL.match(pid, ancestor.name, uid));
    pid = ancestor.parent;
  }
  return outcome('pass', '');
}

/**
 * Judge the gate's ancestors against the gate's user IDs (its real and effective ones): walk up to three times, so a
 * process that exits while the walk runs (its children reparented) is read again; three changed walks fail.
 */
export function judgeAncestors(gate: readonly number[], io: EnforceIo): EnforceCheckResult {
  const reads = accountReads(io);
  if (reads.platform === 'linux') {
    // `hidepid` keeps the gate user's own processes visible: the gate's own status unreadable is no hidepid.
    if (textOf(reads.processStatus('self')) === undefined) return outcome('fail', ANCESTOR_DETAIL.unreadableProcess(process.pid));
  } else if (reads.platform !== 'darwin') {
    return outcome('fail', ANCESTOR_DETAIL.unreadableProcess(reads.parentPid()));
  }
  for (let attempt = 0; attempt < ANCESTOR_WALKS; attempt++) {
    const result = walk(reads, gate);
    if (result !== 'vanished') return result;
  }
  return outcome('fail', ANCESTOR_DETAIL.vanished);
}

/** The `ancestor_user` check: the gate process's own ancestors, against its own real and effective user IDs. */
export function ancestorUserCheck(_input: EnforceCheckInput, io: EnforceIo): EnforceCheckResult {
  const own = userIdsOf(accountReads(io).userIds());
  if (own === undefined) return outcome('fail', ANCESTOR_DETAIL.gateUnreadable);
  return judgeAncestors([...new Set([own.real, own.effective])], io);
}
