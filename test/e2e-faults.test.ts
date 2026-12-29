/**
 * Every self-test of the end-to-end example runs in CI and is documented
 * (20-RV-1, m12).
 *
 * `examples/e2e/run.ts` lists its self-tests in `FAULTS`: each
 * `MCPACK_E2E_FAULT` value breaks one property the run proves, and must make
 * the run exit 1. They show the checks can fail, so one that drops out of CI
 * proves nothing. These tests read the three texts and require, for every
 * fault:
 * - a step in the `e2e-example` job of `.github/workflows/ci.yml` that runs
 *   `npm run example:e2e` with it (an `https-` fault with
 *   `-- --upstream https`), expects exit 1, and then finds in the
 *   run's output the fault's own `FAIL` line and its detail (a crash or a
 *   flake exits 1 too);
 * - a row in `docs/walkthrough.md`'s table of deliberate breaks.
 * And no step or row names a fault the driver doesn't know (it would exit 2).
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const read = (path: string): string => readFileSync(fileURLToPath(new URL(`../${path}`, import.meta.url)), 'utf8');

/** The keys of run.ts's `FAULTS` table, in order. */
function driverFaults(): string[] {
  const table = /^const FAULTS = \{\n([\s\S]*?)\n\} as const;$/m.exec(read('examples/e2e/run.ts'));
  expect(table, 'a "const FAULTS = { … } as const;" table in examples/e2e/run.ts').not.toBeNull();
  return [...table![1]!.matchAll(/^ {2}'([a-z-]+)': /gm)].map((match) => match[1]!);
}

/** How the fault's run is started: the `https-` faults belong to the HTTPS form. */
const runOf = (fault: string): string => `npm run example:e2e${fault.startsWith('https-') ? ' -- --upstream https' : ''}`;

/** The `e2e-example` job's text in ci.yml: from its key to the next job's, or the end. */
function e2eJob(): string {
  const ci = read('.github/workflows/ci.yml');
  const start = ci.indexOf('\n  e2e-example:\n');
  expect(start, 'an e2e-example job in .github/workflows/ci.yml').toBeGreaterThan(-1);
  const rest = ci.slice(start + 1);
  const next = rest.slice(1).search(/^ {2}[a-z0-9-]+:$/m);
  return next === -1 ? rest : rest.slice(0, next + 1);
}

describe("the example's self-tests (MCPACK_E2E_FAULT)", () => {
  it('the driver lists its faults, the two from 20-13a among them', () => {
    const faults = driverFaults();
    expect(faults).toEqual(expect.arrayContaining(['deliver-twice', 'drop-evidence']));
    expect(new Set(faults).size).toBe(faults.length);
  });

  it('each fault has its own CI step in e2e-example: exit 1 and the fault\'s own FAIL line (R2-8)', () => {
    const job = e2eJob();
    for (const fault of driverFaults()) {
      const step = new RegExp(
        `\\n {6}- name: '[^'\\n]*MCPACK_E2E_FAULT=${fault} [^'\\n]*'\\n {8}run: \\|\\n {10}log="\\$\\(mktemp\\)"\\n {10}code=0\\n {10}MCPACK_E2E_FAULT=${fault} ${runOf(fault)} > "\\$log" 2>&1 \\|\\| code=\\$\\?\\n(?: {10}[^\\n]*\\n)*? {10}test "\\$code" -eq 1\\n((?: {10}grep -qF '[^'\\n]+' "\\$log"\\n)+)`,
      );
      const match = step.exec(job);
      expect(match, `a CI step for MCPACK_E2E_FAULT=${fault}: its output to a log, exit 1, then greps of the log`).not.toBeNull();
      const greps = [...match![1]!.matchAll(/grep -qF '([^'\n]+)'/g)].map((grep) => grep[1]!);
      expect(
        greps.some((text) => /^FAIL {2}[a-z]+ {1,6}\S/.test(text)),
        `${fault}: one grep must be for the check's own FAIL line ("FAIL  <role> <what failed>")`,
      ).toBe(true);
      expect(greps.length, `${fault}: a grep for the FAIL line and one for its detail`).toBeGreaterThanOrEqual(2);
    }
    const named = [...job.matchAll(/MCPACK_E2E_FAULT=([a-z-]+) npm run example:e2e/g)].map((match) => match[1]!);
    expect([...new Set(named)].sort()).toEqual([...driverFaults()].sort());
  });

  it('the job runs the example in both forms', () => {
    const job = e2eJob();
    expect(job).toMatch(/\n {8}run: npm run example:e2e\n/);
    expect(job).toMatch(/\n {8}run: npm run example:e2e -- --upstream https\n/);
  });

  it("each fault is in the walkthrough's table of deliberate breaks, and the table names no other", () => {
    const walkthrough = read('docs/walkthrough.md');
    const rows = [...walkthrough.matchAll(/^\| [^|]+ \| `MCPACK_E2E_FAULT=([a-z-]+) (npm run example:e2e[^`]*)`/gm)];
    expect(rows.map((match) => match[1]!).sort()).toEqual([...driverFaults()].sort());
    for (const [, fault, command] of rows) expect(command).toBe(runOf(fault!));
  });

  it("the example says what it runs in: its first output line is the watch line, before anything starts (draft 1.11)", () => {
    const run = read('examples/e2e/run.ts');
    const line = "watch mode: this run's agent and gate share a user, so the gate records and blocks nothing on risk (docs/enforce-mode.md)";
    expect(run).toContain(`const WATCH_LINE = "${line}";`);
    // `out(WATCH_LINE)` is the first output of the run, ahead of the header and the run directory.
    const calls = [...run.matchAll(/^out\((.*)\);$/gm)].map((match) => match[1]!);
    expect(calls[0]).toBe('WATCH_LINE');
  });

  it('the gate is ready on metrics().copy.mode, and awaits no approver listener (it rejects in watch)', () => {
    const gate = read('examples/e2e/gate.ts');
    expect(gate).toContain('handle.metrics().copy');
    expect(gate).toContain("mode !== 'watch'");
    expect(gate).not.toMatch(/whenActive|createApproverListener|developerApprover/);
  });
});
