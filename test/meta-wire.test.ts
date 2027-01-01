/**
 * Where the caller's `_meta` enters the gate and what the upstream receives (21A-21b; contracts draft 3.1, 3.2's last
 * bullets, 3.6; A-1; RA-11 reversed for the listed keys only).
 *
 * - MT-2: a caller's `mcpack/operation-id`, `mcpack/idempotency-key` and `mcpack/execution-id`, and spellings the
 *   syntax rule removes, reach no upstream, set no context field and start no reconcile, in both modes, directly
 *   and through `call_tool`.
 * - The request's `_meta` is judged once, where the tool resolves (for `call_tool`, the inner tool), by that tool's
 *   rule, in the gate's mode.
 * - The outgoing `_meta` is built fresh: the forwarded caller keys in their order, then MCPack's own two last.
 * - Enforce without a rulebook forwards only a valid `traceparent` and `tracestate`; `baggage` dropped in enforce and
 *   forwarded in watch; `progressToken` never forwarded as sent; a `_meta` that isn't a plain object is none.
 * - MT-1 over the wire: 31 caller keys beside the four envelope keys are all judged; with 33, the 33rd is dropped.
 * - A decision that forwards nothing (a refusal, a hold) drops every received key and counts it.
 * - No `_meta` key changes a decision: one argument hash, one hold and one dedupe for calls differing only in it.
 * - MT-9 (enforce): every client kind over stdio and HTTP, direct and through `call_tool`; the token from
 *   `Authorization` never appears in what the upstream receives. Watch's half is `test/eras.test.ts`; MT-8 (a run and
 *   a re-dispatch send only MCPack's two keys) is `test/proxy.test.ts` RA-11 and RD-11.
 *
 * Lookalike key spellings are written as `\u` escapes (`check:invisible`).
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport, Server } from '@modelcontextprotocol/server';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { createOidcVerifier } from '../packages/mcpack-oidc/src/index.js';
import { EXECUTION_META_KEY, IDEMPOTENCY_META_KEY, createBuildBackend, createWrapBackend, outgoingMeta } from '../src/backend.js';
import type { GateHandlerContext, ToolBackend } from '../src/backend.js';
import type { StrictSchema } from '../src/canonical.js';
import type { GateMode } from '../src/contracts.js';
import { MCPackEngine } from '../src/core.js';
import { createGate } from '../src/gate.js';
import type { Gate } from '../src/gate.js';
import { classify } from '../src/meta/classify.js';
import type { MetaClassification } from '../src/meta/classify.js';
import { createPipeline, forwardingNothing, judgeCallerMeta } from '../src/pipeline/stages.js';
import type { StagedCall } from '../src/pipeline/stages.js';
import { snapshotRoleConfig } from '../src/roles.js';
import type { Rulebook } from '../src/rulebook/types.js';
import { normaliseRulebook, policyHash } from '../src/rulebook/validate.js';
import { servingSurface, startAssembled } from '../src/serve.js';
import type { CallerEvidenceRecord } from '../src/state/store.js';
import { createTestMemoryStateStore } from '../src/state/test-only.js';
import type { MCPackConfig } from '../src/types.js';
import { deepContains } from './support/canary.js';
import { CLIENT_KINDS, SDK1_HTTP_AVAILABLE, connectHttp, connectStdio } from './support/clients.js';
import type { ClientKind, ConnectedClient } from './support/clients.js';
import { assembleEnforcing } from './support/enforce.js';
import { testPrincipal } from './support/gate-harness.js';
import { AUDIENCE_MCP, startIssuerServer } from './support/identity-kit.js';
import type { IssuerServer, TestIssuer } from './support/identity-kit.js';

// The classifier, counted: the request's `_meta` reaches it once per call, judged by the resolved tool's rule.
vi.mock('../src/meta/classify.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/meta/classify.js')>();
  return { ...actual, classify: vi.fn(actual.classify) };
});
const judged = vi.mocked(classify);

const closers: Array<() => unknown> = [];
afterEach(async () => {
  while (closers.length > 0) await closers.pop()!();
  judged.mockClear();
});

// ─── Fixture ───────────────────────────────────────────────────────────────────

const IDK = IDEMPOTENCY_META_KEY;
/** Valid W3C Trace Context values (contracts draft 3.2 rules 6 and 7). */
const TRACEPARENT = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
const TRACESTATE = 'vendor=abc123,other=x9';
const REGION = 'example.com/region';

/** MCPack's own keys, forged by the caller. */
const FORGED_OWN: Readonly<Record<string, string>> = Object.freeze({
  'mcpack/operation-id': 'op-forged',
  [IDK]: 'mcpack-idk1-forged',
  [EXECUTION_META_KEY]: 'exe_forged',
});

