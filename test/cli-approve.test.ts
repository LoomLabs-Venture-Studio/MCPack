/**
 * `mcpack-approve`, the developer command-line approver (18-16; ADR-004
 * decision 10; D-18-21; REQ-v2-dev-approver).
 *
 * - AP-12 (client side): end to end through a served deployment with the
 *   developer approver and its listener: list, show, approve; the gate runs
 *   the call exactly once.
 * - CLI-1: the socket checks run before any token is sent.
 * - CLI-2: a token file that isn't private is refused; no output repeats it.
 * - CLI-3: the static approver is refused over HTTP in enforce mode.
 * - CLI-4: a CLI approval's evidence says `approverKind: 'static'`.
 * - Also: `--help`, usage errors, `deny`, `--digest`, `already_decided`,
 *   terminal escaping, exit codes, `--url`, the default socket path, and the
 *   bin shim.
 *
 * Every run goes through `cli()`, which checks that no token reaches stdout
 * or stderr and that no raw control, BiDi or invisible character does.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { promises as fsp, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createOidcVerifier } from '../packages/mcpack-oidc/src/index.js';
import { createBuildBackend } from '../src/backend.js';
import type { BuildToolDefinition } from '../src/backend.js';
import type { Principal } from '../src/contracts.js';
import { APPROVE_EXIT, APPROVE_USAGE, forTerminal, runApproveCli } from '../src/approver/cli.js';
import type { ApproveCliIo } from '../src/approver/cli.js';
import { defaultApproverSocketPath, POSIX_ONLY_MESSAGE, readDeveloperToken, readPrivateTokenFile, TOKEN_FILE_MAX_BYTES } from '../src/approver/listener.js';
import type { ListenerEnvironment } from '../src/approver/listener.js';
import { escapeForDisplay } from '../src/display.js';
import type { IdentityConfig, StaticPrincipalConfig } from '../src/identity/config.js';
import type { DeploymentKeysConfig } from '../src/keys/provider.js';
import type { Rulebook } from '../src/rulebook/types.js';
import { assemble, servingSurface, startAssembled } from '../src/serve.js';
import { HEALTHY_IO, assembleEnforcing } from './support/enforce.js';
import { createGateClock } from '../src/state/memory-store.js';
import type { GateClock } from '../src/state/memory-store.js';
import type { CallerEvidenceRecord } from '../src/state/store.js';
import { createTestMemoryStateStore } from '../src/state/test-only.js';
import type { ApproverListenerOptions, MCPackApproverListener, MCPackConfig } from '../src/types.js';
import { AUDIENCE_APPROVER, AUDIENCE_MCP, startIssuerServer, TestIssuer } from './support/identity-kit.js';
import type { IssuerServer } from './support/identity-kit.js';
import { textOf } from './support/counting-upstream.js';

// ─── The deployment ────────────────────────────────────────────────────────────

type Json = Record<string, unknown>;

const T0 = Date.UTC(2026, 11, 8, 9);
const ESC = '\u001b';
const IDP = 'https://idp.example.com';

/** ALICE asks (agent); BOB approves refunds (finance), with verified tokens. */
const ALICE = 'person-a';
const BOB = 'person-b';

/** A caller whose identity carries ANSI sequences (colour, an OSC 8 link) and BiDi controls. */
const ODD: Principal = Object.freeze({
  kind: 'verified',
  issuer: IDP,
  subject: `agent${ESC}[31m-\u202e1`,
  clientId: `app${ESC}]8;;https://evil.example.com${ESC}\\`,
  tenant: 'a/tenant-1',
  delegation: Object.freeze([Object.freeze({ subject: 'bot\u2066-2', issuer: IDP })]),
  scopes: Object.freeze([]),
  quotaKey: JSON.stringify([IDP, 'local', 'odd', '']),
  userKey: JSON.stringify([IDP, 'odd']),
  claims: Object.freeze({}),
});

const ROLE_OF: ReadonlyMap<string, string> = new Map([
  [ALICE, 'agent'],
  [BOB, 'finance'],
  [ODD.subject, 'agent'],
]);

const ROLES = {
  agent: { tools: ['issue_refund', 'note'] },
  finance: { tools: ['note'] },
  lead: { tools: ['note'] },
};

const RULEBOOK: Rulebook = {
  version: 1,
  tools: {
    issue_refund: {
      needsPlan: true,
      effect: 'refund',
      measure: { arg: '/amount', unit: 'USD cents' },
      target: { arg: '/invoice_id', canonicalise: ['trim', 'casefold'], pattern: '^inv-[0-9]+$' },
      hold: { approvalThreshold: 10_000, approverRole: 'finance' },
      sideEffects: 'once',
    },
    note: { needsPlan: false },
  },
  planApproverRole: 'lead',
  planCaps: { '*': { tools: { issue_refund: { calls: 20, measure: 1_000_000 } }, maxExpiresInSeconds: 7 * 86_400 } },
};

/** The stdio caller and the developer approver (both static, tenant `local`). */
const CALLER: StaticPrincipalConfig = { issuer: 'static', subject: 'stdio', tenant: 'local', userKey: '["static","stdio"]', role: 'agent' };
const DEVELOPER: StaticPrincipalConfig = { issuer: 'static', subject: 'dev-approver', tenant: 'local', userKey: '["static","dev-approver"]', role: 'finance' };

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
  const dir = await fsp.mkdtemp(join(tmpdir(), 'mcpack-cli-'));
  cleanups.push(() => fsp.rm(dir, { recursive: true, force: true }));
  return dir;
}

/** Every token a test wrote: no CLI output may contain one. */
const SECRETS: string[] = [];

/** A token file with `mode` in a fresh directory. */
async function tokenFile(mode = 0o600, value = randomBytes(32).toString('base64url')): Promise<{ path: string; token: string }> {
  const path = join(await tempDir(), 'approver.token');
  await fsp.writeFile(path, `${value}\n`, { mode });
  await fsp.chmod(path, mode);
  // An empty file holds no secret (and every string contains '').
  if (value !== '') SECRETS.push(value);
  return { path, token: value };
}

/** A verified token minted by the test issuer. */
function token(subject: string, aud: string = AUDIENCE_APPROVER): string {
  return issuer.mint({ sub: subject, oid: subject, client_id: `${subject}-app` }, { aud });
}

/** An HTTP deployment's identity: the test issuer and verifier, both audiences, no developer approver. */
const httpIdentity = (): IdentityConfig => ({
  issuers: [{ issuer: issuer.issuer, namespace: 'a', tenant: { claim: 'tid' }, person: { claim: 'oid' } }],
  resources: { mcp: AUDIENCE_MCP, approver: AUDIENCE_APPROVER },
  verifier,
});

interface DeploymentInput {
  /** Default: the static caller only. */
  readonly identity?: IdentityConfig;
  readonly extra?: Partial<MCPackConfig>;
  /** The approver listener's options (default: a socket in a fresh directory); false: none. */
  readonly listener?: ApproverListenerOptions | false;
  /** The store's gate clock (default: the system clock fixed at T0). */
  readonly clock?: GateClock;
}

