import { describe, it, expect, afterEach, vi } from 'vitest';
import type { AddressInfo } from 'node:net';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { Server } from '@modelcontextprotocol/server';
import { serveStdio as sdkServeStdio } from '@modelcontextprotocol/server/stdio';
import type { Principal } from '../src/contracts.js';
import type { Gate } from '../src/gate.js';
import { MCPackStdioTransport } from '../src/transport/stdio.js';
import { Client as Sdk1Client } from '@modelcontextprotocol/sdk/client/index.js';
import { createOidcVerifier } from '../packages/mcpack-oidc/src/index.js';
import { createBuildBackend } from '../src/backend.js';
import { CONFIG_MODE_REFUSAL } from '../src/enforce/config.js';
import type { BuildToolDefinition, GateHandlerContext, ToolBackend } from '../src/backend.js';
import type { StaticPrincipalConfig } from '../src/identity/config.js';
import { createMCPackServer } from '../src/build.js';
import { BUILD_CONFIG_KEYS, PROXY_CONFIG_KEYS, WRAP_CONFIG_KEYS, assemble, servingSurface } from '../src/serve.js';
import type { ServingSurface } from '../src/serve.js';
import type { MCPackConfig, ToolDefinition } from '../src/types.js';
import { deepContains } from './support/canary.js';
import { AUDIENCE_MCP, startIssuerServer } from './support/identity-kit.js';
import type { IssuerServer } from './support/identity-kit.js';
import { createStdioPair } from './support/line-transport.js';
import { TOO_LARGE_BODY } from '../src/transport/ingress.js';

// ─── Fixture ───────────────────────────────────────────────────────────────────

interface Seen {
  readonly tool: string;
  readonly args: Record<string, unknown>;
  readonly ctx: GateHandlerContext;
}

const SERVER_INFO = { name: 'serve-test', version: '1.0.0' };

const ROLES: MCPackConfig['roles'] = {
  reader: { tools: ['list_payments'] },
  admin: { tools: '*' },
};

const STATIC: StaticPrincipalConfig = {
  issuer: 'static',
  subject: 'operator',
  tenant: 'local',
  userKey: JSON.stringify(['static', 'operator']),
  role: 'admin',
};

function makeTools(seen: Seen[]): BuildToolDefinition[] {
  const tool = (name: string, description: string): BuildToolDefinition => ({
    name,
    description,
    inputSchema: { type: 'object', properties: {} },
    handler: (args, ctx) => {
      seen.push({ tool: name, args, ctx });
      return `ran ${name}`;
    },
  });
  return [
    tool('list_payments', 'List all payments for a customer'),
    tool('create_customer', 'Create a new customer record'),
    tool('delete_account', 'Delete a user account permanently'),
  ];
}

const cleanups: Array<() => Promise<unknown> | unknown> = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

/** Assemble and serve build-mode tools; the surface is destroyed after the test. */
function build(config: MCPackConfig = { roles: ROLES, defaultRole: 'reader' }, tools?: BuildToolDefinition[]) {
  const seen: Seen[] = [];
  const { backend, toolDefinitions } = createBuildBackend(tools ?? makeTools(seen));
  const surface = servingSurface(assemble(config, { backend, toolDefinitions, serverInfo: SERVER_INFO }));
  cleanups.push(() => surface.handle.destroy());
  return { surface, seen };
}

/** `assemble` with raw definitions and a backend that must never be called. */
function assembleRaw(config: MCPackConfig, toolDefinitions: readonly ToolDefinition[]) {
  const backend: ToolBackend = { call: async () => { throw new Error('not called'); } };
  return assemble(config, { backend, toolDefinitions, serverInfo: SERVER_INFO });
}

function embeddingSpy() {
  return vi.fn(async (texts: string[]) => texts.map(() => [1, 0]));
}

type ClientKind = 'sdk2-pinned' | 'sdk2-default' | 'sdk1';

interface StdioSession {
  readonly served: { close(): Promise<void> };
  readonly pair: ReturnType<typeof createStdioPair>;
  listToolNames(): Promise<string[]>;
  call(name: string, args?: Record<string, unknown>): Promise<{ content: Array<{ type: string; text?: string }>; isError?: boolean }>;
  search(args: Record<string, unknown>): Promise<{ tools: Array<{ name: string; loaded?: boolean; schema?: object }>; session_handle?: string; total_available: number }>;
  negotiated(): string | undefined;
  close(): Promise<void>;
}

