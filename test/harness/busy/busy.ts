/**
 * One run of the busy test: start the copies, find the rate the machine carries (or take one), send calls at it with
 * bursts at twice it, stop, and hand the three accounts to the judge.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { SIZE_TRIGGER } from '../../../src/journal/compaction.js';
import { readArrivals, readEvidence, readJournal } from './accounts.js';
import { deploy } from './deployment.js';
import type { Link, WireFault } from './deployment.js';
import { FAULTS, judge } from './judge.js';
import type { Arrival, Recorded, Usage, Verdict } from './judge.js';
import { Load, noTimeFor } from './load.js';
import type { Call, Stage, Told } from './load.js';

const MiB = 1024 * 1024;
/** The plan's bound on a copy's growth after the warm-up. */
const MEMORY_BOUND = 256 * MiB;
/** About what one call leaves on the disk, without its text; each byte of text is on it twice. */
export const BYTES_A_CALL = 3_000;
/**
 * The soak test's bound on the journal's file (`journal-soak.ts`): the larger of the size that starts a compaction and
 * twice what a compaction keeps, and room for what is written until it has run. Two things differ here. What is kept
 * grows with the held calls and the plans, which MCPack keeps for a day: up to 8 KiB each, beside the soak's 2 MiB. And
 * the room is what two looks of the compaction duty (every 5 s, so 10 s) write at the run's burst rate: the file passes
 * the size that starts a compaction up to one look before it is seen, and the compaction then runs beside the load. A
 * fixed room is too little on a fast machine, where a bound can be passed though compaction works.
 */
const journalBound = (kept: number, burst: number, note: number): number =>
  Math.max(SIZE_TRIGGER.atBytes, SIZE_TRIGGER.snapshotFactor * (2 * MiB + kept * 8 * 1024)) + Math.max(32 * MiB, 10 * burst * (BYTES_A_CALL + 2 * note));

