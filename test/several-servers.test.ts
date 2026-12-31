/**
 * Several tool servers inside one gate (21D PR 5): GW-S1 to GW-S4, GW-C1, GW-N6 and GW-M1, and who owns a child while it
 * starts. The gates start through `startProxy` with its internal seam; the public entry takes one server. Every local
 * server is a real process that writes down what it got (test/support/fleet-upstream.mjs), every remote one a real HTTPS
 * server, and after each test no process of a server is left.
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import type { CallHoldRecord } from '../src/holds/hold-store.js';
import { createMCPackProxy } from '../src/index.js';
import { loadManifest, manifestToolEntry } from '../src/manifest/manifest.js';
import { createProxyBackend, readUpstreams, startProxy, upstreamEnv } from '../src/proxy.js';
import type { ProxyInternals, ProxyUpstream } from '../src/proxy.js';
import { backendOf, startSources } from '../src/sources.js';
import type { RunningSource, Source } from '../src/sources.js';
import { createTestMemoryStateStore } from '../src/state/test-only.js';
import { UpstreamStdioTransport } from '../src/transport/upstream-stdio.js';
import type { MCPackProxyConfig, MCPackServer } from '../src/types.js';
import { makeCertificates } from './support/certificates.js';
import { textOf } from './support/counting-upstream.js';
import { degraded, enforceFixture, HEALTHY_IO, PROXY_FIXTURES } from './support/enforce.js';
import { startHttpsUpstream } from './support/https-upstream.js';
import type { Fault, Message } from './support/https-upstream.js';
import { createStdioPair } from './support/line-transport.js';

// The bytes of every credential file that was read, to see that they were zeroed.
const reads = vi.hoisted(() => [] as { readonly path: string; readonly bytes: Uint8Array }[]);
vi.mock('../src/keys/file-provider.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/keys/file-provider.js')>();
  return {
    ...actual,
    readCheckedFile: (...args: Parameters<typeof actual.readCheckedFile>) => {
      const read = actual.readCheckedFile(...args);
      if ('bytes' in read) reads.push({ path: args[0], bytes: read.bytes });
      return read;
    },
  };
});

// Real children: room for a runner several times slower than the machine this was written on.
vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });
const WAIT = { timeout: 30_000, interval: 10 };
const FIXTURE = join(PROXY_FIXTURES, 'fleet-upstream.mjs');
const NAME = { name: 'fleet', version: '1.0.0' };

const dir = mkdtempSync(join(tmpdir(), 'mcpack-fleet-'));
const certificates = makeCertificates();
const cleanups: (() => unknown)[] = [];
/** The logs of every local server of the test. */
let logs: string[] = [];
let count = 0;
const at = (name: string): string => join(dir, `${count++}-${name}`);
const file = (content: string, name = 'secret'): string => {
  const path = at(name);
  writeFileSync(path, content, { mode: 0o600 });
  return path;
};
const caFile = file(certificates.ca, 'ca.pem');

const alive = (pid: number): boolean => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};
interface Event {
  readonly event: 'start' | 'initialize' | 'list' | 'call' | 'cancelled';
  readonly pid?: number;
  readonly env?: Record<string, string>;
  readonly name?: string;
  readonly n?: number;
}
const eventsOf = (log: string): Event[] => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter((line) => line !== '').map((line) => JSON.parse(line) as Event) : []);
const pidsOf = (log: string): number[] => eventsOf(log).flatMap(({ pid }) => (pid === undefined ? [] : [pid]));
/** The processes of the test's local servers that still run. */
const left = (): number[] => logs.flatMap(pidsOf).filter(alive);

afterEach(async () => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  const running = left();
  for (const pid of running) process.kill(pid, 'SIGKILL');
  logs = [];
  reads.length = 0;
  expect(running).toEqual([]);
});
afterAll(() => {
  certificates.remove();
  rmSync(dir, { recursive: true, force: true });
});

// ─── The servers and the gate ──────────────────────────────────────────────────

/** A local server's entry, and what that server wrote down. */
function local(id: string, flags: readonly string[] = [], extra: Record<string, unknown> = {}) {
  const log = at(`${id}.log`);
  logs.push(log);
  const entry = { id, transport: 'stdio', command: process.execPath, args: [FIXTURE, `--name=${id}`, `--log=${log}`, ...flags], ...extra };
  return { entry, log, events: () => eventsOf(log), reached: (event: Event['event']) => vi.waitFor(() => expect(eventsOf(log).map((each) => each.event)).toContain(event), WAIT) };
}

