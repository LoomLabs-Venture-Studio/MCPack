/**
 * The busy test's judge. It compares three accounts that don't know of each other: what the callers were told
 * (`load.ts`), the tool server's own list of what arrived (`tool-server.mjs`), and the gate's evidence, with the usage
 * in its journal. A disagreement is a {@link Fault} with a name of its own; `plant.ts` makes each of them and checks
 * that it is found under its name.
 *
 * A gate that gets too little time may refuse a call, or not know what became of one, and docs/journal.md says when. So
 * there are excuses ({@link EXCUSES}), and none is taken on the gate's word: each needs a sign from outside the gate that
 * it was so, such as how long the caller waited. Each is counted and printed, and together they have a bound.
 *
 * It reads values only, so a run over another transport is judged by the same code.
 */
import { ANSWER_GRACE_MS, CAPS, DURABLE_WAIT_MS, PLAN_MEASURE, TOOL_LIMIT_MS } from './rules.js';
import { DID_NOT_RUN, RAN } from './load.js';
import type { Call, Plan, Told } from './load.js';

/** What can be wrong, each with what it means. The first ones are about single calls, the last ones about the run. */
export const FAULTS = {
  'arrived twice': 'the tool server got one call more than once',
  'arrived without a record': 'the tool server got a call that no record says was let through',
  'arrived without an approval': 'the tool server got a held call, and no record says that this call was held and approved',
  'arrived against the rules': 'the tool server got a call that the rules refuse, or more calls than a plan allows',
  'arrived changed': 'the tool server got another tool, amount or text than the caller sent',
  'lost': 'a call was let through or said to have run, the tool server never got it, and nothing explains that',
  'no final record': 'a call was let through, and no record says how it ended',
  'recorded otherwise': 'the record of how a call ended says something else than the caller was told, or than what arrived',
  'answered without a record': 'a caller was told that its call was refused, held or let through, and no record says so',
  'told otherwise': 'the caller was told something else than what happened',
  'lost answer taken as known': 'the answer to a call was lost on the way, and the caller or a record says what it was',
  'unknown without cause': 'a caller was told that the outcome is not known, or that its call failed, and the tool had answered in time',
  'refused without cause': 'a call was refused that the rules let run, for a reason that is not so or that is none',
  'hold left open': 'a held call had no end when the run ended',
  'no answer': 'a caller had no answer 5 s after its limit',
  'wrong usage': "what a plan or a cap has counted isn't what the tool server got",
  'too many excuses': 'more calls than the bound were refused or not known for lack of time or room',
  'broken chain': 'the evidence chain does not verify, or ends before the journal does',
  'memory growth': 'a copy keeps more memory than its bound allows',
  'journal not compacted': 'a due compaction took longer than its bound, or the journal ended larger than what it keeps explains',
} as const;
export type FaultName = keyof typeof FAULTS;

/** What the gate may do for lack of time or room, and what has to show that it was so. */
export const EXCUSES = {
  'refused for lack of time or room': 'its record names the cause; where that is time, the caller waited for it',
  'recorded too late to be sent': 'the caller, or the approver, waited as long as a record may take',
  'given up before it was sent': "it waited its tool's whole limit; and its copy had no time for anything new for half of that, or the remote server saw a connection close that brought nothing",
  'never reached the remote server': 'the remote server saw a connection close that brought nothing',
  'answered after its limit': "it waited its tool's whole limit, and the tool server got it",
  'ran, and its answer held back': 'the caller waited as long as a record may take',
  'neither held nor refused': 'the caller waited as long as a record may take',
  'left without an answer': 'its copy had no time for anything new for the 5 s that a caller waits past its limit',
} as const;
export type Excuse = keyof typeof EXCUSES;

/** One call as the tool server wrote it down. */
export interface Arrival {
  readonly ref: string;
  readonly tool: string;
  readonly amount: number;
  readonly digest: string;
  /** `drop`: the server got the call, and its answer never left. */
  readonly will: 'ok' | 'error' | 'late' | 'drop';
}
/** What the judge reads of an evidence record. */
export interface Recorded {
  readonly phase: string;
  readonly decisionId: string;
  readonly holdId?: string | null;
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
  readonly records: Iterable<Recorded> | AsyncIterable<Recorded>;
  /** Asked once `records` has been read to its end: what is wrong with the chain, if anything. */
  readonly chain: () => string | undefined;
  /** What the journal has counted at the end: for each plan by its goal, for each cap by its rule's ID. */
  readonly usage: { readonly plans: ReadonlyMap<string, Usage>; readonly caps: ReadonlyMap<string, Usage> };
  /** How many copies there are (call n goes to copy n modulo that), and when each had no time for anything new (`watchStalls`). */
  readonly copies: number;
  readonly stalls: readonly { readonly copy: number; readonly from: number; readonly to: number }[];
  /** When a remote tool server saw a connection close that had brought no whole call, in order. Each explains one call at most. */
  readonly unused: readonly number[];
  /** The share of the calls that may be excused. */
  readonly excused: number;
  /** What is over its bound, in words for `--details`, if anything is. */
  readonly memory: string | undefined;
  readonly journal: string | undefined;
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
  readonly excuses: ReadonlyMap<Excuse, number>;
  /** How many calls the rules had to refuse, and did, by rule. */
  readonly refusals: ReadonlyMap<string, number>;
}

