/**
 * What happens when an HTTP upstream ends MCPack's session, and stopping (21B contracts §3.6, §3.7): HU-S1 to HU-S4 of
 * §8.2. After every test, no call was received twice, and neither the credential nor a session ID was printed.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { Agent } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { Client } from '@modelcontextprotocol/client';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { httpStatusOf, isNoAnswer, isNotSent } from '../src/backend.js';
import type { ToolBackend } from '../src/backend.js';
import { createHttpBackend } from '../src/http-backend.js';
import { readHttpUpstreamFiles } from '../src/http-upstream.js';
import type { HttpUpstream } from '../src/http-upstream.js';
import { PROXY_PEER_MISSING, readUpstreams, startProxy } from '../src/proxy.js';
import { UpstreamHttpTransport, UpstreamShared } from '../src/transport/upstream-http.js';
import { SessionsInUse, UpstreamSecrets, WITHHELD_TEXT } from '../src/transport/upstream-secrets.js';
import type { MCPackProxyConfig } from '../src/types.js';
import { ELSEWHERE, connectedTo } from './support/connected-to.js';
import { HEALTHY_IO } from './support/enforce.js';
import type { Fault } from './support/https-upstream.js';
import { createStdioPair } from './support/line-transport.js';
import { certificates, cleanups, initialize, open, outcome, serve, settled, turn, until, withSession } from './support/upstream-http-kit.js';

const TOKEN = 'MARKER-credential-0123456789';
const dir = mkdtempSync(join(tmpdir(), 'mcpack-http-sessions-'));
const file = (name: string, content: string): string => {
  writeFileSync(join(dir, name), content, { mode: 0o600 });
  return join(dir, name);
};
const entry = (url: string) => ({
  ...{ id: 'remote', transport: 'http', url, caFile: file('ca', certificates.ca) },
  secretHeaders: { Authorization: { scheme: 'Bearer', file: file('token', TOKEN) } },
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

type Upstream = Awaited<ReturnType<typeof serve>>;
const servers: Upstream[] = [];
let printed: string[] = [];

beforeEach(() => {
  printed = [];
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => void printed.push(args.map(String).join(' ')));
});
afterEach(() => {
  connectedTo(undefined);
  for (const upstream of servers.splice(0)) {
    const received = upstream.messages('tools/call').map((message) => (message.params!.arguments as { n: number }).n);
    expect(received.length, 'a call was received twice').toBe(new Set(received).size);
  }
  expect(printed.join('\n')).not.toContain('MARKER');
});

const sid = (n: number): string => `MARKER-session-id-${n}`;
const tool = (name: string, extra: object = {}) => ({ name, inputSchema: { type: 'object' }, ...extra });
const TOOLS = ['ok', 'held', 'echo', 'asks'].map((name) => tool(name));
const status =
  (code: number): Fault =>
  ({ response }) =>
    void response.writeHead(code).end('MARKER-server-text');
const listOf =
  (tools: readonly object[], extra: object = {}): Fault =>
  ({ response, message }) =>
    void response.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { tools, ...extra } }));

/**
 * A server that gives the session IDs `sid(1)`, `sid(2)` and so on. A call on a session in `refuses` gets that status; one of
 * `held` waits in `waiting`; a session's tool list is `lists[n]` if there is one. An `initialize` without the credential,
 * as enforce mode's login test sends two, gets `login`. Session n has the protocol version `versions(n)`.
 */
async function sessions(options: { ids?: (n: number) => string | undefined; offers?: object; faults?: Record<string, Fault>; login?: Fault; versions?: (n: number) => string } = {}) {
  const { ids = sid, offers = {}, faults = {}, login = status(401), versions = () => '2025-06-18' } = options;
  let opened = 0;
  const refuses = new Map<string | undefined, number>();
  const lists: Record<number, Fault> = {};
  const waiting: Array<{ n: number; answer: () => void; refuse: (code: number) => void }> = [];
  const idOf = ({ headers }: Parameters<Fault>[0]): string | undefined => headers['mcp-session-id'] as string | undefined;
  const guarded =
    (fault: Fault): Fault =>
    (sent) =>
      refuses.has(idOf(sent)) ? status(refuses.get(idOf(sent))!)(sent) : fault(sent);
  const upstream = await serve(certificates.good, {
    initialize: (sent) => {
      const { response, answer, headers } = sent;
      if (headers.authorization !== `Bearer ${TOKEN}`) return login(sent);
      const id = ids(++opened);
      if (id !== undefined) response.setHeader('Mcp-Session-Id', id);
      response.end(answer.replace('2025-06-18', versions(opened)).replace('{"tools":{}}', JSON.stringify({ tools: {}, ...offers })));
    },
    'tools/list': (sent) => (lists[opened] ?? listOf(TOOLS))(sent),
    ok: guarded(({ response, answer }) => void response.end(answer)),
    held: guarded((sent) => {
      const { n } = sent.message.params!.arguments as { n: number };
      waiting.push({ n, answer: () => void sent.response.end(sent.answer), refuse: (code) => status(code)(sent) });
    }),
    echo: guarded(({ response, message }) => {
      const { text } = message.params!.arguments as { text: string };
      response.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text }] } }));
    }),
    ...faults,
  });
  servers.push(upstream);
  const bodies = () => upstream.received.filter(({ body }) => body.includes('"tools/call"')).map(({ headers, body }) => [headers['mcp-session-id'], JSON.parse(body).params.arguments.n as number] as const);
  return {
    upstream,
    refuses,
    lists,
    waiting,
    opened: () => opened,
    /** The calls that arrived on the session with this ID. */
    on: (id: string | undefined) => bodies().filter(([session]) => session === id).map(([, n]) => n),
    /** The session of each `DELETE`: the only request without a content type. */
    deleted: () => upstream.received.filter(({ headers }) => headers['content-type'] === undefined).map(({ headers }) => headers['mcp-session-id']),
  };
}

let calls = 0;
let seconds = 0;
const textOf = (result: CallToolResult): string => (result.content[0] as { text: string }).text;

/**
 * The backend alone. `call` takes the server's own name for a tool, calls it by its full one, and gives what the gate
 * would see of the result. On its clock a second passes each time it is read,
 * so no attempt to open a session waits; the tests of that wait give a clock of their own.
 */