/** Spellings of MCPack's keys the rules remove: invisible, BiDi, fullwidth and slash lookalikes, case and label variants. */
const LOOKALIKES: Readonly<Record<string, string>> = Object.freeze({
  'mcpack/idempotency-key\u200b': 'forged-zw',
  '\u202emcpack/execution-id': 'forged-bidi',
  '\uff4dcpack/operation-id': 'forged-fullwidth',
  'mcpack\u2215idempotency-key': 'forged-slash',
  'MCPack/Idempotency-Key': 'forged-case',
  'x.mcpack/operation-id': 'forged-label',
});

const TOOLS = ['plain', 'tagged', 'pay', 'refund'] as const;
const PROPERTIES = { amount: { type: 'integer', minimum: 0 }, note: { type: 'string', maxLength: 64 } } as const;
/** Each tool's schema: `refund` requires the amount it is measured by. */
const schemaOf = (name: string): StrictSchema =>
  (name === 'refund' ? { type: 'object', properties: PROPERTIES, required: ['amount'] } : { type: 'object', properties: PROPERTIES }) as StrictSchema;

/** `tagged` lists one extension key; `refund` is held from 100; `pay` is retryable, so a named operation reconciles. */
const RULEBOOK: Rulebook = {
  version: 1,
  tools: {
    plain: { needsPlan: false },
    tagged: { needsPlan: false, meta: [{ key: REGION, type: 'string', chars: 'a-z0-9-', maxBytes: 32 }] },
    pay: { needsPlan: false, sideEffects: 'retryable' },
    refund: { needsPlan: false, effect: 'refund', measure: { arg: '/amount', unit: 'USD cents' }, hold: { approvalThreshold: 100, approverRole: 'lead' } },
  },
  planApproverRole: 'lead',
  planCaps: { '*': { tools: {}, maxExpiresInSeconds: 3600 } },
} as Rulebook;

/** One request the upstream received: its `_meta` on the wire and as its handler saw it, and its arguments. */
interface Seen {
  readonly tool: string;
  readonly meta: Record<string, unknown> | undefined;
  readonly ctxMeta: unknown;
  readonly args: unknown;
}

/** A low-level SDK 2.x server with the four tools, recording each call. */
function upstreamServer(seen: Seen[]): Server {
  const server = new Server({ name: 'meta-upstream', version: '1.0.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler('tools/list', () => ({
    tools: TOOLS.map((name) => ({ name, description: `${name} tool`, inputSchema: schemaOf(name) })) as never,
  }));
  server.setRequestHandler('tools/call', (request, ctx) => {
    seen.push({
      tool: request.params.name,
      meta: request.params._meta as Record<string, unknown> | undefined,
      ctxMeta: ctx.mcpReq._meta,
      args: request.params.arguments,
    });
    return { content: [{ type: 'text', text: `${request.params.name} ok` }] };
  });
  return server;
}

interface GateFixture {
  readonly gate: Gate;
  readonly seen: Seen[];
  /** Every call the backend got, with the caller keys handed to it (the fourth argument). */
  readonly backendCalls: Array<Parameters<ToolBackend['call']>>;
  /** An SDK 2.x client over an in-memory pair, as `ALICE`. */
  client(): Promise<Client>;
}

const ALICE = testPrincipal({ subject: 'alice' });
const signal = (): AbortSignal => new AbortController().signal;
const textOf = (result: unknown): string => ((result as CallToolResult).content[0] as { text: string }).text;

/** A gate in `mode` in front of the wrapped upstream; with the rulebook unless `rulebook: false`. */
async function gateFixture(mode: GateMode, opts: { rulebook?: boolean; hooks?: Parameters<typeof createGate>[0]['hooks'] } = {}): Promise<GateFixture> {
  const seen: Seen[] = [];
  const wrapped = await createWrapBackend(upstreamServer(seen));
  closers.push(() => wrapped.backend.close?.());
  const backendCalls: Array<Parameters<ToolBackend['call']>> = [];
  const backend: ToolBackend = {
    call: (...call) => {
      backendCalls.push(call);
      return wrapped.backend.call(...call);
    },
  };
  const names = wrapped.toolDefinitions.map((t) => t.name);
  const roles = snapshotRoleConfig({ agent: { tools: names }, lead: { tools: '*' } }, names, { mode, allowAll: false });
  const rb =
    opts.rulebook === false
      ? undefined
      : normaliseRulebook(RULEBOOK, { tools: wrapped.toolDefinitions, roles, mode, keys: true, warn: () => undefined });
  const engine = new MCPackEngine(wrapped.toolDefinitions, { roles });
  closers.push(() => engine.destroy());
  const gate = createGate({
    engine, roles, roleOf: () => 'agent', backend, toolNames: new Set(names), mode,
    serverInfo: { name: 'meta-wire', version: '0.0.0' },
    schemas: new Map(names.map((n) => [n, schemaOf(n)])),
    ...(rb === undefined ? {} : { rulebook: rb, policyHash: policyHash(rb) }),
    ...(opts.hooks === undefined ? {} : { hooks: opts.hooks }),
  });
  closers.push(() => gate.destroy());
  return {
    gate,
    seen,
    backendCalls,
    async client() {
      const [serverEnd, clientEnd] = InMemoryTransport.createLinkedPair();
      await gate.newServer(ALICE).connect(serverEnd);
      const client = new Client({ name: 'agent', version: '0.0.0' });
      await client.connect(clientEnd);
      closers.push(() => client.close());
      return client;
    },
  };
}