/**
 * How the records say that a call ended, and what that means for its usage (docs/evidence-rules.md, `quota.*`):
 * - `ran`: the tool answered;
 * - `may have run`: no answer, from a tool with side effects; it stays charged, whether or not the tool got it;
 * - `given back`: no answer, from a tool without; its usage is released, whether or not the tool got it;
 * - `not sent`: it never left the gate, and its usage is released;
 * - `too late`: its first record reached the disk too late, so it wasn't sent; it stays charged (docs/journal.md).
 */
interface End {
  readonly kind: 'ran' | 'may have run' | 'given back' | 'not sent' | 'too late';
  /** The tool's answer was an error. */
  readonly failed: boolean;
  /** No answer came within the tool's limit. */
  readonly timeout: boolean;
  /** It wasn't sent because a record took too long. */
  readonly slow: boolean;
}
function endOf(phase: string, outcome: string | undefined, rules: readonly string[]): End {
  const [slow, failed] = [rules.includes('journal.durable_timeout'), rules[0] === 'quota.failed'];
  const timeout = rules.some((rule) => ['quota.uncertain_timeout', 'quota.failed_timeout', 'hold.handler_timeout'].includes(rule));
  const kind = rules.includes('call.not_sent') ? 'not sent' : slow ? 'too late' : phase === 'uncertain' ? 'may have run' : outcome === 'allow' || failed ? 'ran' : 'given back';
  return { kind, failed, timeout, slow };
}
/** What a caller may be told of a call that ended so. A held call that the caller was never told of may end in any way. */
const TELLS: Readonly<Record<End['kind'], readonly Told[]>> = {
  ran: ['done', 'tool error', 'withheld', 'unavailable'],
  'may have run': ['unknown', 'unavailable'],
  'given back': ['failed'],
  'not sent': ['not run', 'unavailable'],
  'too late': ['refused'],
};

interface Traced {
  arrived: number;
  arrival?: Arrival;
  decision?: string;
  /** A record says that it may run, and that it is the run of this hold. */
  passed?: true;
  hold?: string;
  end?: End;
  /** It was said that it may have run, before its answer came after all. */
  late?: true;
}

/** Refusals for lack of room, or for the place in a queue: the caller has no way to see that it was so. */
const NO_ROOM: readonly string[] = ['evidence.buffer_full', 'journal.disk_low'];
const CROWDED: Readonly<Record<string, readonly string[]>> = {
  pay: ['quota.contention', 'quota.queue_full'],
  flaky: ['quota.contention', 'quota.queue_full'],
  stuck: ['quota.contention', 'quota.queue_full'],
  refund: ['quota.contention', 'quota.queue_full', 'hold.store_contention', 'hold.pending_hold_limit', 'hold.rate_limit'],
};
const refOf = (args: unknown): string | undefined => {
  const ref = typeof args === 'object' && args !== null ? (args as { ref?: unknown }).ref : undefined;
  return typeof ref === 'string' ? ref : undefined;
};
/** How much later than the caller a remote server may see that a connection was given up. */
const UNUSED_MS = 5_000;
/** A timer may fire a moment early by another clock. */
const EARLY_MS = 5;

