/**
 * A build of Phase 20's `main` (a58cc87), for the tests that run a pre-21A
 * copy against a 21A journal (21A-02: a copy from before the format-2 change
 * refuses a format-2 journal at startup and fails at its next write; 21A-16b
 * builds its Phase 20 journals, a key switch configured, from the same
 * helper).
 *
 * {@link priorBuildDist} extracts the commit with `git archive` into a
 * scratch directory under the OS temp directory (one per commit, reused by
 * later runs), links this checkout's `node_modules` (the dependencies are
 * the same), builds with this checkout's `tsc` and returns the `dist/` URL
 * for `CopyDeployment.start({ dist })`. Nothing in the checkout changes.
 *
 * **When the commit isn't in the checkout** (a shallow clone): it returns
 * `null` and the test skips, with {@link PRIOR_BUILD_MISSING} for the note,
 * locally; under `CI` it throws, so a missing object fails the job loudly
 * instead of skipping what the job exists to run. The `journal-multi` job
 * checks out with `fetch-depth: 0` for this.
 *
 * Test-only; never imported from `src/`.
 * @since v2.0 (Phase 21)
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { REPO } from './copy-runner.js';

/** Phase 20's `main`, the last commit before 21A. */
export const PHASE_20_COMMIT = 'a58cc87';

/** Why a test skipped, and what makes the job fail. */
export const PRIOR_BUILD_MISSING = (commit: string): string =>
  `the git object ${commit} isn't in this checkout (a shallow clone?); fetch full history (CI: fetch-depth: 0) to run the pre-21A copy tests`;

/** Options of {@link priorBuildDist}; the defaults are this repository and the real environment. */
export interface PriorBuildOptions {
  readonly repo?: string;
  readonly commit?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Where builds are kept. Default: the OS temp directory. */
  readonly cache?: string;
}

function git(repo: string, args: readonly string[]): string {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

/** Whether `commit` is a commit object in `repo`. */
function hasCommit(repo: string, commit: string): boolean {
  try {
    git(repo, ['cat-file', '-e', `${commit}^{commit}`]);
    return true;
  } catch {
    return false;
  }
}

/**
 * The `dist/` URL (with its trailing slash) of a build of `commit`, built
 * once per machine; `null` locally when the commit is missing; throws under
 * `CI` when it is missing.
 */
export function priorBuildDist(options: PriorBuildOptions = {}): string | null {
  const repo = options.repo ?? REPO;
  const commit = options.commit ?? PHASE_20_COMMIT;
  const env = options.env ?? process.env;
  if (!hasCommit(repo, commit)) {
    if (env['CI'] !== undefined && env['CI'] !== '' && env['CI'] !== 'false') throw new Error(`prior-build: ${PRIOR_BUILD_MISSING(commit)}`);
    return null;
  }
  const full = git(repo, ['rev-parse', `${commit}^{commit}`]).trim();
  const final = join(options.cache ?? tmpdir(), `mcpack-prior-build-${full}`);
  // The first of `final`, `final.2`, `final.3`, ... that holds a whole build, else the first free one, which gets it. A
  // name held by a directory without the mark (macOS empties old temporary files), or whose `node_modules` link leads
  // nowhere (the checkout that made it was deleted), is passed over, never deleted.
  const whole = (dir: string): boolean => existsSync(join(dir, 'complete')) && existsSync(join(dir, 'node_modules'));
  const named = (n: number): string => (n === 1 ? final : `${final}.${n}`);
  let n = 1;
  while (!whole(named(n)) && existsSync(named(n))) n += 1;
  if (!whole(named(n))) {
    // Built under a name of this run's own and renamed into place, so a second process never sees half a build.
    const work = mkdtempSync(`${final}.work-`);
    try {
      const tar = join(work, 'source.tar');
      git(repo, ['archive', '--format=tar', `--output=${tar}`, full]);
      execFileSync('tar', ['-xf', tar, '-C', work]);
      rmSync(tar);
      symlinkSync(join(repo, 'node_modules'), join(work, 'node_modules'));
      execFileSync(process.execPath, [join(repo, 'node_modules', 'typescript', 'bin', 'tsc')], { cwd: work, stdio: ['ignore', 'pipe', 'pipe'] });
      writeFileSync(join(work, 'complete'), `${full}\n`);
      try {
        renameSync(work, named(n));
      } catch (error) {
        // Another process finished first: use its build.
        if (!whole(named(n))) throw error;
      }
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }
  const dist = join(named(n), 'dist');
  return `${pathToFileURL(dist).href}/`;
}
