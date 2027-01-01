/**
 * 20-FIX-2: a call that passes its handler timeout stays uncertain until the
 * tool itself answers. The same scenarios run in build, wrap and proxy mode,
 * on a direct call and on a run on approval:
 * - **never answers:** the tool ignores the gate's abort and never answers;
 * - **answers late:** the tool answers after the timeout. In build mode the
 *   handler ignores its signal and answers when the test lets it. In wrap and
 *   proxy mode the timeout cancels the request (`notifications/cancelled`),
 *   and the tool answers once that arrives: the SDK server sends nothing for
 *   a cancelled request, and the SDK client ignores an answer after the
 *   abort, so MCPack never sees it.
 *
 * What the quota step writes (the operation, evidence) and what the hold
 * store writes (the execution, the stored result, evidence, events) is read
 * back from the store. Signed text: ADR-003 §5.4 and §5.10 (an unknown
 * outcome stays uncertain; its error class never upstream text) and
 * `20-CONTRACTS-DRAFT.md` §4.3 ("a handler timeout or a lost reply after
 * `uncertain` stays dropped"). Build mode is the reference.
 *
 * A real gate over the in-memory store. Handler timeouts are 50 ms of real
 * time: these tests are about the timeout itself. Nothing else waits on a
 * timer; a hanging tool is released by the test or never answers.
 */
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { Server } from '@modelcontextprotocol/server';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { createBuildBackend, createWrapBackend, isNoAnswer, stoppedText } from '../src/backend.js';
import type { BuildToolDefinition, GateHandlerContext, ToolBackend } from '../src/backend.js';
import type { StrictSchema } from '../src/canonical.js';
import type { Principal } from '../src/contracts.js';
import { MCPackEngine } from '../src/core.js';
import { createGate } from '../src/gate.js';
import type { Gate } from '../src/gate.js';
import { RUN_DEADLINE_MARGIN_MS, RUN_FAILED_TEXT } from '../src/approvals/run.js';
import { createHoldStore, holdKeyOf, resultKeyOf } from '../src/holds/hold-store.js';
import type { CallHoldRecord } from '../src/holds/hold-store.js';
import { operationKeyOf, QUOTA_TEXTS } from '../src/pipeline/reserve.js';
import type { OperationRecord } from '../src/pipeline/reserve.js';
import { createProxyBackend, readUpstreams } from '../src/proxy.js';
import type { ProxyUpstream } from '../src/proxy.js';
import { snapshotRoleConfig } from '../src/roles.js';
import type { Rulebook } from '../src/rulebook/types.js';
import { normaliseRulebook, policyHash } from '../src/rulebook/validate.js';
import { createGateClock, createMemoryStateStore } from '../src/state/memory-store.js';
import type { MemoryStateStore } from '../src/state/memory-store.js';
import type { CallerEvidenceRecord, HoldEvent } from '../src/state/store.js';
import type { ToolDefinition } from '../src/types.js';
import { testRing, textOf } from './support/counting-upstream.js';
import { testPrincipal } from './support/gate-harness.js';

const FIXTURE = fileURLToPath(new URL('./support/proxy-upstream.mjs', import.meta.url));
/** Every test: generous, for slow CI runners and a loaded machine (proxy mode spawns its upstream). */
const TEST_TIMEOUT = 30_000;
const HANDLER_TIMEOUT_MS = 50;

const person = (subject: string): Principal =>
  testPrincipal({ kind: 'verified', issuer: 'https://issuer.example.com', subject, clientId: `${subject}-app`, tenant: 'corp/t1' });
/** The caller (role agent), and BOB, who approves for finance. */
const ALICE = person('person-a');
const BOB = person('person-b');
const ROLE_OF: Record<string, string> = { 'person-a': 'agent', 'person-b': 'finance' };

/** The proxy fixture's two tools, which every mode serves: `echo` is called directly, `issue_refund` is held. */
const SCHEMAS: Record<string, StrictSchema> = {
  echo: { type: 'object', properties: { text: { type: 'string' } } },
  issue_refund: {
    type: 'object',
    properties: { invoice_id: { type: 'string' }, amount: { type: 'integer', minimum: 0 } },
    required: ['invoice_id', 'amount'],
  },
};
const NAMES = Object.keys(SCHEMAS);

const RULEBOOK: Rulebook = {
  version: 1,
  tools: {
    echo: { needsPlan: false, effect: 'send', sideEffects: 'once', handlerTimeoutMs: HANDLER_TIMEOUT_MS },
    issue_refund: {
      needsPlan: false,
      effect: 'refund',
      hold: { approvalThreshold: 0, approverRole: 'finance' },
      sideEffects: 'once',
      handlerTimeoutMs: HANDLER_TIMEOUT_MS,
    },
  },
  planApproverRole: 'finance',
  planCaps: { '*': { tools: {}, maxExpiresInSeconds: 3600 } },
};

type Mode = 'build' | 'wrap' | 'proxy';
/**
 * What the tool does once the call reaches it:
 * - `never`: never answers;
 * - `late`: answers after the timeout (build: when the test releases it; wrap and proxy: once its request is cancelled);
 * - build only, once its signal aborts: `rethrow` throws exactly the gate's abort reason, as `ctx.signal.throwIfAborted()`
 *   or a `fetch` given the signal does; `own-error` throws an error of its own; `stop` answers on its own;
 * - build only: `throw` throws an error of its own at once.
 */
type Behaviour = 'never' | 'late' | 'rethrow' | 'own-error' | 'stop' | 'throw';

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
/** Let every settlement already started finish: the memory store and the in-memory transport answer within a few turns. */
async function quiet(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await tick();
}

