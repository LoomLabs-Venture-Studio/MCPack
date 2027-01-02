/**
 * The busy test's load: one agent's calls, sent at a set rate whether or not the gate keeps up, and an approver. It
 * writes down what each caller was told, which is the first of the three accounts the judge compares. It knows neither
 * the gate nor how the tool server is reached: a {@link Caller} sends one call to one copy.
 *
 * Which call comes when is fixed by its number: two runs at one rate send the same calls.
 */
import { SdkErrorCode } from '@modelcontextprotocol/client';
import type { ApproverClient } from '../../../src/approver/client.js';
import { ANSWER_GRACE_MS, DURABLE_WAIT_MS, PLAN_MEASURE, clock, limitOf, named } from './rules.js';
import { digestOf } from './tool-server.mjs';

export type Caller = (name: string, args: Readonly<Record<string, unknown>>, timeoutMs: number) => Promise<{ readonly text: string; readonly isError: boolean }>;

/**
 * What a caller can be told, by what it says about the tool:
 * - it ran, once: `done`, `tool error`, `withheld` (it ran, the answer isn't shown);
 * - it didn't run: `refused`, `denied` (by the approver), `expired`, `not run`;
 * - it may have: `unknown`, `failed` (a tool without side effects), `unavailable`, `held` (no decision yet), `no answer`;
 * - `strange`: none of MCPack's texts, or another call's answer.
 */
export type Told = 'done' | 'tool error' | 'withheld' | 'refused' | 'denied' | 'expired' | 'not run' | 'unknown' | 'failed' | 'unavailable' | 'held' | 'no answer' | 'strange';
export const RAN: ReadonlySet<Told> = new Set<Told>(['done', 'tool error', 'withheld']);
export const DID_NOT_RUN: ReadonlySet<Told> = new Set<Told>(['refused', 'denied', 'expired', 'not run']);

export interface Call {
  /** The caller's own name for it, unique in the run; the tool server and the records carry it too. */
  readonly ref: string;
  readonly tool: string;
  readonly amount: number;
  /** The goal of the plan it was made under, which names the plan. */
  readonly plan?: string;
  /** What the rules say must happen: `any` when that depends on which of two calls came first. */
  readonly expect: 'run' | 'refuse' | 'hold' | 'any';
  /** For a call that must be refused: the rule that refuses it. */
  readonly why?: string;
  /** The tool and its arguments as they were sent, as {@link digestOf} gives them. */
  readonly digest: string;
  /** When it was sent, on {@link clock}, and how long its own answer took. */
  sent: number;
  took: number;
  told: Told;
  /** From the moment it was due, so that a wait before it could be sent counts. For a held call: until it was held. */
  ms: number;
  /** Answered, or given up, later than its limit allows. */
  late: boolean;
  /** Refused without a reason, which is also how the gate refuses what it has no time for. */
  generic?: true;
  decision?: string;
  hold?: string;
  /** The text of an answer that is `strange`, which may quote the call: for `--details` only. */
  odd?: string;
  /** What the approver was told after deciding. */
  approver?: 'approve' | 'deny';
  /** For a held call: the longest that one decision of the approver took, and how long after the first one its end was known. */
  decideMs?: number;
  decidedAt?: number;
  endedMs?: number;
}
export interface Plan {
  readonly goal: string;
  readonly handle: string;
  readonly calls: number;
  /** When the load stops using it, well before it expires. */
  readonly until: number;
  sent: number;
}

/** What one stretch of the load was like. */
export interface Stage {
  readonly sent: number;
  /** Calls that should have run and were refused: the gate had no time for them. */
  readonly noTime: number;
  /** Calls under way, on average, in the middle and in the last third of the stage. */
  readonly middle: number;
  readonly end: number;
  /** The most the load itself was behind its own times. */
  readonly behindMs: number;
}

const decisionOf = (text: string): string | undefined => /\bdec_[\w-]{22}(?:\.\w+)?/.exec(text)?.[0];

