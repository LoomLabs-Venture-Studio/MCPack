/** The busy test's rulebook and the limits that the load and the judge both go by. */
import type { Rulebook } from '../../../src/rulebook/types.js';
import { TOOLS } from './tool-server.mjs';

export const UPSTREAM_ID = 'busy';
export const AGENT_ROLE = 'agent';
export const APPROVER_ROLE = 'approver';
/** The tools' names as a caller uses them. */
export const named = (tool: string): string => `${UPSTREAM_ID}.${tool}`;
export const VISIBLE = TOOLS.map(({ name }) => name).filter((name) => name !== 'hidden');

/** How long the gate gives each tool (`stuck` less than it takes, and enough that a busy gate has sent the call by then), and its own records (`journal.durableWaitTimeoutMs`, the default). */
export const TOOL_LIMIT_MS: Readonly<Record<string, number>> = { look_up: 5_000, report: 5_000, flaky: 5_000, pay: 5_000, stuck: 3_000, refund: 5_000, hidden: 5_000 };
export const DURABLE_WAIT_MS = 2_000;
/** A caller's limit: the wait for the first record, the tool's time, the wait for the last record. */
export const limitOf = (tool: string): number => TOOL_LIMIT_MS[tool]! + 2 * DURABLE_WAIT_MS;
/** What a caller may wait past its limit before the judge counts it as left without an answer. */
export const ANSWER_GRACE_MS = 5_000;

/** Milliseconds on a clock that every process of the run reads alike, and that is never set back. */
export const clock = (): number => Number(process.hrtime.bigint() / 1_000n) / 1_000;

/** The most a plan of this test may pay in all; a single payment above it is refused whatever else is under way. */
export const PLAN_MEASURE = 1_000_000;
/** The caps count for longer than any run lasts, so at the end they hold everything that was charged. */
export const CAPS = {
  calls: { id: 'busy.calls', tools: ['pay', 'refund', 'stuck', 'flaky'] },
  money: { id: 'busy.money', tools: ['pay', 'refund'] },
} as const;
const NEVER = 1_000_000_000;
const DAY_S = 86_400;

const once = { sideEffects: 'once' } as const;
const plain = (tool: string) => ({ needsPlan: false, handlerTimeoutMs: TOOL_LIMIT_MS[tool]! });
export const RULEBOOK: Rulebook = {
  version: 1,
  tools: {
    [named('look_up')]: { ...plain('look_up'), sideEffects: 'none' },
    [named('report')]: { ...plain('report'), sideEffects: 'none' },
    [named('flaky')]: { ...plain('flaky'), sideEffects: 'none' },
    [named('pay')]: { ...plain('pay'), ...once, needsPlan: true, measure: { arg: '/amount', unit: 'cents' } },
    [named('stuck')]: { ...plain('stuck'), ...once },
    [named('refund')]: { ...plain('refund'), ...once, effect: 'refund', measure: { arg: '/amount', unit: 'cents' }, hold: { approvalThreshold: 0, approverRole: APPROVER_ROLE } },
    [named('hidden')]: { ...plain('hidden'), sideEffects: 'none' },
  },
  planApproverRole: APPROVER_ROLE,
  planCaps: { '*': { tools: { [named('pay')]: { calls: 1_000_000, measure: PLAN_MEASURE } }, maxExpiresInSeconds: 3_600 } },
  rollingCaps: [
    { id: CAPS.calls.id, tools: CAPS.calls.tools.map(named), windowSeconds: DAY_S, calls: NEVER },
    { id: CAPS.money.id, tools: CAPS.money.tools.map(named), windowSeconds: DAY_S, calls: NEVER, measure: NEVER },
  ],
  // One person makes every call of this test, as one agent's stdio copies do: the limits for a person are at their largest.
  admission: { openPlans: 50, pendingHolds: 50, perMinute: 6_000, burst: 1_000, deploymentWide: 10_000 },
};
