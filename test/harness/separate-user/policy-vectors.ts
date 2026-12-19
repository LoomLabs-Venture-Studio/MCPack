/**
 * The `sudo` and `doas` vectors against real sudo and doas (plan 21A-25, task 1; contracts draft §1.4 "The `sudo` and
 * `doas` reader", §1.11; CTO note 1 on `sudo.conf`).
 *
 * For each compared case of {@link SUDO_VECTORS} (every vector but the parser-only rows 10, 11, 13, 16, 20, 26, 28 and
 * 29) it stages the case's policy, and nothing else, under its own policy root (`<L:sha256>` filled with the installed
 * probe's SHA-256, so a digest in the policy matches it), then:
 * - runs `mcpack enforce check --gate-user mcpack-gate --policy-root <root> --wrapper <L> --json` and takes the `sudo`
 *   entry, which must be the case's `expected`;
 * - asks each of the case's native questions of the real tool: `sudo -n -l -U <subject> -u|-g mcpack-gate <cmd> [x]`
 *   run as root, with `/etc/sudo.conf` naming the staged file as the sudoers plugin's `sudoers_file` (the machine's
 *   own `/etc/sudoers` is never touched); `doas -C <staged file> -u <target> <cmd> [x]` run as the subject; or a probe
 *   (probe.sh, installed root-owned at `<L>`) run through `sudo` or `doas` as mcpack-agent with markers in
 *   `NODE_OPTIONS`, `PATH` and `HOME` (and, where the question has `-E`, a `NODE_OPTIONS=…` argument too). Each answer
 *   must be the documented one.
 *
 * Vector 24 is the deliberate difference (MCPack fails a rule that doas's last match refuses): asserted apart, in its
 * direction (MCPack `fail`, doas `deny`). Any other difference fails the run. One more case is CTO note 1's:
 * `sudo.conf` naming a staged `sudoers_file` that grants `<L>` with arguments; real sudo uses that file, and the check
 * must say `unreadable`, never `pass`.
 *
 * Modes: `--native-forms` (the job's first check: both query forms on vector 3, and on vector 14 for doas, must be
 * accepted), `--run` (every compared case), `--dry-run` (prints what `--run` would do; needs no root). The first two
 * refuse unless `CI=true` and root: they change `/etc/sudo.conf` and `/etc/doas.conf` for a moment and restore them.
 * Never run them on a workstation.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SUDO_VECTORS, fillVector } from '../../support/sudo-vectors.js';
import type { NativeQuestion, SudoStatus, SudoVector, SudoVectorCase, VectorValues } from '../../support/sudo-vectors.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '../../..');

/** The rows never compared natively (§1.4): the parser's own cases. */
export const PARSER_ONLY: readonly number[] = Object.freeze([10, 11, 13, 16, 20, 26, 28, 29]);
/** Where the probe is installed for the vectors: `<L>` in every grant the runner compares. */
export const PROBE_PATH = '/usr/local/sbin/mcpack-gate-probe';
/** The three markers, and the environment the probe is run with. */
export const MARKERS = Object.freeze({
  PATH: '/nonexistent/mcpack-marker-PATH:/usr/bin:/bin',
  HOME: '/nonexistent/mcpack-marker-HOME',
  NODE_OPTIONS: '--title=mcpack-marker-NODE_OPTIONS',
});
const SUDO = '/usr/bin/sudo';
const DOAS = '/usr/bin/doas';
const SETPRIV = '/usr/bin/setpriv';
const ENV = '/usr/bin/env';

/** One compared case: the vector, the case and its index in the vector. */
export interface ComparedCase {
  readonly vector: SudoVector;
  readonly case: SudoVectorCase;
  readonly index: number;
}

/** Every case the runner compares: those of the vectors that aren't parser-only. */
export function comparedCases(vectors: readonly SudoVector[] = SUDO_VECTORS): readonly ComparedCase[] {
  return vectors.filter((vector) => !vector.parserOnly).flatMap((vector) => vector.cases.map((item, index) => ({ vector, case: item, index })));
}

/** A native question, read: what to run and as whom. */
export type ParsedQuestion =
  | { readonly kind: 'sudo-list'; readonly subject: string; readonly rest: readonly string[] }
  | { readonly kind: 'doas-check'; readonly subject: string; readonly rest: readonly string[] }
  | { readonly kind: 'probe'; readonly tool: 'sudo' | 'doas'; readonly subject: string; readonly rest: readonly string[] };

