/**
 * A counting upstream and a quota fixture for the reservation tests (18-09).
 *
 * - `countingUpstream()` records every effect. It can deduplicate by
 *   operation ID, as an idempotent upstream does, and can hang calls until
 *   the test releases them: no timers or sleeps decide an outcome.
 * - `quotaFixture()` builds the real plan store, quotas and pipeline over one
 *   memory store, with a gate clock the test moves by hand and a store whose
 *   next commit can be paused at the write lock (T-T1).
 *
 * Test-only; never imported from `src/`.
 * @since v2.0 (Phase 18)
 */
import { randomBytes } from 'node:crypto';
import type { CallToolResult } from '@modelcontextprotocol/server';
import type { StrictSchema } from '../../src/canonical.js';
import type { Principal } from '../../src/contracts.js';
import type { Decision } from '../../src/engine/risk-engine.js';
import { keyCheckValue } from '../../src/keys/provider.js';
import type { LoadedKey, LoadedKeyRing } from '../../src/keys/provider.js';
import { createQuotas } from '../../src/pipeline/reserve.js';
import type { Quotas } from '../../src/pipeline/reserve.js';
import { newDecisionId } from '../../src/pipeline/refusals.js';
import { createPipeline } from '../../src/pipeline/stages.js';
import type { PipelineHooks, PipelineOutcome, StagedCall } from '../../src/pipeline/stages.js';
import { createPlanStore } from '../../src/plans/plan-store.js';
import type { PlanStore } from '../../src/plans/plan-store.js';
import { isToolAllowed, snapshotRoleConfig } from '../../src/roles.js';
import type { NormalisedRulebook, Rulebook } from '../../src/rulebook/types.js';
import { normaliseRulebook, policyHash } from '../../src/rulebook/validate.js';
import { createGateClock, createMemoryStateStore } from '../../src/state/memory-store.js';
import type { MemoryStateStore } from '../../src/state/memory-store.js';
import type { StateStore } from '../../src/state/store.js';
import type { ToolDefinition } from '../../src/types.js';

/** One effect the upstream applied. */
export interface Effect {
  readonly tool: string;
  readonly args: string;
  readonly operationId: string;
}

/** @since v2.0 (Phase 18) */
export interface CountingUpstream {
  readonly effects: Effect[];
  /** Every dispatch it received, effect or not. */
  readonly received: StagedCall[];
  /** Deduplicate by operation ID (an idempotent upstream). Default false. */
  dedupe: boolean;
  /** Hang every call from now on until {@link CountingUpstream.release}. */
  hang(): void;
  /** Let every hanging call apply its effect and answer. */
  release(): void;
  /** Answer the next calls with an `isError` result instead. */
  failNext(count: number): void;
  /** Apply the next calls' effects, then never answer (a lost reply). */
  loseNext(count: number): void;
  /** Throw from the next calls, with no effect. */
  throwNext(count: number): void;
  dispatch(call: StagedCall, signal: AbortSignal): Promise<CallToolResult>;
}

/** @since v2.0 (Phase 18) */
export function countingUpstream(): CountingUpstream {
  const effects: Effect[] = [];
  const received: StagedCall[] = [];
  let hanging = false;
  let failures = 0;
  let losses = 0;
  let throws = 0;
  let waiting: (() => void)[] = [];
  const upstream: CountingUpstream = {
    effects,
    received,
    dedupe: false,
    hang: () => {
      hanging = true;
    },
    release: () => {
      hanging = false;
      for (const go of waiting.splice(0)) go();
      waiting = [];
    },
    failNext: (count) => {
      failures = count;
    },
    loseNext: (count) => {
      losses = count;
    },
    throwNext: (count) => {
      throws = count;
    },
    async dispatch(call) {
      received.push(call);
      if (hanging) await new Promise<void>((resolve) => waiting.push(resolve));
      if (throws > 0) {
        throws -= 1;
        throw new Error('upstream broke');
      }
      if (failures > 0) {
        failures -= 1;
        return { content: [{ type: 'text', text: `error ${call.tool}` }], isError: true };
      }
      if (!(upstream.dedupe && effects.some((e) => e.operationId === call.operationId))) {
        effects.push({ tool: call.tool, args: call.canonicalArgs, operationId: call.operationId });
      }
      if (losses > 0) {
        losses -= 1;
        return new Promise<CallToolResult>(() => undefined);
      }
      return { content: [{ type: 'text', text: `ran ${call.tool} ${call.canonicalArgs}` }] };
    },
  };
  return upstream;
}

/** A random content key ring, as a gate without deployment keys uses. */
export function testRing(): LoadedKeyRing {
  const key = new Uint8Array(randomBytes(32));
  const active: LoadedKey = Object.freeze({ id: 'test', key, checkValue: keyCheckValue(key) });
  return Object.freeze({ active, retired: Object.freeze([]), byId: (id: string) => (id === active.id ? active : undefined) });
}

/** A store whose next commit can be held at the write lock. */
export interface PausableStore extends StateStore {
  /** Hold the next commit; `reached` resolves when a commit arrives, `go()` lets it through. */
  pauseNextCommit(): { readonly reached: Promise<void>; go(): void };
  /** Resolves once the next commit has finished (whatever its result). */
  afterNextCommit(): Promise<void>;
}

