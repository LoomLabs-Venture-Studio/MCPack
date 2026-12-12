/**
 * The conformance report (contracts draft §3.2) and the suite's runner.
 *
 * The runner is internal: each `check*` function lists its checks as
 * {@link CheckSpec}s and {@link runChecks} runs them one after another,
 * because a check may replace `globalThis.Date` (D4). Every duration is
 * timed with `performance.now()`, never the wall clock. A check that throws
 * is that check's `fail`: the suite never throws for an adapter's fault.
 *
 * @since v2.0 (Phase 20)
 */
import { escapeForDisplay } from '../display.js';

/** The suite's version: 1 in 2.0.0 (docs/contracts.md §14.1). Typed `number`, so a later suite can raise it. */
export const SUITE_VERSION: number = 1;
/** The contracts the suite checks: `'adr004-v1'` in 2.0.0 (docs/contracts.md §14.1). Typed `string`, so a later suite can change it. */
export const CONTRACTS: string = 'adr004-v1';

/** Later suites add properties: readers ignore values they don't know. */
export type ConformanceProperty =
  | 'determinism'
  | 'fail_closed'
  | 'record_ordering'
  | 'idempotent_ack'
  | 'buffer_draining'
  | 'compare_and_append'
  | 'read_back'
  | 'isolation'
  | 'validation'
  | (string & {});

export interface CheckResult {
  /** docs/contracts.md §14.4, e.g. 'D1', 'C5'. Later suites add IDs: readers ignore ones they don't know. */
  readonly id: string;
  readonly property: ConformanceProperty;
  readonly level: 'required' | 'advisory';
  readonly status: 'pass' | 'fail' | 'skip';
  /** Why it failed or was skipped: fixed text plus counts and IDs, never a record's or context's contents. */
  readonly message?: string;
  readonly ms: number; // three decimals
  /** Advisory figures, e.g. { p99Ms, recordsPerSecond, drain256MiBSeconds }. */
  readonly measurements?: Readonly<Record<string, number>>;
}

export interface ConformanceReport {
  readonly suiteVersion: number;
  readonly contracts: string;
  readonly kind: 'risk_engine' | 'evidence_sink' | 'checkpoint_store' | (string & {});
  /** The engine's "name@version", the sink's name, or "<location> checkpoint store"; options.label overrides. */
  readonly subject: string;
  /** True only when every required check that applies ran and passed. */
  readonly ok: boolean;
  /** Required checks that apply but didn't run, each with why (a hook wasn't given). Non-empty means ok is false. */
  readonly notChecked: readonly { readonly id: string; readonly reason: string }[];
  readonly results: readonly CheckResult[];
}

/**
 * What one check decided (internal). `skip`: the check doesn't apply, or
 * couldn't run for a reason another check reports; it never counts against
 * `ok`. `not_checked`: a required check that applies didn't run because a
 * hook wasn't given; it is reported `skip` and listed in `notChecked`, so
 * `ok` is false (open item 2). Messages are fixed texts plus counts and
 * indexes, never a context's, record's or output's contents.
 */
export type CheckOutcome =
  | { readonly status: 'pass'; readonly message?: string; readonly measurements?: Readonly<Record<string, number>> }
  | { readonly status: 'fail'; readonly message: string; readonly measurements?: Readonly<Record<string, number>> }
  | { readonly status: 'skip'; readonly message: string }
  | { readonly status: 'not_checked'; readonly reason: string };

/** One check (internal): its signed ID, property and level, and how to run it. */
export interface CheckSpec {
  readonly id: string;
  readonly property: ConformanceProperty;
  readonly level: 'required' | 'advisory';
  readonly run: () => CheckOutcome | Promise<CheckOutcome>;
}

/** The message of a check that threw: fixed, so an adapter's error text never reaches a report. */
export const CHECK_THREW = 'the check stopped on an error it did not expect';

/** Milliseconds to three decimals. */
export function roundMs(ms: number): number {
  return Math.round(ms * 1000) / 1000;
}

/**
 * Run `checks` one after another and build the report (internal).
 * `ok` follows open item 2: every required check that applies ran and
 * passed, and nothing is in `notChecked`. Advisory results never affect it.
 */
export async function runChecks(kind: ConformanceReport['kind'], subject: string, checks: readonly CheckSpec[]): Promise<ConformanceReport> {
  const results: CheckResult[] = [];
  const notChecked: { readonly id: string; readonly reason: string }[] = [];
  for (const check of checks) {
    const started = performance.now();
    let outcome: CheckOutcome;
    try {
      outcome = await check.run();
    } catch {
      outcome = { status: 'fail', message: CHECK_THREW };
    }
    const ms = roundMs(performance.now() - started);
    const base = { id: check.id, property: check.property, level: check.level };
    if (outcome.status === 'not_checked') {
      if (check.level === 'required') notChecked.push(Object.freeze({ id: check.id, reason: outcome.reason }));
      results.push(Object.freeze({ ...base, status: 'skip' as const, message: outcome.reason, ms }));
      continue;
    }
    const measurements = 'measurements' in outcome && outcome.measurements !== undefined ? Object.freeze({ ...outcome.measurements }) : undefined;
    results.push(
      Object.freeze({
        ...base,
        status: outcome.status,
        ...(outcome.message !== undefined ? { message: outcome.message } : {}),
        ms,
        ...(measurements !== undefined ? { measurements } : {}),
      }),
    );
  }
  const ok = notChecked.length === 0 && results.every((r) => r.level !== 'required' || r.status !== 'fail');
  return Object.freeze({
    suiteVersion: SUITE_VERSION,
    contracts: CONTRACTS,
    kind,
    subject,
    ok,
    notChecked: Object.freeze(notChecked),
    results: Object.freeze(results),
  });
}

/**
 * Plain text for a CI log: a heading line, then one line per check, failures
 * first, then the checks that didn't run (`notChecked`), then the rest in run
 * order. The subject, messages and every other text are display-escaped, so
 * each line stays one line and shows any invisible character.
 *
 * @since v2.0 (Phase 20)
 */
export function formatReport(report: ConformanceReport): string {
  const text = (value: unknown): string => escapeForDisplay(String(value));
  const notChecked = new Set(report.notChecked.map((n) => n.id));
  const failed = report.results.filter((r) => r.status === 'fail');
  const unrun = report.results.filter((r) => r.status !== 'fail' && notChecked.has(r.id));
  const rest = report.results.filter((r) => r.status !== 'fail' && !notChecked.has(r.id));
  const label = (r: CheckResult): string =>
    r.status === 'fail' ? 'FAIL' : notChecked.has(r.id) ? 'NOT CHECKED' : r.status === 'pass' ? 'PASS' : 'SKIP';
  const lines = [
    `${text(report.subject)}: ${report.ok ? 'ok' : 'not ok'} (${text(report.kind)}; conformance suite ${text(report.suiteVersion)}, ${text(report.contracts)})`,
  ];
  for (const r of [...failed, ...unrun, ...rest]) {
    const figures =
      r.measurements === undefined
        ? ''
        : ` [${Object.entries(r.measurements)
            .map(([name, value]) => `${text(name)} ${text(value)}`)
            .join(', ')}]`;
    const message = r.message === undefined ? '' : `: ${text(r.message)}`;
    lines.push(`${label(r).padEnd(11)} ${text(r.id)} ${text(r.property)}, ${text(r.level)}, ${text(r.ms)} ms${figures}${message}`);
  }
  return lines.join('\n');
}
