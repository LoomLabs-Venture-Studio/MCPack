/**
 * A tool server's tools carry its ID in front, `<id>.<name>` (21D, PR 1b; gateway design section 3: GW-N1 to N6).
 * GW-N1 walks a held call, approved and run, and a plan through the whole gate, over stdio and over HTTP: the full name in
 * every place MCPack writes or reads one, and the server's own at the server and in the manifest's pins.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { connectClientBackend } from '../src/backend.js';
import type { CallerEvidenceRecord } from '../src/contracts.js';
import { hasInvisible } from '../src/display.js';
import { buildIndex, tokenize } from '../src/index-builder.js';
import { createMCPackServer, manifestToolPins } from '../src/index.js';
import { MCPACK_EXIT, runMcpackCli } from '../src/journal/tool.js';
import { loadManifest } from '../src/manifest/manifest.js';
import type { ManifestToolEntry } from '../src/manifest/manifest.js';
import { pinsFromUpstream } from '../src/manifest/pins.js';
import { createProxyBackend, readUpstreams, startProxy } from '../src/proxy.js';
import type { ProxyUpstream } from '../src/proxy.js';
import { normaliseRulebook } from '../src/rulebook/validate.js';
import { createTestMemoryStateStore } from '../src/state/test-only.js';
import type { MCPackProxyConfig, MCPackServer, RoleConfig, ToolDefinition } from '../src/types.js';
import { HEALTHY_IO, enforceFixture } from './support/enforce.js';
import type { Fault } from './support/https-upstream.js';
import { startHttpsUpstream } from './support/https-upstream.js';
import { createStdioPair } from './support/line-transport.js';
import { separateApprover, separateApproverMapping } from './support/separate-approver.js';
import { certificates } from './support/upstream-http-kit.js';
import { memoryKeys } from './support/memory-keys.js';

const FIXTURE = fileURLToPath(new URL('./support/proxy-upstream.mjs', import.meta.url));
/** Spawned-process tests: generous, for slow CI runners. */
const SPAWN_TIMEOUT = 30_000;

const dir = mkdtempSync(join(tmpdir(), 'mcpack-names-'));
let files = 0;
const file = (text: string, suffix = ''): string => {
  const path = join(dir, `f${files++}${suffix}`);
  writeFileSync(path, text, { mode: 0o600 });
  return path;
};
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const textOf = (result: CallToolResult): string => (result.content[0] as { text: string }).text;
const object = (properties: object, required: string[] = []) => ({ type: 'object' as const, properties, required });
const named = (name: string): ToolDefinition => ({ name, inputSchema: object({}) }) as ToolDefinition;

interface ToolServer {
  /** Its entry in `config.upstreams`. */
  readonly entry: Record<string, unknown>;
  /** Its tools as a manifest pins them. */
  readonly pins: readonly ManifestToolEntry[];
  /** The names it was called by, in order. */
  called(): string[];
}

/** The stdio fixture under the ID `id`; its pins are what `mcpack manifest pins` makes. */
async function stdioServer(id: string, ...args: string[]): Promise<ToolServer> {
  const log = join(dir, `log-${files++}`);
  const entry = { id, transport: 'stdio', command: process.execPath, args: [FIXTURE, `--log=${log}`, ...args] };
  const made = await pinsFromUpstream({ upstream: id, command: entry.command, args: entry.args, env: [], timeoutMs: SPAWN_TIMEOUT });
  const events = () => readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as { event: string; name: string });
  return { entry, pins: made.status === 'ok' ? made.tools : [], called: () => events().filter(({ event }) => event === 'call').map(({ name }) => name) };
}