/** Reads one of {@link NativeQuestion}'s three forms; throws on any other text. */
export function parseQuestion(question: string): ParsedQuestion {
  const list = /^sudo -n -l -U (\S+) (.+)$/.exec(question);
  if (list !== null) return { kind: 'sudo-list', subject: list[1]!, rest: list[2]!.split(' ') };
  const check = /^doas -C \/etc\/doas\.conf (.+) \(as (\S+)\)$/.exec(question);
  if (check !== null) return { kind: 'doas-check', subject: check[2]!, rest: check[1]!.split(' ') };
  const probe = /^probe: (sudo|doas) (.+) \(as (\S+)\)$/.exec(question);
  if (probe !== null) return { kind: 'probe', tool: probe[1] as 'sudo' | 'doas', subject: probe[3]!, rest: probe[2]!.split(' ') };
  throw new Error(`policy-vectors: a native question in no known form: ${JSON.stringify(question)}`);
}

/** What fills the vectors' placeholders, and where the case's `doas.conf` is staged. */
export interface QueryValues extends VectorValues {
  /** The staged `doas.conf` (`doas -C` reads it as the subject). */
  readonly doasFile: string;
}

/** A file's SHA-256 in hex: what `sudoers` writes after `sha256:`. */
export function fileSha256(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

/** The probe's SHA-256: `<L:sha256>` (the runner installs these bytes at {@link PROBE_PATH}). */
export function probeSha256(): string {
  return fileSha256(join(HERE, 'probe.sh'));
}

/** A native query, built: whom it runs as, its argument list, and the environment it gets (a probe's markers). */
export interface NativeQuery {
  readonly runAs: string;
  readonly argv: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
}

const fill = (args: readonly string[], values: QueryValues): string[] => args.map((arg) => fillVector(arg, values));

/**
 * The documented argument list of a question (§1.4): `sudo -n -l -U <subject> …` as root; `doas -C <staged file> …`
 * as the subject; a probe as the subject with the markers set, and where the question has `-E`, the `NODE_OPTIONS`
 * marker also given as a `NODE_OPTIONS=…` argument before the command.
 */
export function nativeQuery(question: ParsedQuestion, values: QueryValues): NativeQuery {
  switch (question.kind) {
    case 'sudo-list':
      return { runAs: 'root', argv: [SUDO, '-n', '-l', '-U', question.subject, ...fill(question.rest, values)] };
    case 'doas-check':
      return { runAs: question.subject, argv: [DOAS, '-C', values.doasFile, ...fill(question.rest, values)] };
    case 'probe': {
      const rest = fill(question.rest, values);
      if (question.tool === 'sudo' && rest.includes('-E')) {
        const command = rest.indexOf(values.launcher);
        if (command < 0) throw new Error('policy-vectors: a probe question that runs no <L>');
        rest.splice(command, 0, `NODE_OPTIONS=${MARKERS.NODE_OPTIONS}`);
      }
      return { runAs: question.subject, argv: [question.tool === 'sudo' ? SUDO : DOAS, ...rest], env: MARKERS };
    }
  }
}

/** The probe's line: which markers arrived, or undefined when the probe didn't run. */
export function probeMarkers(stdout: string): { readonly PATH: boolean; readonly HOME: boolean; readonly NODE_OPTIONS: boolean } | undefined {
  const line = /^mcpack-probe: PATH=(yes|no) HOME=(yes|no) NODE_OPTIONS=(yes|no) args=0$/m.exec(stdout);
  return line === null ? undefined : { PATH: line[1] === 'yes', HOME: line[2] === 'yes', NODE_OPTIONS: line[3] === 'yes' };
}

/** What a native run answered, in the documented words. */
export function answerOf(question: ParsedQuestion, run: { readonly status: number | null; readonly stdout: string }): string {
  switch (question.kind) {
    case 'sudo-list':
      return run.status === 0 ? 'allowed' : run.status === 1 ? 'refused' : `sudo -l exited ${String(run.status)}`;
    case 'doas-check': {
      const word = run.stdout.trim().split(/\s+/)[0] ?? '';
      return word === 'permit' || word === 'deny' ? word : `doas -C printed ${JSON.stringify(run.stdout.trim())} (exit ${String(run.status)})`;
    }
    case 'probe': {
      const markers = probeMarkers(run.stdout);
      if (markers === undefined || run.status !== 0) return `the probe didn't run (exit ${String(run.status)})`;
      const arrived = (['PATH', 'HOME', 'NODE_OPTIONS'] as const).filter((name) => markers[name]);
      return arrived.length === 0 ? 'no marker arrives' : arrived.map((name) => `the ${name} marker arrives`).join(', ');
    }
  }
}

/** Whether a native answer is the documented one: a probe's "the X marker arrives" asks only for X. */
export function answerMatches(expected: string, answer: string): boolean {
  if (expected === answer) return true;
  const marker = /^the (PATH|HOME|NODE_OPTIONS) marker arrives$/.exec(expected);
  return marker !== null && answer.split(', ').includes(expected);
}

/** A case's policy, staged under `root` exactly as the vector names it (a path not named is missing). Returns the files written. */
export function stagePolicy(root: string, item: SudoVectorCase, values: VectorValues): readonly string[] {
  if (item.directories !== undefined) throw new Error('policy-vectors: a compared case with a directory listing (parser-only rows have those)');
  const written: string[] = [];
  for (const [path, lines] of Object.entries(item.files)) {
    if (lines === 'unreadable') throw new Error('policy-vectors: a compared case with an unreadable file (parser-only rows have those)');
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true, mode: 0o755 });
    chmodSync(dirname(file), 0o755);
    writeFileSync(file, `${lines.map((line) => fillVector(line, values)).join('\n')}\n`, { mode: 0o644 });
    // sudo refuses a sudoers file that others can write or that isn't 0440-like; doas -C needs the subject to read it.
    chmodSync(file, path.endsWith('/doas.conf') ? 0o644 : 0o440);
    written.push(file);
  }
  return written;
}