const MODES: readonly GateMode[] = ['enforce', 'watch'];

// ─── MT-2: MCPack's own keys ───────────────────────────────────────────────────

describe("MT-2: a caller's key can never be one of MCPack's", () => {
  it.each(MODES)('%s: forged keys and their lookalikes reach no upstream, directly and through call_tool; the listed and trace keys go on', async (mode) => {
    const f = await gateFixture(mode);
    const client = await f.client();
    const _meta = { ...FORGED_OWN, ...LOOKALIKES, [REGION]: 'eu-1', traceparent: TRACEPARENT };
    expect(textOf(await client.callTool({ name: 'tagged', arguments: {}, _meta }))).toBe('tagged ok');
    expect(textOf(await client.callTool({ name: 'call_tool', arguments: { name: 'tagged', arguments: {} }, _meta }))).toBe('tagged ok');

    expect(f.seen).toHaveLength(2);
    for (const call of f.seen) {
      // Enforce: the listed key and the valid traceparent. Watch: every key not always stripped, the same two here.
      expect(call.meta).toEqual({ [REGION]: 'eu-1', traceparent: TRACEPARENT });
      expect(call.ctxMeta).toEqual({ [REGION]: 'eu-1', traceparent: TRACEPARENT });
    }
    expect(JSON.stringify(f.seen)).not.toContain('forged');
    // The gate handed the backend no context field of MCPack's: no idempotency key, no execution ID.
    for (const [, , ctx] of f.backendCalls) {
      expect(ctx.idempotencyKey).toBeUndefined();
      expect(ctx.executionId).toBeUndefined();
    }
  });

  it.each(MODES)('%s: a build handler gets its four context keys and nothing of the forged keys', async (mode) => {
    const contexts: GateHandlerContext[] = [];
    const built = createBuildBackend([
      { name: 'plain', inputSchema: { type: 'object' }, handler: (_args, ctx) => (contexts.push(ctx), 'plain ok') },
    ]);
    const roles = snapshotRoleConfig({ agent: { tools: ['plain'] } }, ['plain'], { mode, allowAll: false });
    const engine = new MCPackEngine(built.toolDefinitions, { roles });
    closers.push(() => engine.destroy());
    const gate = createGate({
      engine, roles, roleOf: () => 'agent', backend: built.backend, toolNames: new Set(['plain']), mode,
      serverInfo: { name: 'meta-build', version: '0.0.0' }, schemas: new Map([['plain', { type: 'object' } as StrictSchema]]),
    });
    closers.push(() => gate.destroy());
    const callerMeta = { ...FORGED_OWN, ...LOOKALIKES, 'example.com/x': 'y' };
    expect(textOf(await gate.callTool(ALICE, 'plain', {}, signal(), { callerMeta }))).toBe('plain ok');
    expect(textOf(await gate.callTool(ALICE, 'call_tool', { name: 'plain', arguments: {} }, signal(), { callerMeta }))).toBe('plain ok');
    expect(contexts).toHaveLength(2);
    // Watch hands the handler the keys it doesn't always strip (21A-22: `ctx.meta`); enforce without a rulebook, none.
    for (const ctx of contexts) {
      expect(Object.keys(ctx).sort()).toEqual(mode === 'watch' ? ['meta', 'principal', 'role', 'signal', 'toolName'] : ['principal', 'role', 'signal', 'toolName']);
    }
    if (mode === 'watch') for (const ctx of contexts) expect({ ...ctx.meta }).toEqual({ 'example.com/x': 'y' });
    expect(deepContains(contexts, 'forged')).toBeUndefined();
  });

  it('a forged operation ID starts no reconcile: each call runs; MCPack\'s own option does reconcile', async () => {
    const f = await gateFixture('enforce');
    const client = await f.client();
    for (let i = 0; i < 2; i += 1) {
      expect(textOf(await client.callTool({ name: 'pay', arguments: { amount: 1 }, _meta: { ...FORGED_OWN } }))).toBe('pay ok');
    }
    expect(f.seen.map((call) => call.tool)).toEqual(['pay', 'pay']);
    // The positive control: the same call twice under an operation MCPack named runs once, the retry answered from it.
    for (let i = 0; i < 2; i += 1) {
      expect(textOf(await f.gate.callTool(ALICE, 'pay', { amount: 1 }, signal(), { operationId: 'op-own', callerMeta: { ...FORGED_OWN } }))).toBe('pay ok');
    }
    expect(f.seen.map((call) => call.tool)).toEqual(['pay', 'pay', 'pay']);
    const named = f.seen[2]!.meta!;
    expect(Object.keys(named)).toEqual([IDK]);
    expect(named[IDK]).toMatch(/^mcpack-idk1-[A-Za-z0-9_-]{22}$/);
  });
  it('an operation ID MCPack names must be 1 to 128 characters; any other is none', async () => {
    const f = await gateFixture('enforce');
    for (const operationId of ['', 'o'.repeat(129), 7 as unknown as string]) {
      await f.gate.callTool(ALICE, 'pay', { amount: 1 }, signal(), { operationId });
    }
    await f.gate.callTool(ALICE, 'pay', { amount: 1 }, signal(), { operationId: 'o'.repeat(128) });
    expect(f.seen.map((call) => (call.meta === undefined ? [] : Object.keys(call.meta)))).toEqual([[], [], [], [IDK]]);
  });
});