/** Serve one stdio connection of `surface` to a client of `kind`, in process. */
async function connectStdio(surface: ServingSurface, kind: ClientKind): Promise<StdioSession> {
  const pair = createStdioPair();
  const served = await surface.serveStdio({ input: pair.serverInput, output: pair.serverOutput });
  let closed = false;
  type Caller = { callTool(params: { name: string; arguments: Record<string, unknown> }): Promise<unknown>; listTools(): Promise<{ tools: Array<{ name: string }> }>; close(): Promise<void> };
  let client: Caller;
  let negotiated: () => string | undefined = () => undefined;
  if (kind === 'sdk1') {
    const sdk1 = new Sdk1Client({ name: 'sdk1-client', version: '1.0.0' }, { capabilities: {} });
    await sdk1.connect(pair.client);
    client = sdk1 as unknown as Caller;
  } else {
    const sdk2 =
      kind === 'sdk2-pinned'
        ? new Client({ name: 'sdk2-pinned', version: '1.0.0' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } })
        : new Client({ name: 'sdk2-default', version: '1.0.0' });
    await sdk2.connect(pair.client);
    negotiated = () => sdk2.getNegotiatedProtocolVersion();
    client = sdk2;
  }
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await client.close();
    await served.close();
  };
  cleanups.push(close);
  const call = async (name: string, args: Record<string, unknown> = {}) =>
    (await client.callTool({ name, arguments: args })) as Awaited<ReturnType<StdioSession['call']>>;
  return {
    served,
    pair,
    listToolNames: async () => (await client.listTools()).tools.map((t) => t.name),
    call,
    search: async (args) => {
      const result = await call('search_tools', args);
      expect(result.isError).toBeUndefined();
      return JSON.parse(result.content[0]!.text!);
    },
    negotiated: () => negotiated(),
    close,
  };
}

// ─── Startup refusals ──────────────────────────────────────────────────────────

describe('assemble: startup refusals, each before the embedding provider is called', () => {
  const DEFS: ToolDefinition[] = [{ name: 'list_payments', inputSchema: { type: 'object' } }];

  it.each([
    ['A-25: mode "watch"', { mode: 'watch' }, CONFIG_MODE_REFUSAL],
    ['A-25: mode "enforce"', { mode: 'enforce' }, CONFIG_MODE_REFUSAL],
    ['A-25: a mode that is not a gate mode', { mode: 'audit' }, CONFIG_MODE_REFUSAL],
    [
      'defaultRole together with an identity config',
      { defaultRole: 'reader', identity: { static: STATIC } },
      'MCPack: use identity.static.role instead of defaultRole when identity is configured.',
    ],
    ['a defaultRole that is not a role', { defaultRole: 'auditor' }, `MCPack: the static principal's role "auditor" is not defined in config.roles.`],
    ['an empty defaultRole', { defaultRole: '' }, 'MCPack: config.defaultRole must be a non-empty role name'],
    ['a defaultRole named like an Object.prototype member', { defaultRole: 'constructor' }, 'MCPack: config.defaultRole is "constructor", the name of an Object.prototype member'],
    ['a static principal whose role is not a role', { identity: { static: { ...STATIC, role: 'auditor' } } }, 'is not defined in config.roles'],
    ['a role mapping to an unknown role', { roleMapping: [{ when: {}, role: 'auditor' }] }, 'MCPack:'],
    ['config.stdio with an unknown key', { stdio: { implicit: false } }, 'MCPack: config.stdio has the unknown key "implicit"'],
    ['a stdio message limit of 0', { stdio: { maxMessageBytes: 0 } }, 'MCPack: config.stdio.maxMessageBytes must be a positive integer, but it is number 0.'],
    ['a stdio message limit that is a string', { stdio: { maxMessageBytes: '1mb' } }, 'MCPack: config.stdio.maxMessageBytes must be a positive integer'],
    ['implicitSession that is not a boolean', { stdio: { implicitSession: 'no' } }, 'MCPack: config.stdio.implicitSession must be true or false'],
    ['config.stdio that is not an object', { stdio: 'off' }, 'MCPack: config.stdio must be an object'],
  ])('refuses %s', (_label, patch, message) => {
    const provider = embeddingSpy();
    const config = { roles: ROLES, embeddings: { provider }, ...patch } as MCPackConfig;
    expect(() => assembleRaw(config, DEFS)).toThrow(message);
    expect(provider).not.toHaveBeenCalled();
  });

  it("the role mapping may test exactly the claims the trusted issuers allowlist", () => {
    const issuer = (claims: string[]) => ({
      issuer: 'https://issuer.test.invalid',
      namespace: 'a',
      tenant: 'single' as const,
      person: { claim: 'oid' },
      claims,
    });
    const rule = [{ when: { claims: { dept: 'ops' } }, role: 'admin' }];
    expect(() => assembleRaw({ roles: ROLES, identity: { issuers: [issuer(['dept'])] }, roleMapping: rule }, DEFS).handle.destroy()).not.toThrow();
    expect(() => assembleRaw({ roles: ROLES, identity: { issuers: [issuer(['team'])] }, roleMapping: rule }, DEFS)).toThrow('MCPack:');
  });

  it('refuses a role mapping with allowAll, before the embedding provider is called', () => {
    const provider = embeddingSpy();
    expect(() =>
      assembleRaw({ allowAll: true, roleMapping: [{ when: {}, role: 'admin' }], embeddings: { provider } }, DEFS),
    ).toThrow('MCPack: config.roleMapping is set, but there are no roles (allowAll: true)');
    expect(provider).not.toHaveBeenCalled();
  });

  it.each(['call_tool', 'search_tools', 'declare_intent'])('IE-11: a user tool named %s is refused', (name) => {
    const provider = embeddingSpy();
    expect(() =>
      assembleRaw({ allowAll: true, embeddings: { provider } }, [...DEFS, { name, inputSchema: { type: 'object' } }]),
    ).toThrow(`MCPack: tool name "${name}" is reserved by MCPack's standard tool surface. Rename the tool.`);
    expect(provider).not.toHaveBeenCalled();
  });

  it('refuses a tool list that names a tool twice', () => {
    const provider = embeddingSpy();
    expect(() => assembleRaw({ allowAll: true, embeddings: { provider } }, [...DEFS, ...DEFS])).toThrow(
      'MCPack: tool name "list_payments" appears more than once. Tool names must be unique.',
    );
    expect(provider).not.toHaveBeenCalled();
  });

  it.each([
    ['no tools', { name: 'x', version: '1' }, [], 'MCPack: config.tools is empty. Provide at least one tool definition.'],
    ['no name', { name: '', version: '1' }, DEFS, 'MCPack: config.name is required'],
    ['no version', { name: 'x', version: '' }, DEFS, 'MCPack: config.version is required'],
  ])('refuses %s (v1.1.1 texts)', (_label, serverInfo, defs, message) => {
    const backend: ToolBackend = { call: async () => { throw new Error('not called'); } };
    expect(() => assemble({ allowAll: true }, { backend, toolDefinitions: defs, serverInfo })).toThrow(message);
  });

  it('refuses roles that break RR-3 (omitted without allowAll)', () => {
    expect(() => assembleRaw({}, DEFS)).toThrow('MCPack: config.roles is missing');
  });
});

