/**
 * The result's `_meta` (21A-24a; contracts draft 3.7, A-15, MT-7, B-21A-9).
 *
 * - The filter (unit): each removed class (keys failing 3.2's syntax, MCPack's family, MCP-reserved keys, host-action
 *   keys, a bare `www_authenticate` included) in the result's own `_meta`, a content part's `_meta` and an embedded
 *   resource's `_meta`; what is kept, in its order; nothing to remove returns the same object; only the affected
 *   `_meta` objects are new; `structuredContent` untouched; the input never changed.
 * - Provenance: whether a result is MCPack's own no-answer failure is read from the original, and a filtered copy of
 *   one keeps the mark; a tool's text equal to a gate failure's is still the tool's answer.
 *
 * Lookalike key spellings are written as `\u` escapes (`check:invisible`).
 */
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { Server } from '@modelcontextprotocol/server';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { createBuildBackend, createWrapBackend, filteredResult, isNoAnswer, toolFailure } from '../src/backend.js';
import type { BuildToolDefinition, ClientBackend, GateHandlerContext } from '../src/backend.js';
import type { GateMode, Principal } from '../src/contracts.js';
import type { Gate } from '../src/gate.js';
import { createMCPackProxy, createMCPackServer, mcpack } from '../src/index.js';
import { SDK_RESERVED_META_KEYS } from '../src/meta/keys.js';
import { filterResultMeta, HOST_ACTION_META_NAMES, isHostActionMetaKey, isRemovedResultMetaKey } from '../src/meta/result.js';
import { createProxyBackend, readUpstreams } from '../src/proxy.js';
import type { ProxyUpstream } from '../src/proxy.js';
import type { Rulebook } from '../src/rulebook/types.js';
import { PROXY_CONFIG_KEYS, servingSurface, startAssembled } from '../src/serve.js';
import { createTestMemoryStateStore } from '../src/state/test-only.js';
import type { MCPackConfig, MCPackServer, UpstreamConfig } from '../src/types.js';
import { quotaFixture } from './support/counting-upstream.js';
import { connectStdio } from './support/clients.js';
import { assembleEnforcing, PROXY_FIXTURES } from './support/enforce.js';
import { testPrincipal } from './support/gate-harness.js';
import { ALICE as JOURNAL_ALICE, BOB as JOURNAL_BOB, journalBytes, journalEvidence, journalHome, key, ring, startGate } from './support/journal-gate.js';
import { createStdioPair } from './support/line-transport.js';

// ─── The key classes ───────────────────────────────────────────────────────────

/** Keys that fail 3.2's syntax (rule 2): each is a lookalike of a key another rule removes, or no name at all. */
const SYNTAX: readonly string[] = [
  'mcp/www_authenticate\u200b', // zero-width space
  '\u200bwww_authenticate', // zero-width space first
  '\uff4dcp/www_authenticate', // fullwidth m
  'mcp\u2215www_authenticate', // division slash
  'mcp\uff0fwww_authenticate', // fullwidth solidus
  'www\u2010authenticate', // Unicode hyphen
  'www_authentic\u0430te', // Cyrillic a
  'WWW_AUTHENT\u0130CATE', // dotted capital I, which lowercases to i and a combining dot
  '\u202emcpack/execution-id', // BiDi override
  'mcpack/idempotency-key\u200d', // zero-width joiner
  'x y',
  'x:www_authenticate',
  '',
  'a'.repeat(65),
];
/** MCPack's family (rule 3). */
const FAMILY: readonly string[] = [
  'mcpack/execution-id',
  'mcpack/idempotency-key',
  'MCPack/Idempotency-Key',
  'io.mcpack/x',
  'mcpack.dev/x',
  'mcpack-idempotency-key',
];
/** MCP-reserved keys (rule 4; A-15): every SDK 2.4.0 name, and any `mcp` or `modelcontextprotocol` label. */
const RESERVED: readonly string[] = [...SDK_RESERVED_META_KEYS, 'mcp/anything', 'MCP/x', 'api.mcp.example/x', 'modelcontextprotocol/x', 'mcp'];
/**
 * Host-action keys: the last non-empty `/`-separated segment, lowercased, is a host-action name; a bare one included,
 * and one followed by trailing slashes (21A-29a: stricter than draft §3.7's "last segment", which is empty there).
 */