/** A remote server under the ID `id`. It wants the credential, as enforce mode's login test needs. */
async function httpServer(id: string, tools: readonly ToolDefinition[], faults: Record<string, Fault> = {}): Promise<ToolServer> {
  const send = (message: { id?: number }, result: unknown) => JSON.stringify({ jsonrpc: '2.0', id: message.id, result });
  const upstream = await startHttpsUpstream(certificates.good, {
    initialize: ({ response, answer, headers }) => void (headers.authorization === 'Bearer the-token' ? response.end(answer) : response.writeHead(401).end()),
    'tools/list': ({ response, message }) => void response.end(send(message, { tools })),
    ...faults,
  });
  cleanups.push(() => upstream.close());
  const entry = { id, transport: 'http', url: upstream.url, caFile: file(certificates.ca, '.pem'), secretHeaders: { Authorization: { scheme: 'Bearer', file: file('the-token') } } };
  // The test server keeps what it receives as latin1 text.
  const called = () => upstream.messages('tools/call').map((message) => Buffer.from((message.params as { name: string }).name, 'latin1').toString('utf8'));
  return { entry, pins: manifestToolPins(tools as never, id), called };
}

async function connect(surface: MCPackServer) {
  cleanups.push(() => surface.handle.destroy({ timeoutMs: 200 }));
  const pair = createStdioPair();
  const served = await surface.serveStdio({ input: pair.serverInput, output: pair.serverOutput });
  const client = new Client({ name: 'names', version: '1' });
  await client.connect(pair.client);
  cleanups.push(async () => (await client.close(), await served.close()));
  return async (name: string, args: object = {}) => (await client.callTool({ name, arguments: { ...args } })) as CallToolResult;
}

const ring = (id: string) => ({ active: { id, key: new Uint8Array(32).fill(id.charCodeAt(0)) }, retired: [] });
const KEYS = memoryKeys({ request: ring('r1'), requestState: ring('s1'), content: ring('c1'), webhook: ring('w1'), principal: ring('p1') });

const start = (server: ToolServer, config: object = { allowAll: true }, internal: Parameters<typeof startProxy>[1] = {}) =>
  startProxy({ ...config, upstreams: [server.entry] } as unknown as MCPackProxyConfig, internal);

// ─── GW-N1 ─────────────────────────────────────────────────────────────────────

/** The tools both servers list: one held and run, one whose answer is no valid result. */
const REFUND = { name: 'issue_refund', description: 'Refund an invoice', inputSchema: object({ invoice_id: { type: 'string' }, amount: { type: 'integer', minimum: 0 } }, ['invoice_id', 'amount']) };
const SERVERS = {
  stdio: () => stdioServer('files', '--invalid=env_report'),
  http: () =>
    httpServer('files', [REFUND, named('env_report')] as ToolDefinition[], {
      env_report: ({ response, message }) => void response.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text' }] } })),
    }),
};
/** A tool's name without its server's ID in front of it. */
const BARE = /(?<!files\.)\b(issue_refund|env_report)\b/;

