/**
 * Calls an HTTP upstream never got, and calls it refused with a status (21B PR
 * 5b; contracts draft 3.4, HU-O4 and HU-O6 to HU-O8).
 *
 * A real gate over the in-memory store and the SDK's own `Client`, whose
 * transport here is a fake upstream: it answers, or fails a call with the HTTP
 * transport's own error classes. `transport: 'http'` itself is still refused.
 */
import { Client } from '@modelcontextprotocol/client';
import type { CallToolResult, JSONRPCMessage, Transport } from '@modelcontextprotocol/server';
import { afterEach, describe, expect, it } from 'vitest';
import type { DeadLetterAction } from '../src/approvals/dead-letter.js';
import { connectClientBackend, filteredResult, httpStatusOf, isNoAnswer, isNotSent } from '../src/backend.js';
import type { StrictSchema } from '../src/canonical.js';
import { MCPackEngine } from '../src/core.js';
import { createGate } from '../src/gate.js';
import type { GateOptions } from '../src/gate.js';
import { HOLD_TEXTS } from '../src/holds/check-back.js';
import { createHoldStore, holdKeyOf, requestKeyOf, RESULT_RETENTION_MS, resultKeyOf } from '../src/holds/hold-store.js';
import type { CallHoldRecord } from '../src/holds/hold-store.js';
import { QUOTA_TEXTS } from '../src/pipeline/reserve.js';
import type { OperationRecord } from '../src/pipeline/reserve.js';
import type { WindowRecord } from '../src/pipeline/rolling.js';
import type { PlanRecord } from '../src/plans/plan-store.js';
import { snapshotRoleConfig } from '../src/roles.js';
import type { Rulebook } from '../src/rulebook/types.js';
import { normaliseRulebook, policyHash } from '../src/rulebook/validate.js';
import { createGateClock, createMemoryStateStore } from '../src/state/memory-store.js';
import type { CallerEvidenceRecord, CommitBatch, HoldEvent, StateStore } from '../src/state/store.js';
import { UpstreamNotSentError, UpstreamUnknownError } from '../src/transport/upstream-http.js';
import type { NotSentReason } from '../src/transport/upstream-http.js';
import { testRing, textOf } from './support/counting-upstream.js';
import { person } from './support/journal-gate.js';

const ALICE = person('person-a');
const BOB = person('person-b');
const OPS = person('person-o');
const OPS_2 = person('person-p');
const ROLE_OF: Record<string, string> = { 'person-a': 'agent', 'person-b': 'finance', 'person-o': 'ops', 'person-p': 'ops' };

/** One tool for each `sideEffects`, and one without a rulebook entry. */
const TOOLS = ['once', 'retryable', 'none', 'plain'] as const;
const RULED = ['once', 'retryable', 'none'] as const;
const SCHEMA: StrictSchema = { type: 'object', properties: { amount: { type: 'integer', minimum: 0 } }, required: ['amount'] };
const DEFINITIONS = TOOLS.map((name) => ({ name, description: name, inputSchema: SCHEMA as { type: 'object' } }));

/** Each ruled tool counts in its plan, a cumulative window and one rolling cap; from 100 a call is held. */
const RULEBOOK = {
  version: 1,
  planApproverRole: 'finance',
  planCaps: { '*': { tools: Object.fromEntries(RULED.map((tool) => [tool, { calls: 100, measure: 1_000_000 }])), maxExpiresInSeconds: 86_400 } },
  rollingCaps: [{ id: 'day', tools: [...RULED], windowSeconds: 86_400, calls: 1_000 }],
  tools: Object.fromEntries(
    RULED.map((sideEffects) => [
      sideEffects,
      {
        needsPlan: true,
        effect: 'pay',
        measure: { arg: '/amount', unit: 'cents' },
        hold: { approvalThreshold: 900_000, when: [{ id: 'pay.large', arg: '/amount', op: 'gt', value: 99 }], approverRole: 'finance' },
        sideEffects,
        handlerTimeoutMs: 60_000,
        ...(sideEffects === 'none' ? {} : { deadLetter: { role: 'ops', overrideRole: 'finance' } }),
      },
    ]),
  ),
} as unknown as Rulebook;

