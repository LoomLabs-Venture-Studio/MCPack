/**
 * The optional MRTR hold prompt (plan 18-17; ADR-003 §5.9; D-18-02, D-18-06):
 * MR-1 to MR-4, CB-3, and the gate clock for `requestState` (R1-B-7).
 *
 * - MR-1: `holdPrompt` defaults to `'none'`: every client gets `HeldResult`.
 * - MR-2: with `'mrtr'`, a 2026-07-28 client that declares form elicitation
 *   gets `InputRequiredResult`: the fixed message, one optional boolean
 *   `continue` with `default: true`, no `required`, and a `requestState`. One
 *   Accept is enough.
 * - MR-3: nothing in `inputResponses` authorises anything: a forged
 *   `{ approved: true }` produces zero effects.
 * - MR-4: 2025-era clients (SDK 2.x legacy mode, SDK 1.x), and clients
 *   without form elicitation, always get `HeldResult`, over stdio and HTTP,
 *   even a 2025 stdio client that forges the 2026 envelope keys.
 * - CB-3: a retry carrying the `requestState` behaves exactly as a
 *   check-back with only `hold_id`.
 *
 * Every client is a real SDK client over MCPack's stdio transport or HTTP
 * edge, and asserts the era it negotiated (F-7): a hand-built server over
 * InMemoryTransport never negotiates 2026-07-28. Time is a hand-moved gate
 * clock far from the wall clock, so a `Date.now` read would show.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import type { ClientCapabilities, ElicitResult } from '@modelcontextprotocol/client';
import { CLIENT_CAPABILITIES_META_KEY, PROTOCOL_VERSION_META_KEY } from '@modelcontextprotocol/server';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { Client as Sdk1Client } from '@modelcontextprotocol/sdk/client/index.js';
import { createOidcVerifier } from '../packages/mcpack-oidc/src/index.js';
import { createBuildBackend } from '../src/backend.js';
import type { BuildToolDefinition } from '../src/backend.js';
import type { Principal } from '../src/contracts.js';
import { REQUEST_STATE_TTL_MS } from '../src/crypto/request-state.js';
import { DEFAULT_HOLD_TTL_MS, heldResult } from '../src/holds/admit.js';
import {
  canPromptHold,
  heldHoldOf,
  HOLD_PROMPT_INPUT_KEY,
  HOLD_PROMPT_MESSAGE,
  HOLD_PROMPT_SCHEMA,
  holdIdOfState,
  holdPromptResult,
  mintHoldPromptState,
  MRTR_PROTOCOL_VERSION,
  servedRevision,
} from '../src/holds/mrtr.js';
import type { ServedProtocol } from '../src/holds/mrtr.js';
import type { StaticPrincipalConfig } from '../src/identity/config.js';
import { GENERIC_REFUSAL_TEXT, genericRefusal } from '../src/pipeline/refusals.js';
import type { Rulebook } from '../src/rulebook/types.js';
import { servingSurface, startAssembled } from '../src/serve.js';
import { assembleEnforcing } from './support/enforce.js';
import type { Assembled } from '../src/serve.js';
import { createGateClock } from '../src/state/memory-store.js';
import type { CallerEvidenceRecord } from '../src/state/store.js';
import { createTestMemoryStateStore } from '../src/state/test-only.js';
import { MCPackStdioTransport } from '../src/transport/stdio.js';
import type { MCPackConfig, MCPackServer } from '../src/types.js';
import { testRing } from './support/counting-upstream.js';
import { testPrincipal } from './support/gate-harness.js';
import { AUDIENCE_APPROVER, AUDIENCE_MCP, startIssuerServer } from './support/identity-kit.js';
import type { IssuerServer, TestIssuer } from './support/identity-kit.js';
import { createStdioPair } from './support/line-transport.js';

// SDK 1.0.0 (CI's SDK floor job) has no Streamable HTTP client; later 1.x versions do.
const sdk1Http = await import('@modelcontextprotocol/sdk/client/streamableHttp.js').catch(() => undefined);

// ─── The deployment ────────────────────────────────────────────────────────────

/** ALICE asks over HTTP (agent); BOB approves (lead); CAROL is a lead who calls over HTTP too. */
const ALICE = 'person-a';
const BOB = 'person-b';
const CAROL = 'person-c';
const ROLE_OF: Readonly<Record<string, string>> = { [ALICE]: 'agent', [BOB]: 'lead', [CAROL]: 'lead' };
const ROLES = { agent: { tools: ['push', 'deploy', 'note'] }, lead: { tools: ['note'] } };

/** The stdio caller: a static agent in the issuer's tenant (`'single'` tenant = the namespace, `local`). */
const CALLER: StaticPrincipalConfig = { issuer: 'static', subject: 'stdio', tenant: 'local', userKey: '["static","stdio"]', role: 'agent' };

/** A forced push is held for a lead; anything else runs. */
const RULEBOOK: Rulebook = {
  version: 1,
  tools: {
    push: {
      needsPlan: false,
      effect: 'git push',
      hold: { when: [{ id: 'push.force', arg: '/force', op: 'eq', value: true }], approverRole: 'lead' },
    },
    // Needs a plan, and every call is held: its hold ends no later than its plan.
    deploy: { needsPlan: true, effect: 'deploy', hold: { approvalThreshold: 0, approverRole: 'lead' } },
    note: { needsPlan: false },
  },
  planApproverRole: 'lead',
  planCaps: { '*': { tools: { deploy: { calls: 50 } }, maxExpiresInSeconds: 3600 } },
};

const PUSH = { repo: 'org/app', branch: 'main', force: true };
/** The gate clock's start: far from the wall clock, so a `Date.now` read would show (R1-B-7). */
const T0 = Date.UTC(2031, 0, 2, 3);