// ─── Judged once, where the tool resolves ──────────────────────────────────────

describe('the request\'s _meta is judged once, where the tool resolves, by that tool\'s rule', () => {
  it.each(MODES)('%s: one classification per call, directly and through call_tool, with the inner tool\'s rule', async (mode) => {
    const f = await gateFixture(mode);
    const client = await f.client();
    const _meta = { [REGION]: 'eu-1' };
    judged.mockClear();
    await client.callTool({ name: 'tagged', arguments: {}, _meta });
    await client.callTool({ name: 'call_tool', arguments: { name: 'tagged', arguments: {} }, _meta });
    await client.callTool({ name: 'call_tool', arguments: { name: 'plain', arguments: {} }, _meta });
    expect(judged).toHaveBeenCalledTimes(3);
    const rules = judged.mock.calls.map(([, rule]) => rule?.meta?.map((r) => r.key));
    expect(rules).toEqual([[REGION], [REGION], undefined]);
    for (const [received, , judgedMode, slot] of judged.mock.calls) {
      expect(received).toEqual(_meta);
      expect(judgedMode).toBe(mode);
      expect(slot).toBe(false);
    }
    // The listed key goes on to `tagged` in both modes; to `plain`, only in watch.
    expect(f.seen.map((call) => call.meta)).toEqual([_meta, _meta, mode === 'watch' ? _meta : undefined]);
  });

  it('a name the gate doesn\'t know and a malformed call_tool are never judged', async () => {
    const f = await gateFixture('watch');
    const client = await f.client();
    judged.mockClear();
    await client.callTool({ name: 'nope', arguments: {}, _meta: { [REGION]: 'eu-1' } });
    await client.callTool({ name: 'call_tool', arguments: { nope: true }, _meta: { [REGION]: 'eu-1' } });
    expect(judged).not.toHaveBeenCalled();
    expect(f.seen).toEqual([]);
  });

  it('a request without _meta, or with an empty one, hands the backend no caller keys', async () => {
    const f = await gateFixture('watch');
    const client = await f.client();
    await client.callTool({ name: 'plain', arguments: {} });
    await client.callTool({ name: 'plain', arguments: {}, _meta: {} });
    expect(f.backendCalls.map((call) => call.length)).toEqual([3, 3]);
    expect(f.seen.map((call) => call.meta)).toEqual([undefined, undefined]);
  });
});

// ─── What the upstream receives ────────────────────────────────────────────────

/**
 * What the upstream saw on the wire minus its own progress token: the inner client's (a message ID, a number), never the
 * caller's (21A-22; draft 3.4). A request whose only key was that token had no other `_meta`.
 */
function metaWithoutOwnToken(meta: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (meta === undefined) return undefined;
  const { progressToken, ...rest } = meta;
  if (progressToken !== undefined) expect(typeof progressToken).toBe('number');
  return Object.keys(rest).length === 0 ? undefined : rest;
}