const dir = mkdtempSync(join(tmpdir(), 'mcpack-timeout-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface LogEvent {
  readonly event: string;
  readonly pid?: number;
  readonly name?: string;
  readonly requestId?: number;
}

function events(log: string): LogEvent[] {
  if (!existsSync(log)) return [];
  return readFileSync(log, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as LogEvent);
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** What the tool's side saw: its calls, and the cancellations that reached it. */
interface Upstream {
  readonly backend: ToolBackend;
  readonly toolDefinitions: readonly ToolDefinition[];
  /** What stands in front of each tool's name at the gate: the server's ID and a dot in proxy mode, else nothing. */
  readonly prefix?: string;
  /** Calls of `tool` the tool's side received. */
  calls(tool: string): number;
  /** Cancellations that reached the tool's side (build mode: aborted handler signals). */
  cancelled(): number;
  /** Build mode: let a hanging handler answer now. Other modes: nothing (the tool answers on its cancellation). */
  release(): void;
  /** Wait until whatever the tool sends after the timeout has reached MCPack. */
  drained(): Promise<void>;
  /** Lose the connection mid-call (20-FIX-3): wrap closes the wrapped server; proxy kills the upstream. Build mode has none. */
  exit(): Promise<void>;
}

/** Every context a build handler was given, in order (21A-22: `meta` and `reportProgress`); cleared after each test. */
const seenContexts: GateHandlerContext[] = [];
afterEach(() => {
  seenContexts.length = 0;
});

/** Build mode: handlers that ignore the gate's signal; `late` answers when the test releases it. */
function buildUpstream(tool: string, behaviour: Behaviour): Upstream {
  const counts = new Map<string, number>();
  const signals: AbortSignal[] = [];
  let waiting: (() => void)[] = [];
  const tools: BuildToolDefinition[] = NAMES.map((name) => ({
    name,
    description: name,
    inputSchema: SCHEMAS[name] as BuildToolDefinition['inputSchema'],
    handler: (_args: Record<string, unknown>, ctx: GateHandlerContext) => {
      counts.set(name, (counts.get(name) ?? 0) + 1);
      signals.push(ctx.signal);
      seenContexts.push(ctx);
      // The progress a live call asked for: one report now (21A-22); `ctx.reportProgress` is absent on a run.
      ctx.reportProgress?.(1, 2);
      if (name !== tool) return `done ${name}`;
      if (behaviour === 'never') return new Promise<never>(() => undefined);
      if (behaviour === 'late') return new Promise<string>((resolve) => waiting.push(() => resolve(`late ${name}`)));
      if (behaviour === 'throw') throw new Error('card declined');
      return new Promise<string>((resolve, reject) =>
        ctx.signal.addEventListener(
          'abort',
          () => {
            if (behaviour === 'rethrow') reject(ctx.signal.reason);
            else if (behaviour === 'own-error') reject(new Error('card declined'));
            else resolve(`stopped ${name}`);
          },
          { once: true },
        ),
      );
    },
  }));
  const built = createBuildBackend(tools);
  return {
    ...built,
    calls: (name) => counts.get(name) ?? 0,
    cancelled: () => signals.filter((signal) => signal.aborted).length,
    release() {
      for (const go of waiting.splice(0)) go();
      waiting = [];
    },
    drained: quiet,
    exit: () => Promise.reject(new Error('build mode has no connection to lose')),
  };
}

/** Wrap mode: an SDK server whose tool never answers, or answers once its request is cancelled. */
async function wrapUpstream(tool: string, behaviour: Behaviour): Promise<Upstream> {
  const counts = new Map<string, number>();
  let cancelled = 0;
  const server = new Server({ name: 'wrapped', version: '1.0.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler('tools/list', () => ({
    tools: NAMES.map((name) => ({ name, description: name, inputSchema: SCHEMAS[name] })) as never,
  }));
  server.setRequestHandler('tools/call', (request, ctx) => {
    const name = request.params.name;
    counts.set(name, (counts.get(name) ?? 0) + 1);
    const signal = ctx.mcpReq.signal;
    signal.addEventListener('abort', () => (cancelled += 1), { once: true });
    if (name !== tool) return { content: [{ type: 'text', text: `done ${name}` }] };
    if (behaviour === 'never') return new Promise<never>(() => undefined);
    // An answer after the cancellation: the SDK server doesn't send it.
    return new Promise((resolve) =>
      signal.addEventListener('abort', () => resolve({ content: [{ type: 'text', text: `late ${name}` }] }), { once: true }),
    );
  });
  const wrapped = await createWrapBackend(server);
  cleanups.push(() => wrapped.backend.close?.());
  return {
    backend: wrapped.backend,
    toolDefinitions: wrapped.toolDefinitions,
    calls: (name) => counts.get(name) ?? 0,
    cancelled: () => cancelled,
    release: () => undefined,
    drained: quiet,
    exit: () => server.close(),
  };
}

/** Proxy mode: the stdio fixture with `--hang=<tool>` or `--late=<tool>`. */
async function proxyUpstream(tool: string, behaviour: Behaviour): Promise<Upstream> {
  const log = join(dir, `${randomBytes(6).toString('hex')}.log`);
  const flag = behaviour === 'never' ? `--hang=${tool}` : `--late=${tool}`;
  const proxied = await createProxyBackend((readUpstreams([{ id: 'payments', transport: 'stdio', command: process.execPath, args: [FIXTURE, `--log=${log}`, flag] }]) as ProxyUpstream));
  cleanups.push(async () => {
    await proxied.backend.close?.();
    const pid = events(log).find((event) => event.event === 'start')?.pid;
    if (pid !== undefined) await vi.waitFor(() => expect(alive(pid)).toBe(false), { timeout: 20_000, interval: 25 });
  });
  const calls = (name: string): number => events(log).filter((event) => event.event === 'call' && event.name === name).length;
  return {
    backend: proxied.backend,
    toolDefinitions: proxied.toolDefinitions,
    prefix: 'payments.',
    calls,
    cancelled: () => events(log).filter((event) => event.event === 'cancelled').length,
    release: () => undefined,
    async drained() {
      // The cancellation reached the upstream, and a late answer was written.
      await vi.waitFor(
        () => {
          expect(events(log).some((event) => event.event === 'cancelled')).toBe(true);
          if (behaviour === 'late') expect(events(log).some((event) => event.event === 'late-answer')).toBe(true);
        },
        { timeout: 20_000, interval: 10 },
      );
      // The upstream answers in order: once a later call's answer is back, MCPack has read the late one too.
      const ctx: GateHandlerContext = Object.freeze({ toolName: 'payments.note', principal: ALICE, role: 'agent', signal: new AbortController().signal });
      expect(textOf(await proxied.backend.call('payments.note', {}, ctx))).toBe('noted');
      await quiet();
    },
    async exit() {
      const pid = events(log).find((event) => event.event === 'start')?.pid;
      expect(pid).toBeTypeOf('number');
      process.kill(pid!, 'SIGKILL');
    },
  };
}

async function upstreamFor(mode: Mode, tool: string, behaviour: Behaviour): Promise<Upstream> {
  if (mode === 'build') return buildUpstream(tool, behaviour);
  if (behaviour !== 'never' && behaviour !== 'late') throw new Error(`a ${mode} upstream can't ${behaviour}`);
  if (mode === 'wrap') return wrapUpstream(tool, behaviour);
  return proxyUpstream(tool, behaviour);
}

type ToolRule = Rulebook['tools'][string];

/** A real gate over the in-memory store with `upstream` as its backend; `rules` change the two tools' rules. */
function fixture(upstream: Upstream, rules: Readonly<Record<string, Partial<ToolRule>>> = {}) {
  const full = (name: string): string => `${upstream.prefix ?? ''}${name}`;
  const names = NAMES.map(full);
  const roles = snapshotRoleConfig({ agent: { tools: names }, finance: { tools: [] } }, names, { mode: 'enforce', allowAll: false });
  // The proxy fixture's other tools (never called) need an entry too.
  const others = upstream.toolDefinitions.filter((tool) => !names.includes(tool.name)).map((tool) => [tool.name, { needsPlan: false }] as const);
  const served = NAMES.map((name) => [full(name), { ...RULEBOOK.tools[name], ...rules[name] } as ToolRule] as const);
  const rulebook: Rulebook = { ...RULEBOOK, tools: Object.fromEntries([...served, ...others]) };
  const rb = normaliseRulebook(rulebook, { tools: upstream.toolDefinitions, roles, mode: 'enforce', keys: true, warn: () => undefined });
  const engine = new MCPackEngine(upstream.toolDefinitions, { roles });
  let t = Date.UTC(2026, 11, 11, 9);
  const memory: MemoryStateStore = createMemoryStateStore({ clock: createGateClock({ wall: () => t }) });
  const content = testRing();
  const principal = testRing();
  const request = testRing();
  const gate: Gate = createGate({
    mode: 'enforce',
    engine,
    roles,
    roleOf: (p) => ROLE_OF[p.subject],
    backend: upstream.backend,
    toolNames: new Set(names),
    serverInfo: { name: 'timeout-test', version: '0.0.0' },
    schemas: new Map(NAMES.map((name) => [full(name), SCHEMAS[name]!])),
    rulebook: rb,
    policyHash: policyHash(rb),
    store: memory,
    contentKey: () => content,
    principalKey: () => principal,
    requestKey: () => request,
    holdSweepMs: 0,
  });
  cleanups.push(() => {
    gate.destroy();
    engine.destroy();
  });
  const signal = new AbortController().signal;
  const f = {
    gate,
    memory,
    /** Move the gate clock forward (the handler timeout is real time). */
    advance(ms: number) {
      t += ms;
    },
    /** One pass of the hold sweep, as the sweep duty runs it. */
    sweep: () => createHoldStore({ store: memory, contentKey: () => content, principalKey: () => principal, requestKey: () => request, now: () => t }).sweep(),
    /** A call of a tool by its server's own name; `caller` is the caller's signal (default: one never aborted). */
    call: (principal: Principal, tool: string, args: Record<string, unknown>, operationId?: string, caller: AbortSignal = signal): Promise<CallToolResult> =>
      gate.callTool(principal, full(tool), args, caller, operationId === undefined ? {} : { operationId }),
    async operation(operationId: string): Promise<OperationRecord | undefined> {
      return (await memory.get<OperationRecord>(operationKeyOf(content, ALICE, operationId)))?.value;
    },
    async hold(holdId: string): Promise<CallHoldRecord> {
      return (await memory.get<CallHoldRecord>(holdKeyOf(content, holdId)))!.value;
    },
    async storedResult(holdId: string): Promise<unknown> {
      return (await memory.get(resultKeyOf(holdKeyOf(content, holdId))))?.value;
    },
    async evidence(tool: string): Promise<CallerEvidenceRecord[]> {
      const out: CallerEvidenceRecord[] = [];
      for await (const [, entry] of memory.scan('evidence/')) {
        const record = entry.value as CallerEvidenceRecord;
        if (record.tool === full(tool)) out.push(record);
      }
      return out;
    },
    async events(): Promise<HoldEvent[]> {
      const out: HoldEvent[] = [];
      for await (const [, entry] of memory.scan('outbox/')) out.push(entry.value as HoldEvent);
      return out;
    },
    async held(): Promise<string> {
      const reply = JSON.parse(textOf(await f.call(ALICE, 'issue_refund', { invoice_id: 'inv-42', amount: 1 }))) as { status: string; hold_id: string };
      expect(reply.status).toBe('held');
      return reply.hold_id;
    },
    async approve(holdId: string): Promise<void> {
      const { statementDigest } = await f.hold(holdId);
      expect(await gate.approvals.decide(BOB, holdId, { decision: 'approve', statementDigest })).toEqual({ ok: true, status: 'executing' });
    },
    /** Wait for the run in flight, past its handler timeout. */
    async runsSettled(): Promise<void> {
      for (let i = 0; i < 3; i += 1) {
        await tick();
        await gate.runsIdle();
      }
    },
  };
  return f;
}

const DEC = / \(decision dec_[A-Za-z0-9_-]{22}\)$/;
const plain = (text: string): string => text.replace(DEC, '');
/** The memory store assigns no evidenceSeq (only the journal does), so records are compared in §3.5's order of phases. */
const PHASE_ORDER = ['authorized', 'uncertain', 'completed'];
const phasesOf = (records: readonly CallerEvidenceRecord[]): [string, readonly string[]][] =>
  records
    .map((e): [string, readonly string[]] => [e.phase, e.rulesFired])
    .sort(([a], [b]) => PHASE_ORDER.indexOf(a) - PHASE_ORDER.indexOf(b));

// ─── A direct call ────────────────────────────────────────────────────────────

/** A direct call of `echo` under a named operation, past its timeout; the tool then answers late or never. */
async function timedOutDirectCall(mode: Mode, behaviour: Behaviour) {
  const upstream = await upstreamFor(mode, 'echo', behaviour);
  const f = fixture(upstream);
  const answer = await f.call(ALICE, 'echo', { text: 'hi' }, 'op-1');
  expect(plain(textOf(answer))).toBe(QUOTA_TEXTS.uncertain);
  upstream.release();
  await upstream.drained();
  return { f, upstream };
}

describe('20-FIX-2: a direct call past its handler timeout', () => {
  it('build, the handler never answers: the operation stays uncertain; evidence: authorized, then uncertain (quota.uncertain_timeout)', async () => {
    const { f, upstream } = await timedOutDirectCall('build', 'never');
    expect((await f.operation('op-1'))?.status).toBe('uncertain');
    expect(phasesOf(await f.evidence('echo'))).toEqual([
      ['authorized', ['quota.reserved']],
      ['uncertain', ['quota.uncertain_timeout']],
    ]);
    // The handler's signal was aborted at the timeout.
    expect(upstream.cancelled()).toBe(1);
    // A retry of the operation gets the uncertain answer and runs nothing (D-18-44).
    expect(plain(textOf(await f.call(ALICE, 'echo', { text: 'hi' }, 'op-1')))).toBe(QUOTA_TEXTS.uncertain);
    expect(upstream.calls('echo')).toBe(1);
  }, TEST_TIMEOUT);

  it('build, the handler answers after the timeout: its answer settles the operation (quota.completed_late), and a retry returns it', async () => {
    const { f, upstream } = await timedOutDirectCall('build', 'late');
    expect((await f.operation('op-1'))?.status).toBe('completed');
    expect(phasesOf(await f.evidence('echo'))).toEqual([
      ['authorized', ['quota.reserved']],
      ['uncertain', ['quota.uncertain_timeout']],
      ['completed', ['quota.completed_late']],
    ]);
    expect(textOf(await f.call(ALICE, 'echo', { text: 'hi' }, 'op-1'))).toBe('late echo');
    expect(upstream.calls('echo')).toBe(1);
  }, TEST_TIMEOUT);

  it("build, the handler throws the gate's own abort reason after the timeout: no answer; the operation stays uncertain, and a retry runs nothing", async () => {
    const { f, upstream } = await timedOutDirectCall('build', 'rethrow');
    expect(upstream.cancelled()).toBe(1);
    expect((await f.operation('op-1'))?.status).toBe('uncertain');
    expect(phasesOf(await f.evidence('echo'))).toEqual([
      ['authorized', ['quota.reserved']],
      ['uncertain', ['quota.uncertain_timeout']],
    ]);
    expect(plain(textOf(await f.call(ALICE, 'echo', { text: 'hi' }, 'op-1')))).toBe(QUOTA_TEXTS.uncertain);
    expect(upstream.calls('echo')).toBe(1);
  }, TEST_TIMEOUT);

  it('build, the handler throws an error of its own after the timeout: that is its answer (quota.completed_late), and a retry returns it', async () => {
    const { f, upstream } = await timedOutDirectCall('build', 'own-error');
    expect((await f.operation('op-1'))?.status).toBe('completed');
    expect(phasesOf(await f.evidence('echo'))).toEqual([
      ['authorized', ['quota.reserved']],
      ['uncertain', ['quota.uncertain_timeout']],
      ['completed', ['quota.completed_late']],
    ]);
    expect(textOf(await f.call(ALICE, 'echo', { text: 'hi' }, 'op-1'))).toBe('Tool "echo" failed: card declined');
    expect(upstream.calls('echo')).toBe(1);
  }, TEST_TIMEOUT);

  for (const mode of ['wrap', 'proxy'] as const) {
    for (const behaviour of ['never', 'late'] as const) {
      const what = behaviour === 'never' ? 'the tool never answers' : 'the tool answers after its cancellation';
      it(
        `${mode}, ${what}: MCPack's own abort is no answer; the operation stays uncertain, with no completed record, and a retry runs nothing`,
        async () => {
          const { f, upstream } = await timedOutDirectCall(mode, behaviour);
          // The timeout cancelled the request upstream.
          expect(upstream.cancelled()).toBe(1);
          expect((await f.operation('op-1'))?.status).toBe('uncertain');
          expect(phasesOf(await f.evidence('echo'))).toEqual([
            ['authorized', ['quota.reserved']],
            ['uncertain', ['quota.uncertain_timeout']],
          ]);
          // The operation waits for the operator: the retry gets the uncertain answer, never MCPack's abort text as the tool's.
          expect(plain(textOf(await f.call(ALICE, 'echo', { text: 'hi' }, 'op-1')))).toBe(QUOTA_TEXTS.uncertain);
          expect(upstream.calls('echo')).toBe(1);
        },
        TEST_TIMEOUT,
      );
    }
  }
});

// ─── A run on approval ────────────────────────────────────────────────────────

/** A held `issue_refund`, approved, run past its timeout; the tool then answers late or never. */
async function timedOutRun(mode: Mode, behaviour: Behaviour) {
  const upstream = await upstreamFor(mode, 'issue_refund', behaviour);
  const f = fixture(upstream);
  const holdId = await f.held();
  await f.approve(holdId);
  await f.runsSettled();
  upstream.release();
  await upstream.drained();
  await f.runsSettled();
  return { f, upstream, holdId };
}

describe('20-FIX-2: a run on approval past its handler timeout', () => {
  it('build, the handler never answers: the execution stays uncertain (handler_timeout), nothing stored, one hold.uncertain event', async () => {
    const { f, upstream, holdId } = await timedOutRun('build', 'never');
    const record = await f.hold(holdId);
    expect(record.status).toBe('uncertain');
    expect(record.executions).toEqual([expect.objectContaining({ outcome: 'uncertain', errorClass: 'handler_timeout' })]);
    expect(await f.storedResult(holdId)).toBeUndefined();
    expect(phasesOf((await f.evidence('issue_refund')).filter((e) => e.phase === 'uncertain'))).toEqual([['uncertain', ['hold.uncertain', 'hold.handler_timeout']]]);
    expect((await f.events()).filter((e) => e.type === 'hold.uncertain')).toHaveLength(1);
    expect(upstream.cancelled()).toBe(1);
    expect(upstream.calls('issue_refund')).toBe(1);
  }, TEST_TIMEOUT);

  it('build, the handler answers after the timeout: its answer completes the execution and the hold, and the check-back returns it', async () => {
    const { f, upstream, holdId } = await timedOutRun('build', 'late');
    const record = await f.hold(holdId);
    expect(record.status).toBe('completed');
    expect(record.executions).toEqual([expect.objectContaining({ outcome: 'completed', errorClass: 'handler_timeout' })]);
    expect(phasesOf((await f.evidence('issue_refund')).filter((e) => e.phase === 'completed' || e.phase === 'uncertain'))).toEqual([
      ['uncertain', ['hold.uncertain', 'hold.handler_timeout']],
      ['completed', ['hold.completed']],
    ]);
    expect(textOf(await f.call(ALICE, 'issue_refund', { hold_id: holdId }))).toBe('late issue_refund');
    expect(upstream.calls('issue_refund')).toBe(1);
  }, TEST_TIMEOUT);

  it("build, the handler throws the gate's own abort reason after the timeout: no answer; the execution stays uncertain (handler_timeout), nothing stored, no hold.after_uncertain record", async () => {
    const { f, upstream, holdId } = await timedOutRun('build', 'rethrow');
    expect(upstream.cancelled()).toBe(1);
    const record = await f.hold(holdId);
    expect(record.status).toBe('uncertain');
    expect(record.executions).toEqual([expect.objectContaining({ outcome: 'uncertain', errorClass: 'handler_timeout' })]);
    expect(await f.storedResult(holdId)).toBeUndefined();
    expect(phasesOf((await f.evidence('issue_refund')).filter((e) => e.phase === 'uncertain' || e.phase === 'completed'))).toEqual([
      ['uncertain', ['hold.uncertain', 'hold.handler_timeout']],
    ]);
    expect((await f.events()).filter((e) => e.type === 'hold.uncertain')).toHaveLength(1);
    expect(upstream.calls('issue_refund')).toBe(1);
  }, TEST_TIMEOUT);

  it('build, the handler throws an error of its own after the timeout: a tool error (§4.3 (a)): tool_error, the error stored, one hold.after_uncertain record, still one hold.uncertain event', async () => {
    const { f, upstream, holdId } = await timedOutRun('build', 'own-error');
    const record = await f.hold(holdId);
    expect(record.status).toBe('uncertain');
    expect(record.executions).toEqual([expect.objectContaining({ outcome: 'uncertain', errorClass: 'tool_error' })]);
    expect(await f.storedResult(holdId)).toBeDefined();
    const uncertain = phasesOf((await f.evidence('issue_refund')).filter((e) => e.phase === 'uncertain' || e.phase === 'completed'));
    expect(uncertain).toHaveLength(2);
    expect(uncertain).toEqual(
      expect.arrayContaining([
        ['uncertain', ['hold.uncertain', 'hold.handler_timeout']],
        ['uncertain', ['hold.uncertain', 'hold.tool_error', 'hold.after_uncertain']],
      ]),
    );
    expect((await f.events()).filter((e) => e.type === 'hold.uncertain')).toHaveLength(1);
    expect(upstream.calls('issue_refund')).toBe(1);
  }, TEST_TIMEOUT);

  for (const mode of ['wrap', 'proxy'] as const) {
    for (const behaviour of ['never', 'late'] as const) {
      const what = behaviour === 'never' ? 'the tool never answers' : 'the tool answers after its cancellation';
      it(
        `${mode}, ${what}: MCPack's own abort is no answer; the execution stays uncertain (handler_timeout), nothing stored, no hold.after_uncertain record, one hold.uncertain event`,
        async () => {
          const { f, upstream, holdId } = await timedOutRun(mode, behaviour);
          expect(upstream.cancelled()).toBe(1);
          const record = await f.hold(holdId);
          expect(record.status).toBe('uncertain');
          expect(record.executions).toEqual([expect.objectContaining({ outcome: 'uncertain', errorClass: 'handler_timeout' })]);
          // The operator never sees MCPack's abort text as the tool's error.
          expect(await f.storedResult(holdId)).toBeUndefined();
          const records = await f.evidence('issue_refund');
          expect(phasesOf(records.filter((e) => e.phase === 'uncertain' || e.phase === 'completed'))).toEqual([
            ['uncertain', ['hold.uncertain', 'hold.handler_timeout']],
          ]);
          expect((await f.events()).filter((e) => e.type === 'hold.uncertain')).toHaveLength(1);
          expect(upstream.calls('issue_refund')).toBe(1);
        },
        TEST_TIMEOUT,
      );
    }
  }
});

// ─── A caller's cancellation ──────────────────────────────────────────────────

/** A direct call of `echo` under a named operation, whose caller cancels once the tool has it. */
async function cancelledDirectCall(mode: Mode, behaviour: Behaviour) {
  const upstream = await upstreamFor(mode, 'echo', behaviour);
  const f = fixture(upstream);
  const caller = new AbortController();
  const answer = f.call(ALICE, 'echo', { text: 'hi' }, 'op-1', caller.signal);
  await vi.waitFor(() => expect(upstream.calls('echo')).toBe(1), { timeout: 20_000, interval: 5 });
  caller.abort(new Error('the caller went away'));
  const text = plain(textOf(await answer));
  await upstream.drained();
  return { f, upstream, text };
}

describe("20-FIX-2: a direct call whose caller cancels it (the tool doesn't answer of its own)", () => {
  it('build, the handler ignores the cancellation and never answers (reference): its handler timeout decides, uncertain (quota.uncertain_timeout)', async () => {
    const { f, upstream, text } = await cancelledDirectCall('build', 'never');
    expect(text).toBe(QUOTA_TEXTS.uncertain);
    expect(upstream.cancelled()).toBe(1);
    expect((await f.operation('op-1'))?.status).toBe('uncertain');
    expect(phasesOf(await f.evidence('echo'))).toEqual([
      ['authorized', ['quota.reserved']],
      ['uncertain', ['quota.uncertain_timeout']],
    ]);
    expect(plain(textOf(await f.call(ALICE, 'echo', { text: 'hi' }, 'op-1')))).toBe(QUOTA_TEXTS.uncertain);
    expect(upstream.calls('echo')).toBe(1);
  }, TEST_TIMEOUT);

  it('build, the handler answers on its own once cancelled (reference): its answer settles (quota.completed), and a retry returns it', async () => {
    const { f, upstream, text } = await cancelledDirectCall('build', 'stop');
    expect(text).toBe('stopped echo');
    expect((await f.operation('op-1'))?.status).toBe('completed');
    expect(phasesOf(await f.evidence('echo'))).toEqual([
      ['authorized', ['quota.reserved']],
      ['completed', ['quota.completed']],
    ]);
    expect(textOf(await f.call(ALICE, 'echo', { text: 'hi' }, 'op-1'))).toBe('stopped echo');
    expect(upstream.calls('echo')).toBe(1);
  }, TEST_TIMEOUT);

  for (const [mode, behaviour] of [['build', 'rethrow'], ['wrap', 'never'], ['proxy', 'never']] as const) {
    const what = mode === 'build' ? "the handler throws the gate's abort reason" : 'the tool never answers';
    it(
      `${mode}, ${what}: MCPack's own abort is no answer; uncertain (quota.uncertain_error), not completed, and a retry never returns MCPack's text`,
      async () => {
        const { f, upstream, text } = await cancelledDirectCall(mode, behaviour);
        expect(text).toBe(QUOTA_TEXTS.uncertain);
        expect(upstream.cancelled()).toBe(1);
        expect((await f.operation('op-1'))?.status).toBe('uncertain');
        expect(phasesOf(await f.evidence('echo'))).toEqual([
          ['authorized', ['quota.reserved']],
          ['uncertain', ['quota.uncertain_error']],
        ]);
        // The operation waits for the operator: a retry gets the uncertain answer and runs nothing (D-18-44).
        const retry = textOf(await f.call(ALICE, 'echo', { text: 'hi' }, 'op-1'));
        expect(plain(retry)).toBe(QUOTA_TEXTS.uncertain);
        expect(retry).not.toContain('failed');
        expect(upstream.calls('echo')).toBe(1);
      },
      TEST_TIMEOUT,
    );
  }
});

// ─── The connection lost mid-call (20-FIX-3) ─────────────────────────────────

/** A handler timeout long enough that only the lost connection, or the sweep, decides. */
const LONG_TIMEOUT_MS = 20_000;
const longRules = (sideEffects: 'once' | 'none') => ({
  echo: { handlerTimeoutMs: LONG_TIMEOUT_MS, sideEffects },
  issue_refund: { handlerTimeoutMs: LONG_TIMEOUT_MS, sideEffects },
});

/** A direct call of `echo` under a named operation; the connection is lost once the tool has it. */
async function lostDirectCall(mode: 'wrap' | 'proxy', sideEffects: 'once' | 'none') {
  const upstream = await upstreamFor(mode, 'echo', 'never');
  const f = fixture(upstream, longRules(sideEffects));
  const answer = f.call(ALICE, 'echo', { text: 'hi' }, 'op-1');
  await vi.waitFor(() => expect(upstream.calls('echo')).toBe(1), { timeout: 20_000, interval: 5 });
  await upstream.exit();
  const text = plain(textOf(await answer));
  await quiet();
  return { f, upstream, text };
}

/** A held `issue_refund`, approved; the connection is lost once the tool has the run, after the sweep marked it copy_died when asked. */
async function lostRun(mode: 'wrap' | 'proxy', sideEffects: 'once' | 'none', afterCopyDied = false) {
  const upstream = await upstreamFor(mode, 'issue_refund', 'never');
  const f = fixture(upstream, longRules(sideEffects));
  const holdId = await f.held();
  await f.approve(holdId);
  await vi.waitFor(() => expect(upstream.calls('issue_refund')).toBe(1), { timeout: 20_000, interval: 5 });
  if (afterCopyDied) {
    f.advance(LONG_TIMEOUT_MS + RUN_DEADLINE_MARGIN_MS);
    expect((await f.sweep()).uncertain).toBe(1);
    expect((await f.hold(holdId)).executions).toEqual([expect.objectContaining({ outcome: 'uncertain', errorClass: 'copy_died' })]);
  }
  await upstream.exit();
  await f.runsSettled();
  return { f, upstream, holdId };
}

describe('20-FIX-3: the connection to the tool is lost mid-call (the wrapped server closes, the proxy upstream exits)', () => {
  for (const mode of ['wrap', 'proxy'] as const) {
    it(
      `${mode}, a direct call: no answer; uncertain (quota.uncertain_error), not completed, and a retry never returns MCPack's text`,
      async () => {
        const { f, upstream, text } = await lostDirectCall(mode, 'once');
        expect(text).toBe(QUOTA_TEXTS.uncertain);
        expect((await f.operation('op-1'))?.status).toBe('uncertain');
        expect(phasesOf(await f.evidence('echo'))).toEqual([
          ['authorized', ['quota.reserved']],
          ['uncertain', ['quota.uncertain_error']],
        ]);
        const retry = textOf(await f.call(ALICE, 'echo', { text: 'hi' }, 'op-1'));
        expect(plain(retry)).toBe(QUOTA_TEXTS.uncertain);
        expect(retry).not.toContain('failed');
        expect(upstream.calls('echo')).toBe(1);
        // A later call never reaches the tool. Only proxy mode's own transport can say so (21D): test/upstream-gone.test.ts.
        const [said, status] = mode === 'proxy' ? [stoppedText('payments.echo'), 'failed'] : [QUOTA_TEXTS.uncertain, 'uncertain'];
        expect(plain(textOf(await f.call(ALICE, 'echo', { text: 'again' }, 'op-2')))).toBe(said);
        expect((await f.operation('op-2'))?.status).toBe(status);
        expect(upstream.calls('echo')).toBe(1);
      },
      TEST_TIMEOUT,
    );

    it(
      `${mode}, a direct call of a sideEffects 'none' tool: no answer; failed and released (quota.failed_error), not the tool's error`,
      async () => {
        const { f, text } = await lostDirectCall(mode, 'none');
        expect(text).toBe(QUOTA_TEXTS.failed);
        expect((await f.operation('op-1'))?.status).toBe('failed');
        const records = await f.evidence('echo');
        expect(phasesOf(records)).toEqual([
          ['authorized', ['quota.reserved']],
          ['completed', ['quota.failed_error']],
        ]);
        expect(records.find((e) => e.phase === 'completed')?.outcome).toBe('deny');
      },
      TEST_TIMEOUT,
    );

    it(
      `${mode}, a run on approval, before its timeout: a lost reply (lost_reply), nothing stored, one hold.uncertain event`,
      async () => {
        const { f, upstream, holdId } = await lostRun(mode, 'once');
        const record = await f.hold(holdId);
        expect(record.status).toBe('uncertain');
        expect(record.executions).toEqual([expect.objectContaining({ outcome: 'uncertain', errorClass: 'lost_reply' })]);
        // The operator never sees MCPack's text as the tool's error.
        expect(await f.storedResult(holdId)).toBeUndefined();
        expect(phasesOf((await f.evidence('issue_refund')).filter((e) => e.phase === 'uncertain' || e.phase === 'completed'))).toEqual([
          ['uncertain', ['hold.uncertain', 'hold.lost_reply']],
        ]);
        expect((await f.events()).filter((e) => e.type === 'hold.uncertain')).toHaveLength(1);
        expect(upstream.calls('issue_refund')).toBe(1);
      },
      TEST_TIMEOUT,
    );

    it(
      `${mode}, a run on approval after the sweep marked it uncertain (copy_died): a lost reply after uncertain is dropped (§4.3); copy_died stays, nothing stored, no hold.after_uncertain record`,
      async () => {
        const { f, upstream, holdId } = await lostRun(mode, 'once', true);
        const record = await f.hold(holdId);
        expect(record.status).toBe('uncertain');
        expect(record.executions).toEqual([expect.objectContaining({ outcome: 'uncertain', errorClass: 'copy_died' })]);
        expect(await f.storedResult(holdId)).toBeUndefined();
        const uncertain = (await f.evidence('issue_refund')).filter((e) => e.phase === 'uncertain' || e.phase === 'completed');
        expect(uncertain.filter((e) => e.rulesFired.includes('hold.after_uncertain'))).toEqual([]);
        expect(phasesOf(uncertain)).toEqual([['uncertain', ['hold.uncertain', 'hold.copy_died']]]);
        expect((await f.events()).filter((e) => e.type === 'hold.uncertain')).toHaveLength(1);
        expect(upstream.calls('issue_refund')).toBe(1);
      },
      TEST_TIMEOUT,
    );

    it(
      `${mode}, a run on approval of a sideEffects 'none' tool: failed and released; the check-back gets MCPack's fixed text, never MCPack's error as the tool's`,
      async () => {
        const { f, holdId } = await lostRun(mode, 'none');
        const record = await f.hold(holdId);
        expect(record.status).toBe('failed');
        expect(record.executions).toEqual([expect.objectContaining({ outcome: 'failed' })]);
        expect(plain(textOf(await f.call(ALICE, 'issue_refund', { hold_id: holdId })))).toBe(RUN_FAILED_TEXT);
        expect((await f.evidence('issue_refund')).filter((e) => e.phase === 'uncertain')).toEqual([]);
      },
      TEST_TIMEOUT,
    );
  }

  it("build (unaffected), a direct call whose handler throws its own error: that is its answer (quota.completed), and a retry returns it", async () => {
    const upstream = await upstreamFor('build', 'echo', 'throw');
    const f = fixture(upstream, longRules('once'));
    expect(textOf(await f.call(ALICE, 'echo', { text: 'hi' }, 'op-1'))).toBe('Tool "echo" failed: card declined');
    expect((await f.operation('op-1'))?.status).toBe('completed');
    expect(phasesOf(await f.evidence('echo'))).toEqual([
      ['authorized', ['quota.reserved']],
      ['completed', ['quota.completed']],
    ]);
    expect(textOf(await f.call(ALICE, 'echo', { text: 'hi' }, 'op-1'))).toBe('Tool "echo" failed: card declined');
    expect(upstream.calls('echo')).toBe(1);
  }, TEST_TIMEOUT);

  it('build (unaffected), a run whose handler throws its own error: a tool error (tool_error), the error stored for the operator', async () => {
    const upstream = await upstreamFor('build', 'issue_refund', 'throw');
    const f = fixture(upstream, longRules('once'));
    const holdId = await f.held();
    await f.approve(holdId);
    await f.runsSettled();
    const record = await f.hold(holdId);
    expect(record.status).toBe('uncertain');
    expect(record.executions).toEqual([expect.objectContaining({ outcome: 'uncertain', errorClass: 'tool_error' })]);
    expect(await f.storedResult(holdId)).toBeDefined();
    expect(phasesOf((await f.evidence('issue_refund')).filter((e) => e.phase === 'uncertain'))).toEqual([['uncertain', ['hold.uncertain', 'hold.tool_error']]]);
  }, TEST_TIMEOUT);
});

// ─── The mark ─────────────────────────────────────────────────────────────────

describe('20-FIX-2 and 20-FIX-3: the client backend marks only its own failures as no answer', () => {
  it("wrap: a request the gate aborted, a connection lost mid-call and a call once it is gone are marked; the tool's error result, its server's JSON-RPC error and a result are not", async () => {
    const server = new Server({ name: 'wrapped', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler('tools/list', () => ({ tools: [{ name: 'echo', inputSchema: SCHEMAS.echo }] as never }));
    server.setRequestHandler('tools/call', (request) => {
      const text = request.params.arguments?.text;
      if (text === 'hang') return new Promise<never>(() => undefined);
      if (text === 'fail') return { content: [{ type: 'text', text: 'refused' }], isError: true };
      // A raw handler's throw is a JSON-RPC error: the client rejects, with no abort.
      if (text === 'throw') throw new Error('broken');
      return { content: [{ type: 'text', text: 'ok' }] };
    });
    const { backend } = await createWrapBackend(server);
    cleanups.push(() => backend.close?.());
    const ctx = (signal: AbortSignal): GateHandlerContext => Object.freeze({ toolName: 'echo', principal: ALICE, role: 'agent', signal });

    // Aborted while the server works on it, or before it was sent: MCPack's own failure.
    const controller = new AbortController();
    const pending = backend.call('echo', { text: 'hang' }, ctx(controller.signal));
    controller.abort();
    const aborted = await pending;
    expect(aborted.isError).toBe(true);
    expect(isNoAnswer(aborted)).toBe(true);
    expect(isNoAnswer(await backend.call('echo', { text: 'ok' }, ctx(controller.signal)))).toBe(true);

    // The tool's own answers, an error included, and its server's JSON-RPC error (no abort), are never marked.
    const live = ctx(new AbortController().signal);
    const failed = await backend.call('echo', { text: 'fail' }, live);
    expect(failed).toEqual({ content: [{ type: 'text', text: 'refused' }], isError: true });
    const threw = await backend.call('echo', { text: 'throw' }, live);
    expect(threw.isError).toBe(true);
    const ok = await backend.call('echo', { text: 'ok' }, live);
    expect(textOf(ok)).toBe('ok');
    for (const result of [failed, threw, ok]) expect(isNoAnswer(result)).toBe(false);

    // 20-FIX-3: the connection lost mid-call, and a call once it is gone, are the client's own failures.
    const inFlight = backend.call('echo', { text: 'hang' }, live);
    await quiet();
    await server.close();
    const lost = await inFlight;
    expect(lost.isError).toBe(true);
    expect(isNoAnswer(lost)).toBe(true);
    const gone = await backend.call('echo', { text: 'ok' }, live);
    expect(gone.isError).toBe(true);
    expect(isNoAnswer(gone)).toBe(true);
  }, TEST_TIMEOUT);

  it("20-FIX-3: a rejection that can't be read is no answer: it is never taken for the upstream's own", async () => {
    const { proxy: unreadable, revoke } = Proxy.revocable({}, {});
    revoke();
    class RejectingClient extends Client {
      override callTool(): ReturnType<Client['callTool']> {
        return Promise.reject(unreadable);
      }
    }
    const server = new Server({ name: 'wrapped', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler('tools/list', () => ({ tools: [{ name: 'echo', inputSchema: SCHEMAS.echo }] as never }));
    const { backend } = await createWrapBackend(server, { importClient: async () => ({ Client: RejectingClient }) });
    cleanups.push(() => backend.close?.());
    const ctx: GateHandlerContext = Object.freeze({ toolName: 'echo', principal: ALICE, role: 'agent', signal: new AbortController().signal });
    const failed = await backend.call('echo', {}, ctx);
    expect(failed).toEqual({ content: [{ type: 'text', text: 'Tool "echo" failed: Unknown error' }], isError: true });
    expect(isNoAnswer(failed)).toBe(true);
  }, TEST_TIMEOUT);
});

// ─── MT-10 (21A-22): `ctx.reportProgress` is inert once the call has settled or aborted; a run has neither member ──

describe('21A-22: ctx.reportProgress and ctx.meta against the handler timeout, the caller\'s abort and a run on approval', () => {
  const REGION = 'example.com/run';
  const META_RULE = [{ key: REGION, type: 'string' as const, chars: 'a-z0-9-', maxBytes: 16 }];

  /** What a caller's `notify` was asked to send. */
  function channel(): { progress: { notify: (n: unknown) => Promise<void>; active: Set<string> }; sent: unknown[] } {
    const sent: unknown[] = [];
    return { sent, progress: { active: new Set(), notify: async (notification) => void sent.push(notification) } };
  }

  it('after the handler timeout has settled the call, the handler\'s late report sends nothing and does not throw', async () => {
    const upstream = buildUpstream('echo', 'never');
    const f = fixture(upstream, { echo: { meta: META_RULE } });
    const { progress, sent } = channel();
    const answer = await f.gate.callTool(ALICE, 'echo', { text: 'hi' }, new AbortController().signal, {
      operationId: 'op-p1',
      callerMeta: { progressToken: 'tok', [REGION]: 'r-1' },
      progress,
    });
    expect(plain(textOf(answer))).toBe(QUOTA_TEXTS.uncertain);
    await quiet();
    const ctx = seenContexts.at(-1)!;
    expect(ctx.reportProgress).toBeTypeOf('function');
    // The one report made while the call was live went out; the handler keeps its context and reports again.
    expect(sent).toEqual([{ method: 'notifications/progress', params: { progressToken: 'tok', progress: 1, total: 2 } }]);
    expect(() => ctx.reportProgress!(2, 2)).not.toThrow();
    await quiet();
    expect(sent).toHaveLength(1);
    // The same context carries the passed key, a deep frozen copy.
    expect(ctx.meta).toEqual({ [REGION]: 'r-1' });
    expect(Object.isFrozen(ctx.meta)).toBe(true);
  }, TEST_TIMEOUT);

  it('after the caller aborted, a report sends nothing', async () => {
    const upstream = buildUpstream('echo', 'stop');
    const f = fixture(upstream);
    const { progress, sent } = channel();
    const controller = new AbortController();
    const call = f.gate.callTool(ALICE, 'echo', { text: 'hi' }, controller.signal, { operationId: 'op-p2', callerMeta: { progressToken: 7 }, progress });
    await quiet();
    controller.abort();
    await call.catch(() => undefined);
    await quiet();
    const ctx = seenContexts.at(-1)!;
    expect(() => ctx.reportProgress!(5)).not.toThrow();
    await quiet();
    expect(sent).toEqual([{ method: 'notifications/progress', params: { progressToken: 7, progress: 1, total: 2 } }]);
  }, TEST_TIMEOUT);

  it('a run on approval has neither ctx.meta nor ctx.reportProgress, and relays nothing, though the held call carried both', async () => {
    const upstream = buildUpstream('echo', 'never');
    const f = fixture(upstream, { issue_refund: { meta: META_RULE } });
    const { progress, sent } = channel();
    const reply = JSON.parse(
      textOf(
        await f.gate.callTool(ALICE, 'issue_refund', { invoice_id: 'inv-42', amount: 1 }, new AbortController().signal, {
          callerMeta: { progressToken: 'tok', [REGION]: 'r-1' },
          progress,
        }),
      ),
    ) as { status: string; hold_id: string };
    expect(reply.status).toBe('held');
    expect(seenContexts).toEqual([]);
    await f.approve(reply.hold_id);
    await f.runsSettled();
    const ctx = seenContexts.at(-1)!;
    expect(ctx.trigger).toBe('approval');
    expect(Object.keys(ctx)).not.toContain('meta');
    expect(Object.keys(ctx)).not.toContain('reportProgress');
    expect(sent).toEqual([]);
  }, TEST_TIMEOUT);
});