describe('GW-N1: every place has the full name; the server and the pins have its own', () => {
  it.each(Object.entries(SERVERS))('%s: a plan, a held call approved and run, a failed call', { timeout: 60_000 }, async (_transport, make) => {
    const server = await make();
    const rule = (name: string): object =>
      name !== 'issue_refund'
        ? { needsPlan: false, sideEffects: 'none' }
        : { needsPlan: true, effect: 'refund', dataClasses: ['money'], measure: { arg: '/amount', unit: 'cents' }, hold: { approvalThreshold: 100, approverRole: 'finance' }, sideEffects: 'once' };
    const rulebook = {
      version: 1,
      planApproverRole: 'finance',
      tools: Object.fromEntries(server.pins.map(({ name }) => [`files.${name}`, rule(name)])),
      planCaps: { '*': { tools: { 'files.issue_refund': { calls: 5, measure: 10_000 } }, maxExpiresInSeconds: 3_600 } },
      rollingCaps: [{ id: 'refunds', tools: ['files.issue_refund'], windowSeconds: 86_400, calls: 50 }],
    };
    const manifest = file(JSON.stringify({ mcpackManifest: 1, deployment: { id: 'names', generation: 1 }, hooks: { riskEngine: '1' }, rulebook, tools: server.pins }));
    // The engine's own error leaves an operator line that names the tool.
    const engineSaw: unknown[] = [];
    const riskEngine = {
      name: 'e',
      version: '1',
      evaluateCall: ({ tool, plan }: { tool: object; plan?: object }) => (engineSaw.push(['call', tool, plan]), { outcome: 'allow', scores: {}, rulesFired: [] }),
      evaluatePlan: ({ request, caps }: { request: object; caps: object }) => (engineSaw.push(['plan', request, caps]), { outcome: 'allow', scores: {}, rulesFired: [] }),
      evaluateResponse: ({ tool, session }: { tool: { name: string }; session: object }) => {
        engineSaw.push(['response', tool, session]);
        throw new Error('broken');
      },
    };
    const store = createTestMemoryStateStore();
    const lines: string[] = [];
    const surface = await start(
      server,
      {
        roles: { agent: { tools: ['files.issue_refund', 'files.env_report'] }, finance: { tools: [] } },
        defaultRole: 'agent',
        roleMapping: separateApproverMapping('finance'),
        keys: KEYS,
        manifest: { file: manifest, hash: loadManifest(manifest).hash },
        riskEngine,
        enforce: enforceFixture(),
      },
      { enforceIo: HEALTHY_IO, store, evidenceIo: { log: (line) => void lines.push(line) } },
    );
    const call = await connect(surface);
    const approvals = surface.handle.approvals;

    // The agent: search, a plan, a call that is held, its approval, the answer; and a call through call_tool that fails.
    const found = textOf(await call('search_tools', { query: 'refund an invoice' }));
    const plan = textOf(await call('declare_intent', { goal: 'refund one invoice', tools: ['files.issue_refund'], limits: { 'files.issue_refund': { max_calls: 2, max_measure: 900 } } }));
    const { plan_handle } = JSON.parse(plan) as { plan_handle: string };
    const held = textOf(await call('files.issue_refund', { invoice_id: 'inv-1', amount: 500, plan_handle }));
    const { hold_id } = JSON.parse(held) as { hold_id: string };
    expect(server.called()).toEqual([]);
    const view = (await approvals.get(separateApprover(), hold_id))!;
    expect(await approvals.decide(separateApprover(), hold_id, { decision: 'approve', statementDigest: view.statementDigest })).toMatchObject({ ok: true });
    let answer = '';
    await vi.waitFor(async () => {
      answer = textOf(await call('files.issue_refund', { hold_id }));
      expect(answer).not.toContain('"hold_id"');
    }, { timeout: 20_000, interval: 50 });
    const failed = textOf(await call('call_tool', { name: 'files.env_report', arguments: {} }));
    // A plan above the rulebook's cap is held: what its approver signs.
    const large = JSON.parse(textOf(await call('declare_intent', { goal: 'refund many', tools: ['files.issue_refund'], limits: { 'files.issue_refund': { max_calls: 6, max_measure: 900 } } }))) as { hold_id: string };
    const planView = (await approvals.get(separateApprover(), large.hold_id))!;

    // The server was called by its own names, and nothing else was written there; so are its pins.
    expect(server.called()).toEqual(['issue_refund', 'env_report']);
    expect(server.pins.map(({ name, upstream }) => [name, upstream])).toContainEqual(['issue_refund', 'files']);
    expect(JSON.stringify(server.pins)).not.toContain('files.');

    // Place by place.
    expect((JSON.parse(found) as { tools: { name: string; schema: { name: string } }[] }).tools[0]).toMatchObject({ name: 'files.issue_refund', schema: { name: 'files.issue_refund' } });
    expect(answer).toMatch(/^(refunded inv-1 500|done)$/);
    expect(failed).toBe('Tool "files.env_report" failed: the tool returned an invalid result');
    expect(view.request).toMatchObject({ tool: 'files.issue_refund' });
    expect(view.requestDisplay).toContain('"tool":"files.issue_refund"');
    expect(view.statement).toMatchObject({ tool: 'files.issue_refund' });
    expect(planView.statement).toMatchObject({ planScope: { tools: ['files.issue_refund'] } });
    const stored = async <T>(prefix: string): Promise<T[]> => {
      const all: T[] = [];
      for await (const [, entry] of store.scan(prefix)) all.push(entry.value as T);
      return all;
    };
    const plans = await stored<{ tools: string[]; limits: object; used: object }>('plan/');
    expect(plans.map(({ tools, limits, used }) => [tools, Object.keys(limits), Object.keys(used)])).toEqual(Array(2).fill(Array(3).fill(['files.issue_refund'])));
    expect(await stored('session/')).toMatchObject([{ tools: ['files.env_report', 'files.issue_refund'], classes: ['money'] }]);
    const evidence = (await stored<CallerEvidenceRecord>('evidence/')).filter((each) => 'principalKey' in each);
    const phases = (tool: string) => evidence.filter((each) => each.tool === tool && each.upstream === 'files').map(({ phase }) => phase);
    expect(new Set(phases('files.issue_refund'))).toEqual(new Set(['held', 'approval', 'authorized', 'completed', 'denied']));
    expect(phases('files.env_report').sort()).toEqual(['authorized', 'completed']);
    expect(new Set(evidence.map(({ tool }) => tool))).toEqual(new Set(['files.issue_refund', 'files.env_report', 'declare_intent']));
    expect(engineSaw).toEqual(
      expect.arrayContaining([
        ['call', expect.objectContaining({ name: 'files.issue_refund' }), expect.objectContaining({ tools: ['files.issue_refund'] })],
        ['plan', expect.objectContaining({ tools: ['files.issue_refund'] }), expect.objectContaining({ 'files.issue_refund': expect.anything() })],
        ['response', expect.objectContaining({ name: 'files.env_report' }), expect.objectContaining({ tools: expect.arrayContaining(['files.issue_refund']) })],
      ]),
    );
    expect(lines.join('\n')).toContain('tool "files.');
    const analytics = surface.handle.getAnalytics();
    expect(JSON.stringify(analytics)).toContain('files.issue_refund');

    // And nowhere the server's own name.
    const everything = { found, plan, held, answer, failed, view, planView, engineSaw, lines, analytics, metrics: surface.handle.metrics(), stored: await stored('') };
    for (const [place, value] of Object.entries(everything)) expect(JSON.stringify(value), place).not.toMatch(BARE);
  });
});