// ─── W6-L1: unknown top-level config keys ─────────────────────────────────────

describe('W6-L1: an unknown top-level config key is refused, before the embedding provider is called', () => {
  const DEFS: ToolDefinition[] = [{ name: 'list_payments', inputSchema: { type: 'object' } }];
  const BUILD_ACCEPTS =
    '"roles", "allowAll", "defaultRole", "enforce", "identity", "roleMapping", "stdio", "keys", "rulebook", "riskEngine", "callerStatus", ' +
    '"proofVerifiers", "developerApprover", "holdEvents", "holdPrompt", "index", "session", "embeddings", "manifest", "journal", "evidence", "name", "version", "tools"';

  it('pins the accepted keys: MCPackConfig\'s, plus name, version and tools (build), tools (wrap) or upstreams (proxy)', () => {
    const declared = [
      'roles', 'allowAll', 'defaultRole', 'enforce', 'identity', 'roleMapping', 'stdio', 'keys', 'rulebook', 'riskEngine',
      'callerStatus', 'proofVerifiers', 'developerApprover', 'holdEvents', 'holdPrompt', 'index', 'session', 'embeddings',
      'manifest', 'journal', 'evidence',
    ];
    expect(BUILD_CONFIG_KEYS).toEqual([...declared, 'name', 'version', 'tools']);
    expect(WRAP_CONFIG_KEYS).toEqual([...declared, 'tools']);
    expect(PROXY_CONFIG_KEYS).toEqual([...declared, 'upstreams']);
    expect(Object.isFrozen(BUILD_CONFIG_KEYS) && Object.isFrozen(WRAP_CONFIG_KEYS) && Object.isFrozen(PROXY_CONFIG_KEYS)).toBe(true);
  });

  it.each([
    ['rolez', { allowAll: true, rolez: { admin: '*' } }],
    ['identty', { roles: ROLES, defaultRole: 'reader', identty: { verifier: {} } }],
    ['stdo', { allowAll: true, stdo: { maxMessageBytes: 1024 } }],
    ['sesion', { allowAll: true, sesion: { ttl: 1000 } }],
    ['indx', { allowAll: true, indx: { maxResults: 3 } }],
  ])('assemble refuses %s, naming it and the accepted keys', (key, config) => {
    const provider = embeddingSpy();
    expect(() => assembleRaw({ ...config, embeddings: { provider } } as MCPackConfig, DEFS)).toThrow(
      `MCPack: config has the unknown key ${JSON.stringify(key)}; it accepts ${BUILD_ACCEPTS}.`,
    );
    expect(provider).not.toHaveBeenCalled();
  });

  it('createMCPackServer refuses an unknown key too; the same config without it starts', async () => {
    const tools = [{ name: 'list_payments', inputSchema: { type: 'object' as const }, handler: () => 'ok' }];
    const config = { name: 'w6', version: '1.0.0', tools, allowAll: true };
    await expect(createMCPackServer({ ...config, stdo: { maxMessageBytes: 1024 } } as never)).rejects.toThrow(
      'MCPack: config has the unknown key "stdo"',
    );
    const server = await createMCPackServer(config);
    expect(server.handle.stats().tools).toBe(1);
    server.handle.destroy();
  });

  it('a config that is not an object is refused by assemble', () => {
    expect(() => assembleRaw(null as never, DEFS)).toThrow('MCPack: config must be an object, but it is null.');
  });

  it('an inherited key is not an own key, so it is neither refused nor read', () => {
    const config = Object.assign(Object.create({ rolez: { admin: '*' } }) as object, { allowAll: true }) as MCPackConfig;
    expect(() => assembleRaw(config, DEFS).handle.destroy()).not.toThrow();
  });
});

// ─── HTTP serving refusals (SR-2, SR-3) ────────────────────────────────────────

