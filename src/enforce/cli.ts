/**
 * `mcpack enforce check` (21A-15; contracts draft §1.8): a dry run of the file and account checks for one gate user,
 * meant to be run before the first start. It builds a check input from its flags, runs the seven checks it can run
 * (`root`, `privileges`, `owner`, `mode`, `secrets`, `sudo`, `wsl`) and prints each result on its own line. The other five
 * (`ancestor_user`, `launcher`, `upstream`, `developer_approver`, `declaration`) are about the gate's own process and
 * configuration: they print `not run here`, a word only this command uses, never the gate's report. `secrets` judges the
 * files `--keys` and `--secret` name; without one it has nothing to judge, and prints `not run here` too.
 *
 * Which user it judges (C21A-R2-7): without `--gate-user`, the user running it, which must not be root; with it, that
 * account, whoever runs the command (the account's IDs and groups come from `id`, which any user may run; reading
 * `sudoers` takes root, so run unprivileged `sudo` reads `unreadable`, which is listed and not a failure). The
 * capability sets belong to a process, so for another account they are `not run here`. This module only builds the
 * input and renders; the judging is the checks'.
 *
 * Nothing here reads an environment variable. It returns the lines and the exit code; `src/journal/tool.ts` prints them.
 *
 * @since v2.0 (Phase 21)
 */
import { statSync } from 'node:fs';
import { posix, resolve } from 'node:path';
import { fileKeyProvider } from '../keys/file-provider.js';
import { CHECK_IDS, runEnforceCheck } from './check.js';
import type { EnforceCheckId, EnforceCheckResult } from './check.js';
import { judgeRoot } from './checks/root.js';
import { judgePrivileges, userPrivileges } from './checks/privileges.js';
import { ENFORCE_LIMITS } from './config.js';
import type { EnforceSnapshot } from './config.js';
import { SYSTEM_READS } from './io.js';
import type { EnforceIo, EnforceUser } from './io.js';
import { caFilePath } from './paths.js';
import { checkItem, neutralise } from './report.js';
import { deepenConfig } from './snapshot.js';
import type { PathSubject, TrustedPath } from './walk.js';

/** The operating-system reads `enforce check` makes, which MCPack's own tests replace (the same members as the gate's startup check). */
export type EnforceCheckReads = EnforceIo;

/** The exit codes of draft §1.8 (v1 §13.3's shared set; `MCPACK_EXIT` in `src/journal/tool.ts` has the same numbers). */
export const ENFORCE_CHECK_EXIT = Object.freeze({ ok: 0, failed: 1, usage: 2, io: 4 });

/** The flags of `mcpack enforce check`, as the command line parsed them. */
export interface EnforceCheckArgs {
  readonly gateUser?: string;
  readonly policyRoot?: string;
  readonly journal?: string;
  readonly keys?: string;
  readonly manifest?: string;
  readonly wrapper?: string;
  readonly serviceFile?: string;
  readonly script?: string;
  readonly upstreamCode?: readonly string[];
  readonly path?: readonly string[];
  /**
   * Credential files (`secretFiles`, `secretHeaders`): private like `--path`'s, and in memory. A sticky directory of
   * root's in memory may be above them. A repeated file is judged once.
   */
  readonly secret?: readonly string[];
  /** The CA files of HTTP upstreams (`caFile`): root's, where `--path` would judge them as private. A repeated file is judged once. */
  readonly ca?: readonly string[];
}

/** One line of `--json`: `{ "checks": [{ "id", "status", "detail" }] }`. */
export interface EnforceCheckJson {
  readonly id: string;
  readonly status: string;
  readonly detail: string;
}

/** What the command decided: a refusal to run it (its text and exit code), or the lines to print and the exit code. */
export type EnforceCheckOutcome =
  | { readonly kind: 'refused'; readonly message: string; readonly code: number }
  | {
      readonly kind: 'ran';
      readonly code: number;
      readonly lines: readonly string[];
      readonly json: { readonly checks: readonly EnforceCheckJson[] };
    };

/** The checks this command runs, and the word and reason for each it doesn't. */
const RUNS: readonly EnforceCheckId[] = ['root', 'privileges', 'owner', 'mode', 'secrets', 'sudo', 'wsl'];
const NOT_RUN: Readonly<Record<string, string>> = Object.freeze({
  ancestor_user: "it judges the gate's own process, which doesn't exist yet",
  secrets: 'it judges key and credential files, and neither --keys nor --secret names one',
  launcher: "it judges the gate's own process, which doesn't exist yet",
  upstream: "it judges the configuration's proxy upstreams, which this command isn't given",
  developer_approver: "it judges the gate's configuration, which this command isn't given",
  declaration: "it judges config.enforce.declaration, which this command isn't given",
});
const CAPABILITIES_NOT_RUN = 'capability sets: not run here (they belong to a process, not an account)';