async function backend(url: string, options: Partial<Pick<Parameters<typeof createHttpBackend>[2], 'now' | 'importClient' | 'enforce' | 'log'>> = {}) {
  const read = readUpstreams([entry(url)]) as HttpUpstream;
  const now = (): number => (seconds += 1) * 1_000;
  const built = await createHttpBackend(read, readHttpUpstreamFiles(read), { identity: { name: 'test', version: '1' }, peerMissing: PROXY_PEER_MISSING, now, ...options });
  cleanups.push(() => built.backend.close!());
  const call = (name: string, args: object = {}, signal: AbortSignal = new AbortController().signal) => {
    const n = ++calls;
    const full = `remote.${name}`;
    const ctx = { toolName: full, principal: null, role: 'agent', signal } as unknown as Parameters<ToolBackend['call']>[2];
    const done = built.backend.call(full, { n, ...args }, ctx).then((result) => {
      expect(inspect(result, { depth: 9 })).not.toMatch(/MARKER-(credential|server)/);
      const reason = isNotSent(result);
      if (reason !== undefined) return `not sent: ${reason}`;
      return isNoAnswer(result) ? `unknown${httpStatusOf(result) === undefined ? '' : ` ${httpStatusOf(result)}`}` : textOf(result);
    });
    return Object.assign(done, { n });
  };
  return { ...built, call, close: () => built.backend.close!() };
}
/** The lines of §7.6 about sessions. */
const ENDED = (code: number): string => `MCPack: upstream "remote" ended the session (HTTP ${code}); a new one is open.`;
const FAILED = (what: string): string => `MCPack: upstream "remote" could not open a new session (${what}); calls are answered as not sent until it can.`;
const AGAIN = 'MCPack: upstream "remote" answers again.';
const WITHHELD = `MCPack: upstream "remote" repeated MCPack's session ID in a reply; the reply was withheld. Ask the server's owner to stop printing it; the credential need not change.`;

/** Ends the current session with a call that gets this status. */
async function end(server: Awaited<ReturnType<typeof sessions>>, gate: Awaited<ReturnType<typeof backend>>, code = 404): Promise<void> {
  server.refuses.set(sid(server.opened()), code);
  expect(await gate.call('ok')).toBe(`unknown ${code}`);
}
const fakeTimers = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

// ─── The transport's part ──────────────────────────────────────────────────────

describe('the DELETE of a session', () => {
  it('is one request without a body, with the headers of every other, also after close; a session without an ID gets none', async () => {
    const upstream = await serve(certificates.good, withSession(sid(1)));
    const { transport } = await open(upstream.url);
    await transport.send(initialize);
    transport.setProtocolVersion('2025-06-18');
    await transport.close();
    expect(upstream.messages('DELETE')).toEqual([]);
    await Promise.all([transport.endSession(), transport.endSession()]);
    await transport.endSession();
    expect(upstream.received).toHaveLength(2);
    const { host, ...headers } = upstream.received[1]!.headers;
    expect([host, upstream.received[1]!.body, upstream.messages('DELETE')]).toEqual([`127.0.0.1:${upstream.port}`, '', [{ method: 'DELETE' }]]);
    expect(headers).toEqual({
      ...{ 'x-plain': 'MARKER-plain', accept: 'application/json, text/event-stream', 'accept-encoding': 'identity', 'user-agent': 'mcpack' },
      ...{ 'mcp-protocol-version': '2025-06-18', authorization: 'Bearer MARKER-credential', 'mcp-session-id': sid(1), connection: 'close' },
    });

    const without = await serve();
    const other = await open(without.url);
    await other.transport.send(initialize);
    await other.transport.endSession();
    expect(without.received).toHaveLength(1);
  });

  it('a new session ID is compared with the credentials only; the ID of every session is searched for until that one is over', () => {
    const ids = new SessionsInUse();
    const [one, same, longer, short] = Array.from({ length: 4 }, () => new UpstreamSecrets([{ name: 'x', value: TOKEN }], ids)) as [UpstreamSecrets, UpstreamSecrets, UpstreamSecrets, UpstreamSecrets];
    expect([one.keepSession(sid(1)), one.sharesSession, same.keepSession(sid(1)), one.sharesSession, same.sharesSession]).toEqual([true, false, true, true, true]);
    expect([longer.keepSession(`${sid(1)}-longer`), longer.sharesSession, short.keepSession('short')]).toEqual([true, false, true]);
    expect([one, same, longer, short].map((each) => [each.foundIn(sid(1)), each.foundIn('short'), each.foundIn(TOKEN)])).toEqual(Array(4).fill(['session', undefined, 'credential']));
    expect([longer.keepSession(`${TOKEN}-1`), longer.keepSession('a b'), longer.hasSession]).toEqual([false, false, true]);
    // Two sessions had it: it is searched for until both are over, however often one is.
    for (const over of [one, one, longer]) over.forgetSession();
    expect([one.hasSession, same.sharesSession, short.foundIn(sid(1))]).toEqual([false, false, 'session']);
    same.forgetSession();
    expect([short.foundIn(`${sid(1)}-longer`), short.foundIn(TOKEN)]).toEqual([undefined, 'credential']);
  });

  it('a new session ID that is refused for its form counts as that, also when it contains the ID of a session in use', async () => {
    const shared = new UpstreamShared([certificates.ca]);
    const withheld = vi.fn();
    const outcomes: string[] = [];
    for (const id of [sid(1), `${sid(1)} x`]) {
      const upstream = await serve(certificates.good, withSession(id));
      const { transport } = await open(upstream.url, { shared, onWithheld: withheld });
      outcomes.push(await outcome(transport.send(initialize)));
    }
    expect([outcomes, withheld.mock.calls.length]).toEqual([['answered', 'unknown bad_session'], 0]);
  });
});

// ─── HU-S1 ─────────────────────────────────────────────────────────────────────

