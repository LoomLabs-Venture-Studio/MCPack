/**
 * 22-23: a copy that leaves lets its callers read their answers
 * (`src/transport/answers.ts`; docs/journal.md "Stopping a copy" and "A newer
 * version beside an older one"), in process, over real sockets.
 *
 * The end of the process is played by destroying the process's own ends of
 * those sockets: what the operating system has by then still arrives, what is
 * in this process's buffers is lost, as at a real exit. Real exits: QA's
 * scripts, by hand (PR #66).
 */
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { connect, createServer } from 'node:net';
import type { AddressInfo, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApproverClient } from '../src/approver/client.js';
import { createBuildBackend } from '../src/backend.js';
import type { BuildToolDefinition } from '../src/backend.js';
import type { RiskEngine } from '../src/contracts.js';
import { nodeRawFs } from '../src/journal/fileops.js';
import { loadManifest, manifestToolEntry } from '../src/manifest/manifest.js';
import { servingSurface, startAssembled, SUPERSEDED_EXIT_CODE } from '../src/serve.js';
import { ANSWER_WAIT_MS, createAnswers } from '../src/transport/answers.js';
import type { MCPackConfig } from '../src/types.js';
import { assembleEnforcing } from './support/enforce.js';
import { lockTable } from './support/journal-gate.js';

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
/**
 * The size of an answer that can't leave this process while its caller doesn't read. The kernel takes what it has room
 * for, and an answer it took whole is no longer waited for. Linux lets one TCP connection's buffers grow up to the
 * last number in each of these files (36 MiB together on a 7.0 kernel), and doesn't always do it; macOS stops at 8 MiB.
 */
const unread = (over: 'stdio' | 'http'): number => {
  if (over === 'stdio') return 5_000_000;
  const most = (name: string): number => {
    try {
      return Number(readFileSync(`/proc/sys/net/ipv4/${name}`, 'utf8').trim().split(/\s+/)[2]);
    } catch {
      return 4_194_304;
    }
  };
  return most('tcp_rmem') + most('tcp_wmem') + 1_000_000;
};
const ISSUER = 'https://issuer.test';
const MCP = 'https://gate.test/mcp';
const APPROVER = 'https://approver.test/v0';

