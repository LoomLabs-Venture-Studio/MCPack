/**
 * A stdio tool server that goes away (21D PR 3; GW-F1 to GW-F4, GW-M1): which calls are recorded as never sent, and
 * which as unknown.
 *
 * Every server here is a real process (test/support/leaving-upstream.mjs) that writes down what it received. "Never sent"
 * tells the agent to ask again, so a wrong one makes an action happen twice: every test ends by holding what the agent
 * read, the evidence, the usage and the metrics against each other and against the server's own list ({@link agree}).
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { isNoAnswer, isNotSent, STOPPED_RUN_TEXT, stoppedText } from '../src/backend.js';
import type { GateHandlerContext } from '../src/backend.js';
import { createMCPackServer } from '../src/index.js';
import { QUOTA_TEXTS } from '../src/pipeline/reserve.js';
import type { WindowRecord } from '../src/pipeline/rolling.js';
import { createProxyBackend, readUpstreams, startProxy } from '../src/proxy.js';
import type { ProxyUpstream } from '../src/proxy.js';
import type { AssembleInternals } from '../src/serve.js';
import type { CallerEvidenceRecord } from '../src/state/store.js';
import { createTestMemoryStateStore } from '../src/state/test-only.js';
import { StdioMonitor } from '../src/stdio-monitor.js';
import type { MCPackProxyConfig, UpstreamConfig } from '../src/types.js';
import { textOf } from './support/counting-upstream.js';
import { enforceFixture, HEALTHY_IO } from './support/enforce.js';
import { testPrincipal } from './support/gate-harness.js';
import { createStdioPair } from './support/line-transport.js';
import { memoryKeys } from './support/memory-keys.js';

const FIXTURE = fileURLToPath(new URL('./support/leaving-upstream.mjs', import.meta.url));
const TIMEOUT = 60_000;
/** For a wait on another process, on a slow runner. */
const WAIT = { timeout: 30_000, interval: 10 };
const TOOLS = ['work', 'read', 'slow', 'leave', 'crash', 'deafen', 'choke', 'fork'] as const;
const person = (subject: string) => testPrincipal({ kind: 'verified', issuer: 'https://issuer.example.com', subject, clientId: 'approvals', tenant: 'local' });
const BOB = person('person-b');
const OPS = person('person-o');