// ─── GW-N2, GW-N5: one check for the names ─────────────────────────────────────

const ID = 'files';
const LONGEST_ID = 'i'.repeat(64);
const BAD: [string, string, string][] = [
  ['an empty name', '', 'must be a non-empty string, but it is an empty string'],
  ['one byte too many with the ID and the dot', 'n'.repeat(123), 'is longer than 128 bytes in UTF-8 with "files." in front, the most a tool name may be'],
  ['bytes, not characters', 'é'.repeat(62), 'is longer than 128 bytes in UTF-8 with "files." in front'],
  ['a "*"', 'mail.*', 'has a "*", which no tool name may hold'],
  ['a zero-width space', 're\u200bad', 'has an invisible, control or BiDi character'],
  ['a BiDi override', 'daer\u202e', 'has an invisible, control or BiDi character'],
  ['a control character', 're\u0007ad', 'has an invisible, control or BiDi character'],
  ['a no-break space', 're\u00a0ad', 'has an invisible, control or BiDi character'],
  ['a lone surrogate', 're\ud800ad', 'has a lone (unpaired) UTF-16 surrogate'],
  ['an Object.prototype member', 'constructor', 'is an Object.prototype member name'],
  ['__proto__', '__proto__', 'is an Object.prototype member name'],
];
const GOOD = ['n'.repeat(122), 'é'.repeat(61), 'files.read', 'search_tools', 'call_tool', 'declare_intent', 'mail.send', 'local', 're ad', 'пример', 'a/b:c'];

