/**
 * The fuzz campaign (22-4). Prints its seed, runs the saved cases, then new ones; exits 1 at the first finding.
 *
 *   npm run fuzz                              the pull-request run: seed 1, a set count of cases for each target
 *   npm run fuzz -- --seed 7 --minutes 20     for a time, every target in turn
 *   npm run fuzz -- --target approver         only some targets, as raw,gate: raw, approver, gate, remote, answers, journal
 *   npm run fuzz -- --seed 7 --only raw:1234  one case again; `--save f.json` also writes it, and a file put in saved/ always runs
 *
 * `--quiet`, for a public log, prints no input and no detail, only the broken rule's name: the seed and the case are enough to see it at home.
 * Nothing here judges time except a hang.
 *
 * A finding that depends on timing (what a socket has read when an answer is decided) may not come again from its seed
 * and case. Keep the input it printed (or save the case with `--save`) before running anything else.
 */
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { Worker } from 'node:worker_threads';
import { startCoverage } from './coverage.js';
import { Random } from './generate.js';

interface Target {
  /** Text that no log line may hold. */
  readonly secrets: readonly string[];
  generate(r: Random): unknown;
  run(input: unknown): Promise<void>;
  close(): Promise<void>;
  summary?(): string;
}
/** Counting starts before the code under test loads. */
const coverage = await startCoverage();
const TARGETS = { raw: (await import('./raw.js')).raw, approver: (await import('./approver.js')).approver, gate: (await import('./gate.js')).gate, remote: (await import('./remote.js')).remote, answers: (await import('./answers.js')).answers, journal: (await import('./damaged.js')).journal } as Readonly<Record<string, Target>>;
/** Cases in the pull-request run. */
const COUNTS: Readonly<Record<string, number>> = { raw: 40_000, approver: 4_000, gate: 2_000, remote: 600, answers: 500, journal: 4_000 };
/** How long a case may take before it counts as a hang. A usual one takes under a millisecond. */
const HANG_MS = 60_000;

const text = { type: 'string' } as const;
const { values: args } = parseArgs({ options: { seed: { ...text, default: '1' }, cases: text, minutes: text, target: text, only: text, save: text, quiet: { type: 'boolean', default: false } } });
const only = /^(\w+):(\d+)$/.exec(args.only ?? '');
const targets = Object.keys(TARGETS).filter((name) => args.target === undefined || args.target.split(',').includes(name));
// A run that tries nothing must not pass.
if (targets.length === 0) throw new Error(`--target takes one of ${Object.keys(TARGETS).join(', ')}`);
for (const value of [args.cases, args.minutes]) if (value !== undefined && !(Number(value) > 0)) throw new Error('--cases and --minutes take a number above 0');
if (args.only !== undefined && TARGETS[only?.[1] ?? ''] === undefined) throw new Error(`--only takes a target and a case number, such as raw:12; targets: ${Object.keys(TARGETS).join(', ')}`);