/** A served deployment (enforce mode, rulebook, test memory store) and its approver listener. */
async function deployment(input: DeploymentInput = {}) {
  const calls: Json[] = [];
  const tools: BuildToolDefinition[] = [
    {
      name: 'issue_refund',
      inputSchema: {
        type: 'object',
        properties: { invoice_id: { type: 'string', maxLength: 64 }, amount: { type: 'integer', minimum: 0 }, memo: { type: 'string', maxLength: 256 } },
        required: ['invoice_id', 'amount'],
      },
      handler: (args: Json) => {
        calls.push(args);
        return 'refunded';
      },
    },
    { name: 'note', inputSchema: { type: 'object', properties: { text: { type: 'string' } } }, handler: () => 'noted' },
  ];
  const memory = createTestMemoryStateStore({ clock: input.clock ?? createGateClock({ wall: () => T0 }) });
  const config: MCPackConfig = {
    roles: ROLES,
    rulebook: RULEBOOK,
    keys: configKeys(),
    identity: input.identity ?? { static: CALLER },
    roleMapping: (principal) => ROLE_OF.get(principal.subject),
    ...input.extra,
  };
  // B-21A-4: the developer approver refuses an enforce start, so a deployment that sets it (and has nothing to hold)
  // runs in watch; every other deployment enforces, through the seam, and approves as a verified approver.
  const assembleInput = { ...createBuildBackend(tools), serverInfo: { name: 'cli-approve-test', version: '1.0.0' }, store: memory };
  const assembled = await startAssembled(
    config.developerApprover === undefined ? assembleEnforcing(config, assembleInput) : assemble(config, { ...assembleInput, enforceIo: HEALTHY_IO }),
  );
  const surface = servingSurface(assembled);
  cleanups.push(() => surface.handle.destroy());
  let listener: MCPackApproverListener | undefined;
  if (input.listener !== false) {
    listener = await surface.createApproverListener(input.listener ?? { socketPath: join(await tempDir(), 'approver.sock') });
    cleanups.push(() => listener!.close());
  }
  const signal = new AbortController().signal;
  const call = async (principal: Principal, tool: string, args: Json): Promise<Json> =>
    JSON.parse(textOf(await assembled.gate.callTool(principal, tool, args, signal))) as Json;
  const d = {
    assembled,
    surface,
    calls,
    listener: listener!,
    /** `--socket <the listener's socket>`. */
    socket: (): string[] => ['--socket', (listener!.address as { socketPath: string }).socketPath],
    /** A plan for `principal` and a refund held under it; the hold ID. */
    async held(principal: Principal, args: Json = {}): Promise<string> {
      const plan = await call(principal, 'declare_intent', { goal: 'refund a customer', tools: ['issue_refund'] });
      expect(plan.status).toBe('approved');
      const reply = await call(principal, 'issue_refund', { invoice_id: 'inv-42', amount: 20_000, ...args, plan_handle: plan.plan_handle });
      expect(reply.status).toBe('held');
      return reply.hold_id as string;
    },
    /** The hold's status as the gate's queue reports it to `approver`. */
    status: async (approver: Principal, holdId: string) => (await surface.handle.approvals.get(approver, holdId))?.status,
    async evidence(): Promise<CallerEvidenceRecord[]> {
      const out: CallerEvidenceRecord[] = [];
      for await (const [, entry] of memory.scan('evidence/')) if ('principalKey' in (entry.value as object)) out.push(entry.value as CallerEvidenceRecord);
      return out;
    },
  };
  return d;
}

/**
 * An enforcing deployment with a static caller and the approver API for verified approvers, and the CLI arguments that
 * reach it. The approver is BOB (finance) and his JWT for the approver API's audience is in the token file: a
 * deployment that enforces has no developer approver (B-21A-4; a watch copy holds and approves nothing, 21A-17a).
 */
async function developerDeployment(extra: Partial<MCPackConfig> = {}, clock?: GateClock, listener?: ApproverListenerOptions) {
  const jwt = token(BOB);
  const file = await tokenFile(0o600, jwt);
  const d = await deployment({
    // The approver's tenant is the issuer's (namespace a, label tenant-1); the static caller joins it, as approvers see their own tenant's holds.
    identity: { ...httpIdentity(), resources: { approver: AUDIENCE_APPROVER }, static: { ...CALLER, tenant: 'a/tenant-1' } },
    extra,
    ...(clock === undefined ? {} : { clock }),
    ...(listener === undefined ? {} : { listener }),
  });
  const developer = await d.assembled.runtime.authenticate('approver', `Bearer ${jwt}`);
  return { d, file, args: [...d.socket(), '--token-file', file.path], developer: developer! };
}

// ─── Running the CLI ───────────────────────────────────────────────────────────

/** Raw characters a terminal would act on or hide: C0 but newline, DEL, C1, soft hyphen, ALM, zero-width, separators, BiDi, BOM. */
const UNSAFE = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/u;