describe('HU-S1: a 404 or a 400 on an open session', () => {
  it.each([404, 400])('%i: that call is not repeated, the next call opens one session, and 20 calls that arrive together share it', async (code) => {
    const server = await sessions();
    const gate = await backend(server.upstream.url);
    expect(await gate.call('ok')).toBe('done');
    await end(server, gate, code);
    const met = calls;
    expect(server.opened()).toBe(1);
    const together = Array.from({ length: 20 }, () => gate.call('ok'));
    expect(await Promise.all(together)).toEqual(Array(20).fill('done'));
    expect(await gate.call('ok')).toBe('done');
    expect([server.opened(), server.upstream.messages('tools/list').length]).toEqual([2, 2]);
    expect(server.on(sid(1))).toEqual([met - 1, met]);
    expect(server.on(sid(2)).sort((a, b) => a - b)).toEqual([...together.map(({ n }) => n), calls]);
    // A 404 says that the session is over. A 400 doesn't, so that one gets a `DELETE`.
    await until(() => server.deleted().length === (code === 400 ? 1 : 0) && server.upstream.open() === 0);
    expect([server.deleted(), printed]).toEqual([code === 400 ? [sid(1)] : [], [ENDED(code)]]);
  });

  it('a second 400 within a minute opens none; one a minute later does, and so does a 404 at any time', async () => {
    const server = await sessions();
    let now = 5;
    const gate = await backend(server.upstream.url, { now: () => now });
    await end(server, gate, 400);
    expect(await gate.call('ok')).toBe('done');
    now += 59_999;
    await end(server, gate, 400);
    await end(server, gate, 400);
    server.refuses.clear();
    expect([await gate.call('ok'), server.opened()]).toEqual(['done', 2]);
    // The 400s that ended nothing don't count: the minute runs from the one that did.
    now += 1;
    await end(server, gate, 400);
    expect([await gate.call('ok'), server.opened()]).toEqual(['done', 3]);
    now += 1_000;
    await end(server, gate, 404);
    expect([await gate.call('ok'), server.opened()]).toEqual(['done', 4]);
    expect(server.on(sid(4))).toEqual([calls]);
  });

  it.each([403, 410, 500])('%i ends nothing', async (code) => {
    const server = await sessions();
    const gate = await backend(server.upstream.url);
    await end(server, gate, code);
    server.refuses.clear();
    expect([await gate.call('ok'), server.opened()]).toEqual(['done', 1]);
  });

  it.each([
    ['2025-06-18', '2025-11-25'],
    ['2025-11-25', '2025-06-18'],
    ['2025-11-25', '2025-03-26'],
  ])('a server at %s that answers %s to a later session: each session names its own version, and a stream that ends early is unknown at both', async (...versions) => {
    const held: Fault = ({ response }) => void response.setHeader('Content-Type', 'text/event-stream').end('id: 1\ndata:\n\n');
    const server = await sessions({ versions: (n) => versions[n - 1]!, faults: { held } });
    const gate = await backend(server.upstream.url);
    expect(await gate.call('held')).toBe('unknown');
    await end(server, gate);
    expect([await gate.call('ok'), await gate.call('held')]).toEqual(['done', 'unknown']);
    await gate.close();
    // Each: `initialize`, without either; `notifications/initialized`, the list and two calls; and the second's `DELETE`.
    expect(server.upstream.received.map(({ headers }) => [headers['mcp-session-id'], headers['mcp-protocol-version']])).toEqual([
      ...[[undefined, undefined], ...Array(4).fill([sid(1), versions[0]])],
      ...[[undefined, undefined], ...Array(5).fill([sid(2), versions[1]])],
    ]);
    expect(server.upstream.messages('initialize').map(({ params }) => params!.protocolVersion)).toEqual(['2025-06-18', '2025-06-18']);
    expect([server.upstream.messages('GET'), printed]).toEqual([[], [ENDED(404)]]);
  });

  it('a later session at a version MCPack does not use is not opened: the call is not sent', async () => {
    const server = await sessions({ versions: (n) => (n === 2 ? '2026-07-28' : '2025-11-25') });
    const gate = await backend(server.upstream.url);
    await end(server, gate);
    expect([await gate.call('ok'), await gate.call('ok'), server.opened()]).toEqual(['not sent: session', 'done', 3]);
  });

  it('a later session whose tools have icons or need a task, which they did not before, is used: the pins do not cover that', async () => {
    const server = await sessions({ versions: () => '2025-11-25' });
    server.lists[2] = listOf(TOOLS.map((each) => ({ ...each, icons: [{ src: 'https://example.com/i.png' }], execution: { taskSupport: 'optional' } })));
    const gate = await backend(server.upstream.url);
    await end(server, gate);
    expect([await gate.call('ok'), server.opened()]).toEqual(['done', 2]);
  });

  it('what the server offers besides tools is said once, at startup, and not again for a later session', async () => {
    const server = await sessions({ offers: { resources: {}, prompts: {} } });
    const gate = await backend(server.upstream.url);
    const line = 'MCPack: upstream "remote" also offers resources and prompts; MCPack serves only its tools.';
    expect(printed).toEqual([line]);
    await end(server, gate);
    expect([await gate.call('ok'), server.opened(), printed]).toEqual(['done', 2, [line, ENDED(404)]]);
  });

  it('a server that gives no session ID has nothing to end, and gets no DELETE', async () => {
    const server = await sessions({ ids: () => undefined });
    const gate = await backend(server.upstream.url);
    for (const code of [404, 400]) {
      server.refuses.set(undefined, code);
      expect(await gate.call('ok')).toBe(`unknown ${code}`);
    }
    server.refuses.clear();
    expect([await gate.call('ok'), server.opened()]).toEqual(['done', 1]);
    await gate.close();
    expect(server.upstream.messages('DELETE')).toEqual([]);
  });

  it.each([404, 400])('%i while other calls run: they finish on their own session, which then closes', async (code) => {
    const server = await sessions();
    const gate = await backend(server.upstream.url);
    const closes = vi.spyOn(UpstreamHttpTransport.prototype, 'close');
    const running = [gate.call('held'), gate.call('held')];
    await until(() => server.waiting.length === 2);
    await end(server, gate, code);
    const later = gate.call('held');
    await until(() => server.waiting.length === 3);
    expect([server.opened(), server.on(sid(2)), server.upstream.open()]).toEqual([2, [later.n], 3]);
    expect(closes).not.toHaveBeenCalled();
    server.waiting[0]!.answer();
    server.waiting[2]!.answer();
    await until(() => server.upstream.open() === 1);
    expect([closes.mock.calls.length, server.deleted()]).toEqual([0, []]);
    server.waiting[1]!.answer();
    expect(await Promise.all([...running, later])).toEqual(['done', 'done', 'done']);
    expect(server.on(sid(1)).sort((a, b) => a - b)).toEqual([...running.map(({ n }) => n), later.n - 1]);
    const deleted = code === 400 ? [sid(1)] : [];
    await until(() => server.deleted().length === deleted.length && server.upstream.open() === 0 && closes.mock.calls.length === 1);
    expect(server.deleted()).toEqual(deleted);
    expect(await gate.call('ok')).toBe('done');
  });

  it.each<[string, (n: number) => string]>([
    ['the same ID again', () => sid(1)],
    ['a longer one that contains it', (n) => `${sid(1)}${'-again'.repeat(n - 1)}`],
  ])('a server that gives %s is not refused', async (_name, ids) => {
    const server = await sessions({ ids });
    const gate = await backend(server.upstream.url);
    server.refuses.set(sid(1), 404);
    expect(await gate.call('ok')).toBe('unknown 404');
    server.refuses.clear();
    expect([await gate.call('ok'), server.opened()]).toEqual(['done', 2]);
    expect(await gate.call('echo', { text: ids(2) })).toBe(WITHHELD_TEXT);
  });

  it('a 400 on a session whose ID the server gave again: no DELETE while another session has that ID', async () => {
    const server = await sessions({ ids: () => sid(1) });
    const gate = await backend(server.upstream.url);
    server.refuses.set(sid(1), 400);
    expect(await gate.call('ok')).toBe('unknown 400');
    server.refuses.clear();
    const closes = vi.spyOn(UpstreamHttpTransport.prototype, 'close');
    expect([await gate.call('ok'), server.opened()]).toEqual(['done', 2]);
    await until(() => closes.mock.calls.length === 1 && server.upstream.open() === 0);
    expect(server.deleted()).toEqual([]);
    // The ID is still in use, so it is still searched for.
    expect(await gate.call('echo', { text: sid(1) })).toBe(WITHHELD_TEXT);
    await gate.close();
    expect(server.deleted()).toEqual([sid(1)]);
  });

  it.each([404, 400])("after a %i, a reply on any session is searched for the ID of every session in use, the old one's until its last call and its DELETE are over", async (code) => {
    const late: Array<(text: string) => void> = [];
    let ended = (): void => {};
    const server = await sessions({
      faults: {
        late: ({ response, answer }) => void late.push((text) => void response.end(answer.replace('done', text))),
        'tools/list': listOf([...TOOLS, tool('late')]),
        DELETE: ({ headers, response }) => (headers['mcp-session-id'] === sid(1) ? void (ended = () => void response.end()) : void response.end()),
      },
    });
    const gate = await backend(server.upstream.url);
    const shows = async (text: string): Promise<boolean> => (await gate.call('echo', { text: `it is ${text}` })) !== WITHHELD_TEXT;
    const old = [gate.call('late'), gate.call('late')];
    await until(() => late.length === 2);
    await end(server, gate, code);
    expect([await shows(sid(2)), await shows(sid(1)), await shows(TOKEN)]).toEqual([false, false, false]);
    late[0]!(`the current one is ${sid(2)}`);
    await until(() => server.upstream.open() === 1);
    expect(await shows(sid(1))).toBe(false);
    late[1]!('done');
    expect((await Promise.all(old)).sort()).toEqual([WITHHELD_TEXT, 'done']);
    if (code === 400) {
      await until(() => server.deleted().length === 1);
      expect(await shows(sid(1))).toBe(false);
      ended();
    }
    await until(() => server.upstream.open() === 0);
    await turn();
    expect([await shows(sid(1)), await shows(sid(2))]).toEqual([true, false]);
  });

  it("a reply's own `_meta` loses the ID of every session in use, the old one's until that one is over; so does a new session's tool list", async () => {
    const _meta = { one: sid(1), two: sid(2), kept: 'x' };
    const server = await sessions({
      faults: {
        stamps: ({ response, message }) => void response.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { content: [], _meta } })),
        'tools/list': listOf([...TOOLS, tool('stamps')], { _meta }),
      },
    });
    const gate = await backend(server.upstream.url);
    const ctx = { toolName: 'remote.stamps', principal: null, role: 'agent', signal: new AbortController().signal } as unknown as Parameters<ToolBackend['call']>[2];
    const metaOf = async () => (await gate.backend.call('remote.stamps', { n: ++calls }, ctx))._meta;
    expect(await metaOf()).toEqual({ two: sid(2), kept: 'x' });
    const old = gate.call('held');
    await until(() => server.waiting.length === 1);
    await end(server, gate);
    expect([await metaOf(), server.opened()]).toEqual([{ kept: 'x' }, 2]);
    server.waiting[0]!.answer();
    expect(await old).toBe('done');
    await until(() => server.upstream.open() === 0);
    await turn();
    expect(await metaOf()).toEqual({ one: sid(1), kept: 'x' });
    expect([gate.metrics().withheld, printed]).toEqual([0, [ENDED(404)]]);
  });

  it('a session being opened has its ID searched for on the old one', async () => {
    const late: Array<() => void> = [];
    const server = await sessions({
      faults: { late: ({ response, answer }) => void late.push(() => void response.end(answer.replace('done', sid(2)))), 'tools/list': (sent) => (server.lists[server.opened()] ?? listOf([...TOOLS, tool('late')]))(sent) },
    });
    const gate = await backend(server.upstream.url);
    const old = gate.call('late');
    await until(() => late.length === 1);
    await end(server, gate);
    let list = (): void => {};
    server.lists[2] = (sent) => void (list = () => listOf([...TOOLS, tool('late')])(sent));
    const next = gate.call('ok');
    await until(() => server.upstream.messages('tools/list').length === 2);
    late[0]!();
    expect(await old).toBe(WITHHELD_TEXT);
    list();
    expect(await next).toBe('done');
  });
});