async function refusalOf(run: () => unknown): Promise<string> {
  try {
    await run();
  } catch (error: unknown) {
    return (error as Error).message;
  }
  return '';
}
async function cli(...argv: string[]) {
  let [stdout, stderr] = ['', ''];
  const code = await runMcpackCli(argv, { stdout: { write: (text: string) => (stdout += text) }, stderr: { write: (text: string) => (stderr += text) } });
  return { code, stdout, stderr };
}

describe('GW-N2 and GW-N5: startup, manifestToolPins and the command refuse and take the same names', () => {
  it.each(BAD)('%s is refused in each', { timeout: SPAWN_TIMEOUT }, async (_label, name, reason) => {
    const pins = await refusalOf(() => manifestToolPins([{ name: 'ok' }, { name }], ID));
    expect(pins).toContain(`MCPack: tools[1].name ${reason}`);
    const tail = pins.slice('MCPack: tools[1].name '.length);
    // The fixture lists five tools of its own first. The name goes to it as ASCII.
    const tool = `--tool=${JSON.stringify(name).replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)}`;
    const texts = [
      pins,
      await refusalOf(async () => start(await stdioServer(ID, tool))),
      await refusalOf(async () => start(await httpServerListing(name))),
      (await cli('manifest', 'pins', '--upstream', ID, '--', process.execPath, FIXTURE, tool)).stderr,
    ];
    expect(texts[1]).toBe(`MCPack: upstream "files": tools[5].name ${tail}`);
    expect(texts[2]).toBe(`MCPack: upstream "files": tools[1].name ${tail}`);
    expect(texts[3]).toBe(`mcpack: the upstream's tools can't be pinned: tools[5].name ${tail}\n`);
    for (const text of texts) expect(hasInvisible(text.trimEnd())).toBe(false);
  });

  /** A remote server that lists `ok` and `name`. */
  const httpServerListing = (name: string): Promise<ToolServer> => {
    const tools = [named('ok'), named(name)];
    return httpServer(ID, [], { 'tools/list': ({ response, message }) => void response.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { tools } })) });
  };

  it('names that collide with nothing once the ID is in front are served, called and pinned', { timeout: 60_000 }, async () => {
    expect(manifestToolPins(GOOD.map((name) => ({ name })), ID).map(({ name }) => name).sort()).toEqual([...GOOD].sort());
    const server = await httpServer(ID, GOOD.map(named));
    const call = await connect(await start(server));
    for (const name of GOOD) {
      expect(textOf(await call(`files.${name}`))).toBe('done');
      expect(textOf(await call('call_tool', { name: `files.${name}` }))).toBe('done');
    }
    expect(server.called()).toEqual(GOOD.flatMap((name) => [name, name]));
    // MCPack's own three stay its own.
    expect(textOf(await call('call_tool', { name: 'search_tools', arguments: { query: 'x' } }))).toBe('Unknown tool: search_tools');
  });

  it('the longest ID with the longest name that fits starts and is pinned; one byte more is refused by both', { timeout: 60_000 }, async () => {
    const [fits, over] = ['n'.repeat(63), 'n'.repeat(64)];
    const server = await stdioServer(LONGEST_ID, `--tool=${JSON.stringify(fits)}`);
    expect(server.pins.map(({ name }) => name)).toContain(fits);
    const call = await connect(await start(server));
    expect(Buffer.byteLength(`${LONGEST_ID}.${fits}`)).toBe(128);
    expect(textOf(await call(`${LONGEST_ID}.${fits}`))).toBe('called');
    expect(await refusalOf(() => manifestToolPins([{ name: over }], LONGEST_ID))).toContain('is longer than 128 bytes');
    expect(await refusalOf(async () => start(await stdioServer(LONGEST_ID, `--tool=${JSON.stringify(over)}`)))).toContain('tools[5].name is longer than 128 bytes');
  });

  describe('a pin written by hand that no gate can serve is refused by the reader: startup, manifest check and manifest hash', () => {
    const digest = `sha384:${'0'.repeat(96)}`;
    const written = (upstream: string, name: string): string =>
      file(JSON.stringify({ mcpackManifest: 1, deployment: { id: 'n', generation: 1 }, rulebook: null, tools: ['fine', name].map((each) => ({ name: each, upstream, inputSchema: digest, description: digest })) }));

    it.each([
      ['a kept ID', 'mcpack-x', 'read', 'my-mcpack', 'read'],
      ['constructor as the ID', 'constructor', 'read', 'constructors', 'read'],
      ['a "*"', ID, 'mail.*', ID, 'mail.x'],
      ['an invisible character', ID, 're\u200bad', ID, 're ad'],
      ['a name too long with its ID', ID, 'n'.repeat(123), ID, 'n'.repeat(122)],
      ['one of MCPack\'s three names under local', 'local', 'call_tool', ID, 'call_tool'],
      ['a "*" under wrap, however long', 'wrap', `${'n'.repeat(200)}*`, 'wrap', 'n'.repeat(201)],
    ])('%s', async (_label, upstream, name, goodUpstream, goodName) => {
      // manifestToolPins' own words, at the pin's place in the file.
      const [, member, reason] = /^MCPack: (?:tools\[1\]\.)?(upstream|name) (.*)\.$/s.exec(await refusalOf(() => manifestToolPins([{ name: 'fine' }, { name }], upstream)))!;
      const bad = written(upstream, name);
      const words = `manifest.tools[${member === 'upstream' ? 0 : 1}].${member} ${name.length > 200 ? 'has a "*", which no tool name may hold; rename the tool' : reason} (in the manifest file ${JSON.stringify(bad)}).`;
      expect(await refusalOf(() => loadManifest(bad))).toBe(`MCPack: ${words}`);
      for (const command of ['check', 'hash']) expect(await cli('manifest', command, bad)).toEqual({ code: MCPACK_EXIT.invalid, stdout: '', stderr: `mcpack: ${words}\n` });
      expect((await cli('manifest', 'check', written(goodUpstream, goodName))).code).toBe(MCPACK_EXIT.ok);
    });

    it('a name over 128 bytes under local is none: build mode serves it with the pin that its refusal printed', async () => {
      const tools = [{ ...named('n'.repeat(140)), handler: () => 'ok' }] as never;
      const sealed = (pins: object[]) => {
        const path = file(JSON.stringify({ mcpackManifest: 1, deployment: { id: 'n', generation: 1 }, rulebook: null, tools: pins }));
        return createMCPackServer({ name: 's', version: '1', allowAll: true, tools, manifest: { file: path, hash: loadManifest(path).hash } });
      };
      const drift = await refusalOf(() => sealed([]));
      await (await sealed([JSON.parse(drift.slice(drift.indexOf('entry: ') + 7)) as object])).handle.destroy();
    });
  });

  it('build and wrap mode keep their rules: MCPack\'s three names are refused, 128 bytes are the name alone', () => {
    for (const source of ['local', 'wrap']) {
      expect(manifestToolPins([{ name: 'n'.repeat(128) }], source)).toHaveLength(1);
      for (const name of ['search_tools', 'n'.repeat(129)]) expect(() => manifestToolPins([{ name }], source)).toThrow('MCPack: tools[0].name is ');
    }
  });
});