/** `sudo.conf` naming a staged file as the sudoers plugin's policy (§1.4: non-default, so the check says `unreadable`). */
export function sudoConfNaming(sudoersFile: string): string {
  return `Plugin sudoers_policy sudoers.so sudoers_file=${sudoersFile}\n`;
}

// ─── The runner's side (root, CI only) ─────────────────────────────────────────

interface Row {
  readonly vector: number;
  readonly label: string;
  readonly expected: string;
  readonly mcpack: string;
  readonly native: string;
  readonly verdict: 'agree' | 'deliberate difference' | 'DIFFERS';
}

const out = (line: string): void => {
  process.stdout.write(`${line}\n`);
};

function refuseOutsideCi(mode: string): void {
  const root = process.getuid?.() === 0;
  if (process.env.CI !== 'true' || !root) {
    out(`policy-vectors: ${mode} changes /etc/sudo.conf and /etc/doas.conf for a moment; it runs only on a CI runner as root (CI=true, user 0). Use --dry-run here.`);
    process.exit(2);
  }
}

function idOf(user: string): number {
  return Number(execFileSync('/usr/bin/id', ['-u', '--', user], { encoding: 'utf8' }).trim());
}

/** Runs one built query: as root, or as the subject through setpriv with a cleared environment. */
function runQuery(query: NativeQuery): { status: number | null; stdout: string; stderr: string } {
  const env = { PATH: '/usr/bin:/bin', ...(query.env ?? {}) };
  const argv =
    query.runAs === 'root'
      ? [ENV, '-i', ...Object.entries(env).map(([k, v]) => `${k}=${v}`), ...query.argv]
      : [SETPRIV, `--reuid=${query.runAs}`, `--regid=${query.runAs}`, '--init-groups', '--', ENV, '-i', ...Object.entries(env).map(([k, v]) => `${k}=${v}`), ...query.argv];
  const run = spawnSync(argv[0]!, argv.slice(1), { encoding: 'utf8', timeout: 30_000, cwd: '/' });
  return { status: run.status, stdout: run.stdout ?? '', stderr: run.stderr ?? '' };
}

/** `mcpack enforce check --json`'s `sudo` entry for a policy root. */
function mcpackSudo(policyRoot: string, launcher: string): { status: string; detail: string } {
  const run = spawnSync(process.execPath, [join(REPO, 'dist/bin/mcpack.js'), 'enforce', 'check', '--gate-user', 'mcpack-gate', '--policy-root', policyRoot, '--wrapper', launcher, '--json'], {
    encoding: 'utf8',
    timeout: 60_000,
  });
  try {
    const checks = (JSON.parse(run.stdout) as { checks: { id: string; status: string; detail: string }[] }).checks;
    const entry = checks.find((check) => check.id === 'sudo');
    if (entry !== undefined) return { status: entry.status, detail: entry.detail };
  } catch {
    // Reported below.
  }
  return { status: `no sudo entry (exit ${String(run.status)})`, detail: `${run.stdout}${run.stderr}`.trim() };
}