describe('what the upstream receives', () => {
  const CALLER = Object.freeze({
    traceparent: TRACEPARENT,
    tracestate: TRACESTATE,
    baggage: 'user=1',
    'example.com/x': 'ext',
    progressToken: 'tok-1',
  });

  it('enforce without a rulebook forwards only a valid traceparent and tracestate', async () => {
    const f = await gateFixture('enforce', { rulebook: false });
    const client = await f.client();
    await client.callTool({ name: 'plain', arguments: {}, _meta: { ...CALLER } });
    await client.callTool({ name: 'call_tool', arguments: { name: 'plain', arguments: {} }, _meta: { ...CALLER } });
    // An upper-case traceparent is invalid: it is dropped, and the tracestate with it (rule 10).
    await client.callTool({ name: 'plain', arguments: {}, _meta: { ...CALLER, traceparent: TRACEPARENT.toUpperCase() } });
    expect(f.seen.map((call) => metaWithoutOwnToken(call.meta))).toEqual([
      { traceparent: TRACEPARENT, tracestate: TRACESTATE },
      { traceparent: TRACEPARENT, tracestate: TRACESTATE },
      undefined,
    ]);
  });

  it('watch forwards every key it doesn\'t always strip, baggage included, as sent; never progressToken', async () => {
    const f = await gateFixture('watch', { rulebook: false });
    const client = await f.client();
    await client.callTool({ name: 'plain', arguments: {}, _meta: { ...CALLER } });
    await client.callTool({ name: 'plain', arguments: {}, _meta: { ...CALLER, traceparent: TRACEPARENT.toUpperCase() } });
    const { progressToken: _token, ...rest } = CALLER;
    expect(f.seen.map((call) => metaWithoutOwnToken(call.meta))).toEqual([rest, { ...rest, traceparent: TRACEPARENT.toUpperCase() }]);
  });

  it('enforce with a rulebook: baggage and an unlisted extension dropped, the listed key forwarded only when its value passes', async () => {
    const f = await gateFixture('enforce');
    await f.gate.callTool(ALICE, 'tagged', {}, signal(), { callerMeta: { ...CALLER, [REGION]: 'eu-1' } });
    await f.gate.callTool(ALICE, 'tagged', {}, signal(), { callerMeta: { [REGION]: 'EU 1' } });
    expect(f.seen.map((call) => call.meta)).toEqual([{ traceparent: TRACEPARENT, tracestate: TRACESTATE, [REGION]: 'eu-1' }, undefined]);
  });

  it('the outgoing _meta is built fresh: the forwarded keys in their order, then MCPack\'s own last', async () => {
    const f = await gateFixture('enforce');
    const callerMeta = { [REGION]: 'eu-1', [IDK]: 'forged', traceparent: TRACEPARENT };
    await f.gate.callTool(ALICE, 'tagged', {}, signal(), { operationId: 'op-order', callerMeta });
    const meta = f.seen[0]!.meta!;
    expect(Object.keys(meta)).toEqual([REGION, 'traceparent', IDK]);
    expect(meta[IDK]).not.toBe('forged');
    expect(meta[IDK]).toMatch(/^mcpack-idk1-/);
  });

  it('a _meta that isn\'t a plain object is none', async () => {
    const f = await gateFixture('watch');
    const notPlain: unknown[] = [null, 'x', 7, true, ['example.com/x'], new Map([['example.com/x', 1]]), new Date(0)];
    for (const callerMeta of notPlain) await f.gate.callTool(ALICE, 'plain', {}, signal(), { callerMeta });
    expect(f.backendCalls.map((call) => call.length)).toEqual(notPlain.map(() => 3));
    // The positive control: a plain object, and one without a prototype, are judged and forwarded in watch.
    await f.gate.callTool(ALICE, 'plain', {}, signal(), { callerMeta: { 'example.com/x': 1 } });
    await f.gate.callTool(ALICE, 'plain', {}, signal(), { callerMeta: Object.assign(Object.create(null) as object, { 'example.com/x': 2 }) });
    expect(f.seen.slice(-2).map((call) => call.meta)).toEqual([{ 'example.com/x': 1 }, { 'example.com/x': 2 }]);
  });
});