// ─── Attempts ──────────────────────────────────────────────────────────────────

describe('attempts to open a session start at most once a second (§3.6)', () => {
  it('a server that answers 404 to every call gets one handshake a second: the calls that need a session wait for it together', async () => {
    const server = await sessions({ faults: { ok: status(404) } });
    let now = 0;
    const gate = await backend(server.upstream.url, { now: () => now });
    const create = vi.spyOn(Agent.prototype, 'createConnection');
    await end(server, gate);
    fakeTimers();
    // The first starts at once.
    expect([await gate.call('ok'), server.opened()]).toEqual(['unknown 404', 2]);
    now = 400;
    for (let n = 3; n <= 6; n++) {
      if (n === 5) server.lists[n] = status(500);
      const early = [gate.call('ok'), gate.call('ok'), gate.call('ok')];
      const wait = (n - 2) * 1_000 - now;
      vi.advanceTimersByTime(wait - 1);
      const late = gate.call('ok');
      expect([await settled(early[0]!), await settled(late), server.opened()]).toEqual(['pending', 'pending', n - 1]);
      now += wait;
      vi.advanceTimersByTime(1);
      // One that fails counts too.
      expect(await Promise.all([...early, late])).toEqual(Array(4).fill(n === 5 ? 'not sent: session' : 'unknown 404'));
      expect([server.opened(), server.on(sid(n)).length]).toEqual([n, n === 5 ? 0 : 4]);
    }
    // After a quiet second the next starts at once too.
    now += 1_000;
    expect([await gate.call('ok'), server.opened()]).toEqual(['unknown 404', 7]);
    // Every session's connections use one TLS context, so the CA list was read once.
    const contexts = new Set(create.mock.calls.map(([options]) => (options as unknown as { secureContext?: object }).secureContext));
    expect([...contexts]).toEqual([expect.any(Object)]);
  });

  it('a call that gives up during the wait is never sent, and the others go on; a close ends the wait at once', async () => {
    const server = await sessions();
    const gate = await backend(server.upstream.url, { now: () => 0 });
    await end(server, gate);
    expect(await gate.call('ok')).toBe('done');
    await end(server, gate);
    fakeTimers();
    const patience = new AbortController();
    const [stays, leaves] = [gate.call('ok'), gate.call('ok', {}, patience.signal)];
    patience.abort(new Error('timed out'));
    expect([await leaves, await settled(stays), server.opened()]).toEqual(['unknown', 'pending', 2]);
    vi.advanceTimersByTime(1_000);
    expect([await stays, server.opened(), server.on(sid(3))]).toEqual(['done', 3, [stays.n]]);

    await end(server, gate);
    const waiting = [gate.call('ok'), gate.call('ok')];
    expect([await settled(waiting[0]!), vi.getTimerCount()]).toEqual(['pending', 1]);
    const closing = gate.close();
    expect(await Promise.all(waiting)).toEqual(Array(2).fill('not sent: unreachable'));
    await closing;
    expect([server.opened(), server.deleted(), vi.getTimerCount()]).toEqual([3, [sid(3)], 0]);
  });
});