/** Saves a file's bytes (or its absence) and gives a function that puts them back. */
function saved(path: string): () => void {
  const before = existsSync(path) ? readFileSync(path) : undefined;
  return () => {
    if (before === undefined) rmSync(path, { force: true });
    else writeFileSync(path, before, { mode: 0o644 });
  };
}

/** A fresh root-owned directory (0755: doas -C reads the staged file as the subject) under /var/lib, never under a sticky one. */
function workDir(name: string): string {
  const parent = '/var/lib/mcpack-separate-user';
  mkdirSync(parent, { recursive: true, mode: 0o755 });
  chmodSync(parent, 0o755);
  const dir = mkdtempSync(join(parent, `${name}-`));
  chmodSync(dir, 0o755);
  return dir;
}

function installProbe(): void {
  mkdirSync(dirname(PROBE_PATH), { recursive: true });
  writeFileSync(PROBE_PATH, readFileSync(join(HERE, 'probe.sh')), { mode: 0o755 });
  chmodSync(PROBE_PATH, 0o755);
}

/** Asks one case's questions with its policy in force, then restores `/etc/sudo.conf` and `/etc/doas.conf`. */
function askNatively(
  item: ComparedCase,
  policyRoot: string,
  values: QueryValues,
  sudoConf: string,
  only: (question: string) => boolean = () => true,
): { question: string; expected: string; answer: string; stderr: string }[] {
  const restoreSudoConf = saved('/etc/sudo.conf');
  const restoreDoas = saved('/etc/doas.conf');
  try {
    if (item.vector.tool === 'sudo') writeFileSync('/etc/sudo.conf', sudoConf, { mode: 0o644 });
    // doas reads /etc/doas.conf only (a probe through doas): root's, not writable by group or others.
    if (item.vector.tool === 'doas') writeFileSync('/etc/doas.conf', readFileSync(join(policyRoot, 'etc/doas.conf')), { mode: 0o644 });
    return (item.case.native ?? []).filter(({ question }) => only(question)).map(({ question, answer }: NativeQuestion) => {
      const parsed = parseQuestion(question);
      const run = runQuery(nativeQuery(parsed, values));
      return { question, expected: answer, answer: answerOf(parsed, run), stderr: run.stderr.trim() };
    });
  } finally {
    restoreSudoConf();
    restoreDoas();
  }
}

function writeSummary(rows: readonly Row[], extra: readonly string[]): void {
  const file = process.env.GITHUB_STEP_SUMMARY;
  const cell = (text: string): string => text.replaceAll('|', '\\|').replaceAll('\n', ' ');
  const lines = [
    '### The `sudo` and `doas` vectors against real sudo and doas',
    '',
    '| Vector | Case | Expected | `mcpack enforce check` | Native answers | Verdict |',
    '|---|---|---|---|---|---|',
    ...rows.map((row) => `| ${row.vector} | ${cell(row.label)} | ${row.expected} | ${row.mcpack} | ${cell(row.native)} | ${row.verdict} |`),
    '',
    ...extra,
    '',
  ];
  for (const line of lines) out(line);
  if (file !== undefined && file !== '') writeFileSync(file, `${lines.join('\n')}\n`, { flag: 'a' });
}