/** Reads an answer. `ref`: the call it must be the answer to. */
export function read(text: string, isError: boolean, ref: string): Told {
  const own = /^(did|failed) (\S+)$/.exec(text);
  if (own !== null) return own[2] !== ref ? 'strange' : own[1] === 'did' && !isError ? 'done' : own[1] === 'failed' && isError ? 'tool error' : 'strange';
  if (text.startsWith('{')) {
    const { status } = JSON.parse(text) as { status?: string };
    const known: Readonly<Record<string, Told>> = { held: 'held', denied: 'denied', expired: 'expired', uncertain: 'unknown', completed: 'withheld', failed: 'not run', refused: 'not run', closed: 'not run' };
    // `failed` is also a run that returned an error, which no refund of this test does.
    return known[status ?? ''] ?? 'strange';
  }
  if (/^(Refused|PLAN_REQUIRED|Unknown tool|CLOCK_UNAVAILABLE|Plan denied)/.test(text)) return 'refused';
  if (text.startsWith('Outcome unknown')) return 'unknown';
  if (text.startsWith('Failed: ')) return 'failed';
  // Nothing was sent: the tool server couldn't be reached, or has stopped, or the approval was recorded too late.
  if (/^(Not run: |This call did not run: )|its tool server has stopped, so nothing was sent/.test(text)) return 'not run';
  if (text.startsWith('UNAVAILABLE')) return 'unavailable';
  return /^(The call ran, but|Completed\. The result)/.test(text) ? 'withheld' : 'strange';
}

type Kind = 'look_up' | 'parity' | 'report' | 'flaky' | 'pay' | 'stuck' | 'too much' | 'no plan' | 'malformed' | 'hidden';
/** How many of every 200 calls are of each kind; held calls are sent beside them, by the clock. */
const MIX: readonly (readonly [Kind, number])[] = [
  ['look_up', 120], ['parity', 6], ['report', 20], ['flaky', 10], ['pay', 34], ['stuck', 1], ['too much', 3], ['no plan', 2], ['malformed', 2], ['hidden', 2],
];
const KINDS = MIX.flatMap(([kind, n]) => Array.from({ length: n }, () => kind));
/** The rule that refuses each kind that must be refused. */
const WHY: Readonly<Partial<Record<Kind, string>>> = { 'too much': 'plan.over_limits', 'no plan': 'plan.required', malformed: 'args.out_of_range', hidden: 'role.not_visible' };
/** 73 and 200 have no common divisor, so every stretch of calls has some of each kind. */
const kindOf = (n: number): Kind => KINDS[(n * 73) % KINDS.length]!;
const PAYS = 34 / 200;
/** People decide at their own pace: a held call for every 50 others, and never more than one a second. */
const holdsPerSecond = (rate: number): number => Math.min(1, rate / 50);
const POLL_MS = 500;
const CHECK_BACK_MS = 1_000;
/** A plan's calls are sent in about 8 s and it ends after 100 s, so fewer than 50 are open at once. The first is used up sooner, so that a short run sees that too. */
const PLAN_COVERS_S = 8;
const FIRST_COVERS_S = 2;
const PLAN_SECONDS = 100;

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
/** Waits for `promise`, and for `ms` at most; the timer doesn't outlive it. */
async function within(promise: Promise<void>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([promise, new Promise((done) => (timer = setTimeout(done, ms)))]);
  clearTimeout(timer);
}
const mean = (values: readonly number[]): number => values.reduce((sum, value) => sum + value, 0) / Math.max(1, values.length);

export class Load {
  readonly calls: Call[] = [];
  readonly plans: Plan[] = [];
  /** How long the approver waited for each of its decisions. */
  readonly decisions: number[] = [];
  /** Calls so far that {@link noTimeFor} counts. */
  noTime = 0;
  /** Plans that should have been approved and were refused. */
  plansRefused = 0;
  /** Payments that were due while there was no plan to make them under, and so were not sent. */
  leftOut = 0;
  #open = 0;
  #n = 0;
  #holds = 0;
  #plan: Plan | undefined;
  #spare: Plan | undefined;
  #declaring = false;
  #approving = true;
  #ended = false;
  #denied = 0;
  readonly #from = performance.now();
  readonly #held = new Map<string, Call>();
  readonly #waiting = new Set<Promise<void>>();
  readonly #checks = new Set<Promise<void>>();
  readonly #poll: Promise<void>;