// ─── HU-S2 ─────────────────────────────────────────────────────────────────────

const LINE = 'MCPack: upstream "remote" now lists other tools than at startup; every call is refused until a restart. Review them with mcpack manifest pins.';

describe('HU-S2: the tools of a new session', () => {
  it.each<[string, readonly object[]]>([
    ['a description', [tool('ok', { description: 'other' }), ...TOOLS.slice(1)]],
    ['an input schema', [tool('ok', { inputSchema: { type: 'object', required: ['x'] } }), ...TOOLS.slice(1)]],
    ['a name', [tool('okay'), ...TOOLS.slice(1)]],
    ['a tool more', [...TOOLS, tool('more')]],
    ['a tool less', TOOLS.slice(1)],
    ['a complete empty list', []],
    ['a name that no manifest can pin', [...TOOLS, tool('constructor')]],
  ])('%s changed: every call is refused as not sent until a restart, and the new session gets one DELETE', async (_name, tools) => {
    const server = await sessions();
    const gate = await backend(server.upstream.url);
    const running = gate.call('held');
    await until(() => server.waiting.length === 1);
    await end(server, gate);
    server.lists[2] = listOf(tools);
    const together = [gate.call('ok'), gate.call('ok'), gate.call('ok')];
    expect(await Promise.all(together)).toEqual(Array(3).fill('not sent: tools_changed'));
    delete server.lists[2];
    expect(await gate.call('ok')).toBe('not sent: tools_changed');
    await until(() => server.deleted().length > 0 && server.upstream.open() === 1);
    expect([server.opened(), server.on(sid(2)), server.deleted(), printed]).toEqual([2, [], [sid(2)], [LINE]]);
    // What still runs on the old session finishes.
    server.waiting[0]!.answer();
    expect(await running).toBe('done');
  });

  it('another order, title or annotation is no change, nor is a list that no manifest can pin and that stays the same', async () => {
    const unpinnable = tool('odd', { description: 'd', inputSchema: { type: 'object', title: '\ud800' } });
    const server = await sessions();
    server.lists[1] = listOf([...TOOLS, unpinnable]);
    server.lists[2] = listOf([{ ...unpinnable, title: 'New' }, ...[...TOOLS].reverse().map((each) => ({ ...each, annotations: { readOnlyHint: true } }))]);
    server.lists[3] = listOf([...TOOLS, { ...unpinnable, description: 'other' }]);
    const gate = await backend(server.upstream.url);
    await end(server, gate);
    expect(await gate.call('ok')).toBe('done');
    await end(server, gate);
    expect(await gate.call('ok')).toBe('not sent: tools_changed');
  });

  it.each<[string, Fault, string[]]>([
    ['a failed first page', status(500), [FAILED('HTTP 500')]],
    ['a first page with other tools, and a failed second one', (sent) => (sent.message.params?.cursor === undefined ? listOf([tool('other')], { nextCursor: '1' })(sent) : sent.tcp.destroy()), [FAILED('no usable answer')]],
    ['a list that never ends', listOf([tool('other')], { nextCursor: '1' }), [FAILED('no usable answer')]],
    ["a list that repeats the session's ID", (sent) => listOf([tool('ok', { description: sid(2) })])(sent), [WITHHELD, FAILED('no usable answer')]],
    ['a list that is refused with a 404', status(404), [FAILED('HTTP 404')]],
  ])('%s is no change: the calls that wait are not sent, that session gets one DELETE, and the next call tries again', async (_name, list, lines) => {
    const server = await sessions();
    const gate = await backend(server.upstream.url);
    await end(server, gate);
    server.lists[2] = list;
    const together = [gate.call('ok'), gate.call('ok')];
    expect(await Promise.all(together)).toEqual(Array(2).fill('not sent: session'));
    expect([await gate.call('ok'), server.opened(), server.on(sid(3))]).toEqual(['done', 3, [calls]]);
    await until(() => server.deleted().length === 1 && server.upstream.open() === 0);
    expect([server.deleted(), server.on(sid(2)), printed]).toEqual([[sid(2)], [], [...lines, ENDED(404), AGAIN]]);
  });

  it('a handshake that fails says why; without a session ID there is no DELETE', async () => {
    let fail: Fault | undefined;
    const server = await sessions({
      faults: { 'notifications/initialized': (sent) => (fail ?? (({ response }) => void response.writeHead(202).end()))(sent) },
    });
    const gate = await backend(server.upstream.url);
    await end(server, gate);
    fail = status(400);
    expect(await gate.call('ok')).toBe('not sent: session');
    await until(() => server.deleted().length === 1);
    fail = undefined;
    const { good, untrusted } = certificates;
    server.upstream.server.setSecureContext(untrusted);
    expect(await gate.call('ok')).toBe('not sent: untrusted');
    server.upstream.server.setSecureContext(good);
    expect(await gate.call('ok')).toBe('done');
    await end(server, gate);
    await server.upstream.close();
    expect(await gate.call('ok')).toBe('not sent: unreachable');
    expect(server.deleted()).toEqual([sid(2)]);
  });

  it('an attempt has 30 s in all; a silent server gets its DELETE after them, and the calls do not wait for that', async () => {
    const server = await sessions({ faults: { DELETE: () => {} } });
    const gate = await backend(server.upstream.url);
    await end(server, gate);
    server.lists[2] = () => {};
    fakeTimers();
    const waiting = gate.call('ok');
    await until(() => server.upstream.messages('tools/list').length === 2);
    vi.advanceTimersByTime(29_999);
    expect(await settled(waiting)).toBe('pending');
    vi.advanceTimersByTime(1);
    expect(await waiting).toBe('not sent: session');
    await until(() => server.deleted().length === 1);
    vi.advanceTimersByTime(2_000);
    await until(() => server.upstream.open() === 0);
    expect(server.deleted()).toEqual([sid(2)]);
  });
});

// ─── HU-S3 ─────────────────────────────────────────────────────────────────────