const json = (message: Message, result: unknown): string => JSON.stringify({ jsonrpc: '2.0', id: message.id, result });
const workTool = { name: 'work', inputSchema: { type: 'object', properties: { n: { type: 'integer' }, ms: { type: 'integer' } } } };
/** A remote server that refuses every request without its own credential, as enforce mode's login test wants. */
async function remote(id: string, faults: Record<string, Fault> = {}, extra: Record<string, unknown> = {}) {
  const token = `${id}-credential-0123456789`;
  const server = await startHttpsUpstream(certificates.good, {
    initialize: ({ response, answer, headers }) =>
      void (headers.authorization === `Bearer ${token}` ? response.setHeader('Mcp-Session-Id', `session-of-${id}-0123456789`).end(answer) : response.writeHead(401).end()),
    'tools/list': ({ response, message }) => void response.end(json(message, { tools: [workTool] })),
    work: ({ response, message }) => void response.end(json(message, { content: [{ type: 'text', text: `${id} did ${(message.params!.arguments as { n: number }).n}` }] })),
    ...faults,
  });
  cleanups.push(() => server.close());
  const entry = { id, transport: 'http', url: server.url, caFile, headers: { 'X-Org': `org-of-${id}` }, secretHeaders: { Authorization: { scheme: 'Bearer', file: file(token) } }, ...extra };
  return { ...server, entry, token };
}

interface Entry {
  readonly entry: Record<string, unknown>;
}
let lines: string[] = [];
const start = (servers: readonly Entry[], extra: object = {}, internal: ProxyInternals = {}): Promise<MCPackServer> => {
  lines = [];
  const kept = lines;
  return startProxy({ allowAll: true, upstreams: servers.map(({ entry }) => entry), ...extra } as unknown as MCPackProxyConfig, {
    several: NAME,
    enforceIo: HEALTHY_IO,
    evidenceIo: { log: (line) => void kept.push(line) },
    ...internal,
  }).then((surface) => {
    cleanups.push(() => surface.handle.destroy({ timeoutMs: 0 }));
    return surface;
  });
};
const refusal = (run: Promise<unknown>): Promise<string> => run.then(() => 'nothing was refused', (error: unknown) => (error as Error).message);
const ENFORCE = { enforce: enforceFixture() };

async function connect(surface: MCPackServer) {
  const pair = createStdioPair();
  const served = await surface.serveStdio({ input: pair.serverInput, output: pair.serverOutput });
  const client = new Client({ name: 'fleet-test', version: '1.0.0' });
  await client.connect(pair.client);
  cleanups.push(async () => (await client.close(), await served.close()));
  return {
    client,
    call: async (name: string, args: object, options: object = {}): Promise<CallToolResult> => (await client.callTool({ name, arguments: { ...args } }, options)) as CallToolResult,
  };
}

const CURSOR = (id: string): string => `MCPack: upstream "${id}": tools/list repeats a page cursor, so its list can't be read to the end.`;
const HANDSHAKE = (id: string): string => `MCPack: upstream "${id}" did not complete the MCP initialize handshake: it exited, closed its output or refused.`;
const status =
  (code: number): Fault =>
  ({ response }) =>
    void response.writeHead(code, { Location: '/elsewhere' }).end();

// ─── A child is owned from its spawn on ────────────────────────────────────────

describe('a close while the child starts leaves no process', () => {
  const grace = { closeGraceMs: 150, termGraceMs: 300 };
  const transportOf = (server: ReturnType<typeof local>): UpstreamStdioTransport => {
    const { command, args } = server.entry as { command: string; args: string[] };
    return new UpstreamStdioTransport({ command, args, env: upstreamEnv([]), ...grace });
  };

  it('before Node says that it was spawned, 20 times, and in the turn after', async () => {
    for (let i = 0; i < 20; i++) {
      const transport = transportOf(local('early', i % 2 === 0 ? [] : ['--stubborn']));
      const starting = transport.start();
      const pid = transport.pid!;
      expect(alive(pid)).toBe(true);
      if (i % 4 > 1) await starting;
      await transport.close();
      expect([alive(pid), transport.pid, transport.gone]).toEqual([false, undefined, true]);
      await starting;
    }
  });

  it.each([
    ['initialize', '--fail=silent'],
    ['list', '--fail=silent-list'],
  ] as const)('while it handles %s, also a child that ignores the end of its input and SIGTERM', async (event, how) => {
    for (const flags of [[how], [how, '--stubborn']]) {
      const server = local('busy', flags);
      const transport = transportOf(server);
      const client = new Client({ name: 'test', version: '1' });
      const opened = client.connect(transport).then(() => client.listTools());
      const failed = expect(opened).rejects.toThrow();
      await server.reached(event);
      const { pid } = transport;
      expect(alive(pid!)).toBe(true);
      await transport.close();
      expect(alive(pid!)).toBe(false);
      await failed;
    }
  });

  it('a program that cannot be started is refused by its code alone, and there is nothing to stop', async () => {
    const transport = new UpstreamStdioTransport({ command: '/no/such/program', args: [], env: {} });
    const closed = vi.fn();
    transport.onclose = closed;
    await expect(transport.start()).rejects.toThrow('MCPack: the upstream could not be started (ENOENT).');
    await transport.close();
    expect([transport.pid, closed.mock.calls.length]).toEqual([undefined, 1]);
  });

  it('one server alone: a refused tool list stops a child that ignores the end of its input and SIGTERM, in the words of today', async () => {
    const server = local('files', ['--fail=cursor', '--stubborn']);
    expect(await refusal(createMCPackProxy({ allowAll: true, upstreams: [server.entry] } as unknown as MCPackProxyConfig))).toBe(CURSOR('files'));
    expect(left()).toEqual([]);
    // A later page's failure names the server and has none of its words, through the public entry too.
    const later = local('files', ['--fail=page-2'], { secretFiles: { TOKEN: file('sk-in-the-words') } });
    const run = createMCPackProxy({ allowAll: true, upstreams: [later.entry] } as unknown as MCPackProxyConfig);
    expect(await refusal(run)).toBe('MCPack: upstream "files": tools/list page 2 failed (JSON-RPC error -32011).');
    expect(left()).toEqual([]);
  });
});

