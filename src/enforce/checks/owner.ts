/**
 * The `owner` check (21A-12a; contracts draft §1.4 row `owner`, §1.6). The private set's paths the gate user's, under
 * components root's or the gate user's; the trusted set's paths and every component above them root's; no private
 * path in a code tree; on WSL both sets on Linux storage. It fails on another owner, a private leaf that is a link, a
 * code-tree link leading out of the trusted roots, a missing path (but the journal directory before creation, whose
 * parent is judged), Windows storage, and anything that can't be examined.
 *
 * @since v2.0 (Phase 21)
 */
import type { EnforceCheckInput, EnforceCheckResult } from '../check.js';
import { pathVerdicts } from '../paths.js';
import type { PathCheckIo } from '../paths.js';
import { argumentName, argumentSuffix, sharedDetail, showPath } from '../walk.js';
import type { OwnerFinding } from '../walk.js';

/** `owner`'s `<detail>` (§1.6; the amendment of 2026-12-22 for a missing upstream argument). */
export function ownerDetail(finding: OwnerFinding): string {
  switch (finding.kind) {
    case 'owner':
      return `${showPath(finding.path)} belongs to user ${finding.uid}, not ${finding.expected === 'root' ? 'root' : `user ${finding.expected}`}${argumentSuffix(finding)}`;
    case 'link':
      return `${showPath(finding.path)} is a symbolic link`;
    case 'component':
      return `${showPath(finding.path)} belongs to user ${finding.uid}${argumentSuffix(finding)}`;
    case 'outside':
      return `${showPath(finding.path)} in the code tree leads outside it`;
    case 'windows':
      return `${showPath(finding.path)} is on Windows storage`;
    case 'argument-in-trusted':
      return `upstream "${finding.missingArgument.upstream}": ${argumentName(finding.missingArgument.index)} can't be examined (in the trusted set)`;
    default:
      return sharedDetail(finding);
  }
}

/**
 * The `owner` check: `pass` with the number of paths judged, or `fail` with the first finding in the walk's order.
 *
 * @since v2.0 (Phase 21)
 */
export function ownerCheck(input: EnforceCheckInput, io: PathCheckIo): EnforceCheckResult {
  const verdicts = pathVerdicts(input, io);
  return verdicts.owner === undefined
    ? Object.freeze({ id: 'owner', status: 'pass', detail: '', paths: verdicts.paths })
    : Object.freeze({ id: 'owner', status: 'fail', detail: ownerDetail(verdicts.owner) });
}
