/**
 * The approver API (ADR-004 decision 10; ADR-003 §5.2; D-18-11, D-18-21;
 * 18-13 task 1): its own listener (a Unix socket in a 0700 directory, opt-in
 * loopback TCP, nothing else; CN-1 on Windows), the routes and the status
 * table (CN-2), the approver API's own audience (AP-6), one decision per hold
 * under concurrent approvers (AP-10, single copy), the developer approver's
 * server side (AP-12), and the served deployment's wiring: `handle.approvals`,
 * `config.callerStatus`, `config.proofVerifiers` and
 * `identity.resources.approver`.
 *
 * Deployments are assembled for real (`assemble`, `startAssembled`,
 * `servingSurface`) over a test memory store with a gate clock the test moves
 * by hand. Tokens are minted per run by the identity kit and verified by the
 * OIDC adapter over its loopback issuer server. Requests travel over the real
 * socket (or loopback TCP) with `node:http`. Sockets live in `mkdtemp`
 * directories under the OS temp directory, removed after each test.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { lstatSync, promises as fsp } from 'node:fs';
import { createServer as createHttpServer, request } from 'node:http';
import type { IncomingHttpHeaders } from 'node:http';
import { createConnection, createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createOidcVerifier } from '../packages/mcpack-oidc/src/index.js';
import { createBuildBackend } from '../src/backend.js';
import type { BuildToolDefinition } from '../src/backend.js';
import type { Principal } from '../src/contracts.js';
import type { KnownDeadLetterRefusal } from '../src/approvals/dead-letter.js';
import type { ApprovalQueue } from '../src/approvals/queue.js';
import { DEFAULT_APPROVER_RESOURCE } from '../src/approvals/statement.js';
import type { HoldView } from '../src/approver/hold-view.js';
import { POSIX_ONLY_MESSAGE, probeApproverSocket, readDeveloperToken, startApproverListener, startApproverListenerDuty } from '../src/approver/listener.js';
import type { ApproverDutyHost } from '../src/approver/listener.js';
import { ANSWERS, matchRoute, REFUSAL_STATUS, runRoute } from '../src/approver/routes.js';
import type { ApproverRoute } from '../src/approver/routes.js';
import { createStaticPrincipal } from '../src/identity/static.js';
import type { DutyHandle, DutyWork } from '../src/journal/duties.js';
import { holdKeyOf } from '../src/plans/plan-store.js';
import type { IdentityConfig, StaticPrincipalConfig } from '../src/identity/config.js';
import type { DeploymentKeysConfig } from '../src/keys/provider.js';
import { loadManifest, manifestToolEntry } from '../src/manifest/manifest.js';
import type { Rulebook } from '../src/rulebook/types.js';
import { assemble, servingSurface, startAssembled } from '../src/serve.js';
import { HEALTHY_IO, assembleEnforcing } from './support/enforce.js';
import type { Assembled } from '../src/serve.js';
import { createGateClock } from '../src/state/memory-store.js';
import type { CommitBatch, CommitResult, CallerEvidenceRecord, StateStore } from '../src/state/store.js';
import { createTestMemoryStateStore } from '../src/state/test-only.js';
import type { ApproverListenerOptions, MCPackApproverListener, MCPackConfig, MCPackServer } from '../src/types.js';
import { AUDIENCE_APPROVER, AUDIENCE_MCP, startIssuerServer, TestIssuer } from './support/identity-kit.js';
import type { IssuerServer } from './support/identity-kit.js';
import { textOf } from './support/counting-upstream.js';
import { unreadablePrincipals } from './support/gate-harness.js';

/** Over 1.2 s on a developer machine: room for a runner five times slower than that. */
const SLOW_TEST_TIMEOUT = 30_000;

// ─── The deployment ────────────────────────────────────────────────────────────

/** Subjects: ALICE asks (agent); BOB (finance) and DAVE (controller) approve refunds; CAROL leads; ERIN runs dead letters. */
const ALICE = 'person-a';
const BOB = 'person-b';
const CAROL = 'person-c';
const DAVE = 'person-d';
const ERIN = 'person-e';
const ROLE_OF: Readonly<Record<string, string>> = {
  [ALICE]: 'agent',
  [BOB]: 'finance',
  [CAROL]: 'lead',
  [DAVE]: 'controller',
  [ERIN]: 'ops',
  'person-a-finance': 'finance',
};

const ROLES = {
  agent: { tools: ['issue_refund', 'note'] },
  finance: { tools: ['note'] },
  controller: { tools: ['note'] },
  lead: { tools: ['note'] },
  ops: { tools: ['note'] },
  'ops-lead': { tools: ['note'] },
};

const RULEBOOK: Rulebook = {
  version: 1,
  tools: {
    issue_refund: {
      needsPlan: true,
      effect: 'refund',
      measure: { arg: '/amount', unit: 'USD cents' },
      target: { arg: '/invoice_id', canonicalise: ['trim', 'casefold'], pattern: '^inv-[0-9]+$' },
      hold: { approvalThreshold: 10_000, approverRole: 'finance', alsoApprovedBy: ['controller'] },
      sideEffects: 'once',
      handlerTimeoutMs: 50,
      deadLetter: { role: 'ops', overrideRole: 'ops-lead' },
    },
    note: { needsPlan: false },
  },
  planApproverRole: 'lead',
  planCaps: { '*': { tools: { issue_refund: { calls: 20, measure: 1_000_000 } }, maxExpiresInSeconds: 7 * 86_400 } },
};

function configKeys(): DeploymentKeysConfig {
  return {
    request: { active: { id: 'req-1', key: randomBytes(32) } },
    requestState: { active: { id: 'rs-1', key: randomBytes(32) } },
    content: { active: { id: 'ct-1', key: randomBytes(32) } },
    webhook: { active: { id: 'wh-1', key: randomBytes(32) } },
    principal: { active: { id: 'pr-1', key: randomBytes(32) } },
  };
}

let issuers: IssuerServer;
let issuer: TestIssuer;
let verifier: Awaited<ReturnType<typeof createOidcVerifier>>;

beforeAll(async () => {
  issuers = await startIssuerServer();
  issuer = issuers.addIssuer('a');
  verifier = await createOidcVerifier({
    issuers: [{ issuer: issuer.issuer, audiences: [AUDIENCE_MCP, AUDIENCE_APPROVER] }],
    allowInsecureLocalhost: true,
  });
});
afterAll(async () => {
  await issuers.close();
});

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

/** A fresh 0700 directory under the OS temp directory, removed after the test. */
async function tempDir(): Promise<string> {
  const dir = await fsp.mkdtemp(join(tmpdir(), 'mcpack-ap-'));
  cleanups.push(() => fsp.rm(dir, { recursive: true, force: true }));
  return dir;
}

/** A token for `subject` (person key = subject unless `person` says otherwise), for `aud`. */
function token(subject: string, aud: string | readonly string[] = AUDIENCE_APPROVER, person: string = subject): string {
  return issuer.mint({ sub: subject, oid: person, client_id: `${subject}-app` }, { aud });
}

/** A store that claims durability (so enforce mode takes it) and can refuse commits on demand. */
function failingStore(inner: StateStore): StateStore & { failWith?: (batch: CommitBatch) => CommitResult | undefined } {
  const store = {
    durability: 'durable' as const,
    sharing: 'host' as const,
    clock: (inner as { clock?: unknown }).clock,
    open: () => inner.open(),
    getMany: inner.getMany,
    get: <T>(key: string, opts?: { readonly fresh?: boolean }) => inner.get<T>(key, opts),
    scan: (prefix: string, opts?: { readonly limit?: number }) => inner.scan(prefix, opts),
    close: () => inner.close(),
    failWith: undefined as ((batch: CommitBatch) => CommitResult | undefined) | undefined,
    commit: async (batch: CommitBatch, opts?: { readonly durable?: boolean }) =>
      store.failWith?.(batch) ?? inner.commit(batch, opts),
  };
  return store;
}

interface DeploymentInput {
  /** Replace the identity configuration (default: the test issuer, both resources, the verifier). */
  readonly identity?: IdentityConfig;
  readonly extra?: Partial<MCPackConfig>;
  /** Start the approver listener with these options (default: a socket in a fresh directory); false: none. */
  readonly listener?: ApproverListenerOptions | false;
  /**
   * Wrap the store in one that claims to be durable, so the guard takes it. It is then no test store, so the
   * rulebook is sealed in a manifest (19-06, board Q3 (b)).
   */
  readonly failing?: boolean;
  /**
   * Enforce mode (`config.enforce` and the seam), or watch (the seam alone). By default enforce, except with
   * `config.developerApprover`, which refuses an enforce start (B-21A-4: the `developer_approver` check).
   */
  readonly enforce?: boolean;
  /** 21A-20: serve over this deployment's store and clock, as another generation of one deployment does. */
  readonly from?: { readonly memory: ReturnType<typeof createTestMemoryStateStore>; readonly store: StateStore; readonly advance: (ms: number) => void };
}

/** The rulebook sealed in a manifest file with these tools pinned, as enforce mode needs outside the test store (19-06). */
async function sealedManifest(tools: readonly BuildToolDefinition[]): Promise<NonNullable<MCPackConfig['manifest']>> {
  const file = join(await tempDir(), 'manifest.json');
  const manifest = {
    mcpackManifest: 1,
    deployment: { id: 'approver-api-test', generation: 1 },
    hooks: { roleMapping: 'test' },
    rulebook: RULEBOOK,
    tools: tools.map((tool) => manifestToolEntry(tool, 'local')),
  };
  await fsp.writeFile(file, JSON.stringify(manifest));
  return { file, hash: loadManifest(file).hash };
}

type Json = Record<string, unknown>;

async function deployment(input: DeploymentInput = {}) {
  const calls: { args: Json }[] = [];
  let mode: 'ok' | 'hang' = 'ok';
  const tools: BuildToolDefinition[] = [
    {
      name: 'issue_refund',
      inputSchema: {
        type: 'object',
        properties: { invoice_id: { type: 'string' }, amount: { type: 'integer', minimum: 0 } },
        required: ['invoice_id', 'amount'],
      },
      handler: (args: Record<string, unknown>) => {
        calls.push({ args });
        return mode === 'hang' ? new Promise(() => undefined) : 'refunded';
      },
    },
    { name: 'note', inputSchema: { type: 'object', properties: { text: { type: 'string' } } }, handler: () => 'noted' },
  ];
  let t = Date.UTC(2026, 11, 8, 9);
  const memory = input.from?.memory ?? createTestMemoryStateStore({ clock: createGateClock({ wall: () => t }) });
  const store = input.from?.store ?? (input.failing === true ? failingStore(memory) : memory);
  const config: MCPackConfig = {
    roles: ROLES,
    ...(input.failing === true ? { manifest: await sealedManifest(tools) } : { rulebook: RULEBOOK }),
    keys: configKeys(),
    identity: input.identity ?? {
      issuers: [{ issuer: issuer.issuer, namespace: 'a', tenant: { claim: 'tid' }, person: { claim: 'oid' } }],
      resources: { mcp: AUDIENCE_MCP, approver: AUDIENCE_APPROVER },
      verifier,
    },
    roleMapping: (principal) => ROLE_OF[principal.subject],
    ...input.extra,
  };
  const enforce = input.enforce ?? input.extra?.developerApprover === undefined;
  const assembleInput = {
    ...createBuildBackend(tools),
    serverInfo: { name: 'approver-api-test', version: '1.0.0' },
    store,
    ...(input.from === undefined ? {} : { holdSweepMs: 10 }),
  };
  const assembled: Assembled = await startAssembled(
    enforce ? assembleEnforcing(config, assembleInput) : assemble(config, { ...assembleInput, enforceIo: HEALTHY_IO }),
  );
  const surface: MCPackServer = servingSurface(assembled);
  cleanups.push(() => surface.handle.destroy());
  let listener: MCPackApproverListener | undefined;
  if (input.listener !== false) {
    const options = input.listener ?? { socketPath: join(await tempDir(), 'approver.sock') };
    listener = await surface.createApproverListener(options);
    cleanups.push(() => listener!.close());
  }
  const signal = new AbortController().signal;
  const d = {
    assembled,
    surface,
    store,
    memory,
    calls,
    listener: listener!,
    hang: () => void (mode = 'hang'),
    advance: input.from?.advance ?? ((ms: number) => void (t += ms)),
    /** The verified agent principal for `subject` (MCP audience). */
    caller: (subject: string = ALICE) => assembled.runtime.authenticate('mcp', `Bearer ${token(subject, AUDIENCE_MCP)}`),
    call: async (principal: Principal, tool: string, args: Json): Promise<Json> =>
      JSON.parse(textOf(await assembled.gate.callTool(principal, tool, args, signal))) as Json,
    /** A plan for `principal` and a refund held under it; the hold ID. */
    async held(principal?: Principal, invoice = 'inv-42', amount = 20_000): Promise<string> {
      const who = principal ?? (await d.caller());
      const plan = await d.call(who, 'declare_intent', { goal: 'refund a customer', tools: ['issue_refund'] });
      expect(plan.status).toBe('approved');
      const reply = await d.call(who, 'issue_refund', { invoice_id: invoice, amount, plan_handle: plan.plan_handle });
      expect(reply.status).toBe('held');
      return reply.hold_id as string;
    },
    /** A dead letter: the handler hangs, BOB approves, the run times out. */
    async deadLetter(): Promise<string> {
      d.hang();
      const holdId = await d.held();
      const view = (await d.api('GET', `/v0/holds/${holdId}`, { token: token(BOB) })).body as HoldView;
      const decided = await d.api('POST', `/v0/holds/${holdId}/decision`, { token: token(BOB), body: { decision: 'approve', statementDigest: view.statementDigest } });
      expect(decided.body).toEqual({ ok: true, status: 'executing' });
      await assembled.gate.runsIdle();
      return holdId;
    },
    api: (method: string, target: string, opts: RequestOptions = {}) => api(listener!.address, method, target, opts),
    async evidence(): Promise<CallerEvidenceRecord[]> {
      const out: CallerEvidenceRecord[] = [];
      for await (const [, entry] of memory.scan('evidence/')) if ('principalKey' in (entry.value as object)) out.push(entry.value as CallerEvidenceRecord);
      return out;
    },
  };
  return d;
}

