/**
 * Seeded inputs for the conformance suite (contracts draft §3.1: seeded
 * generators, no `fast-check`). Internal.
 *
 * {@link seeded} is mulberry32 over a 32-bit state: integer operations only,
 * so one seed gives one sequence on every platform. The generators lift the
 * shape of RE-5's corpus (`test/risk-engine.test.ts`): tools that need a plan
 * and tools that don't, row, recipient and amount arguments, usage in the hold
 * window or per-target usage, a plan view with its remaining limits, and plan
 * requests with limits, targets and caps. They return plain fields;
 * `contexts.ts` makes them contexts (canonical arguments, deep-frozen).
 *
 * @since v2.0 (Phase 20)
 */
import type { Principal } from '../contracts.js';
import type { Digest, KeyedDigest } from '../crypto/digest.js';
import type { CallContext, PlanContext } from '../engine/risk-engine.js';

/** A seeded source of numbers (internal). */
export interface Seeded {
  /** A number in [0, 1). */
  next(): number;
  /** An integer in [0, n). */
  int(n: number): number;
  pick<T>(items: readonly T[]): T;
  chance(p: number): boolean;
  bytes(count: number): Uint8Array;
  /** A shuffled copy (Fisher–Yates). */
  shuffle<T>(items: readonly T[]): T[];
}

/** A seeded source: the same seed (any safe integer) gives the same sequence everywhere. */
export function seeded(seed: number): Seeded {
  // Both halves of the seed reach the state, so seeds 2^32 apart differ.
  let state = ((seed >>> 0) ^ Math.imul(Math.floor(seed / 0x1_0000_0000) >>> 0, 0x85eb_ca6b)) >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b_79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 0x1_0000_0000;
  };
  const int = (n: number): number => Math.floor(next() * n);
  return {
    next,
    int,
    pick: <T>(items: readonly T[]): T => items[int(items.length)]!,
    chance: (p: number): boolean => next() < p,
    bytes: (count: number): Uint8Array => Uint8Array.from({ length: count }, () => int(0x100)),
    shuffle: <T>(items: readonly T[]): T[] => {
      const out = [...items];
      for (let i = out.length - 1; i > 0; i -= 1) {
        const j = int(i + 1);
        [out[i], out[j]] = [out[j]!, out[i]!];
      }
      return out;
    },
  };
}

/** 2026-01-01T00:00:00Z: the default `now`, so no default reads the wall clock. */
export const BASE_NOW = 1_767_225_600_000;
/** A policy hash of the right form. */
export const DEFAULT_POLICY_HASH = `sha384:${'0'.repeat(96)}` as Digest;
/** A decision ID of the gate's form (`dec_` and 16 bytes in base64url). */
export const DEFAULT_DECISION_ID = `dec_${'A'.repeat(22)}`;
/** The principal stdio serves (`src/identity/static.ts`): what `callContext()` uses by default. */
export const STATIC_PRINCIPAL: Principal = Object.freeze({
  kind: 'static',
  issuer: 'static',
  subject: 'stdio',
  tenant: 'local',
  delegation: Object.freeze([]),
  scopes: Object.freeze([]),
  quotaKey: JSON.stringify(['static', 'local', 'stdio', '']),
  userKey: JSON.stringify(['static', 'stdio']),
});

const TOOLS = [
  { name: 'sample_tool', sensitive: false, needsPlan: false },
  { name: 'delete_rows', sensitive: true, needsPlan: true },
  { name: 'send_email', sensitive: true, needsPlan: true },
  { name: 'transfer_funds', sensitive: true, needsPlan: true },
  { name: 'ping', sensitive: false, needsPlan: false },
  { name: 'unlisted_tool', sensitive: false, needsPlan: false },
] as const;
const ROLES = ['agent', 'owner', 'lead'] as const;
const TABLES = ['users', ' PG_class', 'sys_x', 'Orders', 'café_ledger'] as const;
const WHERE = ['', 'id=1', "status = 'open'"] as const;
const RECIPIENTS = ['a@example.com', 'b@example.org', 'ops@example.net'] as const;
const GOALS = ['tidy the users table', 'send the weekly report', 'pay the open invoices', 'check the service'] as const;
const TARGETS = ['users', 'orders', 'invoices'] as const;

const hex = (r: Seeded, bytes: number): string => Buffer.from(r.bytes(bytes)).toString('hex');
const id = (r: Seeded, prefix: string): string => `${prefix}${Buffer.from(r.bytes(16)).toString('base64url')}`;

/** A decision ID of the gate's form, `dec_` and 16 bytes in base64url, that isn't `current` (internal; D2). */
export function otherDecisionId(r: Seeded, current: string): string {
  for (;;) {
    const next = id(r, 'dec_');
    if (next !== current) return next;
  }
}