describe('HU-S3: destroy()', () => {
  it('with open calls on two sessions and an attempt in progress: one DELETE, nothing installed afterwards, within 2 s of a silent server', async () => {
    const server = await sessions({ faults: { DELETE: () => {} } });
    const gate = await backend(server.upstream.url);
    const first = gate.call('held');
    await until(() => server.waiting.length === 1);
    await end(server, gate);
    const second = gate.call('held');
    await until(() => server.waiting.length === 2);
    await end(server, gate);
    server.lists[3] = () => {};
    const third = gate.call('ok');
    await until(() => server.upstream.messages('tools/list').length === 3);
    expect([server.on(sid(1)).length, server.on(sid(2)).length, server.upstream.open()]).toEqual([2, 2, 3]);

    fakeTimers();
    let over = false;
    const closing = Promise.all([gate.close(), gate.close()]).then(() => (over = true));
    expect(await Promise.all([first, second, third])).toEqual(['unknown', 'unknown', 'not sent: unreachable']);
    await until(() => server.deleted().length === 1);
    vi.advanceTimersByTime(1_999);
    expect(await settled(gate.call('ok'))).toBe('not sent: unreachable');
    expect(over).toBe(false);
    vi.advanceTimersByTime(1);
    await closing;
    await until(() => server.upstream.open() === 0);
    // The session of the attempt gets none.
    expect([server.deleted(), server.opened(), server.on(sid(3))]).toEqual([[sid(2)], 3, []]);
    expect(await gate.call('ok')).toBe('not sent: unreachable');
    expect(printed).toEqual([ENDED(404)]);
  });

  it.each<[string, readonly object[]]>([
    ['the same tools', TOOLS],
    ['other tools', []],
  ])('an attempt that finishes in the moment of the close, with %s, is not installed', async (_name, tools) => {
    const server = await sessions();
    const gate: { current?: Awaited<ReturnType<typeof backend>> } = {};
    let lists = 0;
    let closing: Promise<void> | undefined;
    // The last page has arrived and no connection is open, but nothing has been made of that page yet.
    class Late extends Client {
      override async request(...args: never[]): Promise<never> {
        const result = await (super.request as (...given: never[]) => Promise<never>)(...args);
        if ((args[0] as { method: string }).method !== 'tools/list' || ++lists !== 2) return result;
        await until(() => server.upstream.open() === 0);
        closing = gate.current!.close();
        await until(() => server.deleted().length === 1);
        return result;
      }
    }
    gate.current = await backend(server.upstream.url, { importClient: () => Promise.resolve({ Client: Late }) });
    await end(server, gate.current);
    server.lists[2] = listOf(tools);
    expect(await gate.current.call('ok')).toBe('not sent: unreachable');
    await closing;
    await until(() => server.upstream.open() === 0);
    expect([server.opened(), server.on(sid(2)), server.deleted(), printed]).toEqual([2, [], [sid(1)], []]);
  });

  it('a close while the DELETE of a failed attempt is under way waits for that one, and sends the current session its own', async () => {
    const server = await sessions({ faults: { DELETE: ({ headers, response }) => void (headers['mcp-session-id'] === sid(2) || response.end()) } });
    const gate = await backend(server.upstream.url);
    await end(server, gate);
    server.lists[2] = status(500);
    fakeTimers();
    expect(await gate.call('ok')).toBe('not sent: session');
    await until(() => server.deleted().length === 1);
    const closing = gate.close().then(() => 'closed');
    await until(() => server.deleted().length === 2 && server.upstream.open() === 1);
    expect(await settled(closing)).toBe('pending');
    vi.advanceTimersByTime(2_000);
    expect(await closing).toBe('closed');
    await until(() => server.upstream.open() === 0);
    expect(server.deleted()).toEqual([sid(2), sid(1)]);
  });

  it('a close while a session that a 400 ended still sends its last cancel notice: only the current session gets a DELETE', async () => {
    const server = await sessions({ faults: { 'notifications/cancelled': () => {} } });
    const gate = await backend(server.upstream.url);
    const patience = new AbortController();
    const old = gate.call('held', {}, patience.signal);
    await until(() => server.waiting.length === 1);
    await end(server, gate, 400);
    expect(await gate.call('ok')).toBe('done');
    patience.abort(new Error('gave up'));
    expect(await old).toBe('unknown');
    await until(() => server.upstream.messages('notifications/cancelled').length === 1);
    await gate.close();
    await until(() => server.upstream.open() === 0);
    expect(server.deleted()).toEqual([sid(2)]);
  });

  it.each([
    [10_000, 2_000],
    [29_000, 1_000],
  ])('a start refused after %i ms waits %i ms for the DELETE of a silent server: 2 s, and never past the 30 s', async (after, wait) => {
    let fail = (): void => {};
    const server = await sessions({ faults: { DELETE: () => {} } });
    server.lists[1] = (sent) => void (fail = () => status(500)(sent));
    fakeTimers();
    const start = backend(server.upstream.url).then(() => 'started', (error: Error) => error.message);
    await until(() => server.upstream.messages('tools/list').length === 1);
    vi.advanceTimersByTime(after);
    fail();
    await until(() => server.deleted().length === 1);
    vi.advanceTimersByTime(wait - 1);
    expect(await settled(start)).toBe('pending');
    vi.advanceTimersByTime(1);
    expect(await settled(start)).toBe('MCPack: upstream "remote": tools/list page 1 failed (HTTP 500).');
    vi.advanceTimersByTime(2_000);
    await until(() => server.upstream.open() === 0);
    expect([server.deleted(), vi.getTimerCount()]).toEqual([[sid(1)], 0]);
  });

  it('a start is refused at 30 s at once, and its DELETE goes on by itself', async () => {
    const server = await sessions({ faults: { DELETE: () => {} } });
    server.lists[1] = () => {};
    fakeTimers();
    const start = backend(server.upstream.url).then(() => 'started', (error: Error) => error.message);
    await until(() => server.upstream.messages('tools/list').length === 1);
    vi.advanceTimersByTime(29_999);
    expect(await settled(start)).toBe('pending');
    vi.advanceTimersByTime(1);
    expect(await settled(start)).toBe('MCPack: upstream "remote" did not finish its handshake and tool list within 30 s.');
    await until(() => server.deleted().length === 1);
    vi.advanceTimersByTime(2_000);
    await until(() => server.upstream.open() === 0);
    expect([server.deleted(), vi.getTimerCount()]).toEqual([[sid(1)], 0]);
  });

  it('a start that is refused ends its session, whether the list or the assembly is at fault', async () => {
    for (const [list, words] of [[status(500), 'tools/list page 1 failed (HTTP 500)'], [listOf([tool('t', { inputSchema: { type: 'object', properties: { hold_id: {} } } })]), 'hold_id']] as const) {
      const server = await sessions();
      server.lists[1] = list;
      await expect(startProxy({ allowAll: true, upstreams: [entry(server.upstream.url)] } as unknown as MCPackProxyConfig, { enforceIo: HEALTHY_IO })).rejects.toThrow(words);
      expect(server.deleted()).toEqual([sid(1)]);
    }
  });
});

// ─── HU-S4 ─────────────────────────────────────────────────────────────────────

