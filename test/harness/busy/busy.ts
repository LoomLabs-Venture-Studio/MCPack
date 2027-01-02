/**
 * One run of the busy test: start the copies, find the rate the machine carries (or take one), send calls at it with
 * bursts at twice it, stop, and write down what was seen. Then the judge gets the three accounts out of the run's
 * folder, so that a folder that was kept can be judged again.
 */
import { createReadStream, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { createInterface } from 'node:readline';
import { SIZE_TRIGGER } from '../../../src/journal/compaction.js';
import { readArrivals, readEvidence, readJournal, readStalls, readUnused } from './accounts.js';
import { deploy } from './deployment.js';
import type { Link, MemorySample, Stall, WireFault } from './deployment.js';
import { FAULTS, judge } from './judge.js';
import type { Arrival, Recorded, Usage, Verdict } from './judge.js';
import { Load, noTimeFor } from './load.js';
import type { Call, Plan, Stage } from './load.js';
import { clock } from './rules.js';

const MiB = 1024 * 1024;
/**
 * What a copy may use more at the end than before the first call, each time after a collection: so memory that is kept
 * shows whenever it was taken, in the warm-up too.
 */
const LIVE_BOUND = 128 * MiB;
/** The plan's bound on a copy's growth after the warm-up, as the system sees it. Judged where the warm-up had its two minutes and the machine had enough: before that, and under a backlog, a healthy process still grows. */
const MEMORY_BOUND = 256 * MiB;
const WARM_UP_S = 120;
/** About what one call leaves on the disk, without its text; each byte of text is on it twice. */
export const BYTES_A_CALL = 3_000;
/**
 * A due compaction may be late: it waits until the sink has everything that the last one left in `journal.kept`
 * (docs/journal.md, "Compaction"), which takes longer the more is written. What it may not do is stay away.
 */
const COMPACTION_LATE_MS = 60_000;
/**
 * What the journal still needs at the end, at most: 2 MiB for itself, and what MCPack keeps for a day or longer, which is
 * each held call and plan and each call whose outcome nobody knows. Everything else goes at a compaction.
 */
const liveState = (calls: readonly Call[], plans: number): number =>
  2 * MiB + 8 * 1024 * (calls.filter(({ tool }) => tool === 'refund').length + plans) + 2 * 1024 * calls.filter((call) => call.told === 'unknown' || noTimeFor(call)).length;
/** How long the sink gets, after the last call, for what it doesn't have yet. */
const SINK_MS = 60_000;
/** A rate is sent in full, or the run says nothing about it: a test this late, or a copy or a tool server this still, had too little of the machine. So had a copy with no time for anything new for this share of the run. */
const STARVED_MS = 1_000;
const STARVED_SHARE = 0.05;

/** What the self-test changes (`plant.ts`): `plant` goes to the tool server and the copies, the rest is done here. */
export interface Planted {
  readonly plant?: string;
  readonly wire?: WireFault;
  /** When the first copy takes 320 MiB that it keeps, in seconds from the start. */
  readonly leak?: number;
}
/** What the judge gets, all in memory, so that the self-test can change it. */
export interface Read {
  calls: Call[];
  arrivals: Arrival[];
  records: Recorded[];
  readonly usage: { readonly plans: Map<string, Usage>; readonly caps: Map<string, Usage> };
  run: Run;
}
export interface BusyOptions {
  readonly link: (folder: string, plant?: string) => Promise<Link>;
  readonly copies: number;
  /** Calls a second, and for how long. Or, to find the rate that is carried: how long it must be carried for, and where to stop looking. */
  readonly load: { readonly rate: number; readonly seconds: number } | { readonly holdSeconds: number; readonly most: number };
  /** Text each call carries with it, in bytes. */
  readonly note: number;
  /** Compactions the run must have seen: one that saw fewer has not tested what it is for. */
  readonly compactions: number;
  readonly planted?: Planted;
  readonly say: (line: string) => void;
}
/** What a run has seen, beside its calls and the files in its folder. */
export interface Run {
  readonly copies: number;
  readonly compactions: { readonly seen: number; readonly wanted: number };
  /** Not there for a search: it gives the gate more than it can take, and no bound is promised for that. */
  readonly load?: { readonly rate: number; readonly seconds: number };
  readonly rate: number;
  readonly note: number;
  readonly remote: boolean;
  readonly started: number;
  readonly stopped: number;
  readonly behindMs: number;
  readonly plans: readonly Plan[];
  readonly plansRefused: number;
  readonly leftOut: number;
  readonly decisions: { readonly count: number; readonly slowest: number };
  readonly memory: readonly MemorySample[];
  /** Each copy's memory in use before the first call and at the end, after a collection. */
  readonly live: { readonly before: readonly number[]; readonly after: readonly number[] };
  readonly stalls: readonly Stall[];
  readonly journal: readonly { readonly at: number; readonly size: number }[];
}
export interface BusyResult {
  readonly rate: number;
  readonly verdict: Verdict;
  /** What the run was to test and did not meet, so that a quiet run never passes. */
  readonly missing: readonly string[];
  readonly table: readonly string[];
  readonly folder: string;
}

/** A rate is carried when no call was refused for lack of time and the calls waiting don't pile up. */
function carried(stage: Stage, rate: number, seconds: number): boolean {
  const between = (rate * seconds) / 3;
  return stage.noTime === 0 && stage.end - stage.middle <= Math.max(0.1 * rate, 0.05 * between);
}

/** The highest rate that is carried: doubled until one isn't, then narrowed to within a tenth, then held for `holdSeconds`. */
async function findRate(load: Load, holdSeconds: number, most: number, say: (line: string) => void): Promise<number> {
  const stepSeconds = Math.min(20, Math.max(5, holdSeconds / 6));
  const once = async (rate: number, seconds: number): Promise<boolean> => {
    // The first call refused for lack of time says no, and so do 3 s of calls that wait.
    const before = load.noTime;
    const stage = await load.send(seconds, () => rate, () => load.open > 3 * rate + 50 || load.noTime > before);
    const ok = carried(stage, rate, seconds);
    say(`  ${String(rate).padStart(5)} a second for ${seconds} s: ${ok ? 'carried' : 'not carried'} (${stage.noTime} refused for lack of time, ${stage.middle.toFixed(0)} then ${stage.end.toFixed(0)} calls under way${stage.behindMs > 250 ? `; the test itself was ${stage.behindMs.toFixed(0)} ms behind` : ''})`);
    return ok;
  };
  /**
   * After more than it can take, the gate goes on refusing until the sink has caught up (docs/evidence.md, D9): the next
   * rate would be blamed for that. So it gets a few calls a second until 3 s of them have all run.
   */
  const recover = async (): Promise<void> => {
    const from = performance.now();
    for (;;) {
      const before = load.noTime;
      await load.send(3, () => 10);
      const took = (performance.now() - from) / 1_000;
      if (load.noTime === before) return took > 10 ? say(`        (it took ${took.toFixed(0)} s until no call was refused any more)`) : undefined;
      if (took > 300) throw new Error('the gate still refuses calls 300 s after the load ended');
    }
  };
  // A short look that says no is made again: something else on the machine may have been the cause.
  const holds = async (rate: number, seconds: number): Promise<boolean> => {
    for (let tries = seconds < holdSeconds ? 2 : 1; tries > 0; tries -= 1) {
      if (await once(rate, seconds)) return true;
      await recover();
    }
    return false;
  };
  let [low, high] = [0, Math.min(25, most)];
  while (await holds(high, stepSeconds)) {
    low = high;
    if (low === most) break;
    high = Math.min(most, high * 2);
  }
  while (high - low > Math.max(5, low / 10)) {
    const middle = Math.round((low + high) / 2);
    if (await holds(middle, stepSeconds)) low = middle;
    else high = middle;
  }
  for (let rate = low; rate >= 5; rate = Math.round(rate * 0.8)) if (await holds(rate, holdSeconds)) return rate;
  throw new Error('no rate was carried');
}

const at = (sorted: readonly number[], share: number): number => sorted[Math.min(sorted.length - 1, Math.floor(share * sorted.length))] ?? 0;
const ms = (value: number): string => (value < 10_000 ? `${value.toFixed(0)} ms` : `${(value / 1_000).toFixed(1)} s`);
const mib = (bytes: number): string => `${(bytes / MiB).toFixed(0)} MiB`;
/** The largest of many: too many for the arguments of one call. */
const most = (values: Iterable<number>): number => {
  let largest = 0;
  for (const value of values) largest = Math.max(largest, value);
  return largest;
};

/**
 * How the journal's file grew and shrank: its largest size, the longest that a due compaction took, and what its last
 * snapshot left. One is due at 100 MiB and at twice the size of the snapshot that the file starts with.
 */
function journalOf(sizes: Run['journal']): { readonly largest: number; readonly lateMs: number; readonly due: number; readonly end: number } {
  let [largest, lateMs, snapshot, last] = [0, 0, 0, 0];
  let since: number | undefined;
  const due = (): number => Math.max(SIZE_TRIGGER.atBytes, SIZE_TRIGGER.snapshotFactor * snapshot);
  for (const { at: now, size } of sizes) {
    if (size < last) [snapshot, since] = [size, undefined];
    if (since !== undefined) lateMs = Math.max(lateMs, now - since);
    else if (size >= due()) since = now;
    largest = Math.max(largest, size);
    last = size;
  }
  return { largest, lateMs, due: due(), end: last };
}

/** Runs the load. What the run saw and every file it left are in `folder`, which the caller removes, or keeps as proof. */
async function runLoad(root: string, options: BusyOptions): Promise<{ readonly run: Run; readonly calls: readonly Call[] }> {
  const { say, planted = {}, load: wanted } = options;
  const deployment = await deploy(root, options.link, { copies: options.copies, ...(planted.plant === undefined ? {} : { plant: planted.plant }), ...(planted.wire === undefined ? {} : { wire: planted.wire }) });
  let rate: number;
  let stage: Stage | undefined;
  let [started, stopped] = [0, 0];
  let [before, after]: (readonly number[])[] = [[], []];
  let load: Load;
  try {
    before = await deployment.measure();
    load = new Load(deployment.callers, deployment.approver, options.note);
    started = clock();
    if ('rate' in wanted) {
      rate = wanted.rate;
      if (planted.leak !== undefined) setTimeout(() => deployment.leak(), planted.leak * 1_000).unref();
      // Ten seconds of every minute at twice the rate; in a short run, a sixth of it.
      const period = Math.min(60, wanted.seconds);
      stage = await load.send(wanted.seconds, (second) => (second % period >= (period * 5) / 6 ? 2 * rate : rate));
    } else {
      rate = await findRate(load, wanted.holdSeconds, wanted.most, say);
    }
    await load.settle();
    // A due compaction gets its time, and so does the evidence: after the last copy has stopped, the sink may be a few
    // records behind the journal, so the two are to be compared while a copy runs (docs/evidence.md).
    const settled = clock();
    for (let waits = true; waits; ) {
      await new Promise((done) => setTimeout(done, 500));
      after = await deployment.measure();
      const { end, due, lateMs } = journalOf(deployment.journal);
      waits = (stage !== undefined && end >= due && lateMs <= COMPACTION_LATE_MS) || (deployment.unsent() > 0 && clock() - settled < SINK_MS);
    }
  } finally {
    stopped = clock();
    await deployment.stop();
  }
  const run: Run = {
    copies: options.copies, compactions: { seen: deployment.compactions(), wanted: options.compactions }, ...('rate' in wanted ? { load: wanted } : {}), rate, note: options.note, remote: deployment.drops, started, stopped,
    behindMs: stage?.behindMs ?? 0, plans: load.plans, plansRefused: load.plansRefused, leftOut: load.leftOut, decisions: { count: load.decisions.length, slowest: most(load.decisions) },
    memory: deployment.memory, live: { before, after }, stalls: deployment.stalls, journal: deployment.journal,
  };
  return { run, calls: load.calls };
}

export async function runBusy(options: BusyOptions): Promise<BusyResult & { readonly change: (how: (read: Read) => void) => Promise<BusyResult> }> {
  const root = mkdtempSync(join(tmpdir(), 'mcpack-busy-'));
  let seen: Awaited<ReturnType<typeof runLoad>>;
  try {
    seen = await runLoad(root, options);
  } catch (error: unknown) {
    throw new Error(`the run did not end; what it left is in ${root}`, { cause: error });
  }
  writeFileSync(join(root, 'run.json'), JSON.stringify(seen.run), { mode: 0o600 });
  // One line a call: an hour's calls are too many for one text.
  const told = await open(join(root, 'told.jsonl'), 'w', 0o600);
  for (let from = 0; from < seen.calls.length; from += 10_000) await told.write(seen.calls.slice(from, from + 10_000).map((call) => `${JSON.stringify(call)}\n`).join(''));
  await told.close();
  return { ...(await judgeRun(root, seen.run, seen.calls)), change: (how) => judgeRun(root, seen.run, seen.calls, how) };
}

/** Judges a folder that an earlier run left. */
export async function judgeFolder(root: string): Promise<BusyResult> {
  const calls: Call[] = [];
  for await (const line of createInterface({ input: createReadStream(join(root, 'told.jsonl')), crlfDelay: Infinity })) calls.push(JSON.parse(line) as Call);
  return judgeRun(root, JSON.parse(readFileSync(join(root, 'run.json'), 'utf8')) as Run, calls);
}

async function judgeRun(root: string, was: Run, allCalls: readonly Call[], change?: (read: Read) => void): Promise<BusyResult> {
  const folders = { arrived: join(root, 'arrived'), journal: join(root, 'journal'), evidence: join(root, 'journal', 'evidence') };
  const left = await readJournal(folders.journal);
  const evidence = readEvidence(folders.evidence, left.setting, left.evidenceEnd);
  let [run, calls, arrivals, records]: [Run, readonly Call[], Iterable<Arrival>, Iterable<Recorded> | AsyncIterable<Recorded>] = [was, allCalls, readArrivals(folders.arrived), evidence.records];
  if (change !== undefined) {
    const read: Read = { run, calls: allCalls.map((call) => ({ ...call })), arrivals: [...readArrivals(folders.arrived)], records: [], usage: left.usage };
    for await (const record of evidence.records) read.records.push(record);
    change(read);
    ({ run, calls, arrivals, records } = read);
  }
  const { load } = run;
  const still = { copy: most(run.stalls.map(({ from, to }) => to - from)), tool: most(readStalls(folders.arrived)) };
  const share = most(Array.from({ length: run.copies }, (_, copy) => run.stalls.reduce((sum, { copy: of, from, to }) => sum + (of === copy ? to - from : 0), 0))) / (run.stopped - run.started);
  const starved = Math.max(run.behindMs, still.copy, still.tool) >= STARVED_MS || share >= STARVED_SHARE;
  /** What lack of time or room may excuse: nearly nothing, unless the machine had too little for the test. */
  const excused = load === undefined ? 1 : starved ? 0.5 : 0.01;

  // ── The bounds ──
  const warm = run.started + 1_000 * Math.max((load?.seconds ?? 0) * 0.2, WARM_UP_S);
  const grown = Array.from({ length: run.copies }, (_, copy) => {
    const samples = run.memory.filter((sample) => sample.copy === copy);
    const before = samples.filter(({ at: when }) => when <= warm).at(-1)?.rss ?? 0;
    return { live: run.live.after[copy]! - run.live.before[copy]!, rss: most(samples.filter(({ at: when }) => when > warm).map(({ rss }) => rss - before)) };
  });
  const [live, rss] = [most(grown.map((one) => one.live)), most(grown.map((one) => one.rss))];
  const warmed = load !== undefined && load.seconds >= 2 * WARM_UP_S;
  const journal = journalOf(run.journal);
  const explained = Math.max(SIZE_TRIGGER.atBytes, SIZE_TRIGGER.snapshotFactor * liveState(calls, run.plans.length));
  const verdict = await judge({
    calls, plans: run.plans, arrivals, records, usage: left.usage, copies: run.copies, stalls: run.stalls, unused: readUnused(folders.arrived), excused,
    chain: () => (left.damage === undefined ? evidence.chain() : `the journal is damaged: ${left.damage}`),
    memory: load !== undefined && live > LIVE_BOUND ? `${mib(live)} more in use at the end than at the start` : warmed && !starved && rss > MEMORY_BOUND ? `${mib(rss)} more than after the warm-up` : undefined,
    journal: load === undefined ? undefined : journal.lateMs > COMPACTION_LATE_MS ? `a due compaction had not run after ${ms(journal.lateMs)}` : journal.end > explained ? `the journal ended at ${mib(journal.end)}, and what it keeps explains ${mib(explained)}` : undefined,
  });

  // ── What a person reads ──
  const byKind = new Map<string, number[]>();
  for (const call of calls) {
    const kind = call.told === 'refused' ? (noTimeFor(call) ? 'refused: no time' : 'refused by the rules') : call.tool === 'refund' ? `held, then ${call.told}` : call.told;
    const list = byKind.get(kind);
    if (list === undefined) byKind.set(kind, [call.ms]);
    else list.push(call.ms);
  }
  const dropped = { payments: 0, others: 0 };
  for (const { tool, will } of readArrivals(folders.arrived)) if (will === 'drop') dropped[tool === 'pay' ? 'payments' : 'others'] += 1;
  const row = (name: string, value: string): string => `  ${name.padEnd(26)} ${value}`;
  const table = [
    row('rate', load === undefined ? `${run.rate} calls a second is what this machine carries` : `${run.rate} calls a second for ${load.seconds} s, with bursts at ${2 * run.rate}`),
    row('calls', `${calls.length}, over ${run.copies} copies`),
    row('answers', 'how many, the middle one, the slowest in a hundred, the slowest'),
    ...[...byKind].sort(([, a], [, b]) => b.length - a.length).map(([kind, times]) => {
      const sorted = Float64Array.from(times).sort();
      return row(`  ${kind}`, `${String(times.length).padStart(8)}  ${ms(at(sorted as never, 0.5)).padStart(8)}  ${ms(at(sorted as never, 0.99)).padStart(8)}  ${ms(at(sorted as never, 1)).padStart(8)}`);
    }),
    row('approver', `${run.decisions.count} decisions, the slowest ${ms(run.decisions.slowest)}; ${run.plans.length} plans, ${run.plansRefused} refused, ${run.leftOut} payments left out for want of one`),
    row('memory', `${mib(most(run.memory.map((sample) => sample.rss)))} at most in one copy; in use ${mib(live)} more at the end than at the start${load === undefined ? '' : ` (bound ${mib(LIVE_BOUND)})`}${warmed ? `; ${mib(rss)} more than after the warm-up (bound ${mib(MEMORY_BOUND)})` : ''}`),
    row('journal', `${mib(journal.largest)} at most, ${mib(journal.end)} at the end; ${run.compactions.seen} compactions, ${ms(journal.lateMs)} after one was due at most (bound ${ms(COMPACTION_LATE_MS)}); ${[...verdict.records.values()].reduce((sum, n) => sum + n, 0)} records of evidence`),
    ...(run.remote ? [row('answers lost', `${dropped.payments} of payments, ${dropped.others} of other calls`)] : []),
    row('excused', `${[...verdict.excuses.values()].reduce((sum, n) => sum + n, 0)} calls (bound ${(100 * excused).toFixed(0)} in a hundred)`),
    ...[...verdict.excuses].map(([name, n]) => row(`  ${name}`, String(n).padStart(8))),
    row('the machine', `${starved ? 'had too little for this rate' : 'had enough'}: a copy had no time for anything new for ${(100 * share).toFixed(1)} in a hundred of the run, and for up to ${ms(still.copy)}; a tool server for up to ${ms(still.tool)}; the test was up to ${ms(run.behindMs)} late in sending`),
  ];

  // ── What it has to have met ──
  const needed: (readonly [string, boolean])[] = [[`${run.compactions.wanted} compactions`, run.compactions.seen >= run.compactions.wanted]];
  const ANSWERED: readonly string[] = ['done', 'tool error', 'unknown', 'failed'];
  const half = (what: string, of: readonly Call[]): void => void needed.push([`${what}: fewer than half got an answer from the tool`, of.length > 0 && of.filter(({ told }) => ANSWERED.includes(told)).length * 2 >= of.length]);
  const normal = calls.filter(({ expect }) => expect === 'run' || expect === 'any');
  for (let copy = 0; copy < run.copies; copy += 1) half(`calls through copy ${copy + 1}`, normal.filter(({ ref }) => Number(ref.slice(1)) % run.copies === copy));
  for (const tool of ['look_up', 'report', 'flaky', 'pay', 'stuck']) half(`calls of ${tool}`, normal.filter((call) => call.tool === tool));
  half('held calls that were approved', calls.filter(({ tool, approver }) => tool === 'refund' && approver === 'approve'));
  needed.push(
    ['a tool that failed', calls.some(({ told }) => told === 'tool error')],
    ['a held call that was denied', calls.some(({ told }) => told === 'denied')],
    [`plans for the payments: more than ${starved ? 'half' : 'a tenth'} were left out`, run.leftOut <= calls.filter(({ expect }) => expect === 'any').length * (starved ? 1 : 0.1)],
    ...['plan.over_limits', 'plan.over_limits, by the count', 'plan.required', 'args.out_of_range', 'role.not_visible'].map((rule) => [`a call refused by ${rule}`, (verdict.refusals.get(rule) ?? 0) > 0] as const),
    ...(run.remote ? ([['a payment whose answer was lost', dropped.payments > 0], ['another call whose answer was lost', dropped.others > 0]] as const) : []),
  );
  return { rate: run.rate, verdict, missing: needed.filter(([, ok]) => !ok).map(([what]) => what), table, folder: root };
}

/** The verdict as a public log may show it: names, counts and decision IDs, and nothing about the calls behind them. */
export function verdictLines({ verdict, missing }: BusyResult, details: boolean): string[] {
  const lines = verdict.faults.flatMap(({ name, decisions, details: more }) => {
    const ids = decisions.filter((id) => id !== undefined);
    const shown = ids.slice(0, 10).join(', ');
    return [`FAULT  ${name}: ${decisions.length} (${FAULTS[name]})`, ...(ids.length === 0 ? [] : [`       ${shown}${ids.length > 10 ? ` and ${ids.length - 10} more` : ''}`]), ...(details ? more.slice(0, 10).map((text) => `       ${text}`) : [])];
  });
  return [...lines, ...missing.map((what) => `MISSING  ${what}`)];
}

/** Removes a run's folder, or says where it is: after a fault it is the proof. */
export function keepOrRemove({ folder }: BusyResult, keep: boolean): string[] {
  if (keep) return [`what this run left is in ${folder}: the journal and the evidence, each copy's errors, the tool server's list and what each caller was told`];
  if (existsSync(folder)) rmSync(folder, { recursive: true, force: true });
  return [];
}