/** A principal as core makes one: a verified one's quotaKey is the JSON of its own issuer, tenant, subject and client ID. */
function principal(r: Seeded): Principal {
  if (r.chance(0.5)) return STATIC_PRINCIPAL;
  const subject = `user-${r.int(40)}`;
  const clientId = r.pick(['agent-app', 'batch-app']);
  return {
    kind: 'verified',
    issuer: 'https://issuer.example',
    subject,
    clientId,
    tenant: 'tenant-a',
    delegation: [],
    scopes: r.chance(0.5) ? ['tools'] : [],
    quotaKey: JSON.stringify(['https://issuer.example', 'tenant-a', subject, clientId]),
    userKey: JSON.stringify(['https://issuer.example', subject]),
  };
}

/**
 * The fields of `count` call contexts, without `canonicalArgs` (internal).
 * Each is one core could give an engine (docs/contracts.md §3.3 rule 11): a
 * tool that needs a plan comes with one (core refuses it without, before the
 * engine runs), and a tool that doesn't, without.
 */
export function generateCallFields(count: number, seed: number): Omit<CallContext, 'canonicalArgs'>[] {
  const r = seeded(seed);
  return Array.from({ length: count }, () => {
    const tool = r.pick(TOOLS);
    const now = BASE_NOW + r.int(86_400_000);
    const args: Record<string, unknown> = {};
    if (r.chance(0.8)) args.table = r.pick(TABLES);
    if (r.chance(0.8)) args.limit = r.int(3000);
    if (r.chance(0.5)) args.where = r.pick(WHERE);
    if (r.chance(0.6)) args.to = Array.from({ length: r.int(4) }, () => r.pick(RECIPIENTS));
    if (r.chance(0.3)) args.amount = r.int(50_000);
    if (r.chance(0.2)) args.options = { dryRun: r.chance(0.5), tags: Array.from({ length: r.int(3) }, () => r.pick(TARGETS)) };
    const used = r.int(2000);
    const usage = r.chance(0.5)
      ? { usedInWindow: used }
      : { target: Array.from({ length: 1 + r.int(3) }, () => ({ hash: `hmac-sha384:k1:${hex(r, 48)}` as KeyedDigest, usedInWindow: r.int(2000) })) };
    const withPlan = tool.needsPlan;
    const limits = { calls: 1 + r.int(20), measure: r.int(5000) };
    const spent = { calls: r.int(limits.calls + 1), measure: r.int(limits.measure + 1) };
    return {
      decisionId: id(r, 'dec_'),
      principal: principal(r),
      role: r.pick(ROLES),
      tool: { ...tool },
      args,
      ...usage,
      ...(withPlan
        ? {
            plan: {
              id: id(r, 'pln_'),
              tools: [tool.name],
              limits: { [tool.name]: limits },
              used: { [tool.name]: spent },
              targets: { [tool.name]: [r.pick(TARGETS)] },
              expiresAt: now + 3_600_000,
            },
            remaining: {
              plan: { calls: limits.calls - spent.calls, measure: limits.measure - spent.measure },
              ...(r.chance(0.5) ? { principal: { calls: r.int(100), measure: r.int(10_000) } } : {}),
            },
          }
        : {}),
      policyHash: DEFAULT_POLICY_HASH,
      mode: 'enforce',
      now,
    };
  });
}

/** The fields of `count` plan contexts (internal). */
export function generatePlanFields(count: number, seed: number): PlanContext[] {
  const r = seeded(seed);
  const names = TOOLS.map((t) => t.name);
  return Array.from({ length: count }, () => {
    const tools = r.shuffle(names).slice(0, 1 + r.int(3));
    const request = {
      goal: r.pick(GOALS),
      tools,
      ...(r.chance(0.6)
        ? { limits: Object.fromEntries(tools.map((t) => [t, { max_calls: 1 + r.int(50), max_measure: r.int(10_000) }])) }
        : {}),
      ...(r.chance(0.5) ? { expires_in_seconds: r.pick([300, 3600, 86_400]) } : {}),
      ...(r.chance(0.5)
        ? { targets: { [tools[0]!]: r.chance(0.5) ? [r.pick(TARGETS)] : [[r.pick(TARGETS), r.pick(TARGETS)]] } }
        : {}),
    };
    return {
      decisionId: id(r, 'dec_'),
      principal: principal(r),
      role: r.pick(ROLES),
      request,
      caps: Object.fromEntries(tools.map((t) => [t, { calls: 5 + r.int(50), measure: r.int(10_000) }])),
      policyHash: DEFAULT_POLICY_HASH,
      mode: 'enforce',
      now: BASE_NOW + r.int(86_400_000),
    };
  });
}