describe('createHttpListener: refused without verified-token identity', () => {
  const VERIFIER = { verifyAccessToken: async () => { throw new Error('not called'); } };

  it('SR-2: with only a static principal (the defaultRole shorthand), HTTP serving is refused', async () => {
    const { surface } = build({ roles: ROLES, defaultRole: 'reader' });
    await expect(surface.createHttpListener()).rejects.toThrow(
      'MCPack: the static principal is not allowed over HTTP without explicit enablement (identity.allowStaticOverHttp: true).',
    );
  });

  it('SR-3: with allowStaticOverHttp: true, every mode still refuses the static principal over HTTP (A-13)', async () => {
    const { surface } = build({ roles: ROLES, identity: { static: STATIC, allowStaticOverHttp: true } });
    await expect(surface.createHttpListener()).rejects.toThrow(
      'MCPack: the static principal is never run over HTTP, in any mode, even with identity.allowStaticOverHttp: true.',
    );
  });

  it.each([
    ['no identity at all (allowAll)', { allowAll: true }],
    ['a verifier but no mcp resource', { roles: ROLES, identity: { verifier: VERIFIER } }],
    ['an mcp resource but no verifier', { roles: ROLES, identity: { resources: { mcp: AUDIENCE_MCP } } }],
  ])('refuses %s: HTTP serving needs a verifier and an mcp resource', async (_label, config) => {
    const { surface } = build(config as MCPackConfig);
    await expect(surface.createHttpListener()).rejects.toThrow(
      'MCPack: HTTP serving needs identity.verifier and identity.resources.mcp.',
    );
  });

  it('refuses unknown listener options', async () => {
    const { surface } = build({ roles: ROLES, defaultRole: 'reader' });
    await expect(surface.createHttpListener({ allowedHost: ['x'] } as never)).rejects.toThrow(
      'MCPack: createHttpListener options has the unknown key "allowedHost"',
    );
  });
});

// ─── stdio ─────────────────────────────────────────────────────────────────────