describe('outgoingMeta: the outgoing _meta, built fresh', () => {
  it('copies the forwarded keys in order, skips any that can never be forwarded, and writes MCPack\'s two last', () => {
    const value = { deep: [1, 2] };
    const callerKeys = Object.assign(Object.create(null) as Record<string, unknown>, {
      'example.com/a': value,
      [IDK]: 'forged',
      [EXECUTION_META_KEY]: 'forged',
      'io.modelcontextprotocol/related-task': { taskId: 't' },
      progressToken: 'tok',
      'bad key': 1,
      traceparent: TRACEPARENT,
    });
    const out = outgoingMeta(callerKeys, { idempotencyKey: 'mcpack-idk1-own', executionId: 'exe_own' })!;
    expect(Object.keys(out)).toEqual(['example.com/a', 'traceparent', IDK, EXECUTION_META_KEY]);
    expect(out[IDK]).toBe('mcpack-idk1-own');
    expect(out[EXECUTION_META_KEY]).toBe('exe_own');
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    // A copy: the caller's value is not the one sent.
    expect(out['example.com/a']).toEqual(value);
    expect(out['example.com/a']).not.toBe(value);
  });

  it('keeps `__proto__` as a key, never as the object\'s prototype', () => {
    const callerKeys = JSON.parse('{"__proto__":{"polluted":true},"example.com/b":1}') as Record<string, unknown>;
    const out = outgoingMeta(callerKeys, {})!;
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(Object.hasOwn(out, '__proto__')).toBe(true);
    expect((out as { polluted?: unknown }).polluted).toBeUndefined();
    expect(JSON.parse(JSON.stringify(out))).toEqual(JSON.parse('{"__proto__":{"polluted":true},"example.com/b":1}'));
  });

  it('is undefined when there is nothing to send', () => {
    expect(outgoingMeta(undefined, {})).toBeUndefined();
    expect(outgoingMeta({ [IDK]: 'forged', progressToken: 1 }, {})).toBeUndefined();
    expect(outgoingMeta(undefined, { idempotencyKey: 'k' })).toEqual({ [IDK]: 'k' });
  });
});

// ─── MT-1 over the wire ────────────────────────────────────────────────────────

describe('MT-1 over the wire: the count is over the keys the gate sees, after the SDK lifts its envelope keys', () => {
  const keys = (n: number): Record<string, string> =>
    Object.fromEntries(Array.from({ length: n }, (_, i) => [`example.com/k${String(i).padStart(2, '0')}`, `v${i}`]));

  it('31 caller keys beside the four envelope keys are all judged and forwarded in watch; of 33, the 33rd is dropped', async () => {
    const f = await gateFixture('watch');
    // A 2026-07-28 client adds protocolVersion, client info and capabilities; the fourth envelope key is set here.
    const client = await f.client();
    judged.mockClear();
    await client.callTool({ name: 'plain', arguments: {}, _meta: { ...keys(31), 'io.modelcontextprotocol/logLevel': 'info' } });
    await client.callTool({ name: 'plain', arguments: {}, _meta: keys(33) });

    const [first, second] = judged.mock.calls.map(([received]) => Object.keys(received as object));
    expect(first).toEqual(Object.keys(keys(31)));
    expect(second).toEqual(Object.keys(keys(33)));
    const results = judged.mock.results.map((r) => r.value as MetaClassification);
    expect(results[0]!.dropped).toBe(0);
    expect(results[1]!.dropped).toBe(1);
    expect(Object.keys(f.seen[0]!.meta!)).toEqual(Object.keys(keys(31)));
    expect(Object.keys(f.seen[1]!.meta!)).toEqual(Object.keys(keys(32)));
  });
});

// ─── Decisions that forward nothing ────────────────────────────────────────────