// ─── HTTP over the socket or loopback TCP ──────────────────────────────────────

interface RequestOptions {
  readonly token?: string;
  readonly authorization?: string;
  readonly body?: unknown;
  readonly raw?: string | Buffer;
  readonly headers?: Readonly<Record<string, string>>;
}

interface Reply {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly text: string;
  readonly body: unknown;
}

function api(where: MCPackApproverListener['address'], method: string, target: string, opts: RequestOptions = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { ...opts.headers };
    if (opts.token !== undefined) headers.authorization = `Bearer ${opts.token}`;
    if (opts.authorization !== undefined) headers.authorization = opts.authorization;
    const payload =
      opts.raw !== undefined ? Buffer.from(opts.raw) : opts.body !== undefined ? Buffer.from(JSON.stringify(opts.body)) : undefined;
    if (payload !== undefined) {
      headers['content-type'] ??= 'application/json';
      if (headers['transfer-encoding'] === undefined) headers['content-length'] ??= String(payload.length);
    }
    const place = 'socketPath' in where ? { socketPath: where.socketPath } : { host: where.host, port: where.port };
    const req = request({ ...place, method, path: target, headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode!, headers: res.headers, text, body: text === '' ? undefined : (JSON.parse(text) as unknown) });
      });
    });
    req.on('error', reject);
    req.end(payload);
  });
}

const digestOf = async (d: Awaited<ReturnType<typeof deployment>>, holdId: string, as: string = BOB): Promise<string> =>
  ((await d.api('GET', `/v0/holds/${holdId}`, { token: token(as) })).body as HoldView).statementDigest;

// ─── The listener: where and how it listens ────────────────────────────────────