function refused(message: string, code: number): EnforceCheckOutcome {
  return Object.freeze({ kind: 'refused', message, code });
}

/** A flag's path: absolute, no NUL, at most the `config.enforce` string limit (so a value the gate would refuse is refused here). */
function pathProblem(flag: string, value: string): string | undefined {
  if (!value.startsWith('/')) return `${flag} must be an absolute path`;
  if (value.includes('\0') || Buffer.byteLength(value, 'utf8') > ENFORCE_LIMITS.stringBytes) {
    return `${flag} must be at most ${ENFORCE_LIMITS.stringBytes} bytes and hold no NUL character`;
  }
  return undefined;
}

/** The first problem with the flags (their shape and bounds), or undefined. */
function usageProblem(args: EnforceCheckArgs): string | undefined {
  const singles: readonly (readonly [string, string | undefined])[] = [
    ['--journal', args.journal],
    ['--manifest', args.manifest],
    ['--wrapper', args.wrapper],
    ['--service-file', args.serviceFile],
    ['--script', args.script],
  ];
  for (const [flag, value] of singles) {
    const problem = value === undefined ? undefined : pathProblem(flag, value);
    if (problem !== undefined) return problem;
  }
  if ((args.upstreamCode?.length ?? 0) > ENFORCE_LIMITS.upstreamCode) {
    return `--upstream-code is given at most ${ENFORCE_LIMITS.upstreamCode} times`;
  }
  if ((args.path?.length ?? 0) > ENFORCE_LIMITS.paths) return `--path is given at most ${ENFORCE_LIMITS.paths} times`;
  if ((args.secret?.length ?? 0) > ENFORCE_LIMITS.paths) return `--secret is given at most ${ENFORCE_LIMITS.paths} times`;
  if ((args.ca?.length ?? 0) > ENFORCE_LIMITS.upstreamCode) return `--ca is given at most ${ENFORCE_LIMITS.upstreamCode} times`;
  for (const [flag, values] of [
    ['--upstream-code', args.upstreamCode ?? []],
    ['--path', args.path ?? []],
    ['--secret', args.secret ?? []],
    ['--ca', args.ca ?? []],
  ] as const) {
    for (const value of values) {
      const problem = pathProblem(flag, value);
      if (problem !== undefined) return problem;
    }
  }
  return args.gateUser?.includes('\0') === true ? '--gate-user must hold no NUL character' : undefined;
}

/** `--policy-root` must be a directory this user can examine; a permission refusal fails the run (exit 1), any other I/O error is exit 4. */
function policyRootRefusal(root: string): EnforceCheckOutcome | undefined {
  try {
    if (statSync(root).isDirectory()) return undefined;
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (code === 'EACCES' || code === 'EPERM') {
      return refused(`--policy-root ${posix.normalize(root)} can't be examined: permission refused`, ENFORCE_CHECK_EXIT.failed);
    }
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      return refused(`--policy-root ${posix.normalize(root)} can't be examined (${String(code)})`, ENFORCE_CHECK_EXIT.io);
    }
  }
  return refused('--policy-root must name an existing directory', ENFORCE_CHECK_EXIT.usage);
}

/** The check input's `config.enforce`: what the flags name; the launcher's working directory and environment aren't judged here. */
function snapshotOf(args: EnforceCheckArgs): EnforceSnapshot {
  return Object.freeze({
    launcher: Object.freeze({
      ...(args.wrapper === undefined ? {} : { wrapper: args.wrapper }),
      ...(args.serviceFile === undefined ? {} : { serviceFile: args.serviceFile }),
      cwd: '/',
      // Element 0 is Node itself, which the trusted set always holds; the script's code tree joins it (§1.4).
      command: Object.freeze(args.script === undefined ? ['node'] : ['node', args.script]),
      env: Object.freeze({}),
    }),
    ...(args.path === undefined ? {} : { paths: Object.freeze([...args.path]) }),
  });
}

/** The configuration fields the private set reads: the journal directory, the key file and the manifest. */
function configOf(args: EnforceCheckArgs): object {
  return deepenConfig({
    ...(args.journal === undefined ? {} : { journal: { dir: args.journal } }),
    ...(args.keys === undefined ? {} : { keys: fileKeyProvider({ path: args.keys }) }),
    ...(args.manifest === undefined ? {} : { manifest: { file: args.manifest } }),
  });
}

/**
 * A path without its `//` and `/./`, so a file named twice is one file. Not `posix.normalize`: behind a link a `..`
 * leads elsewhere, and a trailing slash keeps the gate from opening the file, so both stay to be judged as given.
 */