describe('serveStdio', () => {
  it.each([
    ['an SDK 2.x client pinned to 2026-07-28', 'sdk2-pinned', '2026-07-28'],
    ['a default SDK 2.x client (2025-era)', 'sdk2-default', '2025-11-25'],
    ['an SDK 1.x client', 'sdk1', undefined],
  ] as const)('stdio smoke: %s sees search_tools and call_tool, and searches and calls as the defaultRole role', async (_label, kind, era) => {
    const { surface, seen } = build({ roles: ROLES, defaultRole: 'reader' });
    const session = await connectStdio(surface, kind);
    if (kind !== 'sdk1') expect(session.negotiated()).toBe(era);

    expect(await session.listToolNames()).toEqual(['search_tools', 'declare_intent', 'call_tool']);
    const found = await session.search({ query: 'payments customer account' });
    expect(found.tools.map((t) => t.name)).toEqual(['list_payments']);
    expect(found.total_available).toBe(1);

    expect(await session.call('list_payments')).toMatchObject({ content: [{ type: 'text', text: 'ran list_payments' }] });
    expect(await session.call('call_tool', { name: 'list_payments', arguments: {} })).toMatchObject({
      content: [{ type: 'text', text: 'ran list_payments' }],
    });
    expect(await session.call('delete_account')).toMatchObject({ content: [{ type: 'text', text: 'Unknown tool: delete_account' }], isError: true });

    expect(seen).toHaveLength(2);
    for (const { ctx } of seen) {
      expect(Object.keys(ctx).sort()).toEqual(['principal', 'role', 'signal', 'toolName']);
      expect(ctx.principal).toMatchObject({ kind: 'static', issuer: 'static', subject: 'stdio', tenant: 'local' });
      expect(ctx.role).toBe('reader');
    }
  });

  it('stdio identity: identity.static is the principal stdio serves', async () => {
    const { surface, seen } = build({ roles: ROLES, identity: { static: STATIC } });
    const session = await connectStdio(surface, 'sdk2-default');
    await session.call('delete_account');
    expect(seen[0]!.ctx.principal).toMatchObject({ kind: 'static', subject: 'operator' });
    expect(seen[0]!.ctx.role).toBe('admin');
  });

  it('stdio identity: allowAll without an identity config serves a built-in local principal with no role', async () => {
    const { surface, seen } = build({ allowAll: true });
    const session = await connectStdio(surface, 'sdk2-default');
    expect((await session.search({ query: 'payments customer account' })).total_available).toBe(3);
    await session.call('delete_account');
    expect(seen[0]!.ctx.principal).toMatchObject({ kind: 'static', issuer: 'static', subject: 'stdio', tenant: 'local' });
    expect(seen[0]!.ctx.role).toBeUndefined();
    expect(surface.handle.getAnalytics().calls.map((c) => [c.tool, c.role])).toEqual([['delete_account', '']]);
  });

  it.each([
    ['roles without defaultRole or a static principal', { roles: ROLES }],
    ['allowAll with an identity config but no static principal', { allowAll: true, identity: { resources: { mcp: AUDIENCE_MCP } } }],
  ])('stdio identity: %s is refused when stdio serving starts, and mints no session', async (_label, config) => {
    const { surface } = build(config as MCPackConfig);
    const pair = createStdioPair();
    await expect(surface.serveStdio({ input: pair.serverInput, output: pair.serverOutput })).rejects.toThrow(
      'MCPack: stdio serving needs identity.static or defaultRole. Without a static principal, every stdio call would be refused.',
    );
    expect(surface.handle.stats().sessions).toBe(0);
  });

  it('refuses unknown serveStdio options and mints no session', async () => {
    const { surface } = build();
    await expect(surface.serveStdio({ input: undefined, stdin: undefined } as never)).rejects.toThrow(
      'MCPack: serveStdio options has the unknown key "stdin"',
    );
    expect(surface.handle.stats().sessions).toBe(0);
  });

  it('IH-4 (stdio): the implicit session outlives the idle TTL for the whole connection, and closing releases it', async () => {
    // The session store's clock is Date.now, so the idle period passes on a faked Date, not in real time
    // (a real sleep let an unpinned handle expire mid-assertion on a loaded machine). Faked before build():
    // the store keeps the Date.now it finds when it is made. Only Date is faked; the pipe and the SDK keep
    // real timers. The control handle below fails the test if the store's clock does not move.
    vi.useFakeTimers({ toFake: ['Date'] });
    const { surface } = build({ roles: ROLES, defaultRole: 'reader', session: { ttl: 50 } });
    const session = await connectStdio(surface, 'sdk2-default');
    expect(surface.handle.stats().sessions).toBe(1);

    const first = await session.search({ query: 'payments' });
    expect(first.tools).toEqual([expect.objectContaining({ name: 'list_payments', loaded: false })]);
    // Control: an unpinned handle minted now expires within the same idle period.
    const unpinned = await session.search({ query: 'payments', session_handle: 'new' });

    vi.setSystemTime(Date.now() + 150); // three TTLs of idleness

    const again = await session.search({ query: 'payments' });
    expect(again.session_handle).toBe(first.session_handle);
    expect(again.tools).toEqual([{ name: 'list_payments', loaded: true }]);
    const control = await session.search({ query: 'payments', session_handle: unpinned.session_handle! });
    expect(control.session_handle).not.toBe(unpinned.session_handle);
    expect(control.tools).toEqual([expect.objectContaining({ name: 'list_payments', loaded: false })]);

    // The implicit session and the control's fresh handle; the expired one is gone. Closing releases the implicit one.
    expect(surface.handle.stats().sessions).toBe(2);
    await session.close();
    expect(surface.handle.stats().sessions).toBe(1);
  });

  it('IH-4 (stdio): the implicit session also ends when the client side of the pipe ends', async () => {
    const { surface } = build();
    const pair = createStdioPair();
    await surface.serveStdio({ input: pair.serverInput, output: pair.serverOutput });
    expect(surface.handle.stats().sessions).toBe(1);
    pair.serverInput.end();
    // The end reaches the transport through stream events, not a timer: wait for the release, not a guessed delay.
    await vi.waitFor(() => expect(surface.handle.stats().sessions).toBe(0));
  });

  it.each([
    ['input that is not a stream', { input: {} }, 'MCPack: serveStdio options.input must be a readable stream, but it is an object.'],
    ['output that is not a stream', { output: 42 }, 'MCPack: serveStdio options.output must be a writable stream, but it is number 42.'],
    ['input that is null (only undefined means process.stdin)', { input: null }, 'MCPack: serveStdio options.input must be a readable stream, but it is null.'],
    ['output that is null (only undefined means process.stdout)', { output: null }, 'MCPack: serveStdio options.output must be a writable stream, but it is null.'],
  ])('IH-4 (stdio): %s is refused before any session is minted', async (_label, streams, message) => {
    const { surface } = build();
    const pair = createStdioPair();
    await expect(
      surface.serveStdio({ input: pair.serverInput, output: pair.serverOutput, ...streams } as never),
    ).rejects.toThrow(message);
    expect(surface.handle.stats().sessions).toBe(0);
  });

  it('IH-4 (stdio): each connection gets its own implicit session', async () => {
    const { surface } = build();
    const one = await connectStdio(surface, 'sdk2-default');
    const two = await connectStdio(surface, 'sdk2-default');
    expect(surface.handle.stats().sessions).toBe(2);
    const a = await one.search({ query: 'payments' });
    const b = await two.search({ query: 'payments' });
    expect(a.session_handle).not.toBe(b.session_handle);
    expect(b.tools).toEqual([expect.objectContaining({ loaded: false })]);
    await one.close();
    expect(surface.handle.stats().sessions).toBe(1);
  });

  it('implicitSession: false gives no implicit session: every search returns full schemas', async () => {
    const { surface } = build({ roles: ROLES, defaultRole: 'reader', stdio: { implicitSession: false } });
    const session = await connectStdio(surface, 'sdk2-default');
    expect(surface.handle.stats().sessions).toBe(0);
    for (let i = 0; i < 2; i++) {
      const found = await session.search({ query: 'payments' });
      expect(found.session_handle).toBeUndefined();
      expect(found.tools).toEqual([expect.objectContaining({ name: 'list_payments', loaded: false })]);
    }
  });

  it('config.stdio.maxMessageBytes reaches the transport: an oversized message gets the fixed error and the connection carries on', async () => {
    const { surface } = build({ roles: ROLES, defaultRole: 'reader', stdio: { maxMessageBytes: 256 } });
    const session = await connectStdio(surface, 'sdk2-default');
    const lines: string[] = [];
    session.pair.serverOutput.on('data', (chunk: Buffer | string) => lines.push(...String(chunk).split('\n')));
    // A raw oversized line, as a broken client would send: the fixed error comes back with id null.
    session.pair.serverInput.write(`{"jsonrpc":"2.0","id":99,"method":"tools/call","params":{"name":"x","arguments":{"p":"${'x'.repeat(1024)}"}}}\n`);
    await vi.waitFor(() => expect(lines).toContain(TOO_LARGE_BODY));
    expect(await session.call('list_payments')).toMatchObject({ content: [{ text: 'ran list_payments' }] });
  });

  it('one role snapshot: what search shows and what calls allow agree for every role', async () => {
    for (const role of ['reader', 'admin']) {
      const { surface } = build({ roles: ROLES, defaultRole: role });
      const session = await connectStdio(surface, 'sdk2-default');
      const visible = (await session.search({ query: 'payments customer account', limit: 10 })).tools.map((t) => t.name).sort();
      const callable: string[] = [];
      for (const name of ['create_customer', 'delete_account', 'list_payments']) {
        if ((await session.call(name)).isError !== true) callable.push(name);
      }
      expect(callable).toEqual(visible);
    }
  });
});