describe('a decision that forwards nothing drops every received key and counts it', () => {
  it('judgeCallerMeta counts every key the gate saw; none, empty and non-objects are undefined; forwardingNothing drops them all', () => {
    expect(judgeCallerMeta(undefined, undefined, 'enforce')).toBeUndefined();
    expect(judgeCallerMeta({}, undefined, 'watch')).toBeUndefined();
    expect(judgeCallerMeta([1], undefined, 'watch')).toBeUndefined();
    const meta = judgeCallerMeta({ traceparent: TRACEPARENT, 'bad key': 1, [IDK]: 'x', baggage: 'b=1' }, undefined, 'watch')!;
    expect(meta.keys).toBe(4);
    expect(Object.keys(meta.forwarded)).toEqual(['traceparent', 'baggage']);
    expect(Object.isFrozen(meta)).toBe(true);
    const none = forwardingNothing(meta);
    expect(none).toMatchObject({ dropped: 4, keys: 4, wouldDrop: [], received: meta.received });
    expect(Object.keys(none.forwarded)).toEqual([]);
  });

  it('a refusal at stage 9: the staged call on the outcome forwards nothing and counts every key', async () => {
    const dispatch = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'ran' }] }));
    const run = createPipeline({
      mode: 'enforce',
      schemas: new Map([['free', {}]]),
      isVisible: () => true,
      hooks: { reserve: () => ({ kind: 'refused', rule: 'quota.window' }) },
      now: () => 5,
      dispatch,
    });
    const meta = judgeCallerMeta({ traceparent: TRACEPARENT, 'example.com/x': 1, [IDK]: 'x' }, undefined, 'enforce')!;
    expect(Object.keys(meta.forwarded)).toEqual(['traceparent']);
    const outcome = await run({ decisionId: 'dec_1', principal: ALICE, role: 'r', tool: 'free', args: {}, signal: signal(), meta });
    expect(outcome).toMatchObject({ stage: 9, outcome: 'deny' });
    expect(outcome.call!.meta).toMatchObject({ dropped: 3, keys: 3 });
    expect(Object.keys(outcome.call!.meta!.forwarded)).toEqual([]);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('a hold: admission gets the call with every key dropped, and the upstream nothing', async () => {
    const admitted: StagedCall[] = [];
    const f = await gateFixture('enforce', {
      hooks: {
        admitHold: (call) => {
          admitted.push(call);
          return { content: [{ type: 'text', text: 'held' }] };
        },
      },
    });
    const client = await f.client();
    const _meta = { traceparent: TRACEPARENT, [REGION]: 'eu-1', [IDK]: 'forged' };
    expect(textOf(await client.callTool({ name: 'refund', arguments: { amount: 500 }, _meta }))).toBe('held');
    expect(admitted).toHaveLength(1);
    expect(admitted[0]!.meta).toMatchObject({ dropped: 3, keys: 3 });
    expect(Object.keys(admitted[0]!.meta!.forwarded)).toEqual([]);
    expect(f.seen).toEqual([]);
    // The positive control: under the threshold the same call runs, its trace key forwarded.
    expect(textOf(await client.callTool({ name: 'refund', arguments: { amount: 50 }, _meta }))).toBe('refund ok');
    expect(f.seen.map((call) => call.meta)).toEqual([{ traceparent: TRACEPARENT }]);
  });
});

// ─── Enforce over the wire: MT-9, and no _meta key changing a decision ─────────

const CALLER_SUBJECT = 'alice';
const STATIC = { issuer: 'static', subject: 'operator', tenant: 'local', userKey: JSON.stringify(['static', 'operator']), role: 'agent' };

let issuers: IssuerServer;
let issuer: TestIssuer;
let verifier: Awaited<ReturnType<typeof createOidcVerifier>>;

beforeAll(async () => {
  issuers = await startIssuerServer();
  issuer = issuers.addIssuer('meta');
  verifier = await createOidcVerifier({ issuers: [{ issuer: issuer.issuer, audiences: [AUDIENCE_MCP] }], allowInsecureLocalhost: true });
});
afterAll(async () => {
  await issuers?.close();
});

interface Deployment {
  readonly seen: Seen[];
  readonly store: ReturnType<typeof createTestMemoryStateStore>;
  stdio(kind: ClientKind): Promise<ConnectedClient>;
  http(kind: ClientKind, token: string): Promise<ConnectedClient>;
}

/** Wrap mode in enforce with the rulebook, served over stdio (the static caller) and HTTP (verified tokens). */
async function deployment(): Promise<Deployment> {
  const seen: Seen[] = [];
  const store = createTestMemoryStateStore();
  const wrapped = await createWrapBackend(upstreamServer(seen));
  const key = (id: string) => ({ active: { id, key: randomBytes(32) } });
  const config: MCPackConfig = {
    roles: { agent: { tools: [...TOOLS] }, lead: { tools: '*' } },
    rulebook: RULEBOOK,
    keys: { request: key('req-1'), requestState: key('rs-1'), content: key('ct-1'), webhook: key('wh-1'), principal: key('pr-1') },
    identity: {
      static: STATIC,
      issuers: [{ issuer: issuer.issuer, namespace: 'local', tenant: 'single', person: { claim: 'oid' } }],
      resources: { mcp: AUDIENCE_MCP },
      verifier,
    },
    roleMapping: () => 'agent',
  };
  const assembled = await startAssembled(assembleEnforcing(config, { ...wrapped, store }));
  expect(assembled.mode).toBe('enforce');
  const surface = servingSurface(assembled);
  closers.push(() => surface.handle.destroy());
  let url: URL | undefined;
  const track = (client: ConnectedClient): ConnectedClient => {
    closers.push(() => client.close());
    return client;
  };
  return {
    seen,
    store,
    stdio: async (kind) => track(await connectStdio(kind, (io) => surface.serveStdio(io))),
    async http(kind, token) {
      if (url === undefined) {
        const opened = await surface.createHttpListener({ allowedHosts: ['127.0.0.1'] });
        closers.push(() => opened.close());
        await new Promise<void>((resolve) => opened.server.listen(0, '127.0.0.1', () => resolve()));
        url = new URL(`http://127.0.0.1:${(opened.server.address() as AddressInfo).port}/mcp`);
      }
      return track(await connectHttp(kind, url, token));
    },
  };
}

