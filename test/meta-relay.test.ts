/**
 * The progress relay (21A-22; contracts draft 3.4, MT-5).
 *
 * - The relay host, with a manual steady clock: the per-notification checks, the per-call, per-principal and queue
 *   limits, one active token per connection, the slot released on every exit, nothing after close.
 * - Through the gate in front of a wrapped upstream: progress reaches the caller under the caller's own token, type
 *   and value kept; two callers with one token on one upstream each get only their own; a token that can't be
 *   relayed, or gets no slot, is counted as dropped; a held call, a refusal and a check-back relay nothing; a slot
 *   is released after a refusal at the commit, an abort before dispatch and a throw.
 *
 * No test here reads the wall clock: the limits run on an injected clock.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/client';
import type { Transport } from '@modelcontextprotocol/client';
import { InMemoryTransport, Server } from '@modelcontextprotocol/server';
import type { CallToolResult, JSONRPCMessage } from '@modelcontextprotocol/server';
import { createWrapBackend } from '../src/backend.js';
import type { ToolBackend } from '../src/backend.js';
import type { StrictSchema } from '../src/canonical.js';
import type { GateMode } from '../src/contracts.js';
import { MCPackEngine } from '../src/core.js';
import { createGate } from '../src/gate.js';
import type { Gate } from '../src/gate.js';
import { classify } from '../src/meta/classify.js';
import { RELAY_LIMITS, createRelayHost } from '../src/meta/relay.js';
import type { ProgressChannel, ProgressNotification } from '../src/meta/relay.js';
import { judgeCallerMeta } from '../src/pipeline/stages.js';
import { snapshotRoleConfig } from '../src/roles.js';
import type { Rulebook } from '../src/rulebook/types.js';
import { normaliseRulebook, policyHash } from '../src/rulebook/validate.js';
import { testPrincipal } from './support/gate-harness.js';

// The classifier, watched: its fourth argument says whether the call got a relay slot, its answer what was counted.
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

/** Lets every chained promise settle. */
const flush = async (): Promise<void> => {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  await new Promise<void>((resolve) => setImmediate(resolve));
};

// ─── The relay host ────────────────────────────────────────────────────────────

/** A steady clock the test moves by hand, in ms. */
function manualClock(): { now: () => number; advance: (ms: number) => void } {
  let at = 1_000;
  return { now: () => at, advance: (ms) => void (at += ms) };
}

/** A channel that records what it was asked to send; `hold` makes each send wait until released. */
function recordingChannel(opts: { hold?: boolean; fail?: 'reject' | 'throw' } = {}): {
  channel: ProgressChannel;
  sent: ProgressNotification[];
  release: () => void;
} {
  const sent: ProgressNotification[] = [];
  const waiting: Array<() => void> = [];
  const channel: ProgressChannel = {
    active: new Set(),
    notify: (notification) => {
      sent.push(notification);
      if (opts.fail === 'throw') throw new Error('send failed');
      if (opts.fail === 'reject') return Promise.reject(new Error('send failed'));
      return opts.hold === true ? new Promise<void>((resolve) => waiting.push(resolve)) : Promise.resolve();
    },
  };
  return { channel, sent, release: () => waiting.splice(0).forEach((resolve) => resolve()) };
}

const live = (): AbortSignal => new AbortController().signal;

describe('the relay host: per notification', () => {
  it('sends the caller\'s token unchanged in type and value, with the numbers only', async () => {
    const host = createRelayHost(manualClock().now);
    for (const token of ['tok', 0, 7, '0', 'x'.repeat(256)]) {
      const { channel, sent } = recordingChannel();
      const relay = host.take('p', token, channel, live())!;
      relay.report(1, 10);
      relay.report(2);
      await flush();
      expect(sent).toEqual([
        { method: 'notifications/progress', params: { progressToken: token, progress: 1, total: 10 } },
        { method: 'notifications/progress', params: { progressToken: token, progress: 2 } },
      ]);
      expect(typeof sent[0]!.params.progressToken).toBe(typeof token);
      relay.close();
    }
  });

  it('drops a progress or total that isn\'t finite or is negative, and a progress that doesn\'t increase', async () => {
    const host = createRelayHost(manualClock().now);
    const { channel, sent } = recordingChannel();
    const relay = host.take('p', 't', channel, live())!;
    for (const bad of [-1, Number.NaN, Infinity, -Infinity, '1' as unknown as number, undefined as unknown as number]) relay.report(bad, 5);
    relay.report(1, -1);
    relay.report(1, Infinity);
    relay.report(1, Number.NaN);
    relay.report(1, null as unknown as number);
    await flush();
    expect(sent).toEqual([]);
    relay.report(0, 0);
    relay.report(0);
    relay.report(3, 9);
    relay.report(2);
    relay.report(3);
    relay.report(4);
    await flush();
    expect(sent.map((n) => [n.params.progress, n.params.total])).toEqual([[0, 0], [3, 9], [4, undefined]]);
  });

  it('never throws: not on a bad value, a failed send, a send that throws, or after close', async () => {
    const host = createRelayHost(manualClock().now);
    for (const fail of ['reject', 'throw'] as const) {
      const { channel, sent } = recordingChannel({ fail });
      const relay = host.take('p', fail, channel, live())!;
      expect(() => relay.report(1)).not.toThrow();
      await flush();
      // A failed send is dropped quietly, and the relay goes on.
      expect(() => relay.report(2)).not.toThrow();
      await flush();
      expect(sent.map((n) => n.params.progress)).toEqual([1, 2]);
      relay.close();
      expect(() => relay.report(3)).not.toThrow();
      expect(() => relay.close()).not.toThrow();
    }
  });
});