const dir = mkdtempSync(join(tmpdir(), 'mcpack-gone-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

interface Event {
  readonly event: 'start' | 'call' | 'partial' | 'deaf' | 'grandchild' | 'grandchild-read';
  readonly pid?: number;
  readonly n?: number;
  readonly whole?: boolean;
}

/** A server's entry, and what that server wrote down. */
function server() {
  const id = randomBytes(6).toString('hex');
  const log = join(dir, `${id}.log`);
  const release = join(dir, `${id}.release`);
  const events = (): Event[] => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter((line) => line !== '').map((line) => JSON.parse(line) as Event) : []);
  const pidOf = (event: Event['event']): number => events().find((each) => each.event === event)!.pid!;
  // Whatever a test left running, a grandchild too, whose parent is gone.
  cleanups.push(() => {
    for (const { pid } of events()) {
      try {
        if (pid !== undefined) process.kill(pid, 'SIGKILL');
      } catch {
        // It has ended.
      }
    }
  });
  const config: UpstreamConfig = { id: 'files', transport: 'stdio', command: process.execPath, args: [FIXTURE, `--log=${log}`, `--release=${release}`] };
  return {
    config,
    events,
    /** The `n` of each call it got. */
    received: () => events().filter((each) => each.event === 'call').map((each) => each.n!),
    wrote: (event: Event['event']) => vi.waitFor(() => expect(events().map((each) => each.event)).toContain(event), WAIT),
    kill: () => process.kill(pidOf('start'), 'SIGKILL'),
    release: () => writeFileSync(release, ''),
  };
}
type Server = ReturnType<typeof server>;

/** The name the rulebook, roles and callers use for a tool of the server `files`. */
const full = (name: string): string => `files.${name}`;

const key = () => ({ active: { id: `k-${randomBytes(4).toString('hex')}`, key: randomBytes(32) } });
/** Each tool has side effects but `read`, counts in one rolling cap, and is held from 900 on. */
const ENFORCED = {
  enforce: enforceFixture(),
  roleMapping: (principal: { subject: string }) => ({ 'person-b': 'finance', 'person-o': 'ops' })[principal.subject],
  keys: memoryKeys({ request: key(), requestState: key(), content: key(), webhook: key(), principal: key() }),
  rulebook: {
    version: 1,
    planApproverRole: 'finance',
    planCaps: { '*': { tools: {}, maxExpiresInSeconds: 86_400 } },
    rollingCaps: [{ id: 'day', tools: TOOLS.map(full), windowSeconds: 86_400, calls: 100_000 }],
    tools: Object.fromEntries(
      TOOLS.map((name) => [
        full(name),
        {
          needsPlan: false,
          effect: 'pay',
          measure: { arg: '/n', unit: 'cents' },
          hold: { approvalThreshold: 900_000, when: [{ id: 'pay.large', arg: '/n', op: 'gt', value: 899 }], approverRole: 'finance' },
          sideEffects: name === 'read' ? 'none' : 'retryable',
          handlerTimeoutMs: 60_000,
          ...(name === 'read' ? {} : { deadLetter: { role: 'ops' } }),
        },
      ]),
    ),
  },
};

/** A gate in front of `upstream`, started as `createMCPackProxy` starts it, but for the test's store, log and enforce seam. */
async function gate(upstream: Server, config: object = ENFORCED) {
  const store = createTestMemoryStateStore();
  const lines: string[] = [];
  const internal: AssembleInternals = { store, enforceIo: HEALTHY_IO, evidenceIo: { log: (line) => void lines.push(line) } };
  const surface = await startProxy(
    { roles: { agent: { tools: TOOLS.map(full) }, finance: { tools: [full('read')] }, ops: { tools: [full('read')] } }, defaultRole: 'agent', upstreams: [upstream.config], ...config } as unknown as MCPackProxyConfig,
    internal,
  );
  cleanups.push(() => surface.handle.destroy({ timeoutMs: 0 }));
  const pair = createStdioPair();
  const served = await surface.serveStdio({ input: pair.serverInput, output: pair.serverOutput });
  const client = new Client({ name: 'gone-test', version: '1.0.0' });
  await client.connect(pair.client);
  cleanups.push(async () => (await client.close(), await served.close()));

  const { approvals } = surface.handle;
  const values = async <T>(prefix: string): Promise<T[]> => {
    const out: T[] = [];
    for await (const [, entry] of store.scan(prefix)) out.push(entry.value as T);
    return out;
  };
  /** The calls the agent was told were never sent. */
  const told: number[] = [];
  const noted = (n: number, result: CallToolResult): CallToolResult => {
    if (/nothing was sent/i.test(textOf(result))) told.push(n);
    return result;
  };
  const g = {
    surface,
    told,
    /** The operator's lines about this server. */
    lines: () => lines.filter((line) => line.includes('upstream "files"')),
    metrics: () => {
      const { upstreams } = surface.handle.metrics();
      expect(Object.keys(upstreams)).toEqual(['files']);
      return upstreams['files']!;
    },
    call: async (name: string, n: number, extra: object = {}, options: object = {}) =>
      noted(n, (await client.callTool({ name: full(name), arguments: { n, ...extra } }, options)) as CallToolResult),
    through: async (name: string, n: number) =>
      noted(n, (await client.callTool({ name: 'call_tool', arguments: { name: full(name), arguments: { n } } })) as CallToolResult),
    hold: async (name: string, n: number) => (JSON.parse(textOf((await client.callTool({ name: full(name), arguments: { n } })) as CallToolResult)) as { hold_id: string }).hold_id,
    /** Approve a held call, and wait until its run has ended. */
    async approve(holdId: string) {
      const { statementDigest } = (await approvals.get(BOB, holdId))!;
      expect(await approvals.decide(BOB, holdId, { decision: 'approve', statementDigest })).toEqual({ ok: true, status: 'executing' });
      await vi.waitFor(async () => expect((await approvals.get(BOB, holdId))!.status).not.toBe('executing'), WAIT);
    },
    async redispatch(holdId: string) {
      const { executions, statementDigest } = (await approvals.deadLetter(OPS, holdId))!;
      const answer = await approvals.act(OPS, holdId, { action: 'redispatch', executionId: executions.at(-1)!.id, statementDigest });
      await vi.waitFor(async () => expect((await approvals.deadLetter(OPS, holdId))!.executions.every((each) => each.outcome !== 'running')).toBe(true), WAIT);
      return answer;
    },
    approvals,
    checkBack: async (name: string, holdId: string) => (await client.callTool({ name: full(name), arguments: { hold_id: holdId } })) as CallToolResult,
    /** The last record of each call and run: its phase and rules. */
    async final() {
      const records = (await values<CallerEvidenceRecord>('evidence/')).filter((r) => r.phase === 'completed' || r.phase === 'uncertain');
      return records.map((r) => `${r.phase} ${r.outcome}: ${r.rulesFired.join(', ')}`);
    },
    /** How many calls the rolling cap still counts. */
    charged: async () => (await values<WindowRecord>('rolling/')).flatMap((w) => w.buckets).reduce((sum, [, calls]) => sum + calls, 0),
  };
  return g;
}
type Gate = Awaited<ReturnType<typeof gate>>;

/**
 * Whatever happened: no call that was told, or recorded, as never sent is in the server's list; and the agent's texts, the
 * evidence, the metrics and the usage name the same number of calls. `runs` are the never-sent runs, which no direct
 * answer tells of; `dispatched` is every call and run that the gate let through.
 */
async function agree(g: Gate, upstream: Server, dispatched: number, runs = 0): Promise<void> {
  const received = upstream.received();
  expect(new Set(received).size).toBe(received.length);
  expect(g.told.filter((n) => received.includes(n))).toEqual([]);
  const unsent = g.told.length + runs;
  const { answered, refused, notSent, unknown } = g.metrics();
  expect({ notSent, refused, all: answered + notSent + unknown }).toEqual({ notSent: unsent, refused: 0, all: dispatched });
  await vi.waitFor(async () => expect((await g.final()).length).toBe(dispatched), WAIT);
  expect((await g.final()).filter((record) => record.includes('call.not_sent'))).toHaveLength(unsent);
  expect(await g.charged()).toBe(dispatched - unsent);
}

/** The text without its decision ID, which a call with a rulebook entry has. */
const plain = (result: CallToolResult): string => {
  expect(textOf(result)).toMatch(/ \(decision dec_[A-Za-z0-9_-]+\)$/);
  return textOf(result).replace(/ \(decision [^)]*\)$/, '');
};
const stopped = (g: Gate) => vi.waitFor(() => expect(g.metrics().state).toBe('exited'), WAIT);
const NEVER = 'completed deny: quota.failed_not_sent, call.not_sent';
const LOST = 'uncertain allow: quota.uncertain_error';
const EXITED = 'MCPack: upstream "files" exited; its 8 tools are answered as not sent until a restart.';
const DEAF = 'MCPack: upstream "files" no longer takes calls; its 8 tools are answered as not sent until a restart.';

