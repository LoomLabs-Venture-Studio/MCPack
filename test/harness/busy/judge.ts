/**
 * The busy test's judge. It compares three accounts that don't know of each other: what the callers were told
 * (`load.ts`), the tool server's own list of what arrived (`tool-server.mjs`), and the gate's evidence, with the usage
 * in its journal. A disagreement is a {@link Fault} with a name of its own; `plant.ts` makes each of them once and
 * checks that it is found under its name.
 *
 * It reads values only, so a run over another transport is judged by the same code.
 */
import { CAPS, PLAN_MEASURE } from './rules.js';
import { DID_NOT_RUN, RAN } from './load.js';
import type { Call, Plan } from './load.js';

/** What can be wrong, each with what it means. The first ones are about single calls, the last ones about the run. */
export const FAULTS = {
  'arrived twice': 'the tool server got one call more than once',
  'arrived without a record': 'the tool server got a call that no record says was let through',
  'arrived against the rules': 'the tool server got a call that the rules refuse, or more calls than a plan allows',
  'lost': 'the records or the answer say that the call ran, and the tool server never got it',
  'no final record': 'a call was let through, and no record says how it ended',
  'told otherwise': 'the caller was told something else than what happened',
  'lost answer taken as known': 'the answer to a call was lost on the way, and the caller or a record says what it was',
  'no answer': 'a caller had no answer 5 s after its limit',
  'wrong usage': "what a plan or a cap has counted isn't what the tool server got",
  'broken chain': 'the evidence chain does not verify, or ends before the journal does',
  'memory growth': 'a copy grew by more than its bound after the warm-up',
  'journal too large': "the journal's file passed its bound",
} as const;
export type FaultName = keyof typeof FAULTS;

/** One call as the tool server wrote it down. */
export interface Arrival {
  readonly ref: string;
  readonly tool: string;
  readonly amount: number;
  /** `drop`: the server got the call, and its answer never left. */
  readonly will: 'ok' | 'error' | 'late' | 'drop';
}
/** What the judge reads of an evidence record. */
export interface Recorded {
  readonly phase: string;
  readonly decisionId: string;
  readonly rulesFired?: readonly string[];
  readonly outcome?: string;
  readonly args?: unknown;
}
/** Calls and cents. */
export interface Usage {
  readonly calls: number;
  readonly measure: number;
}
export interface Accounts {
  readonly calls: readonly Call[];
  readonly plans: readonly Plan[];
  readonly arrivals: Iterable<Arrival>;
  readonly records: AsyncIterable<Recorded>;
  /** Asked once `records` has been read to its end: what is wrong with the chain, if anything. */
  readonly chain: () => string | undefined;
  /** What the journal has counted at the end: for each plan by its goal, for each cap by its rule's ID. */
  readonly usage: { readonly plans: ReadonlyMap<string, Usage>; readonly caps: ReadonlyMap<string, Usage> };
  readonly memory: { readonly grewBy: number; readonly bound: number };
  readonly journal: { readonly largest: number; readonly bound: number };
}

export interface Fault {
  readonly name: FaultName;
  /** The decision IDs of the calls it is about, where they have one. */
  readonly decisions: readonly (string | undefined)[];
  /** The calls' own names or a figure: for whoever runs the test, never for a public log. */
  readonly details: readonly string[];
}
export interface Verdict {
  readonly faults: readonly Fault[];
  /** How many records of each kind, by phase and first rule. */
  readonly records: ReadonlyMap<string, number>;
  /** Calls that stay charged and never reached the tool: recorded too late, or given up before they were sent. */
  readonly chargedUnrun: number;
  /** Refusals whose decision ID no record carries: the gate had no time or no room to write one. */
  readonly unrecordedRefusals: number;
}