describe('the relay host: the limits (fake clock)', () => {
  it('per call: 11 notifications in one tick send 10; the bucket refills at 10 a second', async () => {
    const clock = manualClock();
    const host = createRelayHost(clock.now);
    const { channel, sent } = recordingChannel();
    const relay = host.take('p', 't', channel, live())!;
    for (let i = 1; i <= 11; i += 1) relay.report(i);
    await flush();
    expect(sent).toHaveLength(RELAY_LIMITS.callBurst);
    clock.advance(500);
    for (let i = 12; i <= 20; i += 1) relay.report(i);
    await flush();
    // Half a second refilled five.
    expect(sent).toHaveLength(15);
    // A clock that steps back adds nothing and breaks nothing.
    clock.advance(-300);
    relay.report(21);
    await flush();
    expect(sent).toHaveLength(15);
  });

  it('per call: the 1,001st notification is dropped', async () => {
    const clock = manualClock();
    const host = createRelayHost(clock.now);
    const { channel, sent } = recordingChannel();
    const relay = host.take('p', 't', channel, live())!;
    for (let i = 1; i <= 1100; i += 1) {
      relay.report(i);
      if (i % 10 === 0) {
        clock.advance(1000);
        await flush();
      }
    }
    await flush();
    expect(sent).toHaveLength(RELAY_LIMITS.callTotal);
    expect(sent.at(-1)!.params.progress).toBe(1000);
  });

  it('per call: with a slow consumer 32 are outstanding and the 33rd is dropped; later sends after a close are none', async () => {
    const clock = manualClock();
    const host = createRelayHost(clock.now);
    const { channel, sent, release } = recordingChannel({ hold: true });
    const relay = host.take('p', 't', channel, live())!;
    let n = 0;
    // Nothing answers, so each report waits on the transport; the 33rd is dropped.
    for (let second = 0; second < 6; second += 1) {
      for (let i = 0; i < 10; i += 1) relay.report((n += 1));
      clock.advance(1000);
      await flush();
    }
    expect(sent).toHaveLength(RELAY_LIMITS.queued);
    expect(sent.map((s) => s.params.progress)).toEqual(Array.from({ length: 32 }, (_, i) => i + 1));
    // Once the consumer answers, room is back.
    release();
    await flush();
    relay.report(1000);
    await flush();
    expect(sent).toHaveLength(33);
    relay.close();
    release();
    relay.report(1001);
    await flush();
    expect(sent).toHaveLength(33);
  });

  it('per call: a report is handed over in the same tick, in order, before the call can settle', () => {
    const host = createRelayHost(manualClock().now);
    const { channel, sent } = recordingChannel({ hold: true });
    const relay = host.take('p', 't', channel, live())!;
    relay.report(1, 3);
    relay.report(2, 3);
    // No microtask has run: both are already with the transport.
    expect(sent.map((s) => s.params.progress)).toEqual([1, 2]);
  });

  it('per principal: a 17th call relaying at once gets no slot; a closed one frees it; principals are separate', () => {
    const host = createRelayHost(manualClock().now);
    const { channel } = recordingChannel();
    const relays = Array.from({ length: RELAY_LIMITS.principalCalls }, (_, i) => host.take('alice', `t${i}`, channel, live()));
    expect(relays.every((r) => r !== undefined)).toBe(true);
    expect(host.take('alice', 't-17', channel, live())).toBeUndefined();
    expect(host.take('bob', 't-17', recordingChannel().channel, live())).toBeDefined();
    relays[3]!.close();
    expect(host.take('alice', 't-17', channel, live())).toBeDefined();
    // Closing twice frees one slot, not two.
    relays[4]!.close();
    relays[4]!.close();
    expect(host.take('alice', 't-18', channel, live())).toBeDefined();
    expect(host.take('alice', 't-19', channel, live())).toBeUndefined();
  });

  it('per principal: the 51st notification in a second is dropped, over all its calls', async () => {
    const clock = manualClock();
    const host = createRelayHost(clock.now);
    const { channel, sent } = recordingChannel();
    const calls = Array.from({ length: 6 }, (_, i) => host.take('alice', `t${i}`, channel, live())!);
    for (const relay of calls.slice(0, 5)) for (let i = 1; i <= 10; i += 1) relay.report(i);
    calls[5]!.report(1);
    await flush();
    expect(sent).toHaveLength(RELAY_LIMITS.principalPerSecond);
    // Another principal is not charged for it.
    const other = host.take('bob', 'tb', channel, live())!;
    other.report(1);
    await flush();
    expect(sent).toHaveLength(51);
    clock.advance(1000);
    calls[5]!.report(2);
    await flush();
    expect(sent).toHaveLength(52);
  });

  it('keeps each principal\'s table small: idle principals are dropped, and a returning one starts fresh', async () => {
    const clock = manualClock();
    const host = createRelayHost(clock.now);
    const { channel } = recordingChannel();
    for (let i = 0; i < 80; i += 1) host.take(`p${i}`, 't', { ...channel, active: new Set() }, live())!.close();
    clock.advance(2000);
    const fresh = recordingChannel();
    const relay = host.take('p0', 't', fresh.channel, live())!;
    for (let i = 1; i <= 10; i += 1) relay.report(i);
    await flush();
    expect(fresh.sent).toHaveLength(10);
  });
});