/** `--native-forms`: the job's first check, both query forms accepted on vector 3 (sudo) and vector 14 (doas). */
function nativeForms(): number {
  refuseOutsideCi('--native-forms');
  installProbe();
  const values = { launcher: PROBE_PATH, gateUid: idOf('mcpack-gate'), launcherSha256: fileSha256(PROBE_PATH) };
  const base = workDir('forms');
  let failed = false;
  try {
    for (const n of [3, 14]) {
      const vector = SUDO_VECTORS.find((candidate) => candidate.n === n)!;
      const item = { vector, case: vector.cases[vector.cases.length - 1]!, index: vector.cases.length - 1 };
      const root = join(base, String(n));
      stagePolicy(root, item.case, values);
      const query = { ...values, doasFile: join(root, 'etc/doas.conf') };
      const answers = askNatively(item, root, query, sudoConfNaming(join(root, 'etc/sudoers')), (question) => !question.startsWith('probe:'));
      for (const answer of answers) {
        // Accepted: the tool parsed the form and answered in its own words (sudo -l exits 0 or 1; doas -C prints permit or deny).
        const accepted = /^(allowed|refused|permit|deny)$/.test(answer.answer);
        failed ||= !accepted;
        out(`${accepted ? 'PASS' : 'FAIL'}  native form  vector ${n}: ${answer.question} -> ${answer.answer}${accepted ? '' : `\n      ${answer.stderr}`}`);
      }
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
  out(failed ? 'FAIL  native form  a native query form isn\'t accepted by this runner\'s tools: the board checkpoint (21A-25) fires' : 'PASS  native form  both forms accepted (sudo -n -l -U … -u mcpack-gate; doas -C <file> -u mcpack-gate)');
  return failed ? 1 : 0;
}

/** `--run`: every compared case, CTO note 1's `sudo.conf` case, and the table. */
function runAll(): number {
  refuseOutsideCi('--run');
  installProbe();
  const values = { launcher: PROBE_PATH, gateUid: idOf('mcpack-gate'), launcherSha256: fileSha256(PROBE_PATH) };
  const base = workDir('vectors');
  const nss = existsSync('/etc/nsswitch.conf') ? (readFileSync('/etc/nsswitch.conf', 'utf8').split('\n').find((line) => /^\s*sudoers\s*:/.test(line)) ?? '(no sudoers line)') : '(no file)';
  out(`policy-vectors: this runner's /etc/nsswitch.conf sudoers line: ${nss}; sudo ${execFileSync(SUDO, ['-V'], { encoding: 'utf8' }).split('\n')[0]}; doas at ${DOAS}`);
  const rows: Row[] = [];
  const extra: string[] = [];
  let differs = 0;
  try {
    for (const item of comparedCases()) {
      const root = join(base, `${item.vector.n}-${item.index}`);
      stagePolicy(root, item.case, values);
      const verdict = mcpackSudo(root, PROBE_PATH);
      const answers = askNatively(item, root, { ...values, doasFile: join(root, 'etc/doas.conf') }, sudoConfNaming(join(root, 'etc/sudoers')));
      const nativeAgrees = answers.every((answer) => answerMatches(answer.expected, answer.answer));
      const mcpackAgrees = verdict.status === item.case.expected;
      const deliberate = item.vector.deliberateDifference === true;
      // Vector 24: MCPack fails (it doesn't model a later exception) where doas's last match refuses: the safe direction.
      const verdictWord: Row['verdict'] =
        mcpackAgrees && nativeAgrees ? (deliberate ? 'deliberate difference' : 'agree') : 'DIFFERS';
      if (verdictWord === 'DIFFERS') differs += 1;
      const native = answers.map((answer) => `${answer.question.replace(PROBE_PATH, '<L>')}: ${answer.answer}`).join('; ');
      rows.push({ vector: item.vector.n, label: item.case.label, expected: item.case.expected, mcpack: verdict.status, native, verdict: verdictWord });
      const tag = verdictWord === 'DIFFERS' ? 'FAIL' : 'PASS';
      out(`${tag}  vector ${String(item.vector.n).padStart(2)}  ${item.case.label}: mcpack ${verdict.status} (expected ${item.case.expected}); ${native}`);
      if (verdictWord === 'DIFFERS') {
        if (!mcpackAgrees) out(`      mcpack enforce check: ${verdict.status} (${verdict.detail})`);
        for (const answer of answers.filter((a) => !answerMatches(a.expected, a.answer))) out(`      ${answer.question}: expected ${answer.expected}, got ${answer.answer}${answer.stderr === '' ? '' : ` (${answer.stderr})`}`);
      }
      if (deliberate && verdictWord !== 'DIFFERS') {
        extra.push(`Vector 24 (deliberate difference, asserted apart): MCPack says \`${verdict.status}\` where doas's last match answers \`${answers.map((a) => a.answer).join(', ')}\`: MCPack is the stricter of the two, the safe direction.`);
      }
    }

    // CTO note 1: sudo.conf names a staged sudoers file that grants <L> with arguments. Real sudo uses that file; the
    // check, reading the same sudo.conf under the policy root, can't know what it says, so it must say unreadable.
    const root = join(base, 'sudo-conf');
    const argsFile = join(base, 'sudo-conf-grant', 'sudoers');
    mkdirSync(dirname(argsFile), { recursive: true, mode: 0o755 });
    writeFileSync(argsFile, `mcpack-agent ALL=(mcpack-gate) NOPASSWD: ${PROBE_PATH}\n`, { mode: 0o440 });
    chmodSync(argsFile, 0o440);
    stagePolicy(root, { label: 'reference', files: { '/etc/sudoers': ['Defaults secure_path="/usr/bin:/bin"', 'mcpack-agent ALL=(mcpack-gate) NOPASSWD: <L> ""'] }, expected: 'pass' }, values);
    writeFileSync(join(root, 'etc/sudo.conf'), sudoConfNaming(argsFile), { mode: 0o644 });
    const verdict = mcpackSudo(root, PROBE_PATH);
    const restore = saved('/etc/sudo.conf');
    let withArgs: string;
    try {
      writeFileSync('/etc/sudo.conf', sudoConfNaming(argsFile), { mode: 0o644 });
      const question = parseQuestion('sudo -n -l -U mcpack-agent -u mcpack-gate <L> x');
      withArgs = answerOf(question, runQuery(nativeQuery(question, { ...values, doasFile: '/dev/null' })));
    } finally {
      restore();
    }
    const ok = verdict.status === 'unreadable' && withArgs === 'allowed';
    if (!ok) differs += 1;
    out(
      `${ok ? 'PASS' : 'FAIL'}  sudo.conf  sudoers_file=<staged grant with arguments>: real sudo uses it (<L> x: ${withArgs}); mcpack enforce check says ${verdict.status} (must be unreadable, never pass)` +
        (ok ? '' : `\n      ${verdict.detail}`),
    );
    extra.push(
      `CTO note 1: \`/etc/sudo.conf\` naming \`Plugin sudoers_policy sudoers.so sudoers_file=<staged>\`, the staged file granting \`<L>\` with arguments: real sudo answers \`${withArgs}\` for \`<L> x\`; \`mcpack enforce check\` says \`${verdict.status}\` (${ok ? 'as required' : 'NOT unreadable'}).`,
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
  writeSummary(rows, extra);
  const compared = rows.length;
  out(
    differs === 0
      ? `PASS  vectors  ${compared} compared cases of ${new Set(rows.map((row) => row.vector)).size} vectors agree with real sudo and doas (vector 24's deliberate difference in its direction), and the sudo.conf case is unreadable`
      : `FAIL  vectors  ${differs} difference(s) from real sudo or doas`,
  );
  return differs === 0 ? 0 : 1;
}

/** `--dry-run`: what `--run` would stage and ask, with the fixture's gate ID; nothing runs and nothing changes. */
function dryRun(): number {
  const values = { launcher: PROBE_PATH, gateUid: 1990, launcherSha256: probeSha256(), doasFile: '<root>/etc/doas.conf' };
  out(`policy-vectors (dry run): the probe is installed at ${PROBE_PATH}; each case's policy is staged under its own root`);
  for (const item of comparedCases()) {
    const files = Object.keys(item.case.files).join(', ');
    out(`vector ${item.vector.n} (${item.case.label}): stage ${files}; mcpack enforce check --gate-user mcpack-gate --policy-root <root> --wrapper ${PROBE_PATH} --json; expect ${item.case.expected}`);
    for (const { question, answer } of item.case.native ?? []) {
      const query = nativeQuery(parseQuestion(question), values);
      out(`  as ${query.runAs}: ${query.argv.join(' ')}${query.env === undefined ? '' : ' (markers in NODE_OPTIONS, PATH, HOME)'} -> expect ${answer}`);
    }
  }
  out(`sudo.conf case: ${sudoConfNaming('<staged grant with arguments>').trim()}; expect mcpack unreadable and real sudo allowed for <L> x`);
  return 0;
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const mode = process.argv[2];
  const code = mode === '--native-forms' ? nativeForms() : mode === '--run' ? runAll() : mode === '--dry-run' ? dryRun() : (out('usage: policy-vectors.ts --native-forms | --run | --dry-run'), 2);
  process.exit(code);
}

export type { SudoStatus };
