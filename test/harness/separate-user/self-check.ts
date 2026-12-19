/**
 * The separate-user harness's own checks, the ones that need no root (plan 21A-25, task 1): run by
 * `test/separate-user-harness.test.ts` and by hand (`npx tsx test/harness/separate-user/self-check.ts`).
 *
 * - **The table.** {@link SUDO_VECTORS} is §1.4's vectors table of the signed contracts draft: the same IDs, 1 to 29;
 *   each vector's statement starts with the draft's line; the statuses the draft's result names (`pass`, `fail`,
 *   `declared`, `unreadable`) are the cases' expected statuses. Row 11's result says "ignored" (every case `pass`);
 *   row 28's "judged as usual" names none.
 * - **The parser-only set** is exactly 10, 11, 13, 16, 20, 26, 28 and 29, and those rows carry no native question;
 *   every other row's cases do. Vector 24 alone is the deliberate difference.
 * - **The query builders** give the documented argument lists (§1.4, plan 21A-25 task 1).
 * - **The staging.** Each compared case, staged under its own policy root as the runner stages it, gives its
 *   expected `sudo` status through `mcpack enforce check`'s own code (`runEnforceCheckCommand`) with the fixture
 *   accounts; and CTO note 1's `sudo.conf` case gives `unreadable`.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runEnforceCheckCommand } from '../../../src/enforce/cli.js';
import { fixtureLookup } from '../../support/enforce.js';
import { SUDO_VECTORS } from '../../support/sudo-vectors.js';
import type { SudoVector } from '../../support/sudo-vectors.js';
import {
  MARKERS,
  PARSER_ONLY,
  PROBE_PATH,
  answerMatches,
  answerOf,
  comparedCases,
  nativeQuery,
  parseQuestion,
  probeSha256,
  stagePolicy,
  sudoConfNaming,
} from './policy-vectors.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const DRAFT = resolve(HERE, '../../../.planning/phases/21-response-hook-and-watch-only-mode/21A-CONTRACTS-DRAFT.md');
const STATUSES = new Set(['pass', 'fail', 'declared', 'unreadable']);

/** One row of the draft's vectors table: its ID, its line and the statuses its result names. */
export interface DraftRow {
  readonly n: number;
  readonly line: string;
  readonly result: string;
  readonly statuses: ReadonlySet<string>;
}

/**
 * The vectors table of §1.4: the rows `| <n> | <line> | <result> |` between the heading of "The `sudo` and `doas`
 * reader" and the next section. Statuses are the result's back-quoted words that are statuses.
 */
export function draftVectorRows(text: string): readonly DraftRow[] {
  const start = text.indexOf('| 1 | `%mcpack-admins');
  if (start < 0) throw new Error('self-check: the draft has no vectors table (its first row moved)');
  const rows: DraftRow[] = [];
  for (const line of text.slice(start).split('\n')) {
    const row = /^\| (\d+) \| (.+?) \| (.+) \|$/.exec(line);
    if (row === null) break;
    const result = row[3]!;
    const statuses = new Set([...result.matchAll(/`([a-z]+)`/g)].map((match) => match[1]!).filter((word) => STATUSES.has(word)));
    rows.push({ n: Number(row[1]), line: row[2]!, result, statuses });
  }
  return rows;
}

/** Problems between the draft's table and {@link SUDO_VECTORS}; none when they agree. */
export function tableProblems(rows: readonly DraftRow[], vectors: readonly SudoVector[] = SUDO_VECTORS): readonly string[] {
  const problems: string[] = [];
  const ids = (list: readonly { n: number }[]): string => list.map((item) => item.n).join(',');
  if (ids(rows) !== ids(vectors)) problems.push(`the draft's IDs are ${ids(rows)}, the vectors' ${ids(vectors)}`);
  for (const row of rows) {
    const vector = vectors.find((candidate) => candidate.n === row.n);
    if (vector === undefined) continue;
    if (!vector.statement.startsWith(`${row.line}: `)) problems.push(`vector ${row.n}: the statement doesn't start with the draft's line ${row.line}`);
    const expected = new Set(vector.cases.map((item) => item.expected as string));
    if (row.n === 11) {
      // "ignored: nothing launch-sensitive kept": every case passes.
      if (!/^ignored/.test(row.result) || [...expected].some((status) => status !== 'pass')) problems.push('vector 11: the draft says ignored, so every case must pass');
      continue;
    }
    if (row.statuses.size === 0) {
      if (row.n !== 28) problems.push(`vector ${row.n}: the draft's result names no status`);
      continue;
    }
    const same = row.statuses.size === expected.size && [...row.statuses].every((status) => expected.has(status));
    if (!same) problems.push(`vector ${row.n}: the draft's result names ${[...row.statuses].join(', ')}, the cases expect ${[...expected].join(', ')}`);
  }
  return problems;
}