describe('GW-F: a call is never sent only when its server had gone before the write', () => {
  it('the texts are those of the design', () => {
    expect(stoppedText('files.read')).toBe(
      'Tool "files.read" failed: its tool server has stopped, so nothing was sent to it. It is unavailable until the gate restarts; tell the operator.',
    );
    expect(STOPPED_RUN_TEXT).toBe(
      'This call did not run: its tool server had stopped, so nothing was sent to it. The approval is used up. Ask again once the gate has been restarted.',
    );
  });

  it('GW-F1: the server exits before the write: later calls are never sent, directly and through call_tool, with side effects or without', async () => {
    const upstream = server();
    const g = await gate(upstream);
    expect(textOf(await g.call('work', 1))).toBe('did 1');
    expect(g.metrics()).toEqual({ transport: 'stdio', state: 'serving', answered: 1, refused: 0, notSent: 0, unknown: 0, sessions: 0, withheld: 0 });
    await g.call('leave', 2);
    await stopped(g);
    expect(plain(await g.call('work', 3))).toBe(stoppedText('files.work'));
    expect(plain(await g.through('work', 4))).toBe(stoppedText('files.work'));
    expect(plain(await g.call('read', 5))).toBe(stoppedText('files.read'));
    expect(upstream.received()).toEqual([1, 2]);
    expect((await g.final()).filter((record) => record === NEVER)).toHaveLength(3);
    expect(g.metrics()).toEqual({ transport: 'stdio', state: 'exited', answered: 2, refused: 0, notSent: 3, unknown: 0, sessions: 0, withheld: 0 });
    // Said once, whatever the number of calls.
    expect(g.lines()).toEqual([EXITED]);
    await agree(g, upstream, 5);
  }, TIMEOUT);

  it('GW-F2: the server gets the call and exits without an answer: unknown, and still charged; only the next call is never sent', async () => {
    const upstream = server();
    const g = await gate(upstream);
    const running = g.call('slow', 1);
    await upstream.wrote('call');
    expect(plain(await g.call('crash', 2))).toBe(QUOTA_TEXTS.uncertain);
    expect(plain(await running)).toBe(QUOTA_TEXTS.uncertain);
    await stopped(g);
    expect(g.told).toEqual([]);
    expect(plain(await g.call('work', 3))).toBe(stoppedText('files.work'));
    expect(upstream.received()).toEqual([1, 2]);
    expect((await g.final()).sort()).toEqual([NEVER, LOST, LOST]);
    expect(g.lines()).toEqual([EXITED]);
    await agree(g, upstream, 3);
  }, TIMEOUT);

  it('GW-F3: the server closes its input and runs on: the write that fails is unknown, the next call is never sent, and a call in progress is still answered', async () => {
    const upstream = server();
    const g = await gate(upstream);
    const running = g.call('slow', 1);
    await upstream.wrote('call');
    await g.call('deafen', 2);
    await upstream.wrote('deaf');
    // Nothing tells MCPack before it writes.
    expect(g.metrics().state).toBe('serving');
    expect(plain(await g.call('work', 3))).toBe(QUOTA_TEXTS.uncertain);
    expect(g.metrics().state).toBe('exited');
    expect(g.told).toEqual([]);
    expect(plain(await g.call('work', 4))).toBe(stoppedText('files.work'));
    upstream.release();
    expect(textOf(await running)).toBe('did 1');
    expect(upstream.received()).toEqual([1, 2]);
    // Killed later: the operator has been told.
    upstream.kill();
    expect(plain(await g.call('work', 5))).toBe(stoppedText('files.work'));
    expect(g.lines()).toEqual([DEAF]);
    await agree(g, upstream, 5);
  }, TIMEOUT);

  it('GW-F3: the server exits while a large message is being written: unknown, though it never got the whole call', async () => {
    const upstream = server();
    const g = await gate(upstream);
    await g.call('choke', 1);
    expect(plain(await g.call('work', 2, { pad: 'x'.repeat(3 * 1024 * 1024) }))).toBe(QUOTA_TEXTS.uncertain);
    expect(upstream.events().filter((each) => each.event === 'partial').map((each) => each.whole)).toEqual([false]);
    await stopped(g);
    expect(plain(await g.call('work', 3))).toBe(stoppedText('files.work'));
    expect(upstream.received()).toEqual([1]);
    expect((await g.final()).sort()).toEqual([NEVER, 'completed allow: quota.completed', LOST].sort());
    expect(g.lines()).toHaveLength(1);
    await agree(g, upstream, 3);
  }, TIMEOUT);

  it('GW-F1: the server exits and another process keeps its input and output open: later calls are never sent, and that process gets none', async () => {
    const upstream = server();
    const g = await gate(upstream);
    await g.call('fork', 1);
    await stopped(g);
    await upstream.wrote('grandchild');
    expect(plain(await g.call('work', 2))).toBe(stoppedText('files.work'));
    // Past the 2 s for which the transport still reads what the server left behind.
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    expect(plain(await g.call('work', 3))).toBe(stoppedText('files.work'));
    expect(upstream.events().map((each) => each.event)).toEqual(['start', 'call', 'grandchild']);
    await agree(g, upstream, 3);
  }, TIMEOUT);

  it('GW-F4: a held call approved after the exit: failed and never sent, the approval used up, its usage given back', async () => {
    const upstream = server();
    const g = await gate(upstream);
    const holdId = await g.hold('work', 950);
    await g.call('leave', 1);
    await stopped(g);
    await g.approve(holdId);
    expect((await g.approvals.get(BOB, holdId))!.status).toBe('failed');
    expect(textOf(await g.checkBack('work', holdId))).toContain(STOPPED_RUN_TEXT);
    expect(await g.final()).toContain('completed allow: hold.failed, call.not_sent');
    expect(await g.approvals.deadLetter(OPS, holdId)).toBeUndefined();
    expect(upstream.received()).toEqual([1]);
    await agree(g, upstream, 2, 1);
  }, TIMEOUT);

  it('GW-F4: a run that lost its reply is a dead letter; run again after the exit it is never sent, and is the same dead letter as before', async () => {
    const upstream = server();
    const g = await gate(upstream);
    const holdId = await g.hold('crash', 951);
    await g.approve(holdId);
    expect((await g.approvals.get(BOB, holdId))!.status).toBe('uncertain');
    await stopped(g);
    expect(await g.redispatch(holdId)).toMatchObject({ ok: true });
    const { status, executions } = (await g.approvals.deadLetter(OPS, holdId))!;
    expect(status).toBe('uncertain');
    expect(executions.map(({ outcome, errorClass, notSent }) => ({ outcome, errorClass, notSent }))).toEqual([
      { outcome: 'uncertain', errorClass: 'lost_reply', notSent: undefined },
      { outcome: 'failed', errorClass: undefined, notSent: true },
    ]);
    expect(upstream.received()).toEqual([951]);
    // The first run stays charged: it may have happened.
    await agree(g, upstream, 2, 1);
  }, TIMEOUT);

  it('watch mode, no rulebook entry: the tool reads as failed under its full name, and the call is no use of it in the analytics', async () => {
    const upstream = server();
    const g = await gate(upstream, {});
    await g.call('leave', 1);
    await stopped(g);
    expect(textOf(await g.call('work', 2))).toBe(stoppedText('files.work'));
    expect(textOf(await g.through('work', 3))).toBe(stoppedText('files.work'));
    expect(g.metrics()).toMatchObject({ answered: 1, notSent: 2, unknown: 0 });
    expect(await g.final()).toEqual(expect.arrayContaining(['completed allow: call.not_sent']));
    expect(g.surface.handle.getAnalytics().calls.map((each) => each.tool)).toEqual(['files.leave']);
  }, TIMEOUT);

  it('a server killed at any moment under load: no call recorded as never sent was received', async () => {
    let state = 21_003;
    const random = (below: number): number => (state = (state * 48_271) % 2_147_483_647) % below;
    let unsent = 0;
    for (let round = 0; round < 6; round += 1) {
      const upstream = server();
      const g = await gate(upstream);
      const killAt = 20 + random(120);
      let next = 0;
      const worker = async (): Promise<void> => {
        while (next < 200) {
          const n = next++;
          if (n === killAt) upstream.kill();
          await g.call('work', n, random(4) === 0 ? { pad: 'x'.repeat(random(200_000)) } : {});
        }
      };
      await Promise.all(Array.from({ length: 8 }, worker));
      await agree(g, upstream, 200);
      expect(g.lines()).toHaveLength(1);
      unsent += g.told.length;
    }
    expect(unsent).toBeGreaterThan(100);
  }, 180_000);
});