let issuers: IssuerServer;
let issuer: TestIssuer;
let verifier: Awaited<ReturnType<typeof createOidcVerifier>>;

beforeAll(async () => {
  issuers = await startIssuerServer();
  issuer = issuers.addIssuer('m');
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

function token(subject: string, aud: string): string {
  return issuer.mint({ sub: subject, oid: subject, client_id: `${subject}-app` }, { aud });
}

type Json = Record<string, unknown>;

async function deployment(extra: Partial<MCPackConfig> = {}) {
  const calls: Json[] = [];
  const tools: BuildToolDefinition[] = [
    {
      name: 'push',
      inputSchema: {
        type: 'object',
        properties: { repo: { type: 'string' }, branch: { type: 'string' }, force: { type: 'boolean' } },
        required: ['repo', 'branch'],
      },
      handler: (args: Record<string, unknown>) => {
        calls.push(args);
        return 'pushed';
      },
    },
    {
      name: 'deploy',
      inputSchema: { type: 'object', properties: { env: { type: 'string' } }, required: ['env'] },
      handler: (args: Record<string, unknown>) => {
        calls.push(args);
        return 'deployed';
      },
    },
    { name: 'note', inputSchema: { type: 'object', properties: { text: { type: 'string' } } }, handler: () => 'noted' },
  ];
  let t = T0;
  const memory = createTestMemoryStateStore({ clock: createGateClock({ wall: () => t }) });
  const config: MCPackConfig = {
    roles: ROLES,
    rulebook: RULEBOOK,
    keys: {
      request: { active: { id: 'req-1', key: randomBytes(32) } },
      requestState: { active: { id: 'rs-1', key: randomBytes(32) } },
      content: { active: { id: 'ct-1', key: randomBytes(32) } },
      webhook: { active: { id: 'wh-1', key: randomBytes(32) } },
      principal: { active: { id: 'pr-1', key: randomBytes(32) } },
    },
    identity: {
      static: CALLER,
      issuers: [{ issuer: issuer.issuer, namespace: 'local', tenant: 'single', person: { claim: 'oid' } }],
      resources: { mcp: AUDIENCE_MCP, approver: AUDIENCE_APPROVER },
      verifier,
    },
    roleMapping: (principal) => ROLE_OF[principal.subject],
    ...extra,
  };
  const assembled: Assembled = await startAssembled(
    assembleEnforcing(config, { ...createBuildBackend(tools), serverInfo: { name: 'mrtr-test', version: '1.0.0' }, store: memory }),
  );
  const surface: MCPackServer = servingSurface(assembled);
  cleanups.push(() => surface.handle.destroy());
  let url: URL | undefined;
  const d = {
    assembled,
    calls,
    advance: (ms: number) => void (t += ms),
    now: () => t,
    async approver(): Promise<Principal> {
      return assembled.runtime.authenticate('approver', `Bearer ${token(BOB, AUDIENCE_APPROVER)}`);
    },
    async status(holdId: string): Promise<string | undefined> {
      return (await assembled.gate.approvals.get(await d.approver(), holdId))?.status;
    },
    async decide(holdId: string, decision: 'approve' | 'deny'): Promise<void> {
      const approver = await d.approver();
      const view = await assembled.gate.approvals.get(approver, holdId);
      const answer = await assembled.gate.approvals.decide(approver, holdId, { decision, statementDigest: view!.statementDigest });
      expect(answer).toMatchObject({ ok: true });
      await assembled.gate.runsIdle();
    },
    /** The phases of every record but a check-back's (19-05: answered at stage 3, recorded as `denied` with `hold.check_back`; nothing runs). */
    async phases(): Promise<string[]> {
      const out: string[] = [];
      for await (const [, entry] of memory.scan('evidence/')) {
        const record = entry.value as CallerEvidenceRecord;
        if (!record.rulesFired.includes('hold.check_back')) out.push(record.phase);
      }
      return out;
    },
    /** The check-back records (19-05): one per check-back, each a `denied` record naming the tool. */
    async checkBacks(): Promise<number> {
      let n = 0;
      for await (const [, entry] of memory.scan('evidence/')) {
        const record = entry.value as CallerEvidenceRecord;
        if (record.rulesFired.includes('hold.check_back')) {
          expect(record).toMatchObject({ phase: 'denied', outcome: 'deny', tool: 'push', rulesFired: ['hold.check_back'] });
          n += 1;
        }
      }
      return n;
    },
    /** Serve `client` over a fresh stdio pair as the static caller. */
    async stdio<C extends { connect(transport: never): Promise<void>; close(): Promise<void> }>(client: C): Promise<C> {
      const pair = createStdioPair();
      const served = await surface.serveStdio({ input: pair.serverInput, output: pair.serverOutput });
      await client.connect(pair.client as never);
      cleanups.push(async () => {
        await client.close();
        await served.close();
      });
      return client;
    },
    /** The HTTP endpoint (listening on loopback, once). */
    async url(): Promise<URL> {
      if (url !== undefined) return url;
      const listener = await surface.createHttpListener({ allowedHosts: ['127.0.0.1'] });
      await new Promise<void>((resolve) => listener.server.listen(0, '127.0.0.1', () => resolve()));
      cleanups.push(() => listener.close());
      url = new URL(`http://127.0.0.1:${(listener.server.address() as AddressInfo).port}/mcp`);
      return url;
    },
    /** Connect an SDK 2.x `client` over HTTP as `subject`. */
    async http(client: Client, subject: string = ALICE): Promise<Client> {
      const headers = { Authorization: `Bearer ${token(subject, AUDIENCE_MCP)}` };
      await client.connect(new StreamableHTTPClientTransport(await d.url(), { requestInit: { headers } }));
      cleanups.push(() => client.close());
      return client;
    },
  };
  return d;
}

type Deployment = Awaited<ReturnType<typeof deployment>>;
type Transport = 'stdio' | 'http';
const TRANSPORTS: readonly Transport[] = ['stdio', 'http'];

// ─── Clients ───────────────────────────────────────────────────────────────────

type ElicitAnswer = ElicitResult;

interface ClientOptions {
  /** `'modern'` pins 2026-07-28 (default); `'legacy'` is the SDK's default 2025 negotiation. */
  readonly era?: 'modern' | 'legacy';
  /** The elicitation capability; false declares none. Default `{ form: {} }`. */
  readonly elicitation?: ClientCapabilities['elicitation'] | false;
  /** Manual multi-round-trip mode: an input-required answer comes back as is. */
  readonly manual?: boolean;
  /** The form's answer; default a plain Accept. */
  readonly answer?: (params: unknown) => ElicitAnswer | Promise<ElicitAnswer>;
}

/** An SDK 2.x client, and every elicitation it was asked to show. */
function sdk2(opts: ClientOptions = {}): { client: Client; asked: unknown[] } {
  const elicitation = opts.elicitation ?? { form: {} };
  const client = new Client(
    { name: 'mrtr-test', version: '1' },
    {
      ...(opts.era === 'legacy' ? {} : { versionNegotiation: { mode: { pin: MRTR_PROTOCOL_VERSION } } }),
      capabilities: elicitation === false ? {} : { elicitation },
      ...(opts.manual === true ? { inputRequired: { autoFulfill: false } } : {}),
    },
  );
  const asked: unknown[] = [];
  if (elicitation !== false) {
    client.setRequestHandler('elicitation/create', async (request) => {
      asked.push(request.params);
      return opts.answer === undefined ? { action: 'accept' } : await opts.answer(request.params);
    });
  }
  return { client, asked };
}

/** Connect `client` over `transport` and assert its era (F-7). */
async function connect(d: Deployment, transport: Transport, client: Client, era: 'modern' | 'legacy' = 'modern'): Promise<Client> {
  if (transport === 'stdio') await d.stdio(client);
  else await d.http(client);
  expect(client.getNegotiatedProtocolVersion()).toBe(era === 'modern' ? MRTR_PROTOCOL_VERSION : '2025-11-25');
  return client;
}

/** A plain call: an auto-fulfilling client shows the form and retries by itself. */
const call = (client: Client, args: Json = PUSH, name = 'push'): Promise<CallToolResult> => client.callTool({ name, arguments: args });

/** A call whose input-required answer comes back as is (manual clients). */
const ask = (client: Client, args: Json = PUSH, name = 'push'): Promise<CallToolResult> =>
  client.callTool({ name, arguments: args }, { allowInputRequired: true }) as Promise<CallToolResult>;

/** A raw retry of `name` carrying `requestState` and `inputResponses`, as a client would send it. */
const retry = (client: Client, requestState: unknown, inputResponses?: Json, args: Json = PUSH, name = 'push'): Promise<CallToolResult> =>
  client.request({
    method: 'tools/call',
    params: { name, arguments: args, requestState, ...(inputResponses === undefined ? {} : { inputResponses }) },
  } as never) as Promise<CallToolResult>;

const text = (result: CallToolResult): string => (result.content[0] as { text: string }).text;
const body = (result: CallToolResult): Json => JSON.parse(text(result)) as Json;
const DEC = /dec_[A-Za-z0-9_-]{22}/g;
/** A result with its decision IDs and the server's identity `_meta` taken out, for comparison. */
const plainResult = (result: CallToolResult): string =>
  JSON.stringify({ content: result.content, isError: result.isError === true }).replace(DEC, 'dec_X');

interface Prompted {
  readonly resultType: string;
  readonly inputRequests: Record<string, { method: string; params: { message: string; requestedSchema: Json; mode?: string } }>;
  readonly requestState: string;
}
const prompted = (result: CallToolResult): Prompted => result as unknown as Prompted;

/** The hold ID inside a `requestState` (its payload is readable; only its MAC is secret). */
function holdOf(state: string): { hold_id: string; exp: number } {
  return JSON.parse(Buffer.from(state.split('.')[2]!, 'base64url').toString('utf8')) as { hold_id: string; exp: number };
}

// ─── Unit: the module ──────────────────────────────────────────────────────────

describe('src/holds/mrtr.ts', () => {
  const envelope = (capabilities: unknown, version: unknown = MRTR_PROTOCOL_VERSION) => ({
    [PROTOCOL_VERSION_META_KEY]: version,
    [CLIENT_CAPABILITIES_META_KEY]: capabilities,
  });

  it.each([
    ['form elicitation', MRTR_PROTOCOL_VERSION, envelope({ elicitation: { form: {} } }), true],
    ['form and url', MRTR_PROTOCOL_VERSION, envelope({ elicitation: { form: {}, url: {} } }), true],
    ['a bare elicitation: {} (form, as the SDK reads it)', MRTR_PROTOCOL_VERSION, envelope({ elicitation: {} }), true],
    ['url elicitation only', MRTR_PROTOCOL_VERSION, envelope({ elicitation: { url: {} } }), false],
    ['no elicitation', MRTR_PROTOCOL_VERSION, envelope({ sampling: {} }), false],
    ['elicitation not an object', MRTR_PROTOCOL_VERSION, envelope({ elicitation: true }), false],
    ['elicitation an array', MRTR_PROTOCOL_VERSION, envelope({ elicitation: [] }), false],
    ['no capabilities', MRTR_PROTOCOL_VERSION, envelope(undefined), false],
    ['no envelope (the 2025 era)', MRTR_PROTOCOL_VERSION, undefined, false],
    ['a 2025 instance with a forged 2026 envelope', '2025-11-25', envelope({ elicitation: { form: {} } }), false],
    ['an instance that never negotiated', undefined, envelope({ elicitation: { form: {} } }), false],
    ['an envelope naming another revision', MRTR_PROTOCOL_VERSION, envelope({ elicitation: { form: {} } }, '2026-12-01'), false],
    ['a later revision on both sides', '2027-01-01', envelope({ elicitation: { form: {} } }, '2027-01-01'), false],
  ])('canPromptHold: %s → %s', (_name, negotiated, env, expected) => {
    expect(canPromptHold(negotiated, env)).toBe(expected);
  });

  const SERVED: Array<[string, ServedProtocol | undefined, unknown, string | undefined]> = [
    ['a modern instance: the request\'s own claim', { era: 'modern' }, envelope({}), MRTR_PROTOCOL_VERSION],
    ['a modern instance whose request claims another revision', { era: 'modern' }, envelope({}, '2025-11-25'), '2025-11-25'],
    ['a modern instance whose request claims nothing', { era: 'modern' }, undefined, undefined],
    ['a modern instance whose claim is not a string', { era: 'modern' }, envelope({}, 20260728), undefined],
    ['a legacy instance: what initialize negotiated, never the envelope', { era: 'legacy', negotiated: () => '2025-11-25' }, envelope({}), '2025-11-25'],
    ['a legacy instance before initialize', { era: 'legacy', negotiated: () => undefined }, envelope({}), undefined],
    ['a legacy instance over HTTP (no handshake)', { era: 'legacy' }, envelope({}), undefined],
    ['no served protocol (an instance MCPack\'s transports did not build)', undefined, envelope({}), undefined],
  ];

  it.each(SERVED)('S3: servedRevision of %s', (_name, served, env, expected) => {
    expect(servedRevision(served, env)).toBe(expected);
  });

  it('S3: MCPack\'s stdio transport records the revision initialize negotiated (Transport.setProtocolVersion)', () => {
    const transport = new MCPackStdioTransport(new PassThrough(), new PassThrough());
    expect(transport.negotiatedProtocolVersion).toBeUndefined();
    transport.setProtocolVersion('2025-06-18');
    expect(transport.negotiatedProtocolVersion).toBe('2025-06-18');
    transport.setProtocolVersion(42 as unknown as string);
    expect(transport.negotiatedProtocolVersion).toBe('2025-06-18');
  });

  it('S3: src/ never calls the deprecated Server.getNegotiatedProtocolVersion (20-06)', () => {
    const src = fileURLToPath(new URL('../src', import.meta.url));
    const files = (readdirSync(src, { recursive: true }) as string[]).filter((f) => f.endsWith('.ts'));
    expect(files.length).toBeGreaterThan(50);
    const callers = files.filter((f) => /\.getNegotiatedProtocolVersion\s*\(/.test(readFileSync(join(src, f), 'utf8')));
    expect(callers).toEqual([]);
  });

  it('heldHoldOf reads a HeldResult, its hold ID and expiry, and nothing else', () => {
    expect(heldHoldOf(heldResult('hold_x', 'dec_y', T0))).toEqual({ holdId: 'hold_x', expiresAt: T0 });
    expect(heldHoldOf(genericRefusal('dec_y'))).toBeUndefined();
    expect(heldHoldOf({ content: [{ type: 'text', text: 'not json' }] })).toBeUndefined();
    expect(heldHoldOf({ content: [{ type: 'text', text: '{"status":"completed","hold_id":"hold_x"}' }] })).toBeUndefined();
    expect(heldHoldOf({ content: [{ type: 'text', text: '{"status":"held","hold_id":7}' }] })).toBeUndefined();
    expect(heldHoldOf({ content: [{ type: 'text', text: '[]' }] })).toBeUndefined();
    const held = heldResult('hold_x', 'dec_y', T0);
    expect(heldHoldOf({ content: [...held.content, ...held.content] })).toBeUndefined();
    expect(heldHoldOf({ content: [{ type: 'image', data: 'AA==', mimeType: 'image/png' }] })).toBeUndefined();
    expect(heldHoldOf({ content: [] })).toBeUndefined();
    // No expiry, or one that doesn't parse: nothing to bound the state by, so nothing is prompted.
    expect(heldHoldOf({ content: [{ type: 'text', text: '{"status":"held","hold_id":"hold_x"}' }] })).toBeUndefined();
    expect(heldHoldOf({ content: [{ type: 'text', text: '{"status":"held","hold_id":"hold_x","expires_at":"soon"}' }] })).toBeUndefined();
    expect(heldHoldOf({ content: [{ type: 'text', text: '{"status":"held","hold_id":"hold_x","expires_at":5}' }] })).toBeUndefined();
  });

  it('MR-2: the prompt is one form elicitation: the fixed message, one optional boolean continue (default true), no required; and the requestState', () => {
    const result = prompted(holdPromptResult('rs1.k.p.m') as unknown as CallToolResult);
    expect(result.resultType).toBe('input_required');
    expect(result.requestState).toBe('rs1.k.p.m');
    expect(Object.keys(result.inputRequests)).toEqual([HOLD_PROMPT_INPUT_KEY]);
    const { method, params } = result.inputRequests[HOLD_PROMPT_INPUT_KEY]!;
    expect(method).toBe('elicitation/create');
    expect(params.message).toBe(HOLD_PROMPT_MESSAGE);
    expect(params.requestedSchema).toEqual({ type: 'object', properties: { continue: { type: 'boolean', default: true } } });
    expect('required' in params.requestedSchema).toBe(false);
    // The SDK gets its own copy; the constant stays frozen.
    expect(params.requestedSchema).not.toBe(HOLD_PROMPT_SCHEMA);
    expect(Object.isFrozen(HOLD_PROMPT_SCHEMA) && Object.isFrozen(HOLD_PROMPT_SCHEMA.properties.continue)).toBe(true);
    // ASCII only, and nothing the caller sent.
    expect(/^[\x20-\x7e]+$/.test(HOLD_PROMPT_MESSAGE)).toBe(true);
  });

  it('R1-B-7: a state lasts as long as its hold, at most the hold lifetime from now, and is read on the clock reading it is given', () => {
    const ring = testRing();
    const alice = testPrincipal({ subject: ALICE });
    const hour = 3600 * 1000;
    const state = mintHoldPromptState(ring, 'hold_x', alice, T0, T0 + hour);
    expect(holdOf(state).exp).toBe(T0 + hour);
    expect(holdIdOfState(ring, state, alice, T0 + REQUEST_STATE_TTL_MS)).toBe('hold_x');
    expect(holdIdOfState(ring, state, alice, T0 + hour - 1)).toBe('hold_x');
    expect(holdIdOfState(ring, state, alice, T0 + hour)).toBe('');
    // Never past the hold lifetime (24 h) from now, whatever expiry it is given.
    expect(holdOf(mintHoldPromptState(ring, 'hold_x', alice, T0, T0 + 48 * hour)).exp).toBe(T0 + DEFAULT_HOLD_TTL_MS);
    // Anything not issued to this principal names no hold: the empty ID, the unknown-hold path.
    expect(holdIdOfState(ring, state, testPrincipal({ subject: BOB }), T0)).toBe('');
    expect(holdIdOfState(ring, 42, alice, T0)).toBe('');
  });
});

// ─── Config ────────────────────────────────────────────────────────────────────

describe('config.holdPrompt', () => {
  it.each([['MRTR'], [true], [1], [null], [{}], ['']])('refuses %j at startup', async (value) => {
    await expect(deployment({ holdPrompt: value as never })).rejects.toThrow(
      `MCPack: config.holdPrompt must be 'none' or 'mrtr', but it is `,
    );
  });

  it("accepts 'none' and 'mrtr'", async () => {
    await expect(deployment({ holdPrompt: 'none' })).resolves.toBeDefined();
    await expect(deployment({ holdPrompt: 'mrtr' })).resolves.toBeDefined();
  });
});

// ─── MR-1: default 'none' ──────────────────────────────────────────────────────

describe('MR-1: holdPrompt defaults to none: HeldResult only', () => {
  it.each(TRANSPORTS)('MR-1 (%s): left out, and set to none, a 2026-07-28 client with form elicitation gets HeldResult and is never asked', async (transport) => {
    for (const extra of [{}, { holdPrompt: 'none' as const }]) {
      const d = await deployment(extra);
      const { client, asked } = sdk2();
      await connect(d, transport, client);
      const result = await call(client);
      expect(body(result)).toMatchObject({ status: 'held', hold_id: expect.stringMatching(/^hold_/) });
      expect(asked).toEqual([]);
      // A requestState is not MRTR's here: the call goes the normal way (the same pending hold), and nothing runs.
      const again = await retry(client, mintHoldPromptState(testRing(), 'hold_x', testPrincipal(), d.now(), d.now() + 60_000), { [HOLD_PROMPT_INPUT_KEY]: { action: 'accept', content: { approved: true } } });
      expect(body(again).hold_id).toBe(body(result).hold_id);
      expect(d.calls).toEqual([]);
    }
  });
});

// ─── MR-2: the prompt ──────────────────────────────────────────────────────────

describe('MR-2: with mrtr, a 2026-07-28 client that declares form elicitation is prompted', () => {
  it.each(TRANSPORTS)('MR-2 (%s): InputRequiredResult with the fixed form and a requestState; nothing runs', async (transport) => {
    const d = await deployment({ holdPrompt: 'mrtr' });
    const { client } = sdk2({ manual: true });
    await connect(d, transport, client);
    const result = prompted(await ask(client));
    expect(result.resultType).toBe('input_required');
    const { method, params } = result.inputRequests[HOLD_PROMPT_INPUT_KEY]!;
    expect(method).toBe('elicitation/create');
    expect(params.message).toBe(HOLD_PROMPT_MESSAGE);
    expect(params.requestedSchema).toEqual({ type: 'object', properties: { continue: { type: 'boolean', default: true } } });
    expect('required' in params.requestedSchema).toBe(false);
    expect(result.requestState).toMatch(/^rs1\.rs-1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    expect(await d.status(holdOf(result.requestState).hold_id)).toBe('pending');
    expect(d.calls).toEqual([]);
    expect(await d.phases()).toEqual(['held']);
  });

  it.each(TRANSPORTS)('MR-2 (%s): one Accept is enough: asked once, the retry is the check-back (HeldResult with the hold_id while pending; never asked again)', async (transport) => {
    for (const answer of [{ action: 'accept' as const }, { action: 'accept' as const, content: { continue: true } }]) {
      const d = await deployment({ holdPrompt: 'mrtr' });
      const { client, asked } = sdk2({ answer: () => answer });
      await connect(d, transport, client);
      const result = await call(client);
      expect(asked).toHaveLength(1);
      expect(body(result)).toMatchObject({ status: 'held', hold_id: expect.stringMatching(/^hold_/) });
      expect(await d.status(body(result).hold_id as string)).toBe('pending');
      expect(d.calls).toEqual([]);
    }
  });

  it.each(TRANSPORTS)('MR-2 (%s): approved while the form is open, the one Accept returns the stored result; it ran once', async (transport) => {
    const d = await deployment({ holdPrompt: 'mrtr' });
    let holdId: string | undefined;
    const { client, asked } = sdk2({
      answer: async () => {
        // The approver acts while the person looks at the form.
        const pending = await d.assembled.gate.approvals.list(await d.approver(), { status: 'pending' });
        holdId = pending.holds[0]!.holdId;
        await d.decide(holdId, 'approve');
        return { action: 'accept', content: { continue: true } };
      },
    });
    await connect(d, transport, client);
    const result = await call(client);
    expect(asked).toHaveLength(1);
    expect(text(result)).toBe('pushed');
    expect(d.calls).toEqual([PUSH]);
    expect(await d.status(holdId!)).toBe('completed');
  });

  it('MR-2: through call_tool the same: prompted, and the retry is the inner tool\'s check-back', async () => {
    const d = await deployment({ holdPrompt: 'mrtr' });
    const { client } = sdk2({ manual: true });
    await connect(d, 'http', client);
    const inner = { name: 'push', arguments: PUSH };
    const result = prompted(await ask(client, inner, 'call_tool'));
    expect(result.resultType).toBe('input_required');
    const answer = await retry(client, result.requestState, { [HOLD_PROMPT_INPUT_KEY]: { action: 'accept' } }, inner, 'call_tool');
    expect(body(answer)).toMatchObject({ status: 'held', hold_id: holdOf(result.requestState).hold_id });
    expect(d.calls).toEqual([]);
  });

  it('MR-2: without deployment keys (a risk engine holds, no rulebook), the prompt and its check-back use a per-process requestState key', async () => {
    const decision = (ctx: { readonly decisionId: string; readonly policyHash: string }, hold: boolean) => ({
      outcome: hold ? ('hold' as const) : ('allow' as const),
      decisionId: ctx.decisionId,
      policyHash: ctx.policyHash,
      engine: { name: 'mrtr-test', version: '1' },
      scores: {},
      rulesFired: hold ? [{ id: 'push.force', severity: 'high' as const }] : [],
      ...(hold ? { hold: { reason: 'force', approverRole: 'lead' } } : {}),
    });
    const d = await deployment({
      holdPrompt: 'mrtr',
      rulebook: undefined,
      keys: undefined,
      riskEngine: {
        name: 'mrtr-test',
        version: '1',
        evaluateCall: (ctx) => decision(ctx as never, ctx.tool.name === 'push' && ctx.args.force === true) as never,
      },
    });
    const { client } = sdk2({ manual: true });
    await connect(d, 'stdio', client);
    const { requestState } = prompted(await ask(client));
    expect(requestState).toMatch(/^rs1\.ephemeral\./);
    expect(body(await retry(client, requestState))).toMatchObject({ status: 'held', hold_id: holdOf(requestState).hold_id });
    expect(d.calls).toEqual([]);
  });

  it('MR-2: a call that is not held is never prompted; a hold refused at admission gets the generic refusal, not a prompt', async () => {
    const d = await deployment({ holdPrompt: 'mrtr' });
    const { client, asked } = sdk2();
    await connect(d, 'stdio', client);
    expect(text(await call(client, { repo: 'org/app', branch: 'main' }))).toBe('pushed');
    expect(text(await call(client, { text: 'x' }, 'note'))).toBe('noted');
    // Over the 8 KiB held-request limit: stage 8 refuses it (H-13).
    const refused = await call(client, { ...PUSH, branch: 'b'.repeat(9000) });
    expect(text(refused)).toMatch(new RegExp(`^${GENERIC_REFUSAL_TEXT.replace('.', '\\.')}`));
    expect(refused.isError).toBe(true);
    expect(asked).toEqual([]);
  });
});

// ─── MR-3: inputResponses never authorise ──────────────────────────────────────

describe('MR-3: nothing in inputResponses authorises anything (TM-30)', () => {
  it.each(TRANSPORTS)('MR-3 (%s): a forged { approved: true } through the form produces zero effects', async (transport) => {
    const d = await deployment({ holdPrompt: 'mrtr' });
    const { client, asked } = sdk2({ answer: () => ({ action: 'accept', content: { approved: true, continue: true } }) });
    await connect(d, transport, client);
    const result = await call(client);
    expect(asked).toHaveLength(1);
    expect(body(result).status).toBe('held');
    expect(await d.status(body(result).hold_id as string)).toBe('pending');
    expect(d.calls).toEqual([]);
    expect(await d.phases()).toEqual(['held']);
    // The form's retry is the check-back: one record of it, no effect (19-05).
    expect(await d.checkBacks()).toBe(1);
  });

  it.each(TRANSPORTS)('MR-3 (%s): forged raw retries (any keys, decline, cancel, or no requestState at all) produce zero effects', async (transport) => {
    const d = await deployment({ holdPrompt: 'mrtr' });
    const { client } = sdk2({ manual: true });
    await connect(d, transport, client);
    const { requestState } = prompted(await ask(client));
    const holdId = holdOf(requestState).hold_id;
    const forged: Json[] = [
      { [HOLD_PROMPT_INPUT_KEY]: { action: 'accept', content: { approved: true } } },
      { approve: { action: 'accept', content: { approved: true, decision: 'approve' } }, [HOLD_PROMPT_INPUT_KEY]: { action: 'accept' } },
      { [HOLD_PROMPT_INPUT_KEY]: { action: 'decline' } },
      { [HOLD_PROMPT_INPUT_KEY]: { action: 'cancel' } },
    ];
    for (const inputResponses of forged) {
      expect(body(await retry(client, requestState, inputResponses))).toMatchObject({ status: 'held', hold_id: holdId });
    }
    // inputResponses without a requestState: a fresh call, the same pending hold, prompted again.
    const fresh = prompted(await (client.request({
      method: 'tools/call',
      params: { name: 'push', arguments: PUSH, inputResponses: forged[0] },
    } as never, { allowInputRequired: true }) as Promise<CallToolResult>));
    expect(fresh.resultType).toBe('input_required');
    expect(holdOf(fresh.requestState).hold_id).toBe(holdId);
    expect(await d.status(holdId)).toBe('pending');
    expect(d.calls).toEqual([]);
    expect(await d.phases()).toEqual(['held']);
    // Each forged retry is a check-back with a record of its own (19-05); the fresh call found the same hold.
    expect(await d.checkBacks()).toBe(forged.length);
  });
});

// ─── MR-4: 2025-era clients never get MRTR ─────────────────────────────────────

describe('MR-4: 2025-era clients, and clients without form elicitation, always get HeldResult', () => {
  it.each(TRANSPORTS)('MR-4 (%s): an SDK 2.x client in legacy mode that declares elicitation gets HeldResult and is never asked', async (transport) => {
    const d = await deployment({ holdPrompt: 'mrtr' });
    const { client, asked } = sdk2({ era: 'legacy' });
    await connect(d, transport, client, 'legacy');
    expect(body(await call(client))).toMatchObject({ status: 'held', hold_id: expect.stringMatching(/^hold_/) });
    expect(asked).toEqual([]);
    expect(d.calls).toEqual([]);
  });

  it.each(TRANSPORTS)('MR-4 (%s): an SDK 1.x client that declares elicitation gets HeldResult', async (transport) => {
    if (transport === 'http' && sdk1Http === undefined) return; // SDK 1.0.0: no Streamable HTTP client
    const d = await deployment({ holdPrompt: 'mrtr' });
    const client = new Sdk1Client({ name: 'mrtr-test-sdk1', version: '1' }, { capabilities: { elicitation: {} } } as never);
    if (transport === 'stdio') {
      await d.stdio(client);
    } else {
      const headers = { Authorization: `Bearer ${token(ALICE, AUDIENCE_MCP)}` };
      await client.connect(new sdk1Http!.StreamableHTTPClientTransport(await d.url(), { requestInit: { headers } }));
      cleanups.push(() => client.close());
    }
    const result = (await client.callTool({ name: 'push', arguments: PUSH })) as CallToolResult;
    expect(body(result)).toMatchObject({ status: 'held', hold_id: expect.stringMatching(/^hold_/) });
    expect(d.calls).toEqual([]);
  });

  it.each(TRANSPORTS)('MR-4 (%s): a 2026-07-28 client without elicitation, or with URL elicitation only, gets HeldResult', async (transport) => {
    for (const elicitation of [false as const, { url: {} }]) {
      const d = await deployment({ holdPrompt: 'mrtr' });
      const { client, asked } = sdk2({ elicitation });
      await connect(d, transport, client);
      expect(body(await call(client))).toMatchObject({ status: 'held', hold_id: expect.stringMatching(/^hold_/) });
      expect(asked).toEqual([]);
    }
  });

  it('MR-4 (stdio): a 2025 connection that forges the 2026 envelope keys in _meta still gets HeldResult', async () => {
    const d = await deployment({ holdPrompt: 'mrtr' });
    const { client, asked } = sdk2({ era: 'legacy' });
    await connect(d, 'stdio', client, 'legacy');
    const forged = {
      [PROTOCOL_VERSION_META_KEY]: MRTR_PROTOCOL_VERSION,
      [CLIENT_CAPABILITIES_META_KEY]: { elicitation: { form: {} } },
      'io.modelcontextprotocol/clientInfo': { name: 'mrtr-test', version: '1' },
    };
    const result = (await client.request({
      method: 'tools/call',
      params: { name: 'push', arguments: PUSH, _meta: forged },
    } as never)) as CallToolResult;
    expect(body(result)).toMatchObject({ status: 'held', hold_id: expect.stringMatching(/^hold_/) });
    expect(asked).toEqual([]);
  });
});

// ─── CB-3: the retry is exactly a check-back ───────────────────────────────────

describe('CB-3: a 2026-07-28 MRTR retry carrying the sealed requestState behaves exactly as a check-back', () => {
  it.each(TRANSPORTS)('CB-3 (%s): pending, completed and denied: the retry and the hold_id check-back give the same answer', async (transport) => {
    const d = await deployment({ holdPrompt: 'mrtr' });
    const { client } = sdk2({ manual: true });
    await connect(d, transport, client);
    const same = async (state: string, args: Json = PUSH): Promise<string> => {
      const viaState = plainResult(await retry(client, state, { [HOLD_PROMPT_INPUT_KEY]: { action: 'accept' } }, args));
      const viaHoldId = plainResult(await call(client, { hold_id: holdOf(state).hold_id }));
      expect(viaState).toBe(viaHoldId);
      return viaState;
    };
    const a = prompted(await ask(client)).requestState;
    expect(JSON.parse(JSON.parse(await same(a)).content[0].text)).toMatchObject({ status: 'held' });
    await d.decide(holdOf(a).hold_id, 'approve');
    expect(JSON.parse(await same(a)).content[0].text).toBe('pushed');
    // The retry's arguments are not read: only the state's hold matters.
    expect(JSON.parse(await same(a, { repo: 'other/repo', branch: 'x', force: false })).content[0].text).toBe('pushed');
    const b = prompted(await ask(client, { ...PUSH, branch: 'release' })).requestState;
    await d.decide(holdOf(b).hold_id, 'deny');
    expect(JSON.parse(JSON.parse(await same(b)).content[0].text)).toMatchObject({ status: 'denied' });
    // One run in total, for the approved hold.
    expect(d.calls).toEqual([PUSH]);
  });

  it('CB-3: a state that names no hold of this caller gets the unknown-hold answer, the same as a garbage hold_id', async () => {
    const d = await deployment({ holdPrompt: 'mrtr' });
    const { client: viaHttp } = sdk2({ manual: true });
    await connect(d, 'http', viaHttp);
    const { client: viaStdio } = sdk2({ manual: true });
    await connect(d, 'stdio', viaStdio);
    const aliceState = prompted(await ask(viaHttp)).requestState;
    const stdioState = prompted(await ask(viaStdio)).requestState;
    const unknown = plainResult(await call(viaHttp, { hold_id: 'hold_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' }));
    expect(JSON.parse(unknown).content[0].text).toBe(`${GENERIC_REFUSAL_TEXT} (decision dec_X)`);
    // One bit of the MAC, flipped in its bytes: certain to differ, whatever the MAC is.
    const cut = aliceState.lastIndexOf('.') + 1;
    const mac = Buffer.from(aliceState.slice(cut), 'base64url');
    mac[mac.length - 1]! ^= 1;
    const tampered = aliceState.slice(0, cut) + mac.toString('base64url');
    expect(Buffer.from(tampered.slice(cut), 'base64url')).not.toEqual(Buffer.from(aliceState.slice(cut), 'base64url'));
    const states = [
      stdioState, // another principal's genuine state (TM-33)
      tampered,
      aliceState.replace('rs1.rs-1.', 'rs1.rs-9.'), // unknown key
      'not-a-state',
    ];
    for (const state of states) expect(plainResult(await retry(viaHttp, state))).toBe(unknown);
    // A state from another tool's hold, sent to this tool: unknown too.
    expect(plainResult(await retry(viaHttp, aliceState, undefined, { text: 'x' }, 'note'))).toBe(unknown);
    expect(d.calls).toEqual([]);
  });

  it('CB-3: a caller whose role cannot see the tool gets Unknown tool, as with a hold_id check-back (stage 2 first)', async () => {
    const d = await deployment({ holdPrompt: 'mrtr' });
    const { client: alice } = sdk2({ manual: true });
    await connect(d, 'http', alice);
    const state = prompted(await ask(alice)).requestState;
    const { client: carol } = sdk2({ manual: true });
    await d.http(carol, CAROL);
    const viaState = await retry(carol, state);
    expect(viaState).toMatchObject({ content: [{ type: 'text', text: 'Unknown tool: push' }], isError: true });
    expect(plainResult(viaState)).toBe(plainResult(await call(carol, { hold_id: holdOf(state).hold_id })));
  });

  it('R1-B-7: the state is minted and checked on the gate clock and lasts as long as its hold: past 10 minutes it still checks back; past the hold\'s expiry it is unknown', async () => {
    const d = await deployment({ holdPrompt: 'mrtr' });
    const { client } = sdk2({ manual: true });
    await connect(d, 'stdio', client);
    const state = prompted(await ask(client)).requestState;
    const holdId = holdOf(state).hold_id;
    // A hold without a plan lives the hold lifetime (24 h) from its creation, on the gate clock.
    expect(holdOf(state).exp).toBe(T0 + DEFAULT_HOLD_TTL_MS);
    d.advance(REQUEST_STATE_TTL_MS + 1);
    expect(body(await retry(client, state))).toMatchObject({ status: 'held', hold_id: holdId });
    // A new call on the same pending hold gets a new state that ends with the hold, not 24 h from now.
    expect(holdOf(prompted(await ask(client)).requestState)).toEqual({ hold_id: holdId, exp: T0 + DEFAULT_HOLD_TTL_MS });
    d.advance(T0 + DEFAULT_HOLD_TTL_MS - 1 - d.now());
    expect(body(await retry(client, state))).toMatchObject({ status: 'held', hold_id: holdId });
    d.advance(1);
    // Past the hold's expiry: the unknown-hold answer, the same as a garbage hold_id; the hold itself reads expired.
    const unknown = plainResult(await call(client, { hold_id: 'hold_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' }));
    expect(plainResult(await retry(client, state))).toBe(unknown);
    expect(body(await call(client, { hold_id: holdId })).status).toBe('expired');
  });

  it.each(TRANSPORTS)('state lifetime (%s): a hold that ends with its plan (1 h) gives a state that ends there too', async (transport) => {
    const d = await deployment({ holdPrompt: 'mrtr' });
    const { client } = sdk2({ manual: true });
    await connect(d, transport, client);
    const hour = 3600 * 1000;
    const plan = body(await call(client, { goal: 'deploy the app', tools: ['deploy'], expires_in_seconds: 3600 }, 'declare_intent'));
    expect(plan.status).toBe('approved');
    const args = { env: 'prod', plan_handle: plan.plan_handle };
    const state = prompted(await ask(client, args, 'deploy')).requestState;
    const holdId = holdOf(state).hold_id;
    expect(holdOf(state).exp).toBe(T0 + hour);
    d.advance(REQUEST_STATE_TTL_MS + 1);
    expect(body(await retry(client, state, undefined, args, 'deploy'))).toMatchObject({ status: 'held', hold_id: holdId });
    d.advance(hour - REQUEST_STATE_TTL_MS - 2);
    expect(body(await retry(client, state, undefined, args, 'deploy'))).toMatchObject({ status: 'held', hold_id: holdId });
    d.advance(1);
    expect(text(await retry(client, state, undefined, args, 'deploy'))).toMatch(/^Refused\. \(decision dec_[A-Za-z0-9_-]{22}\)$/);
    expect(d.calls).toEqual([]);
  });
});