describe('the relay host: one token per connection, and the slot\'s life', () => {
  it('a token still relaying on the connection gets no second slot; type matters; a closed one frees it', () => {
    const host = createRelayHost(manualClock().now);
    const { channel } = recordingChannel();
    const first = host.take('p', 1, channel, live())!;
    expect(host.take('p', 1, channel, live())).toBeUndefined();
    expect(host.take('p', '1', channel, live())).toBeDefined();
    expect(host.take('p', 2, channel, live())).toBeDefined();
    // Another connection (its own set) may use the same token.
    expect(host.take('p', 1, recordingChannel().channel, live())).toBeDefined();
    first.close();
    expect(host.take('p', 1, channel, live())).toBeDefined();
  });

  it('an abort ends the relay at once: the slot and the token are free, and later reports are dropped', async () => {
    const clock = manualClock();
    const host = createRelayHost(clock.now);
    const { channel, sent, release } = recordingChannel({ hold: true });
    const controller = new AbortController();
    const relay = host.take('p', 't', channel, controller.signal)!;
    relay.report(1);
    relay.report(2);
    await flush();
    controller.abort();
    release();
    await flush();
    relay.report(4);
    await flush();
    expect(sent.map((s) => s.params.progress)).toEqual([1, 2]);
    expect(channel.active.size).toBe(0);
    expect(host.take('p', 't', channel, live())).toBeDefined();
  });

  it('a call already aborted gets no slot', () => {
    const host = createRelayHost(manualClock().now);
    const { channel } = recordingChannel();
    const controller = new AbortController();
    controller.abort();
    expect(host.take('p', 't', channel, controller.signal)).toBeUndefined();
    expect(channel.active.size).toBe(0);
  });
});

// ─── Through the gate ──────────────────────────────────────────────────────────

const TOOLS = ['work', 'refund'] as const;
const schemaOf = (name: string): StrictSchema =>
  ({ type: 'object', properties: { id: { type: 'string' }, amount: { type: 'integer', minimum: 0 } }, ...(name === 'refund' ? { required: ['amount'] } : {}) }) as StrictSchema;

const RULEBOOK: Rulebook = {
  version: 1,
  tools: {
    work: { needsPlan: false },
    refund: { needsPlan: false, effect: 'refund', measure: { arg: '/amount', unit: 'USD cents' }, hold: { approvalThreshold: 100, approverRole: 'lead' } },
  },
  planApproverRole: 'lead',
  planCaps: { '*': { tools: {}, maxExpiresInSeconds: 3600 } },
} as Rulebook;

/** What the upstream's `work` handler is given for one call, by the `id` argument. */
interface UpstreamCall {
  /** The progress token the upstream's request carried (the inner client's own: a number). */
  readonly token: unknown;
  /** Sends the upstream's own progress notification for this call. */
  notify(progress: number, total?: number, extra?: Record<string, unknown>): Promise<void>;
  /** Resolves when the test calls `finish(id)`. */
  readonly finished: Promise<void>;
}
type Behaviour = (call: UpstreamCall) => Promise<void> | void;