describe('GW-F: the transport between the question and the write', () => {
  const context = (signal: AbortSignal) => ({ toolName: 'work', principal: BOB, role: 'agent', signal }) as unknown as GateHandlerContext;
  async function backend(upstream: Server, transport: object = {}) {
    const lines: string[] = [];
    const proxied = await createProxyBackend(readUpstreams([upstream.config]) as ProxyUpstream, { log: (line) => void lines.push(line), transport });
    cleanups.push(() => proxied.backend.close!());
    return { ...proxied, lines, call: (n: number, extra = 0, signal = new AbortController().signal) => proxied.backend.call('files.work', { n, extra }, context(signal)) };
  }

  it('a server that goes after the question and before the write: `send` refuses, which means the same', async () => {
    const upstream = server();
    const { call, transport, monitor } = await backend(upstream);
    // The call has asked, and the SDK has it, but hasn't written it yet.
    const asked = call(1);
    expect(transport.gone).toBe(false);
    void transport.close();
    const result = await asked;
    expect([isNotSent(result), isNoAnswer(result), textOf(result)]).toEqual(['stopped', true, stoppedText('files.work')]);
    expect(monitor.metrics()).toMatchObject({ notSent: 1, unknown: 0 });
    expect(upstream.received()).toEqual([]);
  }, TIMEOUT);

  it("a call the gate has given up is never `never sent`, and the SDK's \"Not connected\" is not either", async () => {
    const upstream = server();
    const { call, transport, monitor } = await backend(upstream);
    await transport.close();
    const given = await call(1, 0, AbortSignal.abort());
    expect([isNotSent(given), isNoAnswer(given)]).toEqual([undefined, true]);
    expect(monitor.metrics()).toMatchObject({ notSent: 0, unknown: 1 });
    // The SDK's client has no transport any more. Its own word is not taken, only this transport's.
    vi.spyOn(transport, 'gone', 'get').mockReturnValue(false);
    const refused = await call(2);
    expect(textOf(refused)).toContain('Not connected');
    expect([isNotSent(refused), isNoAnswer(refused)]).toEqual([undefined, true]);
    expect(monitor.metrics()).toMatchObject({ notSent: 0, unknown: 2 });
  }, TIMEOUT);

  it('each call is written once, also when the server asks for it again: a refused second write would hide the first', async () => {
    const upstream = server();
    const { backend: proxied } = await backend(upstream);
    const result = await proxied.call('files.work', { n: 1, ask: true }, context(new AbortController().signal));
    expect(textOf(result)).toBe('did 1');
    expect(upstream.received()).toEqual([1]);
  }, TIMEOUT);

  it('a server stopped for a message over the limit no longer takes calls', async () => {
    const upstream = server();
    const { call, monitor, lines } = await backend(upstream, { maxMessageBytes: 8_192 });
    monitor.serving(1, () => false);
    expect(textOf(await call(1))).toBe('did 1');
    expect(lines).toEqual([]);
    const lost = await call(2, 10_000);
    expect([isNotSent(lost), isNoAnswer(lost)]).toEqual([undefined, true]);
    expect(isNotSent(await call(3))).toBe('stopped');
    expect(upstream.received()).toEqual([1, 2]);
    expect(monitor.metrics()).toMatchObject({ state: 'exited', answered: 1, notSent: 1, unknown: 1 });
    expect(lines).toEqual(['MCPack: upstream "files" no longer takes calls; its 1 tool is answered as not sent until a restart.']);
  }, TIMEOUT);
});