interface Run {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** `statfs`'s type of a memory file system and of a disk's (ext4). */
const TMPFS = 0x01021994;
const EXT4 = 0xef53;

/**
 * Run the CLI in process; every run is checked for tokens and for raw unsafe characters. The token files are in memory
 * unless `fileSystem` says otherwise, whatever the temporary directory is on.
 */
async function cli(argv: readonly string[], env?: ListenerEnvironment, fileSystem: ApproveCliIo['fileSystem'] = () => TMPFS): Promise<Run> {
  let stdout = '';
  let stderr = '';
  const code = await runApproveCli(argv, {
    stdout: { write: (text: string) => void (stdout += text) },
    stderr: { write: (text: string) => void (stderr += text) },
    ...(env === undefined ? {} : { env }),
    fileSystem,
  });
  for (const secret of SECRETS) expect(stdout + stderr).not.toContain(secret);
  expect(stdout + stderr).not.toMatch(UNSAFE);
  if (stderr !== '') expect(stderr).toMatch(/^(mcpack-approve: [^\n]*\n)+$/);
  return { code, stdout, stderr };
}

const digestIn = (stdout: string): string => /statement digest:\s+(\S+)/.exec(stdout)![1]!;

/**
 * A fake approver API on a Unix socket in a 0700 directory (or `dir`): records
 * every request's Authorization header, so a test can see whether a token
 * was sent at all.
 */
async function fakeApi(
  answer: (method: string, url: string) => { readonly status: number; readonly body: unknown } = () => ({ status: 200, body: { holds: [] } }),
  dir?: string,
): Promise<{ readonly socketPath: string; readonly seen: string[] }> {
  const socketPath = join(dir ?? (await tempDir()), 'api.sock');
  const seen: string[] = [];
  const server = createServer((req, res) => {
    seen.push(req.headers.authorization ?? '');
    req.resume();
    req.on('end', () => {
      const { status, body } = answer(req.method!, req.url!);
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  return { socketPath, seen };
}

const linux = (overrides: Partial<ListenerEnvironment> = {}): ListenerEnvironment => ({
  platform: 'linux',
  uid: process.getuid!(),
  tmpdir: tmpdir(),
  ...overrides,
});

// ─── AP-12 and CLI-4: the developer approver, end to end ──────────────────────

describe('AP-12 (client side): mcpack-approve over the developer approver\'s socket', { timeout: 30_000 }, () => {
  it('AP-12: lists, shows and approves a hold through a served deployment; the gate runs the call exactly once', async () => {
    const { d, args, developer } = await developerDeployment();
    const holdId = await d.held(d.assembled.runtime.staticPrincipal!);

    const listed = await cli(['list', '--status', 'pending', ...args]);
    expect(listed).toEqual({ code: 0, stdout: `${holdId}  pending  issue_refund (call hold)  by stdio\n`, stderr: '' });

    const shown = await cli(['show', holdId, ...args]);
    expect(shown.code).toBe(0);
    const view = (await d.surface.handle.approvals.get(developer, holdId))!;
    expect(shown.stdout).toBe(
      [
        `Hold ${holdId}`,
        '  tool:              issue_refund (call hold)',
        '  status:            pending',
        '  requested by:      stdio via no client ID (issuer static, static)',
        '  approver role:     finance',
        '  tenant:            a/tenant-1',
        `  expires:           ${new Date(view.statement!.expiresAt).toISOString()}`,
        '  facts (computed by MCPack):',
        ...Object.entries(view.statement!.facts).map(([name, value]) => `    ${name}: ${String(value)}`),
        '  request (exactly what will run):',
        `    ${view.requestDisplay!}`,
        `  plan:              expires ${new Date(view.plan!.expiresAt).toISOString()}`,
        '    issue_refund: calls 0 of 20, measure 0 of 1000000',
        "  agent's words:     refund a customer (the agent's own, unchecked)",
        `  statement digest:  ${view.statementDigest}`,
        '',
      ].join('\n'),
    );
    expect(shown.stdout).toContain('    target: inv-42\n');
    expect(shown.stdout).toContain('    measure: 20000\n');
    expect(digestIn(shown.stdout)).toBe(view.statementDigest);

    const approved = await cli(['approve', holdId, '--digest', view.statementDigest, ...args]);
    expect(approved.code).toBe(APPROVE_EXIT.ok);
    expect(approved.stderr).toBe('');
    expect(approved.stdout).toBe(`Approving:\n${shown.stdout}Approved hold ${holdId}; its status is now executing.\n`);
    await d.assembled.gate.runsIdle();
    expect(d.calls).toEqual([{ invoice_id: 'inv-42', amount: 20_000 }]);

    const after = await cli(['show', holdId, ...args]);
    expect(after.stdout).toContain('  status:            completed\n');
    expect(after.stdout).toMatch(/ {2}decided: {11}approve by finance at \d{4}-\d\d-\d\dT/);
    expect(after.stdout).not.toContain('requested by');
    expect((await cli(['list', ...args])).stdout).toBe(`${holdId}  completed  issue_refund (call hold)\n`);
    expect((await cli(['list', '--status', 'pending', ...args])).stdout).toBe('No holds.\n');
  });

  it('18-20 finding 1: with a fractional system clock and the gate\'s time ahead of it, hold, plan and evidence times are whole milliseconds and show prints ISO times', async () => {
    // A system clock that reads fractions (as performance.now did), and a fractional record
    // timestamp 4 s ahead of it, so the gate's time is ahead of the system clock as on the
    // board's host, within the 5 s tolerance (D-18-51): no alarm, and every time the gate
    // writes comes from the high-water mark or the floored system clock.
    // The mark is set from the same clock the gate reads, not from Date.now(): the two drift apart in a long-lived process
    // (Date.now() steps with the host's wall clock, performance.now() doesn't; on the board's WSL2 machine by over a second
    // within a minute), and a mark more than the 5 s tolerance ahead of the gate's own reading raises the clock alarm and
    // refuses every call with CLOCK_UNAVAILABLE.
    const wall = (): number => performance.timeOrigin + performance.now();
    const clock = createGateClock({ wall });
    clock.observe(wall() + 4_000.5);
    const { d, args, developer } = await developerDeployment({}, clock);
    const holdId = await d.held(d.assembled.runtime.staticPrincipal!);
    const view = (await d.surface.handle.approvals.get(developer, holdId))!;
    expect(Number.isSafeInteger(view.statement!.expiresAt)).toBe(true);
    expect(Number.isSafeInteger(view.plan!.expiresAt)).toBe(true);

    const ISO = String.raw`\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z`;
    const shown = await cli(['show', holdId, ...args]);
    expect(shown.code).toBe(0);
    expect(shown.stdout).toMatch(new RegExp(`\n {2}expires: {11}${ISO}\n`));
    expect(shown.stdout).toMatch(new RegExp(`\n {2}plan: {14}expires ${ISO}\n`));
    expect(shown.stdout).toContain(`  expires:           ${new Date(view.statement!.expiresAt).toISOString()}\n`);

    expect((await cli(['approve', holdId, '--digest', digestIn(shown.stdout), ...args])).code).toBe(APPROVE_EXIT.ok);
    await d.assembled.gate.runsIdle();
    expect(d.calls).toEqual([{ invoice_id: 'inv-42', amount: 20_000 }]);
    expect((await cli(['show', holdId, ...args])).stdout).toMatch(new RegExp(`\n {2}decided: {11}approve by finance at ${ISO}\n`));
    const evidence = await d.evidence();
    expect(evidence.length).toBeGreaterThan(0);
    for (const record of evidence) expect(Number.isSafeInteger(record.ts)).toBe(true);
  });

  it('D-18-51: during the clock alarm approve exits 1 with the clock hint and the hold stays pending; once the clock catches up it approves', async () => {
    let wall = T0;
    const { d, args } = await developerDeployment({}, createGateClock({ wall: () => wall }));
    const holdId = await d.held(d.assembled.runtime.staticPrincipal!);
    const shown = await cli(['show', holdId, ...args]);
    const digest = digestIn(shown.stdout);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      wall = T0 - 60_000;
      const refused = await cli(['approve', holdId, '--digest', digest, ...args]);
      expect(refused.code).toBe(APPROVE_EXIT.refused);
      expect(refused.stderr).toBe(
        "mcpack-approve: the approval was refused: clock_unavailable (the server's clock went backwards; try again later; the hold stays pending); nothing was decided\n",
      );
      expect((await cli(['show', holdId, ...args])).stdout).toContain('  status:            pending\n');
      expect(d.calls).toEqual([]);

      wall = T0;
      expect(await cli(['approve', holdId, '--digest', digest, ...args])).toMatchObject({ code: APPROVE_EXIT.ok, stderr: '' });
      await d.assembled.gate.runsIdle();
      expect(d.calls).toEqual([{ invoice_id: 'inv-42', amount: 20_000 }]);
      expect(warn.mock.calls.map(([line]) => String(line).slice(0, 34))).toEqual([
        'MCPack: clock alarm: the system cl',
        'MCPack: clock alarm cleared: the s',
      ]);
    } finally {
      warn.mockRestore();
    }
  });

  it('a verified approver token (a JWT for the approver API\'s audience) in a 0600 file: an ordinary approver, against a deployment without developerApprover; evidence says verified; the call runs once', async () => {
    const d = await deployment({ identity: httpIdentity() });
    const alice = await d.assembled.runtime.authenticate('mcp', `Bearer ${token(ALICE, AUDIENCE_MCP)}`);
    const holdId = await d.held(alice);
    const jwt = token(BOB);
    expect(jwt).toMatch(/^[\w-]+\.[\w-]+\.[\w-]+$/);
    const file = await tokenFile(0o600, jwt);
    const args = [...d.socket(), '--token-file', file.path];

    expect(await cli(['list', ...args])).toEqual({ code: 0, stdout: `${holdId}  pending  issue_refund (call hold)  by ${ALICE}\n`, stderr: '' });
    const shown = await cli(['show', holdId, ...args]);
    expect(shown.code).toBe(0);
    expect(shown.stdout).toMatch(new RegExp(`\n {2}requested by: {6}${ALICE} via ${ALICE}-app \\(issuer .+, verified\\)\n`));
    const approved = await cli(['approve', holdId, '--digest', digestIn(shown.stdout), ...args]);
    expect(approved).toMatchObject({ code: APPROVE_EXIT.ok, stderr: '' });
    expect(approved.stdout).toMatch(new RegExp(`\nApproved hold ${holdId}; its status is now executing\\.\n$`));
    await d.assembled.gate.runsIdle();
    expect(d.calls).toEqual([{ invoice_id: 'inv-42', amount: 20_000 }]);
    const approvals = (await d.evidence()).filter((e) => e.phase === 'approval');
    expect(approvals.map((e) => e.approval)).toEqual([
      expect.objectContaining({ decision: 'approve', approverKind: 'verified', approverRole: 'finance' }),
    ]);

    // The agent's own token (the MCP endpoint's audience) in the same kind of file is refused: the CLI is no wider than the API.
    const agentFile = await tokenFile(0o600, token(ALICE, AUDIENCE_MCP));
    const other = await d.held(alice, { invoice_id: 'inv-43' });
    expect(await cli(['approve', other, ...d.socket(), '--token-file', agentFile.path])).toEqual({
      code: APPROVE_EXIT.refused,
      stdout: '',
      stderr: 'mcpack-approve: the approver API answered HTTP 401 (invalid_token).\n',
    });
    await d.assembled.gate.runsIdle();
    expect(d.calls).toHaveLength(1);
  });

  it('already_decided: the other decision on a decided hold is refused (exit 1); a repeat of the same one answers its status (rule AR 6); the call runs once', async () => {
    const { d, args } = await developerDeployment();
    const approvedId = await d.held(d.assembled.runtime.staticPrincipal!);
    const deniedId = await d.held(d.assembled.runtime.staticPrincipal!, { invoice_id: 'inv-43' });
    expect((await cli(['approve', approvedId, ...args])).code).toBe(0);
    expect((await cli(['deny', deniedId, ...args])).code).toBe(0);
    await d.assembled.gate.runsIdle();
    for (const [command, holdId, what] of [['deny', approvedId, 'denial'], ['approve', deniedId, 'approval']] as const) {
      const other = await cli([command, holdId, ...args]);
      expect(other.code).toBe(APPROVE_EXIT.refused);
      expect(other.stderr).toBe(`mcpack-approve: the ${what} was refused: already_decided (the hold was already decided); nothing was decided\n`);
      expect(other.stdout).toMatch(new RegExp(`^(Approving|Denying):\nHold ${holdId}\n`));
    }
    const repeat = await cli(['approve', approvedId, ...args]);
    expect(repeat).toMatchObject({ code: APPROVE_EXIT.ok, stderr: '' });
    expect(repeat.stdout).toMatch(new RegExp(`\nApproved hold ${approvedId}; its status is now completed\.\n$`));
    await d.assembled.gate.runsIdle();
    expect(d.calls).toEqual([{ invoice_id: 'inv-42', amount: 20_000 }]);
  });

  it('deny: the hold is denied (exit 0) and the call never runs', async () => {
    const { d, args, developer } = await developerDeployment();
    const holdId = await d.held(d.assembled.runtime.staticPrincipal!);
    const denied = await cli(['deny', holdId, ...args]);
    expect(denied).toMatchObject({ code: 0, stderr: '' });
    expect(denied.stdout).toMatch(new RegExp(`^Denying:\nHold ${holdId}\n[\\s\\S]*\nDenied hold ${holdId}; its status is now denied\\.\n$`));
    await d.assembled.gate.runsIdle();
    expect(d.calls).toEqual([]);
    expect(await d.status(developer, holdId)).toBe('denied');
  });

  it('--digest: a digest that isn\'t the hold\'s statement is refused (exit 1) and nothing is decided; the right one decides', async () => {
    const { d, args, developer } = await developerDeployment();
    const first = await d.held(d.assembled.runtime.staticPrincipal!);
    const second = await d.held(d.assembled.runtime.staticPrincipal!, { invoice_id: 'inv-43' });
    const otherDigest = digestIn((await cli(['show', second, ...args])).stdout);
    const ownDigest = digestIn((await cli(['show', first, ...args])).stdout);
    expect(otherDigest).not.toBe(ownDigest);
    for (const command of ['approve', 'deny']) {
      const pinned = await cli([command, first, '--digest', otherDigest, ...args]);
      expect(pinned).toEqual({
        code: APPROVE_EXIT.refused,
        stdout: '',
        stderr:
          `mcpack-approve: hold ${first}'s statement digest is ${ownDigest}, not the ${otherDigest} you gave; nothing was decided ` +
          `(review it again with: mcpack-approve show ${first})\n`,
      });
    }
    expect(await d.status(developer, first)).toBe('pending');
    expect((await cli(['approve', first, '--digest', ownDigest, ...args])).code).toBe(0);
    await d.assembled.gate.runsIdle();
    expect(d.calls).toEqual([{ invoice_id: 'inv-42', amount: 20_000 }]);
    expect(await d.status(developer, second)).toBe('pending');
  });

  it('an approval whose run is refused at its checks exits 1 and says the call will not run', async () => {
    const { d, args, developer } = await developerDeployment({ callerStatus: async () => false });
    const holdId = await d.held(d.assembled.runtime.staticPrincipal!);
    const approved = await cli(['approve', holdId, ...args]);
    expect(approved.code).toBe(APPROVE_EXIT.refused);
    expect(approved.stderr).toBe('mcpack-approve: approved, but the run was refused at its checks (caller_inactive); the call will not run\n');
    await d.assembled.gate.runsIdle();
    expect(d.calls).toEqual([]);
    expect(await d.status(developer, holdId)).toBe('refused');
    expect((await cli(['show', holdId, ...args])).stdout).toContain('  run refused:       caller_inactive\n');
  });

  it('a reason this version doesn\'t know is shown as unknown, never as "did not run" (both lists are open)', async () => {
    const view = { holdId: 'hold_1', kind: 'call', tool: 'note', status: 'pending', statementDigest: `sha384:${'a'.repeat(96)}`, plan: null, selfApproval: false };
    let shownRefusal: string | undefined;
    let answer: unknown;
    const api = await fakeApi((method) => (method === 'GET' ? { status: 200, body: { ...view, ...(shownRefusal === undefined ? {} : { refusal: shownRefusal }) } } : { status: 200, body: answer }));
    const file = await tokenFile();
    const args = ['--socket', api.socketPath, '--token-file', file.path];

    // A decision that isn't recorded: no "nothing was decided".
    for (const reason of ['newer_reason', 'constructor']) {
      answer = { ok: false, reason };
      const r = await cli(['approve', 'hold_1', ...args]);
      expect(r.code).toBe(APPROVE_EXIT.refused);
      expect(r.stderr).toBe(
        `mcpack-approve: the approval wasn't accepted, for a reason this mcpack-approve doesn't know (${reason}); read the hold again before deciding: mcpack-approve show hold_1\n`,
      );
    }
    // An approval whose answer names a run's refusal this version doesn't know, whatever the status.
    for (const status of ['refused', 'uncertain']) {
      answer = { ok: true, status, refusal: 'newer_refusal' };
      const r = await cli(['approve', 'hold_1', ...args]);
      expect(r.code).toBe(APPROVE_EXIT.refused);
      expect(r.stderr).toBe(
        "mcpack-approve: the answer names a reason this mcpack-approve doesn't know (newer_refusal); read the hold again before deciding: mcpack-approve show hold_1\n",
      );
    }
    // A known one still says what it always said.
    answer = { ok: false, reason: 'already_decided' };
    expect((await cli(['approve', 'hold_1', ...args])).stderr).toBe('mcpack-approve: the approval was refused: already_decided (the hold was already decided); nothing was decided\n');
    // show: a stored refusal it doesn't know.
    shownRefusal = 'newer_refusal';
    const shown = await cli(['show', 'hold_1', ...args]);
    expect(shown.stdout).toContain('  refusal:           newer_refusal (unknown to this mcpack-approve; read the hold again before deciding)\n');
    expect(shown.stdout).not.toMatch(/did not run|will not run|run refused/);
  });

  it('a hold that is unknown, or not this approver\'s, is refused (exit 1) by show, approve and deny', async () => {
    const { args } = await developerDeployment();
    for (const command of ['show', 'approve', 'deny']) {
      expect(await cli([command, 'hold_unknown', ...args])).toEqual({
        code: APPROVE_EXIT.refused,
        stdout: '',
        stderr: 'mcpack-approve: no hold hold_unknown that you may decide (unknown, or not yours)\n',
      });
    }
  });

  it('CLI-4: the evidence of an approval and of a denial made with mcpack-approve says the approver\'s kind (verified: a deployment that enforces has no developer approver, B-21A-4)', async () => {
    const { d, args } = await developerDeployment();
    const approvedId = await d.held(d.assembled.runtime.staticPrincipal!);
    const deniedId = await d.held(d.assembled.runtime.staticPrincipal!, { invoice_id: 'inv-43' });
    expect((await cli(['approve', approvedId, ...args])).code).toBe(0);
    expect((await cli(['deny', deniedId, ...args])).code).toBe(0);
    await d.assembled.gate.runsIdle();
    const approvals = (await d.evidence()).filter((e) => e.phase === 'approval').map((e) => e.approval!);
    expect(approvals.sort((a, b) => a.decision.localeCompare(b.decision))).toEqual([
      expect.objectContaining({ decision: 'approve', approverKind: 'verified', approverRole: 'finance' }),
      expect.objectContaining({ decision: 'deny', approverKind: 'verified', approverRole: 'finance' }),
    ]);
    const authorized = (await d.evidence()).find((e) => e.phase === 'authorized' && e.approval !== undefined)!;
    expect(authorized.approval).toMatchObject({ decision: 'approve', approverKind: 'verified' });
  });

  it('--url: the same over the listener\'s opt-in loopback TCP; the client\'s URL rule refuses anything else (exit 2)', async () => {
    const { d, file } = await developerDeployment();
    const holdId = await d.held(d.assembled.runtime.staticPrincipal!);
    const tcp = await d.surface.createApproverListener({ tcp: {} });
    cleanups.push(() => tcp.close());
    const { port } = tcp.address as { port: number };
    const listed = await cli(['list', '--url', `http://127.0.0.1:${port}`, '--token-file', file.path]);
    expect(listed).toEqual({ code: 0, stdout: `${holdId}  pending  issue_refund (call hold)  by stdio\n`, stderr: '' });
    for (const [url, message] of [
      [`http://example.com:${port}`, 'the approver client url must use https: (http: only to a loopback host), but it uses http://.'],
      ['ftp://127.0.0.1/', 'the approver client url must use https: (http: only to a loopback host), but it uses ftp://.'],
      [`http://user:pass@127.0.0.1:${port}`, 'the approver client url must have no user name, password, query or fragment.'],
      ['not a url', 'the approver client url is not a valid URL.'],
    ] as const) {
      expect(await cli(['list', '--url', url, '--token-file', file.path])).toEqual({
        code: APPROVE_EXIT.usage,
        stdout: '',
        stderr: `mcpack-approve: ${message} (see mcpack-approve --help)\n`,
      });
    }
  });

  it('without --socket, the listener\'s default path: <os tmpdir>/mcpack-<uid>/approver.sock, from the same rule', async () => {
    const base = await tempDir();
    const uid = process.getuid!();
    const socketPath = defaultApproverSocketPath({ uid, tmpdir: base });
    expect(socketPath).toBe(join(base, `mcpack-${uid}`, 'approver.sock'));
    const { d, file } = await developerDeployment({}, undefined, { socketPath });
    const holdId = await d.held(d.assembled.runtime.staticPrincipal!);
    expect(await cli(['list', '--token-file', file.path], linux({ tmpdir: base }))).toMatchObject({ code: 0, stdout: `${holdId}  pending  issue_refund (call hold)  by stdio\n` });
    expect(defaultApproverSocketPath({ uid: undefined, tmpdir: base })).toBe(join(base, 'mcpack-user', 'approver.sock'));
  });

  it('list: --limit and --cursor page through the holds; the next page\'s command is printed', async () => {
    const { d, args } = await developerDeployment();
    const ids = [await d.held(d.assembled.runtime.staticPrincipal!), await d.held(d.assembled.runtime.staticPrincipal!, { invoice_id: 'inv-43' })];
    const first = await cli(['list', '--status', 'pending', '--limit', '1', ...args]);
    expect(first.code).toBe(0);
    const [row, more] = first.stdout.split('\n');
    const cursor = /^More: mcpack-approve list --status pending --limit 1 --cursor (\S+)$/.exec(more!)![1]!;
    const second = await cli(['list', '--status', 'pending', '--limit', '1', '--cursor', cursor, ...args]);
    const seen = [row!.split('  ')[0], second.stdout.split('  ')[0]];
    expect(seen.sort()).toEqual([...ids].sort());
  });
});

// ─── CLI-1: the socket checks ─────────────────────────────────────────────────

describe('CLI-1: mcpack-approve checks the socket before any token is sent', { timeout: 30_000 }, () => {
  it('CLI-1: a 0755 directory, a symlinked socket, a symlinked directory or another owner is refused (exit 1); the token never reaches the server', async () => {
    const file = await tokenFile();
    const good = await fakeApi();
    expect(await cli(['list', '--socket', good.socketPath, '--token-file', file.path])).toEqual({ code: 0, stdout: 'No holds.\n', stderr: '' });
    expect(good.seen).toEqual([`Bearer ${file.token}`]);

    const open = await tempDir();
    await fsp.chmod(open, 0o755);
    const openApi = await fakeApi(undefined, open);
    const link = join(await tempDir(), 'link.sock');
    await fsp.symlink(good.socketPath, link);
    const dirLink = join(await tempDir(), 'run');
    await fsp.symlink(dirname(good.socketPath), dirLink);
    const cases: [string, ListenerEnvironment, string][] = [
      [openApi.socketPath, linux(), 'the approver socket directory has mode 755; it must be 700; no token was sent.'],
      [link, linux(), 'the approver socket is not a socket (a symlink or another kind of file); no token was sent.'],
      [join(dirLink, 'api.sock'), linux(), 'the approver socket directory is not a directory (it may be a symlink); no token was sent.'],
      [good.socketPath, linux({ uid: process.getuid!() + 1 }), 'the approver socket or its directory is owned by another user; no token was sent.'],
      // B-20-13: a socket that isn't there yet is the client's network error, with its fixed message; still exit 1.
      [join(open, 'missing.sock'), linux(), 'no approver listener is listening at this socket yet; no token was sent.'],
    ];
    for (const [socketPath, env, message] of cases) {
      for (const command of [['list'], ['show', 'hold_1'], ['approve', 'hold_1'], ['deny', 'hold_1']]) {
        expect(await cli([...command, '--socket', socketPath, '--token-file', file.path], env), socketPath).toEqual({
          code: APPROVE_EXIT.refused,
          stdout: '',
          stderr: `mcpack-approve: ${message}\n`,
        });
      }
    }
    expect(good.seen).toEqual([`Bearer ${file.token}`]);
    expect(openApi.seen).toEqual([]);
    // --journal before the deployment's listener has bound its socket: the same message, exit 1.
    const journal = join(await tempDir(), 'journal');
    expect(await cli(['list', '--journal', journal, '--token-file', file.path])).toEqual({
      code: APPROVE_EXIT.refused,
      stdout: '',
      stderr: 'mcpack-approve: no approver listener is listening at this socket yet; no token was sent.\n',
    });
  });

  it('CLI-1: a deployment\'s real listener whose directory is opened to 0755 after it started gets no token, and the hold stays pending', async () => {
    const { d, args, developer } = await developerDeployment();
    const holdId = await d.held(d.assembled.runtime.staticPrincipal!);
    const dir = dirname((d.listener.address as { socketPath: string }).socketPath);
    await fsp.chmod(dir, 0o755);
    const refused = await cli(['approve', holdId, ...args]);
    expect(refused).toEqual({
      code: APPROVE_EXIT.refused,
      stdout: '',
      stderr: 'mcpack-approve: the approver socket directory has mode 755; it must be 700; no token was sent.\n',
    });
    expect(await d.status(developer, holdId)).toBe('pending');
    await fsp.chmod(dir, 0o700);
  });
});

// ─── CLI-5: the token is in memory ───────────────────────────────────────────

describe('CLI-5: on Linux, over the socket or a loopback --url, the token file must be in memory', { timeout: 30_000 }, () => {
  const onDisk: ApproveCliIo['fileSystem'] = () => EXT4;
  const refusal = (path: string): string => `mcpack-approve: the approver token file ${path} is on a disk in plain text: keep it only in memory. See docs/approvals.md.\n`;

  it('a file on a disk is refused over every local address form, judged on the open file, and nothing is connected', async () => {
    const file = await tokenFile();
    const base = await tempDir();
    const uid = process.getuid!();
    await fsp.mkdir(join(base, `mcpack-${uid}`), { mode: 0o700 });
    const byDefault = await fakeApi(undefined, join(base, `mcpack-${uid}`));
    await fsp.rename(byDefault.socketPath, defaultApproverSocketPath({ uid, tmpdir: base }));
    const api = await fakeApi();
    const journal = join(await tempDir(), 'journal');
    await fsp.mkdir(join(journal, 'approver'), { recursive: true, mode: 0o700 });
    const inJournal = await fakeApi(undefined, join(journal, 'approver'));
    await fsp.rename(inJournal.socketPath, join(journal, 'approver', 'approver.sock'));
    const asked: (string | number)[] = [];
    const disk: ApproveCliIo['fileSystem'] = (at) => {
      asked.push(at);
      return EXT4;
    };
    const places = [
      ['--socket', api.socketPath],
      ['--journal', journal],
      [],
      // Nothing listens at these: the refusal comes before a connection.
      ['--url', 'http://127.0.0.1:1'],
      ['--url', 'http://127.1.2.3:1'],
      ['--url', 'http://LOCALHOST:1/base'],
      ['--url', 'https://localhost.:1'],
      ['--url', 'https://[::1]:1'],
    ];
    for (const place of places) {
      for (const command of [['list'], ['approve', 'hold_1']]) {
        expect(await cli([...command, ...place, '--token-file', file.path], linux({ tmpdir: base }), disk), place.join(' ')).toEqual({
          code: APPROVE_EXIT.refused,
          stdout: '',
          stderr: refusal(file.path),
        });
      }
    }
    expect([api.seen, byDefault.seen, inJournal.seen]).toEqual([[], [], []]);
    // The open file is judged, by its descriptor.
    expect(asked).toHaveLength(places.length * 2);
    expect(asked.every((at) => typeof at === 'number')).toBe(true);
  });

  it('the token file is judged before a byte of it is read', async () => {
    const api = await fakeApi();
    const file = await tokenFile();
    const later = randomBytes(32).toString('base64url');
    SECRETS.push(later);
    // The judge rewrites the open file, so whatever is read after it is what gets sent.
    const rewrites: ApproveCliIo['fileSystem'] = () => {
      writeFileSync(file.path, `${later}\n`);
      return TMPFS;
    };
    expect((await cli(['list', '--socket', api.socketPath, '--token-file', file.path], linux(), rewrites)).code).toBe(APPROVE_EXIT.ok);
    expect(api.seen).toEqual([`Bearer ${later}`]);
  });

  it('a file system MCPack can\'t read is refused too', async () => {
    const api = await fakeApi();
    const file = await tokenFile();
    expect(await cli(['list', '--socket', api.socketPath, '--token-file', file.path], linux(), () => ({ error: 'ENOENT' }))).toEqual({
      code: APPROVE_EXIT.refused,
      stdout: '',
      stderr: `mcpack-approve: ${file.path}: MCPack can't tell on this system whether a file is in memory. See docs/approvals.md.\n`,
    });
    expect(api.seen).toEqual([]);
  });

  it('a refused permission to ask is said, and the file is refused', async () => {
    const api = await fakeApi();
    const file = await tokenFile();
    expect(await cli(['list', '--socket', api.socketPath, '--token-file', file.path], linux(), () => ({ error: 'EACCES' }))).toEqual({
      code: APPROVE_EXIT.refused,
      stdout: '',
      stderr: `mcpack-approve: ${file.path}: MCPack was refused permission to ask whether a file is in memory. See docs/approvals.md.\n`,
    });
    expect(api.seen).toEqual([]);
  });

  it('a file in memory is read: tmpfs and ramfs', async () => {
    const api = await fakeApi();
    const file = await tokenFile();
    for (const type of [TMPFS, 0x858458f6]) {
      expect(await cli(['list', '--socket', api.socketPath, '--token-file', file.path], linux(), () => type)).toEqual({ code: 0, stdout: 'No holds.\n', stderr: '' });
    }
    expect(api.seen).toHaveLength(2);
  });

  it('any other --url, and every other system, reads a file on a disk as before', async () => {
    const api = await fakeApi();
    const file = await tokenFile();
    // Not this machine: past the token, to the network's failure.
    const remote = await cli(['list', '--url', 'https://approvals.invalid', '--token-file', file.path], linux(), onDisk);
    expect(remote.stderr).not.toContain('token file');
    expect(remote.code).toBe(APPROVE_EXIT.refused);
    for (const platform of ['darwin', 'freebsd'] as const) {
      expect(await cli(['list', '--socket', api.socketPath, '--token-file', file.path], linux({ platform }), onDisk)).toEqual({ code: 0, stdout: 'No holds.\n', stderr: '' });
    }
  });

  it('a watch copy opens no socket, so there is nothing to refuse it over: the socket check says so first', async () => {
    const file = await tokenFile();
    const socketPath = join(await tempDir(), 'approver.sock');
    // A deployment with a developer approver runs in watch mode.
    const d = await deployment({ extra: { developerApprover: { principal: DEVELOPER, tokenFile: file.path } }, listener: { socketPath } });
    expect(d.listener.active).toBe(false);
    await expect(fsp.lstat(socketPath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await cli(['list', '--socket', socketPath, '--token-file', file.path], linux(), onDisk)).toEqual({
      code: APPROVE_EXIT.refused,
      stdout: '',
      stderr: 'mcpack-approve: no approver listener is listening at this socket yet; no token was sent.\n',
    });
  });
});

// ─── CLI-2: the token file ────────────────────────────────────────────────────

describe('CLI-2: the token file is private and holds one bearer token', { timeout: 30_000 }, () => {
  it('CLI-2: a 0644 token file is refused (exit 1), for a developer token and for a verified token (JWT), without repeating either; nothing is sent', async () => {
    const api = await fakeApi();
    for (const open of [await tokenFile(0o644), await tokenFile(0o644, token(BOB))]) {
      const refused = await cli(['list', '--socket', api.socketPath, '--token-file', open.path]);
      expect(refused).toEqual({
        code: APPROVE_EXIT.refused,
        stdout: '',
        stderr: "mcpack-approve: the developer approver's token file has mode 644; it must be readable and writable by its owner only (600).\n",
      });
      expect(refused.stderr).not.toContain(open.token);
    }
    expect(api.seen).toEqual([]);
  });

  it('CLI-2: a symlink, a directory or a missing file is refused too; nothing is sent', async () => {
    const api = await fakeApi();
    const real = await tokenFile();
    const link = join(await tempDir(), 'link.token');
    await fsp.symlink(real.path, link);
    const cases: [string, string][] = [
      [link, "the developer approver's token file is a symlink; name the file itself."],
      [await tempDir(), "the developer approver's token file is not a regular file."],
      [join(await tempDir(), 'missing'), "the developer approver's token file could not be read (ENOENT)."],
    ];
    for (const [path, message] of cases) {
      expect(await cli(['list', '--socket', api.socketPath, '--token-file', path])).toEqual({
        code: APPROVE_EXIT.refused,
        stdout: '',
        stderr: `mcpack-approve: ${message}\n`,
      });
    }
    expect(api.seen).toEqual([]);
  });

  it('a malformed bearer token (a space, a quote, two lines, empty, over 8,192 characters) or a file over 16 KiB is refused without repeating it; nothing is sent', async () => {
    const api = await fakeApi();
    const malformed = ['Zq7v Kp3w', 'Zq7v"Kp3w', 'Zq7vKp3w\nYt5rWm2x', '', 'B'.repeat(8_193), 'C'.repeat(TOKEN_FILE_MAX_BYTES - 1)];
    for (const value of malformed) {
      const file = await tokenFile(0o600, value);
      const refused = await cli(['list', '--socket', api.socketPath, '--token-file', file.path]);
      expect(refused, value.slice(0, 20)).toEqual({
        code: APPROVE_EXIT.refused,
        stdout: '',
        stderr: 'mcpack-approve: the approver token file must hold one bearer token: RFC 6750 characters, at most 8192\n',
      });
    }
    const huge = await tokenFile(0o600, 'D'.repeat(TOKEN_FILE_MAX_BYTES));
    expect(await cli(['list', '--socket', api.socketPath, '--token-file', huge.path])).toEqual({
      code: APPROVE_EXIT.refused,
      stdout: '',
      stderr: "mcpack-approve: the developer approver's token file is larger than 16384 bytes; it must hold one token.\n",
    });
    expect(api.seen).toEqual([]);
    // The bound is inclusive: 8,192 characters is a bearer token, and it is sent.
    const longest = await tokenFile(0o600, 'E'.repeat(8_192));
    expect(await cli(['list', '--socket', api.socketPath, '--token-file', longest.path])).toMatchObject({ code: 0, stdout: 'No holds.\n' });
    expect(api.seen).toEqual([`Bearer ${'E'.repeat(8_192)}`]);
  });

  it('readPrivateTokenFile reads any token under the file checks and the 16 KiB cap; readDeveloperToken keeps the developer format', async () => {
    const jwt = await tokenFile(0o600, token(BOB));
    expect(await readPrivateTokenFile(jwt.path)).toBe(jwt.token);
    await expect(readDeveloperToken(jwt.path)).rejects.toThrow(
      "MCPack: the developer approver's token file must hold one token of 43 to 512 base64url characters (256 bits or more).",
    );
    const developer = await tokenFile();
    expect(await readDeveloperToken(developer.path)).toBe(developer.token);
    // Exactly at the cap (the token and its newline) is read; one byte more is refused, by both.
    const atCap = await tokenFile(0o600, 'F'.repeat(TOKEN_FILE_MAX_BYTES - 1));
    expect(await readPrivateTokenFile(atCap.path)).toBe('F'.repeat(TOKEN_FILE_MAX_BYTES - 1));
    const overCap = await tokenFile(0o600, 'G'.repeat(TOKEN_FILE_MAX_BYTES));
    for (const read of [readPrivateTokenFile, readDeveloperToken]) {
      await expect(read(overCap.path)).rejects.toThrow("MCPack: the developer approver's token file is larger than 16384 bytes; it must hold one token.");
    }
    await expect(readPrivateTokenFile(jwt.path, process.getuid!() + 1)).rejects.toThrow("MCPack: the developer approver's token file is owned by another user.");
  });
});

// ─── CLI-3: never the static approver over HTTP in enforce mode ───────────────

describe('CLI-3: the static approver is refused over HTTP in enforce mode', { timeout: 30_000 }, () => {
  it('CLI-3: a deployment that serves HTTP (identity.resources.mcp) with the developer approver is refused at startup', async () => {
    const file = await tokenFile();
    await expect(
      deployment({ identity: httpIdentity(), extra: { developerApprover: { principal: DEVELOPER, tokenFile: file.path } }, listener: false }),
    ).rejects.toThrow(
      'MCPack: config.developerApprover is never enabled for a deployment that serves HTTP, in watch or enforce mode (identity.resources.mcp is set); approvers there present verified tokens.',
    );
  });

  it('CLI-3: the static token presented to an HTTP deployment\'s approver API gets 401; the CLI exits 1 and nothing is decided', async () => {
    const d = await deployment({ identity: httpIdentity() });
    const alice = await d.assembled.runtime.authenticate('mcp', `Bearer ${token(ALICE, AUDIENCE_MCP)}`);
    const bob = await d.assembled.runtime.authenticate('approver', `Bearer ${token(BOB)}`);
    const holdId = await d.held(alice);
    const file = await tokenFile();
    for (const command of [['list'], ['show', holdId], ['approve', holdId], ['deny', holdId]]) {
      expect(await cli([...command, ...d.socket(), '--token-file', file.path])).toEqual({
        code: APPROVE_EXIT.refused,
        stdout: '',
        stderr: 'mcpack-approve: the approver API answered HTTP 401 (invalid_token).\n',
      });
    }
    await d.assembled.gate.runsIdle();
    expect(await d.status(bob, holdId)).toBe('pending');
    expect(d.calls).toEqual([]);
    expect((await d.evidence()).filter((e) => e.phase === 'approval')).toEqual([]);
  });
});

// ─── Terminal safety ──────────────────────────────────────────────────────────

describe('terminal safety: every string from the API is escaped before it is printed', { timeout: 30_000 }, () => {
  it('a hold whose requester and arguments carry ANSI and BiDi characters is listed, shown and approved with them visible as escapes', async () => {
    const { d, args } = await developerDeployment();
    const memo = `see ${ESC}[2J\u202eattached\u0085`;
    const holdId = await d.held(ODD, { memo });
    const subject = 'agent\\u{1b}[31m-\\u{202e}1';
    const client = 'app\\u{1b}]8;;https://evil.example.com\\u{1b}\\\\';

    const listed = await cli(['list', ...args]);
    expect(listed.stdout).toBe(`${holdId}  pending  issue_refund (call hold)  by ${subject}\n`);

    const shown = await cli(['show', holdId, ...args]);
    expect(shown.code).toBe(0);
    expect(shown.stdout).toContain(`  requested by:      ${subject} via ${client} (issuer ${IDP}, verified)\n`);
    expect(shown.stdout).toContain(`  delegation:        bot\\u{2066}-2 (issuer ${IDP})\n`);
    expect(shown.stdout).toContain('see \\u001b[2J\\u{202e}attached\\u{85}');
    // `request` and `requesterExact` (raw) are never printed: cli() would have found their raw characters.
    const approved = await cli(['approve', holdId, ...args]);
    expect(approved.code).toBe(0);
    expect(approved.stdout).toContain(`requested by:      ${subject}`);
    await d.assembled.gate.runsIdle();
    expect(d.calls).toEqual([{ invoice_id: 'inv-42', amount: 20_000, memo }]);
  });

  it('a hostile API: raw ANSI, BiDi and invisible characters in every field and in its refusal are escaped; request and requesterExact are never shown', async () => {
    const view = {
      holdId: `hold_${ESC}[31mX\u202e`,
      kind: 'plan',
      tool: `declare_intent${ESC}]8;;https://evil.example.com${ESC}\\`,
      statementDigest: `sha256:${ESC}[2Jabc`,
      status: `pending${ESC}[0m`,
      requester: {
        kind: 'verified',
        issuer: `${IDP}/${ESC}[1m`,
        subject: 'mallory\u202e\u2066',
        clientId: 'app\u0085\u200b',
        delegation: [{ subject: `bot${ESC}[A`, issuer: IDP }, { subject: 'plain\u00ad' }],
      },
      requesterExact: { kind: 'verified', issuer: IDP, subject: 'REQUESTER-EXACT-MARKER', delegation: [] },
      request: { tool: 'issue_refund', args: { memo: 'RAW-REQUEST-MARKER' } },
      requestDisplay: `{"memo":"DISPLAY ${ESC}[31m\u202e"}`,
      statement: {
        approverRole: 'finance',
        approverRoles: [`finance${ESC}[5m`, 'lead\u2028'],
        tenant: 't\u061c',
        expiresAt: T0,
        facts: {
          [`target${ESC}[1m`]: 'inv\u202e-42',
          measure: 20_000,
          nonAscii: true,
          long: { truncated: true, bytes: 900, hash: `hmac-sha256:k1:${ESC}x` },
        },
      },
      plan: {
        id: 'p',
        tools: ['issue_refund', `evil${ESC}[2J`, 'constructor', 7, 'unset'],
        // 1,000,000,000 is what a plan holds where no limit was set.
        limits: { issue_refund: { calls: 20, measure: 1_000_000 }, unset: { calls: 1_000_000_000, measure: 1_000_000_000 } },
        used: { issue_refund: { calls: 1, measure: 20_000 } },
        targets: { issue_refund: ['inv\u202e-42'] },
        expiresAt: 'soon\u0007',
      },
      agentStatement: `refund ${ESC}[8mhidden\ufeff`,
      selfApproval: true,
      decided: { decision: 'approve', approverRole: `x${ESC}`, at: 1e20 },
      refusal: `caller${ESC}[0m\u0000`,
    };
    const api = await fakeApi((method, url) => {
      if (/^\/v0\/holds(?:\?|$)/.test(url)) return { status: 200, body: { holds: [view, { holdId: 'h2', status: 'pending', kind: 'call', tool: 'issue_refund' }], next: `cur${ESC}[31m` } };
      if (method === 'GET') return { status: 200, body: view };
      return { status: 409, body: { ok: false, reason: `already${ESC}[2J\u202e` } };
    });
    const file = await tokenFile();
    const args = ['--socket', api.socketPath, '--token-file', file.path];

    const listed = await cli(['list', '--status', 'pending', ...args]);
    expect(listed.stdout).toBe(
      [
        'hold_\\u{1b}[31mX\\u{202e}  pending\\u{1b}[0m  declare_intent\\u{1b}]8;;https://evil.example.com\\u{1b}\\ (plan hold)  by mallory\\u{202e}\\u{2066}',
        'h2  pending  issue_refund (call hold)',
        'More: mcpack-approve list --status pending --cursor cur\\u{1b}[31m',
        '',
      ].join('\n'),
    );

    expect((await cli(['list', ...args])).stdout).toMatch(/\nMore: mcpack-approve list --cursor cur\\u\{1b\}\[31m\n$/);

    const shown = await cli(['show', 'hold_1', ...args]);
    expect(shown.code).toBe(0);
    expect(shown.stdout).toBe(
      [
        'Hold hold_\\u{1b}[31mX\\u{202e}',
        '  tool:              declare_intent\\u{1b}]8;;https://evil.example.com\\u{1b}\\ (plan hold)',
        '  status:            pending\\u{1b}[0m',
        `  requested by:      mallory\\u{202e}\\u{2066} via app\\u{85}\\u{200b} (issuer ${IDP}/\\u{1b}[1m, verified)`,
        `  delegation:        bot\\u{1b}[A (issuer ${IDP}) -> plain\\u{ad}`,
        '  approver role:     finance\\u{1b}[5m, lead\\u{2028}',
        '  tenant:            t\\u{61c}',
        `  expires:           ${new Date(T0).toISOString()}`,
        '  facts (computed by MCPack):',
        '    target\\u{1b}[1m: inv\\u{202e}-42',
        '    measure: 20000',
        '    nonAscii: true',
        '    long: (shortened: 900 bytes, keyed hash hmac-sha256:k1:\\u{1b}x)',
        '  request (exactly what will run):',
        '    {"memo":"DISPLAY \\u{1b}[31m\\u{202e}"}',
        '  plan:              expires soon\\u{7}',
        '    issue_refund: calls 1 of 20, measure 20000 of 1000000',
        '    issue_refund targets: inv\\u{202e}-42',
        '    evil\\u{1b}[2J: calls undefined of undefined, measure undefined of undefined',
        '    constructor: calls undefined of undefined, measure undefined of undefined',
        '    7: calls undefined of undefined, measure undefined of undefined',
        '    unset: calls undefined of no limit, measure undefined of no limit',
        "  agent's words:     refund \\u{1b}[8mhidden\\u{feff} (the agent's own, unchecked)",
        '  self-approval:     you asked for this call, so deciding it will be refused',
        '  decided:           approve by x\\u{1b} at 100000000000000000000',
        '  refusal:           caller\\u{1b}[0m\\u{0} (unknown to this mcpack-approve; read the hold again before deciding)',
        '  statement digest:  sha256:\\u{1b}[2Jabc',
        '',
      ].join('\n'),
    );
    expect(shown.stdout).not.toContain('RAW-REQUEST-MARKER');
    expect(shown.stdout).not.toContain('REQUESTER-EXACT-MARKER');

    const refused = await cli(['approve', 'hold_1', ...args]);
    expect(refused.code).toBe(APPROVE_EXIT.refused);
    expect(refused.stdout).toBe(`Approving:\n${shown.stdout}`);
    expect(refused.stderr).toBe(
      `mcpack-approve: the approval wasn't accepted, for a reason this mcpack-approve doesn't know (already\\u{1b}[2J\\u{202e}); read the hold again before deciding: mcpack-approve show hold_1\n`,
    );
    expect(await cli(['approve', 'hold_1', '--digest', 'sha256:abc', ...args])).toMatchObject({
      code: APPROVE_EXIT.refused,
      stderr: `mcpack-approve: hold hold_1's statement digest is sha256:\\u{1b}[2Jabc, not the sha256:abc you gave; nothing was decided (review it again with: mcpack-approve show hold_1)\n`,
    });
    expect(api.seen.every((header) => header === `Bearer ${file.token}`)).toBe(true);
  });

  it('a view without a statement digest decides nothing; an answer that is not the route\'s is an error (exit 1)', async () => {
    let answer: { status: number; body: unknown } = { status: 200, body: { holdId: 'hold_1', kind: 'call', tool: 'note', status: 'pending', plan: null, selfApproval: false } };
    const api = await fakeApi(() => answer);
    const file = await tokenFile();
    const args = ['--socket', api.socketPath, '--token-file', file.path];
    expect(await cli(['deny', 'hold_1', ...args])).toEqual({
      code: APPROVE_EXIT.refused,
      stdout: '',
      stderr: 'mcpack-approve: the approver API sent hold hold_1 without a statement digest; nothing was decided\n',
    });
    expect(api.seen).toHaveLength(1);
    answer = { status: 500, body: { error: `boom${ESC}[31m` } };
    expect(await cli(['show', 'hold_1', ...args])).toEqual({
      code: APPROVE_EXIT.refused,
      stdout: '',
      stderr: 'mcpack-approve: the approver API answered HTTP 500 (http_error).\n',
    });
    answer = { status: 200, body: { holds: 'none' } };
    expect((await cli(['list', ...args])).stderr).toBe('mcpack-approve: the approver API answered HTTP 200 with an unexpected body.\n');
  });

  it('forTerminal escapes with display.ts\'s character set, keeps backslashes, and is idempotent on display fields', () => {
    expect(forTerminal(`a${ESC}[31mb\u202ec\u0085d\u200be\nf\tg`)).toBe('a\\u{1b}[31mb\\u{202e}c\\u{85}d\\u{200b}e\\u{a}f\\u{9}g');
    expect(forTerminal('C:\\path\\u{202e}')).toBe('C:\\path\\u{202e}');
    for (const raw of [`x${ESC}\\`, 'a\\u{202e}\u202e', 'plain', '\\\\']) {
      const shown = escapeForDisplay(raw);
      expect(forTerminal(shown)).toBe(shown);
      expect(forTerminal(forTerminal(raw))).toBe(forTerminal(raw));
      expect(forTerminal(raw)).not.toMatch(UNSAFE);
    }
  });
});

// ─── Usage, help, platform and exit codes ─────────────────────────────────────

describe('usage, --help, the platform and the exit codes', { timeout: 30_000 }, () => {
  it('the exit codes: 0 done, 1 refused or failed, 2 usage error', () => {
    expect(APPROVE_EXIT).toEqual({ ok: 0, refused: 1, usage: 2 });
    expect(Object.isFrozen(APPROVE_EXIT)).toBe(true);
    expect(APPROVE_USAGE).toContain('Exit status: 0 done; 1 refused or failed; 2 usage error.');
  });

  it('--help and -h print the usage and exit 0, whatever else is given', async () => {
    for (const argv of [['--help'], ['-h'], ['list', '--help'], ['approve', 'nope!', '-h']]) {
      expect(await cli(argv)).toEqual({ code: APPROVE_EXIT.ok, stdout: APPROVE_USAGE, stderr: '' });
    }
    for (const line of APPROVE_USAGE.split('\n')) expect(line.length).toBeLessThanOrEqual(80);
  });

  it('usage errors exit 2 before anything is read or sent; no option takes a token, and deny takes no --reason', async () => {
    const missing = join(tmpdir(), 'mcpack-cli-no-such-dir', 'approver.token');
    const tf = ['--token-file', missing];
    const cases: [string[], string][] = [
      [[], 'a command is needed: list, show, approve or deny'],
      [['frobnicate', ...tf], 'unknown command "frobnicate"; the commands are list, show, approve and deny'],
      [[`x${ESC}[31m`, ...tf], 'unknown command "x\\u{1b}[31m"; the commands are list, show, approve and deny'],
      [['list', 'extra', ...tf], 'list takes no arguments'],
      [['show', ...tf], 'show takes one hold ID'],
      [['approve', 'a', 'b', ...tf], 'approve takes one hold ID'],
      [['deny', 'bad id', ...tf], 'a hold ID is 1 to 128 characters of [A-Za-z0-9_-]'],
      [['show', 'x'.repeat(129), ...tf], 'a hold ID is 1 to 128 characters of [A-Za-z0-9_-]'],
      [['list', '--bogus', ...tf], "Unknown option '--bogus'"],
      [['list', '--token', 'SECRETVALUE'], "Unknown option '--token'"],
      [['list', '--token=SECRETVALUE'], "Unknown option '--token'"],
      [['deny', 'hold_1', '--reason', 'too much', ...tf], "Unknown option '--reason'"],
      [['list', '--socket'], "Option '--socket <value>' argument missing"],
      [['list', '--token-file', '--socket'], "Option '--token-file' argument is ambiguous"],
      [['list', ...tf, ...tf], '--token-file is given more than once'],
      [['list', '--token-file', ''], '--token-file must not be empty'],
      [['list', '--socket=', ...tf], '--socket must not be empty'],
      [['show', 'hold_1', '--digest', 'sha256:x', ...tf], '--digest does not apply to show'],
      [['approve', 'hold_1', '--status', 'pending', ...tf], '--status does not apply to approve'],
      [['deny', 'hold_1', '--limit', '1', ...tf], '--limit does not apply to deny'],
      [['list'], '--token-file is required: the file holding your approver token, mode 600'],
      [['list', '--socket', '/x.sock', '--url', 'https://approvals.example.com', ...tf], 'give --socket or --url, not both'],
      [['list', '--status', 'waiting', ...tf], '--status must be one of pending, approved, executing, completed, failed, uncertain, not_done, refused, denied, expired, closed'],
      [['list', '--limit', '0', ...tf], '--limit must be an integer from 1 to 100'],
      [['list', '--limit', '101', ...tf], '--limit must be an integer from 1 to 100'],
      [['list', '--limit', '1e2', ...tf], '--limit must be an integer from 1 to 100'],
      [['list', '--limit', '05', ...tf], '--limit must be an integer from 1 to 100'],
    ];
    for (const [argv, message] of cases) {
      const run = await cli(argv);
      expect(run, argv.join(' ')).toEqual({ code: APPROVE_EXIT.usage, stdout: '', stderr: `mcpack-approve: ${message} (see mcpack-approve --help)\n` });
      expect(run.stderr).not.toContain('SECRETVALUE');
    }
  });

  it('on Windows (non-POSIX), every command prints the listener\'s POSIX-only message and exits 1 before anything is read', async () => {
    const missing = join(tmpdir(), 'mcpack-cli-no-such-dir', 'approver.token');
    for (const command of [['list'], ['show', 'hold_1'], ['approve', 'hold_1'], ['deny', 'hold_1']]) {
      expect(await cli([...command, '--token-file', missing], linux({ platform: 'win32', uid: undefined }))).toEqual({
        code: APPROVE_EXIT.refused,
        stdout: '',
        stderr: `mcpack-approve: ${POSIX_ONLY_MESSAGE.replace(/^MCPack: /, '')}\n`,
      });
    }
    expect(await cli(['--help'], linux({ platform: 'win32' }))).toMatchObject({ code: 0, stdout: APPROVE_USAGE });
  });

  it('a failure that isn\'t MCPack\'s (a closed stdout) exits 1 and is named by its kind only; a closed stderr changes no exit code', async () => {
    const api = await fakeApi(() => ({ status: 200, body: { holds: [{ holdId: 'hold_1', status: 'pending', kind: 'call', tool: 'note' }] } }));
    const file = await tokenFile();
    let stderr = '';
    const code = await runApproveCli(['list', '--socket', api.socketPath, '--token-file', file.path], {
      fileSystem: () => TMPFS,
      stdout: {
        write: () => {
          throw Object.assign(new Error(`write EPIPE ${file.token}`), { code: 'EPIPE' });
        },
      },
      stderr: { write: (text: string) => void (stderr += text) },
    });
    expect(code).toBe(APPROVE_EXIT.refused);
    expect(stderr).toBe('mcpack-approve: unexpected failure (Error)\n');
    const thrown = await runApproveCli(['list', '--socket', api.socketPath, '--token-file', file.path], {
      fileSystem: () => TMPFS,
      stdout: {
        write: () => {
          throw 'not an error';
        },
      },
      stderr: { write: (text: string) => void (stderr = text) },
    });
    expect([thrown, stderr]).toEqual([APPROVE_EXIT.refused, 'mcpack-approve: unexpected failure (string)\n']);
    const closed = {
      write: () => {
        throw new Error('EPIPE');
      },
    };
    expect(await runApproveCli(['--help'], { stdout: closed, stderr: { write: (text: string) => void (stderr = text) } })).toBe(APPROVE_EXIT.refused);
    expect(stderr).toBe('mcpack-approve: unexpected failure (Error)\n');
    // A failing stderr too: the exit code still says what happened, and nothing rejects.
    expect(await runApproveCli(['frobnicate'], { stdout: closed, stderr: closed })).toBe(APPROVE_EXIT.usage);
    expect(await runApproveCli(['--help'], { stdout: closed, stderr: closed })).toBe(APPROVE_EXIT.refused);
  });
});

// ─── The bin shim ─────────────────────────────────────────────────────────────

describe('the bin shim: src/bin/mcpack-approve.ts', { timeout: 30_000 }, () => {
  it('passes process.argv after the program name to the CLI and sets process.exitCode (stdout and stderr are the process\'s)', async () => {
    const { argv, exitCode } = process;
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const written = (spy: typeof out): string => spy.mock.calls.map(([text]) => String(text)).join('');
    try {
      process.argv = [argv[0]!, 'mcpack-approve', 'frobnicate'];
      await import('../src/bin/mcpack-approve.js');
      expect(process.exitCode).toBe(APPROVE_EXIT.usage);
      expect(written(err)).toBe(
        'mcpack-approve: unknown command "frobnicate"; the commands are list, show, approve and deny (see mcpack-approve --help)\n',
      );
      vi.resetModules();
      process.argv = [argv[0]!, 'mcpack-approve', '--help'];
      await import('../src/bin/mcpack-approve.js');
      expect(process.exitCode).toBe(APPROVE_EXIT.ok);
      expect(written(out)).toBe(APPROVE_USAGE);
    } finally {
      process.argv = argv;
      process.exitCode = exitCode;
      out.mockRestore();
      err.mockRestore();
    }
  });
});