  /** `note`: how much text a call carries with it. */
  constructor(readonly callers: readonly Caller[], readonly approver: ApproverClient, readonly note: number) {
    this.#poll = this.#approve();
  }

  /** Calls that have no answer yet. */
  get open(): number {
    return this.#open;
  }

  /** Sends calls for `seconds`, `rateAt(seconds since the start)` of them a second. `enough`: stop early, for a rate far past what the gate takes. */
  async send(seconds: number, rateAt: (at: number) => number, enough: () => boolean = () => false): Promise<Stage> {
    const first = this.calls.length;
    const start = performance.now();
    const open: number[] = [];
    let [due, holdDue, lookDue, behindMs] = [0, 0, 0, 0];
    if (this.#plan === undefined) await this.#renew(rateAt(0));
    const from = performance.now() - start;
    due = holdDue = lookDue = from;
    const until = from + seconds * 1_000;
    for (;;) {
      const now = performance.now() - start;
      if (due >= until || enough()) break;
      behindMs = Math.max(behindMs, now - due);
      const rate = rateAt((due - from) / 1_000);
      for (; due <= now && due < until; due += 1_000 / rate) this.#next(start + due, rate);
      for (; holdDue <= now; holdDue += 1_000 / holdsPerSecond(rate)) this.#one('refund', 100 + (this.#holds % 8), 'hold', {}, start + holdDue);
      for (; lookDue <= now; lookDue += 100) open.push(this.#open);
      await sleep(2);
    }
    const third = Math.floor(open.length / 3);
    const sent = this.calls.slice(first);
    await within(this.#settled(), limitOf('pay'));
    return { sent: sent.length, noTime: sent.filter(noTimeFor).length, middle: mean(open.slice(third, 2 * third)), end: mean(open.slice(2 * third)), behindMs };
  }

  /** Waits until every call has its answer and every held call its end; the ones still without one are marked. */
  async settle(): Promise<void> {
    const limit = limitOf('pay') + ANSWER_GRACE_MS;
    await within(this.#settled(), limit);
    const until = performance.now() + 2 * limit;
    while (this.#held.size > 0 && performance.now() < until) await sleep(50);
    this.#approving = false;
    this.#ended = true;
    await Promise.all([this.#poll, ...this.#checks, this.#settled()]);
    // One more call through each copy, until each is done: whatever was still on its way to the tool server was before it.
    for (let tries = 10; tries > 0; tries -= 1) {
      const last = this.callers.map(() => this.#one('look_up', 0, 'run', {}, performance.now()));
      await this.#settled();
      if (last.every(({ told }) => told === 'done')) break;
    }
  }

  async #settled(): Promise<void> {
    while (this.#waiting.size > 0) await Promise.race(this.#waiting);
  }

  #next(due: number, rate: number): void {
    if (this.#plan !== undefined && performance.now() > this.#plan.until) [this.#plan, this.#spare] = [this.#spare, undefined];
    const n = this.#n;
    const kind = kindOf(n);
    const note = this.note === 0 ? {} : { note: 'x'.repeat(this.note) };
    const why = WHY[kind];
    if (kind === 'look_up' || kind === 'report') this.#one(kind, 0, 'run', note, due);
    else if (kind === 'parity') this.#one('look_up', 0, 'run', note, due, { through: true });
    else if (kind === 'flaky') this.#one(kind, 0, 'run', { fail: n % 2 === 0 }, due);
    else if (kind === 'stuck') this.#one(kind, 0, 'run', {}, due);
    else if (kind === 'hidden') this.#one(kind, 0, 'refuse', {}, due, { why });
    else if (kind === 'no plan') this.#one('pay', 5, 'refuse', {}, due, { why });
    else if (kind === 'malformed') this.#one('pay', -1, 'refuse', { plan_handle: this.#plan?.handle }, due, { why });
    else if (this.#plan !== undefined) {
      const plan = this.#plan;
      if (kind === 'too much') this.#one('pay', PLAN_MEASURE + 1, 'refuse', { plan_handle: plan.handle }, due, { plan: plan.goal, why });
      else {
        // Two calls more than the plan allows: two are refused, and which ones depends on the copies.
        this.#one('pay', 1 + (n % 9), 'any', { ...note, plan_handle: plan.handle }, due, { plan: plan.goal });
        plan.sent += 1;
        if (plan.sent >= plan.calls + 2) [this.#plan, this.#spare] = [this.#spare, undefined];
      }
    } else this.leftOut += 1;
    this.#n += 1;
    if ((this.#plan === undefined || this.#plan.sent >= 0.6 * this.#plan.calls) && this.#spare === undefined && !this.#declaring) void this.#renew(rate);
  }

  /** Declares the next plan. Calls that need one don't wait for it: while there is none they are left out. */
  async #renew(rate: number): Promise<void> {
    this.#declaring = true;
    const calls = Math.max(20, Math.ceil(rate * PAYS * (this.plans.length === 0 ? FIRST_COVERS_S : PLAN_COVERS_S)));
    const goal = `plan ${this.plans.length + this.plansRefused + 1}`;
    try {
      const { text } = await this.callers[this.#n % this.callers.length]!('declare_intent', { goal, tools: [named('pay')], limits: { [named('pay')]: { max_calls: calls, max_measure: PLAN_MEASURE } }, expires_in_seconds: PLAN_SECONDS }, limitOf('pay'));
      const answer = text.startsWith('{') ? (JSON.parse(text) as { plan_handle?: string; status?: string }) : {};
      if (answer.plan_handle === undefined || answer.status !== 'approved') throw new Error('refused');
      const plan = { goal, handle: answer.plan_handle, calls, until: performance.now() + PLAN_SECONDS * 700, sent: 0 };
      this.plans.push(plan);
      if (this.#plan === undefined) this.#plan = plan;
      else this.#spare = plan;
    } catch {
      this.plansRefused += 1;
    }
    this.#declaring = false;
  }

  #one(tool: string, amount: number, expect: Call['expect'], more: Readonly<Record<string, unknown>>, due: number, how: { readonly plan?: string; readonly through?: true; readonly why?: string | undefined } = {}): Call {
    const n = this.calls.length;
    const args = { ref: `c${n}`, ...(['pay', 'refund'].includes(tool) ? { amount } : {}), ...more };
    // The plan's handle is for the gate: the tool gets the rest.
    const { plan_handle: _, ...passed } = args as Record<string, unknown>;
    const call: Call = { ref: args.ref, tool, amount, expect, digest: digestOf(tool, passed), sent: 0, took: 0, told: 'no answer', ms: 0, late: false, ...(how.plan === undefined ? {} : { plan: how.plan }), ...(how.why === undefined ? {} : { why: how.why }) };
    if (tool === 'refund') this.#holds += 1;
    this.calls.push(call);
    const copy = n % this.callers.length;
    this.#open += 1;
    const asked = (how.through === true ? this.#ask(call, copy, 'call_tool', { name: named(tool), arguments: args }, due) : this.#ask(call, copy, named(tool), args, due)).then(() => {
      this.#open -= 1;
      this.#waiting.delete(asked);
      if (noTimeFor(call)) this.noTime += 1;
      if (call.told !== 'held' || call.hold === undefined) return;
      this.#held.set(call.ref, call);
      const checked = this.#checkBack(call).then(() => void this.#checks.delete(checked));
      this.#checks.add(checked);
    });
    this.#waiting.add(asked);
    return call;
  }

  /** One question and what was told. The limit counts from when it was sent, the time shown from when it was due. */
  async #ask(call: Call, copy: number, name: string, args: Readonly<Record<string, unknown>>, due: number): Promise<string> {
    const from = clock();
    let text: string;
    let isError = true;
    // The client says itself that it gave up, or that the copy was gone: a clock beside it can be a moment off.
    let unanswered = false;
    try {
      ({ text, isError } = await this.callers[copy]!(name, args, limitOf(call.tool) + ANSWER_GRACE_MS));
    } catch (error: unknown) {
      const { code, message } = error as Error & { code?: unknown };
      text = message;
      unanswered = code === SdkErrorCode.RequestTimeout || code === SdkErrorCode.ConnectionClosed || code === SdkErrorCode.NotConnected;
    }
    if (call.sent === 0) [call.sent, call.took] = [from, clock() - from];
    call.ms = Math.max(call.ms, performance.now() - due);
    call.late ||= unanswered;
    call.told = unanswered ? 'no answer' : read(text, isError, call.ref);
    if (call.told === 'strange') call.odd = text.slice(0, 300);
    if (/^Refused\. /.test(text)) call.generic = true;
    call.decision = decisionOf(text) ?? call.decision;
    call.hold ??= /\bhold_[\w-]{22,}/.exec(text)?.[0];
    return text;
  }

  async #checkBack(call: Call): Promise<void> {
    const until = performance.now() + limitOf('refund') + 2 * POLL_MS + 10 * DURABLE_WAIT_MS;
    const held = call.ms;
    for (let told: Told = call.told; (told === 'held' || told === 'unavailable') && !this.#ended; told = call.told) {
      await sleep(CHECK_BACK_MS);
      // The record that the judge looks for is the hold's, not a check-back's.
      const { decision } = call;
      const answer = await this.#ask(call, (this.calls.length + Number(call.ref.slice(1))) % this.callers.length, named('refund'), { hold_id: call.hold }, performance.now());
      call.decision = decision;
      // A check-back that is refused says nothing about the held call: it is made again.
      if (read(answer, true, call.ref) === 'refused') call.told = 'held';
      if (call.late || (performance.now() > until && call.told === 'held')) break;
    }
    if (call.decidedAt !== undefined) call.endedMs = clock() - call.decidedAt;
    call.ms = held;
    this.#held.delete(call.ref);
  }

  /**
   * The approver: looks twice a second, denies one call in four and approves the others. A denied hold counts toward the
   * person's 50 waiting ones for a day (docs/approvals.md), and there is one person here: so at most 40 are denied, ten
   * at first and then one a minute.
   */
  async #approve(): Promise<void> {
    while (this.#approving) {
      await sleep(POLL_MS);
      try {
        const { holds } = await this.approver.listHolds({ status: 'pending', limit: 100 });
        for (const hold of holds) {
          const call = this.calls[Number(String(hold.request?.args['ref']).slice(1))];
          if (call === undefined) continue;
          const denies = call.amount % 4 === 0 && this.#denied < Math.min(40, 10 + (performance.now() - this.#from) / 60_000);
          const decision = denies ? 'deny' : 'approve';
          const asked = clock();
          call.decidedAt ??= asked;
          const answer = await this.approver.decide(hold.holdId, { decision, statementDigest: hold.statementDigest }).finally(() => (call.decideMs = Math.max(call.decideMs ?? 0, clock() - asked)));
          this.decisions.push(clock() - asked);
          if (!answer.ok) continue;
          call.approver = decision;
          this.#denied += Number(denies);
        }
      } catch {
        // No listener for a moment, or the journal was late: the hold is still there at the next look.
      }
    }
  }
}

/** A call that the rules let run, or hold, and that was refused or left without an answer all the same. */
export function noTimeFor(call: Call): boolean {
  if (call.told === 'withheld' || call.told === 'unavailable' || call.told === 'no answer') return true;
  return call.told === 'refused' && (call.expect === 'run' || call.expect === 'hold' || (call.expect === 'any' && call.generic === true));
}