/**
 * How the records say that a call ended, and what that means for its usage (docs/evidence-rules.md, `quota.*`):
 * - `ran`: the tool answered;
 * - `may have run`: no answer, from a tool with side effects; it stays charged, whether or not the tool got it;
 * - `given back`: no answer, from a tool without; its usage is released, whether or not the tool got it;
 * - `not sent`: it never left the gate, and its usage is released;
 * - `too late`: its first record reached the disk too late, so it wasn't sent; it stays charged (docs/journal.md).
 */
type End = 'ran' | 'may have run' | 'given back' | 'not sent' | 'too late';

interface Traced {
  arrived: number;
  arrival?: Arrival;
  decision?: string;
  /** A record says that it may run. */
  passed?: true;
  end?: End;
}

function endOf(phase: string, outcome: string | undefined, rules: readonly string[]): End {
  if (rules.includes('call.not_sent') || rules.includes('quota.failed_not_sent')) return 'not sent';
  if (rules.includes('journal.durable_timeout')) return 'too late';
  if (phase === 'uncertain') return 'may have run';
  return outcome === 'allow' || rules[0] === 'quota.failed' ? 'ran' : 'given back';
}
const refOf = (args: unknown): string | undefined => {
  const ref = typeof args === 'object' && args !== null ? (args as { ref?: unknown }).ref : undefined;
  return typeof ref === 'string' ? ref : undefined;
};