interface Fixture {
  readonly gate: Gate;
  /** Tokens the upstream saw on `work` requests, by call id. */
  readonly upstreamTokens: Map<string, unknown>;
  /** Calls that reached the upstream, by id, in order. */
  readonly started: string[];
  behave(id: string, behaviour: Behaviour): void;
  finish(id: string): void;
  /** A connected client of `gate.newServer(principal)` that records what the server sends it. */
  connect(principal?: ReturnType<typeof testPrincipal>): Promise<Spy>;
}

/** A client plus the raw messages the server sent it. */
interface Spy {
  readonly client: Client;
  /** The `notifications/progress` messages received, in order. */
  progress(): Array<{ progressToken: unknown; progress: number; total?: number } & Record<string, unknown>>;
  call(name: string, args: Record<string, unknown>, meta?: Record<string, unknown>): Promise<CallToolResult>;
}

class SpyTransport implements Transport {
  readonly received: JSONRPCMessage[] = [];
  onmessage?: Transport['onmessage'];
  onclose?: () => void;
  onerror?: (error: Error) => void;
  constructor(private readonly inner: Transport) {}
  async start(): Promise<void> {
    this.inner.onmessage = (message, extra) => {
      this.received.push(message);
      this.onmessage?.(message, extra);
    };
    this.inner.onclose = () => this.onclose?.();
    this.inner.onerror = (error) => this.onerror?.(error);
    await this.inner.start();
  }
  send(message: JSONRPCMessage, options?: never): Promise<void> {
    return this.inner.send(message, options);
  }
  close(): Promise<void> {
    return this.inner.close();
  }
}

const ALICE = testPrincipal({ subject: 'alice' });

async function fixture(mode: GateMode, opts: { rulebook?: boolean; hooks?: Parameters<typeof createGate>[0]['hooks'] } = {}): Promise<Fixture> {
  const behaviours = new Map<string, Behaviour>();
  const finishers = new Map<string, () => void>();
  const upstreamTokens = new Map<string, unknown>();
  const started: string[] = [];
  const server = new Server({ name: 'relay-upstream', version: '1.0.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler('tools/list', () => ({
    tools: TOOLS.map((name) => ({ name, description: `${name} tool`, inputSchema: schemaOf(name) })) as never,
  }));
  server.setRequestHandler('tools/call', async (request, ctx) => {
    const id = String(request.params.arguments?.['id'] ?? request.params.name);
    const token = (request.params._meta as Record<string, unknown> | undefined)?.['progressToken'];
    upstreamTokens.set(id, token);
    started.push(id);
    const finished = new Promise<void>((resolve) => finishers.set(id, resolve));
    await behaviours.get(id)?.({
      token,
      finished,
      notify: (progress, total, extra) =>
        ctx.mcpReq.notify({
          method: 'notifications/progress',
          params: { progressToken: token as number, progress, ...(total === undefined ? {} : { total }), ...extra },
        } as never),
    });
    return { content: [{ type: 'text', text: `${id} done` }] };
  });
  const wrapped = await createWrapBackend(server);
  closers.push(() => wrapped.backend.close?.());
  const backend: ToolBackend = { call: (...call) => wrapped.backend.call(...call) };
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
    serverInfo: { name: 'relay', version: '0.0.0' },
    schemas: new Map(names.map((n) => [n, schemaOf(n)])),
    ...(rb === undefined ? {} : { rulebook: rb, policyHash: policyHash(rb) }),
    ...(opts.hooks === undefined ? {} : { hooks: opts.hooks }),
  });
  closers.push(() => gate.destroy());
  return {
    gate,
    upstreamTokens,
    started,
    behave: (id, behaviour) => void behaviours.set(id, behaviour),
    finish: (id) => finishers.get(id)?.(),
    async connect(principal = ALICE) {
      const [serverEnd, clientEnd] = InMemoryTransport.createLinkedPair();
      await gate.newServer(principal).connect(serverEnd);
      const spy = new SpyTransport(clientEnd);
      const client = new Client({ name: 'agent', version: '0.0.0' });
      client.onerror = () => undefined;
      await client.connect(spy);
      closers.push(() => client.close());
      return {
        client,
        progress: () =>
          spy.received
            .filter((m) => 'method' in m && m.method === 'notifications/progress')
            .map((m) => (m as unknown as { params: ReturnType<Spy['progress']>[number] }).params),
        call: async (name, args, meta) =>
          (await client.callTool({ name, arguments: args, ...(meta === undefined ? {} : { _meta: meta }) })) as CallToolResult,
      };
    },
  };
}

const textOf = (result: CallToolResult): string => (result.content[0] as { text: string }).text;

/** Waits until `count` calls have reached the upstream. */
async function untilStarted(f: Fixture, count: number): Promise<void> {
  for (let i = 0; i < 400 && f.started.length < count; i += 1) await flush();
  expect(f.started.length).toBeGreaterThanOrEqual(count);
}