const say = (line: string): void => void process.stdout.write(`${line}\n`);
/** JSON in printable ASCII, so a saved case is plain text. */
const ascii = (value: unknown): string => JSON.stringify(value ?? null).replace(/[\x7f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

/** The case that runs now, where the hang watch's thread can read it too. */
const current = Buffer.from(new SharedArrayBuffer(200));
let input: unknown;
function finding(error: unknown): never {
  const name = current.toString().replaceAll('\0', '');
  const again = name.startsWith('saved/') ? '' : `again: npm run fuzz -- --seed ${args.seed} --only ${name}\n`;
  // A broken rule's name is fixed text out of the fuzzer's own source.
  const rule = (error as { rule?: unknown } | undefined)?.rule;
  const quiet = typeof rule === 'string' ? `rule: ${rule}\n` : '';
  const detail = args.quiet ? quiet : `${error instanceof Error ? error.stack : String(error)}\ninput: ${ascii(input)}\n`;
  process.stderr.write(`FINDING seed ${args.seed} case ${name}\n${again}${detail}`);
  process.exit(1);
}
process.on('unhandledRejection', finding);
process.on('uncaughtException', finding);
// A case that never gives the thread back can't be timed from here: another thread sees that nothing changes.
new Worker(
  `const { bytes, seed, ms } = require('node:worker_threads').workerData;
   let last = '', since = performance.now();
   setInterval(() => {
     const name = Buffer.from(bytes).toString().replaceAll('\\0', '');
     if (name !== last) [last, since] = [name, performance.now()];
     if (performance.now() - since < 1.5 * ms) return;
     require('node:fs').writeSync(2, 'FINDING seed ' + seed + ' case ' + name + '\\nhang: the case blocks the process\\n');
     process.kill(process.pid, 'SIGKILL');
   }, 1000);`,
  { eval: true, workerData: { bytes: current.buffer, seed: args.seed, ms: HANG_MS } },
).unref();

let logged = '';
for (const method of ['log', 'info', 'warn', 'error'] as const) console[method] = (...parts: unknown[]) => void (logged += `${parts.map(String).join(' ')}\n`);

async function runCase(name: string, target: string, make: () => unknown): Promise<void> {
  current.fill(0).write(name);
  [input, logged] = [undefined, ''];
  const hang = setTimeout(() => finding(new Error('hang: the case never ends')), HANG_MS);
  try {
    input = make();
    await TARGETS[target]!.run(input);
    if (TARGETS[target]!.secrets.some((secret) => logged.includes(secret))) throw Object.assign(new Error(`a log line holds a secret: ${logged}`), { rule: 'a log line holds a secret' });
  } catch (error) {
    finding(error);
  }
  clearTimeout(hang);
}
const runMade = (target: string, at: number): Promise<void> => runCase(`${target}:${at}`, target, () => TARGETS[target]!.generate(new Random(args.seed, target, at)));

say(`fuzz: seed ${args.seed}`);
if (only !== null) {
  const [name, target, at] = only as unknown as [string, string, string];
  if (args.save !== undefined) writeFileSync(args.save, `${ascii({ target, note: `seed ${args.seed}, case ${name}`, input: TARGETS[target]!.generate(new Random(args.seed, target, at)) })}\n`);
  await runMade(target, Number(at));
  say(`case ${name}: no finding`);
} else {
  const saved = new URL('./saved/', import.meta.url);
  const files = readdirSync(saved).filter((file) => file.endsWith('.json'));
  for (const file of files) {
    const { target, input } = JSON.parse(readFileSync(new URL(file, saved), 'utf8')) as { target: string; input: unknown };
    await runCase(`saved/${file}`, target, () => input);
  }
  say(`${files.length} saved cases: no finding`);
  const until = performance.now() + Number(args.minutes ?? Infinity) * 60_000;
  const done = Object.fromEntries(targets.map((name) => [name, 0]));
  const took = Object.fromEntries(targets.map((name) => [name, 0]));
  const left = (name: string): boolean => performance.now() < until && done[name]! < Number(args.cases ?? (args.minutes === undefined ? COUNTS[name] : Infinity));
  while (Object.keys(done).some(left)) {
    // A share of each in turn, so a run cut short has tried them all.
    for (const name of Object.keys(done)) {
      const since = performance.now();
      for (let n = 0; n < COUNTS[name]! / 80 && left(name); n += 1) await runMade(name, done[name]!++);
      took[name]! += performance.now() - since;
    }
  }
  say(`${Object.entries(done).map(([name, count]) => `${count} ${name} cases in ${(took[name]! / 1_000).toFixed(0)} s`).join(', ')}: no finding\n${await coverage()}`);
  for (const name of Object.keys(done)) if (TARGETS[name]!.summary !== undefined) say(TARGETS[name]!.summary!());
}
for (const target of Object.values(TARGETS)) await target.close();