function samePath(path: string): string {
  return path.replace(/\/(?:\.?\/)+/g, '/');
}

/** The status word and detail one result prints as, on one line: `pass` and `fail` as the gate's report words them. */
function lineOf(result: EnforceCheckResult): string {
  return result.status === 'declared' || result.status === 'unreadable'
    ? `${result.id} ${result.status}: ${neutralise(result.detail)}`
    : checkItem(result);
}

const byOrder = (a: EnforceCheckResult, b: EnforceCheckResult): number => CHECK_IDS.indexOf(a.id) - CHECK_IDS.indexOf(b.id);

/**
 * Run `mcpack enforce check` for `args`. `reads` is MCPack's own tests' seam (the real system when omitted).
 *
 * @since v2.0 (Phase 21)
 */
export function runEnforceCheckCommand(args: EnforceCheckArgs, reads: EnforceIo = {}): EnforceCheckOutcome {
  const problem = usageProblem(args);
  if (problem !== undefined) return refused(problem, ENFORCE_CHECK_EXIT.usage);
  const policyRoot = args.policyRoot === undefined ? undefined : resolve(args.policyRoot);
  const policyRefusal = policyRoot === undefined ? undefined : policyRootRefusal(policyRoot);
  if (policyRefusal !== undefined) return policyRefusal;

  let account: EnforceUser | undefined;
  if (args.gateUser !== undefined) {
    const found = (reads.lookupUser ?? SYSTEM_READS.lookupUser)(args.gateUser);
    if (found === 'missing') return refused('--gate-user names no account', ENFORCE_CHECK_EXIT.usage);
    if (found === 'unreadable') return refused("--gate-user's account can't be looked up (/usr/bin/id failed)", ENFORCE_CHECK_EXIT.io);
    account = found;
  }
  const subject: PathSubject | undefined = account === undefined ? undefined : { uid: account.uid };
  const extraTrusted: readonly TrustedPath[] = [
    ...(args.upstreamCode ?? []).map((path) => ({ path, kind: 'tree' as const })),
    // A `..` and a `/.` at the end stay, as in {@link samePath}.
    ...[...new Set((args.ca ?? []).map((path) => (/\/\.\.(\/|$)|\/\.$/.test(path) ? samePath(path) : posix.normalize(path))))].map(caFilePath),
  ];
  const extraSecrets = [...new Set((args.secret ?? []).map(samePath))];
  const ran = runEnforceCheck(
    {
      enforce: snapshotOf(args),
      developerApprover: undefined,
      config: configOf(args),
      ...(subject === undefined ? {} : { subject }),
      ...(args.gateUser === undefined ? {} : { gateUser: args.gateUser }),
      ...(policyRoot === undefined ? {} : { policyRoot }),
      ...(extraTrusted.length === 0 ? {} : { extraTrusted }),
      ...(extraSecrets.length === 0 ? {} : { extraSecrets }),
    },
    reads,
    // Another account's IDs and groups replace what `root` and `privileges` read of this process.
    RUNS.filter((id) => (id !== 'secrets' || args.keys !== undefined || extraSecrets.length > 0) && (account === undefined || (id !== 'root' && id !== 'privileges'))),
  );
  const results =
    account === undefined ? ran : [...ran, judgeRoot([account.uid]), judgePrivileges(userPrivileges(reads, account))].sort(byOrder);

  const lines: string[] = [];
  const checks: EnforceCheckJson[] = [];
  for (const id of CHECK_IDS) {
    const result = results.find((candidate) => candidate.id === id);
    if (result === undefined) {
      lines.push(`${id} not run here: ${NOT_RUN[id]}`);
      checks.push({ id, status: 'not run here', detail: NOT_RUN[id]! });
      continue;
    }
    lines.push(lineOf(result));
    const detail = id === 'privileges' && account !== undefined && result.status === 'pass' ? CAPABILITIES_NOT_RUN : result.detail;
    checks.push({ id, status: result.status, detail });
    if (id === 'privileges' && account !== undefined) lines.push(`privileges ${CAPABILITIES_NOT_RUN}`);
  }
  const failed = results.filter((result) => result.status === 'fail').map((result) => result.id);
  lines.push(
    failed.length === 0
      ? `enforce check: none of the ${results.length} checks it ran failed; this is a dry run of ${results.length} of ${CHECK_IDS.length} checks, not a verification of the deployment.`
      : `enforce check: failed: ${failed.join(', ')}.`,
  );
  return Object.freeze({
    kind: 'ran',
    code: failed.length === 0 ? ENFORCE_CHECK_EXIT.ok : ENFORCE_CHECK_EXIT.failed,
    lines: Object.freeze(lines),
    json: Object.freeze({ checks: Object.freeze(checks) }),
  });
}