describe('GW-M1: metrics per tool server, and the operator line', () => {
  it('is empty without a tool server', async () => {
    const { handle } = await createMCPackServer({ name: 'own', version: '1.0.0', allowAll: true, tools: [{ name: 'a', inputSchema: { type: 'object' }, handler: () => 'a' }] });
    cleanups.push(() => handle.destroy());
    expect(handle.metrics().upstreams).toEqual({});
    expect('upstream' in handle.metrics()).toBe(false);
  });

  it('a server that goes before the gate serves is said once it does; a log that throws changes nothing', () => {
    const lines: string[] = [];
    const monitor = new StdioMonitor('files', (line) => {
      lines.push(line);
      throw new Error('broken');
    });
    monitor.onGone(true);
    expect(lines).toEqual([]);
    monitor.serving(8, () => false);
    expect(lines).toEqual([EXITED]);
  });

  it('a server that exits while the gate stops says nothing new', async () => {
    const upstream = server();
    const g = await gate(upstream);
    const running = g.call('slow', 1);
    await upstream.wrote('call');
    // The gate waits for the call in progress; the server goes meanwhile.
    const destroyed = g.surface.handle.destroy();
    upstream.kill();
    await Promise.all([running, destroyed]);
    expect(g.metrics()).toMatchObject({ state: 'exited', unknown: 1 });
    expect(g.lines()).toEqual([]);
  }, TIMEOUT);
});
