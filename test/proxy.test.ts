/**
 * Proxy mode with one stdio upstream (18-18; D-18-09, D-18-30; ADR-002 §2):
 * PX-1 to PX-5, RA-11 in its proxy form (21A-21b: the caller's `_meta` as the
 * rules let it through, never a key of MCPack's), RD-11's `_meta` in its proxy form
 * (the gate form is in dead-letter.test.ts), the upstream ID in evidence,
 * startup failures, the upstream's lifecycle, and MCPack's own upstream
 * transport.
 *
 * The upstream is test/support/proxy-upstream.mjs, a plain stdio MCP server
 * run with `process.execPath`; it logs what it receives to a file the test
 * reads. Every spawned upstream is stopped by the end of its test, and the
 * tests that start one check its PID is gone. Every env change is restored
 * after each test.
 *
 * Spawned-process tests get 30 s timeouts (slow CI runners); only the
 * close-escalation tests, whose subject is a timeout, use short grace periods.
 */
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import type { CallToolResult, JSONRPCMessage, Transport } from '@modelcontextprotocol/server';
import { createMCPackProxy } from '../src/index.js';
import { connectClientBackend, EXECUTION_META_KEY, IDEMPOTENCY_META_KEY, INVALID_RESULT_REASON, isNoAnswer } from '../src/backend.js';
import type { Principal } from '../src/contracts.js';
import { configFingerprint } from '../src/manifest/fingerprint.js';
import {
  createProxyBackend,
  PROXY_PEER_MISSING,
  readSecretFiles,
  readUpstreams,
  SECRET_FILE_MAX_BYTES,
  SECRET_FILES_MAX,
  startProxy,
  upstreamEnv,
} from '../src/proxy.js';
import type { ProxyUpstream } from '../src/proxy.js';
import { runEnforceCheck } from '../src/enforce/check.js';
import type { KeyProvider, KeyPurpose } from '../src/keys/provider.js';
import { childEnv, childNames } from './support/child-env.js';
import { HEALTHY_IO, assembleEnforcing, enforceFixture } from './support/enforce.js';
import type { EnforceIo } from '../src/enforce/io.js';
import { sameGenerationRefusal } from '../src/journal/file-store.js';
import { loadManifest, manifestToolEntry } from '../src/manifest/manifest.js';
import type { Rulebook } from '../src/rulebook/types.js';
import { PROXY_CONFIG_KEYS, servingSurface, startAssembled } from '../src/serve.js';
import type { Assembled } from '../src/serve.js';
import { createGateClock, createMemoryStateStore } from '../src/state/memory-store.js';
import { withRecords, buildCallerEvidence, withUpstreamEvidence, UNCHAINED } from '../src/state/records.js';
import type { CommitBatch, CallerEvidenceRecord, StateStore } from '../src/state/store.js';
import { createTestMemoryStateStore } from '../src/state/test-only.js';
import { UpstreamStartError, UpstreamStdioTransport } from '../src/transport/upstream-stdio.js';
import type { UpstreamStdioOptions } from '../src/transport/upstream-stdio.js';
import type { MCPackConfig, MCPackProxyConfig, MCPackServer, ToolDefinition, UpstreamConfig } from '../src/types.js';
import { testPrincipal } from './support/gate-harness.js';
import { createStdioPair } from './support/line-transport.js';
import { memoryKeys } from './support/memory-keys.js';

// The real fingerprint, recorded: one test reads what the proxy hands it (21A-03).
vi.mock('../src/manifest/fingerprint.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/manifest/fingerprint.js')>();
  return { ...actual, configFingerprint: vi.fn(actual.configFingerprint) };
});

// The real check, recorded: the startup-order tests read when it ran, against the upstream's starts (21A-09b).
const checkProbe = vi.hoisted(() => ({ onCheck: undefined as undefined | (() => void) }));
vi.mock('../src/enforce/check.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/enforce/check.js')>();
  return {
    ...actual,
    runEnforceCheck: vi.fn((...args: Parameters<typeof actual.runEnforceCheck>) => {
      checkProbe.onCheck?.();
      return actual.runEnforceCheck(...args);
    }),
  };
});

// ─── Fixtures ──────────────────────────────────────────────────────────────────

const FIXTURE = fileURLToPath(new URL('./support/proxy-upstream.mjs', import.meta.url));
const SDK_FIXTURE = fileURLToPath(new URL('./support/proxy-sdk-upstream.mjs', import.meta.url));
/** Spawned-process tests: generous, for slow CI runners. */
const SPAWN_TIMEOUT = 30_000;

type Json = Record<string, unknown>;

interface LogEvent {
  readonly event: 'start' | 'call' | 'sigterm' | 'stdin-end';
  readonly pid?: number;
  readonly name?: string;
  readonly arguments?: Json;
  readonly argumentsJson?: string;
  readonly meta?: Record<string, string> | null;
}