// ─── GW-N3, GW-N4 ──────────────────────────────────────────────────────────────

describe('GW-N3: a call by the name without the ID', () => {
  it.each(['stdio', 'http'] as const)('%s: is answered as any unknown tool, directly and through call_tool, and never sent', { timeout: SPAWN_TIMEOUT }, async (transport) => {
    const server = await SERVERS[transport]();
    const call = await connect(await start(server));
    for (const name of ['issue_refund', 'no_such_tool', 'other.issue_refund', 'files.files.issue_refund', '.issue_refund', 'files.']) {
      const unknown = { content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true };
      expect([await call(name), await call('call_tool', { name })]).toEqual([unknown, unknown]);
    }
    expect(server.called()).toEqual([]);
  });

  it('a role that lists it starts, and doesn\'t get the tool', { timeout: SPAWN_TIMEOUT }, async () => {
    const server = await stdioServer(ID);
    const call = await connect(await start(server, { roles: { agent: { tools: ['issue_refund', 'files.note'] } }, defaultRole: 'agent' }));
    for (const name of ['issue_refund', 'files.issue_refund']) expect(textOf(await call(name))).toBe(`Unknown tool: ${name}`);
    expect(textOf(await call('files.note'))).toBe('noted');
    expect(server.called()).toEqual(['note']);
  });
});