// ─── HTTP ──────────────────────────────────────────────────────────────────────

describe('createHttpListener', () => {
  let issuers: IssuerServer | undefined;

  afterEach(async () => {
    await issuers?.close();
    issuers = undefined;
  });

  /** A build-mode server whose HTTP callers present kit tokens verified by the OIDC adapter. */
  async function httpServer() {
    issuers = await startIssuerServer();
    const a = issuers.addIssuer('a');
    const verifier = await createOidcVerifier({
      issuers: [{ issuer: a.issuer, audiences: [AUDIENCE_MCP] }],
      allowInsecureLocalhost: true,
    });
    const { surface, seen } = build({
      roles: ROLES,
      identity: {
        issuers: [{ issuer: a.issuer, namespace: 'a', tenant: { claim: 'tid' }, person: { claim: 'oid' } }],
        resources: { mcp: AUDIENCE_MCP },
        verifier,
      },
      roleMapping: [{ when: { subject: 'user-1' }, role: 'reader' }],
    });
    const listener = await surface.createHttpListener({ allowedHosts: ['127.0.0.1'] });
    cleanups.push(() => listener.close());
    expect(listener.server.listening).toBe(false);
    await new Promise<void>((resolve) => listener.server.listen(0, '127.0.0.1', () => resolve()));
    const url = new URL(`http://127.0.0.1:${(listener.server.address() as AddressInfo).port}/mcp`);
    return { a, surface, seen, listener, url };
  }

  it.each([
    ['an SDK 2.x client pinned to 2026-07-28', '2026-07-28'],
    ['a default SDK 2.x client (2025-era)', undefined],
  ] as const)('http smoke: %s with a kit token lists two tools and calls as the verified principal; the token never reaches the handler', async (_label, pin) => {
    const { a, seen, url } = await httpServer();
    const token = a.mint();
    const client = pin
      ? new Client({ name: 'sdk2-pinned', version: '1.0.0' }, { versionNegotiation: { mode: { pin } } })
      : new Client({ name: 'sdk2-default', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    cleanups.push(() => client.close());

    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(['search_tools', 'declare_intent', 'call_tool']);
    expect(await client.callTool({ name: 'list_payments', arguments: {} })).toMatchObject({
      content: [{ type: 'text', text: 'ran list_payments' }],
    });
    expect(await client.callTool({ name: 'delete_account', arguments: {} })).toMatchObject({ isError: true });

    expect(seen).toHaveLength(1);
    const { ctx } = seen[0]!;
    expect(ctx.principal).toMatchObject({ kind: 'verified', subject: 'user-1', tenant: 'a/tenant-1' });
    expect(ctx.role).toBe('reader');
    expect(deepContains(seen, token)).toBeUndefined();
    expect(deepContains(seen, token.split('.')[2]!)).toBeUndefined();
  });

  it('http smoke: a request without a token gets 401 and the challenge names the metadata document', async () => {
    const { url, listener, seen } = await httpServer();
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_payments', arguments: {} } }),
    });
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toContain(listener.resourceMetadataUrl);
    expect(seen).toEqual([]);
  });

  it('refuses bad server timeouts, and closes the endpoint it had built', async () => {
    issuers = await startIssuerServer();
    const a = issuers.addIssuer('a');
    const verifier = await createOidcVerifier({ issuers: [{ issuer: a.issuer, audiences: [AUDIENCE_MCP] }], allowInsecureLocalhost: true });
    const { surface } = build({
      roles: ROLES,
      identity: {
        issuers: [{ issuer: a.issuer, namespace: 'a', tenant: { claim: 'tid' }, person: { claim: 'oid' } }],
        resources: { mcp: AUDIENCE_MCP },
        verifier,
      },
    });
    await expect(surface.createHttpListener({ requestTimeoutMs: 1_000, headersTimeoutMs: 2_000 })).rejects.toThrow(
      'MCPack: headersTimeoutMs (2000) must not exceed requestTimeoutMs (1000).',
    );
    await expect(surface.createHttpListener({ allowedHosts: 'localhost' as never })).rejects.toThrow(
      'MCPack: allowedHosts must be an array of strings',
    );
  });

  it('close() works on a listening listener and on one that never listened', async () => {
    const { listener, surface } = await httpServer();
    await expect(listener.close()).resolves.toBeUndefined();
    expect(listener.server.listening).toBe(false);
    const fresh = await surface.createHttpListener();
    expect(fresh.server.listening).toBe(false);
    await expect(fresh.close()).resolves.toBeUndefined();
  });

  it('http smoke: the in-process fetch face serves the same endpoint', async () => {
    const { a, listener, seen } = await httpServer();
    const client = new Client({ name: 'sdk2-fetch', version: '1.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL('http://127.0.0.1/mcp'), {
        requestInit: { headers: { Authorization: `Bearer ${a.mint()}` } },
        fetch: (input, init) => listener.fetch(new Request(input, init)),
      }),
    );
    cleanups.push(() => client.close());
    await client.callTool({ name: 'list_payments', arguments: {} });
    expect(seen[0]!.ctx.principal.subject).toBe('user-1');
  });
});