/** The slot the classifier was told each call had, in call order, and what it counted. */
const slots = (): boolean[] => judged.mock.calls.map((c) => c[3] as boolean);
const droppedCounts = (): number[] => judged.mock.results.map((r) => (r.value as { dropped: number }).dropped);

const MODES: readonly GateMode[] = ['enforce', 'watch'];

describe('MT-5: the relay through the gate', () => {
  it.each(MODES)('%s: progress reaches the caller under its own token, type and value kept, direct and through call_tool', async (mode) => {
    const f = await fixture(mode);
    const agent = await f.connect();
    let n = 0;
    for (const token of ['tok-a', 7, 0, '0', 'é'.repeat(128)]) {
      const id = `c${(n += 1)}`;
      f.behave(id, async (call) => {
        // The upstream's own token is its client's message ID, never the caller's.
        expect(typeof call.token).toBe('number');
        // `message` and a notification's own `_meta` are not relayed.
        await call.notify(1, 10, { message: 'upstream text', _meta: { note: 'x' } });
        await call.notify(2);
      });
      const before = agent.progress().length;
      expect(textOf(await agent.call('work', { id }, { progressToken: token }))).toBe(`${id} done`);
      await flush();
      expect(agent.progress().slice(before)).toEqual([
        { progressToken: token, progress: 1, total: 10 },
        { progressToken: token, progress: 2 },
      ]);
      expect(typeof agent.progress().at(-1)!.progressToken).toBe(typeof token);
      expect(f.upstreamTokens.get(id)).not.toBe(token);

      const innerId = `${id}-ct`;
      f.behave(innerId, async (call) => void (await call.notify(5, 6)));
      const mark = agent.progress().length;
      expect(textOf(await agent.call('call_tool', { name: 'work', arguments: { id: innerId } }, { progressToken: token }))).toBe(`${innerId} done`);
      await flush();
      expect(agent.progress().slice(mark)).toEqual([{ progressToken: token, progress: 5, total: 6 }]);
    }
    expect(slots().every((s) => s)).toBe(true);
    expect(droppedCounts().every((d) => d === 0)).toBe(true);
  });

  it('upstream numbers that are not finite, negative or increasing send nothing, and the rest only progress and total', async () => {
    const f = await fixture('enforce');
    const agent = await f.connect();
    f.behave('n', async (call) => {
      await call.notify(-1);
      await call.notify(1, -5);
      await call.notify(3, 10);
      await call.notify(2, 10);
      await call.notify(3, 10);
      await call.notify(4);
    });
    await agent.call('work', { id: 'n' }, { progressToken: 'tok' });
    await flush();
    expect(agent.progress()).toEqual([
      { progressToken: 'tok', progress: 3, total: 10 },
      { progressToken: 'tok', progress: 4 },
    ]);
  });

  it('two callers with one token on one upstream each get only their own progress', async () => {
    const f = await fixture('enforce');
    const a = await f.connect(testPrincipal({ subject: 'alice' }));
    const b = await f.connect(testPrincipal({ subject: 'bob' }));
    f.behave('A', async (call) => {
      await call.finished;
      await call.notify(1);
      await call.notify(2);
    });
    f.behave('B', async (call) => {
      await call.finished;
      await call.notify(101);
      await call.notify(102);
    });
    const callA = a.call('work', { id: 'A' }, { progressToken: 'same' });
    const callB = b.call('work', { id: 'B' }, { progressToken: 'same' });
    await untilStarted(f, 2);
    // The upstream sees two different tokens of its own; neither is the caller's.
    expect(f.upstreamTokens.get('A')).not.toBe(f.upstreamTokens.get('B'));
    f.finish('A');
    f.finish('B');
    await Promise.all([callA, callB]);
    await flush();
    expect(a.progress()).toEqual([
      { progressToken: 'same', progress: 1 },
      { progressToken: 'same', progress: 2 },
    ]);
    expect(b.progress()).toEqual([
      { progressToken: 'same', progress: 101 },
      { progressToken: 'same', progress: 102 },
    ]);
  });

  it('a 257-byte token and an empty one are not relayed and are counted as dropped', async () => {
    const f = await fixture('enforce');
    const agent = await f.connect();
    const tokens = ['x'.repeat(257), 'é'.repeat(129), ''];
    for (const [i, token] of tokens.entries()) {
      // An upstream that was given no token has no progress to send.
      f.behave(`b${i}`, async (call) => void (call.token === undefined || (await call.notify(1))));
      await agent.call('work', { id: `b${i}` }, { progressToken: token });
    }
    await flush();
    expect(agent.progress()).toEqual([]);
    expect(slots()).toEqual(tokens.map(() => false));
    expect(droppedCounts()).toEqual(tokens.map(() => 1));
    // Nothing of the caller's, and no relay token of MCPack's either: the upstream saw no token at all.
    for (let i = 0; i < tokens.length; i += 1) expect(f.upstreamTokens.get(`b${i}`)).toBeUndefined();
  });

  it('a token the wire schema would refuse (or an unsafe integer), given to the gate directly, is not relayed and is counted', async () => {
    const f = await fixture('enforce');
    const { channel, sent } = recordingChannel();
    for (const [i, token] of [1.5, true, null, { a: 1 }, ['t'], 2 ** 60].entries()) {
      f.behave(`g${i}`, async (call) => void (await call.notify(1)));
      const result = await f.gate.callTool(ALICE, 'work', { id: `g${i}` }, live(), { callerMeta: { progressToken: token }, progress: { ...channel, active: new Set() } });
      expect(textOf(result)).toBe(`g${i} done`);
    }
    // No `progress` channel at all (an in-process caller): no relay either.
    f.behave('g9', async (call) => void (await call.notify(1)));
    await f.gate.callTool(ALICE, 'work', { id: 'g9' }, live(), { callerMeta: { progressToken: 'ok' } });
    await flush();
    expect(sent).toEqual([]);
    expect(slots()).toEqual(Array.from({ length: 7 }, () => false));
    expect(droppedCounts()).toEqual(Array.from({ length: 7 }, () => 1));
  });

  it.each(MODES)('%s: a token past the 32nd key (rule 1) gets no slot and relays nothing; as the 32nd key it relays (21A-fix16)', async (mode) => {
    const f = await fixture(mode);
    const agent = await f.connect();
    const extensions = (n: number): Record<string, string> =>
      Object.fromEntries(Array.from({ length: n }, (_, i) => [`example.com/k${String(i).padStart(2, '0')}`, `v${i}`]));
    f.behave('past', async (call) => void (call.token === undefined || (await call.notify(1))));
    await agent.call('work', { id: 'past' }, { ...extensions(32), progressToken: 'tok-33' });
    f.behave('last', async (call) => void (call.token === undefined || (await call.notify(1))));
    await agent.call('work', { id: 'last' }, { ...extensions(31), progressToken: 'tok-32' });
    await flush();
    // What the record says (rule 1 dropped the 33rd key unseen, so it isn't received and is counted) is what the wire
    // did: no slot, no progress, and the upstream asked for none.
    expect(slots()).toEqual([false, true]);
    expect(judged.mock.results.map((r) => (r.value as { received: readonly string[] }).received.includes('progressToken'))).toEqual([false, true]);
    // Enforce drops the extensions (no allow-list), watch forwards them; the 33rd key is dropped in both.
    expect(droppedCounts()).toEqual(mode === 'enforce' ? [33, 31] : [1, 0]);
    expect(agent.progress()).toEqual([{ progressToken: 'tok-32', progress: 1 }]);
    expect(f.upstreamTokens.get('past')).toBeUndefined();
    expect(typeof f.upstreamTokens.get('last')).toBe('number');
  });

  it('a token rule 2a drops (a lone surrogate, given to the gate directly) gets no slot and relays nothing (21A-fix16)', async () => {
    const f = await fixture('enforce');
    const { channel, sent } = recordingChannel();
    f.behave('lone', async (call) => void (call.token === undefined || (await call.notify(1))));
    const result = await f.gate.callTool(ALICE, 'work', { id: 'lone' }, live(), { callerMeta: { progressToken: '\ud800' }, progress: channel });
    expect(textOf(result)).toBe('lone done');
    await flush();
    expect(sent).toEqual([]);
    expect(channel.active.size).toBe(0);
    expect(slots()).toEqual([false]);
    expect(droppedCounts()).toEqual([1]);
    expect(f.upstreamTokens.get('lone')).toBeUndefined();
  });

  it('judgeCallerMeta keeps a relay only for a token it counts as relayed, and releases any other slot at once (21A-fix16)', () => {
    const host = createRelayHost();
    const { channel } = recordingChannel();
    const past = { ...Object.fromEntries(Array.from({ length: 32 }, (_, i) => [`example.com/k${i}`, 'v'])), progressToken: 't' };
    const stray = host.take('p', 't', channel, live())!;
    expect(channel.active.size).toBe(1);
    const dropped = judgeCallerMeta(past, undefined, 'enforce', stray)!;
    expect(dropped.relay).toBeUndefined();
    expect(dropped.received).not.toContain('progressToken');
    expect(dropped.dropped).toBe(33);
    expect(channel.active.size).toBe(0);
    // A token rule 2a drops, too.
    const lone = host.take('p', '\ud800', channel, live())!;
    expect(judgeCallerMeta({ progressToken: '\ud800' }, undefined, 'watch', lone)).toMatchObject({ dropped: 1 });
    expect(judgeCallerMeta({ progressToken: '\ud800' }, undefined, 'watch', lone)!.relay).toBeUndefined();
    expect(channel.active.size).toBe(0);
    // A token it counts keeps its relay, and its slot until the gate closes it.
    const kept = host.take('p', 't', channel, live())!;
    const judgedKept = judgeCallerMeta({ progressToken: 't' }, undefined, 'enforce', kept)!;
    expect(judgedKept.relay).toBe(kept);
    expect(judgedKept.dropped).toBe(0);
    expect(channel.active.size).toBe(1);
    kept.close();
    expect(channel.active.size).toBe(0);
  });

  it('a seventeenth call of one principal gets no slot and counts its token; a finished call frees one', async () => {
    const f = await fixture('enforce');
    const agent = await f.connect();
    for (let i = 1; i <= 17; i += 1) {
      f.behave(`s${i}`, async (call) => {
        await call.finished;
        await call.notify(i);
      });
    }
    const calls = Array.from({ length: 17 }, (_, i) => agent.call('work', { id: `s${i + 1}` }, { progressToken: `t${i + 1}` }));
    await untilStarted(f, 17);
    expect(slots()).toEqual([...Array.from({ length: 16 }, () => true), false]);
    expect(droppedCounts().at(-1)).toBe(1);
    for (let i = 1; i <= 17; i += 1) f.finish(`s${i}`);
    await Promise.all(calls);
    await flush();
    // Sixteen relayed their one notification, the seventeenth none.
    expect(agent.progress().map((p) => p.progressToken).sort()).toEqual(Array.from({ length: 16 }, (_, i) => `t${i + 1}`).sort());
    // Everything has settled: the next call has a slot.
    f.behave('after', async (call) => void (await call.notify(1)));
    await agent.call('work', { id: 'after' }, { progressToken: 'tA' });
    await flush();
    expect(slots().at(-1)).toBe(true);
    expect(agent.progress().at(-1)).toEqual({ progressToken: 'tA', progress: 1 });
  });

  it('one token per connection: a second live call with a token still relaying gets none; another connection may use it', async () => {
    const f = await fixture('enforce');
    const one = await f.connect();
    const two = await f.connect(testPrincipal({ subject: 'bob' }));
    for (const id of ['x1', 'x2', 'y1']) {
      f.behave(id, async (call) => {
        await call.finished;
        await call.notify(1);
      });
    }
    const first = one.call('work', { id: 'x1' }, { progressToken: 'dup' });
    await untilStarted(f, 1);
    const second = one.call('work', { id: 'x2' }, { progressToken: 'dup' });
    const other = two.call('work', { id: 'y1' }, { progressToken: 'dup' });
    await untilStarted(f, 3);
    expect(slots()).toEqual([true, false, true]);
    for (const id of ['x1', 'x2', 'y1']) f.finish(id);
    await Promise.all([first, second, other]);
    await flush();
    expect(one.progress()).toEqual([{ progressToken: 'dup', progress: 1 }]);
    expect(two.progress()).toEqual([{ progressToken: 'dup', progress: 1 }]);
    // The first call has settled: the token is free again.
    f.behave('x3', async (call) => void (await call.notify(1)));
    await one.call('work', { id: 'x3' }, { progressToken: 'dup' });
    await flush();
    expect(one.progress()).toHaveLength(2);
  });

  it('nothing is relayed after the call settles', async () => {
    const f = await fixture('enforce');
    const agent = await f.connect();
    let late: UpstreamCall | undefined;
    f.behave('late', async (call) => {
      late = call;
      await call.notify(1);
    });
    await agent.call('work', { id: 'late' }, { progressToken: 'tl' });
    await flush();
    // The upstream sends one more after it answered: nothing reaches the caller.
    await late!.notify(2).catch(() => undefined);
    await flush();
    expect(agent.progress()).toEqual([{ progressToken: 'tl', progress: 1 }]);
  });

  it('a held call, a refusal and a check-back relay nothing, and each leaves its slot free', async () => {
    const f = await fixture('enforce');
    const agent = await f.connect();
    // A held call: stage 8 holds a refund of 500; the upstream is never reached.
    const held = JSON.parse(textOf(await agent.call('refund', { amount: 500 }, { progressToken: 'th' }))) as { hold_id: string };
    expect(held.hold_id).toMatch(/^hold_/);
    // A refusal: arguments the schema refuses (stage 5).
    const refused = await agent.call('work', { id: 5 as unknown as string }, { progressToken: 'tr' });
    expect(refused.isError).toBe(true);
    // A check-back: the tool with only `hold_id`.
    await agent.call('refund', { hold_id: held.hold_id }, { progressToken: 'tc' });
    await flush();
    expect(agent.progress()).toEqual([]);
    expect(f.started).toEqual([]);
    // A held call and a refusal had a slot, taken and released; the check-back is judged with none.
    expect(slots().slice(0, 2)).toEqual([true, true]);
    f.behave('ok', async (call) => void (await call.notify(1)));
    await agent.call('work', { id: 'ok' }, { progressToken: 'tr' });
    await flush();
    expect(agent.progress()).toEqual([{ progressToken: 'tr', progress: 1 }]);
  });
});