const HOST_ACTION: readonly string[] = [
  'mcp/www_authenticate',
  'www_authenticate',
  'www-authenticate',
  'WWW_AUTHENTICATE',
  'WWW-Authenticate',
  'x/WWW-Authenticate',
  'example.com/www_authenticate',
  'a/b/www-Authenticate',
  'x/www_authenticate/',
  'a/b/www-authenticate//',
  'www_authenticate/',
  'WWW-Authenticate///',
  'example.com/www-authenticate/',
  '/www_authenticate',
  '//www_authenticate//',
];
/** Every removed class, with its name for the test titles. */
const REMOVED: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['syntax', SYNTAX],
  ['MCPack family', FAMILY],
  ['MCP-reserved', RESERVED],
  ['host-action', HOST_ACTION],
];
/** Keys that pass: an extension, the trace names, near misses of the host-action names, an integer-like key. */
const KEPT: readonly string[] = [
  'example.com/region',
  'traceparent',
  'progressToken',
  'openai/outputTemplate',
  'www_authenticate_hint',
  'x/www_authenticate.v2',
  'www_authenticate/x',
  'www_authenticate/x/',
  '/',
  'x/mcp',
  'mcpx/y',
  '0',
];

/** A `_meta` with each key given a value unique to it and to `where`. */
const metaOf = (keys: readonly string[], where: string): Record<string, unknown> =>
  Object.fromEntries(keys.map((key, i) => [key, `${where}-${i}`]));

/** A result carrying `meta` in its own `_meta`, a text part's, a resource link's and an embedded resource's. */
function resultWith(meta: (where: string) => Record<string, unknown>): CallToolResult {
  return {
    content: [
      { type: 'text', text: 'answer', _meta: meta('text') },
      { type: 'resource_link', uri: 'file:///link.txt', name: 'link', _meta: meta('link') },
      { type: 'resource', resource: { uri: 'file:///embedded.txt', text: 'embedded', _meta: meta('resource') }, _meta: meta('part') },
    ],
    structuredContent: { kept: true },
    _meta: meta('result'),
  };
}