const mint = (): string => issuer.mint({ sub: CALLER_SUBJECT, oid: `person-${CALLER_SUBJECT}` });

describe('MT-9 (enforce): every client kind, over stdio and HTTP, direct and through call_tool', () => {
  const CALLER_META = Object.freeze({
    ...FORGED_OWN,
    ...LOOKALIKES,
    traceparent: TRACEPARENT,
    tracestate: TRACESTATE,
    baggage: 'user=1',
    [REGION]: 'eu-1',
    'example.com/unlisted': 'z',
  });
  const MATRIX = (['stdio', 'http'] as const).flatMap((transport) => CLIENT_KINDS.map((kind) => [transport, kind] as const));

  it.for(MATRIX)('MT-9: over %s with an %s client', async ([transport, kind], { skip }) => {
    if (kind === 'sdk1' && transport === 'http' && !SDK1_HTTP_AVAILABLE) return skip();
    const d = await deployment();
    const token = mint();
    const client = transport === 'http' ? await d.http(kind, token) : await d.stdio(kind);
    expect(textOf(await client.call('tagged', {}, { ...CALLER_META }))).toBe('tagged ok');
    expect(textOf(await client.call('call_tool', { name: 'tagged', arguments: {} }, { ...CALLER_META }))).toBe('tagged ok');
    expect(textOf(await client.call('plain', {}, { ...CALLER_META }))).toBe('plain ok');
    await client.close();

    const listed = { traceparent: TRACEPARENT, tracestate: TRACESTATE, [REGION]: 'eu-1' };
    expect(d.seen.map((call) => [call.tool, call.meta, call.ctxMeta])).toEqual([
      ['tagged', listed, listed],
      ['tagged', listed, listed],
      ['plain', { traceparent: TRACEPARENT, tracestate: TRACESTATE }, { traceparent: TRACEPARENT, tracestate: TRACESTATE }],
    ]);
    expect(JSON.stringify(d.seen)).not.toMatch(/forged|unlisted|user=1/);
    // The bearer token from `Authorization` appears nowhere the upstream reads.
    expect(deepContains(d.seen, token)).toBeUndefined();
  });
});

describe('no _meta key changes a decision: one argument hash, one hold, one dedupe', () => {
  /** The evidence records in the store, oldest first. */
  async function records(store: Deployment['store']): Promise<CallerEvidenceRecord[]> {
    const out: CallerEvidenceRecord[] = [];
    for await (const [, entry] of store.scan('evidence/')) out.push(entry.value as CallerEvidenceRecord);
    return out;
  }

  it('two calls differing only in _meta: one argument hash; different arguments: another', async () => {
    const d = await deployment();
    const client = await d.stdio('sdk2-modern');
    await client.call('plain', { note: 'a' }, { traceparent: TRACEPARENT });
    await client.call('plain', { note: 'a' }, { [REGION]: 'eu-1', baggage: 'x=1' });
    await client.call('plain', { note: 'b' }, { traceparent: TRACEPARENT });
    // Three records (the store's order isn't the calls'): the two calls with one argument share a hash, the third differs.
    const hashes = (await records(d.store)).filter((r) => r.phase === 'authorized').map((r) => r.argHash);
    expect(hashes).toHaveLength(3);
    expect(new Set(hashes).size).toBe(2);
    expect(d.seen.map((call) => call.meta)).toEqual([{ traceparent: TRACEPARENT }, undefined, { traceparent: TRACEPARENT }]);
  });

  it('two held calls differing only in _meta are one hold (its dedupe key and content hash ignore _meta)', async () => {
    const d = await deployment();
    const client = await d.stdio('sdk2-modern');
    const holdOf = (result: unknown): string => (JSON.parse(textOf(result)) as { hold_id: string }).hold_id;
    const first = holdOf(await client.call('refund', { amount: 500 }, { traceparent: TRACEPARENT }));
    const second = holdOf(await client.call('refund', { amount: 500 }, { [REGION]: 'eu-1', [IDK]: 'forged' }));
    const other = holdOf(await client.call('refund', { amount: 600 }, { traceparent: TRACEPARENT }));
    expect(first).toMatch(/^hold_/);
    expect(second).toBe(first);
    expect(other).toMatch(/^hold_/);
    expect(other).not.toBe(first);
    const held = (await records(d.store)).filter((r) => r.phase === 'held');
    expect(held).toHaveLength(2);
    expect(d.seen).toEqual([]);
  });
});