export async function judge(accounts: Accounts): Promise<Verdict> {
  const found = new Map<FaultName, { decisions: (string | undefined)[]; details: string[] }>();
  const fault = (name: FaultName, decision: string | undefined, detail: string): void => {
    const { decisions, details } = found.get(name) ?? { decisions: [], details: [] };
    decisions.push(decision);
    details.push(detail);
    found.set(name, { decisions, details });
  };
  const excuses = new Map<Excuse, number>();
  const excuse = (name: Excuse): void => void excuses.set(name, (excuses.get(name) ?? 0) + 1);

  // ── The evidence ──
  const traced = new Map<string, Traced>();
  const trace = (ref: string): Traced => {
    let one = traced.get(ref);
    if (one === undefined) traced.set(ref, (one = { arrived: 0 }));
    return one;
  };
  const refs = new Map<string, string>();
  const denied = new Map<string, string>();
  /** The call that each hold is for. */
  const held = new Map<string, string | undefined>();
  const decided = new Map<string, 'approve' | 'deny'>();
  const records = new Map<string, number>();
  for await (const { phase, decisionId, holdId, rulesFired = [], outcome, args } of accounts.records) {
    const kind = `${phase}${rulesFired.length === 0 ? '' : ` ${rulesFired[0]}`}`;
    records.set(kind, (records.get(kind) ?? 0) + 1);
    if (phase === 'authorized') {
      const ref = refOf(args) ?? `(record ${decisionId})`;
      refs.set(decisionId, ref);
      const one = trace(ref);
      if (one.passed === true) fault('recorded otherwise', decisionId, `${ref} let through twice`);
      Object.assign(one, { passed: true, decision: decisionId, ...(rulesFired[0] === 'hold.run' && typeof holdId === 'string' ? { hold: holdId } : {}) });
    } else if (phase === 'completed' || phase === 'uncertain') {
      // A run on approval ends in a record named after the one that let it through: `<decision>.completed`.
      const ref = refs.get(decisionId.split('.')[0]!);
      if (ref === undefined) continue;
      const [one, end] = [trace(ref), endOf(phase, outcome, rulesFired)];
      if (one.end !== undefined && !(one.end.kind === 'may have run' && end.kind === 'ran')) fault('recorded otherwise', one.decision, `${ref} ended twice: ${one.end.kind}, then ${end.kind}`);
      if (one.end !== undefined) one.late = true;
      one.end = end;
    } else if (phase === 'denied') {
      denied.set(decisionId, rulesFired[0] ?? '');
    } else if (phase === 'held' && typeof holdId === 'string') {
      held.set(holdId, refOf(args));
    } else if (phase === 'approval' && typeof holdId === 'string' && /^approval\.(approved|denied)$/.test(rulesFired[0] ?? '')) {
      decided.set(holdId, rulesFired[0] === 'approval.approved' ? 'approve' : 'deny');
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

  // ── What arrived, and what was charged for it ──
  const byPlan = new Map<string, { calls: number; measure: number }>();
  const byCap = new Map<string, { calls: number; measure: number }>(Object.values(CAPS).map(({ id }) => [id, { calls: 0, measure: 0 }]));
  const released = new Map<string, number>();
  const told = new Map(accounts.calls.map((call) => [call.ref, call]));
  for (const [ref, one] of traced) {
    const call = told.get(ref);
    const id = one.decision ?? call?.decision;
    const { arrival, end } = one;
    if (arrival !== undefined) {
      if (one.arrived > 1) fault('arrived twice', id, `${ref} ${one.arrived} times`);
      if (one.passed === undefined) fault('arrived without a record', id, ref);
      else if (call?.tool === 'refund' && (one.hold === undefined || held.get(one.hold) !== ref || decided.get(one.hold) !== 'approve')) fault('arrived without an approval', id, ref);
      if (call === undefined || call.expect === 'refuse' || (call.expect === 'hold' && call.approver === 'deny')) fault('arrived against the rules', id, ref);
      if (call !== undefined && arrival.digest !== call.digest) fault('arrived changed', id, `${ref} ${call.tool} ${call.amount}, arrived as ${arrival.tool} ${arrival.amount}`);
    }
    // What was charged: every call that arrived, but for one of a tool without side effects that failed or was given up.
    const unrun = arrival === undefined && (end?.kind === 'too late' || end?.kind === 'may have run');
    const tool = arrival?.tool ?? call?.tool;
    const amount = arrival?.amount ?? call?.amount ?? 0;
    const charged = arrival === undefined ? unrun : !(tool === 'flaky' && (arrival.will !== 'ok' || end?.kind === 'given back'));
    if (!charged) {
      if (call?.plan !== undefined) released.set(call.plan, (released.get(call.plan) ?? 0) + 1);
      continue;
    }
    const times = Math.max(1, one.arrived);
    const sums = [...Object.values(CAPS).filter(({ tools }) => (tools as readonly string[]).includes(tool!)).map(({ id: cap }) => byCap.get(cap)!)];
    if (call?.plan !== undefined) sums.push(byPlan.get(call.plan) ?? byPlan.set(call.plan, { calls: 0, measure: 0 }).get(call.plan)!);
    for (const sum of sums) {
      sum.calls += times;
      sum.measure += times * amount;
    }
  }

  // ── What each caller was told ──
  const refusals = new Map<string, number>();
  const overLimits = new Map<string, string[]>();
  let hidden = 0;
  /** What a record may take, and what a tool may take: did somebody wait for it? */
  const waitedForRecord = (call: Call): boolean => Math.max(call.took, call.decideMs ?? 0) >= DURABLE_WAIT_MS - EARLY_MS;
  const waitedForTool = (call: Call): boolean => (call.tool === 'refund' ? (call.endedMs ?? 0) : call.took) >= TOOL_LIMIT_MS[call.tool]! - EARLY_MS;
  /**
   * For a call that never left: its copy had no time for anything new for half of the tool's limit, all gaps in that time
   * together: one with too much to do has them again and again. A held call may run in any copy. That the copies stopped is no excuse: the load's last calls went the same way, and were answered (`Load.settle`).
   */
  const timeOf = (call: Call): readonly [number, number] => (call.tool === 'refund' ? [call.decidedAt ?? 0, (call.decidedAt ?? 0) + (call.endedMs ?? 0)] : [call.sent, call.sent + call.took]);
  const stoodStill = (call: Call, least = 0.5 * TOOL_LIMIT_MS[call.tool]!): boolean => {
    const [from, to] = timeOf(call);
    const copy = Number(call.ref.slice(1)) % accounts.copies;
    const gaps = Array.from({ length: accounts.copies }, () => 0);
    for (const stall of accounts.stalls) gaps[stall.copy]! += Math.max(0, Math.min(to, stall.to) - Math.max(from, stall.from));
    return (call.tool === 'refund' ? Math.max(...gaps) : gaps[copy]!) >= least;
  };

  const unused = [...accounts.unused];
  /** The server saw it, while the call waited or soon after (a busy server sees it late). */
  const closedUnused = (call: Call): boolean => {
    const [from, to] = timeOf(call);
    const n = unused.findIndex((at) => at >= from && at <= to + UNUSED_MS);
    return n >= 0 && unused.splice(n, 1).length === 1;
  };

  function refused(call: Call, one: Traced | undefined): void {
    // The answer to a name that the caller's role can't see says nothing but that, and has no decision ID: those are counted.
    if (call.decision === undefined && call.why === 'role.not_visible') return void (hidden += 1);
    const rule = denied.get(call.decision ?? '');
    const id = call.decision;
    if (rule === undefined) return fault('answered without a record', id, `${call.ref} ${call.tool} refused`);
    if (rule === call.why) return void refusals.set(rule, (refusals.get(rule) ?? 0) + 1);
    if (rule === 'plan.over_limits' && call.expect === 'any') return void (overLimits.get(call.plan!) ?? overLimits.set(call.plan!, []).get(call.plan!)!).push(id!);
    const slow = rule === 'journal.durable_timeout';
    if (slow ? waitedForRecord(call) : NO_ROOM.includes(rule) || (CROWDED[call.tool] ?? []).includes(rule)) return excuse(one?.end?.slow === true ? 'recorded too late to be sent' : 'refused for lack of time or room');
    fault('refused without cause', id, `${call.ref} ${call.tool}: ${rule} after ${call.took.toFixed(0)} ms`);
  }

  for (const call of accounts.calls) {
    const one = traced.get(call.ref);
    const id = one?.decision ?? call.decision;
    const { arrived = 0, arrival, end } = one ?? {};
    const say = (name: FaultName, more = ''): void => fault(name, id, `${call.ref} ${call.tool}, told ${call.told}, ${arrived === 0 ? 'never arrived' : 'arrived'}, recorded ${end?.kind ?? (one?.passed === true ? 'as let through' : 'no run')}, after ${call.took.toFixed(0)} ms ${more}`);
    if (call.hold !== undefined && !held.has(call.hold)) say('answered without a record', 'held');
    if (call.late || call.told === 'no answer') {
      if (!stoodStill(call, ANSWER_GRACE_MS)) say('no answer');
      else if (one?.passed === true && end === undefined) say('no final record');
      else excuse('left without an answer');
    }
    else if (call.told === 'held') say('hold left open');
    else if (call.told === 'strange') say('told otherwise', call.odd);
    else if (arrived === 0 && RAN.has(call.told)) say('lost');
    else if ((arrived > 0 && DID_NOT_RUN.has(call.told)) || (RAN.has(call.told) && one?.passed !== true)) say('told otherwise');
    else if (one?.passed !== true) {
      if (call.told === 'refused') refused(call, one);
      else if (call.told === 'denied') {
        if (call.approver === 'approve' || decided.get(call.hold ?? '') !== 'deny') say('told otherwise', `the approver: ${call.approver}`);
      } else if (call.told === 'unavailable') waitedForRecord(call) ? excuse('neither held nor refused') : say('refused without cause');
      else say('answered without a record');
    } else if (end === undefined) say('no final record');
    else if (arrival?.will === 'drop' && (RAN.has(call.told) || end.kind === 'ran' || end.kind === 'not sent')) say('lost answer taken as known');
    else if (!TELLS[end.kind].includes(call.told) && !(one.late === true && call.told === 'unknown')) say('recorded otherwise');
    else if (arrival === undefined) {
      if (end.kind === 'too late') refused(call, one);
      else if (end.kind === 'not sent' && end.slow) waitedForRecord(call) ? excuse('recorded too late to be sent') : say('refused without cause');
      else if (end.kind === 'not sent' && closedUnused(call)) excuse('never reached the remote server');
      else if (end.kind !== 'ran' && end.kind !== 'not sent' && end.timeout && waitedForTool(call) && (stoodStill(call) || closedUnused(call))) excuse('given up before it was sent');
      else say('lost');
    } else if (end.kind === 'not sent' || end.kind === 'too late') say('recorded otherwise');
    else if (end.kind === 'ran') {
      if ((arrival.will === 'late' && one.late !== true) || (arrival.will === 'error') !== end.failed || (call.told !== 'withheld' && call.told !== 'unavailable' && call.told !== 'unknown' && (call.told === 'tool error') !== end.failed)) say('recorded otherwise');
      else if (call.told === 'withheld') waitedForRecord(call) ? excuse('ran, and its answer held back') : say('unknown without cause');
      else if (call.told === 'unavailable') waitedForRecord(call) ? excuse('neither held nor refused') : say('refused without cause');
    } else if (arrival.will === 'late') {
      if (!end.timeout) say('unknown without cause');
    } else if (arrival.will !== 'drop') end.timeout && waitedForTool(call) ? excuse('answered after its limit') : say('unknown without cause');
  }
  for (let missing = hidden - (records.get('denied role.not_visible') ?? 0); missing > 0; missing -= 1) fault('answered without a record', undefined, 'a tool that the caller may not see');
  if (hidden > 0) refusals.set('role.not_visible', hidden);
  const excused = [...excuses.values()].reduce((sum, n) => sum + n, 0);
  if (excused > accounts.excused * accounts.calls.length) fault('too many excuses', undefined, `${excused} of ${accounts.calls.length} calls`);

  // ── Usage ──
  const same = (what: string, counted: Usage | undefined, got: Usage | undefined, measured: boolean): void => {
    const [a, b] = [counted ?? { calls: 0, measure: 0 }, got ?? { calls: 0, measure: 0 }];
    if (a.calls !== b.calls || (measured && a.measure !== b.measure)) fault('wrong usage', undefined, `${what}: counted ${a.calls} calls and ${a.measure}, got ${b.calls} and ${b.measure}`);
  };
  for (const plan of accounts.plans) {
    const got = byPlan.get(plan.goal);
    same(plan.goal, accounts.usage.plans.get(plan.goal), got, true);
    if (got !== undefined && (got.calls > plan.calls || got.measure > PLAN_MEASURE)) fault('arrived against the rules', undefined, `${plan.goal}: ${got.calls} calls of ${plan.calls}`);
    // A plan gives out all its calls before it refuses one. A call whose usage came back had its place for a while.
    const over = overLimits.get(plan.goal) ?? [];
    for (const id of over.slice(Math.max(0, plan.sent - plan.calls) + (released.get(plan.goal) ?? 0))) fault('refused without cause', id, `${plan.goal}: over its limits, with ${plan.sent} calls sent of ${plan.calls}`);
    if (over.length > 0) refusals.set('plan.over_limits, by the count', (refusals.get('plan.over_limits, by the count') ?? 0) + over.length);
  }
  for (const { id } of Object.values(CAPS)) same(id, accounts.usage.caps.get(id), byCap.get(id), id === CAPS.money.id);

  // ── The bounds ──
  if (accounts.memory !== undefined) fault('memory growth', undefined, accounts.memory);
  if (accounts.journal !== undefined) fault('journal not compacted', undefined, accounts.journal);
  return { faults: [...found].map(([name, { decisions, details }]) => ({ name, decisions, details })), records, excuses, refusals };
}