/** One enforcing copy with a journal, and `newer`: another holder of the same locks. With an `engine`, its response hook is in use (21C's internal option). */
async function serve(engine?: RiskEngine) {
  const root = mkdtempSync(join(tmpdir(), 'mcpack-ans-'));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const table = lockTable();
  const newer = table.provider();
  const schema = { type: 'object' as const, properties: { size: { type: 'integer', minimum: 0 } }, required: ['size'] };
  let began = 0;
  let ended = 0;
  let go: () => void = () => undefined;
  const gate = new Promise<void>((open) => (go = open));
  const tools: BuildToolDefinition[] = [
    { name: 'big', description: 'Big', inputSchema: schema, handler: async (args) => ((began += 1), await gate, (ended += 1), 'x'.repeat(args.size as number)) },
    { name: 'hung', description: 'Hung', inputSchema: schema, handler: () => ((began += 1), new Promise<string>(() => undefined)) },
    { name: 'pay', description: 'Pay', inputSchema: schema, handler: async () => ((ended += 1), 'paid') },
  ];
  const file = join(root, 'manifest.json');
  writeFileSync(file, JSON.stringify({
    mcpackManifest: 1, deployment: { id: 'answers', generation: 1 }, evidence: { profile: 'facts' }, hooks: { roleMapping: '1', ...(engine === undefined ? {} : { riskEngine: engine.version }) },
    rulebook: {
      version: 1, planApproverRole: 'finance', planCaps: { '*': { tools: {}, maxExpiresInSeconds: 60 } },
      tools: {
        big: { needsPlan: false }, hung: { needsPlan: false },
        pay: { needsPlan: false, effect: 'pay', sideEffects: 'once', measure: { arg: '/size', unit: 'cents' }, hold: { when: [{ id: 'pay.all', arg: '/size', op: 'gt', value: 0 }], approverRole: 'finance' } },
      },
    },
    tools: tools.map((tool) => manifestToolEntry(tool, 'local')),
  }));
  const key = (id: string) => ({ active: { id, key: randomBytes(32) } });
  const config = {
    roles: { agent: { tools: '*' }, finance: { tools: '*' } },
    roleMapping: (p: { subject: string }) => (p.subject === 'approver' ? 'finance' : 'agent'),
    identity: {
      issuers: [{ issuer: ISSUER, namespace: 'local', tenant: 'single', person: { claim: 'oid' } }],
      resources: { mcp: MCP, approver: APPROVER },
      verifier: {
        verifyAccessToken: async (token: string) => {
          const aud = token === 'approver' ? APPROVER : MCP;
          return { token, clientId: 'app', scopes: [], expiresAt: Math.floor(Date.now() / 1000) + 3_600, resource: new URL(aud), extra: { iss: ISSUER, aud, sub: token, claims: { oid: token } } };
        },
      },
      static: { issuer: 'static', subject: 'stdio', tenant: 'local', userKey: '["static","stdio"]', role: 'agent' },
    },
    keys: { request: key('r'), requestState: key('s'), content: key('c'), webhook: key('w'), principal: key('p') },
    manifest: { file, hash: loadManifest(file).hash }, journal: { dir: join(root, 'journal'), fsyncProbe: 'off', durableWaitTimeoutMs: 10_000 },
    ...(engine === undefined ? {} : { riskEngine: engine }),
  } as unknown as MCPackConfig;
  let slowMs = 0;
  /** This process's ends of the sockets: they go with the process. */
  const ends = new Set<Socket>();
  const endProcess = (): void => {
    for (const socket of ends) socket.destroy();
  };
  const exits: { code: number; at: number }[] = [];
  const copy = await startAssembled(assembleEnforcing(config, {
    ...createBuildBackend(tools), serverInfo: { name: 'answers', version: '1.0.0' }, holdSweepMs: 100, ...(engine === undefined ? {} : { sessionRulebook: true }),
    journalIo: {
      allowTmpfsForTests: true, locks: table.provider(), drainPollMs: 5, handover: { everyMs: 20, confirmMs: 20 },
      raw: { ...nodeRawFs, fsync: async (fd) => (await sleep(slowMs), nodeRawFs.fsync(fd)) },
      exit: (code) => (exits.push({ code, at: performance.now() }), endProcess()),
    },
    evidenceIo: { log: () => undefined },
  }));
  cleanups.push(() => (endProcess(), copy.handle.destroy({ timeoutMs: 0 })));
  const surface = servingSurface(copy);

  /** Connects a client over the transport: `ask` sends one call; its answer, or `lost`, once the client begins to `read`. */
  const client = async (over: 'stdio' | 'http') => {
    let read: () => void = () => undefined;
    const reading = new Promise<void>((begin) => (read = begin));
    const message = (id: number, name: string, size: number) => JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: { size } } });
    if (over === 'http') {
      const listener = await surface.createHttpListener({ allowedHosts: ['127.0.0.1'] });
      listener.server.on('connection', (socket: Socket) => ends.add(socket));
      await new Promise<void>((ready) => listener.server.listen(0, '127.0.0.1', ready));
      cleanups.push(() => listener.close());
      const ask = (id: number, name: string, size: number): Promise<string> =>
        new Promise((resolve) => {
          const req = request({
            host: '127.0.0.1', port: (listener.server.address() as AddressInfo).port, path: '/mcp', method: 'POST', agent: false,
            headers: { authorization: 'Bearer agent', 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
          }, (res: IncomingMessage) => void reading.then(() => {
            let body = '';
            res.setEncoding('utf8').on('data', (part: string) => (body += part)).on('end', () => resolve(body)).on('error', () => resolve('lost'));
          }));
          req.on('error', () => resolve('lost'));
          req.end(message(id, name, size));
        });
      return { ask, read };
    }
    const path = join(root, 'out');
    const answers = new Map<number, (line: string) => void>();
    const far = createServer({ pauseOnConnect: true }, (socket) => {
      let rest = '';
      socket.setEncoding('utf8').on('data', (part) => {
        rest += part;
        const lines = rest.split('\n');
        rest = lines.pop()!;
        for (const line of lines) answers.get((JSON.parse(line) as { id: number }).id)?.(line);
      });
      socket.pause();
      socket.on('close', () => answers.forEach((answer) => answer('lost'))).on('error', () => undefined);
      void reading.then(() => socket.resume());
    });
    await new Promise<void>((ready) => far.listen(path, ready));
    const output = connect(path);
    await new Promise<void>((ready) => output.once('connect', ready));
    ends.add(output);
    cleanups.push(() => (read(), output.destroy(), new Promise((done) => far.close(done))));
    const input = new PassThrough();
    await surface.serveStdio({ input, output });
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'c', version: '1' } } })}\n{"jsonrpc":"2.0","method":"notifications/initialized"}\n`);
    const ask = (id: number, name: string, size: number): Promise<string> =>
      new Promise((resolve) => (answers.set(id, resolve), void input.write(`${message(id, name, size)}\n`)));
    return { ask, read, input };
  };
  return {
    newer, copy, surface, exits, root, client, endProcess,
    began: () => began, ended: () => ended, go: () => go(), slow: (ms: number) => void (slowMs = ms),
  };
}

/** The call's tool runs. */
const running = (c: Awaited<ReturnType<typeof serve>>) => vi.waitFor(() => expect(c.began()).toBe(1), { timeout: 20_000 });

describe('22-23: the answers on their way out', () => {
  it('left() waits for what is open now, not for what comes later; with madeOnly, only for answers being written; a second done does nothing', async () => {
    const answers = createAnswers();
    let made = false;
    const first = answers.begin(() => made);
    let all = false;
    void answers.left().then(() => (all = true));
    await answers.left(true);
    made = true;
    let written = false;
    void answers.left(true).then(() => (written = true));
    const later = answers.begin(() => true);
    await sleep(5);
    expect([all, written]).toEqual([false, false]);
    first();
    first();
    await sleep(5);
    expect([all, written]).toEqual([true, true]);
    later();
    await answers.left();
    expect(answers.over.aborted).toBe(false);
    answers.end();
    expect(answers.over.aborted).toBe(true);
  });
});

describe('22-23: a caller that reads late has its whole answer when the copy is gone', () => {
  it.each([
    ['a newer version', 'stdio', 200_000], ['a newer version', 'stdio', 5_000_000], ['a newer version', 'http', 200_000], ['a newer version', 'http', 5_000_000],
    ['destroy()', 'stdio', 200_000], ['destroy()', 'stdio', 5_000_000], ['destroy()', 'http', 200_000], ['destroy()', 'http', 5_000_000],
  ] as const)('%s, %s, %i bytes', async (why, over, size) => {
    const c = await serve();
    const client = await c.client(over);
    const answer = client.ask(1, 'big', size);
    await running(c);
    let gone: Promise<unknown>;
    if (why === 'destroy()') gone = c.copy.handle.destroy({ timeoutMs: 20_000 }).then(c.endProcess);
    else {
      c.newer.tryExclusive('handover');
      gone = vi.waitFor(() => expect(c.exits.map((e) => e.code)).toEqual([SUPERSEDED_EXIT_CODE]), { timeout: 30_000 });
      await vi.waitFor(() => expect(Object.values(c.copy.handle.metrics().duties!).some((duty) => duty.held)).toBe(false), { timeout: 20_000 });
    }
    c.go();
    await vi.waitFor(() => expect(c.ended()).toBe(1), { timeout: 20_000 });
    await sleep(1_000);
    client.read();
    const got = await answer;
    expect(got.length).toBeGreaterThan(size);
    expect(got).toContain('x'.repeat(100));
    await gone;
  }, 60_000);
});

describe('22-23: a caller that never reads', () => {
  it.each(['stdio', 'http'] as const)('%s: the copy lets go of the journal first, waits 5 s for the caller, and exits; new calls are refused meanwhile', async (over) => {
    const c = await serve();
    const client = await c.client(over);
    void client.ask(1, 'big', unread(over));
    await running(c);
    c.go();
    await vi.waitFor(() => expect(c.ended()).toBe(1), { timeout: 20_000 });
    c.newer.tryExclusive('handover');
    const asked = performance.now();
    // The newer version can be alone on the journal long before this copy's process ends.
    await vi.waitFor(() => expect(c.newer.tryExclusive('presence')).toBe(true), { timeout: 20_000 });
    const alone = performance.now();
    expect(alone - asked).toBeLessThan(ANSWER_WAIT_MS - 1_000);
    expect(c.exits).toEqual([]);
    const refused = await c.copy.gate.callTool(c.copy.stdioPrincipal, 'big', { size: 1 }, new AbortController().signal);
    expect((refused.content as { text: string }[])[0]!.text).toMatch(/^Refused\./);
    await vi.waitFor(() => expect(c.exits).toHaveLength(1), { timeout: 30_000 });
    const waited = c.exits[0]!.at - alone;
    expect(waited).toBeGreaterThan(ANSWER_WAIT_MS - 1_000);
    expect(waited).toBeLessThan(ANSWER_WAIT_MS + 5_000);
  }, 60_000);

  it.each(['stdio', 'http'] as const)('%s: destroy() resolves within its timeoutMs', async (over) => {
    const c = await serve();
    const client = await c.client(over);
    void client.ask(1, 'big', unread(over));
    await running(c);
    c.go();
    await vi.waitFor(() => expect(c.ended()).toBe(1), { timeout: 20_000 });
    const start = performance.now();
    await c.copy.handle.destroy({ timeoutMs: 2_000 });
    const took = performance.now() - start;
    expect(took).toBeGreaterThan(1_900);
    // Past D only the closes' own bounds, unused here: room for a slow runner.
    expect(took).toBeLessThan(4_500);
  }, 60_000);

  it('destroy() waits for no answer that will not come: of a tool still running at the runs deadline, of a request its caller cancelled', async () => {
    const c = await serve();
    const { ask, read } = await c.client('stdio');
    read();
    void ask(1, 'hung', 1);
    await running(c);
    let start = performance.now();
    await c.copy.handle.destroy({ timeoutMs: 8_000 });
    const hung = performance.now() - start;
    expect(hung).toBeGreaterThan(3_900);
    expect(hung).toBeLessThan(7_000);

    const other = await serve();
    const caller = await other.client('stdio');
    caller.read();
    void caller.ask(2, 'big', 1);
    await running(other);
    caller.input!.write('{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":2}}\n');
    await sleep(100);
    other.go();
    await vi.waitFor(() => expect(other.ended()).toBe(1), { timeout: 20_000 });
    start = performance.now();
    await other.copy.handle.destroy({ timeoutMs: 20_000 });
    expect(performance.now() - start).toBeLessThan(4_000);
  }, 60_000);
});

describe("21C: an answer that the engine's response hook still checks when the copy leaves", () => {
  /** An engine whose hook takes `ms`, or never answers. */
  const detector = (ms?: number) => {
    const hook = { runs: 0 };
    const engine = {
      name: 'detector', version: '1', evaluateCall: () => ({ outcome: 'allow', scores: {}, rulesFired: [] }),
      evaluateResponse: () => ((hook.runs += 1), new Promise((found) => void (ms !== undefined && setTimeout(found, ms, { scores: {}, rulesFired: [] })))),
    } as unknown as RiskEngine;
    return { hook, engine };
  };

  it.each([['a newer version', 'stdio'], ['a newer version', 'http'], ['destroy()', 'stdio'], ['destroy()', 'http']] as const)('%s, %s: the copy waits for the check, and then for the caller that reads late', async (why, over) => {
    const { hook, engine } = detector(500);
    const c = await serve(engine);
    const client = await c.client(over);
    const answer = client.ask(1, 'big', 5_000_000);
    c.go();
    await vi.waitFor(() => expect(hook.runs).toBe(1), { timeout: 20_000, interval: 5 });
    let gone: Promise<unknown>;
    if (why === 'destroy()') gone = c.copy.handle.destroy({ timeoutMs: 20_000 }).then(c.endProcess);
    else {
      c.newer.tryExclusive('handover');
      gone = vi.waitFor(() => expect(c.exits.map((e) => e.code)).toEqual([SUPERSEDED_EXIT_CODE]), { timeout: 30_000 });
    }
    await sleep(1_500);
    client.read();
    expect(await answer).toContain('x'.repeat(5_000_000));
    await gone;
  }, 60_000);

  it.each(['stdio', 'http'] as const)('%s: when step 2 is over first, destroy() ends the check, and step 9 waits for that answer until its timeoutMs', async (over) => {
    const { hook, engine } = detector();
    const c = await serve(engine);
    const client = await c.client(over);
    void client.ask(1, 'big', unread(over));
    c.go();
    await vi.waitFor(() => expect(hook.runs).toBe(1), { timeout: 20_000, interval: 5 });
    const start = performance.now();
    // Step 2 ends after 600 ms, before the hook's own second. Without step 9 the rest takes a few ms.
    await c.copy.handle.destroy({ timeoutMs: 1_200 });
    expect(performance.now() - start).toBeGreaterThan(1_150);
    expect(c.copy.handle.metrics().responses).toEqual({ checked: 0, unscreened: 1, withheldFailed: 0, withheldSlow: 0 });
  }, 60_000);
});

describe('22-23: an open subscription', () => {
  it.each(['stdio', 'http'] as const)('%s: its stream is no answer to wait for: destroy() resolves at once', async (over) => {
    const c = await serve();
    const listen = JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'subscriptions/listen',
      params: {
        notifications: { toolsListChanged: true },
        _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientInfo': { name: 'c', version: '1' }, 'io.modelcontextprotocol/clientCapabilities': {} },
      },
    });
    let heard = '';
    if (over === 'stdio') {
      const input = new PassThrough();
      const output = new PassThrough();
      output.on('data', (part: Buffer) => (heard += part.toString()));
      await c.surface.serveStdio({ input, output });
      input.write(`${listen}\n`);
    } else {
      const listener = await c.surface.createHttpListener({ allowedHosts: ['127.0.0.1'] });
      await new Promise<void>((ready) => listener.server.listen(0, '127.0.0.1', ready));
      cleanups.push(() => listener.close());
      const req = request({
        host: '127.0.0.1', port: (listener.server.address() as AddressInfo).port, path: '/mcp', method: 'POST', agent: false,
        headers: {
          authorization: 'Bearer agent', 'content-type': 'application/json', accept: 'application/json, text/event-stream',
          'mcp-protocol-version': '2026-07-28', 'mcp-method': 'subscriptions/listen',
        },
      }, (res) => void res.on('data', (part: Buffer) => (heard += part.toString())).on('error', () => undefined));
      req.on('error', () => undefined).end(listen);
    }
    await vi.waitFor(() => expect(heard).toContain('notifications/subscriptions/acknowledged'), { timeout: 20_000 });
    const start = performance.now();
    await c.copy.handle.destroy({ timeoutMs: 20_000 });
    expect(performance.now() - start).toBeLessThan(4_000);
  }, 60_000);
});

describe("22-23: an approver's decision in flight", () => {
  it.each(['a newer version', 'destroy()'] as const)('%s: the approver hears what became of it; the socket is free for another copy at once', async (why) => {
    const c = await serve();
    const { ask, read } = await c.client('stdio');
    read();
    const held = JSON.parse(await ask(1, 'pay', 5)) as { result: { content: { text: string }[] } };
    const holdId = (JSON.parse(held.result.content[0]!.text) as { hold_id: string }).hold_id;
    const socketPath = join(c.root, 's');
    const listener = await c.surface.createApproverListener({ socketPath });
    await listener.whenActive();
    const approver = createApproverClient({ socketPath, token: 'approver' });
    const view = await approver.getHold(holdId);
    c.slow(2_500);
    const decision = approver.decide(holdId, { decision: 'approve', statementDigest: view!.statementDigest });
    await sleep(300);
    let answered = false;
    void decision.then(() => (answered = true), () => (answered = true));
    const gone = why === 'destroy()' ? c.copy.handle.destroy({ timeoutMs: 20_000 }) : (c.newer.tryExclusive('handover'), undefined);
    // Another copy may listen while this one still answers.
    await vi.waitFor(() => expect(c.newer.tryExclusive('duty-listener')).toBe(true), { timeout: 20_000 });
    expect(answered).toBe(false);
    await expect(approver.getHold(holdId)).rejects.toThrow();
    expect(await decision).toEqual({ ok: true, status: 'executing' });
    c.slow(0);
    const heard = performance.now();
    if (gone !== undefined) await gone;
    else await vi.waitFor(() => expect(c.exits.map((e) => e.code)).toEqual([SUPERSEDED_EXIT_CODE]), { timeout: 40_000 });
    expect(c.ended()).toBe(1);
    // An answer that was heard holds nothing back.
    expect(performance.now() - heard).toBeLessThan(ANSWER_WAIT_MS - 500);
  }, 90_000);

  it('a request that is never finished: the shutdown waits for it until its bound, and then cuts it', async () => {
    const c = await serve();
    const socketPath = join(c.root, 's');
    const listener = await c.surface.createApproverListener({ socketPath });
    await listener.whenActive();
    const half = connect(socketPath);
    half.on('error', () => undefined).resume();
    const cut = new Promise<number>((resolve) => half.once('close', () => resolve(performance.now())));
    half.write('POST /v0/holds/x/decision HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer approver\r\nContent-Type: application/json\r\nContent-Length: 50\r\n\r\n{');
    await sleep(300);
    const start = performance.now();
    await c.copy.handle.destroy({ timeoutMs: 1_500 });
    expect(performance.now() - start).toBeLessThan(4_000);
    const open = (await cut) - start;
    expect(open).toBeGreaterThan(1_300);
    expect(open).toBeLessThan(4_500);
  }, 30_000);
});