describe('HU-S4: late answers, and calls that give up', () => {
  it.each([404, 400])('late %is of an old session change nothing', async (code) => {
    const server = await sessions();
    let now = 0;
    const gate = await backend(server.upstream.url, { now: () => now });
    const old = [gate.call('held'), gate.call('held'), gate.call('held')];
    await until(() => server.waiting.length === 3);
    await end(server, gate, 404);
    expect(await gate.call('ok')).toBe('done');
    const [first, ...rest] = server.waiting;
    first!.refuse(code);
    expect(await old.find(({ n }) => n === first!.n)).toBe(`unknown ${code}`);
    expect([await gate.call('ok'), server.opened()]).toEqual(['done', 2]);
    // Nor did a late 400 start the minute: one on the new session ends it.
    now += 1_000;
    await end(server, gate, 400);
    for (const { refuse } of rest) refuse(code);
    expect(await Promise.all(old)).toEqual(Array(3).fill(`unknown ${code}`));
    expect([await gate.call('ok'), await gate.call('ok'), server.opened()]).toEqual(['done', 'done', 3]);
  });

  it.each([404, 400])('a late %i of the session that ended, while a new one is opened, opens no other and starts no minute', async (code) => {
    const server = await sessions();
    const gate = await backend(server.upstream.url);
    const old = gate.call('held');
    await until(() => server.waiting.length === 1);
    await end(server, gate);
    let list = (): void => {};
    server.lists[2] = (sent) => void (list = () => listOf(TOOLS)(sent));
    const next = gate.call('ok');
    await until(() => server.upstream.messages('tools/list').length === 2);
    server.waiting[0]!.refuse(code);
    expect(await old).toBe(`unknown ${code}`);
    list();
    expect([await next, await gate.call('ok'), server.opened()]).toEqual(['done', 'done', 2]);
    await end(server, gate, 400);
    expect([await gate.call('ok'), server.opened()]).toEqual(['done', 3]);
  });

  it('a waiting call that times out leaves the wait to the others, and is never sent', async () => {
    const server = await sessions();
    const gate = await backend(server.upstream.url);
    await end(server, gate);
    let list = (): void => {};
    server.lists[2] = (sent) => void (list = () => listOf(TOOLS)(sent));
    // One that has given up already opens nothing.
    expect([await gate.call('ok', {}, AbortSignal.abort()), server.opened()]).toEqual(['unknown', 1]);
    const patience = new AbortController();
    const [stays, leaves] = [gate.call('ok'), gate.call('ok', {}, patience.signal)];
    await until(() => server.upstream.messages('tools/list').length === 2);
    patience.abort(new Error('timed out'));
    // Settled as the gate's own abort: no answer, and not marked as never sent.
    expect(await leaves).toBe('unknown');
    expect(await settled(stays)).toBe('pending');
    list();
    expect(await stays).toBe('done');
    expect([server.opened(), server.on(sid(2))]).toEqual([2, [stays.n]]);
  });

  it('a cancel on an old session still gets its one notice there, before that session closes', async () => {
    const server = await sessions();
    const gate = await backend(server.upstream.url);
    const patience = new AbortController();
    const old = gate.call('held', {}, patience.signal);
    await until(() => server.waiting.length === 1);
    await end(server, gate);
    expect(await gate.call('ok')).toBe('done');
    patience.abort(new Error('gave up'));
    expect(await old).toBe('unknown');
    await until(() => server.upstream.open() === 0);
    const notices = server.upstream.received.filter(({ body }) => body.includes('notifications/cancelled'));
    expect(notices.map(({ headers }) => headers['mcp-session-id'])).toEqual([sid(1)]);
    expect(await gate.call('ok')).toBe('done');
  });
});

// ─── Enforce mode ──────────────────────────────────────────────────────────────