describe('the approver listener: a Unix socket in a 0700 directory by default, loopback TCP opt-in, nothing else', () => {
  it('creates a missing socket directory with mode 0700, sets the socket to 0600, serves over it, and removes the socket on close', async () => {
    const parent = await tempDir();
    const socketPath = join(parent, 'run', 'approver.sock');
    const d = await deployment({ listener: { socketPath } });
    expect(d.listener.address).toEqual({ socketPath });
    expect((await fsp.stat(join(parent, 'run'))).mode & 0o777).toBe(0o700);
    const socket = await fsp.lstat(socketPath);
    expect(socket.isSocket()).toBe(true);
    expect(socket.mode & 0o777).toBe(0o600);
    expect((await d.api('GET', '/v0/holds', { token: token(BOB) })).status).toBe(200);
    await d.listener.close();
    await d.listener.close();
    await expect(fsp.lstat(socketPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('by default listens at <os tmpdir>/mcpack-<uid>/approver.sock', async () => {
    const d = await deployment({ listener: false });
    const base = await tempDir();
    const uid = process.getuid!();
    const listener = await startApproverListener(
      { queue: d.surface.handle.approvals, authenticate: () => Promise.reject(new Error('no')), options: undefined },
      { platform: 'linux', uid, tmpdir: base },
    );
    cleanups.push(() => listener.close());
    expect(listener.address).toEqual({ socketPath: join(base, `mcpack-${uid}`, 'approver.sock') });
    expect((await fsp.stat(join(base, `mcpack-${uid}`))).mode & 0o777).toBe(0o700);
  });

  it('refuses a socket directory that is group- or world-accessible, a symlink, not a directory, or another user\'s, and creates nothing', async () => {
    const d = await deployment({ listener: false });
    const base = await tempDir();
    const open = join(base, 'open');
    await fsp.mkdir(open, { mode: 0o755 });
    await fsp.chmod(open, 0o755);
    await expect(d.surface.createApproverListener({ socketPath: join(open, 'a.sock') })).rejects.toThrow(
      "MCPack: the approver socket's directory has mode 755; it must be 700, so only this user can connect.",
    );
    const real = join(base, 'real');
    await fsp.mkdir(real, { mode: 0o700 });
    await fsp.symlink(real, join(base, 'link'));
    await expect(d.surface.createApproverListener({ socketPath: join(base, 'link', 'a.sock') })).rejects.toThrow(
      "MCPack: the approver socket's directory is not a directory (or is a symlink)",
    );
    await fsp.writeFile(join(base, 'file'), 'x');
    await expect(d.surface.createApproverListener({ socketPath: join(base, 'file', 'a.sock') })).rejects.toThrow(
      /^MCPack: the approver socket's directory (is not a directory|could not be created)/,
    );
    await expect(d.surface.createApproverListener({ socketPath: join(base, 'missing', 'deeper', 'a.sock') })).rejects.toThrow(
      "MCPack: the approver socket's directory could not be created (ENOENT).",
    );
    const listenerInput = { queue: d.surface.handle.approvals, authenticate: () => Promise.reject(new Error('no')) };
    await expect(
      startApproverListener({ ...listenerInput, options: { socketPath: join(real, 'a.sock') } }, { platform: 'linux', uid: process.getuid!() + 1, tmpdir: base }),
    ).rejects.toThrow("MCPack: the approver socket's directory is owned by another user; it must be this process's user's.");
    expect(await fsp.readdir(real)).toEqual([]);
    expect(await fsp.readdir(open)).toEqual([]);
  });

  it('removes a leftover socket only after a connection to it fails; a live socket and any other file refuse startup and stay', async () => {
    const d = await deployment({ listener: false });
    const dir = await tempDir();
    // A leftover: a socket file whose process is gone (bound, moved, closed).
    const leftover = join(dir, 'approver.sock');
    const old = createNetServer();
    await new Promise<void>((resolve) => old.listen(join(dir, 'old.sock'), () => resolve()));
    await fsp.rename(join(dir, 'old.sock'), leftover);
    await new Promise<void>((resolve) => old.close(() => resolve()));
    expect((await fsp.lstat(leftover)).isSocket()).toBe(true);
    const listener = await d.surface.createApproverListener({ socketPath: leftover });
    expect((await api(listener.address, 'GET', '/v0/holds', { token: token(BOB) })).status).toBe(200);

    // A live socket: another process is listening there.
    await expect(d.surface.createApproverListener({ socketPath: leftover })).rejects.toThrow(
      'MCPack: another process is listening on the approver socket; stop it or name another socketPath.',
    );
    expect((await api(listener.address, 'GET', '/v0/holds', { token: token(BOB) })).status).toBe(200);
    await listener.close();

    // Anything else at the path is left as it is.
    const other = join(dir, 'other.sock');
    await fsp.writeFile(other, 'not a socket');
    await expect(d.surface.createApproverListener({ socketPath: other })).rejects.toThrow(
      'MCPack: something other than a socket is at the approver socket path; it was left as it is.',
    );
    expect(await fsp.readFile(other, 'utf8')).toBe('not a socket');
  });

  it('CN-1: on Windows the listener refuses to start, naming the deferral (platform stub)', async () => {
    const d = await deployment({ listener: false });
    const input = { queue: d.surface.handle.approvals, authenticate: () => Promise.reject(new Error('no')) };
    await expect(startApproverListener(input, { platform: 'win32', uid: undefined, tmpdir: tmpdir() })).rejects.toThrow(POSIX_ONLY_MESSAGE);
    expect(POSIX_ONLY_MESSAGE).toBe('MCPack: the approver API is POSIX-only in this release (named pipes are planned).');
    // Through the served deployment, with the process's platform stubbed: before anything else is checked or created.
    const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { ...descriptor, value: 'win32' });
    try {
      await expect(d.surface.createApproverListener({ tcp: {} })).rejects.toThrow(POSIX_ONLY_MESSAGE);
      await expect(d.surface.createApproverListener({ bogus: true } as never)).rejects.toThrow(POSIX_ONLY_MESSAGE);
    } finally {
      Object.defineProperty(process, 'platform', descriptor);
    }
  });

  it('listens on loopback TCP only when asked; Host and Origin are validated there; any other host is refused (TLS comes through a proxy)', async () => {
    const d = await deployment({ listener: { tcp: {} } });
    const where = d.listener.address as { host: string; port: number };
    expect(where.host).toBe('127.0.0.1');
    expect(where.port).toBeGreaterThan(0);
    expect((await d.api('GET', '/v0/holds', { token: token(BOB) })).status).toBe(200);
    // A DNS-rebinding Host, a foreign Origin and Origin: null are refused before authentication.
    for (const headers of [{ host: 'evil.example.com' }, { origin: 'https://evil.example.com' }, { origin: 'null' }] as Record<string, string>[]) {
      const reply = await d.api('GET', '/v0/holds', { token: token(BOB), headers });
      expect(reply.status).toBe(403);
      expect(reply.body).toEqual({ error: 'forbidden' });
    }
    expect((await d.api('GET', '/v0/holds', { token: token(BOB), headers: { origin: 'http://localhost:3000' } })).status).toBe(200);
    // A proxy's public host, named explicitly.
    const proxied = await d.surface.createApproverListener({ tcp: { host: 'localhost' }, allowedHosts: ['approvals.example.com'] });
    cleanups.push(() => proxied.close());
    expect((await api(proxied.address, 'GET', '/v0/holds', { token: token(BOB), headers: { host: 'approvals.example.com' } })).status).toBe(200);
    expect((await api(proxied.address, 'GET', '/v0/holds', { token: token(BOB) })).status).toBe(403);
    // IPv6 loopback.
    const v6 = await d.surface.createApproverListener({ tcp: { host: '::1' } });
    cleanups.push(() => v6.close());
    expect(v6.address).toMatchObject({ host: '::1' });

    for (const host of ['0.0.0.0', '192.0.2.10', 'approvals.example.com', '::', 7]) {
      await expect(d.surface.createApproverListener({ tcp: { host: host as string } })).rejects.toThrow(
        /^MCPack: the approver API listens on loopback TCP only \(127\.0\.0\.1, ::1 or localhost\), but tcp\.host is .*Any other host needs TLS: put a TLS-terminating proxy in front of a loopback listener/,
      );
    }
    await expect(d.surface.createApproverListener({ tcp: { port: where.port } })).rejects.toThrow(
      'MCPack: the approver API could not listen (EADDRINUSE).',
    );
  });

  it('two Host lines on TCP get 400 before authentication, whichever is allowed', async () => {
    const d = await deployment({ listener: { tcp: {} } });
    const where = d.listener.address as { host: string; port: number };
    const exchange = (hosts: readonly string[]): Promise<string> =>
      new Promise((resolve) => {
        const socket = createConnection(where.port, where.host);
        let data = '';
        socket.on('data', (chunk: Buffer) => (data += chunk.toString('utf8')));
        socket.on('error', () => undefined);
        socket.on('close', () => resolve(data));
        const lines = hosts.map((host) => `Host: ${host}\r\n`).join('');
        socket.write(`GET /v0/holds HTTP/1.1\r\n${lines}Authorization: Bearer ${token(BOB)}\r\nConnection: close\r\n\r\n`);
      });
    expect(await exchange(['localhost'])).toMatch(/^HTTP\/1\.1 200 /);
    for (const hosts of [['localhost', '127.0.0.1'], ['localhost', 'evil.example.com'], ['evil.example.com', 'localhost']]) {
      const answer = await exchange(hosts);
      expect(answer).toMatch(/^HTTP\/1\.1 400 /);
      expect(answer).toContain('{"error":"invalid_request"}');
      expect(answer.toLowerCase()).toContain('connection: close');
    }
  });

  it('Host case on TCP: a header matches whatever its case; an allowedHosts or allowedOrigins entry with a capital is refused at startup (21A-29e)', async () => {
    const d = await deployment({ listener: false });
    const lower = await d.surface.createApproverListener({ tcp: { host: 'localhost' }, allowedHosts: ['approvals.example.com'] });
    cleanups.push(() => lower.close());
    expect((await api(lower.address, 'GET', '/v0/holds', { token: token(BOB), headers: { host: 'Approvals.EXAMPLE.com' } })).status).toBe(200);
    const evil = await api(lower.address, 'GET', '/v0/holds', { token: token(BOB), headers: { host: 'Evil.Example.com' } });
    expect([evil.status, evil.body]).toEqual([403, { error: 'forbidden' }]);
    await expect(d.surface.createApproverListener({ tcp: { host: 'localhost' }, allowedHosts: ['Approvals.Example.com'] })).rejects.toThrow(
      'MCPack: createApproverListener options.allowedHosts[0] has a capital letter; host names must be in lower case, so write every allowedHosts entry in lower case.',
    );
    await expect(
      d.surface.createApproverListener({ tcp: { host: 'localhost' }, allowedOrigins: ['https://ok.example.com', 'HTTPS://ok.example.com'] }),
    ).rejects.toThrow('MCPack: createApproverListener options.allowedOrigins[1] has a capital letter;');
  });

  it('refuses unknown or unsafe options at startup', async () => {
    const d = await deployment({ listener: false });
    const dir = await tempDir();
    const cases: [unknown, string | RegExp][] = [
      ['nope', 'MCPack: createApproverListener options must be an object, but it is "nope".'],
      [{ socket: '/x' }, /^MCPack: createApproverListener options has the unknown key "socket"; it accepts "socketPath", "tcp"/],
      [{ socketPath: join(dir, 'a.sock'), tcp: {} }, 'MCPack: createApproverListener takes socketPath or tcp, not both.'],
      [{ socketPath: 'relative/a.sock' }, 'MCPack: createApproverListener options.socketPath must be an absolute path, but it is "relative/a.sock".'],
      [{ socketPath: join(dir, 'x'.repeat(120)) }, /^MCPack: the approver socket path is \d+ bytes; Unix socket paths are limited to 103\.$/],
      [{ tcp: null }, 'MCPack: createApproverListener options.tcp must be an object, but it is null.'],
      [{ tcp: { host: '127.0.0.1', tls: true } }, /^MCPack: createApproverListener options\.tcp has the unknown key "tls"/],
      [{ tcp: { port: 70_000 } }, 'MCPack: createApproverListener options.tcp.port must be an integer from 0 to 65535, but it is number.'],
      [{ socketPath: join(dir, 'a.sock'), allowedHosts: ['h'] }, 'MCPack: allowedHosts and allowedOrigins apply to the loopback TCP listener only.'],
      [{ tcp: {}, allowedOrigins: [''] }, 'MCPack: createApproverListener options.allowedOrigins must be an array of non-empty strings.'],
      [{ tcp: {}, maxBodyBytes: 0 }, 'MCPack: createApproverListener options.maxBodyBytes must be a positive integer, but it is 0.'],
      [{ tcp: {}, requestTimeoutMs: 'soon' }, 'MCPack: createApproverListener options.requestTimeoutMs must be a positive integer, but it is "soon".'],
      [{ tcp: {}, requestTimeoutMs: 1_000, headersTimeoutMs: 2_000 }, 'MCPack: headersTimeoutMs (2000) must not exceed requestTimeoutMs (1000).'],
      [{ tcp: [] }, 'MCPack: createApproverListener options.tcp must be an object, but it is an array.'],
    ];
    for (const [options, message] of cases) {
      await expect(d.surface.createApproverListener(options as ApproverListenerOptions)).rejects.toThrow(message);
    }
    expect(await fsp.readdir(dir)).toEqual([]);
  });

  it('closes the listener when the socket\'s mode can\'t be set', async () => {
    const d = await deployment({ listener: false });
    const socketPath = join(await tempDir(), 'a.sock');
    const chmod = fsp.chmod;
    (fsp as { chmod: typeof fsp.chmod }).chmod = () => Promise.reject(Object.assign(new Error('nope'), { code: 'EPERM' }));
    try {
      await expect(d.surface.createApproverListener({ socketPath })).rejects.toThrow("MCPack: the approver socket's mode could not be set (EPERM).");
    } finally {
      (fsp as { chmod: typeof fsp.chmod }).chmod = chmod;
    }
    await expect(fsp.lstat(socketPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.skipIf(process.getuid?.() === 0)('refuses a socket path it can\'t check, naming only the error code', async () => {
    const d = await deployment({ listener: false });
    const dir = join(await tempDir(), 'blind');
    await fsp.mkdir(dir, { mode: 0o700 });
    await fsp.chmod(dir, 0o600);
    try {
      await expect(d.surface.createApproverListener({ socketPath: join(dir, 'a.sock') })).rejects.toThrow(
        'MCPack: the approver socket path could not be checked (EACCES).',
      );
    } finally {
      await fsp.chmod(dir, 0o700);
    }
  });

  it('drops the connection when the client abandons a body part-way; nothing is decided', async () => {
    const d = await deployment({ listener: false });
    const holdId = await d.held();
    const bob = await d.assembled.runtime.authenticate('approver', `Bearer ${token(BOB)}`);
    // Authentication waits for the test, so the body is read only once the test lets it.
    let release!: (principal: Principal) => void;
    let asked!: () => void;
    const authenticating = new Promise<void>((resolve) => (asked = resolve));
    const listener = await startApproverListener({
      queue: d.surface.handle.approvals,
      authenticate: () => {
        asked();
        return new Promise<Principal>((resolve) => (release = resolve));
      },
      options: { socketPath: join(await tempDir(), 'a.sock') },
    });
    cleanups.push(() => listener.close());
    const socket = createConnection((listener.address as { socketPath: string }).socketPath);
    const closed = new Promise<string>((resolve) => {
      let data = '';
      socket.on('data', (chunk: Buffer) => (data += chunk.toString('utf8')));
      socket.on('error', () => undefined);
      socket.on('close', () => resolve(data));
    });
    socket.write(
      `POST /v0/holds/${holdId}/decision HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer x\r\n` +
        'Content-Type: application/json\r\nContent-Length: 100\r\n\r\n{"decision":',
    );
    await authenticating;
    release(bob);
    await new Promise((resolve) => setImmediate(resolve));
    socket.destroy();
    expect(await closed).toBe('');
    expect((await d.surface.handle.approvals.get(bob, holdId))?.status).toBe('pending');
  });

  it('on the socket, a request carrying Origin is refused: browsers never reach a socket directly', async () => {
    const d = await deployment();
    const reply = await d.api('GET', '/v0/holds', { token: token(BOB), headers: { origin: 'http://localhost' } });
    expect(reply.status).toBe(403);
    expect(reply.headers.connection).toBe('close');
  });
});

// ─── AP-6: the approver API's own audience ─────────────────────────────────────

describe('authentication: Bearer tokens for the approver API\'s own audience (AP-6)', () => {
  it('AP-6: a caller\'s token for the MCP endpoint is refused at the approver API (401); an approver-audience token is served', async () => {
    const d = await deployment();
    const reply = await d.api('GET', '/v0/holds', { token: token(BOB, AUDIENCE_MCP) });
    expect(reply.status).toBe(401);
    expect(reply.headers['www-authenticate']).toBe('Bearer error="invalid_token", error_description="The access token is invalid."');
    expect(reply.body).toEqual({ error: 'invalid_token' });
    expect((await d.api('GET', '/v0/holds', { token: token(BOB) })).status).toBe(200);
  });

  it('AP-6: a token whose aud lists both the MCP endpoint and the approver API is refused at both (401)', async () => {
    const d = await deployment();
    const both = token(BOB, [AUDIENCE_MCP, AUDIENCE_APPROVER]);
    expect((await d.api('GET', '/v0/holds', { token: both })).status).toBe(401);
    const http = await d.surface.createHttpListener();
    cleanups.push(() => http.close());
    const post = (bearer: string) =>
      http.fetch(
        new Request(AUDIENCE_MCP, {
          method: 'POST',
          headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
        }),
      );
    expect((await post(both)).status).toBe(401);
    expect((await post(token(BOB, AUDIENCE_MCP))).status).not.toBe(401);
  });

  it('no token, another scheme, a cookie or an unknown issuer\'s token → the same 401; the request is never echoed and its body never read', async () => {
    const d = await deployment();
    const holdId = await d.held();
    const stranger = new TestIssuer({ issuer: 'https://stranger.example.com' });
    for (const opts of [
      {},
      { authorization: `Basic ${Buffer.from(`${BOB}:x`).toString('base64')}` },
      { headers: { cookie: `session=${token(BOB)}` } },
      { token: stranger.mint({ sub: BOB, oid: BOB }, { aud: AUDIENCE_APPROVER }) },
      { authorization: 'Bearer' },
    ] satisfies RequestOptions[]) {
      const reply = await d.api('POST', `/v0/holds/${holdId}/decision`, { ...opts, raw: '{"decision":"approve","statementDigest":"sha384:00"' });
      expect(reply.status).toBe(401);
      expect(reply.text).toBe(ANSWERS.unauthorized.body);
      expect(reply.headers.connection).toBe('close');
    }
    const bob = await d.assembled.runtime.authenticate('approver', `Bearer ${token(BOB)}`);
    expect((await d.surface.handle.approvals.get(bob, holdId))?.status).toBe('pending');
  });
});

// ─── Routes ───────────────────────────────────────────────────────────────────

describe('routes (ADR-004 decision 10, wire v0)', () => {
  it('GET /v0/holds lists only the holds the approver\'s role may decide, by status, in pages with a cursor', async () => {
    const d = await deployment();
    const ids: string[] = [];
    for (const invoice of ['inv-1', 'inv-2', 'inv-3']) ids.push(await d.held(undefined, invoice));
    const all = (await d.api('GET', '/v0/holds', { token: token(BOB) })).body as { holds: HoldView[]; next?: string };
    expect(all.holds.map((h) => h.holdId).sort()).toEqual([...ids].sort());
    expect(all.next).toBeUndefined();
    // Another role (lead), the caller (agent) and a role with nothing (ops) see none of them.
    for (const who of [CAROL, ALICE, ERIN]) {
      expect((await d.api('GET', '/v0/holds?status=pending', { token: token(who) })).body).toEqual({ holds: [] });
    }
    // Pages.
    const first = (await d.api('GET', '/v0/holds?limit=2', { token: token(DAVE) })).body as { holds: HoldView[]; next: string };
    expect(first.holds).toHaveLength(2);
    const second = (await d.api('GET', `/v0/holds?limit=2&cursor=${encodeURIComponent(first.next)}`, { token: token(DAVE) })).body as {
      holds: HoldView[];
      next?: string;
    };
    expect(second.holds).toHaveLength(1);
    expect(second.next).toBeUndefined();
    expect([...first.holds, ...second.holds].map((h) => h.holdId).sort()).toEqual([...ids].sort());
    // By status.
    const digest = await digestOf(d, ids[0]!);
    expect((await d.api('POST', `/v0/holds/${ids[0]}/decision`, { token: token(BOB), body: { decision: 'deny', statementDigest: digest } })).body).toEqual({
      ok: true,
      status: 'denied',
    });
    const pending = (await d.api('GET', '/v0/holds?status=pending', { token: token(BOB) })).body as { holds: HoldView[] };
    expect(pending.holds.map((h) => h.holdId).sort()).toEqual(ids.slice(1).sort());
    const denied = (await d.api('GET', '/v0/holds?status=denied', { token: token(BOB) })).body as { holds: HoldView[] };
    expect(denied.holds.map((h) => [h.holdId, h.status, h.decided?.decision])).toEqual([[ids[0], 'denied', 'deny']]);
  });

  it('GET /v0/holds/{holdId} serves the HoldView; another role, the caller and an unknown ID all read 404', async () => {
    const d = await deployment();
    const holdId = await d.held();
    const reply = await d.api('GET', `/v0/holds/${holdId}`, { token: token(BOB) });
    expect(reply.status).toBe(200);
    expect(reply.headers['cache-control']).toBe('no-store');
    const view = reply.body as HoldView;
    expect(view).toMatchObject({ holdId, kind: 'call', tool: 'issue_refund', status: 'pending', selfApproval: false });
    expect(view.statement!.resource).toBe(AUDIENCE_APPROVER);
    expect(view.statement!.facts).toMatchObject({ target: 'inv-42', measure: 20_000, unit: 'USD cents', effect: 'refund' });
    expect(view.request).toEqual({ tool: 'issue_refund', args: { amount: 20_000, invoice_id: 'inv-42' } });
    for (const [who, id] of [[CAROL, holdId], [ALICE, holdId], [BOB, 'hold_unknown']] as const) {
      const missing = await d.api('GET', `/v0/holds/${id}`, { token: token(who) });
      expect(missing.status).toBe(404);
      expect(missing.body).toEqual({ error: 'not_found' });
    }
  });

  it('POST /v0/holds/{holdId}/decision approves: 200 executing, then the call runs once', async () => {
    const d = await deployment();
    const holdId = await d.held();
    const reply = await d.api('POST', `/v0/holds/${holdId}/decision`, {
      token: token(BOB),
      body: { decision: 'approve', statementDigest: await digestOf(d, holdId), attestation: 'c2lnbmVk' },
    });
    expect(reply).toMatchObject({ status: 200, body: { ok: true, status: 'executing' } });
    await d.assembled.gate.runsIdle();
    expect(d.calls).toHaveLength(1);
    expect(((await d.api('GET', `/v0/holds/${holdId}`, { token: token(BOB) })).body as HoldView).status).toBe('completed');
    const approval = (await d.evidence()).find((e) => e.phase === 'approval' && e.outcome === 'allow')!;
    expect(approval.approval).toMatchObject({ approverKind: 'verified', approverRole: 'finance', attestation: 'c2lnbmVk' });
  });

  it('D-18-51: during the clock alarm a decision and a dead-letter action answer 503 { ok: false, reason: clock_unavailable } with no detail; the hold stays pending; both work once the clock catches up', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const d = await deployment();
      const dead = await d.deadLetter();
      d.calls.length = 0;
      const erin = token(ERIN);
      const deadView = (await d.api('GET', `/v0/dead-letters/${dead}`, { token: erin })).body as { statementDigest: string; executions: { id: string }[] };
      const settle = { action: 'settle_done', executionId: deadView.executions[0]!.id, statementDigest: deadView.statementDigest, resultRef: 'txn-42' };
      const holdId = await d.held(undefined, 'inv-43');
      const decision = { decision: 'deny', statementDigest: await digestOf(d, holdId) };

      d.advance(-60_000);
      const refused = await d.api('POST', `/v0/holds/${holdId}/decision`, { token: token(BOB), body: decision });
      expect([refused.status, refused.body]).toEqual([503, { ok: false, reason: 'clock_unavailable' }]);
      const action = await d.api('POST', `/v0/dead-letters/${dead}/action`, { token: erin, body: settle });
      expect([action.status, action.body]).toEqual([503, { ok: false, reason: 'clock_unavailable' }]);
      expect(((await d.api('GET', `/v0/holds/${holdId}`, { token: token(BOB) })).body as HoldView).status).toBe('pending');
      expect(((await d.api('GET', `/v0/dead-letters/${dead}`, { token: erin })).body as { status: string }).status).toBe('uncertain');
      const records = (await d.evidence()).filter((e) => e.rulesFired.some((rule) => rule.endsWith('.clock_unavailable')));
      expect(records.map((e) => [e.phase, e.outcome, e.rulesFired, e.holdId])).toEqual(
        expect.arrayContaining([
          ['approval', 'deny', ['approval.clock_unavailable'], null],
          ['dead_letter', 'deny', ['dead_letter.clock_unavailable'], null],
        ]),
      );
      expect(records).toHaveLength(2);

      d.advance(60_000);
      expect((await d.api('POST', `/v0/holds/${holdId}/decision`, { token: token(BOB), body: decision })).body).toEqual({ ok: true, status: 'denied' });
      expect((await d.api('POST', `/v0/dead-letters/${dead}/action`, { token: erin, body: settle })).body).toEqual({ ok: true, status: 'completed' });
      expect(d.calls).toEqual([]);
      // One warning when the alarm raised and one when it cleared (the fixture's startup warning aside).
      expect(warn.mock.calls.map(([line]) => String(line)).filter((line) => line.startsWith('MCPack: clock alarm'))).toHaveLength(2);
    } finally {
      warn.mockRestore();
    }
  });

  it('refuses unknown paths (404), wrong methods (405 with Allow), other media types (415), oversize bodies (413) and malformed requests (400)', async () => {
    const d = await deployment({ listener: { socketPath: join(await tempDir(), 'a.sock'), maxBodyBytes: 512 } });
    const holdId = await d.held();
    const bob = token(BOB);
    for (const path of ['/', '/v1/holds', '/v0', '/v0/plans', '/v0/holds/', `/v0/holds/${holdId}/approve`, '/v0/holds/a%2Fb', '/v0/holds/a/b/c/d', `/v0/holds/${holdId}?x=1`, '//v0/holds', '/v0/dead-letters/x/decision']) {
      const reply = await d.api('GET', path, { token: bob });
      expect([path, reply.status, reply.body]).toEqual([path, 404, { error: 'not_found' }]);
    }
    for (const [method, path, allow] of [
      ['POST', '/v0/holds', 'GET'],
      ['DELETE', `/v0/holds/${holdId}`, 'GET'],
      ['GET', `/v0/holds/${holdId}/decision`, 'POST'],
      ['PUT', `/v0/dead-letters/${holdId}/action`, 'POST'],
      ['HEAD', '/v0/dead-letters', 'GET'],
    ] as const) {
      const reply = await d.api(method, path, { token: bob });
      expect([method, path, reply.status, reply.headers.allow]).toEqual([method, path, 405, allow]);
    }
    const decision = `/v0/holds/${holdId}/decision`;
    expect((await d.api('POST', decision, { token: bob, raw: '{}', headers: { 'content-type': 'text/plain' } })).status).toBe(415);
    expect((await d.api('POST', decision, { token: bob, raw: '{}', headers: { 'content-length': '513' } })).status).toBe(413);
    // A body longer than declared is cut by HTTP framing; one sent chunked past the limit is 413 while reading.
    const chunked = await d.api('POST', decision, { token: bob, raw: `{"pad":"${'x'.repeat(600)}"}`, headers: { 'transfer-encoding': 'chunked' } });
    expect(chunked.status).toBe(413);
    const digest = await digestOf(d, holdId);
    for (const raw of [
      '',
      'not json',
      '[]',
      '"approve"',
      '{"decision":"approve","decision":"deny","statementDigest":"x"}',
      '{"__proto__":{"decision":"approve"}}',
      `{"decision":"approve","statementDigest":"${digest}","args":{"amount":1}}`,
      '{"decision":"maybe","statementDigest":"x"}',
      Buffer.from([0x7b, 0xff, 0x7d]),
    ]) {
      const reply = await d.api('POST', decision, { token: bob, raw });
      expect([String(raw), reply.status, reply.body]).toEqual([String(raw), 400, { error: 'invalid_request' }]);
    }
    for (const query of ['?status=sleeping', '?limit=0', '?limit=101', '?limit=ten', '?cursor=a%20b', '?status=pending&status=denied', '?order=asc']) {
      expect([query, (await d.api('GET', `/v0/holds${query}`, { token: bob })).status]).toEqual([query, 400]);
    }
    expect((await d.api('GET', '/v0/dead-letters?status=uncertain', { token: bob })).status).toBe(400);
    // Nothing above decided anything.
    expect(((await d.api('GET', `/v0/holds/${holdId}`, { token: bob })).body as HoldView).status).toBe('pending');
  });

  it('serves dead letters to the dead-letter role: the list, one view, and actions; a malformed action is 400', async () => {
    const d = await deployment();
    const holdId = await d.deadLetter();
    const erin = token(ERIN);
    const list = (await d.api('GET', '/v0/dead-letters', { token: erin })).body as { items: { holdId: string; executions: { id: string }[] }[] };
    expect(list.items.map((i) => i.holdId)).toEqual([holdId]);
    expect((await d.api('GET', '/v0/dead-letters', { token: token(BOB) })).body).toEqual({ items: [] });
    expect((await d.api('GET', '/v0/dead-letters?limit=1&cursor=hmac-sha384:ct-1:00', { token: erin })).status).toBe(200);
    const view = (await d.api('GET', `/v0/dead-letters/${holdId}`, { token: erin })).body as { statementDigest: string; executions: { id: string }[] };
    expect((await d.api('GET', `/v0/dead-letters/${holdId}`, { token: token(BOB) })).status).toBe(404);
    const action = (extra: Json) => ({ action: 'settle_done', executionId: view.executions[0]!.id, statementDigest: view.statementDigest, ...extra });
    const path = `/v0/dead-letters/${holdId}/action`;
    expect((await d.api('POST', path, { token: erin, body: action({ args: { amount: 1 } }) })).body).toEqual({ error: 'invalid_request' });
    expect((await d.api('POST', path, { token: erin, body: action({ action: 'retry' }) })).status).toBe(400);
    expect((await d.api('POST', path, { token: erin, body: action({ executionId: 'exe_other' }) })).body).toEqual({ ok: false, reason: 'stale_execution' });
    // 21A-05 (contracts draft §5.3): an execution ID of 1 to 64 bytes of [A-Za-z0-9_-]; any other shape is 400.
    for (const executionId of ['', 'x'.repeat(65), 'exe.other', 'exe other']) {
      expect([executionId, (await d.api('POST', path, { token: erin, body: action({ executionId }) })).status]).toEqual([executionId, 400]);
    }
    expect((await d.api('POST', path, { token: erin, body: action({ executionId: 'x'.repeat(64) }) })).body).toEqual({ ok: false, reason: 'stale_execution' });
    const notDone = await d.api('POST', path, { token: erin, body: action({ action: 'settle_not_done', reason: 'checked upstream' }) });
    expect(notDone).toMatchObject({ status: 403, body: { ok: false, reason: 'override_required' } });
    const done = await d.api('POST', path, { token: erin, body: action({ resultRef: 'txn-42' }) });
    expect(done).toMatchObject({ status: 200, body: { ok: true, status: 'completed' } });
  });
});

// ─── CN-2: the status table ────────────────────────────────────────────────────

describe('CN-2: HTTP statuses (ADR-004 decision 10)', () => {
  it('CN-2: every refusal maps to ADR-004 decision 10\'s status', () => {
    const expected: Record<KnownDeadLetterRefusal, number> = {
      not_found: 404,
      self_approval: 403,
      override_required: 403,
      already_decided: 409,
      stale_statement: 409,
      stale_execution: 409,
      attempt_limit: 409,
      expired: 410,
      request_deleted: 410,
      attestation_too_large: 413,
      record_too_large: 413,
      request_key_unavailable: 503,
      caller_check_unavailable: 503,
      clock_unavailable: 503,
      engine_unavailable: 503,
      journal_unavailable: 503,
      watch_mode: 409,
      attestation_invalid: 400,
    };
    expect(REFUSAL_STATUS).toEqual(expected);
    expect(Object.isFrozen(REFUSAL_STATUS)).toBe(true);
  });

  it('CN-2: a refusal answers its status with the queue\'s answer; a TypeError is 400; any other failure 503 with no detail', async () => {
    const principal = createStaticPrincipal({ issuer: 'static', subject: 's', tenant: 'local', userKey: 'k', role: 'finance' });
    const routes: ApproverRoute[] = [
      { name: 'holds', query: '' },
      { name: 'hold', holdId: 'h' },
      { name: 'decision', holdId: 'h' },
      { name: 'deadLetters', query: '' },
      { name: 'deadLetter', holdId: 'h' },
      { name: 'action', holdId: 'h' },
    ];
    const queueThrowing = (error: unknown): ApprovalQueue => {
      const fail = () => Promise.reject(error);
      return { list: fail, get: fail, decide: fail, deadLetters: fail, deadLetter: fail, act: fail };
    };
    for (const route of routes) {
      const secret = 'internal detail: disk /var/state full';
      expect(await runRoute(queueThrowing(new TypeError('MCPack: malformed')), principal, route, {})).toBe(ANSWERS.invalidRequest);
      for (const error of [new Error(secret), new TypeError(secret), secret]) {
        const answer = await runRoute(queueThrowing(error), principal, route, {});
        expect(answer).toBe(ANSWERS.unavailable);
        expect(answer.body).not.toContain('disk');
      }
    }
    // Each refusal reason, through the decision and action routes.
    for (const reason of Object.keys(REFUSAL_STATUS) as KnownDeadLetterRefusal[]) {
      const answering = { decide: async () => ({ ok: false, reason }), act: async () => ({ ok: false, reason }) } as unknown as ApprovalQueue;
      for (const route of [routes[2]!, routes[5]!]) {
        const answer = await runRoute(answering, principal, route, {});
        // D9 (19-09): 19-FORMAT-DRAFT §11.2's fixed body.
        const body = reason === 'journal_unavailable' ? { error: 'journal_unavailable' } : { ok: false, reason };
        expect([reason, answer.status, JSON.parse(answer.body)]).toEqual([reason, REFUSAL_STATUS[reason], body]);
      }
    }
    // A POST route without a parsed body is 400 (the listener never sends one).
    expect(await runRoute(queueThrowing(new Error('x')), principal, routes[2]!)).toBe(ANSWERS.invalidRequest);
    expect(await runRoute(queueThrowing(new Error('x')), principal, routes[5]!)).toBe(ANSWERS.invalidRequest);
    expect(matchRoute(undefined, undefined)).toEqual({ ok: false, answer: ANSWERS.notFound });
  });

  it('CN-2: through the listener: 404, 403, 409, 410, 413 and 400 refusals, and 200 for a run refused at its checks', async () => {
    let active = true;
    const d = await deployment({ extra: { callerStatus: async () => active } });
    const decide = async (holdId: string, who: string, body: Json) =>
      d.api('POST', `/v0/holds/${holdId}/decision`, { token: token(who), body: { decision: 'approve', statementDigest: await digestOf(d, holdId), ...body } });

    expect(await d.api('POST', '/v0/holds/hold_nope/decision', { token: token(BOB), body: { decision: 'approve', statementDigest: 'sha384:00' } })).toMatchObject({
      status: 404,
      body: { ok: false, reason: 'not_found' },
    });
    const h1 = await d.held(undefined, 'inv-1');
    expect(await decide(h1, BOB, { statementDigest: 'sha384:00' })).toMatchObject({ status: 409, body: { ok: false, reason: 'stale_statement' } });
    expect(await decide(h1, BOB, { attestation: 'not base64url!' })).toMatchObject({ status: 400, body: { ok: false, reason: 'attestation_invalid' } });
    expect(await decide(h1, BOB, { attestation: 'A'.repeat(4097) })).toMatchObject({ status: 413, body: { ok: false, reason: 'attestation_too_large' } });
    // The same person with the finance role, through another client: a self-approval.
    const selfToken = issuer.mint({ sub: 'person-a-finance', oid: ALICE, client_id: 'other-app' }, { aud: AUDIENCE_APPROVER });
    const self = await d.api('POST', `/v0/holds/${h1}/decision`, {
      token: selfToken,
      body: { decision: 'approve', statementDigest: await digestOf(d, h1) },
    });
    expect(self).toMatchObject({ status: 403, body: { ok: false, reason: 'self_approval' } });
    expect(await decide(h1, BOB, {})).toMatchObject({ status: 200, body: { ok: true, status: 'executing' } });
    expect(await decide(h1, DAVE, { statementDigest: undefined })).toMatchObject({ status: 409, body: { ok: false, reason: 'already_decided' } });
    await d.assembled.gate.runsIdle();

    // The caller-status hook says the caller left: the approval is recorded, the run refused (200).
    const h2 = await d.held(undefined, 'inv-2');
    active = false;
    expect(await decide(h2, BOB, {})).toMatchObject({ status: 200, body: { ok: true, status: 'refused', refusal: 'caller_inactive' } });
    active = true;

    // Past the hold's expiry (the plan's, one hour): 410.
    const h3 = await d.held(undefined, 'inv-3');
    const digest = await digestOf(d, h3);
    d.advance(2 * 3600 * 1000);
    const late = await d.api('POST', `/v0/holds/${h3}/decision`, { token: token(BOB), body: { decision: 'approve', statementDigest: digest } });
    expect(late).toMatchObject({ status: 410, body: { ok: false, reason: 'expired' } });
  });

  it('CN-2: a caller-status hook that fails is 503 caller_check_unavailable; the hold stays pending', async () => {
    const d = await deployment({
      extra: {
        callerStatus: async () => {
          throw new Error('directory unreachable at 10.0.0.1');
        },
      },
    });
    const holdId = await d.held();
    const reply = await d.api('POST', `/v0/holds/${holdId}/decision`, {
      token: token(BOB),
      body: { decision: 'approve', statementDigest: await digestOf(d, holdId) },
    });
    expect(reply).toMatchObject({ status: 503, body: { ok: false, reason: 'caller_check_unavailable' } });
    expect(reply.text).not.toContain('10.0.0.1');
    expect(((await d.api('GET', `/v0/holds/${holdId}`, { token: token(BOB) })).body as HoldView).status).toBe('pending');
  });

  it('CN-2: a store that refuses the decision is 503 with no detail; the hold is unchanged', async () => {
    const d = await deployment({ failing: true });
    const holdId = await d.held();
    const digest = await digestOf(d, holdId);
    const store = d.store as ReturnType<typeof failingStore>;
    store.failWith = (batch) => (Object.keys(batch.put).some((key) => key.startsWith('hold/')) ? { ok: false, conflict: 'disk full at /var/state' } : undefined);
    const reply = await d.api('POST', `/v0/holds/${holdId}/decision`, { token: token(BOB), body: { decision: 'deny', statementDigest: digest } });
    expect(reply.status).toBe(503);
    expect(reply.body).toEqual({ error: 'unavailable' });
    expect(reply.text).not.toContain('disk');
    store.failWith = undefined;
    expect(((await d.api('GET', `/v0/holds/${holdId}`, { token: token(BOB) })).body as HoldView).status).toBe('pending');
  });
});

// ─── AP-10: one decision per hold ──────────────────────────────────────────────

describe('AP-10 (single copy): two approvers at once', () => {
  it('AP-10: two approvers decide the same hold at once → exactly one decision is recorded; the other gets 409 already_decided', async () => {
    const d = await deployment();
    for (const [first, second] of [
      ['approve', 'approve'],
      ['approve', 'deny'],
      ['deny', 'approve'],
    ] as const) {
      const holdId = await d.held(undefined, `inv-${first.length}${second.length}`);
      const statementDigest = await digestOf(d, holdId);
      const replies = await Promise.all([
        d.api('POST', `/v0/holds/${holdId}/decision`, { token: token(BOB), body: { decision: first, statementDigest } }),
        d.api('POST', `/v0/holds/${holdId}/decision`, { token: token(DAVE), body: { decision: second, statementDigest } }),
      ]);
      const statuses = replies.map((r) => r.status).sort();
      expect(statuses).toEqual([200, 409]);
      const loser = replies.find((r) => r.status === 409)!;
      expect(loser.body).toEqual({ ok: false, reason: 'already_decided' });
      await d.assembled.gate.runsIdle();
      const decided = (await d.evidence()).filter((e) => e.holdId === holdId && e.phase === 'approval' && !e.rulesFired.includes('approval.already_decided'));
      expect(decided).toHaveLength(1);
    }
    // Exactly the approvals that won ran, once each.
    const wins = (await d.evidence()).filter((e) => e.phase === 'approval' && e.rulesFired.includes('approval.approved'));
    expect(d.calls).toHaveLength(wins.length);
  });
});

// ─── 21A-20: a watch copy approves nothing (draft 2.6, A-14, B-21A-13) ───────────────────

describe('21A-20: a watch copy over what an enforce generation left', { timeout: SLOW_TEST_TIMEOUT }, () => {
  /** An enforce generation's call hold, plan hold and dead letter; then a watch copy of the same deployment and an approver API over its queue. */
  async function generations() {
    // One deployment's keys: a watch generation reads what enforce wrote.
    const keys = configKeys();
    const enforcing = await deployment({ extra: { keys } });
    const alice = await enforcing.caller();
    const callHold = await enforcing.held(alice);
    const plan = await enforcing.call(alice, 'declare_intent', { goal: 'a large run', tools: ['issue_refund'], limits: { issue_refund: { max_calls: 21 } } });
    expect(plan.status).toBe('held');
    const planHold = plan.hold_id as string;
    const deadLetter = await enforcing.deadLetter();
    const view = async (id: string): Promise<HoldView> => (await enforcing.api('GET', `/v0/holds/${id}`, { token: token(BOB) })).body as HoldView;
    const digests = { call: (await view(callHold)).statementDigest, plan: (await view(planHold)).statementDigest };
    await enforcing.surface.handle.destroy();
    const watching = await deployment({ enforce: false, from: enforcing, listener: false, extra: { keys } });
    const bound = await startApproverListener({
      queue: watching.assembled.handle.approvals,
      authenticate: (authorization) => watching.assembled.runtime.authenticate('approver', authorization),
      options: { socketPath: join(await tempDir(), 'watch.sock') },
    });
    cleanups.push(() => bound.close());
    const as = (who: string, method: string, target: string, body?: unknown) => api(bound.address, method, target, { token: token(who), ...(body === undefined ? {} : { body }) });
    return { enforcing, watching, callHold, planHold, deadLetter, digests, as };
  }

  const stateOf = async (memory: Awaited<ReturnType<typeof generations>>['watching']['memory']): Promise<string> => {
    const out: [string, unknown][] = [];
    for await (const [key, entry] of memory.scan('')) out.push([key, entry]);
    return JSON.stringify(out);
  };

  it('decide and act answer watch_mode at HTTP 409 for a call hold, a plan hold, a dead letter and an unknown hold; nothing is written, and no hold is read', async () => {
    const g = await generations();
    const before = await stateOf(g.watching.memory);
    const refusal = { ok: false, reason: 'watch_mode' };
    for (const [holdId, digest] of [[g.callHold, g.digests.call], [g.planHold, g.digests.plan], ['hld_unknown', g.digests.call]] as const) {
      for (const decision of ['approve', 'deny'] as const) {
        const answer = await g.as(BOB, 'POST', `/v0/holds/${holdId}/decision`, { decision, statementDigest: digest });
        expect([answer.status, answer.body]).toEqual([409, refusal]);
        expect(answer.text).toBe('{"ok":false,"reason":"watch_mode"}');
      }
    }
    for (const holdId of [g.deadLetter, 'hld_unknown']) {
      const answer = await g.as(ERIN, 'POST', `/v0/dead-letters/${holdId}/action`, { action: 'settle_done', resultRef: 'ref-1' });
      expect([answer.status, answer.text]).toEqual([409, '{"ok":false,"reason":"watch_mode"}']);
    }
    // In process, the same: before anything is read (an unknown hold is not `not_found`) or written (no `approval` record, no state change).
    const approver = await g.watching.assembled.runtime.authenticate('approver', `Bearer ${token(BOB)}`);
    const operator = await g.watching.assembled.runtime.authenticate('approver', `Bearer ${token(ERIN)}`);
    expect(await g.watching.assembled.handle.approvals.decide(approver, g.callHold, { decision: 'approve', statementDigest: g.digests.call as never })).toEqual(refusal);
    expect(await g.watching.assembled.handle.approvals.decide(approver, g.planHold, { decision: 'deny', statementDigest: g.digests.plan as never })).toEqual(refusal);
    expect(await g.watching.assembled.handle.approvals.decide(approver, 'hld_unknown', { decision: 'approve', statementDigest: g.digests.call as never })).toEqual(refusal);
    expect(await g.watching.assembled.handle.approvals.act(operator, g.deadLetter, { action: 'settle_done', resultRef: 'ref-1' } as never)).toEqual(refusal);
    expect(await stateOf(g.watching.memory)).toBe(before);
    // No `approval` record, as a refused attempt writes in enforce.
    expect((await g.watching.evidence()).filter((record) => record.phase === 'approval' && record.rulesFired.some((r) => r.startsWith('approval.unknown')))).toEqual([]);
  });

  it('list, get, deadLetters and deadLetter answer as in enforce: the holds an enforce generation left are listed and the dead letter is there to read', async () => {
    const g = await generations();
    const listed = await g.as(BOB, 'GET', '/v0/holds');
    expect(listed.status).toBe(200);
    expect((listed.body as { holds: { holdId: string }[] }).holds.map((h) => h.holdId)).toContain(g.callHold);
    expect(await g.as(BOB, 'GET', `/v0/holds/${g.callHold}`)).toMatchObject({ status: 200, body: { holdId: g.callHold, status: 'pending' } });
    expect((await g.as(ERIN, 'GET', '/v0/dead-letters')).status).toBe(200);
    expect(((await g.as(ERIN, 'GET', '/v0/dead-letters')).body as { items: { holdId: string }[] }).items.map((i) => i.holdId)).toEqual([g.deadLetter]);
    expect(await g.as(ERIN, 'GET', `/v0/dead-letters/${g.deadLetter}`)).toMatchObject({ status: 200, body: { holdId: g.deadLetter } });
    expect((await g.as(BOB, 'GET', '/v0/holds/hld_unknown')).status).toBe(404);
  });

  it('a pending hold an enforce generation left expires at its deadline in a watch copy; the dead letter stays for an operator', async () => {
    const g = await generations();
    expect(await g.as(BOB, 'GET', `/v0/holds/${g.callHold}`)).toMatchObject({ body: { status: 'pending' } });
    g.watching.advance(25 * 3_600_000);
    // The sweep (a timer, 10 ms here) expires it: a watch copy runs it as enforce does.
    await vi.waitFor(async () => expect(await g.as(BOB, 'GET', `/v0/holds/${g.callHold}`)).toMatchObject({ body: { status: 'expired' } }), { timeout: 10_000, interval: 20 });
    expect(g.watching.assembled.handle.metrics().holds.expired).toBeGreaterThan(0);
    // The operator's dead letter has no deadline the sweep acts on: still there, still refused here.
    expect((await g.as(ERIN, 'GET', `/v0/dead-letters/${g.deadLetter}`)).status).toBe(200);
    expect((await g.as(ERIN, 'POST', `/v0/dead-letters/${g.deadLetter}/action`, { action: 'settle_done', resultRef: 'ref-1' })).body).toEqual({ ok: false, reason: 'watch_mode' });
  });

  it('a watch copy\'s own listener never binds: the serving surface answers a listener with no socket, no file and no directory', async () => {
    const dir = await tempDir();
    const socketPath = join(dir, 'never.sock');
    const d = await deployment({ enforce: false, listener: { socketPath } });
    expect(d.listener.active).toBe(false);
    expect(d.listener.address).toEqual({ socketPath });
    expect(() => lstatSync(socketPath)).toThrow();
    expect(await fsp.readdir(dir)).toEqual([]);
  });
});

// ─── AP-12: the developer approver, server side ───────────────────────────────

const CALLER: StaticPrincipalConfig = { issuer: 'static', subject: 'stdio', tenant: 'local', userKey: '["static","stdio"]', role: 'agent' };
const DEVELOPER: StaticPrincipalConfig = { issuer: 'static', subject: 'dev-approver', tenant: 'local', userKey: '["static","dev-approver"]', role: 'finance' };

/** A token file with mode 600 in a fresh directory. */
async function tokenFile(mode = 0o600, value = randomBytes(32).toString('base64url')): Promise<{ path: string; token: string }> {
  const path = join(await tempDir(), 'approver.token');
  await fsp.writeFile(path, `${value}\n`, { mode });
  await fsp.chmod(path, mode);
  return { path, token: value };
}

// B-21A-4 (21A-11): the developer approver refuses an enforce start, so the tests that enable it run in watch mode.
describe('AP-12 (server side): a static approver only with the developer approver, never for HTTP in enforce mode', () => {
  it('AP-12: without the developer approver, a static approver principal is refused: at the approver API (401) and by the queue (not_found)', async () => {
    const staticApprover = createStaticPrincipal(DEVELOPER);
    const d = await deployment({
      identity: {
        issuers: [{ issuer: issuer.issuer, namespace: 'a', tenant: { claim: 'tid' }, person: { claim: 'oid' } }],
        resources: { approver: AUDIENCE_APPROVER },
        verifier,
        static: CALLER,
        // A custom resolver that hands out a static principal at the approver endpoint.
        resolver: (input) => (input.endpoint === 'approver' ? staticApprover : null),
      },
    });
    const holdId = await d.held(d.assembled.runtime.staticPrincipal);
    const reply = await d.api('GET', '/v0/holds', { token: token(BOB) });
    expect(reply.status).toBe(401);
    const record = (await d.memory.get<{ statementDigest: string }>(await holdKey(d, holdId)))!.value;
    expect(await d.surface.handle.approvals.decide(staticApprover, holdId, { decision: 'approve', statementDigest: record.statementDigest as never })).toEqual({
      ok: false,
      reason: 'not_found',
    });
    expect(await d.surface.handle.approvals.list(staticApprover)).toEqual({ holds: [] });
  });

  it('AP-12: enabled, the developer approver\'s token over the local socket is accepted (a wrong token is 401); a watch copy makes no hold and its listener never listens, so the API is the low-level listener\'s', async () => {
    const file = await tokenFile();
    const d = await deployment({
      identity: { static: CALLER },
      extra: { developerApprover: { principal: DEVELOPER, tokenFile: file.path } },
    });
    // 21A-17a: a watch copy holds nothing (draft 2.1), and enforce refuses the developer approver (B-21A-4). 21A-20: a
    // watch copy's own listener never listens (draft 2.6), so the developer approver's token is judged on the listener
    // function the serving surface wraps, over the watch copy's queue.
    expect(textOf(await d.assembled.gate.callTool(d.assembled.runtime.staticPrincipal, 'issue_refund', { invoice_id: 'inv-1', amount: 20_000 }, new AbortController().signal))).not.toContain('hold_id');
    expect(d.listener.active).toBe(false);
    const bound = await startApproverListener({
      queue: d.assembled.handle.approvals,
      authenticate: () => Promise.reject(new Error('this test verifies no token')),
      developer: { principal: d.assembled.developer!.principal, tokenFile: file.path },
      options: { socketPath: join(await tempDir(), 'approver.sock') },
    });
    cleanups.push(() => bound.close());
    const get = (target: string, opts: RequestOptions) => api(bound.address, 'GET', target, opts);
    expect((await get('/v0/holds', { token: randomBytes(32).toString('base64url') })).status).toBe(401);
    for (const authorization of [`Bearer ${file.token}x`, `Basic ${file.token}`, `Bearer  ${file.token}`, file.token]) {
      expect((await get('/v0/holds', { authorization })).status).toBe(401);
    }
    expect(await get('/v0/holds', { authorization: `bearer ${file.token}` })).toMatchObject({ status: 200, body: { holds: [] } });
    expect((await get('/v0/holds/hld_unknown', { token: file.token })).status).toBe(404);

    // Opt-in loopback TCP takes it too; verified tokens are refused here, with no verifier configured.
    const tcp = await startApproverListener({
      queue: d.assembled.handle.approvals,
      authenticate: () => Promise.reject(new Error('this test verifies no token')),
      developer: { principal: d.assembled.developer!.principal, tokenFile: file.path },
      options: { tcp: {} },
    });
    cleanups.push(() => tcp.close());
    expect((await api(tcp.address, 'GET', '/v0/holds', { token: file.token })).status).toBe(200);
    expect((await api(tcp.address, 'GET', '/v0/holds', { token: token(BOB) })).status).toBe(401);
  });

  it('AP-12: never for an HTTP deployment in enforce mode: with identity.resources.mcp set, startup is refused', async () => {
    const file = await tokenFile();
    const http = (enforce: boolean) =>
      deployment({
        identity: {
          issuers: [{ issuer: issuer.issuer, namespace: 'a', tenant: { claim: 'tid' }, person: { claim: 'oid' } }],
          resources: { mcp: AUDIENCE_MCP, approver: AUDIENCE_APPROVER },
          verifier,
        },
        extra: { developerApprover: { principal: DEVELOPER, tokenFile: file.path } },
        listener: false,
        enforce,
      });
    await expect(http(false)).rejects.toThrow(
      'MCPack: config.developerApprover is never enabled for a deployment that serves HTTP, in watch or enforce mode (identity.resources.mcp is set); approvers there present verified tokens.',
    );
    // In enforce mode the separate-OS-user check refuses it first, HTTP or not (B-21A-4).
    await expect(http(true)).rejects.toThrow(/^MCPack: config\.enforce is given, but the separate-OS-user check failed: developer_approver \(config\.developerApprover is set; /);
  });

  it('refuses an unsafe or malformed developer token file when the listener starts; no error repeats the token', async () => {
    const secret = 'Z'.repeat(50);
    const cases: [() => Promise<string>, string][] = [
      [async () => (await tokenFile(0o644, secret)).path, "MCPack: the developer approver's token file has mode 644; it must be readable and writable by its owner only (600)."],
      [async () => (await tokenFile(0o600, 'short')).path, "MCPack: the developer approver's token file must hold one token of 43 to 512 base64url characters (256 bits or more)."],
      [async () => join(await tempDir(), 'missing'), "MCPack: the developer approver's token file could not be read (ENOENT)."],
      [async () => {
        const real = await tokenFile(0o600, secret);
        const link = join(await tempDir(), 'link');
        await fsp.symlink(real.path, link);
        return link;
      }, "MCPack: the developer approver's token file is a symlink; name the file itself."],
      [async () => tempDir(), "MCPack: the developer approver's token file is not a regular file."],
    ];
    for (const [make, message] of cases) {
      const path = await make();
      const d = await deployment({ identity: { static: CALLER }, extra: { developerApprover: { principal: DEVELOPER, tokenFile: path } }, listener: false });
      // 21A-20: a watch copy reads no token file (its listener never listens), so the listener function judges it.
      const error = await startApproverListener({
        queue: d.assembled.handle.approvals,
        authenticate: () => Promise.reject(new Error('none')),
        developer: { principal: d.assembled.developer!.principal, tokenFile: path },
        options: { socketPath: join(await tempDir(), 'a.sock') },
      }).then(
        () => undefined,
        (e: unknown) => e as Error,
      );
      expect(error?.message).toBe(message);
      expect(error?.message).not.toContain(secret);
    }
    const owned = await tokenFile();
    await expect(readDeveloperToken(owned.path, process.getuid!() + 1)).rejects.toThrow("MCPack: the developer approver's token file is owned by another user.");
    expect(await readDeveloperToken(owned.path)).toBe(owned.token);
  });

  it('checks config.developerApprover at startup', async () => {
    const file = await tokenFile();
    const cases: [unknown, string][] = [
      ['yes', 'MCPack: config.developerApprover must be an object, but it is the string "yes".'],
      [{ principal: DEVELOPER, tokenFile: file.path, extra: 1 }, 'MCPack: config.developerApprover has the unknown key "extra"; it accepts "principal", "tokenFile".'],
      [{ tokenFile: file.path }, "MCPack: config.developerApprover.principal must be a static principal ({ issuer, subject, tenant, userKey, role }), but it is undefined."],
      [{ principal: { ...DEVELOPER, role: 'auditor' }, tokenFile: file.path }, 'MCPack: config.developerApprover.principal: the static principal\'s role "auditor" is not defined in config.roles.'],
      [{ principal: DEVELOPER, tokenFile: '' }, 'MCPack: config.developerApprover.tokenFile must name the token file, but it is the string "".'],
    ];
    for (const [developerApprover, message] of cases) {
      await expect(
        deployment({ identity: { static: CALLER }, extra: { developerApprover: developerApprover as never }, listener: false }),
      ).rejects.toThrow(message);
    }
  });
});

// ─── Several copies: two listener duty holders binding at once (19-12; review I-7) ──

/** A host that holds the listener duty and calls the work's hooks on demand. */
function heldHost(): ApproverDutyHost & { work?: DutyWork; handle?: DutyHandle } {
  const host: ApproverDutyHost & { work?: DutyWork; handle?: DutyHandle } = {
    register(work) {
      host.work = work;
      host.handle = Object.freeze({ name: 'listener' as const, held: true, lockHeld: true, epoch: 1, takeovers: 0, fenceRefusals: 0, fence: () => null, fenceRefused: () => undefined });
      return host.handle;
    },
    unregister: async () => undefined,
  };
  return host;
}

describe('I-7: two listener duty holders binding at once (several copies)', () => {
  it("I-7: the one whose socket was replaced records its own socket's inode, so its stop leaves the other's live socket in place", async () => {
    const root = await tempDir();
    const path = join(root, 'approver', 'approver.sock');
    const env = { platform: 'linux' as const, uid: process.getuid!(), tmpdir: root };
    const input = { queue: {} as ApprovalQueue, authenticate: () => Promise.reject(new Error('no')), defaultSocketPath: path };
    const hosts = [heldHost(), heldHost()] as const;
    const listeners = [];
    for (const host of hosts) listeners.push(await startApproverListenerDuty(input, host, env, { healthTimeoutMs: 200, log: () => undefined }));
    cleanups.push(() => Promise.all(hosts.map((host) => host.work!.stop('stopped'))));
    // In one process both listeners would pick the same temporary name: the second binds and gives the path back once.
    await hosts[1].work!.start(hosts[1].handle!);
    await hosts[1].work!.stop('stopped');
    // Both find the path free and bind; the first rename waits for the second. Then the first lands, the second
    // lands over it, and only then does the first go on (two processes racing, in that order).
    const rename = fsp.rename.bind(fsp);
    const renamed: { readonly from: string; readonly ino: number }[] = [];
    let first: { readonly from: string; readonly to: string; readonly go: () => void } | undefined;
    vi.spyOn(fsp, 'rename').mockImplementation(async (from, to) => {
      if (first === undefined) {
        await new Promise<void>((go) => (first = { from: String(from), to: String(to), go }));
        return;
      }
      for (const [source, target] of [[first.from, first.to], [String(from), String(to)]] as const) {
        renamed.push({ from: source, ino: lstatSync(source).ino });
        await rename(source, target);
      }
      first.go();
    });
    await Promise.all(hosts.map((host) => host.work!.start(host.handle!)));
    vi.restoreAllMocks();
    expect(renamed).toHaveLength(2);
    const [loser, winner] = renamed.map((r) => (r.from.endsWith('1') ? 0 : 1));
    expect(lstatSync(path).ino).toBe(renamed[1]!.ino);
    expect(listeners[winner!]!.active).toBe(true);
    // The copy whose socket was replaced stops (it lost the duty): the other's socket stays, and answers.
    await hosts[loser!].work!.stop('lost');
    expect(lstatSync(path, { throwIfNoEntry: false })?.ino).toBe(renamed[1]!.ino);
    expect(await probeApproverSocket(path, 500)).toBe('alive');
    expect(listeners[winner!]!.active).toBe(true);
  });
});

// ─── listener.whenActive(signal?) (draft §5.6) ─────────────────────────────────

const CLOSED_BEFORE_LISTENING = 'MCPack: the approver listener closed before this copy listened.';

/** A listener duty host whose duty this copy holds or not as the test says; it calls the work's hooks on demand. */
function switchableHost() {
  const state = { held: false, unregistered: 0, work: undefined as DutyWork | undefined };
  const handle: DutyHandle = {
    name: 'listener',
    get held() {
      return state.held;
    },
    lockHeld: true,
    epoch: 1,
    takeovers: 0,
    fenceRefusals: 0,
    fence: () => null,
    fenceRefused: () => undefined,
  };
  const host: ApproverDutyHost = {
    register(work) {
      state.work = work;
      return handle;
    },
    unregister: async () => {
      state.unregistered += 1;
      if (state.held) await state.work!.stop('stopped');
      state.held = false;
    },
  };
  return {
    host,
    state,
    /** This copy takes the duty: the work starts (and binds when it can). */
    take: async () => {
      state.held = true;
      await state.work!.start(handle);
    },
    /** A heartbeat while held (the listener binds again, or for the first time, when the path is free). */
    beat: () => state.work!.beat!(handle),
    /** This copy loses the duty: the work stops (and unbinds). */
    lose: async () => {
      state.held = false;
      await state.work!.stop('lost');
    },
  };
}

/** A duty-backed listener at `<root>/approver/approver.sock` on a switchable host: a standby until the test takes the duty. */
async function standbyListener(): Promise<{ readonly listener: MCPackApproverListener; readonly path: string } & ReturnType<typeof switchableHost>> {
  const root = await tempDir();
  const path = join(root, 'approver', 'approver.sock');
  const env = { platform: 'linux' as const, uid: process.getuid!(), tmpdir: root };
  const input = { queue: {} as ApprovalQueue, authenticate: () => Promise.reject(new Error('no')), defaultSocketPath: path };
  const host = switchableHost();
  const listener = await startApproverListenerDuty(input, host.host, env, { healthTimeoutMs: 200, log: () => undefined });
  cleanups.push(() => listener.close());
  return { listener, path, ...host };
}

/** An AbortSignal whose abort listeners are counted as added and removed (the wrapped addEventListener/removeEventListener). */
function countedSignal(): { readonly controller: AbortController; readonly signal: AbortSignal; listeners(): number } {
  const controller = new AbortController();
  const signal = controller.signal;
  const live = new Set<unknown>();
  const add = signal.addEventListener.bind(signal);
  const remove = signal.removeEventListener.bind(signal);
  signal.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject, options?: AddEventListenerOptions | boolean) => {
    if (type === 'abort') live.add(listener);
    add(type, listener, options);
  }) as typeof signal.addEventListener;
  signal.removeEventListener = ((type: string, listener: EventListenerOrEventListenerObject, options?: EventListenerOptions | boolean) => {
    if (type === 'abort') live.delete(listener);
    remove(type, listener, options);
  }) as typeof signal.removeEventListener;
  return { controller, signal, listeners: () => live.size };
}

/** Whether `promise` has settled after the queued work runs out (a few turns of the event loop). */
async function settledYet(promise: Promise<unknown>): Promise<boolean> {
  let settled = false;
  promise.then(
    () => (settled = true),
    () => (settled = true),
  );
  for (let i = 0; i < 5; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
  return settled;
}

describe.skipIf(process.platform === 'win32')('listener.whenActive(signal?): settles when this copy listens, or when it closes or the signal aborts first (draft §5.6)', () => {
  it('without a journal: resolves at once, whatever the signal (the listener is active until closed); after close() it rejects with the close error', async () => {
    const root = await tempDir();
    const listener = await startApproverListener(
      { queue: {} as ApprovalQueue, authenticate: () => Promise.reject(new Error('no')), options: { socketPath: join(root, 'run', 'approver.sock') } },
      { platform: 'linux', uid: process.getuid!(), tmpdir: root },
    );
    const signal = countedSignal();
    signal.controller.abort(new Error('aborted'));
    await expect(listener.whenActive()).resolves.toBeUndefined();
    // Already active: the listener's state decides at the call, before the signal is looked at.
    await expect(listener.whenActive(signal.signal)).resolves.toBeUndefined();
    expect(signal.listeners()).toBe(0);
    await listener.close();
    for (const call of [() => listener.whenActive(), () => listener.whenActive(signal.signal)]) {
      const error = await call().then(() => undefined, (e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe(CLOSED_BEFORE_LISTENING);
    }
    // The deployment's own listener (serve.ts) without a journal: the same.
    const d = await deployment();
    await expect(d.listener.whenActive()).resolves.toBeUndefined();
    await d.listener.close();
    await expect(d.listener.whenActive()).rejects.toThrow(CLOSED_BEFORE_LISTENING);
  });

  it('with a journal: a standby waits until this copy takes the listener duty and binds; a resolved promise stays resolved; after a duty loss a new call waits again', async () => {
    const s = await standbyListener();
    expect(s.listener.active).toBe(false);
    const first = s.listener.whenActive();
    expect(await settledYet(first)).toBe(false);
    await s.take();
    await expect(first).resolves.toBeUndefined();
    expect(s.listener.active).toBe(true);
    expect(await probeApproverSocket(s.path, 2_000)).toBe('alive');
    // Already active: at once.
    await expect(s.listener.whenActive()).resolves.toBeUndefined();
    await s.lose();
    expect(s.listener.active).toBe(false);
    await expect(first).resolves.toBeUndefined();
    const second = s.listener.whenActive();
    expect(await settledYet(second)).toBe(false);
    await s.take();
    await expect(second).resolves.toBeUndefined();
  });

  it('holding the duty is not enough: while a live socket keeps the path, it waits; the beat that binds wakes it', async () => {
    const s = await standbyListener();
    // Another listener answers at the path (the last holder, still closing), in the directory the listener prepared.
    expect((await fsp.stat(dirname(s.path))).mode & 0o777).toBe(0o700);
    const other = createHttpServer((req, res) => res.end('{}'));
    await new Promise<void>((resolve) => other.listen(s.path, resolve));
    const waiting = s.listener.whenActive();
    await s.take();
    expect(s.listener.active).toBe(false);
    expect(await settledYet(waiting)).toBe(false);
    // It closes (its socket file goes with it); this copy's next beat binds.
    other.closeAllConnections();
    await new Promise((resolve) => other.close(resolve));
    await s.beat();
    await expect(waiting).resolves.toBeUndefined();
    expect(s.listener.active).toBe(true);
  });

  it('close() rejects pending and later calls with the close error; at the call, a closed listener wins over an already-aborted signal', async () => {
    const s = await standbyListener();
    const signal = countedSignal();
    const pending = [s.listener.whenActive(), s.listener.whenActive(signal.signal)];
    expect(signal.listeners()).toBe(1);
    const closing = s.listener.close();
    for (const promise of pending) await expect(promise).rejects.toThrow(CLOSED_BEFORE_LISTENING);
    expect(signal.listeners()).toBe(0);
    await closing;
    expect(s.state.unregistered).toBe(1);
    signal.controller.abort(new Error('aborted'));
    for (const call of [() => s.listener.whenActive(), () => s.listener.whenActive(signal.signal), () => s.listener.whenActive(AbortSignal.abort('why'))]) {
      const error = await call().then(() => undefined, (e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe(CLOSED_BEFORE_LISTENING);
    }
    expect(signal.listeners()).toBe(0);
    // Taking the duty after close() changes nothing: the listener is closed.
    expect(s.listener.active).toBe(false);
  });

  it('an aborted signal rejects with its reason, aborted before the call or after it; after the call, the first event decides; the abort listener is removed when the promise settles', async () => {
    // Aborted before the call, on a standby: its reason, and no listener added.
    const s = await standbyListener();
    const reason = new Error('the operator gave up');
    const before = countedSignal();
    before.controller.abort(reason);
    await expect(s.listener.whenActive(before.signal)).rejects.toBe(reason);
    expect(before.listeners()).toBe(0);

    // Aborted after the call: its reason (the default one when none is given); activation later changes nothing.
    const after = countedSignal();
    const waiting = s.listener.whenActive(after.signal);
    expect(after.listeners()).toBe(1);
    after.controller.abort();
    await expect(waiting).rejects.toBe(after.signal.reason);
    expect((after.signal.reason as Error).name).toBe('AbortError');
    expect(after.listeners()).toBe(0);

    // Activation first: it resolves, the listener is removed, and a later abort changes nothing.
    const won = countedSignal();
    const resolving = s.listener.whenActive(won.signal);
    expect(won.listeners()).toBe(1);
    await s.take();
    await expect(resolving).resolves.toBeUndefined();
    expect(won.listeners()).toBe(0);
    won.controller.abort(new Error('late'));
    await expect(resolving).resolves.toBeUndefined();
    // Already active: at once, without adding a listener, even with an aborted signal.
    await expect(s.listener.whenActive(won.signal)).resolves.toBeUndefined();
    expect(won.listeners()).toBe(0);

    // Abort, then close: the abort decided.
    const t = await standbyListener();
    const first = countedSignal();
    const aborted = t.listener.whenActive(first.signal);
    first.controller.abort(reason);
    await t.listener.close();
    await expect(aborted).rejects.toBe(reason);
    expect(first.listeners()).toBe(0);

    // Close, then abort: the close decided.
    const u = await standbyListener();
    const second = countedSignal();
    const closed = u.listener.whenActive(second.signal);
    await u.listener.close();
    second.controller.abort(reason);
    await expect(closed).rejects.toThrow(CLOSED_BEFORE_LISTENING);
    expect(second.listeners()).toBe(0);
  });
});

// ─── The served deployment ─────────────────────────────────────────────────────

describe('the served deployment: the queue on the handle, the hooks, the approver resource', () => {
  it('handle.approvals is the gate\'s queue, with list, get, decide, deadLetters, deadLetter and act', async () => {
    const d = await deployment({ listener: false });
    const queue = d.surface.handle.approvals;
    expect(queue).toBe(d.assembled.gate.approvals);
    expect(Object.keys(queue).sort()).toEqual(['act', 'deadLetter', 'deadLetters', 'decide', 'get', 'list']);
    expect(Object.isFrozen(queue)).toBe(true);
    const bob = await d.assembled.runtime.authenticate('approver', `Bearer ${token(BOB)}`);
    const holdId = await d.held();
    expect((await queue.get(bob, holdId))?.statement?.resource).toBe(AUDIENCE_APPROVER);
    expect((await queue.list(bob)).holds).toHaveLength(1);
  });

  it('config.proofVerifiers reaches dead letters: a confirmed proof settles as not done without the override role', async () => {
    const asked: string[] = [];
    const d = await deployment({
      extra: {
        proofVerifiers: {
          issue_refund: async (input) => {
            asked.push(input.proofRef);
            return input.proofRef === 'refund-void-1';
          },
        },
      },
    });
    const holdId = await d.deadLetter();
    const erin = token(ERIN);
    const view = (await d.api('GET', `/v0/dead-letters/${holdId}`, { token: erin })).body as { statementDigest: string; executions: { id: string }[] };
    const reply = await d.api('POST', `/v0/dead-letters/${holdId}/action`, {
      token: erin,
      body: { action: 'settle_not_done', executionId: view.executions[0]!.id, statementDigest: view.statementDigest, proofRef: 'refund-void-1' },
    });
    expect(reply).toMatchObject({ status: 200, body: { ok: true, status: 'not_done' } });
    expect(asked).toEqual(['refund-void-1']);
  });

  it('checks config.callerStatus and config.proofVerifiers at startup', async () => {
    const verify = async () => true;
    const cases: [Partial<MCPackConfig>, string][] = [
      [{ callerStatus: 'yes' as never }, 'MCPack: config.callerStatus must be a function (principal, { tool, role }, signal) => Promise<boolean>, but it is the string "yes".'],
      [{ proofVerifiers: [verify] as never }, 'MCPack: config.proofVerifiers must be an object with a ProofVerifier per tool, but it is an array.'],
      [{ proofVerifiers: { refund: verify } }, 'MCPack: config.proofVerifiers names "refund", which is not a tool.'],
      [
        { proofVerifiers: { note: verify } },
        'MCPack: config.proofVerifiers["note"] is set, but config.rulebook.tools["note"] has no deadLetter; a proof verifier only settles that tool\'s dead letters.',
      ],
      [{ proofVerifiers: { issue_refund: true as never } }, 'MCPack: config.proofVerifiers["issue_refund"] must be a function, but it is boolean true.'],
      [{ proofVerifiers: JSON.parse('{"__proto__":1}') as never }, 'MCPack: config.proofVerifiers names "__proto__", which is not a tool.'],
    ];
    for (const [extra, message] of cases) {
      await expect(deployment({ extra, listener: false })).rejects.toThrow(message);
    }
    // Without a rulebook, no tool has a dead letter to settle.
    await expect(
      deployment({ extra: { rulebook: undefined as never, proofVerifiers: { issue_refund: verify } }, listener: false }),
    ).rejects.toThrow('MCPack: config.proofVerifiers["issue_refund"] is set, but config.rulebook.tools["issue_refund"] has no deadLetter');
  });

  it('refuses the approver API without a verifier and the approver resource, unless the developer approver is enabled', async () => {
    const d = await deployment({
      identity: {
        issuers: [{ issuer: issuer.issuer, namespace: 'a', tenant: { claim: 'tid' }, person: { claim: 'oid' } }],
        resources: { mcp: AUDIENCE_MCP },
        verifier,
      },
      listener: false,
    });
    await expect(d.surface.createApproverListener()).rejects.toThrow(
      'MCPack: the approver API needs identity.verifier and identity.resources.approver (its own audience).',
    );
  });
});

/** A hold's store key, through the deployment's content key. */
async function holdKey(d: Awaited<ReturnType<typeof deployment>>, holdId: string): Promise<string> {
  return holdKeyOf(d.assembled.keys!.content, holdId);
}

// ─── Principals over the identity limits (draft §7; 20-07b) ───────────────────

describe('the approver endpoint: a principal over the identity limits gets 401 invalid_token (draft §7)', () => {
  const scopes = (n: number): readonly string[] => Object.freeze(Array.from({ length: n }, (_, i) => `scope-${i}`));
  /** BOB as a principal a resolver hands over: well formed, frozen, never checked by MCPack. */
  const resolvedBob = (n: number): Principal =>
    Object.freeze({
      kind: 'verified',
      issuer: issuer.issuer,
      subject: BOB,
      tenant: 'a/t1',
      delegation: Object.freeze([]),
      scopes: scopes(n),
      quotaKey: JSON.stringify([issuer.issuer, 'a/t1', BOB, '']),
      userKey: JSON.stringify([issuer.issuer, BOB]),
    }) as Principal;
  const expectUnauthorized = (reply: { status: number; headers: IncomingHttpHeaders; body: unknown }): void => {
    expect(reply.status).toBe(ANSWERS.unauthorized.status);
    expect(reply.headers['www-authenticate']).toBe('Bearer error="invalid_token", error_description="The access token is invalid."');
    expect(reply.body).toEqual({ error: 'invalid_token' });
  };

  it('a custom resolver that gives an approver over the scope limit: 401 invalid_token; at the limit, served', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      let answer = resolvedBob(129);
      const d = await deployment({
        identity: {
          issuers: [{ issuer: issuer.issuer, namespace: 'a', tenant: { claim: 'tid' }, person: { claim: 'oid' } }],
          resources: { mcp: AUDIENCE_MCP, approver: AUDIENCE_APPROVER },
          verifier,
          resolver: (input) => (input.endpoint === 'approver' ? answer : null),
        },
      });
      expectUnauthorized(await d.api('GET', '/v0/holds', { token: token(BOB) }));
      answer = resolvedBob(128);
      expect((await d.api('GET', '/v0/holds', { token: token(BOB) })).status).toBe(200);
    } finally {
      warn.mockRestore();
    }
  });

  it('a listener whose authenticate hook gives a principal over a limit answers 401; within the limits, the hook\'s principal is checked and served', async () => {
    const d = await deployment({ listener: false });
    const holdId = await d.held();
    // BOB as the token mapping makes him, copied by a hook that isn't MCPack's: frozen, never checked.
    const bob = await d.assembled.runtime.authenticate('approver', `Bearer ${token(BOB)}`);
    let answer = Object.freeze({ ...bob, scopes: scopes(129) }) as Principal;
    const listener = await startApproverListener({
      queue: d.surface.handle.approvals,
      authenticate: () => Promise.resolve(answer),
      options: { socketPath: join(await tempDir(), 'a.sock') },
    });
    cleanups.push(() => listener.close());
    expectUnauthorized(await api(listener.address, 'GET', '/v0/holds', { token: 'any' }));
    expectUnauthorized(await api(listener.address, 'GET', `/v0/holds/${holdId}`, { token: 'any' }));
    answer = Object.freeze({ ...bob, scopes: scopes(128) }) as Principal;
    const listed = await api(listener.address, 'GET', '/v0/holds', { token: 'any' });
    expect(listed.status).toBe(200);
    expect((listed.body as { holds: HoldView[] }).holds.map((hold) => hold.holdId)).toEqual([holdId]);
  });

  it('20-RV-5 (#4): a custom resolver or an authenticate hook that gives a principal that can\'t be read gets 401 invalid_token, never a thrown error; a readable one is served', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const unreadable = unreadablePrincipals(resolvedBob(1));
      let answer: () => unknown = () => resolvedBob(1);
      const d = await deployment({
        identity: {
          issuers: [{ issuer: issuer.issuer, namespace: 'a', tenant: { claim: 'tid' }, person: { claim: 'oid' } }],
          resources: { mcp: AUDIENCE_MCP, approver: AUDIENCE_APPROVER },
          verifier,
          resolver: (input) => (input.endpoint === 'approver' ? (answer() as Principal) : null),
        },
      });
      for (const [, make] of unreadable) {
        answer = make;
        expectUnauthorized(await d.api('GET', '/v0/holds', { token: token(BOB) }));
      }
      answer = () => resolvedBob(1);
      expect((await d.api('GET', '/v0/holds', { token: token(BOB) })).status).toBe(200);

      const e = await deployment({ listener: false });
      const bob = await e.assembled.runtime.authenticate('approver', `Bearer ${token(BOB)}`);
      let hooked: () => unknown = () => bob;
      const listener = await startApproverListener({
        queue: e.surface.handle.approvals,
        authenticate: () => Promise.resolve(hooked() as Principal),
        options: { socketPath: join(await tempDir(), 'a.sock') },
      });
      cleanups.push(() => listener.close());
      for (const [, make] of unreadablePrincipals(bob)) {
        hooked = make;
        expectUnauthorized(await api(listener.address, 'GET', '/v0/holds', { token: 'any' }));
      }
      hooked = () => bob;
      expect((await api(listener.address, 'GET', '/v0/holds', { token: 'any' })).status).toBe(200);
      // Refused silently: no identity-limit line (the deployment's own startup lines aside).
      expect(warn.mock.calls.filter(([line]) => String(line).includes('identity limits'))).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });

  it('20-RV-2 (m8): a custom resolver or an authenticate hook that gives a plain, unfrozen principal within every limit is served; over a limit, 401', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const plainBob = (n: number): Principal => ({ ...resolvedBob(n), delegation: [], scopes: [...scopes(n)] }) as Principal;
      let answer = plainBob(129);
      const d = await deployment({
        identity: {
          issuers: [{ issuer: issuer.issuer, namespace: 'a', tenant: { claim: 'tid' }, person: { claim: 'oid' } }],
          resources: { mcp: AUDIENCE_MCP, approver: AUDIENCE_APPROVER },
          verifier,
          resolver: (input) => (input.endpoint === 'approver' ? answer : null),
        },
      });
      expectUnauthorized(await d.api('GET', '/v0/holds', { token: token(BOB) }));
      answer = plainBob(128);
      expect(Object.isFrozen(answer)).toBe(false);
      expect((await d.api('GET', '/v0/holds', { token: token(BOB) })).status).toBe(200);

      const e = await deployment({ listener: false });
      const holdId = await e.held();
      const bob = await e.assembled.runtime.authenticate('approver', `Bearer ${token(BOB)}`);
      let hooked = { ...bob, scopes: [...scopes(129)] } as Principal;
      const listener = await startApproverListener({
        queue: e.surface.handle.approvals,
        authenticate: () => Promise.resolve(hooked),
        options: { socketPath: join(await tempDir(), 'a.sock') },
      });
      cleanups.push(() => listener.close());
      expectUnauthorized(await api(listener.address, 'GET', '/v0/holds', { token: 'any' }));
      hooked = { ...bob, scopes: [...scopes(128)] } as Principal;
      const listed = await api(listener.address, 'GET', '/v0/holds', { token: 'any' });
      expect(listed.status).toBe(200);
      expect((listed.body as { holds: HoldView[] }).holds.map((hold) => hold.holdId)).toEqual([holdId]);
    } finally {
      warn.mockRestore();
    }
  });
});
