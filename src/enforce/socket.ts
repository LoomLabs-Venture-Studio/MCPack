/**
 * The approver socket's directory, judged by `owner` and `mode` (21A-12b; contracts draft §1.9, A-14, plan check M7).
 *
 * `createApproverListener({ socketPath })` takes its path after startup, so the startup check can't see it. An enforce
 * copy holds the given path's directory to the private set's rules here, with the same walk and the same details
 * (§1.6): every component root's or the gate user's with no group or other write, the directory itself the gate user's
 * with no group or other access. A directory that doesn't exist yet is the listener's to create (mode 0700): its
 * parent is judged. Nothing is listened on until this passes.
 *
 * @since v2.0 (Phase 21)
 */
import { ownerDetail } from './checks/owner.js';
import type { EnforceIo } from './io.js';
import { modeDetail } from './checks/mode.js';
import { pathFactsOf } from './paths.js';
import type { PathCheckIo } from './paths.js';
import { judgePaths, sharedDetail, showPath } from './walk.js';

/** The refusal for a given `socketPath` whose directory fails `owner` or `mode` (CTO decision (c) on plan check M7). */
export function socketDirectoryRefusal(directory: string, detail: string): string {
  return `MCPack: the approver socket's directory ${showPath(directory)} fails the enforce check: ${detail}.`;
}

/**
 * Judge `directory` as a private path of the gate's user: undefined when `owner` and `mode` both pass, else the
 * refusal text with the first `owner` finding, or when there is none the first `mode` finding.
 *
 * @since v2.0 (Phase 21)
 */
export function judgeSocketDirectory(directory: string, io: PathCheckIo = {}): string | undefined {
  try {
    const gate = pathFactsOf(io);
    if (gate.uid === undefined) return socketDirectoryRefusal(directory, sharedDetail({ kind: 'unexaminable', path: '/', code: 'no user ID' }));
    const verdicts = judgePaths(
      { private: [{ path: directory, kind: 'leaf', mayBeMissing: true }], trusted: [] },
      { uid: gate.uid },
      { platform: gate.platform, wsl: gate.wsl },
      io,
    );
    if (verdicts.owner !== undefined) return socketDirectoryRefusal(directory, ownerDetail(verdicts.owner));
    if (verdicts.mode !== undefined) return socketDirectoryRefusal(directory, modeDetail(verdicts.mode));
    return undefined;
  } catch (error: unknown) {
    // A check never throws: a read that threw instead of answering fails, as one that can't be examined.
    const code = (error as { code?: unknown } | null)?.code;
    return socketDirectoryRefusal(directory, sharedDetail({ kind: 'unexaminable', path: '/', code: typeof code === 'string' ? code : 'error' }));
  }
}

/** Each assembled gate's seam, for the approver socket's directory and the keys' second look (tests only; none in a real deployment). */
const SEAMS = new WeakMap<object, EnforceIo | undefined>();

/** Remember the internal input's seam for `owner`, the assembled gate (`serve.ts` does this once, in `assemble`). */
export function rememberEnforceSeam(owner: object, internals: { readonly enforceIo?: EnforceIo | undefined }): void {
  SEAMS.set(owner, internals.enforceIo);
}

/** The seam {@link rememberEnforceSeam} kept for `owner`; nothing given, the real system's reads. */
export function enforceSeamOf(owner: object): EnforceIo {
  return SEAMS.get(owner) ?? {};
}

/** {@link judgeSocketDirectory} through the seam {@link rememberEnforceSeam} kept for `owner`, or the real system's. */
export function judgeSocketDirectoryOf(owner: object, directory: string): string | undefined {
  return judgeSocketDirectory(directory, enforceSeamOf(owner));
}