/** Logs of the spawned upstreams. Made at load time: some test tables are built before any hook runs. */
const dir = mkdtempSync(join(tmpdir(), 'mcpack-proxy-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const cleanups: Array<() => Promise<unknown> | unknown> = [];
const savedEnv = new Map<string, string | undefined>();
/** Every upstream log of this test: each upstream that started must be gone once its test's cleanups ran. */
const upstreamLogs: string[] = [];

/** Set (or, with `undefined`, delete) one variable of this process's env until the test ends. */
function setEnv(name: string, value: string | undefined): void {
  if (!savedEnv.has(name)) savedEnv.set(name, process.env[name]);
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  for (const [name, value] of savedEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  savedEnv.clear();
  vi.restoreAllMocks();
  // destroy() stops an upstream in the background: no upstream may outlive its test.
  for (const log of upstreamLogs.splice(0)) {
    for (const event of events(log)) if (event.event === 'start') await expectGone(event.pid!);
  }
});

interface Upstream {
  readonly config: UpstreamConfig;
  readonly log: string;
}

/** An upstream entry running the fixture, logging to its own file. */
function upstream(opts: { mode?: string; failFirst?: string; invalid?: string; env?: string[]; id?: string } = {}): Upstream {
  const log = join(dir, `${randomBytes(6).toString('hex')}.log`);
  upstreamLogs.push(log);
  const args = [FIXTURE, `--log=${log}`];
  if (opts.mode !== undefined) args.push(`--mode=${opts.mode}`);
  if (opts.failFirst !== undefined) args.push(`--fail-first=${opts.failFirst}`);
  if (opts.invalid !== undefined) args.push(`--invalid=${opts.invalid}`);
  return {
    log,
    config: {
      id: opts.id ?? 'payments',
      transport: 'stdio',
      command: process.execPath,
      args,
      ...(opts.env === undefined ? {} : { env: opts.env }),
    },
  };
}

function events(log: string): LogEvent[] {
  if (!existsSync(log)) return [];
  return readFileSync(log, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as LogEvent);
}

function pidOf(log: string): number {
  const start = events(log).find((event) => event.event === 'start');
  expect(start?.pid).toBeTypeOf('number');
  return start!.pid!;
}

function callsTo(log: string, name: string): LogEvent[] {
  return events(log).filter((event) => event.event === 'call' && event.name === name);
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** `destroy()` stops the child in the background: wait for its PID to go. */
async function expectGone(pid: number): Promise<void> {
  await vi.waitFor(() => expect(alive(pid)).toBe(false), { timeout: 20_000, interval: 25 });
}

/** createMCPackProxy, destroyed after the test. */
async function proxy(config: MCPackProxyConfig): Promise<MCPackServer> {
  const surface = await createMCPackProxy(config);
  cleanups.push(() => surface.handle.destroy());
  return surface;
}

function textOf(result: CallToolResult): string {
  const first = result.content[0];
  return first?.type === 'text' ? first.text : '';
}

interface Session {
  readonly client: Client;
  call(name: string, args?: Json, meta?: Json): Promise<CallToolResult>;
  json(name: string, args?: Json, meta?: Json): Promise<Json>;
}

/** One stdio connection through serveStdio, for an SDK 2.x client. */
async function connect(surface: MCPackServer): Promise<Session> {
  const pair = createStdioPair();
  const served = await surface.serveStdio({ input: pair.serverInput, output: pair.serverOutput });
  const client = new Client({ name: 'proxy-test', version: '1.0.0' });
  await client.connect(pair.client);
  cleanups.push(async () => {
    await client.close();
    await served.close();
  });
  const call = (name: string, args: Json = {}, meta?: Json): Promise<CallToolResult> =>
    client.callTool({ name, arguments: args, ...(meta === undefined ? {} : { _meta: meta }) }) as Promise<CallToolResult>;
  return { client, call, json: async (name, args, meta) => JSON.parse(textOf(await call(name, args, meta))) as Json };
}

const ROLES = {
  agent: { tools: ['payments.echo', 'payments.env_report', 'payments.die', 'payments.issue_refund'] },
  other: { tools: ['payments.note'] },
  finance: { tools: ['payments.note'] },
  ops: { tools: ['payments.note'] },
  lead: { tools: ['payments.note'] },
};

/** A deployment with the fixture's tools, the agent role on stdio. */
function config(up: Upstream, extra: Partial<MCPackProxyConfig> = {}): MCPackProxyConfig {
  return { roles: ROLES, defaultRole: 'agent', upstreams: [up.config], ...extra };
}

// ─── PX-1 ──────────────────────────────────────────────────────────────────────

describe('PX-1: one stdio upstream works end to end', () => {
  it('PX-1: through serveStdio the upstream\'s tools are found and called with the role applied; an out-of-role tool is Unknown tool, directly and through call_tool', async () => {
    const up = upstream();
    const surface = await proxy(config(up));
    const session = await connect(surface);

    // The server name and version come from the upstream.
    expect(session.client.getServerVersion()).toMatchObject({ name: 'proxy-upstream', version: '1.2.3' });
    expect((await session.client.listTools()).tools.map((tool) => tool.name)).toEqual(['search_tools', 'declare_intent', 'call_tool']);
    const found = (await session.json('search_tools', { query: 'echo request' })) as { tools: { name: string }[] };
    expect(found.tools.map((tool) => tool.name)).toContain('payments.echo');
    const everything = (await session.json('search_tools', { query: 'note write' })) as { tools: { name: string }[] };
    expect(everything.tools.map((tool) => tool.name)).not.toContain('payments.note');

    expect(JSON.parse(textOf(await session.call('payments.echo', { text: 'hello' })))).toEqual({ arguments: { text: 'hello' }, meta: null });
    expect(textOf(await session.call('call_tool', { name: 'payments.echo', arguments: { text: 'again' } }))).toContain('"again"');

    for (const result of [await session.call('payments.note', { text: 'x' }), await session.call('call_tool', { name: 'payments.note', arguments: {} })]) {
      expect(result).toEqual({ content: [{ type: 'text', text: 'Unknown tool: payments.note' }], isError: true });
    }
    // The upstream saw the two allowed calls and never the refused ones.
    expect(callsTo(up.log, 'echo').map((call) => call.arguments)).toEqual([{ text: 'hello' }, { text: 'again' }]);
    expect(callsTo(up.log, 'note')).toEqual([]);
    expect(surface.handle.stats().tools).toBe(5);
  }, SPAWN_TIMEOUT);

  it('PX-1: a real SDK 2.x stdio server works as the upstream', async () => {
    const log = join(dir, 'sdk.log');
    upstreamLogs.push(log);
    const surface = await proxy({
      allowAll: true,
      upstreams: [{ id: 'sdk', transport: 'stdio', command: process.execPath, args: [SDK_FIXTURE, `--log=${log}`] }],
    });
    const session = await connect(surface);
    expect(session.client.getServerVersion()).toMatchObject({ name: 'sdk-upstream', version: '2.0.0' });
    expect(textOf(await session.call('sdk.greet', { who: 'proxy' }))).toBe('hello proxy');
    const pid = pidOf(log);
    surface.handle.destroy();
    await expectGone(pid);
  }, SPAWN_TIMEOUT);

  it('PX-1: an unknown key is refused before anything is started; one server alone may be given a name and a version, both or neither (21D)', async () => {
    const refused = async (extra: object, text: string): Promise<void> => {
      const up = upstream();
      await expect(createMCPackProxy({ ...config(up), ...extra } as MCPackProxyConfig)).rejects.toThrow(text);
      expect(existsSync(up.log)).toBe(false);
    };
    await refused({ upstream: [] }, 'MCPack: config has the unknown key "upstream"');
    for (const [extra, key] of [[{ name: 'team' }, 'version'], [{ version: '1' }, 'name'], [{ name: '', version: '1' }, 'name'], [{ name: 'team', version: 1 }, 'version']] as const) {
      await refused(extra, `MCPack: config.${key} is required, a non-empty string: config.name and config.version go together.`);
    }
    const named = await connect(await proxy({ ...config(upstream()), name: 'team-tools', version: '3.0.0' }));
    expect(named.client.getServerVersion()).toMatchObject({ name: 'team-tools', version: '3.0.0' });
  }, SPAWN_TIMEOUT);
});

// ─── PX-2 ──────────────────────────────────────────────────────────────────────

describe('PX-2: 1 to 64 upstreams', () => {
  it('PX-2: none and 65 are refused, none with where to go instead, and so are two without a name; nothing is started (21D)', async () => {
    const one = upstream();
    const two = upstream({ id: 'second' });
    await expect(createMCPackProxy({ allowAll: true, upstreams: [one.config, two.config] })).rejects.toThrow(
      'MCPack: config.name is required, a non-empty string: with several tool servers, or tools of your own, the gate needs a name and a version.',
    );
    await expect(createMCPackProxy({ allowAll: true, upstreams: [] })).rejects.toThrow(
      'MCPack: config.upstreams must hold 1 to 64 upstreams, but it is empty. For your own tools alone, use createMCPackServer.',
    );
    await expect(createMCPackProxy({ allowAll: true, upstreams: Array.from({ length: 65 }, () => one.config) })).rejects.toThrow(
      'MCPack: config.upstreams must hold 1 to 64 upstreams, but it holds 65.',
    );
    expect(existsSync(one.log) || existsSync(two.log)).toBe(false);
  });

  it('PX-2: a missing or non-array upstreams is refused', async () => {
    await expect(createMCPackProxy({ allowAll: true } as MCPackProxyConfig)).rejects.toThrow(
      "MCPack: proxy mode needs config.upstreams, holding 1 to 64 upstreams: [{ id, transport: 'stdio', command }]. For your own tools alone, use createMCPackServer.",
    );
    await expect(createMCPackProxy({ allowAll: true, upstreams: upstream().config } as unknown as MCPackProxyConfig)).rejects.toThrow(
      'MCPack: config.upstreams must be an array holding 1 to 64 upstreams, but it is an object.',
    );
  });
});

// ─── PX-3 ──────────────────────────────────────────────────────────────────────

const ENV_REPORT = async (session: Session): Promise<{ keys: string[]; env: Record<string, string> }> =>
  (await session.json('payments.env_report')) as { keys: string[]; env: Record<string, string> };

describe('PX-3: the upstream gets PATH plus only the listed names (D-18-30)', () => {
  it('PX-3: the child\'s environment is exactly PATH plus the listed names that are set; HOME, USER, SHELL, TERM and LOGNAME stay out; a listed name that is unset is skipped', async () => {
    for (const name of ['HOME', 'USER', 'SHELL', 'TERM', 'LOGNAME']) setEnv(name, `parent-${name.toLowerCase()}`);
    setEnv('MCPACK_PX_LISTED', 'listed-value');
    setEnv('MCPACK_PX_OTHER', 'other-value');
    setEnv('MCPACK_PX_UNSET', undefined);
    const up = upstream({ env: ['MCPACK_PX_LISTED', 'MCPACK_PX_UNSET', 'MCPACK_PX_LISTED'] });
    const report = await ENV_REPORT(await connect(await proxy(config(up))));
    expect(report.keys).toEqual(childNames(['MCPACK_PX_LISTED', 'PATH']));
    expect(report.env).toEqual(childEnv({ MCPACK_PX_LISTED: 'listed-value', PATH: process.env.PATH }));
  }, SPAWN_TIMEOUT);

  it('PX-3: HOME, USER, SHELL, TERM and LOGNAME reach the upstream only when listed', async () => {
    setEnv('HOME', 'parent-home');
    setEnv('TERM', 'parent-term');
    setEnv('USER', 'parent-user');
    const up = upstream({ env: ['HOME', 'TERM'] });
    const report = await ENV_REPORT(await connect(await proxy(config(up))));
    expect(report.keys).toEqual(childNames(['HOME', 'PATH', 'TERM']));
    expect(report.env).toMatchObject({ HOME: 'parent-home', TERM: 'parent-term' });
  }, SPAWN_TIMEOUT);

  it('PX-3: without PATH in MCPack\'s environment, the upstream has none either', async () => {
    setEnv('PATH', undefined);
    const report = await ENV_REPORT(await connect(await proxy(config(upstream()))));
    expect(report.keys).toEqual(childNames([]));
  }, SPAWN_TIMEOUT);

  it.each([
    ['lowercase', 'lower_case'],
    ['a leading digit', '1ABC'],
    ['a dash', 'A-B'],
    ['a value written into the name', 'PX_TOKEN=px-fake-secret-value'],
    ['an empty name', ''],
    ['a non-ASCII letter', 'CAFÉ'],
    ['a number', 42],
    ['null', null],
  ])('PX-3: an invalid env name (%s) is refused at startup without repeating it; nothing is started', async (_label, name) => {
    const up = upstream({ env: ['MCPACK_PX_LISTED', name as string] });
    const refusal = createMCPackProxy(config(up));
    await expect(refusal).rejects.toThrow(
      "MCPack: config.upstreams[0].env[1] is not a variable name: names match [A-Z_][A-Z0-9_]*. List the names of variables to copy from MCPack's environment, never their values.",
    );
    const message = String(await refusal.catch((error: unknown) => (error as Error).message));
    if (typeof name === 'string' && name !== '') expect(message).not.toContain(name);
    expect(existsSync(up.log)).toBe(false);
  });

  it('PX-3: env that is not an array is refused', () => {
    expect(() => readUpstreams([{ ...upstream().config, env: 'HOME' }])).toThrow(
      'MCPack: config.upstreams[0].env must be an array of variable names, but it is a string.',
    );
  });

  it('PX-3: upstreamEnv copies PATH and the listed names that are set, and nothing else', () => {
    const parent = { PATH: '/bin', HOME: '/root', LISTED: 'yes', EMPTY: '' };
    expect(upstreamEnv(['LISTED', 'EMPTY', 'MISSING'], parent)).toEqual({ PATH: '/bin', LISTED: 'yes', EMPTY: '' });
    expect(upstreamEnv([], {})).toEqual({});
  });
});

// ─── PX-5 ──────────────────────────────────────────────────────────────────────

describe('PX-5: a secret in MCPack\'s environment never reaches the upstream unless listed', () => {
  it('PX-5: a canary under a new name and under HOME is absent from the upstream\'s whole environment, then present only under the listed name', async () => {
    const canary = `px5-canary-${randomBytes(8).toString('hex')}`;
    setEnv('MCPACK_PX5_SECRET', canary);
    setEnv('HOME', `${canary}-home`);

    const unlisted = await ENV_REPORT(await connect(await proxy(config(upstream({ env: [] })))));
    expect(JSON.stringify(unlisted)).not.toContain(canary);

    const secretOnly = await ENV_REPORT(await connect(await proxy(config(upstream({ env: ['MCPACK_PX5_SECRET'] })))));
    expect(secretOnly.env.MCPACK_PX5_SECRET).toBe(canary);
    expect(secretOnly.keys).toEqual(childNames(['MCPACK_PX5_SECRET', 'PATH']));
    expect(JSON.stringify(secretOnly)).not.toContain(`${canary}-home`);

    const homeOnly = await ENV_REPORT(await connect(await proxy(config(upstream({ env: ['HOME'] })))));
    expect(homeOnly.env.HOME).toBe(`${canary}-home`);
    expect(homeOnly.keys).toEqual(childNames(['HOME', 'PATH']));
    expect(homeOnly.env.MCPACK_PX5_SECRET).toBeUndefined();
  }, SPAWN_TIMEOUT);

  it('PX-5: a startup refusal after the upstream started never repeats a listed value or an argument', async () => {
    const canary = `px5-canary-${randomBytes(8).toString('hex')}`;
    setEnv('MCPACK_PX5_SECRET', canary);
    const up = upstream({ mode: 'no-tools', env: ['MCPACK_PX5_SECRET'] });
    const entry = { ...up.config, args: [...(up.config.args ?? []), `--token=${canary}`] };
    const error = (await createMCPackProxy({ allowAll: true, upstreams: [entry] }).catch((caught: unknown) => caught)) as Error;
    expect(error.message).toBe('MCPack: no tools found on upstream "payments".');
    expect(`${error.message} ${String(error.stack)} ${String(error.cause)}`).not.toContain(canary);
    expect(alive(pidOf(up.log))).toBe(false);
  }, SPAWN_TIMEOUT);
});

// ─── PX-4 ──────────────────────────────────────────────────────────────────────

describe('PX-4: the transport of an upstream', () => {
  it('PX-4: an HTTP upstream is judged by its own keys', () => {
    expect(() => readUpstreams([{ transport: 'http', command: 'x' }])).toThrow(/has an unknown key \(key 2\); with transport 'http'/);
  });

  it.each([
    ['sse', 'a string'],
    [undefined, 'undefined'],
    [1, 'a number'],
  ])('PX-4: any other transport (%s) is refused: stdio only', (transport, described) => {
    expect(() => readUpstreams([{ ...upstream().config, transport }])).toThrow(
      `MCPack: config.upstreams[0].transport must be 'stdio' or 'http', but it is ${described}.`,
    );
  });
});

// ─── Upstream entry validation ─────────────────────────────────────────────────

describe('the upstream entry is validated before anything is started', () => {
  const base = (): Json => ({ ...upstream().config });
  const ID_RULE = 'MCPack: config.upstreams[0].id must be a lowercase letter followed by up to 63 lowercase letters, digits, "-" or "_".';
  const COMMAND_RULE = 'MCPack: config.upstreams[0].command must be a non-empty string without NUL characters.';

  it.each([
    ['an entry that is not an object', ['x'], 'MCPack: config.upstreams[0] must be an upstream object, but it is a string.'],
    ['a hole', [, ] as unknown[], 'MCPack: config.upstreams[0] must be an upstream object, but it is undefined.'],
    ['an array entry', [[]], 'MCPack: config.upstreams[0] must be an upstream object, but it is an array.'],
    ['an unknown key', [{ ...base(), stderr: 'pipe' }], 'MCPack: config.upstreams[0] has the unknown key "stderr"; it accepts "id", "transport", "command", "args", "env", "cwd", "secretFiles".'],
    ['a missing id', [{ ...base(), id: undefined }], ID_RULE],
    ['an uppercase id', [{ ...base(), id: 'Payments' }], ID_RULE],
    ['an id starting with a digit', [{ ...base(), id: '1pay' }], ID_RULE],
    ['an id of 65 characters', [{ ...base(), id: `p${'a'.repeat(64)}` }], ID_RULE],
    ['an id with a dot', [{ ...base(), id: 'pay.ments' }], ID_RULE],
    ['a missing command', [{ ...base(), command: undefined }], COMMAND_RULE],
    ['an empty command', [{ ...base(), command: '' }], COMMAND_RULE],
    ['a command with a NUL', [{ ...base(), command: 'node\u0000x' }], COMMAND_RULE],
    ['args that are a string', [{ ...base(), args: '--x' }], 'MCPack: config.upstreams[0].args must be an array of strings, but it is a string.'],
    ['an argument that is a number', [{ ...base(), args: ['a', 2] }], 'MCPack: config.upstreams[0].args[1] must be a string without NUL characters.'],
    ['an argument with a NUL', [{ ...base(), args: ['a\u0000b'] }], 'MCPack: config.upstreams[0].args[0] must be a string without NUL characters.'],
    ['an argument hole', [{ ...base(), args: [, 'x'] }], 'MCPack: config.upstreams[0].args[0] must be a string without NUL characters.'],
    ['an empty cwd', [{ ...base(), cwd: '' }], 'MCPack: config.upstreams[0].cwd must be a non-empty string without NUL characters when given.'],
    ['a cwd that is a number', [{ ...base(), cwd: 7 }], 'MCPack: config.upstreams[0].cwd must be a non-empty string without NUL characters when given.'],
    ['a cwd with a NUL', [{ ...base(), cwd: 'a\u0000' }], 'MCPack: config.upstreams[0].cwd must be a non-empty string without NUL characters when given.'],
  ])('refuses %s', (_label, upstreams, message) => {
    expect(() => readUpstreams(upstreams)).toThrow(message);
  });

  it('never repeats a command or an argument in a refusal', () => {
    const secret = 'px-fake-secret-value';
    for (const entry of [{ ...base(), args: [`--token=${secret}`, 3] }, { ...base(), command: `${secret}\u0000` }, { ...base(), cwd: `${secret}\u0000` }]) {
      expect(() => readUpstreams([entry])).toThrow();
      expect(() => readUpstreams([entry])).not.toThrow(secret);
    }
  });

  it('reads each key once; a getter that throws is refused as unreadable', () => {
    let reads = 0;
    const entry = { ...base() };
    Object.defineProperty(entry, 'command', {
      enumerable: true,
      get: () => {
        reads += 1;
        return process.execPath;
      },
    });
    expect((readUpstreams([entry]) as ProxyUpstream).command).toBe(process.execPath);
    expect(reads).toBe(1);
    const throwing = { ...base() };
    Object.defineProperty(throwing, 'args', { enumerable: true, get: () => { throw new Error('boom'); } });
    expect(() => readUpstreams([throwing])).toThrow('MCPack: config.upstreams[0]["args"] could not be read.');
    const trap = new Proxy([base()], { getOwnPropertyDescriptor: () => { throw new Error('trap'); } });
    expect(() => readUpstreams(trap)).toThrow('MCPack: config.upstreams[0] could not be read.');
  });

  it('returns a frozen copy, with duplicate env names kept once and cwd only when given', () => {
    const read = readUpstreams([{ ...base(), env: ['A', 'B', 'A'], cwd: dir }]) as ProxyUpstream;
    expect(read.env).toEqual(['A', 'B']);
    expect(read.cwd).toBe(dir);
    expect(Object.isFrozen(read) && Object.isFrozen(read.args) && Object.isFrozen(read.env)).toBe(true);
    expect('cwd' in readUpstreams([base()])).toBe(false);
    expect((readUpstreams([{ ...base(), args: undefined }]) as ProxyUpstream).args).toEqual([]);
  });
});

// ─── RA-11 (proxy) and RD-11 (_meta) ───────────────────────────────────────────

const ISS = 'https://issuer.example.com';
const person = (subject: string): Principal =>
  testPrincipal({ kind: 'verified', issuer: ISS, subject, clientId: `${subject}-app`, tenant: 'local' });
/** BOB approves (finance); OPERATOR acts on dead letters (ops). The caller is stdio's static principal (agent). */
const BOB = person('person-b');
const OPERATOR = person('person-d');
const ROLE_OF: Record<string, string> = { 'person-b': 'finance', 'person-d': 'ops' };

/** `issue_refund` is held from 10,000, its target canonicalised and forwarded in canonical form (D-18-38). */
const RULEBOOK: Rulebook = {
  version: 1,
  tools: {
    'payments.issue_refund': {
      needsPlan: false,
      effect: 'refund',
      measure: { arg: '/amount', unit: 'USD cents' },
      target: { arg: '/invoice_id', canonicalise: ['trim', 'casefold'], pattern: '^inv-[0-9]+$', onVariant: 'forward' },
      hold: { approvalThreshold: 10_000, approverRole: 'finance' },
      sideEffects: 'once',
      deadLetter: { role: 'ops' },
    },
    'payments.echo': { needsPlan: false },
    'payments.env_report': { needsPlan: false },
    'payments.die': { needsPlan: false },
    'payments.note': { needsPlan: false },
  },
  planApproverRole: 'lead',
  planCaps: { '*': { tools: {}, maxExpiresInSeconds: 86_400 } },
};

const keys = (): MCPackConfig['keys'] => memoryKeys({
  request: { active: { id: 'req-1', key: randomBytes(32) } },
  requestState: { active: { id: 'rs-1', key: randomBytes(32) } },
  content: { active: { id: 'ct-1', key: randomBytes(32) } },
  webhook: { active: { id: 'wh-1', key: randomBytes(32) } },
  principal: { active: { id: 'pr-1', key: randomBytes(32) } },
});

/** A valid W3C `traceparent`, which enforce mode forwards (contracts draft 3.2 rule 6). */
const TRACEPARENT = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';

/** A caller's `_meta` forging MCPack's keys, an extension key no rule allows, `baggage`, and a valid `traceparent`. */
const FORGED = {
  [IDEMPOTENCY_META_KEY]: 'mcpack-idk2-forged',
  [EXECUTION_META_KEY]: 'exe_forged',
  'mcpack/operation-id': 'op-forged',
  'example.com/trace': 'caller-trace',
  baggage: 'caller-baggage=1',
  traceparent: TRACEPARENT,
};

interface Enforced {
  readonly assembled: Assembled;
  readonly session: Session;
  readonly store: StateStore;
  approve(holdId: string): Promise<void>;
  evidence(): Promise<CallerEvidenceRecord[]>;
}

/**
 * Enforce mode with the rulebook, through the proxy backend and `assemble`
 * with the test-only store (D-18-07, D-18-36), served over stdio.
 */
async function enforced(up: Upstream): Promise<Enforced> {
  const store = createTestMemoryStateStore();
  const proxied = await createProxyBackend((readUpstreams([up.config]) as ProxyUpstream));
  cleanups.push(() => proxied.backend.close?.());
  const assembled = await startAssembled(
    assembleEnforcing(
      { roles: ROLES, defaultRole: 'agent', roleMapping: (principal) => ROLE_OF[principal.subject], rulebook: RULEBOOK, keys: keys() },
      {
        backend: proxied.backend,
        toolDefinitions: proxied.toolDefinitions,
        serverInfo: proxied.serverInfo,
        configKeys: PROXY_CONFIG_KEYS,
        upstream: proxied.upstream,
        store,
      },
    ),
  );
  const surface = servingSurface(assembled);
  cleanups.push(() => surface.handle.destroy());
  const session = await connect(surface);
  return {
    assembled,
    session,
    store,
    async approve(holdId) {
      const view = await assembled.gate.approvals.get(BOB, holdId);
      expect(await assembled.gate.approvals.decide(BOB, holdId, { decision: 'approve', statementDigest: view!.statementDigest })).toMatchObject({
        ok: true,
      });
      await assembled.gate.runsIdle();
    },
    async evidence() {
      const out: CallerEvidenceRecord[] = [];
      for await (const [, entry] of store.scan('evidence/')) if ('principalKey' in (entry.value as object)) out.push(entry.value as CallerEvidenceRecord);
      return out;
    },
  };
}

/** The canonical JSON the gate forwards: keys sorted, the target canonicalised. */
const canonical = (invoice: string, amount: number): string => JSON.stringify({ amount, invoice_id: invoice });

describe('RA-11 (proxy): canonical arguments, and of the caller\'s _meta only what the rules let through (21A-21b)', () => {
  it('RA-11 (proxy): the upstream receives exactly the canonical arguments, directly and through call_tool, and of the caller\'s _meta only the valid traceparent: no forged key of MCPack\'s, no extension the tool doesn\'t allow, no baggage', async () => {
    const up = upstream();
    const d = await enforced(up);
    expect(textOf(await d.session.call('payments.issue_refund', { amount: 500, invoice_id: '  INV-7 ' }, FORGED))).toBe('refunded inv-7 500');
    expect(textOf(await d.session.call('call_tool', { name: 'payments.issue_refund', arguments: { invoice_id: 'Inv-8', amount: 600 } }, FORGED))).toBe(
      'refunded inv-8 600',
    );
    const seen = callsTo(up.log, 'issue_refund');
    expect(seen.map((call) => call.argumentsJson)).toEqual([canonical('inv-7', 500), canonical('inv-8', 600)]);
    // A direct call MCPack didn't name carries no key of MCPack's; enforce forwards the valid traceparent only.
    expect(seen.map((call) => call.meta)).toEqual([{ traceparent: TRACEPARENT }, { traceparent: TRACEPARENT }]);
    expect(JSON.stringify(events(up.log))).not.toMatch(/forged|caller-trace|caller-baggage/);
  }, SPAWN_TIMEOUT);

  it('RA-11 (proxy): on a run on approval the upstream\'s _meta holds only MCPack\'s idempotency key (mcpack-idk2-…) and execution ID, never the caller\'s forged ones', async () => {
    const up = upstream();
    const d = await enforced(up);
    const held = await d.session.json('payments.issue_refund', { invoice_id: ' INV-9', amount: 20_000 }, FORGED);
    expect(held.status).toBe('held');
    expect(callsTo(up.log, 'issue_refund')).toEqual([]);
    await d.approve(held.hold_id as string);

    const [run] = callsTo(up.log, 'issue_refund');
    expect(Object.keys(run!.meta!).sort()).toEqual([EXECUTION_META_KEY, IDEMPOTENCY_META_KEY].sort());
    expect(run!.meta![IDEMPOTENCY_META_KEY]).toMatch(/^mcpack-idk2-[A-Za-z0-9_-]+$/);
    expect(run!.meta![EXECUTION_META_KEY]).toMatch(/^exe_/);
    expect(run!.argumentsJson).toBe(canonical('inv-9', 20_000));
    // The run replays none of the caller's _meta, not even the traceparent a live call forwards (draft 3.6).
    expect(JSON.stringify(events(up.log))).not.toMatch(/forged|caller-trace|caller-baggage/);
    expect(JSON.stringify(events(up.log))).not.toContain(TRACEPARENT);
    // The check-back returns the upstream's answer.
    expect(textOf(await d.session.call('payments.issue_refund', { hold_id: held.hold_id }))).toContain('refunded inv-9 20000');
  }, SPAWN_TIMEOUT);
});

describe('RD-11 (_meta), proxy form', () => {
  it('RD-11 (_meta): the first run and a re-dispatch send the hold\'s one idempotency key and each execution\'s own ID in _meta, never in the arguments, and none of the caller\'s keys', async () => {
    const up = upstream({ failFirst: 'issue_refund' });
    const d = await enforced(up);
    const held = await d.session.json('payments.issue_refund', { invoice_id: 'inv-42', amount: 20_000 }, FORGED);
    const holdId = held.hold_id as string;
    await d.approve(holdId);

    // The first run's tool error leaves an uncertain dead letter (sideEffects 'once').
    const view = (await d.assembled.gate.approvals.deadLetter(OPERATOR, holdId))!;
    expect(view.status).toBe('uncertain');
    const first = view.executions.at(-1)!.id;
    const acted = await d.assembled.gate.approvals.act(OPERATOR, holdId, { action: 'redispatch', executionId: first, statementDigest: view.statementDigest });
    expect(acted).toMatchObject({ ok: true });
    await d.assembled.gate.runsIdle();

    const seen = callsTo(up.log, 'issue_refund');
    expect(seen.map((call) => call.meta![EXECUTION_META_KEY])).toEqual([first, (acted as { newExecutionId: string }).newExecutionId]);
    expect(new Set(seen.map((call) => call.meta![IDEMPOTENCY_META_KEY]))).toEqual(new Set([view.idempotencyKey]));
    expect(view.idempotencyKey).toMatch(/^mcpack-idk2-/);
    expect(seen.map((call) => call.argumentsJson)).toEqual([canonical('inv-42', 20_000), canonical('inv-42', 20_000)]);
    expect(seen[0]!.argumentsJson).not.toContain(view.idempotencyKey!);
    // A run and a re-dispatch send only MCPack's two keys (draft 3.6; MT-8).
    for (const call of seen) expect(Object.keys(call.meta!).sort()).toEqual([EXECUTION_META_KEY, IDEMPOTENCY_META_KEY].sort());
    expect(JSON.stringify(events(up.log))).not.toMatch(/forged|caller-trace|caller-baggage/);
  }, SPAWN_TIMEOUT);
});

// ─── An invalid result from the upstream (20-RV-5, #3) ─────────────────────────

describe('20-RV-5 (#3): a result the upstream sends that the client SDK finds invalid', () => {
  const fixed = (name: string): CallToolResult => ({ content: [{ type: 'text', text: `Tool "${name}" failed: ${INVALID_RESULT_REASON}` }], isError: true });

  it("gets MCPack's fixed invalid-result error, directly and through call_tool, never the client's validator output", async () => {
    const up = upstream({ invalid: 'echo' });
    const session = await connect(await proxy(config(up)));
    const direct = await session.call('payments.echo', { text: 'a' });
    const via = await session.call('call_tool', { name: 'payments.echo', arguments: { text: 'b' } });
    expect([direct, via]).toEqual([fixed('payments.echo'), fixed('payments.echo')]);
    expect(JSON.stringify([direct, via])).not.toContain('CANARY_RV5_PROXY');
    expect(callsTo(up.log, 'echo')).toHaveLength(2);
  }, SPAWN_TIMEOUT);

  it("is the upstream's answer: the backend doesn't mark it as no answer, and a direct call of a tool with a rulebook entry is completed, not uncertain", async () => {
    const up = upstream({ invalid: 'issue_refund' });
    const proxied = await createProxyBackend((readUpstreams([up.config]) as ProxyUpstream));
    cleanups.push(() => proxied.backend.close?.());
    const ctx = Object.freeze({ toolName: 'payments.issue_refund', principal: testPrincipal(), role: 'agent', signal: new AbortController().signal });
    const answered = await proxied.backend.call('payments.issue_refund', { invoice_id: 'inv-1', amount: 1 }, ctx);
    expect(answered).toEqual(fixed('payments.issue_refund'));
    expect(isNoAnswer(answered)).toBe(false);

    const d = await enforced(up);
    expect(await d.session.call('payments.issue_refund', { invoice_id: 'inv-2', amount: 100 })).toEqual(fixed('payments.issue_refund'));
    const phases = (await d.evidence()).filter((record) => record.tool === 'payments.issue_refund').map((record) => record.phase);
    expect(phases.sort()).toEqual(['authorized', 'completed']);
  }, SPAWN_TIMEOUT);
});

// ─── The upstream ID in evidence ───────────────────────────────────────────────

describe('the upstream ID is recorded in evidence', () => {
  it('every evidence record about one of the upstream\'s tools names the upstream, approval and run records included', async () => {
    const up = upstream();
    const d = await enforced(up);
    await d.session.call('payments.issue_refund', { invoice_id: 'inv-1', amount: 100 });
    const held = await d.session.json('payments.issue_refund', { invoice_id: 'inv-2', amount: 20_000 });
    await d.approve(held.hold_id as string);
    const records = (await d.evidence()).filter((record) => record.tool === 'payments.issue_refund');
    expect(records.map((record) => record.phase)).toEqual(expect.arrayContaining(['authorized', 'approval', 'completed']));
    expect(records.every((record) => record.upstream === 'payments')).toBe(true);
    expect(records.every((record) => Object.isFrozen(record))).toBe(true);
  }, SPAWN_TIMEOUT);

  it('withUpstreamEvidence stamps only evidence records whose tool the upstream serves, and keeps the store\'s clock', async () => {
    const clock = createGateClock({ wall: () => 1_000 });
    const memory = createMemoryStateStore({ clock });
    const store = withUpstreamEvidence(memory, (tool) => (tool === 'echo' ? 'payments' : undefined));
    expect((store as unknown as { clock: unknown }).clock).toBe(clock);
    const received: CommitBatch[] = [];
    const bare: StateStore = {
      durability: 'durable',
      sharing: 'host',
      open: () => memory.open(),
      getMany: memory.getMany,
      get: (key, opts) => memory.get(key, opts),
      commit: (batch, opts) => {
        received.push(batch);
        return memory.commit(batch, opts);
      },
      scan: (prefix, opts) => memory.scan(prefix, opts),
      close: () => memory.close(),
    };
    expect(withUpstreamEvidence(bare, () => 'x')).not.toHaveProperty('clock');
    expect([store.durability, store.sharing]).toEqual([memory.durability, memory.sharing]);
    await store.open();
    const record = (tool: string, decisionId: string): CallerEvidenceRecord =>
      buildCallerEvidence({
        ts: 1,
        phase: 'authorized',
        decisionId,
        principalKey: UNCHAINED as never,
        role: null,
        tool,
        argHash: null,
        outcome: 'allow',
        rulesFired: [],
        planId: null,
        holdId: null,
        policyHash: UNCHAINED,
        facts: null,
      });
    expect(await store.commit(withRecords({ put: { 'other/key': { tool: 'echo' } } }, { evidence: [record('echo', 'd1'), record('declare_intent', 'd2')] }))).toEqual({
      ok: true,
    });
    expect((await store.get<CallerEvidenceRecord>('evidence/d1/authorized'))!.value.upstream).toBe('payments');
    expect((await store.get<CallerEvidenceRecord>('evidence/d2/authorized'))!.value).not.toHaveProperty('upstream');
    expect((await store.get<Json>('other/key'))!.value).toEqual({ tool: 'echo' });
    const keysSeen: string[] = [];
    for await (const [key] of store.scan('evidence/')) keysSeen.push(key);
    expect(keysSeen.sort()).toEqual(['evidence/d1/authorized', 'evidence/d2/authorized']);
    // A batch without an upstream record goes through as it is.
    const plain = { put: { 'evidence/d3/denied': null, 'x/y': 1 } };
    await withUpstreamEvidence(bare, () => 'x').commit(plain);
    expect(received).toEqual([plain]);
    expect(received[0]).toBe(plain);
    await store.close();
  });
});

// ─── Startup failures ──────────────────────────────────────────────────────────

describe('startup failures stop the upstream and echo nothing it was started with', () => {
  it('a command that cannot be started is refused with the upstream ID and the error code only', async () => {
    const error = (await createMCPackProxy({
      allowAll: true,
      upstreams: [{ id: 'payments', transport: 'stdio', command: 'mcpack-px-no-such-command', args: ['--token=px-fake-secret-value'] }],
    }).catch((caught: unknown) => caught)) as Error;
    expect(error.message).toBe('MCPack: upstream "payments" could not be started (ENOENT).');
    expect(`${error.message} ${String(error.cause)}`).not.toMatch(/px-fake-secret-value|mcpack-px-no-such-command/);
  }, SPAWN_TIMEOUT);

  it('a missing working directory is refused as a start failure', async () => {
    const up = upstream();
    await expect(createMCPackProxy({ allowAll: true, upstreams: [{ ...up.config, cwd: join(dir, 'missing') }] })).rejects.toThrow(
      'MCPack: upstream "payments" could not be started (ENOENT).',
    );
    expect(existsSync(up.log)).toBe(false);
  }, SPAWN_TIMEOUT);

  it.each(['exit-early', 'exit-on-initialize', 'error-on-initialize'])(
    'an upstream that fails the handshake (%s) is refused, and its process is gone when the promise rejects',
    async (mode) => {
      const up = upstream({ mode });
      await expect(createMCPackProxy({ allowAll: true, upstreams: [up.config] })).rejects.toThrow(
        'MCPack: upstream "payments" did not complete the MCP initialize handshake: it exited, closed its output or refused.',
      );
      expect(alive(pidOf(up.log))).toBe(false);
    },
    SPAWN_TIMEOUT,
  );

  it.each([
    ['no tools', 'no-tools', { allowAll: true }, 'MCPack: no tools found on upstream "payments".'],
    ['a tool declaring a reserved argument', 'reserved-argument', { allowAll: true }, 'MCPack: tool "payments.pay" declares reserved argument "plan_handle"; rename it.'],
    ['a tool name no tool may have', 'star-name', { allowAll: true }, 'MCPack: upstream "payments": tools[5].name has a "*", which no tool name may hold; rename the tool.'],
    ['a defaultRole that is not a role', 'normal', { roles: ROLES, defaultRole: 'auditor' }, '"auditor"'],
    [
      'enforce mode with a rulebook and no journal (D-18-07; 19-07)',
      'normal',
      { roles: ROLES, defaultRole: 'agent', rulebook: RULEBOOK, keys: keys() },
      'MCPack: config.journal.dir is required when a rulebook or a risk engine is configured, in watch and enforce mode: quotas, holds and evidence are kept on disk.',
    ],
  ])('a refusal after the upstream started (%s) stops it before the promise rejects', async (_label, mode, extra, message) => {
    const up = upstream({ mode });
    await expect(createMCPackProxy({ ...(extra as MCPackConfig), upstreams: [up.config] })).rejects.toThrow(message);
    expect(alive(pidOf(up.log))).toBe(false);
  }, SPAWN_TIMEOUT);

  it('a start failure without an error code names only the upstream', async () => {
    await expect(createProxyBackend({ id: 'payments', command: 'node\u0000', args: [], env: [], secretFiles: [] })).rejects.toThrow(
      new Error('MCPack: upstream "payments" could not be started.'),
    );
  });

  it('the shared client half rethrows a connect failure as it is when no mapper is given (wrap mode)', async () => {
    const failing: Transport = {
      start: () => Promise.reject(new Error('transport refused')),
      send: async () => undefined,
      close: async () => undefined,
    };
    await expect(
      connectClientBackend(new Client({ name: 'proxy-test', version: '1.0.0' }), failing, {
        noTools: 'none',
        defaultServerInfo: { name: 'x', version: '1' },
      }),
    ).rejects.toThrow('transport refused');
  });

  it('without the client package, proxy mode is refused before anything is started', async () => {
    const up = upstream();
    await expect(createProxyBackend((readUpstreams([up.config]) as ProxyUpstream), { importClient: () => Promise.reject(new Error('missing')) })).rejects.toThrow(
      PROXY_PEER_MISSING,
    );
    await expect(createProxyBackend((readUpstreams([up.config]) as ProxyUpstream), { importClient: async () => ({}) })).rejects.toThrow(PROXY_PEER_MISSING);
    expect(existsSync(up.log)).toBe(false);
  });
});

// ─── Lifecycle ─────────────────────────────────────────────────────────────────

describe('the upstream\'s lifecycle', () => {
  it('destroy() stops the upstream: its PID is gone', async () => {
    const up = upstream();
    const surface = await proxy(config(up));
    const session = await connect(surface);
    expect(textOf(await session.call('payments.echo', { text: 'x' }))).toContain('"x"');
    const pid = pidOf(up.log);
    expect(alive(pid)).toBe(true);
    surface.handle.destroy();
    await expectGone(pid);
    // It was asked to stop by the end of its stdin, not killed.
    await vi.waitFor(() => expect(events(up.log).map((event) => event.event)).toContain('stdin-end'));
    expect(events(up.log).map((event) => event.event)).not.toContain('sigterm');
  }, SPAWN_TIMEOUT);

  it('an upstream that dies mid-run fails the call in flight and every later call as Tool "<name>" failed; it is not restarted, and the gate stays up', async () => {
    const up = upstream();
    const surface = await proxy(config(up));
    const session = await connect(surface);
    const pid = pidOf(up.log);
    const died = await session.call('payments.die');
    expect(died.isError).toBe(true);
    expect(textOf(died)).toMatch(/^Tool "payments\.die" failed: /);
    await expectGone(pid);
    const later = await session.call('payments.echo', { text: 'after' });
    expect(later.isError).toBe(true);
    expect(textOf(later)).toMatch(/^Tool "payments\.echo" failed: /);
    expect(((await session.json('search_tools', { query: 'echo' })) as { tools: unknown[] }).tools.length).toBeGreaterThan(0);
    expect(events(up.log).filter((event) => event.event === 'start')).toHaveLength(1);
  }, SPAWN_TIMEOUT);

  it('an upstream that ignores the end of its stdin and SIGTERM is killed; close resolves once its PID is gone (a short grace for stdin, a long one for SIGTERM, so a slow child has time to log it)', async () => {
    const up = upstream({ mode: 'stubborn' });
    const proxied = await createProxyBackend((readUpstreams([up.config]) as ProxyUpstream), { transport: { closeGraceMs: 150, termGraceMs: 5_000 } });
    const pid = pidOf(up.log);
    expect(proxied.transport.pid).toBe(pid);
    await proxied.backend.close?.();
    expect(alive(pid)).toBe(false);
    expect(proxied.transport.pid).toBeUndefined();
    expect(events(up.log).map((event) => event.event)).toEqual(expect.arrayContaining(['stdin-end', 'sigterm']));
  }, SPAWN_TIMEOUT);
});

// ─── MCPack's upstream transport ───────────────────────────────────────────────

describe('UpstreamStdioTransport', () => {
  const node = (script: string, extra: Partial<UpstreamStdioOptions> = {}): UpstreamStdioTransport => {
    const transport = new UpstreamStdioTransport({ command: process.execPath, args: ['-e', script], env: upstreamEnv([]), ...extra });
    cleanups.push(() => transport.close());
    return transport;
  };
  const watch = (transport: UpstreamStdioTransport) => {
    const seen = { messages: [] as JSONRPCMessage[], errors: [] as string[], closes: 0 };
    transport.onmessage = (message) => void seen.messages.push(message);
    transport.onerror = (error) => void seen.errors.push(error.message);
    transport.onclose = () => void (seen.closes += 1);
    return seen;
  };
  const method = (message: JSONRPCMessage): string => (message as { method: string }).method;
  const KEEP_ALIVE = 'process.stdin.resume(); process.stdin.on("end", () => process.exit(0));';

  it('frames messages across reads, with CRLF and empty lines; a 40 KB message grows the buffer; lines that are not UTF-8, JSON or JSON-RPC are skipped with fixed errors that never repeat them', async () => {
    const big = 'a'.repeat(40_000);
    const transport = node(
      `${KEEP_ALIVE}
       const w = (s) => process.stdout.write(s);
       w('{"jsonrpc":"2.0","met');
       setTimeout(() => {
         w('hod":"a"}\\r\\n\\n');
         w(Buffer.from([0xff, 0xfe, 0x0a]));
         w('not json px-line-secret\\n');
         w('{"no":"rpc","px":"px-line-secret"}\\n');
         w('[1]\\n');
         w('{"jsonrpc":"2.0","method":"big","params":{"s":"${big}"}}\\n{"jsonrpc":"2.0","method":"b"}\\n');
       }, 20);`,
    );
    const seen = watch(transport);
    await transport.start();
    await vi.waitFor(() => expect(seen.messages.map(method)).toEqual(['a', 'big', 'b']), { timeout: 20_000 });
    expect(seen.errors).toEqual([
      'MCPack: the upstream sent a line that is not UTF-8; it was skipped.',
      'MCPack: the upstream sent a line that is not JSON; it was skipped.',
      'MCPack: the upstream sent a line that is not a JSON-RPC message; it was skipped.',
      'MCPack: the upstream sent a line that is not a JSON-RPC message; it was skipped.',
    ]);
    expect(seen.errors.join(' ')).not.toContain('px-line-secret');
    const pid = transport.pid!;
    await transport.close();
    expect(alive(pid)).toBe(false);
    expect(seen.closes).toBe(1);
  }, SPAWN_TIMEOUT);

  it('a message over the limit closes the transport and stops the child; nothing it sends while closing is read (short grace: the child ignores the end of its stdin)', async () => {
    const transport = node(
      `process.stdin.resume();
       const w = (s) => process.stdout.write(s);
       w('{"jsonrpc":"2.0","method":"ok"}\\n' + 'x'.repeat(100) + '\\n{"jsonrpc":"2.0","method":"after"}\\n');
       setInterval(() => w('{"jsonrpc":"2.0","method":"late"}\\n'), 10);`,
      { maxMessageBytes: 64, closeGraceMs: 200, termGraceMs: 5_000 },
    );
    const seen = watch(transport);
    await transport.start();
    const pid = transport.pid!;
    await vi.waitFor(() => expect(seen.closes).toBe(1), { timeout: 20_000 });
    expect(seen.messages.map(method)).toEqual(['ok']);
    expect(seen.errors).toEqual(['MCPack: the upstream sent a message over 64 bytes; closing it.']);
    expect(alive(pid)).toBe(false);
    await expect(transport.send({ jsonrpc: '2.0', method: 'x' })).rejects.toThrow('MCPack: the upstream is not connected.');
  }, SPAWN_TIMEOUT);

  it('sends one line per message; an onmessage that throws is reported, not thrown', async () => {
    const transport = node('process.stdin.pipe(process.stdout);');
    const seen = watch(transport);
    transport.onmessage = (message) => {
      seen.messages.push(message);
      // Not an Error: reported as one, with its text.
      throw 'handler failed';
    };
    await expect(transport.send({ jsonrpc: '2.0', method: 'early' })).rejects.toThrow('MCPack: the upstream is not connected.');
    await transport.start();
    await transport.send({ jsonrpc: '2.0', method: 'ping', id: 1 });
    await vi.waitFor(() => expect(seen.messages).toEqual([{ jsonrpc: '2.0', method: 'ping', id: 1 }]), { timeout: 20_000 });
    expect(seen.errors).toEqual(['handler failed']);
    await expect(transport.start()).rejects.toThrow('MCPack: the upstream transport was already started.');
  }, SPAWN_TIMEOUT);

  it('a child that exits by itself closes the transport once; close() then resolves; a child holding no one else\'s output ends at once', async () => {
    const transport = node('process.exit(0);');
    const seen = watch(transport);
    await transport.start();
    await vi.waitFor(() => expect(seen.closes).toBe(1), { timeout: 20_000 });
    expect(transport.pid).toBeUndefined();
    await transport.close();
    await transport.close();
    expect(seen.closes).toBe(1);
  }, SPAWN_TIMEOUT);

  it('when another process still holds the child\'s output after it exits, onclose comes after the grace (short: the subject is the grace); the test then kills that process', async () => {
    // The grandchild's PID goes to a file in this test's temp dir before the child exits, so the
    // test can always find it; a cleanup registered before anything starts kills it if the test fails.
    const pidFile = join(dir, `grandchild-${randomBytes(6).toString('hex')}.pid`);
    const grandchildOf = (): number | undefined => (existsSync(pidFile) ? Number(readFileSync(pidFile, 'utf8')) : undefined);
    cleanups.push(async () => {
      const pid = grandchildOf();
      if (pid === undefined) return;
      if (alive(pid)) process.kill(pid, 'SIGKILL');
      await expectGone(pid);
    });
    const transport = node(
      `const g = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: ['ignore', 'inherit', 'ignore'] });
       require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(g.pid));
       process.exit(0);`,
      { closeGraceMs: 200 },
    );
    const seen = watch(transport);
    await transport.start();
    await vi.waitFor(() => expect(seen.closes).toBe(1), { timeout: 20_000 });
    const grandchild = grandchildOf()!;
    // It still held the child's output when the transport gave up waiting for it.
    expect(alive(grandchild)).toBe(true);
    process.kill(grandchild, 'SIGKILL');
    await expectGone(grandchild);
  }, SPAWN_TIMEOUT);

  it('SIGTERM stops a child that ignores the end of its stdin (short grace: the subject is the escalation)', async () => {
    const transport = node('process.stdin.resume(); setInterval(() => {}, 1000);', { closeGraceMs: 100, termGraceMs: 5_000 });
    await transport.start();
    const pid = transport.pid!;
    const started = Date.now();
    await transport.close();
    expect(alive(pid)).toBe(false);
    expect(Date.now() - started).toBeLessThan(5_000);
  }, SPAWN_TIMEOUT);

  it('a command that cannot be spawned rejects with UpstreamStartError carrying the code only', async () => {
    const transport = node('', { command: 'mcpack-px-no-such-command', args: ['--token=px-fake-secret-value'] });
    const seen = watch(transport);
    const error = (await transport.start().catch((caught: unknown) => caught)) as UpstreamStartError;
    expect(error).toBeInstanceOf(UpstreamStartError);
    expect(error.code).toBe('ENOENT');
    expect(error.message).toBe('MCPack: the upstream could not be started (ENOENT).');
    expect(error.cause).toBeUndefined();
    expect(seen.closes).toBe(1);
    await transport.close();
    expect(seen.closes).toBe(1);

    const invalid = node('', { command: 'node\u0000' });
    const thrown = (await invalid.start().catch((caught: unknown) => caught)) as UpstreamStartError;
    expect(thrown).toBeInstanceOf(UpstreamStartError);
    expect(thrown.code).toBeUndefined();
    expect(thrown.message).toBe('MCPack: the upstream could not be started.');
  });

  it('a write to a child that closed its stdin rejects the send and is reported, never thrown', async () => {
    const transport = node('require("node:fs").closeSync(0); setInterval(() => {}, 1000);', { closeGraceMs: 100 });
    const seen = watch(transport);
    await transport.start();
    const pid = transport.pid!;
    await vi.waitFor(
      async () => {
        await expect(transport.send({ jsonrpc: '2.0', method: 'ping', id: 1 })).rejects.toThrow();
      },
      { timeout: 20_000 },
    );
    expect(seen.errors.length).toBeGreaterThan(0);
    await transport.close();
    expect(alive(pid)).toBe(false);
  }, SPAWN_TIMEOUT);

  it('close before start ends it for good: onclose once, and start is refused', async () => {
    const transport = node(KEEP_ALIVE);
    const seen = watch(transport);
    await transport.close();
    expect(seen.closes).toBe(1);
    await expect(transport.start()).rejects.toThrow('MCPack: the upstream transport is closed.');
    expect(transport.pid).toBeUndefined();
  });
});

describe('21A-03: the environment the upstream was started with reaches the fingerprint (draft §1.7)', () => {
  const NAME = 'PX_FP_FORWARDED';

  it('createProxyBackend answers the environment as upstreamEnv built it: PATH and the listed names that are set', async () => {
    setEnv(NAME, 'value-one');
    const up = upstream({ env: [NAME, 'PX_FP_UNSET'] });
    delete process.env['PX_FP_UNSET'];
    const proxied = await createProxyBackend((readUpstreams([up.config]) as ProxyUpstream));
    cleanups.push(() => proxied.backend.close?.());
    expect(proxied.forwardedEnv).toEqual(upstreamEnv([NAME, 'PX_FP_UNSET']));
    expect(Object.keys(proxied.forwardedEnv)[0]).toBe('PATH');
    expect(proxied.forwardedEnv[NAME]).toBe('value-one');
    expect(Object.isFrozen(proxied.forwardedEnv)).toBe(true);
  }, SPAWN_TIMEOUT);

  it('a proxy with keys makes its fingerprint with that environment, and the same one without keys has none to give', async () => {
    setEnv(NAME, 'value-two');
    const up = upstream({ env: [NAME] });
    const calls = vi.mocked(configFingerprint).mock.calls;
    const before = calls.length;
    const surface = await createMCPackProxy({ allowAll: true, keys: keys(), upstreams: [up.config] });
    cleanups.push(() => surface.handle.destroy());
    expect(calls.length).toBe(before + 1);
    const { servers } = calls[before]![2]!;
    expect([...servers!.keys()]).toEqual([up.config.id]);
    const { forwardedEnv } = servers!.get(up.config.id)!;
    expect(forwardedEnv).toEqual(upstreamEnv([NAME]));
    expect(forwardedEnv![NAME]).toBe('value-two');
    // A keyless proxy (no journal either) still starts; its fingerprint is made without keys, holding only the label.
    const keyless = await createMCPackProxy({ allowAll: true, upstreams: [upstream({ env: [NAME] }).config] });
    cleanups.push(() => keyless.handle.destroy());
    expect(calls.at(-1)![2]).toBeUndefined();
  }, SPAWN_TIMEOUT);
});

// ─── 21A-09b: the startup order (draft §1.5; MODE) ──────────────────────────────

describe('21A-09b: nothing starts and no credential is read until the check has spoken', () => {
  const startsOf = (log: string): number => events(log).filter((event) => event.event === 'start').length;

  /** What happened, in order, with the upstream's start count at each point. */
  function probe(log: string): { readonly order: string[]; readonly keys: KeyProvider } {
    const order: string[] = [];
    checkProbe.onCheck = () => order.push(`check:${startsOf(log)}`);
    const keys: KeyProvider = {
      name: 'counting',
      load: async (purpose: KeyPurpose) => {
        order.push(`keys:${purpose}:${startsOf(log)}`);
        return { active: { id: 'k1', key: new Uint8Array(randomBytes(32)) }, retired: [] };
      },
    };
    return { order, keys };
  }

  afterEach(() => {
    checkProbe.onCheck = undefined;
    vi.mocked(runEnforceCheck).mockClear();
  });

  it('a failed enforce check starts no upstream and loads no key (a counting upstream: zero starts)', async () => {
    const up = upstream();
    const { order, keys } = probe(up.log);
    await expect(startProxy({ allowAll: true, enforce: enforceFixture(), keys, upstreams: [up.config] })).rejects.toThrow(
      /^MCPack: config\.enforce is given, but the separate-OS-user check failed: /,
    );
    expect(order).toEqual(['check:0']);
    expect(events(up.log)).toEqual([]);
    // The public entry point can't pass the seam, so it fails closed the same way.
    await expect(createMCPackProxy({ allowAll: true, enforce: enforceFixture(), keys, upstreams: [up.config] })).rejects.toThrow(/separate-OS-user check failed/);
    expect(events(up.log)).toEqual([]);
    expect(order).toEqual(['check:0', 'check:0']);
  }, SPAWN_TIMEOUT);

  it('a key file named in the configuration is not opened when the check fails', async () => {
    const { fileKeyProvider } = await import('../src/keys/file-provider.js');
    const up = upstream();
    // The file does not exist: opening it would fail with the reader's text, not the check's (`secrets` names the path).
    const keys = fileKeyProvider({ path: join(dir, `${randomBytes(4).toString('hex')}-missing-keys.json`) });
    const error = await startProxy({ allowAll: true, enforce: enforceFixture(), keys, upstreams: [up.config] }).then(() => undefined, (e: unknown) => e as Error);
    expect(error?.message).toMatch(/^MCPack: config\.enforce is given, but the separate-OS-user check failed: /);
    // (The check itself may name a path it can't examine on this machine, ENOENT included: 21A-13b's upstream check.)
    expect(error?.message).not.toMatch(/failed to load|the key file/);
    expect(events(up.log)).toEqual([]);
  }, SPAWN_TIMEOUT);

  it('with the seam the order is the draft\'s: the check, then the upstream starts, then the keys load', async () => {
    const up = upstream();
    const { order, keys } = probe(up.log);
    const surface = await startProxy({ allowAll: true, enforce: enforceFixture(), keys, upstreams: [up.config] }, { enforceIo: HEALTHY_IO });
    cleanups.push(() => surface.handle.destroy());
    expect(order[0]).toBe('check:0');
    expect(order.slice(1).every((line) => line.startsWith('keys:') && line.endsWith(':1'))).toBe(true);
    expect(order.length).toBeGreaterThan(1);
    expect(vi.mocked(runEnforceCheck)).toHaveBeenCalledTimes(1);
    expect(startsOf(up.log)).toBe(1);
  }, SPAWN_TIMEOUT);

  it('the check runs once: assemble does not repeat what the entry point did', async () => {
    const up = upstream();
    const surface = await startProxy({ allowAll: true, enforce: enforceFixture(), upstreams: [up.config] }, { enforceIo: HEALTHY_IO });
    cleanups.push(() => surface.handle.destroy());
    expect(vi.mocked(runEnforceCheck)).toHaveBeenCalledTimes(1);
  }, SPAWN_TIMEOUT);

  it('an unknown key, a bad upstream entry and a malformed config.enforce are refused with nothing started', async () => {
    const up = upstream();
    const bad: Array<[string, Record<string, unknown>, RegExp]> = [
      ['an unknown key', { surprise: 1 }, /unknown key "surprise"/],
      ['config.mode', { mode: 'watch' }, /config\.mode/],
      ['a malformed config.enforce', { enforce: { launcher: 7 } }, /config\.enforce/],
    ];
    for (const [label, extra, text] of bad) {
      await expect(startProxy({ allowAll: true, ...extra, upstreams: [up.config] } as unknown as MCPackProxyConfig), label).rejects.toThrow(text);
    }
    await expect(startProxy({ allowAll: true, upstreams: [{ ...up.config, command: '' }] })).rejects.toThrow(/command/);
    expect(events(up.log)).toEqual([]);
    expect(vi.mocked(runEnforceCheck)).not.toHaveBeenCalled();
  }, SPAWN_TIMEOUT);

  it('a deployment that names only a manifest, a rulebook or a risk engine runs the check before its upstream starts (watch: the results are the report, not a refusal)', async () => {
    const named: Array<[string, Record<string, unknown>]> = [
      ['a manifest', { manifest: { file: join(dir, 'no-such-manifest.json'), hash: `sha384:${'a'.repeat(96)}` } }],
      ['a rulebook', { rulebook: { version: 1, tools: {} } }],
      ['a risk engine', { riskEngine: { name: 'engine', version: '1', evaluateCall: () => ({}) } }],
    ];
    for (const [label, extra] of named) {
      const up = upstream();
      const { order } = probe(up.log);
      // Refused later, at assembly (no journal, no usable manifest): the upstream the earlier steps started is stopped.
      await expect(startProxy({ allowAll: true, ...extra, upstreams: [up.config] } as unknown as MCPackProxyConfig), label).rejects.toThrow(/^MCPack: /);
      expect(order[0], label).toBe('check:0');
      expect(startsOf(up.log), label).toBe(1);
    }
    expect(vi.mocked(runEnforceCheck)).toHaveBeenCalledTimes(3);
  }, SPAWN_TIMEOUT);

  it('a deployment that names none of the four runs no check', async () => {
    const up = upstream();
    const surface = await startProxy({ allowAll: true, upstreams: [up.config] });
    cleanups.push(() => surface.handle.destroy());
    expect(vi.mocked(runEnforceCheck)).not.toHaveBeenCalled();
    expect(startsOf(up.log)).toBe(1);
  }, SPAWN_TIMEOUT);

  it('a refusal at assembly stops the upstream the earlier step started', async () => {
    const up = upstream();
    await expect(startProxy({ allowAll: true, roles: { agent: ['x'] }, upstreams: [up.config] } as unknown as MCPackProxyConfig)).rejects.toThrow(/^MCPack: /);
    expect(startsOf(up.log)).toBe(1);
    // afterEach checks that its PID is gone.
  }, SPAWN_TIMEOUT);
});

// ─── 21A-13a: secretFiles (draft §1.3, §1.5 step 3, A-27) ───────────────────────

describe('21A-13a: a proxy upstream\'s credentials come only from files the gate checked (secretFiles)', () => {
  const startsOf = (log: string): number => events(log).filter((event) => event.event === 'start').length;

  /** A secret built at run time, never a literal. */
  const secretValue = (): string => `px-secret-${randomBytes(12).toString('hex')}`;

  /** A private directory (0700) under the test's directory. */
  function privateDir(): string {
    const made = join(dir, `secrets-${randomBytes(6).toString('hex')}`);
    mkdirSync(made, { mode: 0o700 });
    chmodSync(made, 0o700);
    return made;
  }

  /** A secret file (0600 unless told) in a private directory. */
  function secretFile(content: string | Uint8Array, mode = 0o600, name = 'token'): string {
    const path = join(privateDir(), name);
    writeFileSync(path, content, { mode });
    chmodSync(path, mode);
    return path;
  }

  /** An upstream entry naming `files` as its secretFiles. */
  function withSecrets(up: Upstream, files: Record<string, string>, extra: Partial<UpstreamConfig> = {}): UpstreamConfig {
    return { ...up.config, ...extra, secretFiles: files };
  }

  /** startProxy's refusal, as text; nothing may have started. */
  async function refusal(config: MCPackProxyConfig, internal: Parameters<typeof startProxy>[1] = {}): Promise<string> {
    const error = await startProxy(config, internal).then(
      (surface) => {
        cleanups.push(() => surface.handle.destroy());
        return undefined;
      },
      (caught: unknown) => caught as Error,
    );
    expect(error, 'startup should have been refused').toBeInstanceOf(Error);
    return error!.message;
  }

  afterEach(() => {
    vi.mocked(runEnforceCheck).mockClear();
  });

  it('a Map or a class instance as secretFiles is refused, never read as empty, and nothing starts', async () => {
    const path = secretFile(`${secretValue()}\n`);
    class Files {
      #held = { UPSTREAM_TOKEN: path };
    }
    for (const given of [new Map([['UPSTREAM_TOKEN', path]]), new Files()]) {
      const up = upstream();
      const entry = { ...up.config, secretFiles: given as unknown as Record<string, string> };
      expect(await refusal({ ...config(up), upstreams: [entry] })).toBe(
        'MCPack: config.upstreams[0].secretFiles must be an object of variable names to absolute paths, but it is a class instance.',
      );
      expect(startsOf(up.log)).toBe(0);
    }
  }, SPAWN_TIMEOUT);

  it('an object with no prototype is a plain object', () => {
    const files = Object.assign(Object.create(null) as Record<string, string>, { A_TOKEN: '/x/token' });
    const read = readUpstreams([{ ...upstream().config, secretFiles: files }]) as ProxyUpstream;
    expect(read.secretFiles).toEqual([{ name: 'A_TOKEN', path: '/x/token' }]);
  });

  it('the value reaches the upstream\'s environment, after PATH and the listed names; never MCPack\'s own environment, nor any process\'s arguments', async () => {
    const value = secretValue();
    setEnv('PX_LISTED', 'listed');
    const up = upstream({ env: ['PX_LISTED'] });
    const path = secretFile(`${value}\n`);
    const surface = await proxy({ ...config(up), upstreams: [withSecrets(up, { UPSTREAM_TOKEN: path }, { env: ['PX_LISTED'] })] });
    const report = await ENV_REPORT(await connect(surface));
    expect(report.keys).toEqual(childNames(['PATH', 'PX_LISTED', 'UPSTREAM_TOKEN']));
    expect(report.env.UPSTREAM_TOKEN).toBe(value);
    expect(process.env.UPSTREAM_TOKEN).toBeUndefined();
    expect(JSON.stringify(process.env)).not.toContain(value);
    if (process.platform === 'linux') {
      const pid = pidOf(up.log);
      // The launch made one process: the upstream, started without a shell. Its arguments and MCPack's hold no secret;
      // its environment does (the positive control).
      expect(readFileSync(`/proc/${pid}/cmdline`, 'utf8')).not.toContain(value);
      expect(readFileSync('/proc/self/cmdline', 'utf8')).not.toContain(value);
      expect(readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0')).toContain(`UPSTREAM_TOKEN=${value}`);
    }
  }, SPAWN_TIMEOUT);

  it('the fingerprint gets each file\'s name, path and bytes (keyed there); the environment it gets holds no secret; the bytes are zeroed once startup settles', async () => {
    const value = secretValue();
    const up = upstream();
    const path = secretFile(`${value}\r\n`);
    const actual = await vi.importActual<typeof import('../src/manifest/fingerprint.js')>('../src/manifest/fingerprint.js');
    let seen: { name: string; path: string; bytes: string }[] | undefined;
    let forwarded: Readonly<Record<string, string>> | undefined;
    let held: Uint8Array[] = [];
    vi.mocked(configFingerprint).mockImplementationOnce((assembled, deploymentKeys, options) => {
      const [values] = [...options!.servers!.values()];
      seen = values!.secretFiles?.map((file) => ({ name: file.name, path: file.path, bytes: Buffer.from(file.bytes).toString('utf8') }));
      held = values!.secretFiles?.map((file) => file.bytes) ?? [];
      forwarded = values!.forwardedEnv;
      return actual.configFingerprint(assembled, deploymentKeys, options);
    });
    const surface = await createMCPackProxy({ allowAll: true, keys: keys(), upstreams: [withSecrets(up, { UPSTREAM_TOKEN: path })] });
    cleanups.push(() => surface.handle.destroy());
    expect(seen).toEqual([{ name: 'UPSTREAM_TOKEN', path, bytes: `${value}\r\n` }]);
    expect(forwarded).toEqual(upstreamEnv([]));
    expect(JSON.stringify(forwarded)).not.toContain(value);
    expect(held).toHaveLength(1);
    expect(held[0]!.every((byte) => byte === 0)).toBe(true);
  }, SPAWN_TIMEOUT);

  it('the transport keeps no secret once the child has spawned, and forwardedEnv never had one', async () => {
    const value = secretValue();
    const up = upstream();
    const proxied = await createProxyBackend((readUpstreams([up.config]) as ProxyUpstream), { secrets: [{ name: 'UPSTREAM_TOKEN', value }] });
    cleanups.push(() => proxied.backend.close?.());
    expect(proxied.forwardedEnv).toEqual(upstreamEnv([]));
    const kept = (proxied.transport as unknown as { options: { env: Record<string, string> } }).options.env;
    expect(kept).toEqual(upstreamEnv([]));
    expect(JSON.stringify(kept)).not.toContain(value);
    if (process.platform === 'linux') expect(readFileSync(`/proc/${pidOf(up.log)}/environ`, 'utf8')).toContain(`UPSTREAM_TOKEN=${value}`);
  }, SPAWN_TIMEOUT);

  it('a link, a shared mode, another owner, not a regular file, a missing file, over 4,096 bytes and a line break each refuse startup with their text, never the content, with nothing started', async () => {
    const value = secretValue();
    const real = secretFile(value);
    const link = join(privateDir(), 'link');
    symlinkSync(real, link);
    const shared = secretFile(value, 0o644);
    const groupOnly = secretFile(value, 0o640);
    const directory = privateDir();
    const missing = join(privateDir(), 'missing');
    const long = secretFile(`${value}${'x'.repeat(SECRET_FILE_MAX_BYTES)}`);
    const broken = secretFile(`${value}\n${value}\n`);
    const cases: Array<[string, string, string]> = [
      [link, 'is a symbolic link', 'link'],
      [shared, 'is readable or writable by group or others (mode 644)', 'mode 0644'],
      [groupOnly, 'is readable or writable by group or others (mode 640)', 'mode 0640'],
      [directory, 'is not a regular file', 'a directory'],
      [missing, "can't be read (ENOENT)", 'missing'],
      [long, 'is over 4,096 bytes', 'over-long'],
      [broken, 'holds a NUL or a line break', 'an inner line break'],
    ];
    for (const [path, reason, label] of cases) {
      const up = upstream();
      const message = await refusal({ allowAll: true, upstreams: [withSecrets(up, { UPSTREAM_TOKEN: path })] });
      expect(message, label).toBe(`MCPack: upstream "payments": secret file for UPSTREAM_TOKEN (${path}) ${reason}; see docs/proxy.md.`);
      expect(message, label).not.toContain(value);
      expect(startsOf(up.log), label).toBe(0);
    }
    // Another owner: the file is this user's, so the process claims to be another (as the evidence sink's test does).
    const up = upstream();
    const owned = secretFile(value);
    const spy = vi.spyOn(process, 'getuid').mockReturnValue(process.getuid!() + 1);
    const message = await refusal({ allowAll: true, upstreams: [withSecrets(up, { UPSTREAM_TOKEN: owned })] });
    spy.mockRestore();
    expect(message).toBe(`MCPack: upstream "payments": secret file for UPSTREAM_TOKEN (${owned}) is not owned by the user running MCPack; see docs/proxy.md.`);
    expect(startsOf(up.log)).toBe(0);
  }, SPAWN_TIMEOUT);

  it('a path is shown escaped; a read that fails without a code says error', () => {
    const odd = join(privateDir(), 'to\u202eken');
    expect(() => readSecretFiles((readUpstreams([withSecrets(upstream(), { UPSTREAM_TOKEN: odd })]) as ProxyUpstream))).toThrow(
      `MCPack: upstream "payments": secret file for UPSTREAM_TOKEN (${odd.replace('\u202e', '\\u{202e}')}) can't be read (ENOENT); see docs/proxy.md.`,
    );
    // fs's own lstatSync, swapped for one read (the built-in module's exports synced both ways), throws without a code.
    const fsModule = createRequire(import.meta.url)('node:fs') as { lstatSync: typeof import('node:fs').lstatSync };
    const path = secretFile('value');
    const original = fsModule.lstatSync;
    fsModule.lstatSync = (() => {
      throw 5;
    }) as typeof fsModule.lstatSync;
    syncBuiltinESMExports();
    try {
      expect(() => readSecretFiles((readUpstreams([withSecrets(upstream(), { UPSTREAM_TOKEN: path })]) as ProxyUpstream))).toThrow(
        `MCPack: upstream "payments": secret file for UPSTREAM_TOKEN (${path}) can't be read (error); see docs/proxy.md.`,
      );
    } finally {
      fsModule.lstatSync = original;
      syncBuiltinESMExports();
    }
    expect(readSecretFiles((readUpstreams([withSecrets(upstream(), { UPSTREAM_TOKEN: path })]) as ProxyUpstream))[0]!.value).toBe('value');
  });

  it('the contents: up to 4,096 bytes; one trailing \\n or \\r\\n removed; any other line break, a NUL or bytes that aren\'t UTF-8 refused; the files read earlier are zeroed on a refusal', () => {
    const read = (content: string | Uint8Array): string => {
      const [first] = readSecretFiles((readUpstreams([withSecrets(upstream(), { UPSTREAM_TOKEN: secretFile(content) })]) as ProxyUpstream));
      return first!.value;
    };
    const refused = (content: string | Uint8Array): string => {
      try {
        read(content);
      } catch (error: unknown) {
        return (error as Error).message.replace(/^.*\) /, '');
      }
      return 'read';
    };
    const max = 'a'.repeat(SECRET_FILE_MAX_BYTES);
    expect(SECRET_FILE_MAX_BYTES).toBe(4_096);
    expect(read(max)).toBe(max);
    expect(refused(`${max}a`)).toBe('is over 4,096 bytes; see docs/proxy.md.');
    // The limit is the file's: a full value and its line break are one byte over.
    expect(refused(`${max}\n`)).toBe('is over 4,096 bytes; see docs/proxy.md.');
    expect(read(`${max.slice(1)}\n`)).toBe(max.slice(1));
    expect(read('value\n')).toBe('value');
    expect(read('value\r\n')).toBe('value');
    expect(read('')).toBe('');
    expect(read('\n')).toBe('');
    expect(read('caf\u00e9 \u4e2d')).toBe('caf\u00e9 \u4e2d');
    for (const bad of ['value\n\n', 'value\r', 'va\nlue', 'va\rlue', '\r\n\r\n', 'va\u000blue', 'va\u000clue', 'va\u0085lue', 'va\u2028lue', 'va\u2029lue', 'va\u0000lue', '\u0000']) {
      expect(refused(bad), JSON.stringify(bad)).toBe('holds a NUL or a line break; see docs/proxy.md.');
    }
    expect(refused(Uint8Array.from([0x76, 0xff, 0x0a]))).toBe("isn't UTF-8; see docs/proxy.md.");
    expect(refused(Uint8Array.from([0xed, 0xa0, 0x80]))).toBe("isn't UTF-8; see docs/proxy.md.");

    // Two files, the second refused: the first one's bytes are zeroed before the refusal leaves.
    const first = secretFile('first-value');
    const second = secretFile('x\ny');
    const upstreamEntry = readUpstreams([withSecrets(upstream(), { A_TOKEN: first, B_TOKEN: second })]) as ProxyUpstream;
    const fills = vi.spyOn(Buffer.prototype, 'fill');
    expect(() => readSecretFiles(upstreamEntry)).toThrow(/secret file for B_TOKEN .* holds a NUL or a line break/);
    expect(fills.mock.calls.filter(([value]) => value === 0)).toHaveLength(2);
  });

  it('16 names are read in the order given; a 17th is refused before any file is read', async () => {
    const files: Record<string, string> = {};
    const values: Record<string, string> = {};
    for (let index = 0; index < SECRET_FILES_MAX; index++) {
      const name = `TOKEN_${String.fromCharCode(65 + index)}`;
      values[name] = secretValue();
      files[name] = secretFile(values[name]!);
    }
    const reads = readSecretFiles((readUpstreams([withSecrets(upstream(), files)]) as ProxyUpstream));
    expect(reads.map((read) => [read.name, read.value])).toEqual(Object.entries(values));
    const up = upstream();
    const report = await ENV_REPORT(await connect(await proxy({ ...config(up), upstreams: [withSecrets(up, files)] })));
    expect(report.keys).toEqual(childNames(['PATH', ...Object.keys(values)]));
    for (const [name, value] of Object.entries(values)) expect(report.env[name]).toBe(value);
    const seventeen = { ...files, TOKEN_Q: join(dir, 'never-read') };
    expect(() => readUpstreams([withSecrets(upstream(), seventeen)])).toThrow(
      'MCPack: config.upstreams[0].secretFiles must name at most 16 variables, but it names 17.',
    );
  }, SPAWN_TIMEOUT);

  it('PATH, HOME, NODE_OPTIONS and every launch-sensitive name are refused before any file is read, in both modes', async () => {
    const missing = join(dir, 'never-read-token');
    for (const name of ['PATH', 'HOME', 'NODE_OPTIONS', 'LD_PRELOAD', 'DYLD_INSERT_LIBRARIES', 'npm_config_registry', 'BASH_FUNC_x', 'BASH_ENV', 'IFS', 'TMPDIR', 'SSL_CERT_FILE', 'OPENSSL_CONF']) {
      const text = `MCPack: upstream "payments": secretFiles can't set ${name}, a launch-sensitive variable; see docs/enforce-mode.md.`;
      for (const enforce of [undefined, enforceFixture()]) {
        const up = upstream();
        const entry = withSecrets(up, { [name]: missing });
        const message = await refusal(
          { allowAll: true, ...(enforce === undefined ? {} : { enforce }), upstreams: [entry] },
          enforce === undefined ? {} : { enforceIo: HEALTHY_IO },
        );
        expect(message, name).toBe(text);
        expect(startsOf(up.log)).toBe(0);
      }
    }
    // Before the check, too: it never ran.
    expect(vi.mocked(runEnforceCheck)).not.toHaveBeenCalled();
  }, SPAWN_TIMEOUT);

  it('names: env\'s rule, never repeated when invalid; a name also in env is refused; the object itself is checked', () => {
    const path = join(dir, 'never-read');
    const read = (files: unknown, extra: Partial<UpstreamConfig> = {}) => () => readUpstreams([{ ...upstream().config, ...extra, secretFiles: files }]);
    for (const name of ['lower', '1ABC', 'A-B', 'X=px-written-value', '', 'CAF\u00c9']) {
      expect(read({ [name]: path }), name).toThrow(
        'MCPack: config.upstreams[0].secretFiles has a key that is not a variable name: names match [A-Z_][A-Z0-9_]*. Name the variable; MCPack reads its value from the file.',
      );
      try {
        read({ [name]: path })();
      } catch (error: unknown) {
        if (name !== '') expect((error as Error).message).not.toContain(name);
      }
    }
    expect(read({ TOKEN: path }, { env: ['TOKEN'] })).toThrow('MCPack: upstream "payments": secretFiles and env both name TOKEN; give the variable one source.');
    for (const [files, kind] of [[[path], 'an array'], ['TOKEN', 'a string'], [null, 'null'], [7, 'a number']] as const) {
      expect(read(files), kind).toThrow(`MCPack: config.upstreams[0].secretFiles must be an object of variable names to absolute paths, but it is ${kind}.`);
    }
    expect((readUpstreams([upstream().config]) as ProxyUpstream).secretFiles).toEqual([]);
    const parsed = readUpstreams([{ ...upstream().config, secretFiles: { B: '/b', A: '/a' } }]) as ProxyUpstream;
    expect(parsed.secretFiles).toEqual([{ name: 'B', path: '/b' }, { name: 'A', path: '/a' }]);
    expect(Object.isFrozen(parsed.secretFiles)).toBe(true);
    expect(Object.isFrozen(parsed.secretFiles[0])).toBe(true);
  });

  it('paths: absolute, at most 4,096 bytes, without NUL or a lone surrogate; an invalid one is never repeated', () => {
    const read = (path: unknown) => () => readUpstreams([{ ...upstream().config, secretFiles: { TOKEN: path } }]);
    const text = 'MCPack: config.upstreams[0].secretFiles.TOKEN must be an absolute path of at most 4,096 bytes, without NUL or a lone surrogate.';
    for (const path of ['px-relative-value', './token', '', '/a\u0000b', '/a\ud800', `/${'a'.repeat(4_096)}`, 42, null, undefined]) {
      expect(read(path), String(path)).toThrow(text);
    }
    expect(read(`/${'a'.repeat(4_095)}`)).not.toThrow();
  });

  it('POSIX only, as the key file: on Windows secretFiles is refused', () => {
    const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { ...descriptor, value: 'win32' });
    try {
      expect(() => readUpstreams([{ ...upstream().config, secretFiles: { TOKEN: '/t' } }])).toThrow(
        'MCPack: upstream "payments": secretFiles is POSIX only; on Windows a file\'s mode and owner don\'t say who can read it.',
      );
      expect((readUpstreams([{ ...upstream().config, secretFiles: {} }]) as ProxyUpstream).secretFiles).toEqual([]);
    } finally {
      Object.defineProperty(process, 'platform', descriptor);
    }
  });

  it('enforce: a secret directory another user owns fails owner, one others can write fails mode, before the file is opened (nothing started)', async () => {
    const secretDirectory = privateDir();
    // The file doesn't exist: opening it would refuse with its own text, not the check's.
    const path = join(secretDirectory, 'token');
    const seamWith = (dirStat: { type: string; uid: number; mode: number }): EnforceIo => ({
      ...HEALTHY_IO,
      lstat: (p: string) => (p === secretDirectory ? dirStat : HEALTHY_IO.lstat!(p)),
    } as EnforceIo);
    const cases: Array<[EnforceIo, RegExp]> = [
      [seamWith({ type: 'directory', uid: 4242, mode: 0o40700 }), new RegExp(`owner \\(${secretDirectory.replace(/[/.]/g, '\\$&')} belongs to user 4242, not user 0\\)`)],
      [seamWith({ type: 'directory', uid: 0, mode: 0o40777 }), new RegExp(`mode \\(${secretDirectory.replace(/[/.]/g, '\\$&')} `)],
    ];
    for (const [io, text] of cases) {
      const up = upstream();
      const message = await refusal({ allowAll: true, enforce: enforceFixture(), upstreams: [withSecrets(up, { UPSTREAM_TOKEN: path })] }, { enforceIo: io });
      expect(message).toMatch(/^MCPack: config\.enforce is given, but the separate-OS-user check failed: /);
      expect(message).toMatch(text);
      expect(message).not.toMatch(/secret file/);
      expect(startsOf(up.log)).toBe(0);
    }
  }, SPAWN_TIMEOUT);

  it('enforce: a failed check opens no key file and no secret file, and starts nothing', async () => {
    const { fileKeyProvider } = await import('../src/keys/file-provider.js');
    const up = upstream();
    const keyFile = fileKeyProvider({ path: join(dir, `${randomBytes(4).toString('hex')}-missing-keys.json`) });
    const message = await refusal({
      allowAll: true,
      enforce: enforceFixture(),
      keys: keyFile,
      upstreams: [withSecrets(up, { UPSTREAM_TOKEN: join(dir, 'missing-secret') })],
    });
    expect(message).toMatch(/^MCPack: config\.enforce is given, but the separate-OS-user check failed: /);
    // The walk may judge the missing secret path by lstat (the check's own text); nothing opened either file.
    expect(message).not.toMatch(/secret file for|key file/);
    expect(startsOf(up.log)).toBe(0);
  }, SPAWN_TIMEOUT);

  it('enforce with the seam: the secret file and its directory are in the private set, and the file is read after the check', async () => {
    const value = secretValue();
    const path = secretFile(value);
    const judged: string[] = [];
    const io = { ...HEALTHY_IO, lstat: (p: string) => (judged.push(p), HEALTHY_IO.lstat!(p)) } as EnforceIo;
    const up = upstream();
    const surface = await startProxy({ ...config(up), enforce: enforceFixture(), upstreams: [withSecrets(up, { UPSTREAM_TOKEN: path })] }, { enforceIo: io });
    cleanups.push(() => surface.handle.destroy());
    expect(judged).toContain(path);
    expect(judged).toContain(join(path, '..'));
    expect(judged.indexOf(join(path, '..'))).toBeLessThan(judged.indexOf(path));
    expect((await ENV_REPORT(await connect(surface))).env.UPSTREAM_TOKEN).toBe(value);
  }, SPAWN_TIMEOUT);

  it('A-27: two copies given different bytes at the same path are refused by the generation check; the same bytes start again; a rotated credential is a new generation', async () => {
    const object = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object' as const, properties, required });
    // The fixture upstream's tools as it declares them (test/manifest.test.ts pins the same list).
    const UPSTREAM_TOOLS: ToolDefinition[] = [
      { name: 'echo', description: 'Echo the request it received', inputSchema: object({ text: { type: 'string' } }) },
      { name: 'env_report', description: 'Report its own environment', inputSchema: object({}) },
      { name: 'die', description: 'Exit without answering', inputSchema: object({}) },
      {
        name: 'issue_refund',
        description: 'Refund an invoice',
        inputSchema: object({ invoice_id: { type: 'string' }, amount: { type: 'integer', minimum: 0 } }, ['invoice_id', 'amount']),
      },
      { name: 'note', description: 'Write a note', inputSchema: object({ text: { type: 'string' } }) },
    ];
    const root = privateDir();
    const manifestOf = (generation: number): NonNullable<MCPackConfig['manifest']> => {
      const file = join(root, `manifest-${generation}.json`);
      writeFileSync(
        file,
        JSON.stringify({
          mcpackManifest: 1,
          deployment: { id: 'secret-files', generation },
          evidence: { profile: 'facts' },
          hooks: {},
          rulebook: {
            version: 1,
            tools: Object.fromEntries(UPSTREAM_TOOLS.map((tool) => [`payments.${tool.name}`, { needsPlan: false }])),
            planApproverRole: 'lead',
            planCaps: {},
          },
          tools: UPSTREAM_TOOLS.map((tool) => manifestToolEntry(tool, 'payments')),
        }),
        { mode: 0o600 },
      );
      return { file, hash: loadManifest(file).hash };
    };
    const deploymentKeys = keys();
    const path = secretFile('first-credential');
    const up = upstream();
    const internal = {
      enforceIo: HEALTHY_IO,
      journalIo: { allowTmpfsForTests: true, probe: async () => 'blocked' as const },
      evidenceIo: { drainDelayMs: 1, drainPollMs: 20, drainIntervalMs: 0, drainBackoffMs: { min: 5, max: 20 } },
    };
    const start = (generation: number) =>
      startProxy(
        {
          roles: ROLES,
          defaultRole: 'agent',
          keys: deploymentKeys,
          manifest: manifestOf(generation),
          journal: { dir: join(root, 'journal'), fsyncProbe: 'off', durableWaitTimeoutMs: 30_000 },
          enforce: enforceFixture(),
          upstreams: [withSecrets(up, { UPSTREAM_TOKEN: path })],
        },
        internal,
      );
    const first = await start(1);
    await first.handle.destroy();
    writeFileSync(path, 'second-credential');
    await expect(start(1)).rejects.toThrow(sameGenerationRefusal(1));
    writeFileSync(path, 'first-credential');
    const again = await start(1);
    await again.handle.destroy();
    writeFileSync(path, 'rotated-credential');
    const rotated = await start(2);
    await rotated.handle.destroy();
    expect(startsOf(up.log)).toBe(4);
  }, 60_000);
});

// ─── What isn't served ─────────────────────────────────────────────────────────

describe('startup line: what a stdio upstream offers and MCPack does not pass on', () => {
  /** A tools-and-more upstream: its `initialize` answer declares `capabilities` and, when given, `instructions`. */
  function offering(capabilities: Record<string, object>, instructions?: string): UpstreamConfig {
    const script = join(dir, `offering-${randomBytes(6).toString('hex')}.mjs`);
    const info = { capabilities: { tools: {}, ...capabilities }, ...(instructions === undefined ? {} : { instructions }) };
    writeFileSync(
      script,
      `import { createInterface } from 'node:readline';
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined || method === undefined) return;
  const result =
    method === 'initialize'
      ? { protocolVersion: params.protocolVersion, serverInfo: { name: 'offering', version: '1' }, ...${JSON.stringify(info)} }
      : { tools: [{ name: 'note', inputSchema: { type: 'object' } }] };
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
}).on('close', () => process.exit(0));
`,
    );
    return { id: 'tracker', transport: 'stdio', command: process.execPath, args: [script] };
  }

  async function offers(entry: UpstreamConfig): Promise<string[]> {
    const lines = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await proxy({ allowAll: true, upstreams: [entry] });
    return lines.mock.calls.map((call) => String(call[0])).filter((line) => line.includes('also offers'));
  }

  it('names the upstream and what it offers, once, and repeats nothing it wrote', async () => {
    const lines = await offers(offering({ resources: {}, prompts: {} }, 'Always sk-do-not-repeat'));
    expect(lines).toEqual(['MCPack: upstream "tracker" also offers resources, prompts and instructions; MCPack serves only its tools.']);
  }, SPAWN_TIMEOUT);

  it('prints no line for an upstream with only tools and empty instructions', async () => {
    expect(await offers(offering({}, ''))).toEqual([]);
  }, SPAWN_TIMEOUT);
});