describe('HU-E3 on a session opened after a 404: every connection keeps the address rule', () => {
  const enforce = { log: (line: string) => void printed.push(line) };
  const UNTRUSTED = 'not sent: untrusted';

  /** An enforce start against a server that passed the login test elsewhere, and that has ended the first session. */
  async function ended(options: Parameters<typeof sessions>[0] = {}, now?: () => number) {
    connectedTo(ELSEWHERE);
    const create = vi.spyOn(Agent.prototype, 'createConnection');
    const server = await sessions(options);
    let arrived = 0;
    server.upstream.server.on('connection', () => arrived++);
    const gate = await backend(server.upstream.url, { enforce, ...(now === undefined ? {} : { now }) });
    await end(server, gate);
    let [connections, received] = [0, 0];
    const mark = (): void => void ([connections, received] = [create.mock.calls.length, server.upstream.received.length]);
    /**
     * Waits until MCPack has made `made` connections since `mark`, the server has seen every one and all but `open` have
     * closed. Then gives how many requests the server received since `mark`: none can still be on its way.
     */
    const receivedOver = async (made: number, open = 0): Promise<number> => {
      await until(() => create.mock.calls.length - connections === made && arrived === create.mock.calls.length && server.upstream.open() === open);
      return server.upstream.received.length - received;
    };
    mark();
    return { server, gate, mark, receivedOver };
  }

  it('the operator is told that it now answers from this machine, on the current session and on a new one', async () => {
    const LINE = 'MCPack: upstream "remote" now answers from this machine, where its login wasn\'t confirmed; calls are answered as not sent. See docs/enforce-mode.md.';
    const lines: string[] = [];
    connectedTo(ELSEWHERE);
    const server = await sessions();
    const gate = await backend(server.upstream.url, { enforce, log: (line) => void lines.push(line) });
    connectedTo(undefined);
    expect([await gate.call('ok'), lines]).toEqual([UNTRUSTED, [LINE]]);
    connectedTo(ELSEWHERE);
    expect(await gate.call('ok')).toBe('done');
    await end(server, gate);
    connectedTo(undefined);
    lines.length = 0;
    expect(await gate.call('ok')).toBe(UNTRUSTED);
    // The same line within a minute on the backend's clock is not repeated; no other line stands in for it.
    expect(lines.filter((line) => line !== LINE)).toEqual([]);
  });

  it('its initialize: nothing is written, the calls that wait are not sent, and the next attempt starts a second later', async () => {
    let now = 0;
    const { server, gate, receivedOver } = await ended({}, () => now);
    connectedTo(undefined);
    fakeTimers();
    expect(await Promise.all([gate.call('ok'), gate.call('ok'), gate.call('ok')])).toEqual(Array(3).fill(UNTRUSTED));
    for (const attempts of [1, 2]) {
      const waiting = [gate.call('ok'), gate.call('ok')];
      vi.advanceTimersByTime(999);
      expect([await settled(waiting[0]!), await receivedOver(attempts)]).toEqual(['pending', 0]);
      now += 1_000;
      vi.advanceTimersByTime(1);
      expect(await Promise.all(waiting)).toEqual([UNTRUSTED, UNTRUSTED]);
    }
    expect([await receivedOver(3), server.opened()]).toEqual([0, 1]);
    now += 1_000;
    connectedTo(ELSEWHERE);
    expect([await gate.call('ok'), server.opened()]).toEqual(['done', 2]);
  });

  it.each([
    [1, 'initialize'],
    [2, 'notifications/initialized'],
    [3, 'the first page of tools/list'],
  ])('what follows request %i of its opening, %s: neither the next one nor the DELETE is written, and the calls are not sent', async (last) => {
    const { server, gate, mark, receivedOver } = await ended();
    server.lists[2] = listOf(TOOLS, { nextCursor: '1' });
    const { received } = server.upstream;
    const from = received.length;
    server.upstream.server.on('request', () => received.length === from + last && connectedTo(undefined));
    expect(await Promise.all([gate.call('ok'), gate.call('ok')])).toEqual([UNTRUSTED, UNTRUSTED]);
    expect([await receivedOver(last + 2), server.deleted()]).toEqual([last, []]);
    // The address decided, not the session: elsewhere the next one opens.
    mark();
    connectedTo(ELSEWHERE);
    expect([await gate.call('ok'), server.opened(), await receivedOver(4)]).toEqual(['done', 3, 4]);
  });

  it('its calls, a cancel notice, a reply to the server and the DELETE at the close: none is written', async () => {
    let ask = (): void => {};
    let answerIt = (): void => {};
    const { server, gate, mark, receivedOver } = await ended({
      faults: {
        asks: ({ response, answer }) => {
          response.setHeader('Content-Type', 'text/event-stream');
          ask = () => void response.write('data: {"jsonrpc":"2.0","id":7,"method":"ping"}\n\n');
          answerIt = () => void response.end(`data: ${answer}\n\n`);
        },
      },
    });
    const patience = new AbortController();
    const [held, asking] = [gate.call('held', {}, patience.signal), gate.call('asks')];
    await until(() => server.waiting.length === 1 && server.on(sid(2)).length === 2);
    ask();
    // Elsewhere the reply arrives.
    await until(() => server.upstream.messages().length === 1 && server.upstream.open() === 2);

    connectedTo(undefined);
    mark();
    expect([await gate.call('ok'), await receivedOver(1, 2)]).toEqual([UNTRUSTED, 0]);
    patience.abort(new Error('gave up'));
    expect([await held, await receivedOver(2, 1)]).toEqual(['unknown', 0]);
    ask();
    expect(await receivedOver(3, 1)).toBe(0);
    answerIt();
    expect(await asking).toBe('done');
    // None of it ended the session.
    connectedTo(ELSEWHERE);
    expect([await gate.call('ok'), server.opened()]).toEqual(['done', 2]);
    connectedTo(undefined);
    mark();
    await gate.close();
    expect([await receivedOver(1), server.deleted()]).toEqual([0, []]);
  });

  it('the DELETE of one that a 400 ended and another replaced is not written', async () => {
    const { server, gate, mark, receivedOver } = await ended();
    const last = gate.call('held');
    await until(() => server.waiting.length === 1);
    await end(server, gate, 400);
    expect([await gate.call('ok'), server.opened()]).toEqual(['done', 3]);
    await until(() => server.upstream.open() === 1);
    connectedTo(undefined);
    mark();
    server.waiting[0]!.answer();
    expect(await last).toBe('done');
    expect([await receivedOver(1), server.deleted()]).toEqual([0, []]);
  });

  it('after a login test passed on this machine, a later session may be here or elsewhere, and is not tested again', async () => {
    const server = await sessions();
    const gate = await backend(server.upstream.url, { enforce });
    for (const address of [undefined, ELSEWHERE]) {
      await end(server, gate);
      connectedTo(address);
      expect(await gate.call('ok')).toBe('done');
    }
    // The second 404 is within a minute of the first line.
    expect([server.opened(), server.upstream.messages('initialize').length, printed]).toEqual([3, 2 + 3, [ENDED(404)]]);
  });

  it("the login test shares the sessions' TLS context, not their IDs: an answer may contain that of a login session", async () => {
    connectedTo(ELSEWHERE);
    const LOGIN = 'MARKER-login-session-1';
    const made = vi.spyOn(Agent.prototype, 'createConnection');
    const server = await sessions({ login: ({ response, answer }) => void response.setHeader('Mcp-Session-Id', LOGIN).end(answer) });
    const gate = await backend(server.upstream.url, { enforce });
    expect(server.deleted()).toEqual([LOGIN]);
    expect([await gate.call('echo', { text: LOGIN }), await gate.call('echo', { text: sid(1) })]).toEqual([LOGIN, WITHHELD_TEXT]);
    const contexts = new Set(made.mock.calls.map(([options]) => (options as unknown as { secureContext?: object }).secureContext));
    expect([...contexts]).toEqual([expect.any(Object)]);
  });
});

// ─── Through the gate ──────────────────────────────────────────────────────────

it('through the whole gate: the texts, the bound of destroy(), and no credential or session ID in a text, a line or a metric', async () => {
  const server = await sessions({ faults: { DELETE: () => {} } });
  const surface = await startProxy({ allowAll: true, upstreams: [entry(server.upstream.url)] } as unknown as MCPackProxyConfig, { enforceIo: HEALTHY_IO });
  cleanups.push(() => surface.handle.destroy());
  const pair = createStdioPair();
  const served = await surface.serveStdio({ input: pair.serverInput, output: pair.serverOutput });
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(pair.client);
  cleanups.push(async () => (await client.close(), await served.close()));
  const call = async (name: string): Promise<CallToolResult> => (await client.callTool({ name: `remote.${name}`, arguments: { n: ++calls } })) as CallToolResult;

  const running = call('held').catch(() => undefined);
  await until(() => server.waiting.length === 1);
  server.refuses.set(sid(1), 404);
  const results = [await call('ok')];
  server.lists[2] = status(500);
  results.push(await call('ok'));
  results.push(await call('ok'));
  server.refuses.set(sid(3), 400);
  results.push(await call('ok'));
  server.lists[4] = listOf([]);
  results.push(await call('ok'));
  expect(results.map(textOf)).toEqual([
    'Tool "remote.ok" failed: the tool server answered HTTP 404 instead of a result; the call may have run.',
    'Tool "remote.ok" failed: the tool server did not open a new session; nothing was sent.',
    'done',
    'Tool "remote.ok" failed: the tool server answered HTTP 400 instead of a result; the call may have run.',
    "Tool \"remote.ok\" failed: the tool server's tools have changed, and its operator must review them; nothing was sent.",
  ]);
  const from = performance.now();
  await surface.handle.destroy({ timeoutMs: 200 });
  const took = performance.now() - from;
  // docs/contracts.md §15.1: timeoutMs and 4,000 ms more. Here it takes about 100 ms and 2,000 ms.
  expect(took).toBeGreaterThan(1_900);
  expect(took).toBeLessThan(4_200);
  await running;
  expect(printed).toEqual([FAILED('HTTP 500'), ENDED(404), AGAIN, LINE]);
  expect(server.deleted()).toEqual([sid(2), sid(4), sid(3)]);
  expect(inspect([results, printed, surface, surface.handle.metrics()], { depth: 12, showHidden: true })).not.toContain('MARKER');
}, 30_000);