/** Problems with the parser-only set and the deliberate difference; none when they hold. */
export function setProblems(vectors: readonly SudoVector[] = SUDO_VECTORS): readonly string[] {
  const problems: string[] = [];
  const parserOnly = vectors.filter((vector) => vector.parserOnly).map((vector) => vector.n);
  if (parserOnly.join(',') !== PARSER_ONLY.join(',')) problems.push(`the parser-only rows are ${parserOnly.join(', ')}, not ${PARSER_ONLY.join(', ')}`);
  for (const vector of vectors) {
    const asked = vector.cases.filter((item) => (item.native?.length ?? 0) > 0).length;
    if (vector.parserOnly && asked > 0) problems.push(`vector ${vector.n} is parser-only but asks native questions`);
    if (!vector.parserOnly && asked !== vector.cases.length) problems.push(`vector ${vector.n} is compared but a case asks no native question`);
    for (const item of vector.cases) for (const { question } of item.native ?? []) parseQuestion(question);
  }
  const deliberate = vectors.filter((vector) => vector.deliberateDifference === true).map((vector) => vector.n);
  if (deliberate.join(',') !== '24') problems.push(`the deliberate differences are ${deliberate.join(', ') || 'none'}, not vector 24 alone`);
  const probed = [...new Set(comparedCases(vectors).filter((item) => (item.case.native ?? []).some((q) => q.question.startsWith('probe:'))).map((item) => item.vector.n))];
  if (probed.join(',') !== '3,5,12,14,23,27') problems.push(`the environment probes are on vectors ${probed.join(', ')}, not 3, 5, 12, 14, 23 and 27`);
  return problems;
}

/** The documented argument lists, built for a few questions; problems when a builder differs. */
export function builderProblems(): readonly string[] {
  const values = { launcher: '/L', gateUid: 1990, launcherSha256: '0'.repeat(64), doasFile: '/p/etc/doas.conf' };
  const markers = Object.entries(MARKERS);
  const cases: { question: string; runAs: string; argv: string[]; markers: boolean }[] = [
    { question: 'sudo -n -l -U mcpack-agent -u mcpack-gate <L>', runAs: 'root', argv: ['/usr/bin/sudo', '-n', '-l', '-U', 'mcpack-agent', '-u', 'mcpack-gate', '/L'], markers: false },
    { question: 'sudo -n -l -U mcpack-agent -u mcpack-gate <L> x', runAs: 'root', argv: ['/usr/bin/sudo', '-n', '-l', '-U', 'mcpack-agent', '-u', 'mcpack-gate', '/L', 'x'], markers: false },
    { question: 'sudo -n -l -U mcpack-agent -g mcpack-gate /bin/sh', runAs: 'root', argv: ['/usr/bin/sudo', '-n', '-l', '-U', 'mcpack-agent', '-g', 'mcpack-gate', '/bin/sh'], markers: false },
    { question: 'doas -C /etc/doas.conf -u mcpack-gate <L> x (as mcpack-agent)', runAs: 'mcpack-agent', argv: ['/usr/bin/doas', '-C', '/p/etc/doas.conf', '-u', 'mcpack-gate', '/L', 'x'], markers: false },
    { question: 'probe: sudo -n -u mcpack-gate <L> (as mcpack-agent)', runAs: 'mcpack-agent', argv: ['/usr/bin/sudo', '-n', '-u', 'mcpack-gate', '/L'], markers: true },
    {
      question: 'probe: sudo -n -E -u mcpack-gate <L> (as mcpack-agent)',
      runAs: 'mcpack-agent',
      argv: ['/usr/bin/sudo', '-n', '-E', '-u', 'mcpack-gate', `NODE_OPTIONS=${MARKERS.NODE_OPTIONS}`, '/L'],
      markers: true,
    },
    { question: 'probe: doas -u mcpack-gate <L> (as mcpack-agent)', runAs: 'mcpack-agent', argv: ['/usr/bin/doas', '-u', 'mcpack-gate', '/L'], markers: true },
  ];
  const problems: string[] = [];
  for (const item of cases) {
    const built = nativeQuery(parseQuestion(item.question), values);
    const env = built.env === undefined ? [] : Object.entries(built.env);
    if (built.runAs !== item.runAs || JSON.stringify(built.argv) !== JSON.stringify(item.argv) || JSON.stringify(env) !== JSON.stringify(item.markers ? markers : [])) {
      problems.push(`${item.question}: built as ${built.runAs} ${JSON.stringify(built.argv)} ${JSON.stringify(env)}`);
    }
  }
  // The answers, read as the runner reads them.
  const reads: [ReturnType<typeof parseQuestion>, { status: number | null; stdout: string }, string][] = [
    [parseQuestion('sudo -n -l -U a -u b <L>'), { status: 0, stdout: '/L\n' }, 'allowed'],
    [parseQuestion('sudo -n -l -U a -u b <L>'), { status: 1, stdout: '' }, 'refused'],
    [parseQuestion('doas -C /etc/doas.conf -u b <L> (as a)'), { status: 0, stdout: 'permit nopass\n' }, 'permit'],
    [parseQuestion('doas -C /etc/doas.conf -u b <L> (as a)'), { status: 1, stdout: 'deny\n' }, 'deny'],
    [parseQuestion('probe: sudo -n -u b <L> (as a)'), { status: 0, stdout: 'mcpack-probe: PATH=no HOME=no NODE_OPTIONS=no args=0\n' }, 'no marker arrives'],
    [parseQuestion('probe: sudo -n -u b <L> (as a)'), { status: 0, stdout: 'mcpack-probe: PATH=yes HOME=no NODE_OPTIONS=yes args=0\n' }, 'the PATH marker arrives, the NODE_OPTIONS marker arrives'],
    [parseQuestion('probe: sudo -n -u b <L> (as a)'), { status: 1, stdout: '' }, "the probe didn't run (exit 1)"],
  ];
  for (const [question, run, expected] of reads) {
    const answer = answerOf(question, run);
    if (answer !== expected) problems.push(`answerOf(${question.kind}, exit ${String(run.status)}): ${answer}, not ${expected}`);
  }
  if (!answerMatches('the PATH marker arrives', 'the PATH marker arrives, the HOME marker arrives')) problems.push('answerMatches: "the PATH marker arrives" must accept more markers besides');
  if (answerMatches('no marker arrives', 'the PATH marker arrives')) problems.push('answerMatches: "no marker arrives" must refuse a marker');
  if (answerMatches('the HOME marker arrives', 'the PATH marker arrives')) problems.push('answerMatches: "the HOME marker arrives" must refuse another marker alone');
  return problems;
}