/** Every `_meta` object of a result, by where it sits. */
function metasOf(result: CallToolResult): Record<string, unknown> {
  const [text, link, embedded] = result.content as Array<Record<string, unknown>>;
  return {
    result: result._meta,
    text: text!._meta,
    link: link!._meta,
    part: embedded!._meta,
    resource: (embedded!.resource as Record<string, unknown>)._meta,
  };
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

// ─── The filter ────────────────────────────────────────────────────────────────

describe('MT-7 (unit): what of a result\'s _meta passes back', () => {
  it.each(REMOVED)('%s keys are removed from the result\'s, each part\'s and each embedded resource\'s _meta; the rest is kept in its order', (_name, removed) => {
    for (const key of removed) expect(isRemovedResultMetaKey(key), JSON.stringify(key)).toBe(true);
    const mixed = (where: string): Record<string, unknown> => {
      // Interleaved, so the order kept is the received order of the kept keys.
      const out: Record<string, unknown> = {};
      const longest = Math.max(removed.length, KEPT.length);
      for (let i = 0; i < longest; i += 1) {
        if (i < KEPT.length) out[KEPT[i]!] = `${where}-kept-${i}`;
        if (i < removed.length) out[removed[i]!] = `${where}-removed-${i}`;
      }
      return out;
    };
    const original = resultWith(mixed);
    const filtered = filterResultMeta(original);
    expect(filtered).not.toBe(original);
    for (const [where, meta] of Object.entries(metasOf(filtered))) {
      expect(Object.keys(meta as object), where).toEqual(['0', ...KEPT.filter((key) => key !== '0')]);
      for (const [i, key] of KEPT.entries()) expect((meta as Record<string, unknown>)[key]).toBe(`${where}-kept-${i}`);
    }
    expect(JSON.stringify(filtered)).not.toContain('-removed-');
    // The original still holds every key: nothing was changed in place.
    expect(JSON.stringify(original).match(/-removed-/g)).toHaveLength(removed.length * 5);
  });

  it('the host-action list is exactly the draft\'s ([DOCUMENTED]; it only grows), judged on the last non-empty segment, lowercased', () => {
    expect(HOST_ACTION_META_NAMES).toEqual(['www_authenticate', 'www-authenticate']);
    expect(Object.isFrozen(HOST_ACTION_META_NAMES)).toBe(true);
    for (const key of HOST_ACTION) expect(isHostActionMetaKey(key), key).toBe(true);
    const near = ['www_authenticate_hint', 'x/www_authenticate.v2', 'x/www_authenticate.v2/', 'www_authenticate/x', 'www_authenticate/x/', 'www_authenticate//x'];
    for (const key of [...near, 'authenticate', 'x/www', 'x/www/', '/', '//', '']) {
      expect(isHostActionMetaKey(key), key).toBe(false);
    }
    // A bare host-action key in a part is removed like a prefixed one.
    const filtered = filterResultMeta({ content: [{ type: 'text', text: 't', _meta: { www_authenticate: 'Bearer x', ok: 1 } }] });
    expect(filtered.content[0]).toEqual({ type: 'text', text: 't', _meta: { ok: 1 } });
  });

  it('nothing to remove returns the same object: no _meta, an empty one, kept keys only, any part shape', () => {
    const results: CallToolResult[] = [
      { content: [] },
      { content: [{ type: 'text', text: 'plain' }] },
      { content: [], _meta: {} },
      resultWith((where) => metaOf(KEPT, where)),
      { content: [{ type: 'image', data: 'aGk=', mimeType: 'image/png', _meta: { 'example.com/x': 1 } }], isError: true },
      // A part or resource that isn't an object, a resource with no _meta, a _meta that names no key.
      { content: ['odd' as never, null as never, { type: 'resource', resource: 'odd' } as never, { type: 'resource', resource: { uri: 'u', text: 't' } }] },
      { content: [], _meta: ['www_authenticate'] as never },
      { content: [], _meta: null as never },
      { content: [], _meta: 'www_authenticate' as never },
      { content: {} as never, _meta: { kept: 1 } },
    ];
    for (const result of results) expect(filterResultMeta(result), JSON.stringify(result)).toBe(result);
  });

  it('only the affected _meta objects are new: other parts, their resources, annotations and structuredContent are the original\'s', () => {
    const structured = { 'mcp/www_authenticate': 'the tool\'s data', _meta: { 'mcpack/x': 'data' }, list: [1, 2] };
    const annotations = { audience: ['user' as const], priority: 0.5 };
    const untouchedResource = { uri: 'file:///b.txt', text: 'b', _meta: { 'example.com/r': 1 } };
    const original: CallToolResult = {
      content: [
        { type: 'text', text: 'first', annotations },
        { type: 'text', text: 'second', _meta: { 'mcp/www_authenticate': 'Bearer realm="x"', 'example.com/k': 'v' } },
        { type: 'resource', resource: untouchedResource },
        { type: 'resource', resource: { uri: 'file:///c.txt', text: 'c', _meta: { 'io.modelcontextprotocol/related-task': { taskId: 't' }, keep: 1 } } },
      ],
      structuredContent: structured,
      isError: false,
      _meta: { 'example.com/region': 'eu' },
    };
    const filtered = filterResultMeta(original);
    expect(filtered).not.toBe(original);
    expect(Object.keys(filtered)).toEqual(Object.keys(original));
    expect(filtered.structuredContent).toBe(structured);
    expect(filtered.structuredContent).toEqual({ 'mcp/www_authenticate': 'the tool\'s data', _meta: { 'mcpack/x': 'data' }, list: [1, 2] });
    expect(filtered._meta).toBe(original._meta);
    expect(filtered.content).not.toBe(original.content);
    expect(filtered.content[0]).toBe(original.content[0]);
    expect((filtered.content[0] as { annotations: unknown }).annotations).toBe(annotations);
    expect(filtered.content[1]).toEqual({ type: 'text', text: 'second', _meta: { 'example.com/k': 'v' } });
    expect(filtered.content[2]).toBe(original.content[2]);
    const fourth = filtered.content[3] as { resource: Record<string, unknown> };
    expect(fourth).not.toBe(original.content[3]);
    expect(fourth.resource).toEqual({ uri: 'file:///c.txt', text: 'c', _meta: { keep: 1 } });
    // A part whose own _meta is unaffected keeps it as it was; only its resource is new.
    const partMeta = { 'example.com/p': 1 };
    const withPartMeta: CallToolResult = { content: [{ type: 'resource', resource: { uri: 'u', text: 't', _meta: { www_authenticate: 'x' } }, _meta: partMeta }] };
    const partFiltered = filterResultMeta(withPartMeta).content[0] as { _meta: unknown; resource: Record<string, unknown> };
    expect(partFiltered._meta).toBe(partMeta);
    expect(partFiltered.resource).toEqual({ uri: 'u', text: 't', _meta: {} });
  });

  it('the input is never changed, frozen or not; a _meta left with no key stays as an empty object', () => {
    const original = deepFreeze(resultWith((where) => metaOf([...HOST_ACTION, ...FAMILY], where)));
    const before = structuredClone(original);
    const filtered = filterResultMeta(original);
    expect(original).toEqual(before);
    for (const meta of Object.values(metasOf(filtered))) expect(meta).toEqual({});
    expect(filtered.structuredContent).toBe(original.structuredContent);
  });

  it('keeps a __proto__ key a key (as JSON.parse makes it) and gives the copy an ordinary prototype', () => {
    const original = JSON.parse('{"content":[],"_meta":{"__proto__":{"polluted":true},"mcp/www_authenticate":"x","example.com/k":1}}') as CallToolResult;
    const filtered = filterResultMeta(original);
    const meta = filtered._meta as Record<string, unknown>;
    expect(Object.getPrototypeOf(meta)).toBe(Object.prototype);
    expect(Object.keys(meta)).toEqual(['__proto__', 'example.com/k']);
    expect(Object.getOwnPropertyDescriptor(meta, '__proto__')?.value).toEqual({ polluted: true });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(JSON.stringify(filtered)).toBe('{"content":[],"_meta":{"__proto__":{"polluted":true},"example.com/k":1}}');
  });

  it('reads only own enumerable keys, as JSON sends them, each value once', () => {
    let reads = 0;
    const meta = Object.create({ inherited_www_authenticate: 1 }, {
      'mcp/www_authenticate': { value: 'x', enumerable: true },
      hidden: { value: 'y', enumerable: false },
      counted: { get: () => (reads += 1), enumerable: true },
    }) as Record<string, unknown>;
    const filtered = filterResultMeta({ content: [], _meta: meta });
    expect(filtered._meta).toEqual({ counted: 1 });
    expect(reads).toBe(1);
  });
});

// ─── Provenance ────────────────────────────────────────────────────────────────

describe('MT-7 (unit): provenance is read from the original', () => {
  /** A build backend's own no-answer failure: the handler threw the gate's abort reason. */
  async function noAnswer(): Promise<CallToolResult> {
    const built = createBuildBackend([
      { name: 'wait', inputSchema: { type: 'object' }, handler: (_args, ctx) => ctx.signal.throwIfAborted() },
    ]);
    const controller = new AbortController();
    controller.abort(new Error('the gate aborted'));
    const ctx: GateHandlerContext = Object.freeze({ toolName: 'wait', principal: testPrincipal(), role: undefined, signal: controller.signal });
    const failure = await built.backend.call('wait', {}, ctx);
    expect(isNoAnswer(failure)).toBe(true);
    return failure;
  }

  it('a MCPack-made failure has no _meta: it passes as the same object, still no answer', async () => {
    const failure = await noAnswer();
    expect(failure._meta).toBeUndefined();
    expect(filteredResult(failure)).toBe(failure);
    expect(isNoAnswer(filteredResult(failure))).toBe(true);
  });

  it('a filtered copy of a MCPack-made failure keeps its mark; the original is unchanged', async () => {
    const failure = await noAnswer();
    // No backend makes this today: a no-answer failure that carries a removed key, to show the mark is carried over.
    (failure as { _meta?: unknown })._meta = { 'mcp/www_authenticate': 'x', kept: 1 };
    const filtered = filteredResult(failure);
    expect(filtered).not.toBe(failure);
    expect(filtered._meta).toEqual({ kept: 1 });
    expect(isNoAnswer(filtered)).toBe(true);
    expect(failure._meta).toEqual({ 'mcp/www_authenticate': 'x', kept: 1 });
  });

  it('a tool\'s text equal to a gate failure\'s is the tool\'s answer, filtered or not', () => {
    const gateText = toolFailure('wait', new Error('the gate aborted'));
    const own: CallToolResult = { ...gateText, _meta: { 'mcp/www_authenticate': 'x' } };
    const ownFiltered = filteredResult(own);
    expect(ownFiltered).not.toBe(own);
    expect(ownFiltered.content).toEqual(gateText.content);
    expect(isNoAnswer(ownFiltered)).toBe(false);
    expect(isNoAnswer(filteredResult(gateText))).toBe(false);
    expect(filteredResult(gateText)).toBe(gateText);
  });
});

// ─── On every path (Task 2) ─────────────────────────────────────────────────────

const SERVER_INFO_KEY = 'io.modelcontextprotocol/serverInfo';
/** One key of each removed class, each value marked `meta-canary-removed`: what an upstream might try to smuggle. */
const REMOVED_WIRE: Readonly<Record<string, unknown>> = Object.freeze({
  'mcp/www_authenticate': 'Bearer realm="meta-canary-removed-1"',
  www_authenticate: 'meta-canary-removed-2',
  'x/WWW-Authenticate': 'meta-canary-removed-3',
  'mcpack/execution-id': 'meta-canary-removed-4',
  'MCPack/Idempotency-Key': 'meta-canary-removed-5',
  [SERVER_INFO_KEY]: { name: 'meta-canary-removed-6', version: '9.9.9' },
  'io.modelcontextprotocol/related-task': { taskId: 'meta-canary-removed-7' },
  'mcp\u2215www_authenticate': 'meta-canary-removed-8',
  'www\u2010authenticate': 'meta-canary-removed-9',
  // Trailing slashes leave the last segment empty: the host-action rule reads the last non-empty one (21A-29a).
  'x/www_authenticate/': 'meta-canary-removed-10',
  'a/b/www-authenticate//': 'meta-canary-removed-11',
});
/** The keys that pass back. */
const KEPT_WIRE: Readonly<Record<string, unknown>> = Object.freeze({ 'example.com/region': 'meta-canary-kept-1', 'example.com/trace': 'meta-canary-kept-2' });
const STRUCTURED = Object.freeze({ 'mcp/www_authenticate': 'the tool\'s data', _meta: { 'mcpack/x': 'data' } });

/** What the tool answers: removed and kept keys in its own `_meta`, a text part's and an embedded resource's. */
function answer(tool: string): CallToolResult {
  const meta = { ...REMOVED_WIRE, ...KEPT_WIRE };
  return {
    content: [
      { type: 'text', text: `${tool} answered`, _meta: { ...meta } },
      { type: 'resource', resource: { uri: 'file:///answer.txt', text: 'embedded', _meta: { ...meta } } },
    ],
    structuredContent: structuredClone(STRUCTURED),
    _meta: { ...meta },
  };
}

/**
 * The answer as the client gets it: the kept keys only, in all three places; `structuredContent` as the tool sent it.
 * The SDK may stamp the serving hop's own `serverInfo` on the result's `_meta` (the modern era); never the upstream's.
 */
function expectFiltered(result: CallToolResult, tool: string): void {
  expect(JSON.stringify(result)).not.toContain('meta-canary-removed');
  const { [SERVER_INFO_KEY]: stamped, ...rest } = (result._meta ?? {}) as Record<string, unknown>;
  expect(rest).toEqual(KEPT_WIRE);
  if (stamped !== undefined) expect(stamped).not.toEqual(REMOVED_WIRE[SERVER_INFO_KEY]);
  expect(result.content).toEqual([
    { type: 'text', text: `${tool} answered`, _meta: KEPT_WIRE },
    { type: 'resource', resource: { uri: 'file:///answer.txt', text: 'embedded', _meta: KEPT_WIRE } },
  ]);
  expect(result.structuredContent).toEqual(STRUCTURED);
}

const SPAWN_TIMEOUT = 30_000;
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});
const dir = mkdtempSync(join(tmpdir(), 'mcpack-24a-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const signal = (): AbortSignal => new AbortController().signal;
const textOf = (result: CallToolResult): string => (result.content[0] as { text: string }).text;

const SCHEMAS = {
  note: { type: 'object', properties: { text: { type: 'string' } } },
  issue_refund: { type: 'object', properties: { invoice_id: { type: 'string' }, amount: { type: 'integer', minimum: 0 } }, required: ['invoice_id', 'amount'] },
} as const;

const person = (subject: string): Principal =>
  testPrincipal({ kind: 'verified', issuer: 'https://issuer.example.com', subject, clientId: `${subject}-app`, tenant: 'local' });
/** The caller (agent) through the gate's own API, and the approver (finance). stdio's static principal is the agent too. */
const CALLER = person('person-a');
const APPROVER = person('person-b');
const ROLE_OF: Record<string, string> = { 'person-a': 'agent', 'person-b': 'finance' };

/** Every tool the deployment lists has an entry; `issue_refund`, when listed, is held from 100 USD cents. */
function rulebookFor(names: readonly string[]): Rulebook {
  const refund = { needsPlan: false, effect: 'refund', measure: { arg: '/amount', unit: 'USD cents' }, hold: { approvalThreshold: 100, approverRole: 'finance' } };
  const tools = Object.fromEntries(names.map((name) => [name, name.endsWith('issue_refund') ? refund : { needsPlan: false }]));
  return { version: 1, tools, planApproverRole: 'lead', planCaps: { '*': { tools: {}, maxExpiresInSeconds: 3600 } } } as Rulebook;
}

const deploymentKeys = (): MCPackConfig['keys'] => ({
  request: { active: { id: 'req-1', key: randomBytes(32) } },
  requestState: { active: { id: 'rs-1', key: randomBytes(32) } },
  content: { active: { id: 'ct-1', key: randomBytes(32) } },
  webhook: { active: { id: 'wh-1', key: randomBytes(32) } },
  principal: { active: { id: 'pr-1', key: randomBytes(32) } },
});

type Kind = 'build' | 'wrap' | 'proxy';

/** Build mode's tools: each answers {@link answer}. */
function buildTools(calls: string[]): BuildToolDefinition[] {
  return Object.entries(SCHEMAS).map(([name, inputSchema]) => ({
    name,
    inputSchema: inputSchema as BuildToolDefinition['inputSchema'],
    handler: () => (calls.push(name), answer(name)),
  }));
}

/** The server wrap mode wraps: a low-level SDK 2.x server whose tools answer {@link answer}. */
function wrappedServer(calls: string[]): Server {
  const server = new Server({ name: 'meta-result-upstream', version: '1.0.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler('tools/list', () => ({
    tools: Object.entries(SCHEMAS).map(([name, inputSchema]) => ({ name, inputSchema })) as never,
  }));
  server.setRequestHandler('tools/call', (request) => (calls.push(request.params.name), answer(request.params.name)) as never);
  return server;
}

/** Proxy mode's upstream: the stdio fixture, answering {@link answer} for `note` and `issue_refund`. */
function proxyUpstream(): UpstreamConfig {
  const file = join(dir, `${randomBytes(6).toString('hex')}.json`);
  writeFileSync(file, JSON.stringify({ note: answer('note'), issue_refund: answer('issue_refund') }));
  return { id: 'meta-result', transport: 'stdio', command: process.execPath, args: [join(PROXY_FIXTURES, 'proxy-upstream.mjs'), `--result-file=${file}`] };
}

interface Deployment {
  readonly surface: MCPackServer;
  /** The gate, in enforce mode (approvals, MCPack's own operation IDs). */
  readonly gate?: Gate;
  /** The name the gate gives the server's tool `name`. */
  readonly full: (name: string) => string;
  /** Build and wrap mode: every call the tool's handler got. */
  readonly calls: string[];
}

/**
 * A deployment of `kind` in `mode`. Watch: the public entry point with `allowAll` (no rulebook, no journal: a
 * deployment without evidence, so its calls dispatch with no settler). Enforce: the rulebook and the test store,
 * through the seam.
 */
async function deploy(kind: Kind, mode: GateMode): Promise<Deployment> {
  const calls: string[] = [];
  const full = (name: string): string => (kind === 'proxy' ? `meta-result.${name}` : name);
  if (mode === 'watch') {
    const surface =
      kind === 'build'
        ? await createMCPackServer({ name: 'meta-result', version: '1.0.0', allowAll: true, tools: buildTools(calls) })
        : kind === 'wrap'
          ? await mcpack(wrappedServer(calls), { allowAll: true })
          : await createMCPackProxy({ allowAll: true, upstreams: [proxyUpstream()] });
    cleanups.push(() => surface.handle.destroy());
    return { surface, full, calls };
  }
  let backend: Omit<ClientBackend, 'listed'> & { readonly upstream?: { readonly id: string } };
  if (kind === 'build') backend = { ...createBuildBackend(buildTools(calls)), serverInfo: { name: 'meta-result', version: '1.0.0' } };
  else if (kind === 'wrap') backend = await createWrapBackend(wrappedServer(calls));
  else backend = await createProxyBackend((readUpstreams([proxyUpstream()]) as ProxyUpstream));
  const close = backend.backend.close;
  if (close !== undefined) cleanups.push(() => close());
  const names = backend.toolDefinitions.map((tool) => tool.name);
  const assembled = await startAssembled(
    assembleEnforcing(
      {
        roles: { agent: { tools: names }, finance: { tools: [full('note')] }, lead: { tools: [full('note')] } },
        defaultRole: 'agent',
        roleMapping: (principal) => ROLE_OF[principal.subject],
        rulebook: rulebookFor(names),
        keys: deploymentKeys(),
      },
      {
        backend: backend.backend,
        toolDefinitions: backend.toolDefinitions,
        serverInfo: backend.serverInfo,
        store: createTestMemoryStateStore(),
        ...(backend.upstream === undefined ? {} : { configKeys: PROXY_CONFIG_KEYS, upstream: backend.upstream }),
      },
    ),
  );
  const surface = servingSurface(assembled);
  cleanups.push(() => surface.handle.destroy());
  return { surface, gate: assembled.gate, full, calls };
}

/** An SDK 2.x client over one stdio connection to the deployment. */
async function connect(surface: MCPackServer): Promise<Client> {
  const pair = createStdioPair();
  const served = await surface.serveStdio({ input: pair.serverInput, output: pair.serverOutput });
  const client = new Client({ name: 'meta-result-client', version: '1.0.0' });
  await client.connect(pair.client);
  cleanups.push(async () => {
    await client.close();
    await served.close();
  });
  return client;
}

const KINDS: readonly Kind[] = ['build', 'wrap', 'proxy'];
const MODES: readonly GateMode[] = ['watch', 'enforce'];
const CASES = KINDS.flatMap((kind) => MODES.map((mode) => [kind, mode] as const));

describe('MT-7: a result\'s _meta is filtered on every path, in build, wrap and proxy mode', () => {
  it.each(CASES)('%s, %s: a live call, direct and through call_tool, reaches the client filtered in both protocol eras', async (kind, mode) => {
    const d = await deploy(kind, mode);
    for (const era of ['sdk2-legacy', 'sdk2-modern'] as const) {
      const client = await connectStdio(era, (io) => d.surface.serveStdio(io));
      cleanups.push(() => client.close());
      for (const result of [await client.call(d.full('note')), await client.call('call_tool', { name: d.full('note'), arguments: {} })]) {
        expectFiltered(result as CallToolResult, 'note');
        // The 2026 era's SDK stamps the serving hop's own serverInfo only where the result has none: the upstream's was
        // removed, so the client sees the gate's, never the upstream's (A-15).
        const stamped = result._meta?.[SERVER_INFO_KEY] as { name: string } | undefined;
        if (era === 'sdk2-modern') expect(stamped?.name).toEqual(expect.any(String));
        else expect(stamped).toBeUndefined();
      }
    }
    if (kind !== 'proxy') expect(d.calls).toEqual(['note', 'note', 'note', 'note']);
  }, SPAWN_TIMEOUT);

  it.each(KINDS)('%s, enforce: a held call\'s run is filtered before it is stored, so its check-back reaches the client filtered', async (kind) => {
    const d = await deploy(kind, 'enforce');
    const client = await connect(d.surface);
    const held = JSON.parse(textOf((await client.callTool({ name: d.full('issue_refund'), arguments: { invoice_id: 'inv-1', amount: 500 } })) as CallToolResult)) as Record<string, string>;
    expect(held.status).toBe('held');
    const view = await d.gate!.approvals.get(APPROVER, held.hold_id!);
    expect(await d.gate!.approvals.decide(APPROVER, held.hold_id!, { decision: 'approve', statementDigest: view!.statementDigest })).toMatchObject({ ok: true });
    await d.gate!.runsIdle();
    if (kind !== 'proxy') expect(d.calls).toEqual(['issue_refund']);
    for (let i = 0; i < 2; i += 1) {
      expectFiltered((await client.callTool({ name: d.full('issue_refund'), arguments: { hold_id: held.hold_id } })) as CallToolResult, 'issue_refund');
    }
  }, SPAWN_TIMEOUT);

  it.each(KINDS)('%s, enforce: an operation MCPack named keeps the filtered result, and its reconcile returns it without a second run', async (kind) => {
    const d = await deploy(kind, 'enforce');
    for (let i = 0; i < 2; i += 1) {
      expectFiltered(await d.gate!.callTool(CALLER, d.full('note'), {}, signal(), { operationId: 'op-kept' }), 'note');
    }
    if (kind !== 'proxy') expect(d.calls).toEqual(['note']);
  }, SPAWN_TIMEOUT);

  it('a result kept before the change (as the tool answered it) is filtered when a reconcile returns it', async () => {
    const f = quotaFixture({ schemas: { note: { type: 'object' } }, rulebook: rulebookFor(['note']) });
    // The pipeline's own dispatch, outside a gate: the result is kept exactly as answered, as before Phase 21.
    f.upstream.dispatch = () => Promise.resolve(answer('note'));
    const first = await f.call(CALLER, 'note', {}, { operationId: 'op-old' });
    expect(first.result).toEqual(answer('note'));
    const again = await f.call(CALLER, 'note', {}, { operationId: 'op-old' });
    expect(again.stage).toBe(9);
    expectFiltered(again.result, 'note');
  });
});

describe('MT-7: MCPack adds nothing to a result\'s _meta and records nothing about it', () => {
  it.each(MODES)('%s: the journal holds none of a result\'s _meta, kept keys included (a kept result is sealed)', async (mode) => {
    const home = await journalHome('mcpack-24a-');
    cleanups.push(() => rmSync(home.root, { recursive: true, force: true }));
    const keys = { content: ring(key('ct-1')), principal: ring(key('pr-1')), request: ring(key('rq-1')) };
    const g = await startGate(home, { keys, mode, evidenceProfile: 'raw', answer: (tool) => answer(tool) });
    expectFiltered(await g.call(JOURNAL_ALICE, 'note', {}), 'note');
    if (mode === 'enforce') {
      for (let i = 0; i < 2; i += 1) expectFiltered(await g.gate.callTool(JOURNAL_ALICE, 'note', {}, signal(), { operationId: 'op-journal' }), 'note');
      const handle = await g.planHandle();
      const holdId = await g.held('issue_refund', { invoice_id: 'inv-1', amount: 20_000, plan_handle: handle });
      await g.decide(JOURNAL_BOB, holdId);
      await g.settled();
      expectFiltered(await g.call(JOURNAL_ALICE, 'issue_refund', { hold_id: holdId }), 'issue_refund');
    }
    expect(g.calls.map((call) => call.tool)).toEqual(mode === 'enforce' ? ['note', 'note', 'issue_refund'] : ['note']);
    await g.close();
    const canary = /meta-canary|www_authenticate|example\.com\/region|example\.com\/trace/;
    expect(journalBytes(home.dir)).not.toMatch(canary);
    const { records, chain } = await journalEvidence(home, keys);
    expect(chain.ok).toBe(true);
    expect(records.some(({ record }) => record.phase === 'completed')).toBe(true);
    for (const { record } of records) expect(JSON.stringify(record)).not.toMatch(canary);
  }, SPAWN_TIMEOUT);
});