describe('GW-N4: a server cannot take a name that something else is granted or ruled by', () => {
  it('a tool called like another server\'s, like one of MCPack\'s or like one with the ID is only ever its own', { timeout: SPAWN_TIMEOUT }, async () => {
    const server = await httpServer(ID, ['mail.send', 'call_tool', 'files.read', 'read'].map(named));
    const roles: RoleConfig = { agent: { tools: ['mail.send', 'files.files.read'] } };
    const call = await connect(await start(server, { roles, defaultRole: 'agent' }));
    // What the role grants is `send` of a server called `mail`: this server's `mail.send` isn't that.
    for (const name of ['mail.send', 'files.mail.send', 'files.read', 'files.call_tool']) expect(textOf(await call(name))).toBe(`Unknown tool: ${name}`);
    expect(server.called()).toEqual([]);
    expect(textOf(await call('files.files.read'))).toBe('done');
    expect(server.called()).toEqual(['files.read']);
  });
});

// ─── GW-N6 ─────────────────────────────────────────────────────────────────────

describe('GW-N6: a server\'s names and pins say nothing about how many servers there are', () => {
  const digest = `sha384:${'0'.repeat(96)}`;
  const pin = (upstream: string, name: string) => ({ name, upstream, inputSchema: digest, description: digest });
  const check = (tools: object[], ruled: string[]) =>
    cli('manifest', 'check', file(JSON.stringify({ mcpackManifest: 1, deployment: { id: 'n', generation: 1 }, rulebook: { version: 1, planApproverRole: 'a', planCaps: {}, tools: Object.fromEntries(ruled.map((name) => [name, { needsPlan: false }])) }, tools })));

  it('manifest check: the full name follows from the pin alone, beside another server\'s and own tools\' pins', async () => {
    const one = [pin('files', 'read')];
    const all = [...one, pin('mail', 'read'), pin('local', 'note'), pin('wrap', 'echo')];
    expect((await check(one, ['files.read'])).code).toBe(MCPACK_EXIT.ok);
    expect((await check(all, ['files.read', 'mail.read', 'note', 'echo'])).code).toBe(MCPACK_EXIT.ok);
    const bare = await check(all, ['read']);
    expect(bare.code).toBe(MCPACK_EXIT.invalid);
    expect(bare.stderr).toContain('is a rule for "read", which is not a tool the manifest pins; write "files.read" or "mail.read": a tool server\'s tools carry its ID in front');
    for (const wrong of ['local.note', 'files.note', 'files.files.read']) expect((await check(all, [wrong])).stderr).toMatch(/not a tool the manifest pins \(in/);
  });
});

// ─── Help for the operator, and search ─────────────────────────────────────────

describe('a rulebook that has the name without the ID', () => {
  const rulebook = (extra: object, tools: object = { 'files.read': { needsPlan: true } }) => ({ version: 1, planApproverRole: 'a', planCaps: {}, tools, ...extra });
  const context = { tools: [named('files.read')], roles: { a: { inherits: [], tools: [] } } as RoleConfig, mode: 'watch' as const, keys: true, upstreams: ['files'] };
  const HINT = '; write "files.read": a tool server\'s tools carry its ID in front.';

  it.each([
    ['a rule', rulebook({}, { read: { needsPlan: false } }), 'is a rule for "read", which is not a tool this server serves'],
    ['a plan cap', rulebook({ planCaps: { '*': { tools: { read: { calls: 1 } }, maxExpiresInSeconds: 60 } } }), 'names "read", which has no entry in config.rulebook.tools'],
    ['a rolling cap', rulebook({ rollingCaps: [{ id: 'r', tools: ['read'], windowSeconds: 60, calls: 1 }] }), 'names "read", which has no entry in config.rulebook.tools'],
  ])('%s: the refusal says which name to write', (_label, given, text) => {
    expect(() => normaliseRulebook(given, context)).toThrow(text + HINT);
    // Nothing to suggest for a name that no tool has after the ID, nor in build mode, where a dot is only a dot.
    expect(() => normaliseRulebook(given, { ...context, tools: [named('files.write'), named('files.read')], upstreams: [] })).toThrow(`${text}.`);
  });

  it('startup gives it, from the manifest too', { timeout: SPAWN_TIMEOUT }, async () => {
    const server = await stdioServer(ID);
    const manifest = file(JSON.stringify({ mcpackManifest: 1, deployment: { id: 'n', generation: 1 }, rulebook: { version: 1, planApproverRole: 'agent', planCaps: {}, tools: { note: { needsPlan: false } } }, tools: server.pins }));
    const config = { roles: { agent: { tools: ['files.note'] } }, defaultRole: 'agent', keys: KEYS, manifest: { file: manifest, hash: loadManifest(manifest).hash } };
    expect(await refusalOf(() => start(server, config, { store: createTestMemoryStateStore() }))).toBe(
      'MCPack: manifest.rulebook.tools["note"] is a rule for "note", which is not a tool this server serves; write "files.note": a tool server\'s tools carry its ID in front.',
    );
  });
});

it('search splits a name at its dots too', () => {
  expect(tokenize('files.read_text-now')).toEqual(['files', 'read', 'text', 'now']);
  expect(buildIndex([named('files.readFile')])[0]!.keywords).toEqual(['files', 'read', 'file']);
});

it('build mode is unchanged: a name with a dot is the whole name, and MCPack puts nothing in front', async () => {
  const surface = await createMCPackServer({ name: 's', version: '1', allowAll: true, tools: [{ ...named('files.read'), handler: () => 'ok' } as never] });
  const call = await connect(surface);
  expect([textOf(await call('files.read')), textOf(await call('read'))]).toEqual(['ok', 'Unknown tool: read']);
});

it('the proxy backend has both lists: the full names to serve, the server\'s own to pin and compare', { timeout: SPAWN_TIMEOUT }, async () => {
  const { entry } = await stdioServer(ID, '--mode=dotted-name');
  const built = await createProxyBackend(readUpstreams([entry]) as ProxyUpstream);
  cleanups.push(() => built.backend.close!());
  const own = ['echo', 'env_report', 'die', 'issue_refund', 'note', 'files.read'];
  expect(built.listed.map(({ name }) => name)).toEqual(own);
  expect(built.toolDefinitions.map(({ name }) => name)).toEqual(own.map((name) => `files.${name}`));
});

it('the backend itself takes only full names, whatever calls it, and names the tool in full when a client lets an invalid result through', async () => {
  const sent: string[] = [];
  const client = {
    connect: async () => undefined,
    setNotificationHandler: () => undefined,
    request: async () => ({ tools: [named('read')] }),
    getServerVersion: () => undefined,
    callTool: async ({ name }: { name: string }) => (sent.push(name), { content: 'not a list' }),
    close: async () => undefined,
  };
  const { backend } = await connectClientBackend(client as never, {} as never, { upstream: ID, noTools: 'none', defaultServerInfo: { name: 'd', version: '0' } });
  const ctx = { signal: new AbortController().signal } as never;
  for (const name of ['read', 'other.read']) await expect(backend.call(name, {}, ctx)).rejects.toThrow(`MCPack: no tool "${name}" on this upstream.`);
  expect(sent).toEqual([]);
  expect(textOf(await backend.call('files.read', {}, ctx))).toBe('Tool "files.read" failed: the tool returned an invalid result');
  expect(sent).toEqual(['read']);
});
