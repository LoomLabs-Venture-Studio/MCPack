/**
 * What is kept for a request goes with its connection (`closeWithConnection`,
 * src/transport/answers.ts), on the MCP edge and on the approver listener, over
 * real sockets: the entry a shutdown waits for, a call that is running, a
 * subscription, and what the approver listener has begun.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import type { IncomingMessage, Server as HttpServer, ServerResponse } from 'node:http';
import { connect } from 'node:net';
import type { AddressInfo, NetConnectOpts, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Server } from '@modelcontextprotocol/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ApprovalQueue } from '../src/approvals/queue.js';
import { startApproverListener, startApproverListenerDuty } from '../src/approver/listener.js';
import type { ApproverDutyHost } from '../src/approver/listener.js';
import type { Principal } from '../src/contracts.js';
import type { DutyHandle, DutyWork } from '../src/journal/duties.js';
import { createAnswers } from '../src/transport/answers.js';
import type { Answers } from '../src/transport/answers.js';
import { createHttpEdge, createHttpServer } from '../src/transport/http-edge.js';
import type { NodeAdapterModule } from '../src/transport/http-edge.js';

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Room for a slow runner. Nothing here takes a second on its own. */
const SOON = { timeout: 8_000, interval: 10 };
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const CALLER: Principal = Object.freeze({
  kind: 'verified' as const, issuer: 'https://issuer.test.invalid', subject: 'caller', clientId: 'client', tenant: 'ns',
  delegation: Object.freeze([]), scopes: Object.freeze([]), quotaKey: '["q"]', userKey: '["u"]', tokenExpiresAt: 4_000_000_000,
});

/** A register that says how many requests came in and how many of them it still keeps. */
function countedAnswers() {
  const inner = createAnswers();
  const kept = new Set<object>();
  const seen = { begun: 0 };
  const answers: Answers = {
    ...inner,
    begin(made) {
      const entry = {};
      const done = inner.begin(made);
      seen.begun += 1;
      kept.add(entry);
      return () => (kept.delete(entry), done());
    },
  };
  return { answers, seen, kept };
}

/** Nothing is kept, so a copy that leaves waits for nothing. */
async function expectNothingKept({ answers, kept }: ReturnType<typeof countedAnswers>): Promise<void> {
  await vi.waitFor(() => expect(kept.size).toBe(0), SOON);
  expect(await Promise.race([answers.left().then(() => 'at once'), sleep(1_000)])).toBe('at once');
}

/** Sends `text` in one write; `ended` once the server has closed its side (this side then closes too, unless `allowHalfOpen`). */
function open(to: NetConnectOpts, text: string): { readonly socket: Socket; readonly ended: Promise<unknown>; readonly got: () => string } {
  const socket = connect(to);
  cleanups.push(() => socket.destroy());
  let got = '';
  socket.setEncoding('latin1').on('data', (part: string) => (got += part)).on('error', () => undefined);
  const ended = new Promise((resolve) => socket.once('end', resolve));
  socket.write(text);
  return { socket, ended, got: () => got };
}

// ─── The MCP edge ──────────────────────────────────────────────────────────────

const META = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientInfo': { name: 'c', version: '1' },
  'io.modelcontextprotocol/clientCapabilities': {},
};
const CALL = { method: 'tools/call', params: { name: 'wait', arguments: {} } };
const LISTEN = { method: 'subscriptions/listen', params: { notifications: { toolsListChanged: true }, _meta: META } };

function post(token: string, message: { method: string; params: object }): string {
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, ...message });
  const modern = message === LISTEN ? 'mcp-protocol-version: 2026-07-28\r\nmcp-method: subscriptions/listen\r\n' : '';
  return (
    `POST /mcp HTTP/1.1\r\nhost: 127.0.0.1\r\nauthorization: Bearer ${token}\r\ncontent-type: application/json\r\n` +
    `accept: application/json, text/event-stream\r\n${modern}content-length: ${Buffer.byteLength(body)}\r\n\r\n${body}`
  );
}

const listenersOf = (socket: Socket): number => socket.listenerCount('finish') + socket.listenerCount('close');