/** What the self-test changes (`plant.ts`): `plant` goes to the tool server and the copies, the rest is done here. */
export interface Planted {
  readonly plant?: string;
  readonly wire?: WireFault;
  readonly leak?: true;
  readonly spoilEvidence?: (folder: string) => void;
  readonly arrivals?: (arrivals: Iterable<Arrival>, calls: readonly Call[]) => Iterable<Arrival>;
  readonly records?: (records: AsyncIterable<Recorded>) => AsyncIterable<Recorded>;
  readonly usage?: (plans: Map<string, Usage>) => void;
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
  readonly keep?: boolean;
  readonly planted?: Planted;
  readonly say: (line: string) => void;
}
export interface BusyResult {
  readonly rate: number;
  readonly verdict: Verdict;
  /** What the run was to test and did not meet, so that a quiet run never passes. */
  readonly missing: readonly string[];
  readonly table: readonly string[];
  readonly calls: readonly Call[];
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

export async function runBusy(options: BusyOptions): Promise<BusyResult> {
  const { say, planted = {} } = options;
  const root = mkdtempSync(join(tmpdir(), 'mcpack-busy-'));
  const deployment = await deploy(root, options.link, { copies: options.copies, ...(planted.plant === undefined ? {} : { plant: planted.plant }), ...(planted.wire === undefined ? {} : { wire: planted.wire }) });
  const load = new Load(deployment.callers, deployment.approver, options.note);
  const { load: wanted } = options;
  let rate: number;
  let stage: Stage | undefined;
  let started = 0;
  try {
    if ('rate' in wanted) {
      rate = wanted.rate;
      started = performance.now();
      if (planted.leak === true) setTimeout(() => deployment.leak(), wanted.seconds * 600).unref();
      // Ten seconds of every minute at twice the rate; in a short run, a sixth of it.
      const period = Math.min(60, wanted.seconds);
      stage = await load.send(wanted.seconds, (second) => (second % period >= (period * 5) / 6 ? 2 * rate : rate));
    } else {
      rate = await findRate(load, wanted.holdSeconds, wanted.most, say);
    }
    await load.settle();
  } finally {
    await deployment.stop();
  }

  // ── The accounts ──
  planted.spoilEvidence?.(deployment.folders.evidence);
  let dropped = { payments: 0, others: 0 };
  for (const { tool, will } of readArrivals(deployment.folders.arrived)) if (will === 'drop') dropped = tool === 'pay' ? { ...dropped, payments: dropped.payments + 1 } : { ...dropped, others: dropped.others + 1 };
  const journal = await readJournal(deployment.folders.journal);
  const evidence = readEvidence(deployment.folders.evidence, journal.setting, journal.evidenceEnd);
  planted.usage?.(journal.usage.plans);
  // The warm-up is the first fifth of the run, and two minutes at least where that leaves more than half: a copy's memory
  // levels off after about 100,000 calls. What it used at the end of the warm-up is where its growth starts.
  const warm = started + ('rate' in wanted ? 1_000 * Math.max(wanted.seconds * 0.2, Math.min(120, wanted.seconds * 0.4)) : 0);
  let grewBy = 0;
  for (let copy = 0; copy < options.copies; copy += 1) {
    const samples = deployment.memory.filter((sample) => sample.copy === copy);
    const before = samples.filter(({ at: when }) => when <= warm).at(-1)?.rss ?? samples[0]?.rss ?? 0;
    grewBy = Math.max(grewBy, ...samples.filter(({ at: when }) => when > warm).map(({ rss }) => rss - before));
  }
  const largest = Math.max(...deployment.journal.map(({ size }) => size));
  const kept = load.calls.filter(({ tool }) => tool === 'refund').length + load.plans.length;
  const verdict = await judge({
    calls: load.calls,
    plans: load.plans,
    arrivals: planted.arrivals?.(readArrivals(deployment.folders.arrived), load.calls) ?? readArrivals(deployment.folders.arrived),
    records: planted.records?.(evidence.records) ?? evidence.records,
    chain: () => (journal.damage === undefined ? evidence.chain() : `the journal is damaged: ${journal.damage}`),
    usage: journal.usage,
    // While the rate is looked for, the gate gets more than it can take, and no bound is promised for that.
    memory: { grewBy, bound: stage === undefined ? Infinity : MEMORY_BOUND },
    journal: { largest, bound: stage === undefined ? Infinity : journalBound(kept, 2 * rate, options.note) },
  });

  // ── What a person reads ──
  const byKind = new Map<string, number[]>();
  for (const call of load.calls) {
    const kind = call.told === 'refused' ? (noTimeFor(call) ? 'refused: no time' : 'refused by the rules') : call.tool === 'refund' ? `held, then ${call.told}` : call.told;
    const list = byKind.get(kind);
    if (list === undefined) byKind.set(kind, [call.ms]);
    else list.push(call.ms);
  }
  const row = (name: string, value: string): string => `  ${name.padEnd(26)} ${value}`;
  const table = [
    row('rate', 'rate' in wanted ? `${rate} calls a second for ${wanted.seconds} s, with bursts at ${2 * rate}` : `${rate} calls a second is what this machine carries`),
    row('calls', `${load.calls.length}, over ${options.copies} copies`),
    row('answers', 'how many, the middle one, the slowest in a hundred, the slowest'),
    ...[...byKind].sort(([, a], [, b]) => b.length - a.length).map(([kind, times]) => {
      const sorted = Float64Array.from(times).sort();
      return row(`  ${kind}`, `${String(times.length).padStart(8)}  ${ms(at(sorted as never, 0.5)).padStart(8)}  ${ms(at(sorted as never, 0.99)).padStart(8)}  ${ms(at(sorted as never, 1)).padStart(8)}`);
    }),
    row('approver', `${load.decisions.length} decisions, the slowest ${ms(Math.max(0, ...load.decisions))}; ${load.plans.length} plans, ${load.plansRefused} refused`),
    row('memory', `${mib(Math.max(...deployment.memory.map(({ rss }) => rss)))} at most in one copy; ${stage === undefined ? 'not judged here' : `${mib(grewBy)} more than after the warm-up (bound ${mib(MEMORY_BOUND)})`}`),
    row('journal', `${mib(largest)} at most (${stage === undefined ? 'not judged here' : `bound ${mib(journalBound(kept, 2 * rate, options.note))}`}); ${deployment.compactions()} compactions; ${[...verdict.records.values()].reduce((sum, n) => sum + n, 0)} records of evidence`),
    row('charged, not run', `${verdict.chargedUnrun} (recorded too late, or given up before they were sent)`),
    ...(deployment.drops ? [row('answers lost', `${dropped.payments} of payments, ${dropped.others} of other calls`)] : []),
    row('refusals without a record', `${verdict.unrecordedRefusals}`),
    ...(stage !== undefined && stage.behindMs > 250 ? [row('the test itself', `was up to ${ms(stage.behindMs)} late in sending`)] : []),
  ];

  const seen = (told: Told, tool?: string): boolean => load.calls.some((call) => call.told === told && (tool === undefined || call.tool === tool));
  const needed: readonly (readonly [string, boolean])[] = [
    [`${options.compactions} compactions`, deployment.compactions() >= options.compactions],
    ['a fast call that ran', seen('done', 'look_up')],
    ['a slow call that ran', seen('done', 'report')],
    ['a tool that failed', seen('tool error')],
    ['a tool that answered too late', seen('unknown', 'stuck')],
    ['a call under a plan', seen('done', 'pay')],
    ['a refusal', seen('refused')],
    ['a held call that was approved and ran', seen('done', 'refund')],
    ['a held call that was denied', seen('denied', 'refund')],
    ...(deployment.drops ? ([['a payment whose answer was lost', dropped.payments > 0], ['another call whose answer was lost', dropped.others > 0]] as const) : []),
  ];
  if (options.keep !== true) rmSync(root, { recursive: true, force: true });
  else writeFileSync(join(root, 'told.json'), JSON.stringify({ calls: load.calls, plans: load.plans, memory: deployment.memory, journal: deployment.journal, started }), { mode: 0o600 });
  return { rate, verdict, missing: needed.filter(([, ok]) => !ok).map(([what]) => what), table, calls: load.calls, folder: root };
}

/** The verdict as a public log may show it: names, counts and decision IDs, and nothing about the calls behind them. */
export function verdictLines({ verdict, missing }: BusyResult, details: boolean): string[] {
  const lines = verdict.faults.flatMap(({ name, decisions, details: more }) => {
    const ids = decisions.filter((id) => id !== undefined);
    const shown = ids.slice(0, 10).join(', ');
    return [`FAULT  ${name}: ${decisions.length} (${FAULTS[name]})`, ...(ids.length === 0 ? [] : [`       ${shown}${ids.length > 10 ? ` and ${ids.length - 10} more` : ''}`]), ...(details ? more.slice(0, 10).map((text) => `       ${text}`) : [])];
  });
  return [...lines, ...missing.map((what) => `MISSING  the run had no sign of ${what}`)];
}