function pausable(inner: MemoryStateStore): PausableStore {
  let pause: { arrive: () => void; gate: Promise<void> } | undefined;
  let watchers: (() => void)[] = [];
  return {
    durability: inner.durability,
    sharing: inner.sharing,
    open: () => inner.open(),
    getMany: inner.getMany,
    get: (key, opts) => inner.get(key, opts),
    scan: (prefix, opts) => inner.scan(prefix, opts),
    close: () => inner.close(),
    async commit(batch, opts) {
      const held = pause;
      pause = undefined;
      if (held !== undefined) {
        held.arrive();
        await held.gate;
      }
      try {
        return await inner.commit(batch, opts);
      } finally {
        const done = watchers;
        watchers = [];
        for (const notify of done) notify();
      }
    },
    afterNextCommit() {
      return new Promise<void>((resolve) => watchers.push(resolve));
    },
    pauseNextCommit() {
      let arrive!: () => void;
      let go!: () => void;
      const reached = new Promise<void>((resolve) => {
        arrive = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        go = resolve;
      });
      pause = { arrive, gate };
      return { reached, go };
    },
  };
}

/** @since v2.0 (Phase 18) */
export interface QuotaFixture {
  readonly store: PausableStore;
  readonly memory: MemoryStateStore;
  readonly rulebook: NormalisedRulebook;
  readonly upstream: CountingUpstream;
  readonly quotas: Quotas;
  readonly plans: PlanStore;
  /** Calls the stage-8 hook received (held calls). */
  readonly holds: { readonly call: StagedCall; readonly decision: Decision }[];
  /** Gate time now. */
  now(): number;
  /** Move the gate clock forward. */
  advance(ms: number): void;
  /** declare_intent; returns the parsed reply, or `{ text }` for a refusal. */
  declare(principal: Principal, args: unknown): Promise<Record<string, unknown>>;
  call(principal: Principal, tool: string, args: unknown, opts?: { readonly operationId?: string }): Promise<PipelineOutcome>;
}

export const HELD_TEXT = 'held';

/**
 * The real plan store, quotas and pipeline over one memory store. Every
 * caller has role `agent`, which sees every tool; `lead` approves.
 */
export function quotaFixture(input: {
  readonly schemas: Readonly<Record<string, StrictSchema>>;
  readonly rulebook: Rulebook;
  readonly hooks?: PipelineHooks;
}): QuotaFixture {
  let time = Date.UTC(2026, 11, 7, 12);
  const clock = createGateClock({ wall: () => time });
  const memory = createMemoryStateStore({ clock });
  const store = pausable(memory);
  const ring = testRing();
  const names = Object.keys(input.schemas);
  const tools: ToolDefinition[] = names.map((name) => ({
    name,
    description: name,
    inputSchema: input.schemas[name] as ToolDefinition['inputSchema'],
  }));
  const roles = snapshotRoleConfig({ agent: { tools: names }, lead: { tools: '*' } }, names, { mode: 'enforce', allowAll: false });
  const rulebook = normaliseRulebook(input.rulebook, { tools, roles, mode: 'enforce', keys: true, warn: () => undefined });
  const policy = policyHash(rulebook);
  const isVisible = (tool: string, role: string | undefined): boolean => isToolAllowed(tool, role, roles);
  const plans = createPlanStore({
    mode: 'enforce',
    store,
    contentKey: () => ring,
    rulebook,
    policyHash: policy,
    isVisible,
    toolNames: new Set(names),
    now: () => clock.now(),
  });
  const quotas = createQuotas({ store, contentKey: () => ring, rulebook, policyHash: policy, now: () => clock.now() });
  const upstream = countingUpstream();
  const holds: { call: StagedCall; decision: Decision }[] = [];
  const pipeline = createPipeline({
    mode: 'enforce',
    schemas: new Map(Object.entries(input.schemas)),
    isVisible,
    rulebook,
    policyHash: policy,
    plans,
    hooks: {
      ...quotas.hooks,
      admitHold: (call, decision) => {
        holds.push({ call, decision });
        return { content: [{ type: 'text', text: HELD_TEXT }] };
      },
      ...input.hooks,
    },
    dispatch: (call, signal) => upstream.dispatch(call, signal),
  });
  const signal = new AbortController().signal;
  return {
    store,
    memory,
    rulebook,
    upstream,
    quotas,
    plans,
    holds,
    now: () => clock.now(),
    advance: (ms) => {
      time += ms;
    },
    async declare(principal, args) {
      const text = textOf(await plans.declare({ decisionId: newDecisionId(), principal, role: 'agent', args }));
      return text.startsWith('{') ? (JSON.parse(text) as Record<string, unknown>) : { text };
    },
    call: (principal, tool, args, opts = {}) =>
      pipeline({
        decisionId: newDecisionId(),
        principal,
        role: 'agent',
        tool,
        args,
        now: clock.now(),
        signal,
        ...(opts.operationId === undefined ? {} : { operationId: opts.operationId }),
      }),
  };
}

/** The text of a result. */
export function textOf(result: CallToolResult | PipelineOutcome): string {
  const answer: CallToolResult = 'stage' in result ? (result as PipelineOutcome).result : (result as CallToolResult);
  return (answer.content[0] as { text: string }).text;
}
