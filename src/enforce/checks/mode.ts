/**
 * The `mode` check (21A-12a; contracts draft §1.4 row `mode`, §1.6). Private paths `mode & 0o077 === 0` (directories
 * in a private tree exactly 0700); trusted paths and every component that isn't a link `mode & 0o022 === 0`, the
 * sticky `/tmp` included, but for a sticky directory of root's in memory above a secret's file (`src/enforce/walk.ts`);
 * on macOS no ACL allow entry on a private path, and none giving a write-class right on a trusted path or a
 * component. A link's own mode bits are never judged. An ACL that can't be listed, and anything that can't be examined,
 * fail.
 *
 * @since v2.0 (Phase 21)
 */
import type { EnforceCheckInput, EnforceCheckResult } from '../check.js';
import { pathVerdicts } from '../paths.js';
import type { PathCheckIo } from '../paths.js';
import { argumentSuffix, octal, sharedDetail, showPath } from '../walk.js';
import type { ModeFinding } from '../walk.js';

/** `mode`'s `<detail>` (§1.6; the amendment of 2026-12-22 for a missing upstream argument). */
export function modeDetail(finding: ModeFinding): string {
  switch (finding.kind) {
    case 'mode':
      return `${showPath(finding.path)} has mode ${octal(finding.mode)}; it must have no group or other access`;
    case 'writable':
      return `${showPath(finding.path)} is writable by group or others${argumentSuffix(finding)}`;
    case 'acl':
      return `${showPath(finding.path)} has an ACL entry allowing another user or group${argumentSuffix(finding)}`;
    case 'acl-unlisted':
      return `the ACLs of ${showPath(finding.path)} can't be listed`;
    default:
      return sharedDetail(finding);
  }
}

/**
 * The `mode` check: `pass`, or `fail` with the first finding in the walk's order. It shares `owner`'s walk.
 *
 * @since v2.0 (Phase 21)
 */
export function modeCheck(input: EnforceCheckInput, io: PathCheckIo): EnforceCheckResult {
  const verdicts = pathVerdicts(input, io);
  return verdicts.mode === undefined
    ? Object.freeze({ id: 'mode', status: 'pass', detail: '' })
    : Object.freeze({ id: 'mode', status: 'fail', detail: modeDetail(verdicts.mode) });
}