// ─── The handle ────────────────────────────────────────────────────────────────

describe('handle', () => {
  it('destroy() stops the engine and closes the backend; stats() and getAnalytics() keep their v1.1 shapes', async () => {
    const close = vi.fn(async () => undefined);
    const inner = createBuildBackend(makeTools([]));
    const backend: ToolBackend = { call: (name, args, ctx) => inner.backend.call(name, args, ctx), close };
    const surface = servingSurface(
      assemble({ roles: ROLES, defaultRole: 'reader' }, { backend, toolDefinitions: inner.toolDefinitions, serverInfo: SERVER_INFO }),
    );
    const session = await connectStdio(surface, 'sdk2-default');
    await session.call('list_payments');

    expect(surface.handle.stats()).toEqual({ sessions: 1, tools: 3 });
    const analytics = surface.handle.getAnalytics();
    expect(Object.keys(analytics).sort()).toEqual(['calls', 'denials', 'misses', 'searches', 'summary']);
    expect(analytics.calls.map((c) => [c.tool, c.role])).toEqual([['list_payments', 'reader']]);
    expect(surface.handle.getAnalytics({ role: 'reader' }).summary.byRole.reader).toBeDefined();

    await session.close();
    surface.handle.destroy();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(close).toHaveBeenCalledTimes(1);
    expect(surface.handle.stats().sessions).toBe(0);
  });

  it('destroy() tolerates a backend whose close rejects', async () => {
    const backend: ToolBackend = { call: async () => ({ content: [] }), close: async () => { throw new Error('closing failed'); } };
    const surface = servingSurface(
      assemble({ allowAll: true }, { backend, toolDefinitions: [{ name: 't', inputSchema: { type: 'object' } }], serverInfo: SERVER_INFO }),
    );
    expect(() => surface.handle.destroy()).not.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
});

// ─── projectCallToolResult (17-13 carried item 5) ──────────────────────────────

describe("tools/call results are projected for the connection's era", () => {
  /** A build-mode gate whose tools return structuredContent of each shape, plus a hidden tool. */
  function projectionGate(): { gate: Gate; principal: Principal } {
    const tool = (name: string, result: () => unknown): BuildToolDefinition => ({
      name,
      description: `${name} tool`,
      inputSchema: { type: 'object' },
      handler: result,
    });
    const { backend, toolDefinitions } = createBuildBackend([
      tool('arr', () => ({ content: [], structuredContent: [1, 2] })),
      tool('num', () => ({ content: [{ type: 'text', text: 'five' }], structuredContent: 5 })),
      tool('obj', () => ({ content: [], structuredContent: { ok: true } })),
      tool('plain', () => 'plain text'),
      tool('fails', () => {
        throw new Error('boom');
      }),
      tool('secret', () => 'never'),
    ]);
    const assembled = assemble(
      { roles: { r: { tools: ['arr', 'num', 'obj', 'plain', 'fails'] } }, defaultRole: 'r' },
      { backend, toolDefinitions, serverInfo: SERVER_INFO },
    );
    cleanups.push(() => assembled.handle.destroy());
    return { gate: assembled.gate, principal: assembled.stdioPrincipal! };
  }

  /** The gate's tools/call handler before the projection: the same routing, results unprojected. */
  function unprojectedServer(gate: Gate, principal: Principal): Server {
    const server = new Server(SERVER_INFO, { capabilities: { tools: {} } });
    server.setRequestHandler('tools/list', async () => ({ tools: [] }));
    server.setRequestHandler('tools/call', (request, ctx) =>
      gate.callTool(principal, request.params.name, request.params.arguments, ctx.mcpReq.signal),
    );
    return server;
  }

  /** One stdio connection to `factory` for a client of `kind`; `call` returns the parsed result and the server's result bytes. */
  async function wireSession(factory: () => Server, kind: ClientKind) {
    const pair = createStdioPair();
    const wire: string[] = [];
    let pending = '';
    pair.serverOutput.on('data', (chunk: Buffer | string) => {
      const lines = (pending + String(chunk)).split('\n');
      pending = lines.pop() ?? '';
      for (const line of lines) {
        const message = line === '' ? undefined : (JSON.parse(line) as { result?: unknown });
        if (message !== undefined && 'result' in message) wire.push(JSON.stringify(message.result));
      }
    });
    const served = sdkServeStdio(factory, { transport: new MCPackStdioTransport(pair.serverInput, pair.serverOutput) });
    type Caller = { callTool(params: { name: string; arguments: Record<string, unknown> }): Promise<unknown>; close(): Promise<void> };
    let client: Caller;
    if (kind === 'sdk1') {
      const sdk1 = new Sdk1Client({ name: 'sdk1-client', version: '1.0.0' }, { capabilities: {} });
      await sdk1.connect(pair.client);
      client = sdk1 as unknown as Caller;
    } else {
      const sdk2 =
        kind === 'sdk2-pinned'
          ? new Client({ name: 'sdk2-pinned', version: '1.0.0' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } })
          : new Client({ name: 'sdk2-default', version: '1.0.0' });
      await sdk2.connect(pair.client);
      client = sdk2;
    }
    cleanups.push(async () => {
      await client.close();
      await served.close();
    });
    return {
      call: async (name: string, args: Record<string, unknown> = {}) => {
        const parsed = (await client.callTool({ name, arguments: args })) as Record<string, unknown>;
        return { parsed, wire: wire.at(-1)! };
      },
    };
  }

  const KINDS: ReadonlyArray<[string, ClientKind, 'modern' | 'legacy']> = [
    ['an SDK 2.x client pinned to 2026-07-28', 'sdk2-pinned', 'modern'],
    ['a default SDK 2.x client (2025-era)', 'sdk2-default', 'legacy'],
    ['an SDK 1.x client', 'sdk1', 'legacy'],
  ];

  /** What each tool's projected result carries, per era. */
  const EXPECTED = {
    modern: {
      arr: { content: [{ type: 'text', text: '[1,2]' }], structuredContent: [1, 2] },
      num: { content: [{ type: 'text', text: 'five' }], structuredContent: 5 },
      obj: { content: [], structuredContent: { ok: true } },
    },
    legacy: {
      arr: { content: [{ type: 'text', text: '[1,2]' }], structuredContent: { result: [1, 2] } },
      num: { content: [{ type: 'text', text: 'five' }], structuredContent: { result: 5 } },
      obj: { content: [], structuredContent: { ok: true } },
    },
  } as const;

  it.each(KINDS)('projection: with %s, array, number and object structuredContent arrive projected, the same directly and through call_tool', async (_label, kind, era) => {
    const { gate, principal } = projectionGate();
    const session = await wireSession(() => gate.newServer(principal), kind);
    for (const name of ['arr', 'num', 'obj'] as const) {
      const direct = await session.call(name);
      const viaCallTool = await session.call('call_tool', { name, arguments: {} });
      const expected = EXPECTED[era][name];

      expect(viaCallTool.wire).toBe(direct.wire);
      const sent = JSON.parse(direct.wire) as Record<string, unknown>;
      expect(sent.content).toEqual(expected.content);
      expect(sent.structuredContent).toEqual(expected.structuredContent);
      if (era === 'legacy') expect(sent).toEqual(expected);
      if (kind !== 'sdk1') {
        expect(direct.parsed.structuredContent).toEqual(expected.structuredContent);
        expect(direct.parsed.content).toEqual(expected.content);
      }
    }
  });

  it.each(KINDS)('projection: with %s, results without structuredContent (denials, the shape error, failures, text, search) are byte-identical to the unprojected handler', async (_label, kind) => {
    const { gate, principal } = projectionGate();
    const projected = await wireSession(() => gate.newServer(principal), kind);
    const unprojected = await wireSession(() => unprojectedServer(gate, principal), kind);
    const CALLS: Array<[string, Record<string, unknown>]> = [
      ['secret', {}],
      ['call_tool', { name: 'secret', arguments: {} }],
      ['no_such_tool', {}],
      ['declare_intent', {}],
      ['call_tool', { arguments: {} }],
      ['fails', {}],
      ['call_tool', { name: 'fails', arguments: {} }],
      ['plain', {}],
      ['search_tools', { query: 'tool' }],
    ];
    const sent: string[] = [];
    for (const [name, args] of CALLS) {
      const before = await unprojected.call(name, args);
      const after = await projected.call(name, args);
      const norm = (s: string) => s.replace(/dec_[A-Za-z0-9_-]{22}/g, 'dec_X');
      expect(norm(after.wire), `${name} ${JSON.stringify(args)}`).toBe(norm(before.wire));
      sent.push(after.wire);
    }
    // The comparison covered a denial, the shape error, the failure text, plain text and a search.
    expect(sent[0]).toContain('Unknown tool: secret');
    expect(sent[4]).toContain('call_tool requires');
    expect(sent[5]).toContain('Tool \\"fails\\" failed: boom');
    expect(sent[7]).toContain('plain text');
    expect(sent[8]).toContain('total_available');
  });
});