export async function judge(accounts: Accounts): Promise<Verdict> {
  const found = new Map<FaultName, { decisions: (string | undefined)[]; details: string[] }>();
  const fault = (name: FaultName, decision: string | undefined, detail: string): void => {
    const { decisions, details } = found.get(name) ?? { decisions: [], details: [] };
    decisions.push(decision);
    details.push(detail);
    found.set(name, { decisions, details });
  };

  // ── The evidence ──
  const traced = new Map<string, Traced>();
  const trace = (ref: string): Traced => {
    let one = traced.get(ref);
    if (one === undefined) traced.set(ref, (one = { arrived: 0 }));
    return one;
  };
  const refs = new Map<string, string>();
  const refused = new Set<string>();
  const records = new Map<string, number>();
  for await (const { phase, decisionId, rulesFired = [], outcome, args } of accounts.records) {
    const kind = `${phase}${rulesFired.length === 0 ? '' : ` ${rulesFired[0]}`}`;
    records.set(kind, (records.get(kind) ?? 0) + 1);
    if (phase === 'authorized') {
      const ref = refOf(args) ?? `(record ${decisionId})`;
      refs.set(decisionId, ref);
      Object.assign(trace(ref), { passed: true, decision: decisionId });
    } else if (phase === 'completed' || phase === 'uncertain') {
      // A run on approval ends in a record named after the one that let it through: `<decision>.completed`.
      const ref = refs.get(decisionId.split('.')[0]!);
      if (ref === undefined) continue;
      trace(ref).end = endOf(phase, outcome, rulesFired);
    } else if (phase === 'denied' || phase === 'held') {
      refused.add(decisionId);
    }
  }
  const broken = accounts.chain();
  if (broken !== undefined) fault('broken chain', undefined, broken);

  // ── The tool server's list ──
  for (const arrival of accounts.arrivals) {
    const one = trace(arrival.ref);
    one.arrived += 1;
    one.arrival = arrival;
  }

  // ── Each call, as the three saw it ──
  const byPlan = new Map<string, { calls: number; measure: number }>();
  const byCap = new Map<string, { calls: number; measure: number }>(Object.values(CAPS).map(({ id }) => [id, { calls: 0, measure: 0 }]));
  const told = new Map(accounts.calls.map((call) => [call.ref, call]));
  let [chargedUnrun, unrecordedRefusals] = [0, 0];
  for (const [ref, one] of traced) {
    const call = told.get(ref);
    const id = one.decision ?? call?.decision;
    if (one.arrived > 1) fault('arrived twice', id, `${ref} ${one.arrived} times`);
    if (one.arrived > 0 && one.passed === undefined) fault('arrived without a record', id, ref);
    if (one.arrived > 0 && (call === undefined || call.expect === 'refuse' || (call.expect === 'hold' && call.approver === 'deny'))) fault('arrived against the rules', id, ref);
    if (one.arrived === 0 && (one.end === 'ran' || (call !== undefined && RAN.has(call.told)))) fault('lost', id, ref);
    if (one.passed === true && one.end === undefined) fault('no final record', id, ref);
    // Nobody can know what became of it: not done, not refused, and it did leave the gate.
    if (one.arrival?.will === 'drop' && (one.end === 'ran' || one.end === 'not sent' || (call !== undefined && RAN.has(call.told)))) fault('lost answer taken as known', id, `${ref} ${call?.told} ${one.end}`);
    // What was charged: every call that arrived, but for one of a tool without side effects that failed or was given up.
    const unrun = one.arrived === 0 && (one.end === 'too late' || one.end === 'may have run');
    const tool = one.arrival?.tool ?? call?.tool;
    const amount = one.arrival?.amount ?? call?.amount ?? 0;
    const charged = one.arrival === undefined ? unrun : !(tool === 'flaky' && (one.arrival.will !== 'ok' || one.end === 'given back'));
    if (!charged) continue;
    if (unrun) chargedUnrun += 1;
    const times = Math.max(1, one.arrived);
    const sums = [...Object.values(CAPS).filter(({ tools }) => (tools as readonly string[]).includes(tool!)).map(({ id: cap }) => byCap.get(cap)!)];
    if (call?.plan !== undefined) sums.push(byPlan.get(call.plan) ?? byPlan.set(call.plan, { calls: 0, measure: 0 }).get(call.plan)!);
    for (const sum of sums) {
      sum.calls += times;
      sum.measure += times * amount;
    }
  }
  for (const call of accounts.calls) {
    const one = traced.get(call.ref);
    const id = call.decision ?? one?.decision;
    if (call.late) fault('no answer', id, `${call.ref} ${call.tool}`);
    const ran = (one?.arrived ?? 0) > 0;
    if (call.told === 'strange' || (ran && DID_NOT_RUN.has(call.told)) || (RAN.has(call.told) && one?.passed !== true)) fault('told otherwise', one?.decision ?? id, `${call.ref} ${call.told} ${call.odd ?? ''}`);
    if (!ran && RAN.has(call.told) && one === undefined) fault('lost', id, call.ref);
    if (call.told === 'refused' && call.decision !== undefined && !refused.has(call.decision)) unrecordedRefusals += 1;
  }

  // ── Usage ──
  const same = (what: string, counted: Usage | undefined, got: Usage | undefined, measured: boolean): void => {
    const [a, b] = [counted ?? { calls: 0, measure: 0 }, got ?? { calls: 0, measure: 0 }];
    if (a.calls !== b.calls || (measured && a.measure !== b.measure)) fault('wrong usage', undefined, `${what}: counted ${a.calls} calls and ${a.measure}, got ${b.calls} and ${b.measure}`);
  };
  for (const plan of accounts.plans) {
    const got = byPlan.get(plan.goal);
    same(plan.goal, accounts.usage.plans.get(plan.goal), got, true);
    if (got !== undefined && (got.calls > plan.calls || got.measure > PLAN_MEASURE)) fault('arrived against the rules', undefined, `${plan.goal}: ${got.calls} calls of ${plan.calls}`);
  }
  for (const { id } of Object.values(CAPS)) same(id, accounts.usage.caps.get(id), byCap.get(id), id === CAPS.money.id);

  // ── The bounds ──
  const mib = (bytes: number): string => `${(bytes / 1_048_576).toFixed(1)} MiB`;
  if (accounts.memory.grewBy > accounts.memory.bound) fault('memory growth', undefined, mib(accounts.memory.grewBy));
  if (accounts.journal.largest > accounts.journal.bound) fault('journal too large', undefined, mib(accounts.journal.largest));
  return { faults: [...found].map(([name, { decisions, details }]) => ({ name, decisions, details })), records, chargedUnrun, unrecordedRefusals };
}