// ─── The configuration ─────────────────────────────────────────────────────────

describe('the list of tool servers', () => {
  it('the public entry still takes exactly one; the seam 1 to 64', async () => {
    const [a, b] = [local('a'), local('b')];
    expect(await refusal(createMCPackProxy({ allowAll: true, upstreams: [a.entry, b.entry] } as unknown as MCPackProxyConfig))).toBe(
      'MCPack: config.upstreams must hold exactly one upstream, but it holds 2; several upstreams arrive in v2.x.',
    );
    expect(await refusal(start([]))).toBe('MCPack: config.upstreams must hold 1 to 64 upstreams, but it is empty.');
    expect(await refusal(start(Array.from({ length: 65 }, () => a)))).toBe('MCPack: config.upstreams must hold 1 to 64 upstreams, but it holds 65.');
    expect([a.events(), b.events()]).toEqual([[], []]);
  });

  it('an ID given twice is refused by name, and each entry by its own place, before anything starts or a file is read', async () => {
    const [a, b] = [local('a', [], { secretFiles: { TOKEN: file('x') } }), local('a')];
    const third = (entry: object): Promise<string> => refusal(start([a, local('b'), { entry: { ...local('c').entry, ...entry } }]));
    expect(await refusal(start([a, local('b'), b]))).toBe('MCPack: config.upstreams[2].id is "a", which config.upstreams[0] has already: each tool server needs an ID of its own.');
    expect(await third({ command: '' })).toBe('MCPack: config.upstreams[2].command must be a non-empty string without NUL characters.');
    expect(await third({ id: 'local' })).toMatch(/^MCPack: config\.upstreams\[2\]\.id can't be "local": /);
    expect(await third({ transport: 'http', url: 'http://x' })).toMatch(/^MCPack: config\.upstreams\[2\]/);
    // Neither the getter's error nor the key it stands under: either may be a credential in the wrong place.
    const secretFiles = new Map();
    Object.defineProperty(secretFiles, 'sk-credential', { enumerable: true, get: () => expect.fail('sk-credential') });
    const unread = await third({ secretFiles });
    expect(unread).toMatch(/^MCPack: config\.upstreams\[2\]/);
    expect(unread).not.toContain('sk-credential');
    expect([logs.flatMap(eventsOf), reads]).toEqual([[], []]);
  });
});

// ─── GW-S1 ─────────────────────────────────────────────────────────────────────

describe('GW-S1: all servers start at the same time', () => {
  it('20 of them, local and remote, none of which answers before all have been asked; the lines come in the list\'s order', async () => {
    const barrier = at('barrier');
    mkdirSync(barrier);
    const flags = [`--barrier=${barrier}`, '--count=20'];
    const servers = await Promise.all(
      Array.from({ length: 20 }, async (_, i) => {
        const id = `s${i}`;
        // The first ones are the slowest, so that lines in the order of the answers would be the wrong way round.
        if (i % 5 !== 4) return local(id, [...flags, `--delay=${1_000 - i * 40}`]);
        return remote(id, {
          initialize: ({ response, answer }) => {
            writeFileSync(join(barrier, id), '');
            const timer = setInterval(() => readdirSync(barrier).length === 20 && (clearInterval(timer), response.end(answer)), 10);
          },
        });
      }),
    );
    const surface = await start(servers);
    const ids = servers.map(({ entry }) => entry.id as string);
    const own = ids.filter((_, i) => i % 5 !== 4);
    expect(lines.map((line) => /"(s\d+)"/.exec(line)?.[1])).toEqual([...own, ...own]);
    expect(lines.slice(own.length).every((line) => line.endsWith('also offers prompts; MCPack serves only its tools.'))).toBe(true);
    const { call, client } = await connect(surface);
    expect(client.getServerVersion()).toMatchObject(NAME);
    for (const id of ids) expect(textOf(await call(`${id}.work`, { n: 1 }))).toBe(`${id} did 1`);
  });
});

// ─── GW-S2, GW-S4 ──────────────────────────────────────────────────────────────

describe('GW-S2, GW-S4: a server that fails refuses the start, and no server is left', () => {
  const twice: Fault = ({ response, message }) => void response.end(json(message, { tools: [workTool, { ...workTool, description: 'other' }] }));
  const cursor: Fault = ({ response, message }) => void response.end(json(message, { tools: [workTool], nextCursor: 'again' }));

  it.each<[string, () => Entry | Promise<Entry>, string, object?]>([
    ['at its spawn', () => local('middle', [], { command: '/no/such/program' }), 'MCPack: upstream "middle" could not be started (ENOENT).'],
    ['during initialize', () => local('middle', ['--fail=exit']), HANDSHAKE('middle')],
    ['in its tool list, ignoring the end of its input and SIGTERM (GW-S4)', () => local('middle', ['--fail=cursor', '--stubborn']), CURSOR('middle')],
    ['a name listed twice (GW-S4)', () => local('middle', ['--fail=twice']), 'MCPack: upstream "middle": tools/list gives one tool name twice.'],
    ['on a later page, with its credential in its words', () => local('middle', ['--fail=page-2'], { secretFiles: { TOKEN: file('sk-in-the-words') } }), 'MCPack: upstream "middle": tools/list page 2 failed (JSON-RPC error -32011).'],
    ['a launcher, whose own child is the server', () => local('middle', ['--launcher', '--fail=cursor']), CURSOR('middle')],
    ['remote, a redirect', () => remote('middle', { initialize: status(307) }), "MCPack: upstream \"middle\" answered with a redirect (HTTP 307); MCPack doesn't follow redirects. Put the server's final address in config.upstreams[1].url."],
    ['remote, a repeated cursor (GW-S4)', () => remote('middle', { 'tools/list': cursor }), CURSOR('middle')],
    ['remote, two definitions (GW-S4)', () => remote('middle', { 'tools/list': twice }), 'MCPack: upstream "middle": tools/list gives one tool name two different definitions.'],
    [
      'remote, in the login test',
      () => remote('middle', { initialize: ({ response, answer }) => void response.end(answer) }),
      'MCPack: upstream "middle" runs on this machine and didn\'t refuse a request without a credential (it must answer HTTP 401 or 403): any local user, an agent included, could call it without the gate. See docs/enforce-mode.md.',
      ENFORCE,
    ],
    [
      'remote, without a login',
      () => remote('middle', { initialize: ({ response, answer }) => void response.end(answer) }, { secretHeaders: {} }),
      'MCPack: upstream "middle" runs on this machine and config.upstreams[1].secretHeaders isn\'t given: any local user, an agent included, could call it without the gate. See docs/enforce-mode.md.',
      ENFORCE,
    ],
  ])('one of three: %s', async (_name, make, text, extra = {}) => {
    const [first, middle, last] = [local('first'), await make(), await remote('last')];
    expect(await refusal(start([first, middle, last], extra))).toBe(text);
    // At once: the refusal waited for every stop.
    expect([left(), last.messages('DELETE').length]).toEqual([[], 1]);
    await vi.waitFor(() => expect(last.open()).toBe(0), WAIT);
    expect(pidsOf(first.log)).toHaveLength(1);
    expect(reads.length).toBeGreaterThan(0);
    for (const { bytes } of reads) expect(bytes.every((byte) => byte === 0)).toBe(true);
  });

  it('two at once: one refusal names both, in the list\'s order; the one that did start is stopped', async () => {
    const slow = local('slow', ['--delay=600', '--fail=twice']);
    const servers = [slow, local('fine', ['--stubborn']), await remote('shut', { initialize: status(500) })];
    expect(await refusal(start(servers))).toBe(
      [
        "MCPack: 2 of 3 tool servers can't be used:",
        'MCPack: upstream "slow": tools/list gives one tool name twice.',
        'MCPack: upstream "shut" did not complete the MCP initialize handshake (HTTP 500).',
      ].join('\n'),
    );
    expect(left()).toEqual([]);
  });

  it('a server that starts and stops again while another still starts is one that failed', async () => {
    const servers = [local('brief', ['--fail=leave']), local('slow', ['--delay=1500'])];
    expect(await refusal(start(servers))).toBe('MCPack: upstream "brief" started, but stopped before the gate could serve.');
    expect(left()).toEqual([]);
  });

  it('slow ones, each at its own limit: the refusal waits for both, and names both', async () => {
    const [mute, web, fine] = [local('mute', ['--fail=silent']), await remote('web', { initialize: () => {} }), local('fine')];
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let message: string | undefined;
    const refused = refusal(start([mute, web, fine])).then((text) => (message = text));
    const until = async (done: () => boolean): Promise<void> => {
      const limit = performance.now() + 30_000;
      while (!done() && performance.now() < limit) await new Promise((resolve) => setImmediate(resolve));
      expect(done()).toBe(true);
    };
    await until(() => mute.events().length === 2 && web.received.length === 1 && fine.events().at(-1)?.event === 'list');
    await vi.advanceTimersByTimeAsync(30_000);
    await until(() => web.open() === 0);
    expect([message, left().length]).toEqual([undefined, 2]);
    await vi.advanceTimersByTimeAsync(30_000);
    await until(() => message !== undefined);
    await refused;
    expect(message).toBe(["MCPack: 2 of 3 tool servers can't be used:", HANDSHAKE('mute'), 'MCPack: upstream "web" did not finish its handshake and tool list within 30 s.'].join('\n'));
    expect(left()).toEqual([]);
  });

  it('credential files that cannot be used: every one is named, and no server starts', async () => {
    const [good, bad] = [file('fine'), file('two\nlines')];
    const web = await remote('web', {}, { secretHeaders: { 'X-Key': { file: file('short') } } });
    const servers = [local('a', [], { secretFiles: { TOKEN: good } }), local('b', [], { secretFiles: { TOKEN: bad } }), web];
    const [forB, forWeb] = [`MCPack: upstream "b": secret file for TOKEN (${bad}) holds a NUL or a line break; see docs/proxy.md.`, /MCPack: upstream "web": secret file 1 \(.*\) is under 8 bytes; see docs\/proxy\.md\.$/];
    const both = await refusal(start(servers));
    expect(both).toContain(`MCPack: 2 of 3 tool servers can't be used:\n${forB}\n`);
    expect(both).toMatch(forWeb);
    expect(await refusal(start(servers.slice(0, 2)))).toBe(forB);
    expect([logs.flatMap(eventsOf), web.received]).toEqual([[], []]);
    expect(reads.map(({ bytes }) => bytes.every((byte) => byte === 0))).toEqual([true, true, true, true, true]);
  });

  it('tools other than the pinned ones, a refused rulebook, keys that don\'t load, and destroy(): no server is left', async () => {
    const servers = async () => [local('files', ['--stubborn']), local('mail', ['--launcher']), await remote('crm')];
    const store = createTestMemoryStateStore();
    const manifest = file(JSON.stringify({ mcpackManifest: 1, deployment: { id: 'fleet', generation: 1 }, rulebook: null, tools: [manifestToolEntry(workTool as never, 'crm')] }));
    const drift = await refusal(start(await servers(), { manifest: { file: manifest, hash: loadManifest(manifest).hash } }, { store }));
    for (const name of ['files.work', 'files.crash', 'files.flood', 'mail.work', 'mail.crash', 'mail.flood']) expect(drift).toContain(`tool "${name}" from upstream "${name.split('.')[0]}" isn't in the manifest`);
    expect([drift.includes('crm'), left()]).toEqual([false, []]);
    expect(await refusal(start(await servers(), { ...ENFORCE, keys: KEYS, rulebook: { ...RULEBOOK, tools: { work: RULE } } }, { store }))).toMatch(/"work".*write "files\.work" or "mail\.work" or "crm\.work"/);
    expect(left()).toEqual([]);
    const keys = { load: () => Promise.reject(new Error('no key today')) };
    expect(await refusal(start(await servers(), { keys }))).toBe('MCPack: key provider "unnamed" failed to load the request keys.');
    expect(left()).toEqual([]);
    const surface = await start(await servers());
    expect(left()).toHaveLength(3);
    await surface.handle.destroy({ timeoutMs: 0 });
    expect(left()).toEqual([]);
  });

  it('SIGTERM to the gate while its servers start: they end with it, a launcher\'s child too', async () => {
    const servers = [local('fine'), local('mute', ['--fail=silent']), local('launched', ['--launcher', '--fail=silent'])];
    const child = fileURLToPath(new URL('./support/fleet-gate.ts', import.meta.url));
    const gate = spawn(process.execPath, ['--import', 'tsx', child, JSON.stringify(servers.map(({ entry }) => entry))], { stdio: ['ignore', 'pipe', 'ignore'] });
    cleanups.push(() => gate.kill('SIGKILL'));
    let out = '';
    gate.stdout.on('data', (chunk) => (out += String(chunk)));
    await Promise.all([servers[0]!.reached('list'), servers[1]!.reached('initialize'), servers[2]!.reached('initialize')]);
    expect(left()).toHaveLength(4);
    const ended = new Promise((resolve) => gate.once('exit', (_code, signal) => resolve(signal)));
    gate.kill('SIGTERM');
    expect([await ended, out]).toEqual(['SIGTERM', '']);
    // Nobody waits for them any more: they see the end of their input.
    await vi.waitFor(() => expect(left()).toEqual([]), WAIT);
  });
});

describe('the seam by itself', () => {
  const closed: string[] = [];
  /** A source that says `line` and then starts, or fails with `error`; `stuck` can't be closed cleanly. */
  const source = (id: string, { error, stuck = false }: { error?: Error; stuck?: boolean } = {}): Source => ({
    id,
    read: () => undefined,
    clear: () => undefined,
    start: async (log) => {
      log(`${id} starts`);
      if (error !== undefined) throw error;
      const backend = { call: async () => ({ content: [{ type: 'text', text: id }] }), close: async () => (closed.push(id), stuck ? Promise.reject(new Error(`${id} is stuck`)) : undefined) };
      return { backend, toolDefinitions: [{ name: `${id}.work` }], gone: () => false } as unknown as RunningSource;
    },
  });

  it('an error that is not a refusal of MCPack\'s is not repeated; a server that can\'t be stopped cleanly keeps none from being stopped', async () => {
    closed.length = 0;
    const run = startSources([source('a'), source('b', { error: new Error('sk-in-an-error') }), source('c')], () => undefined);
    expect(await refusal(run)).toBe('MCPack: upstream "b" could not be used.');
    expect(closed).toEqual(['a', 'c']);
    const backend = backendOf(await startSources([source('a', { stuck: true }), source('c')], () => undefined));
    await expect(backend.close()).rejects.toThrow('a is stuck');
    await expect(backend.close()).rejects.toThrow('a is stuck');
    expect(closed).toEqual(['a', 'c', 'a', 'c']);
  });

  it('a server that can\'t be stopped cleanly does not hide why the start was refused', async () => {
    closed.length = 0;
    const failing = source('b', { error: new Error('MCPack: upstream "b" could not be started (ENOENT).') });
    const run = startSources([source('a', { stuck: true }), failing], () => undefined);
    expect(await refusal(run)).toBe('MCPack: upstream "b" could not be started (ENOENT).');
    expect(closed).toEqual(['a']);
  });

  it('a log that fails on a line that waited fails no server; a name that none lists has no server', async () => {
    const said: string[] = [];
    const log = (line: string): void => {
      said.push(line);
      if (line === 'c starts') throw new Error('disk full');
    };
    const backend = backendOf(await startSources([source('a'), source('c')], log));
    expect(said).toEqual(['a starts', 'c starts']);
    expect(await backend.call('c.work', {}, {} as never)).toMatchObject({ content: [{ text: 'c' }] });
    await expect(backend.call('d.work', {}, {} as never)).rejects.toThrow('MCPack: internal');
  });
});

// ─── GW-S3 ─────────────────────────────────────────────────────────────────────

describe('GW-S3: enforce mode', () => {
  it('no file is read before the check, and no server gets its credential before its own login test has passed', async () => {
    const missing = { secretFiles: { TOKEN: join(dir, 'no-such-file') } };
    expect(await refusal(start([local('a', [], missing), await remote('b')], ENFORCE, { enforceIo: degraded('root') }))).toMatch(/^MCPack: config\.enforce is given, but the separate-OS-user check failed: root/);
    expect(reads).toEqual([]);

    // `slow` refuses its logins only once `fast` is done with its whole start.
    let release: () => void = () => {};
    const fastIsDone = new Promise<void>((resolve) => (release = resolve));
    const logins: Record<string, (string | undefined)[]> = { fast: [], slow: [], open: [] };
    const login =
      (id: string, before: Promise<void> = Promise.resolve()): Fault =>
      ({ response, answer, headers }) => {
        const given = headers.authorization;
        logins[id]!.push(given === undefined ? 'none' : given === `Bearer ${id}-credential-0123456789` ? 'its own' : 'a wrong one');
        void before.then(() => (id !== 'open' && logins[id]!.at(-1) !== 'its own' ? response.writeHead(401).end() : response.end(answer)));
      };
    const listed: Fault = ({ response, message }) => (response.end(json(message, { tools: [workTool] })), release());
    const servers = [await remote('slow', { initialize: login('slow', fastIsDone) }), local('files'), await remote('fast', { initialize: login('fast'), 'tools/list': listed })];
    await start(servers, ENFORCE);
    expect([logins.slow, logins.fast]).toEqual([['none', 'a wrong one', 'its own'], ['none', 'a wrong one', 'its own']]);
    expect(lines.filter((line) => line.includes('is a remote server')).map((line) => /"(\w+)"/.exec(line)![1])).toEqual(['slow', 'fast']);

    const open = await remote('open', { initialize: login('open') });
    expect(await refusal(start([await remote('last'), open], ENFORCE))).toMatch(/^MCPack: upstream "open" runs on this machine and didn't refuse/);
    expect(logins.open).toEqual(['none']);
  });
});

// ─── GW-C1 ─────────────────────────────────────────────────────────────────────

describe('GW-C1: each server gets its own values only', () => {
  it('the whole environment of each child, and every header of each request', async () => {
    for (const name of ['FLEET_ONE', 'FLEET_TWO', 'FLEET_OTHER']) {
      vi.stubEnv(name, `value-of-${name}`);
      cleanups.push(() => vi.unstubAllEnvs());
    }
    const one = local('one', [], { env: ['FLEET_ONE'], secretFiles: { TOKEN: file('secret-of-one') } });
    const two = local('two', [], { env: ['FLEET_TWO'], secretFiles: { TOKEN: file('secret-of-two'), MORE: file('more-of-two') } });
    const three = local('three');
    const [crm, mail] = [await remote('crm'), await remote('mail')];
    const { call } = await connect(await start([one, crm, two, mail, three], ENFORCE));
    for (const id of ['one', 'crm', 'two', 'mail', 'three']) expect(textOf(await call(`${id}.work`, { n: 7 }))).toBe(`${id} did 7`);

    // macOS puts this one into every process.
    const envOf = (server: typeof one) => Object.fromEntries(Object.entries(server.events()[0]!.env!).filter(([name]) => name !== '__CF_USER_TEXT_ENCODING'));
    const { PATH } = process.env;
    expect(envOf(one)).toEqual({ PATH, FLEET_ONE: 'value-of-FLEET_ONE', TOKEN: 'secret-of-one' });
    expect(envOf(two)).toEqual({ PATH, FLEET_TWO: 'value-of-FLEET_TWO', TOKEN: 'secret-of-two', MORE: 'more-of-two' });
    expect(envOf(three)).toEqual({ PATH });
    for (const [server, id, other] of [[crm, 'crm', 'mail'], [mail, 'mail', 'crm']] as const) {
      const sent = server.received.map(({ headers }) => headers);
      expect(sent.length).toBeGreaterThan(4);
      expect(sent.every((headers) => headers['x-org'] === `org-of-${id}`)).toBe(true);
      // The login test's two, then its own alone.
      expect(sent.slice(2).map(({ authorization }) => authorization)).toEqual(sent.slice(2).map(() => `Bearer ${server.token}`));
      expect(new Set(sent.slice(3).map((headers) => headers['mcp-session-id']))).toEqual(new Set([`session-of-${id}-0123456789`]));
      const everything = JSON.stringify(server.received);
      for (const word of [`${other}-credential`, `of-${other}`, 'secret-of', 'value-of', 'more-of']) expect(everything).not.toContain(word);
    }
  });
});

// ─── GW-N6, GW-M1, the calls ───────────────────────────────────────────────────

const ring = () => ({ active: { id: `k-${randomBytes(4).toString('hex')}`, key: randomBytes(32) } });
const KEYS = { request: ring(), requestState: ring(), content: ring(), webhook: ring(), principal: ring() };
/** Every call is held. */
const RULE = { needsPlan: false, effect: 'write', measure: { arg: '/n', unit: 'cents' }, hold: { approvalThreshold: 0, when: [{ id: 'always', arg: '/n', op: 'gt', value: 0 }], approverRole: 'finance' }, sideEffects: 'retryable', handlerTimeoutMs: 60_000 };
const RULEBOOK = { version: 1, planApproverRole: 'finance', planCaps: { '*': { tools: {}, maxExpiresInSeconds: 86_400 } } };

describe('GW-N6: a second server changes nothing of the first', () => {
  it('its tools\' names, its pins and what its approvals are bound to', async () => {
    const files = local('files');
    const listed = await createProxyBackend(readUpstreams([files.entry]) as ProxyUpstream).then(async ({ backend, listed: tools }) => (await backend.close?.(), tools));
    const pins = listed.map((tool) => manifestToolEntry(tool, 'files'));
    const seen = async (servers: readonly Entry[], more: readonly object[] = []) => {
      const store = createTestMemoryStateStore();
      const names = [...listed.map(({ name }) => `files.${name}`), ...(more.length > 0 ? ['crm.work'] : [])];
      const rulebook = { ...RULEBOOK, tools: Object.fromEntries(names.map((name) => [name, RULE])) };
      const manifest = file(JSON.stringify({ mcpackManifest: 1, deployment: { id: 'fleet', generation: 1 }, rulebook, tools: [...pins, ...more] }));
      const roles = { agent: { tools: names }, finance: { tools: [] } };
      const surface = await start(servers, { allowAll: undefined, roles, defaultRole: 'agent', keys: KEYS, manifest: { file: manifest, hash: loadManifest(manifest).hash }, ...ENFORCE }, { store });
      const { call } = await connect(surface);
      expect(textOf(await call('files.work', { n: 5 }))).toContain('hold_id');
      const found = JSON.parse(textOf(await call('search_tools', { query: 'work files' }))) as { tools: { name: string }[] };
      const holds: CallHoldRecord[] = [];
      for await (const [, entry] of store.scan('hold/')) holds.push(entry.value as CallHoldRecord);
      return { name: found.tools.map(({ name }) => name).filter((name) => name.startsWith('files.')), bindings: holds.map(({ tool, binding }) => [tool, binding]) };
    };
    const alone = await seen([files]);
    expect(alone).toEqual({ name: expect.arrayContaining(['files.work']) as string[], bindings: [['files.work', expect.stringMatching(/^hmac-sha384:/)]] });
    expect(await seen([await remote('crm'), files], [manifestToolEntry(workTool as never, 'crm')])).toEqual(alone);
  });
});

describe('calls to several servers at once', () => {
  it('GW-M1: every answer goes to its call, with cancellations, progress and a server that exits; the metrics are by ID', async () => {
    const [files, mail] = [local('files'), local('mail')];
    const [crm, web] = [await remote('crm'), await remote('web')];
    const surface = await start([files, mail, crm, web]);
    const { call } = await connect(surface);
    const ids = ['files', 'mail', 'crm'];
    // SDK 2.4 hands a progress note on later than an answer it reads with it, and drops the note (2.6 doesn't), and only
    // 16 calls of one person relay progress at once: a stalled runner can lose every note of a short call. So each note
    // that comes must be its own call's, and that notes come at all, from both servers, is shown by two calls that never
    // answer. They go first, so they hold two of the 16.
    const progress: { readonly of: number; readonly said: number }[] = [];
    const noted = (of: number) => ({ onprogress: (sent: { progress: number }): void => void progress.push({ of, said: sent.progress }) });
    const stop = new AbortController();
    const held = [['files', files, 1_000], ['mail', mail, 1_001]] as const;
    const cancelled = held.map(([id, , n]) => expect(call(`${id}.work`, { n, ms: 60_000 }, { signal: stop.signal, ...noted(n) })).rejects.toThrow());
    await vi.waitFor(() => {
      for (const [, server, n] of held) {
        expect(progress).toContainEqual({ of: n, said: n });
        expect(server.events().some((event) => event.n === n)).toBe(true);
      }
    }, WAIT);
    const calls = Array.from({ length: 90 }, async (_, n) => {
      const id = ids[n % 3]!;
      expect(textOf(await call(`${id}.work`, { n, ms: (n * 7) % 50 }, noted(n)))).toBe(`${id} did ${n}`);
    });
    stop.abort();
    await Promise.all([...calls, ...cancelled]);
    expect(progress.filter(({ of, said }) => of !== said)).toEqual([]);
    await Promise.all([files.reached('cancelled'), mail.reached('cancelled')]);
    for (const [server, rest] of [[files, 0], [mail, 1]] as const) {
      const got = server.events().flatMap(({ event, n }) => (event === 'call' && n! < 1_000 ? [n!] : [])).sort((a, b) => a - b);
      expect(got).toEqual(Array.from({ length: 30 }, (_, i) => i * 3 + rest));
    }

    // `mail` exits under a call, and `web` can't be reached: the others go on.
    // Long enough to be still running when the exit has been seen, also on a slow runner.
    const during = call('files.work', { n: 2_000, ms: 5_000 });
    let answered = false;
    void during.then(() => (answered = true), () => undefined);
    expect((await call('mail.crash', { n: 0 })).isError).toBe(true);
    await vi.waitFor(() => expect(lines).toContain('MCPack: upstream "mail" exited; its 3 tools are answered as not sent until a restart.'), WAIT);
    expect(answered).toBe(false);
    expect(textOf(await call('mail.work', { n: 1 }))).toBe('Tool "mail.work" failed: its tool server has stopped, so nothing was sent to it. It is unavailable until the gate restarts; tell the operator.');
    await web.close();
    expect(textOf(await call('web.work', { n: 1 }))).toContain('nothing was sent');
    expect([textOf(await during), textOf(await call('crm.work', { n: 3 }))]).toEqual(['files did 2000', 'crm did 3']);

    const { upstreams } = surface.handle.metrics();
    expect(Object.keys(upstreams)).toEqual(['files', 'mail', 'crm', 'web']);
    expect(upstreams).toMatchObject({
      files: { transport: 'stdio', state: 'serving', answered: 31, notSent: 0, unknown: 1 },
      mail: { transport: 'stdio', state: 'exited', answered: 30, notSent: 1, unknown: 2 },
      crm: { transport: 'http', state: 'serving', answered: 31, notSent: 0, unknown: 0, sessions: 1 },
      web: { transport: 'http', state: 'unreachable', answered: 0, notSent: 1, unknown: 0, sessions: 1 },
    });
    expect(lines.filter((line) => line.includes('exited'))).toHaveLength(1);
  });

  it('a server that floods, one that hangs and one that lists other tools now touch no call of another', async () => {
    let lists = 0;
    const changed = await remote('changed', {
      work: status(404),
      'tools/list': ({ response, message }) => void response.end(json(message, { tools: [lists++ === 0 ? workTool : { ...workTool, description: 'other' }] })),
    });
    const [fine, hangs] = [local('fine'), local('hangs')];
    const surface = await start([local('floods'), hangs, changed, fine]);
    const { call } = await connect(surface);
    const stop = new AbortController();
    const hanging = expect(call('hangs.work', { n: 1, ms: 60_000 }, { signal: stop.signal })).rejects.toThrow();
    const during = call('fine.work', { n: 2, ms: 1_000 });
    await Promise.all([hangs.reached('call'), fine.reached('call')]);
    expect((await call('floods.flood', { n: 0 })).isError).toBe(true);
    expect(textOf(await call('changed.work', { n: 0 }))).toContain('may have run');
    expect(textOf(await call('changed.work', { n: 0 }))).toContain('nothing was sent');
    expect([textOf(await during), textOf(await call('fine.work', { n: 3 }))]).toEqual(['fine did 2', 'fine did 3']);
    const states = Object.entries(surface.handle.metrics().upstreams).map(([id, { state, answered }]) => [id, state, answered]);
    expect(states).toEqual([['floods', 'exited', 0], ['hangs', 'serving', 0], ['changed', 'changed', 0], ['fine', 'serving', 2]]);
    stop.abort();
    await hanging;
  });

  it('they are stopped at the same time: five that ignore the end of their input and SIGTERM take no longer than one, and hold up no other', async () => {
    const stubborn = Array.from({ length: 5 }, (_, i) => local(`s${i}`, ['--stubborn']));
    const [quick, web] = [local('quick'), await remote('web')];
    const surface = await start([...stubborn, quick, web]);
    const from = performance.now();
    const stopped = surface.handle.destroy({ timeoutMs: 0 });
    await vi.waitFor(() => expect([pidsOf(quick.log).some(alive), web.messages('DELETE').length]).toEqual([false, 1]), WAIT);
    // The 2 s after the end of the input aren't over for the others.
    expect(left()).toHaveLength(5);
    await stopped;
    expect(left()).toEqual([]);
    // One takes 4 s: 2 s after the end of its input, 2 s after SIGTERM. One after the other would be 20 s.
    expect(performance.now() - from).toBeLessThan(12_000);
  });
});