/** An edge whose one tool answers `quick` calls and otherwise runs until its call is cancelled. A refused token is refused at `refuse()`. */
async function startEdge(quick = false) {
  const register = countedAnswers();
  let refuse: () => void = () => undefined;
  const refused = new Promise<void>((resolve) => (refuse = resolve));
  /** Of each request the SDK was given: aborted once its caller has left. */
  const left: AbortSignal[] = [];
  const tools = { running: 0, cancelled: 0 };
  /** How often each response said that it closed. */
  const closes = new Map<ServerResponse, number>();
  const requests: IncomingMessage[] = [];
  const connections: { readonly socket: Socket; readonly listeners: number }[] = [];
  const edge = await createHttpEdge({
    resourceUrl: 'http://127.0.0.1/mcp',
    authorizationServers: ['https://issuer.test.invalid'],
    answers: register.answers,
    authenticate: async (_endpoint, authorization) => {
      if (authorization === 'Bearer good') return CALLER;
      await refused;
      throw new Error('refused');
    },
    importNode: async (): Promise<NodeAdapterModule> => {
      const { toNodeHandler } = await import('@modelcontextprotocol/node');
      return { toNodeHandler: (handler, options) => toNodeHandler({ fetch: (request, given) => (left.push(request.signal), handler.fetch(request, given)) }, options) };
    },
    factory: () => {
      const server = new Server({ name: 'x', version: '1' }, { capabilities: { tools: { listChanged: true } } });
      server.setRequestHandler('tools/call', async (_request, { mcpReq: { signal } }) => {
        if (!quick) {
          tools.running += 1;
          await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
          tools.cancelled += 1;
        }
        return { content: [] };
      });
      return server;
    },
  });
  const server: HttpServer = createHttpServer(edge);
  server.on('connection', (socket) => connections.push({ socket, listeners: listenersOf(socket) }));
  server.prependListener('request', (req, res) => {
    requests.push(req);
    closes.set(res, 0);
    res.on('close', () => closes.set(res, closes.get(res)! + 1));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(async () => {
    refuse();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await edge.close();
  });
  const to = { host: '127.0.0.1', port: (server.address() as AddressInfo).port };
  return { ...register, register, refuse, left, tools, closes, requests, connections, server, to };
}

describe('the MCP edge: a request that gets no answer is forgotten when its connection closes', () => {
  it('requests without a good token', async () => {
    const h = await startEdge();
    const client = open(h.to, post('bad', CALL).repeat(4));
    await vi.waitFor(() => expect(h.seen.begun).toBe(4), SOON);
    h.refuse();
    await client.ended;
    expect(client.got()).toMatch(/^HTTP\/1\.1 401 /);
    await expectNothingKept(h.register);
    expect([...h.closes.values()]).toEqual([1, 1, 1, 1]);
  });

  it('requests that ran after one that was refused: a running call is cancelled, a subscription ends', async () => {
    const h = await startEdge();
    const client = open(h.to, post('bad', CALL) + post('good', CALL) + post('good', LISTEN));
    await vi.waitFor(() => expect([h.tools.running, h.left.length]).toEqual([1, 2]), SOON);
    expect(h.left.map((signal) => signal.aborted)).toEqual([false, false]);
    h.refuse();
    await client.ended;
    await expectNothingKept(h.register);
    expect(h.left.map((signal) => signal.aborted)).toEqual([true, true]);
    await vi.waitFor(() => expect(h.tools.cancelled).toBe(1), SOON);
    expect([...h.closes.values()]).toEqual([1, 1, 1]);
  });

  it.each(['leaves', 'resets the connection'] as const)('a client that %s while its first call runs: every call and subscription of its connection ends', async (how) => {
    const h = await startEdge();
    const client = open(h.to, post('good', CALL).repeat(2) + post('good', LISTEN));
    await vi.waitFor(() => expect([h.tools.running, h.left.length]).toEqual([2, 3]), SOON);
    if (how === 'leaves') client.socket.destroy();
    else client.socket.resetAndDestroy();
    await expectNothingKept(h.register);
    expect(h.left.map((signal) => signal.aborted)).toEqual([true, true, true]);
    await vi.waitFor(() => expect(h.tools.cancelled).toBe(2), SOON);
    expect([...h.closes.values()]).toEqual([1, 1, 1]);
  });

  it('a request whose turn has come closes once', async () => {
    const h = await startEdge();
    const client = open(h.to, post('good', { method: 'tools/list', params: {} }) + post('good', CALL));
    await vi.waitFor(() => expect([h.tools.running, [...h.closes.values()]]).toEqual([1, [1, 0]]), SOON);
    client.socket.destroy();
    await expectNothingKept(h.register);
    expect([...h.closes.values()]).toEqual([1, 1]);
  });

  it('a client that leaves before it is signed in', async () => {
    const h = await startEdge();
    const client = open(h.to, post('bad', CALL).repeat(3));
    await vi.waitFor(() => expect(h.seen.begun).toBe(3), SOON);
    client.socket.destroy();
    await expectNothingKept(h.register);
    // The answers come when nobody is there any more.
    h.refuse();
    await sleep(50);
    expect([...h.closes].map(([res, times]) => [res.destroyed, times])).toEqual([[true, 1], [true, 1], [true, 1]]);
  });
});

describe('the MCP edge: after an answer that ends the connection, while it stays open for what the client still sends', () => {
  /** A refused request, one that runs and one whose body isn't finished, in one write; back once the refusal is there. */
  async function refusedFirst() {
    const h = await startEdge();
    const last = post('good', CALL);
    const client = open({ ...h.to, allowHalfOpen: true }, post('bad', CALL) + post('good', CALL) + last.slice(0, -10));
    await vi.waitFor(() => expect([h.seen.begun, h.tools.running]).toEqual([3, 1]), SOON);
    h.refuse();
    await client.ended;
    expect(client.got()).toMatch(/^HTTP\/1\.1 401 /);
    return { ...h, client, rest: last.slice(-10), socket: h.connections[0]!.socket };
  }

  it('nothing is kept for the requests behind it, and a running call is cancelled', async () => {
    const h = await refusedFirst();
    await h.answers.left();
    await vi.waitFor(() => expect(h.tools.cancelled).toBe(1), SOON);
    expect([h.kept.size, h.socket.destroyed]).toEqual([0, false]);
    expect([...h.closes.values()]).toEqual([1, 1, 1]);
    // Its close adds nothing.
    h.client.socket.destroy();
    await vi.waitFor(() => expect(h.socket.closed).toBe(true), SOON);
    expect([...h.closes.values()]).toEqual([1, 1, 1]);
  });

  it('a request that is finished only then is not run', async () => {
    const h = await refusedFirst();
    await h.answers.left();
    h.client.socket.write(h.rest);
    await vi.waitFor(() => expect(h.requests[2]!.readableEnded).toBe(true), SOON);
    await sleep(50);
    expect([h.tools.running, h.left.length, h.kept.size]).toEqual([1, 1, 0]);
  });
});

describe('the MCP edge: a connection that stays open collects no listeners', () => {
  it('50 requests one after another leave none; many open at once share theirs', async () => {
    const h = await startEdge(true);
    const client = open(h.to, '');
    const answers = (): number => client.got().split('HTTP/1.1 200 ').length - 1;
    for (let i = 1; i <= 50; i += 1) {
      client.socket.write(post('good', CALL));
      await vi.waitFor(() => expect(answers()).toBe(i), { ...SOON, interval: 1 });
    }
    expect(h.connections).toHaveLength(1);
    const { socket, listeners } = h.connections[0]!;
    // While it is open: Node closes an idle connection after 5 s, and its listeners go with it.
    const noneLeft = () => vi.waitFor(() => expect([socket.destroyed, listenersOf(socket)]).toEqual([false, listeners]), SOON);
    await noneLeft();
    await expectNothingKept(h.register);

    let most = 0;
    h.server.prependListener('request', () => void queueMicrotask(() => (most = Math.max(most, listenersOf(socket)))));
    client.socket.write(post('good', CALL).repeat(20));
    await vi.waitFor(() => expect(answers()).toBe(70), SOON);
    // Node's own for the response being written, and a pair for all 20.
    expect(most).toBeGreaterThan(listeners);
    expect(most).toBeLessThanOrEqual(listeners + 3);
    await noneLeft();
    await expectNothingKept(h.register);
    expect(new Set(h.closes.values())).toEqual(new Set([1]));
  });
});

// ─── The approver listener ─────────────────────────────────────────────────────

const get = (token: string, path: string): string => `GET ${path} HTTP/1.1\r\nhost: 127.0.0.1\r\nauthorization: Bearer ${token}\r\n\r\n`;

/** How long this listener goes on answering what it has begun, once it closes. */
const BOUND_MS = 8_000;

/** An approver listener whose lists never answer; a refused token is refused at `refuse()`. */
async function startApprover(kind: 'a Unix socket' | 'loopback TCP' | 'the listener duty') {
  const root = mkdtempSync(join(tmpdir(), 'mcpack-cc-'));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const register = countedAnswers();
  let refuse: () => void = () => undefined;
  const refused = new Promise<void>((resolve) => (refuse = resolve));
  const lists = { running: 0 };
  const input = {
    queue: { list: () => ((lists.running += 1), new Promise(() => undefined)), get: async () => undefined } as unknown as ApprovalQueue,
    authenticate: async (authorization: string | undefined) => {
      if (authorization === 'Bearer good') return CALLER;
      await refused;
      throw new Error('refused');
    },
    options: kind === 'loopback TCP' ? { tcp: { port: 0 } } : { socketPath: join(root, 'a', 's') },
    answers: register.answers,
    answerBoundMs: BOUND_MS,
  };
  const env = { platform: 'linux' as const, uid: process.getuid!(), tmpdir: root };
  let listener;
  if (kind === 'the listener duty') {
    let work: DutyWork;
    const handle: DutyHandle = Object.freeze({ name: 'listener' as const, held: true, lockHeld: true, epoch: 1, takeovers: 0, fenceRefusals: 0, fence: () => null, fenceRefused: () => undefined });
    const host: ApproverDutyHost = { register: (given) => ((work = given), handle), unregister: async () => work.stop('stopped') };
    listener = await startApproverListenerDuty(input, host, env, { log: () => undefined });
    await work!.start(handle);
  } else listener = await startApproverListener(input, env);
  cleanups.push(() => (refuse(), listener.close()));
  const { address } = listener;
  const to: NetConnectOpts = 'socketPath' in address ? { path: address.socketPath } : { host: address.host, port: address.port };
  return { ...register, register, refuse, lists, listener, to };
}

/** The listener has nothing begun: when it closes, a connection without a whole request is cut at once, not at the bound. */
async function expectNothingBegun(h: Awaited<ReturnType<typeof startApprover>>): Promise<void> {
  const half = open(h.to, '');
  await new Promise((resolve) => half.socket.once('connect', resolve));
  half.socket.write('GET /v0/holds HTTP/1.1\r\nhost: ');
  await sleep(50);
  const cut = new Promise((resolve) => half.socket.once('close', resolve));
  const start = performance.now();
  void h.listener.close();
  await cut;
  expect(performance.now() - start).toBeLessThan(BOUND_MS / 2);
}

describe.skipIf(process.platform === 'win32').each(['a Unix socket', 'loopback TCP', 'the listener duty'] as const)(
  'the approver listener (%s): a request that gets no answer is forgotten when its connection closes',
  (kind) => {
    it('requests without a good token', async () => {
      const h = await startApprover(kind);
      const client = open(h.to, get('bad', '/v0/holds').repeat(4));
      await vi.waitFor(() => expect(h.seen.begun).toBe(4), SOON);
      h.refuse();
      await client.ended;
      expect(client.got()).toMatch(/^HTTP\/1\.1 401 /);
      await expectNothingKept(h.register);
      await expectNothingBegun(h);
    }, 30_000);

    it('requests that ran after one that was refused', async () => {
      const h = await startApprover(kind);
      const client = open(h.to, get('bad', '/v0/holds') + get('good', '/v0/holds/h1') + get('good', '/v0/holds'));
      await vi.waitFor(() => expect(h.lists.running).toBe(1), SOON);
      h.refuse();
      await client.ended;
      await expectNothingKept(h.register);
      await expectNothingBegun(h);
    }, 30_000);

    it('one whose body is not finished, behind an answer that ends the connection: nothing waits for the client', async () => {
      const h = await startApprover(kind);
      const half = 'POST /v0/holds/h1/decision HTTP/1.1\r\nhost: 127.0.0.1\r\nauthorization: Bearer good\r\ncontent-type: application/json\r\ncontent-length: 100\r\n\r\n{';
      const client = open({ ...h.to, allowHalfOpen: true }, get('bad', '/v0/holds') + half);
      await vi.waitFor(() => expect(h.seen.begun).toBe(2), SOON);
      h.refuse();
      await client.ended;
      expect(client.got()).toMatch(/^HTTP\/1\.1 401 /);
      expect(await Promise.race([h.answers.left().then(() => 'at once'), sleep(1_000)])).toBe('at once');
      expect(h.kept.size).toBe(0);
      await expectNothingBegun(h);
    }, 30_000);

    it('a client that leaves while its first request is answered', async () => {
      const h = await startApprover(kind);
      const client = open(h.to, get('good', '/v0/holds') + get('good', '/v0/holds/h1') + get('good', '/v0/holds'));
      await vi.waitFor(() => expect(h.lists.running).toBe(2), SOON);
      client.socket.destroy();
      await expectNothingKept(h.register);
      await expectNothingBegun(h);
    }, 30_000);
  },
);