/** Each compared case staged and judged by the check's own code with the fixture accounts; and the sudo.conf case. */
export function stagingProblems(): readonly string[] {
  const base = mkdtempSync(join(tmpdir(), 'mcpack-su-self-'));
  const problems: string[] = [];
  const reads = { lookupUser: fixtureLookup, groupNames: () => 'mcpack-gate\n' };
  const sudoOf = (root: string): string => {
    const outcome = runEnforceCheckCommand({ gateUser: 'mcpack-gate', policyRoot: root, wrapper: PROBE_PATH }, reads);
    return outcome.kind === 'ran' ? (outcome.json.checks.find((check) => check.id === 'sudo')?.status ?? 'none') : `refused: ${outcome.message}`;
  };
  try {
    for (const item of comparedCases()) {
      const root = join(base, `${item.vector.n}-${item.index}`);
      stagePolicy(root, item.case, { launcher: PROBE_PATH, gateUid: 1990, launcherSha256: probeSha256() });
      const status = sudoOf(root);
      if (status !== item.case.expected) problems.push(`vector ${item.vector.n} (${item.case.label}): staged, the check says ${status}, not ${item.case.expected}`);
    }
    const root = join(base, 'sudo-conf');
    stagePolicy(root, { label: 'reference', files: { '/etc/sudoers': ['Defaults secure_path="/usr/bin:/bin"', 'mcpack-agent ALL=(mcpack-gate) NOPASSWD: <L> ""'] }, expected: 'pass' }, { launcher: PROBE_PATH, gateUid: 1990, launcherSha256: probeSha256() });
    const before = sudoOf(root);
    writeFileSync(join(root, 'etc/sudo.conf'), sudoConfNaming(join(base, 'grant-with-arguments')), { mode: 0o644 });
    const after = sudoOf(root);
    if (before !== 'pass' || after !== 'unreadable') problems.push(`the sudo.conf case: the reference policy says ${before} (must be pass), with sudo.conf naming a staged file ${after} (must be unreadable)`);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
  return problems;
}

/** Every check, by name: what the test and the command line run. */
export function selfCheck(): readonly { readonly name: string; readonly problems: readonly string[] }[] {
  return [
    { name: "SUDO_VECTORS is §1.4's vectors table (ID, line, result)", problems: tableProblems(draftVectorRows(readFileSync(DRAFT, 'utf8'))) },
    { name: 'the parser-only set is 10, 11, 13, 16, 20, 26, 28, 29; vector 24 alone is the deliberate difference; probes on 3, 5, 12, 14, 23, 27', problems: setProblems() },
    { name: 'the query builders give the documented argument lists, and answers read as documented', problems: builderProblems() },
    { name: "each compared case, staged as the runner stages it, gives its expected status through the check's code; the sudo.conf case is unreadable", problems: stagingProblems() },
  ];
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  let failed = 0;
  for (const { name, problems } of selfCheck()) {
    process.stdout.write(`${problems.length === 0 ? 'PASS' : 'FAIL'}  ${name}\n`);
    for (const problem of problems) process.stdout.write(`      ${problem}\n`);
    if (problems.length > 0) failed += 1;
  }
  process.exit(failed === 0 ? 0 : 1);
}
