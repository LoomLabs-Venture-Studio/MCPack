/**
 * The separate-OS-user check's report (21A-10; contracts draft §1.6): the three log lines, and the `enforcement`
 * member the metric and the writer record carry. Pure functions of the check's results: nothing here reads the
 * operating system, the environment or the configuration.
 *
 * Every line is written to stderr by its caller (a stdio deployment's stdout is the protocol). A detail is fixed text
 * from the check that failed; the paths in it are display-escaped there (`escapeForDisplay`), and {@link neutralise}
 * makes one more pass so no control or invisible character reaches a terminal whatever a check wrote. No secret and no
 * environment value is in a detail (§1.6).
 *
 * @since v2.0 (Phase 21)
 */
import { escapeForDisplay } from '../display.js';
import type { EnforceCheckResult } from './check.js';

/** The tamper alarm's word (§1.6): `remote`, `local (not off-machine)` or `none`. */
export type TamperAlarm = 'remote' | 'local (not off-machine)' | 'none';

/**
 * What the metric and the writer record carry (§1.6): whether the check ran, and the IDs of the checks that failed, in
 * the order of §1.4's table (an open set: a reader ignores an ID it doesn't know). IDs only, never a path or a detail.
 */
export interface EnforcementReport {
  readonly checked: boolean;
  readonly failed: readonly string[];
}

/** The word for the `unreadable` status of `sudo` and `ancestor_user` (§1.6's example line; plan check m6). */
export const UNREADABLE_WORDING = 'unreadable (config.enforce.declaration covers it)';

/** The report of a start the check didn't run for. */
export const NOT_CHECKED: EnforcementReport = Object.freeze({ checked: false, failed: Object.freeze([]) as readonly string[] });

/**
 * Escape what a terminal would act on. Backslashes are left alone: a check already escaped its paths with
 * `escapeForDisplay`, and a second pass over its output would double them.
 */
export function neutralise(text: string): string {
  return text.split('\\').map(escapeForDisplay).join('\\');
}

/**
 * The `enforcement` of one start: `checked` when results exist, `failed` the IDs whose status is `fail`, in order.
 * `declared` and `unreadable` aren't failures (§1.1).
 */
export function enforcementOf(results: readonly EnforceCheckResult[] | undefined): EnforcementReport {
  if (results === undefined) return NOT_CHECKED;
  return Object.freeze({
    checked: true,
    failed: Object.freeze(results.filter((result) => result.status === 'fail').map((result) => result.id)),
  });
}

/**
 * One check as the lines print it: `root pass`, `owner pass (12 paths)`, `ancestor_user fail (<detail>)`.
 * `mcpack enforce check` prints its `pass` and `fail` lines this way too.
 */
export function checkItem(result: EnforceCheckResult): string {
  switch (result.status) {
    case 'pass':
      return result.paths === undefined ? `${result.id} pass` : `${result.id} pass (${result.paths} ${result.paths === 1 ? 'path' : 'paths'})`;
    case 'fail':
      return `${result.id} fail (${neutralise(result.detail)})`;
    case 'declared':
      return `${result.id} declared`;
    case 'unreadable':
      return `${result.id} ${UNREADABLE_WORDING}`;
  }
}

function items(results: readonly EnforceCheckResult[]): string {
  return results.map(checkItem).join('; ');
}

/** Enforce mode, every check passed: one line per copy, to stderr. */
export function enforcePassLine(results: readonly EnforceCheckResult[], alarm: TamperAlarm): string {
  return `MCPack: enforce mode: the separate-OS-user check passed: ${items(results)}. Tamper alarm: ${alarm}.`;
}

/** Enforce mode, a check failed: startup's refusal, naming every failed check in table order. */
export function enforceFailText(results: readonly EnforceCheckResult[]): string | undefined {
  const failed = results.filter((result) => result.status === 'fail');
  if (failed.length === 0) return undefined;
  const named = failed.map((result) => `${result.id} (${neutralise(result.detail)})`).join('; ');
  return (
    `MCPack: config.enforce is given, but the separate-OS-user check failed: ${named}. ` +
    "MCPack doesn't fall back to watch mode: fix these, or remove config.enforce to run in watch mode. See docs/enforce-mode.md."
  );
}

/** Watch mode, when the check ran (a gated deployment): once, to stderr. No hourly line follows. */
export function watchLine(results: readonly EnforceCheckResult[], alarm: TamperAlarm): string {
  return (
    "MCPack: watch mode (config.enforce isn't given): this copy records what enforce mode would do and blocks nothing on risk. " +
    `The separate-OS-user check as enforce mode would run it: ${items(results)}. Tamper alarm: ${alarm}. See docs/enforce-mode.md.`
  );
}

/**
 * Watch mode, for each tool server the gate starts itself: once, to stderr, before its credential is read (21D). In
 * enforce mode the operator confirms it instead (`stdioServersTrustedAsGate`).
 */
export function stdioServerLine(id: string): string {
  return `MCPack: this gate starts tool server ${JSON.stringify(id)} as the gate's own user: it could read every key and credential, approve calls and change the record.`;
}