describe('MT-5: the slot is released on every exit before dispatch', () => {
  /** Sixteen failing calls of one principal, then a call that must get a slot and relay. */
  async function sixteenThenOne(
    hooks: NonNullable<Parameters<typeof createGate>[0]['hooks']>,
    fail: (f: Fixture, i: number) => Promise<void>,
  ): Promise<{ f: Fixture; agent: Spy }> {
    const f = await fixture('enforce', { hooks });
    const agent = await f.connect();
    for (let i = 0; i < RELAY_LIMITS.principalCalls; i += 1) await fail(f, i);
    return { f, agent };
  }

  it('after sixteen refusals at the commit (D9) of one principal, its next call has a slot and relays', async () => {
    let refuse = true;
    const { f, agent } = await sixteenThenOne({ journal: () => (refuse ? { rule: 'journal.unavailable' } : undefined) }, async (_f, i) => {
      const agentOne = await _f.connect();
      const result = await agentOne.call('work', { id: `d${i}` }, { progressToken: `d${i}` });
      expect(result.isError).toBe(true);
    });
    expect(f.started).toEqual([]);
    expect(slots()).toEqual(Array.from({ length: 16 }, () => true));
    refuse = false;
    f.behave('go', async (call) => void (await call.notify(1)));
    await agent.call('work', { id: 'go' }, { progressToken: 'tg' });
    await flush();
    expect(slots().at(-1)).toBe(true);
    expect(agent.progress()).toEqual([{ progressToken: 'tg', progress: 1 }]);
  });

  it('after sixteen throws before dispatch', async () => {
    let throwing = true;
    const { f, agent } = await sixteenThenOne(
      {
        reserve: async () => {
          if (throwing) throw new Error('reservation failed');
          return true;
        },
      },
      async (_f, i) => {
        await expect(_f.gate.callTool(ALICE, 'work', { id: `e${i}` }, live(), { callerMeta: { progressToken: `e${i}` }, progress: recordingChannel().channel })).rejects.toThrow();
      },
    );
    throwing = false;
    expect(slots()).toEqual(Array.from({ length: 16 }, () => true));
    f.behave('go', async (call) => void (await call.notify(1)));
    await agent.call('work', { id: 'go' }, { progressToken: 'tg' });
    await flush();
    expect(slots().at(-1)).toBe(true);
    expect(agent.progress()).toEqual([{ progressToken: 'tg', progress: 1 }]);
  });

  it('after sixteen aborts before dispatch: the abort frees each slot while the call still waits', async () => {
    let blocked: Array<() => void> = [];
    const f = await fixture('enforce', {
      hooks: {
        reserve: () =>
          new Promise((resolve) => {
            blocked.push(() => resolve(true));
          }),
      },
    });
    const controllers = Array.from({ length: 16 }, () => new AbortController());
    const channel = recordingChannel().channel;
    const pending = controllers.map((c, i) =>
      f.gate
        .callTool(ALICE, 'work', { id: `a${i}` }, c.signal, { callerMeta: { progressToken: `a${i}` }, progress: { ...channel, active: new Set() } })
        .catch(() => undefined),
    );
    for (let i = 0; i < 40 && blocked.length < 16; i += 1) await flush();
    expect(blocked).toHaveLength(16);
    expect(slots()).toEqual(Array.from({ length: 16 }, () => true));
    // A seventeenth waits for a slot nobody has: it gets none.
    const seventeen = f.gate.callTool(ALICE, 'work', { id: 'a16' }, live(), { callerMeta: { progressToken: 'a16' }, progress: { ...channel, active: new Set() } });
    await flush();
    expect(slots().at(-1)).toBe(false);
    for (const c of controllers) c.abort();
    // Aborted, each slot is free though the calls have not come back yet.
    const after = f.gate.callTool(ALICE, 'work', { id: 'a17' }, live(), { callerMeta: { progressToken: 'a17' }, progress: { ...channel, active: new Set() } });
    await flush();
    expect(slots().at(-1)).toBe(true);
    for (const release of blocked.splice(0)) release();
    for (let i = 0; i < 40 && blocked.length < 2; i += 1) {
      await flush();
      for (const release of blocked.splice(0)) release();
    }
    await Promise.all([...pending, seventeen, after]);
    blocked = [];
  });
});