/** Every reason, and its words in contracts draft 3.4. */
const REASONS: readonly (readonly [NotSentReason, string])[] = [
  ['unreachable', 'the tool server could not be reached'],
  ['untrusted', 'MCPack could not verify the tool server'],
  ['session', 'the tool server did not open a new session'],
  ['tools_changed', "the tool server's tools have changed, and its operator must review them"],
];
const NOT_SENT = new UpstreamNotSentError('unreachable', 'ECONNREFUSED');
const LOST = new UpstreamUnknownError();
const DONE: CallToolResult = { content: [{ type: 'text', text: 'paid' }] };
const DECLINED: CallToolResult = { content: [{ type: 'text', text: 'declined' }], isError: true };

type Meets = Error | CallToolResult;

/** A tool server behind the SDK's client. `next` holds what the coming calls meet, in order; then each is answered `paid`. */
class FakeUpstream implements Transport {
  onmessage?: (message: JSONRPCMessage) => void;
  onclose?: () => void;
  readonly next: (Meets | Promise<Meets>)[] = [];
  /** The `tools/call` requests the server got. */
  received = 0;
  async start(): Promise<void> {}
  async close(): Promise<void> {
    this.onclose?.();
  }
  async send(message: JSONRPCMessage): Promise<void> {
    const { id, method, params } = message as { id?: number; method?: string; params?: { protocolVersion?: string } };
    if (id === undefined) return;
    let result: unknown = { tools: DEFINITIONS };
    if (method === 'initialize') result = { protocolVersion: params!.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1.0.0' } };
    if (method === 'tools/call') {
      const meets = await (this.next.shift() ?? DONE);
      if (!(meets instanceof UpstreamNotSentError)) this.received += 1;
      if (meets instanceof Error) throw meets;
      result = meets;
    }
    queueMicrotask(() => this.onmessage?.({ jsonrpc: '2.0', id, result } as JSONRPCMessage));
  }
}

const connected = (client: Client, transport: Transport) =>
  connectClientBackend(client, transport, { noTools: 'no tools', defaultServerInfo: { name: 'fake', version: '0.0.0' } });

/** A promise the test settles. */
function later<T>(): { readonly promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A text without its decision ID, which must be there. */
const plain = (result: CallToolResult): string => {
  const text = textOf(result);
  expect(text).toMatch(/ \(decision dec_[A-Za-z0-9_-]+\)$/);
  return text.replace(/ \(decision [^)]*\)$/, '');
};

/** Enforce mode without a rulebook. */
const BARE = { rulebook: undefined };

async function fixture(options: Partial<GateOptions> = {}) {
  const upstream = new FakeUpstream();
  const { backend, toolDefinitions } = await connected(new Client({ name: 'gate', version: '1.0.0' }), upstream);
  const roles = snapshotRoleConfig({ agent: { tools: [...TOOLS] }, finance: { tools: ['plain'] }, ops: { tools: ['plain'] } }, [...TOOLS], { mode: 'enforce', allowAll: false });
  // Read as in watch mode, so `plain` may have no entry: enforce mode serves such a tool only without a rulebook ({@link BARE}).
  const rulebook = normaliseRulebook(RULEBOOK, { tools: toolDefinitions, roles, mode: 'watch', keys: true, warn: () => undefined });
  const time = { t: Date.UTC(2026, 11, 28, 9) };
  const memory = createMemoryStateStore({ clock: createGateClock({ wall: () => time.t }) });
  /** While set, the store refuses every batch that settles a call or a run. */
  const journal = { refuses: false };
  const store = {
    ...memory,
    commit: async (batch: CommitBatch, opts?: Parameters<StateStore['commit']>[1]) =>
      journal.refuses && Object.keys(batch.put).some((key) => /^evidence\/.*\/(completed|uncertain)$/.test(key))
        ? { ok: false as const, conflict: 'journal_failed' }
        : memory.commit(batch, opts),
  } as StateStore;
  const keys = { content: testRing(), principal: testRing(), request: testRing() };
  const engine = new MCPackEngine(toolDefinitions, { roles });
  const gate = createGate({
    mode: 'enforce',
    engine,
    roles,
    roleOf: (p) => ROLE_OF[p.subject],
    backend,
    toolNames: new Set(TOOLS),
    serverInfo: { name: 'not-sent-test', version: '0.0.0' },
    schemas: new Map(TOOLS.map((name) => [name, SCHEMA])),
    ...('rulebook' in options ? {} : { rulebook, policyHash: policyHash(rulebook) }),
    store,
    contentKey: () => keys.content,
    principalKey: () => keys.principal,
    requestKey: () => keys.request,
    holdSweepMs: 0,
    ...options,
  });
  cleanups.push(async () => {
    gate.destroy();
    engine.destroy();
    await backend.close?.();
  });
  const signal = new AbortController().signal;
  const values = async <T>(prefix: string): Promise<T[]> => {
    const out: T[] = [];
    for await (const [, entry] of memory.scan(prefix)) out.push(entry.value as T);
    return out;
  };
  const f = {
    upstream,
    engine,
    memory,
    journal,
    advance: (ms: number) => void (time.t += ms),
    call: (tool: string, args: Record<string, unknown>, opts?: { operationId: string }) => gate.callTool(ALICE, tool, args, signal, opts),
    async plan(tool: string): Promise<string> {
      return (JSON.parse(textOf(await f.call('declare_intent', { goal: 'pay', tools: [tool] }))) as { plan_handle: string }).plan_handle;
    },
    /** One direct call that meets `meets`. */
    async direct(tool: string, meets: Meets): Promise<CallToolResult> {
      const args = tool === 'plain' ? { amount: 5 } : { amount: 5, plan_handle: await f.plan(tool) };
      upstream.next.push(meets);
      return f.call(tool, args);
    },
    async settled(): Promise<void> {
      for (let i = 0; i < 3; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        if (i > 0) await gate.runsIdle();
      }
    },
    /** A held call, approved: its first run meets `meets`, and has ended unless that is a promise. */
    async approved(tool: string, meets: Meets | Promise<Meets>): Promise<string> {
      const { hold_id } = JSON.parse(textOf(await f.call(tool, { amount: 500, plan_handle: await f.plan(tool) }))) as { hold_id: string };
      upstream.next.push(meets);
      const { statementDigest } = await f.hold(hold_id);
      expect(await gate.approvals.decide(BOB, hold_id, { decision: 'approve', statementDigest })).toEqual({ ok: true, status: 'executing' });
      if (!(meets instanceof Promise)) await f.settled();
      return hold_id;
    },
    hold: async (holdId: string) => (await memory.get<CallHoldRecord>(holdKeyOf(keys.content, holdId)))!.value,
    kept: async (holdId: string) => {
      const key = holdKeyOf(keys.content, holdId);
      return { request: (await memory.get(requestKeyOf(key))) !== undefined, result: (await memory.get(resultKeyOf(key))) !== undefined };
    },
    checkBack: (holdId: string, tool = 'once') => f.call(tool, { hold_id: holdId }),
    /** An operator's action on the hold's execution `at`; a run it starts meets `meets`. */
    async act(holdId: string, action: DeadLetterAction['action'], at = 0, meets?: Meets | Promise<Meets>, operator = OPS) {
      if (meets !== undefined) upstream.next.push(meets);
      const { executions, statementDigest } = await f.hold(holdId);
      const override = action === 'settle_not_done' ? { reason: 'the ledger shows nothing' } : {};
      const answer = await gate.approvals.act(override.reason === undefined ? operator : BOB, holdId, { action, executionId: executions[at]!.id, statementDigest, ...override });
      if (meets !== undefined && !(meets instanceof Promise)) await f.settled();
      return answer;
    },
    view: async (holdId: string) => (await gate.approvals.deadLetter(OPS, holdId))!,
    sweep: () => createHoldStore({ store: memory, contentKey: () => keys.content, principalKey: () => keys.principal, requestKey: () => keys.request, now: () => time.t }).sweep(),
    /** Calls still counted: in the plans, and in the two windows each call is charged to. */
    async charged(): Promise<{ plan: number; windows: number }> {
      const plans = await values<PlanRecord>('plan/');
      const windows = [...(await values<WindowRecord>('usage/')), ...(await values<WindowRecord>('rolling/'))];
      return {
        plan: plans.flatMap((p) => Object.values(p.used)).reduce((sum, used) => sum + used.calls, 0),
        windows: windows.flatMap((w) => w.buckets).reduce((sum, [, calls]) => sum + calls, 0),
      };
    },
    operations: async () => (await values<OperationRecord>('op/')).map((op) => op.status).sort(),
    /** What the final records of calls and runs say, without the IDs. */
    async final(): Promise<unknown[]> {
      const records = (await values<CallerEvidenceRecord>('evidence/')).filter((r) => r.phase === 'completed' || r.phase === 'uncertain');
      return records.map((r) => ({ phase: r.phase, outcome: r.outcome, rules: r.rulesFired, held: r.holdId !== null, ...(r.toolError === undefined ? {} : { toolError: r.toolError }) }));
    },
    events: async (type: HoldEvent['type']) => (await values<HoldEvent>('outbox/')).filter((e) => e.type === type).map((e) => e.status),
  };
  return f;
}

const NOTHING = { plan: 0, windows: 0 };
const ONE_CALL = { plan: 1, windows: 2 };
const UNSENT_RUN = { phase: 'completed', outcome: 'allow', rules: ['hold.failed', 'call.not_sent'], held: true };
const LOST_RUN = { phase: 'uncertain', outcome: 'allow', rules: ['hold.uncertain', 'hold.lost_reply'], held: true };

// ─── The marks ─────────────────────────────────────────────────────────────────

describe('the marks (contracts draft 3.4)', () => {
  const failing = async (error: unknown, signal = new AbortController().signal): Promise<CallToolResult> => {
    class RejectingClient extends Client {
      override callTool(): ReturnType<Client['callTool']> {
        return Promise.reject(error);
      }
    }
    const { backend } = await connected(new RejectingClient({ name: 'gate', version: '1.0.0' }), new FakeUpstream());
    cleanups.push(() => backend.close?.());
    return backend.call('once', {}, Object.freeze({ toolName: 'once', principal: ALICE, role: 'agent', signal }));
  };

  it('a call that was not sent has its reason, one answered with a status has the status, and a filtered copy keeps both', async () => {
    for (const [error, reason, status] of [[NOT_SENT, 'unreachable', undefined], [new UpstreamUnknownError(503), undefined, 503], [LOST, undefined, undefined]] as const) {
      const failure = await failing(error);
      (failure as { _meta?: unknown })._meta = { 'mcp/www_authenticate': 'x' };
      const copy = filteredResult(failure);
      expect(copy).not.toBe(failure);
      for (const result of [failure, copy]) expect([isNoAnswer(result), isNotSent(result), httpStatusOf(result)]).toEqual([true, reason, status]);
    }
  });

  it("is never `not sent` once the gate's own signal has aborted, and never for another client failure", async () => {
    const aborted = await failing(NOT_SENT, AbortSignal.abort());
    expect([isNoAnswer(aborted), isNotSent(aborted)]).toEqual([true, undefined]);
    expect(textOf(aborted)).toBe('Tool "once" failed: no answer from the tool server; the call may have run.');
    const other = await failing(new Error('Connection closed'));
    expect([isNoAnswer(other), isNotSent(other), httpStatusOf(other)]).toEqual([true, undefined, undefined]);
    expect(textOf(other)).toBe('Tool "once" failed: Connection closed');
  });
});

// ─── HU-O4 ─────────────────────────────────────────────────────────────────────

describe('HU-O4: a call that was never sent', () => {
  it.each(REASONS)('HU-O4: direct, %s: not run, its usage given back, whatever the side effects', async (reason, words) => {
    for (const tool of RULED) {
      const f = await fixture();
      const result = await f.direct(tool, new UpstreamNotSentError(reason));
      expect(result.isError).toBe(true);
      expect(plain(result)).toBe(`Not run: ${words}. Nothing was sent, and its usage was given back.`);
      expect(await f.charged()).toEqual(NOTHING);
      expect(await f.operations()).toEqual([]);
      expect(await f.final()).toEqual([{ phase: 'completed', outcome: 'deny', rules: ['quota.failed_not_sent', 'call.not_sent'], held: false }]);
      expect(f.upstream.received).toBe(0);
    }
  });

  it.each(REASONS)('HU-O4: on approval, %s: failed, no dead letter, its usage given back, and the text at once and after the result is dropped', async (reason, words) => {
    for (const tool of RULED) {
      const f = await fixture();
      const holdId = await f.approved(tool, new UpstreamNotSentError(reason));
      const hold = await f.hold(holdId);
      expect([hold.status, hold.deadLetterUntil, hold.executions[0]!.outcome, hold.executions[0]!.notSent, hold.executions[0]!.errorClass]).toEqual(['failed', undefined, 'failed', true, undefined]);
      expect(await f.kept(holdId)).toEqual({ request: false, result: true });
      expect(await f.charged()).toEqual(NOTHING);
      expect(await f.operations()).toEqual(['failed']);
      expect(await f.final()).toEqual([UNSENT_RUN]);
      expect([await f.events('hold.completed'), await f.events('hold.uncertain')]).toEqual([['failed'], []]);
      const result = await f.checkBack(holdId, tool);
      expect(result.isError).toBe(true);
      expect(plain(result)).toBe(`Not run: ${words}. Nothing was sent, and its usage was given back. This approval is used up: call the tool again to ask for a new one.`);
      f.advance(RESULT_RETENTION_MS);
      const after = JSON.parse(textOf(await f.checkBack(holdId, tool))) as { status: string; message: string };
      expect(after.status).toBe('failed');
      expect(after.message).toContain('This call was approved but never sent to the tool server, so it did not run. Its usage was given back. Call the tool again to ask for a new approval. (decision ');
    }
  });

  it('HU-O4: a tool without a rulebook entry, and every tool in watch mode', async () => {
    for (const [options, tool] of [[BARE, 'plain'], [{ mode: 'watch' }, 'plain'], [{ mode: 'watch' }, 'once']] as const) {
      const f = await fixture(options);
      f.upstream.next.push(NOT_SENT);
      expect(textOf(await f.call(tool, { amount: 5 }))).toBe(`Tool "${tool}" failed: the tool server could not be reached; nothing was sent.`);
      expect(await f.final()).toEqual([{ phase: 'completed', outcome: 'allow', rules: ['call.not_sent'], held: false }]);
    }
  });

  it("HU-O4: a connection that the client lost says nothing of what was sent: unknown, with its own texts and records", async () => {
    const f = await fixture();
    const stopped = new Error('Connection closed');
    expect(plain(await f.direct('once', stopped))).toBe(QUOTA_TEXTS.uncertain);
    expect(plain(await f.direct('none', stopped))).toBe(QUOTA_TEXTS.failed);
    const holdId = await f.approved('once', stopped);
    expect(Object.keys((await f.hold(holdId)).executions[0]!).sort()).toEqual(['attempt', 'deadline', 'errorClass', 'id', 'opKey', 'outcome', 'reservedAt', 'startedAt']);
    expect((await f.hold(holdId)).status).toBe('uncertain');
    expect(await f.charged()).toEqual({ plan: 2, windows: 4 });
    expect(await f.final()).toHaveLength(3);
    expect(await f.final()).toEqual(
      expect.arrayContaining([
        { phase: 'uncertain', outcome: 'allow', rules: ['quota.uncertain_error'], held: false },
        { phase: 'completed', outcome: 'deny', rules: ['quota.failed_error'], held: false },
        LOST_RUN,
      ]),
    );
    const bare = await fixture(BARE);
    expect(textOf(await bare.direct('plain', stopped))).toBe('Tool "plain" failed: Connection closed');
    expect(await bare.final()).toEqual([{ phase: 'completed', outcome: 'allow', rules: [], held: false }]);
  });
});

// ─── HU-O6 ─────────────────────────────────────────────────────────────────────

describe('HU-O6: an earlier attempt may have been sent', () => {
  it('HU-O6: a retryable operation that lost its reply, then a retry that is not sent: uncertain, and still charged', async () => {
    const f = await fixture();
    const args = { amount: 5, plan_handle: await f.plan('retryable') };
    for (const meets of [LOST, NOT_SENT]) {
      f.upstream.next.push(meets);
      expect(plain(await f.call('retryable', args, { operationId: 'op-1' }))).toBe(QUOTA_TEXTS.uncertain);
      expect(await f.charged()).toEqual(ONE_CALL);
      expect(await f.operations()).toEqual(['uncertain']);
    }
    expect(await f.final()).toHaveLength(2);
    expect(await f.final()).toContainEqual({ phase: 'uncertain', outcome: 'allow', rules: ['quota.uncertain_error', 'call.not_sent'], held: false });
    // The next retry still runs under the first reservation.
    expect(textOf(await f.call('retryable', args, { operationId: 'op-1' }))).toBe('paid');
    expect([await f.charged(), f.upstream.received]).toEqual([ONE_CALL, 2]);
  });

  it('HU-O6: a dead letter run again and not sent is the same dead letter again; the same operator runs it once more, and the server gets one call', async () => {
    const f = await fixture();
    const holdId = await f.approved('once', DECLINED);
    const before = await f.hold(holdId);
    f.advance(1_000);
    const sending = later<Meets>();
    const second = await f.act(holdId, 'redispatch', 0, sending.promise);
    // While it runs, a repeat gets the status and starts nothing.
    expect(await f.act(holdId, 'redispatch', 0, sending.promise)).toEqual(second);
    f.upstream.next.length = 0;
    sending.resolve(NOT_SENT);
    await f.settled();

    const back = await f.hold(holdId);
    expect([back.status, back.deadLetterUntil, back.finishedAt]).toEqual(['uncertain', before.deadLetterUntil, undefined]);
    expect(back.executions.map((e) => [e.outcome, e.notSent])).toEqual([['uncertain', undefined], ['failed', true]]);
    expect(await f.kept(holdId)).toEqual({ request: true, result: true });
    expect(await f.charged()).toEqual(ONE_CALL);
    expect(await f.events('hold.uncertain')).toHaveLength(2);
    expect(await f.final()).toContainEqual(UNSENT_RUN);
    expect((await f.view(holdId)).executions[1]).toMatchObject({ outcome: 'failed', notSent: true });
    expect((JSON.parse(textOf(await f.checkBack(holdId))) as { status: string }).status).toBe('uncertain');

    // The unsent run is not one to act on; the first one is, by the same operator too.
    expect(await f.act(holdId, 'redispatch', 1)).toEqual({ ok: false, reason: 'stale_execution' });
    expect(await f.act(holdId, 'settle_done', 1)).toEqual({ ok: false, reason: 'already_decided' });
    expect(f.upstream.received).toBe(1);
    const third = await f.act(holdId, 'redispatch', 0, DONE);
    expect(third).toMatchObject({ ok: true, status: 'executing' });
    expect(f.upstream.received).toBe(2);
    expect((await f.hold(holdId)).status).toBe('completed');
    expect(textOf(await f.checkBack(holdId))).toBe('paid');
    // Any other outcome makes it a repeat again.
    expect(await f.act(holdId, 'redispatch', 0)).toEqual({ ...third, status: 'completed' });
    expect([await f.charged(), f.upstream.received]).toEqual([{ plan: 2, windows: 4 }, 2]);
  });

  it.each([
    ['settle_done', 'completed', ONE_CALL, HOLD_TEXTS.completed],
    ['settle_not_done', 'not_done', NOTHING, HOLD_TEXTS.not_done],
  ] as const)('HU-O6: %s on the first run, after or during an unsent second one: the hold is %s', async (action, status, charged, text) => {
    for (const during of [true, false]) {
      const f = await fixture();
      const holdId = await f.approved('once', DECLINED);
      const sending = later<Meets>();
      await f.act(holdId, 'redispatch', 0, sending.promise);
      const end = async (): Promise<void> => {
        sending.resolve(NOT_SENT);
        await f.settled();
      };
      if (!during) await end();
      expect(await f.act(holdId, action)).toEqual({ ok: true, status: during ? 'executing' : status });
      f.advance(1_000);
      if (during) await end();
      const hold = await f.hold(holdId);
      expect([hold.status, hold.finishedAt! + RESULT_RETENTION_MS]).toEqual([status, hold.resultUntil]);
      if (during) expect(hold.finishedAt).toBe(hold.executions[1]!.finishedAt);
      expect(await f.kept(holdId)).toEqual({ request: false, result: false });
      expect(await f.charged()).toEqual(charged);
      expect(await f.events('hold.completed')).toEqual([status]);
      expect(textOf(await f.checkBack(holdId))).toContain(text);
    }
  });

  it.each([
    ['settle_done', 'completed', ONE_CALL],
    ['settle_not_done', 'not_done', NOTHING],
  ] as const)('HU-O6: a run found not sent after an operator settled that same run (%s): nothing changes, and nothing is given back again', async (action, status, charged) => {
    const f = await fixture();
    const sending = later<Meets>();
    const holdId = await f.approved('once', sending.promise);
    f.advance(120_000);
    expect(await f.sweep()).toMatchObject({ uncertain: 1 });
    expect(await f.act(holdId, action)).toEqual({ ok: true, status });
    const before = [await f.hold(holdId), await f.operations(), await f.final(), await f.kept(holdId), await f.events('hold.completed')];
    f.advance(1_000);
    sending.resolve(NOT_SENT);
    await f.settled();
    expect([await f.hold(holdId), await f.operations(), await f.final(), await f.kept(holdId), await f.events('hold.completed')]).toEqual(before);
    expect(await f.charged()).toEqual(charged);
    expect(textOf(await f.checkBack(holdId))).toContain(HOLD_TEXTS[status]);
  });

  it("HU-O6: the first run's late answer, during or after an unsent second one, completes the hold", async () => {
    for (const during of [true, false]) {
      const f = await fixture();
      const [answer, sending] = [later<Meets>(), later<Meets>()];
      const holdId = await f.approved('once', answer.promise);
      f.advance(120_000);
      expect(await f.sweep()).toMatchObject({ uncertain: 1, errors: 0 });
      await f.act(holdId, 'redispatch', 0, sending.promise);
      for (const [run, meets] of during ? ([[answer, DONE], [sending, NOT_SENT]] as const) : ([[sending, NOT_SENT], [answer, DONE]] as const)) {
        run.resolve(meets);
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect((await f.hold(holdId)).status).toBe('completed');
      expect(await f.charged()).toEqual(ONE_CALL);
      expect(await f.events('hold.completed')).toEqual(['completed']);
      // Its result is stored only while it decides the hold.
      expect(await f.kept(holdId)).toEqual({ request: false, result: !during });
    }
  });

  it('HU-O6: runs another copy gave up on, then found not sent in either order, end as never sent, with no further hold.uncertain event', async () => {
    for (const order of [[1, 0], [0, 1]] as const) {
      const f = await fixture();
      const runs = [later<Meets>(), later<Meets>()];
      const holdId = await f.approved('once', runs[0]!.promise);
      for (const again of [true, false]) {
        f.advance(120_000);
        expect(await f.sweep()).toMatchObject({ uncertain: 1 });
        if (again) await f.act(holdId, 'redispatch', 0, runs[1]!.promise);
      }
      for (const [at, status, charged] of [[order[0], 'uncertain', ONE_CALL], [order[1], 'failed', NOTHING]] as const) {
        runs[at]!.resolve(NOT_SENT);
        await new Promise((resolve) => setTimeout(resolve, 5));
        expect([(await f.hold(holdId)).status, await f.charged(), await f.events('hold.uncertain')]).toEqual([status, charged, ['uncertain', 'uncertain']]);
      }
      expect(await f.final()).toContainEqual(order[0] === 0 ? { ...UNSENT_RUN, rules: [...UNSENT_RUN.rules, 'hold.earlier_execution'] } : UNSENT_RUN);
      expect(plain(await f.checkBack(holdId))).toContain('This approval is used up');
    }
  });

  it('HU-O6: unsent runs count toward the limit of 8', async () => {
    const f = await fixture();
    const holdId = await f.approved('once', LOST);
    for (let run = 2; run <= 8; run += 1) expect(await f.act(holdId, 'redispatch', 0, NOT_SENT, run % 2 === 0 ? OPS : OPS_2)).toMatchObject({ ok: true, status: 'executing' });
    expect(await f.act(holdId, 'redispatch', 0)).toEqual({ ok: false, reason: 'attempt_limit' });
    expect([f.upstream.received, await f.charged()]).toEqual([1, ONE_CALL]);
  });
});

// ─── HU-O7 ─────────────────────────────────────────────────────────────────────

describe('HU-O7: a settlement the journal refuses', () => {
  it('HU-O7: no text says that usage was given back, and it stays reserved', async () => {
    const f = await fixture();
    f.journal.refuses = true;
    expect(plain(await f.direct('once', NOT_SENT))).toBe('Not run: the tool server could not be reached. Nothing was sent.');
    expect([await f.operations(), await f.charged()]).toEqual([['reserved'], ONE_CALL]);

    const holdId = await f.approved('once', NOT_SENT);
    expect(textOf(await f.checkBack(holdId))).toContain(HOLD_TEXTS.running);
    expect(await f.charged()).toEqual({ plan: 2, windows: 4 });
    // The sweep then makes it a dead letter, as after a crash.
    f.journal.refuses = false;
    f.advance(120_000);
    await f.sweep();
    const hold = await f.hold(holdId);
    expect([hold.status, hold.executions[0]!.errorClass, hold.executions[0]!.notSent]).toEqual(['uncertain', 'copy_died', undefined]);
    expect(textOf(await f.checkBack(holdId))).toContain(HOLD_TEXTS.uncertain);
  });

  it("HU-O7: a later attempt whose settlement is refused still reads as uncertain, never as not run", async () => {
    const f = await fixture();
    const args = { amount: 5, plan_handle: await f.plan('retryable') };
    f.upstream.next.push(LOST, NOT_SENT);
    await f.call('retryable', args, { operationId: 'op-1' });
    f.journal.refuses = true;
    expect(plain(await f.call('retryable', args, { operationId: 'op-1' }))).toBe(QUOTA_TEXTS.uncertain);
    expect(await f.charged()).toEqual(ONE_CALL);
  });
});

// ─── HU-O8 ─────────────────────────────────────────────────────────────────────

describe('HU-O8: HTTP statuses, and analytics', () => {
  it('HU-O8: each text names the status, no record has toolError, and usage is settled as without one', async () => {
    const f = await fixture();
    const answered = (status: number) => new UpstreamUnknownError(status);
    for (const tool of ['once', 'retryable'] as const) {
      expect(plain(await f.direct(tool, answered(429)))).toBe('Outcome unknown: the tool server answered HTTP 429 instead of a result. The call may have run, and its usage stays reserved.');
    }
    expect(plain(await f.direct('none', answered(401)))).toBe('Failed: the tool server answered HTTP 401 instead of a result.');
    expect(await f.charged()).toEqual({ plan: 2, windows: 4 });
    const bare = await fixture(BARE);
    expect(textOf(await bare.direct('plain', answered(503)))).toBe('Tool "plain" failed: the tool server answered HTTP 503 instead of a result; the call may have run.');
    expect(textOf(await bare.direct('plain', LOST))).toBe('Tool "plain" failed: no answer from the tool server; the call may have run.');
    expect(plain(await f.direct('once', LOST))).toBe(QUOTA_TEXTS.uncertain);
    expect(plain(await f.direct('none', LOST))).toBe(QUOTA_TEXTS.failed);
    const final = [...(await f.final()), ...(await bare.final())];
    expect(final).toHaveLength(7);
    for (const record of final) {
      expect(record).not.toHaveProperty('toolError');
      expect((record as { rules: string[] }).rules).not.toContain('call.not_sent');
    }
  });

  it("HU-O8: on approval, the status is in the operator's view, and nothing is stored", async () => {
    const f = await fixture();
    const holdId = await f.approved('once', new UpstreamUnknownError(502));
    expect((await f.view(holdId)).executions).toMatchObject([{ outcome: 'uncertain', errorClass: 'lost_reply', httpStatus: 502 }]);
    expect((await f.view(holdId)).executions[0]).not.toHaveProperty('notSent');
    expect(await f.kept(holdId)).toEqual({ request: true, result: false });
    expect(await f.final()).toEqual([LOST_RUN]);
    expect((JSON.parse(textOf(await f.checkBack(holdId))) as { message: string }).message).toContain(HOLD_TEXTS.uncertain);
    const read = await f.approved('none', new UpstreamUnknownError(401));
    expect((await f.hold(read)).executions).toMatchObject([{ outcome: 'failed', httpStatus: 401 }]);
    expect((await f.final()).some((record) => Object.hasOwn(record as object, 'toolError'))).toBe(false);
  });

  it('HU-O8: analytics leave out unsent calls, with evidence and without', async () => {
    for (const options of [BARE, { mode: 'watch' }, { ...BARE, recordsEvidence: false }] as const) {
      const f = await fixture(options);
      for (const meets of [NOT_SENT, DONE, new UpstreamUnknownError(503)]) await f.direct('plain', meets);
      expect(f.engine.getAnalytics().calls.map((c) => c.tool)).toEqual(['plain', 'plain']);
    }
    const f = await fixture();
    await f.direct('once', NOT_SENT);
    await f.approved('once', NOT_SENT);
    expect(f.engine.getAnalytics().calls).toEqual([]);
  });
});
