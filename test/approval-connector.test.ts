/**
 * Approval connectors (D-18-05; ADR-004 decisions 10 and 11; TM-65, TM-66;
 * 18-15): the `ApprovalConnector` interface, `runApprovalConnector` (a
 * verified webhook receiver wired to the approver API) and
 * `createApproverClient`, driven through the reference connector in
 * `examples/approval-webhook-connector.ts`.
 *
 * - AC-1: through a real served deployment and its approver listener, a hold
 *   event becomes a view, the stub screen approves, and the gate runs the call
 *   once; also when the person answers later.
 * - AC-2: a denial; the call never runs.
 * - AC-3: forged, altered, unsigned, replayed and stale webhooks are refused
 *   and change nothing.
 * - AC-4: a connector can't see or approve a hold without its own approver
 *   token (an agent's MCP token, another role's token, none).
 *
 * Deployments are assembled for real (`assemble`, `startAssembled`,
 * `servingSurface`) over a test memory store with a hand-moved gate clock;
 * tokens are minted per run by the identity kit and verified by the OIDC
 * adapter. The deployment's hold-event duty posts to the connector's
 * `node:http` receiver on 127.0.0.1; the connector reaches the approver API
 * over its Unix socket (or loopback TCP), in mkdtemp directories removed
 * after each test.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import { createServer, request } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { approvalCard, screenConnector, startApprovalWebhookConnector, stubScreen } from '../examples/approval-webhook-connector.js';
import type { ApprovalCard } from '../examples/approval-webhook-connector.js';
import { createOidcVerifier } from '../packages/mcpack-oidc/src/index.js';
import { createBuildBackend } from '../src/backend.js';
import type { BuildToolDefinition } from '../src/backend.js';
import type { Principal } from '../src/contracts.js';
import type { HoldView } from '../src/approver/hold-view.js';
import { ApproverClientError, createApproverClient } from '../src/approver/client.js';
import type { ApproverClient } from '../src/approver/client.js';
import { journalSocketPath } from '../src/approver/listener.js';
import { journalSocketFor } from '../src/approver/socket-lookup.js';
import { dutyKey } from '../src/journal/duties.js';
import { firstCheckpoint, JournalBuilder, stateRecord, T0 as JOURNAL_T0, writerRecord } from './support/journal-builder.js';
import { runApprovalConnector } from '../src/approver/connector.js';
import type { ApprovalConnector, ApprovalConnectorContext } from '../src/approver/connector.js';
import { HOLD_WEBHOOK_HEADERS, holdWebhookSignature } from '../src/events/webhook.js';
import * as publicApi from '../src/index.js';
import type { DeploymentKeysConfig, KeyRing } from '../src/keys/provider.js';
import type { Rulebook } from '../src/rulebook/types.js';
import { assemble, servingSurface, startAssembled } from '../src/serve.js';
import { assembleEnforcing } from './support/enforce.js';
import type { Assembled } from '../src/serve.js';
import { createGateClock } from '../src/state/memory-store.js';
import type { HoldEvent } from '../src/state/store.js';
import { createTestMemoryStateStore } from '../src/state/test-only.js';
import type { MCPackApproverListener, MCPackConfig } from '../src/types.js';
import { AUDIENCE_APPROVER, AUDIENCE_MCP, startIssuerServer, TestIssuer } from './support/identity-kit.js';
import type { IssuerServer } from './support/identity-kit.js';
import { textOf } from './support/counting-upstream.js';

// The journal socket lookup, spied on and calling through: the `{ journal }` client tests count lookups (draft §5.5).
vi.mock('../src/approver/socket-lookup.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/approver/socket-lookup.js')>();
  return { ...real, journalSocketFor: vi.fn(real.journalSocketFor) };
});
const lookup = vi.mocked(journalSocketFor);

// ─── The deployment ────────────────────────────────────────────────────────────

/** ALICE asks (agent); BOB (finance) approves refunds; CAROL leads; ERIN runs dead letters. */
const ALICE = 'person-a';
const BOB = 'person-b';
const CAROL = 'person-c';
const ERIN = 'person-e';
const ROLE_OF: Readonly<Record<string, string>> = { [ALICE]: 'agent', [BOB]: 'finance', [CAROL]: 'lead', [ERIN]: 'ops' };
/** The canonical tenant of the test issuer's callers: namespace `a`, claim `tid` = `tenant-1`. */
const TENANT = 'a/tenant-1';

const ROLES = {
  agent: { tools: ['issue_refund', 'note'] },
  finance: { tools: ['note'] },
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
      hold: { approvalThreshold: 10_000, approverRole: 'finance' },
      sideEffects: 'once',
      handlerTimeoutMs: 50,
      deadLetter: { role: 'ops', overrideRole: 'ops-lead' },
    },
    note: { needsPlan: false },
  },
  planApproverRole: 'lead',
  planCaps: { '*': { tools: { issue_refund: { calls: 20, measure: 1_000_000 } }, maxExpiresInSeconds: 7 * 86_400 } },
};

const T0 = Date.UTC(2026, 11, 8, 9);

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
  const dir = await fsp.mkdtemp(join(tmpdir(), 'mcpack-ac-'));
  cleanups.push(() => fsp.rm(dir, { recursive: true, force: true }));
  return dir;
}

/** A token for `subject`, for `aud` (default: the approver API's own audience). */
function token(subject: string, aud: string = AUDIENCE_APPROVER): string {
  return issuer.mint({ sub: subject, oid: subject, client_id: `${subject}-app` }, { aud });
}

/** Wait (real time, bounded) for a condition the loopback traffic will make true. */
async function until(check: () => boolean | Promise<boolean>, what: string): Promise<void> {
  const end = Date.now() + 5_000;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

type Json = Record<string, unknown>;

interface WorldInput {
  /** The stub screen's policy (default: approve at once). */
  readonly policy?: ((card: ApprovalCard) => 'approve' | 'deny' | undefined) | 'later';
  /** The connector's approver token (default: BOB's, for the approver API). */
  readonly connectorToken?: string;
  readonly extra?: Partial<MCPackConfig>;
}

/**
 * The connector (from the example) on 127.0.0.1, then a deployment whose
 * hold-event webhook points at it and whose approver API listens on a socket
 * the connector's client already names.
 */
async function world(input: WorldInput = {}) {
  let t = T0;
  const dir = await tempDir();
  const socketPath = join(dir, 'approver.sock');
  const webhookKey = randomBytes(32);
  const stub = stubScreen(input.policy === 'later' ? undefined : (input.policy ?? (() => 'approve')));
  const connector = await startApprovalWebhookConnector({
    screen: stub.screen,
    webhookKeyRing: { active: { id: 'wh-1', key: webhookKey }, retired: [] },
    approver: { socketPath, token: input.connectorToken ?? token(BOB) },
    now: () => t,
  });
  cleanups.push(() => connector.close());

  const calls: Json[] = [];
  let hang = false;
  const tools: BuildToolDefinition[] = [
    {
      name: 'issue_refund',
      inputSchema: {
        type: 'object',
        properties: { invoice_id: { type: 'string', maxLength: 64 }, amount: { type: 'integer', minimum: 0 } },
        required: ['invoice_id', 'amount'],
      },
      handler: (args: Json) => {
        calls.push(args);
        return hang ? new Promise(() => undefined) : 'refunded';
      },
    },
    { name: 'note', inputSchema: { type: 'object', properties: { text: { type: 'string' } } }, handler: () => 'noted' },
  ];
  const memory = createTestMemoryStateStore({ clock: createGateClock({ wall: () => t }) });
  const keys: DeploymentKeysConfig = {
    request: { active: { id: 'req-1', key: randomBytes(32) } },
    requestState: { active: { id: 'rs-1', key: randomBytes(32) } },
    content: { active: { id: 'ct-1', key: randomBytes(32) } },
    webhook: { active: { id: 'wh-1', key: webhookKey } },
    principal: { active: { id: 'pr-1', key: randomBytes(32) } },
  };
  const assembled: Assembled = await startAssembled(
    assembleEnforcing(
      {
        roles: ROLES,
        rulebook: RULEBOOK,
        keys,
        identity: {
          issuers: [{ issuer: issuer.issuer, namespace: 'a', tenant: { claim: 'tid' }, person: { claim: 'oid' } }],
          resources: { mcp: AUDIENCE_MCP, approver: AUDIENCE_APPROVER },
          verifier,
        },
        roleMapping: (principal) => ROLE_OF[principal.subject],
        holdEvents: { webhooks: [{ url: connector.url, scope: { tenant: TENANT, roles: ['finance'] }, name: 'connector' }] },
        ...input.extra,
      },
      { ...createBuildBackend(tools), serverInfo: { name: 'approval-connector-test', version: '1.0.0' }, store: memory },
    ),
  );
  const surface = servingSurface(assembled);
  cleanups.push(() => surface.handle.destroy());
  const listener: MCPackApproverListener = await surface.createApproverListener({ socketPath });
  cleanups.push(() => listener.close());
  const signal = new AbortController().signal;
  const call = async (principal: Principal, tool: string, args: Json): Promise<Json> =>
    JSON.parse(textOf(await assembled.gate.callTool(principal, tool, args, signal))) as Json;
  const w = {
    assembled,
    surface,
    memory,
    connector,
    stub,
    calls,
    socketPath,
    webhookKey,
    now: () => t,
    advance: (ms: number) => void (t += ms),
    hang: () => void (hang = true),
    caller: () => assembled.runtime.authenticate('mcp', `Bearer ${token(ALICE, AUDIENCE_MCP)}`),
    /** A plan for ALICE and a refund held under it; the hold ID. */
    async held(invoice = 'inv-42', amount = 20_000): Promise<string> {
      const who = (await w.caller())!;
      const plan = await call(who, 'declare_intent', { goal: 'refund a customer', tools: ['issue_refund'] });
      expect(plan.status).toBe('approved');
      const reply = await call(who, 'issue_refund', { invoice_id: invoice, amount, plan_handle: plan.plan_handle });
      expect(reply.status).toBe('held');
      return reply.hold_id as string;
    },
    /** BOB's own view of a hold, straight from the API. */
    view: (holdId: string, as: string = BOB) => createApproverClient({ socketPath, token: token(as) }).getHold(holdId),
    /** Read the outbox now and wait until the connector has answered every delivery so far. */
    async deliver(): Promise<void> {
      await assembled.holdEventDelivery!.poll();
      await until(() => {
        const sub = assembled.gate.holdEventMetrics()!.subscribers[0]!;
        return sub.queued === 0 && !sub.delivering;
      }, 'the webhook delivery');
      await connector.receiver.idle();
      await assembled.gate.runsIdle();
    },
    /** The outbox's events for a hold, as the gate wrote them. */
    async outbox(holdId: string): Promise<HoldEvent[]> {
      const out: HoldEvent[] = [];
      for await (const [, entry] of memory.scan('outbox/')) {
        const event = entry.value as HoldEvent;
        if (event.holdId === holdId) out.push({ ...event, seq: entry.version });
      }
      return out;
    },
    /** A delivery as the gate would sign it (or with another key), at the gate's time. */
    signed(events: readonly HoldEvent[], options: { key?: Uint8Array; keyId?: string; missed?: number; timestamp?: number } = {}) {
      const body = Buffer.from(JSON.stringify({ events, missed: options.missed ?? 0 }), 'utf8');
      const timestamp = options.timestamp ?? Math.floor(t / 1000);
      return {
        body,
        headers: {
          'content-type': 'application/json',
          [HOLD_WEBHOOK_HEADERS.timestamp]: String(timestamp),
          [HOLD_WEBHOOK_HEADERS.keyId]: options.keyId ?? 'wh-1',
          [HOLD_WEBHOOK_HEADERS.signature]: holdWebhookSignature(options.key ?? webhookKey, timestamp, body),
        },
      };
    },
  };
  return w;
}

/** POST a body to a URL; the answer's status. */
function post(url: string, body: Buffer | string, headers: Record<string, string> = {}, method = 'POST'): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request(url, { method, headers, agent: false }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode!));
    });
    req.on('error', reject);
    req.end(body);
  });
}

// ─── AC-1, AC-2: the reference connector end to end ─────────────────────────────

describe('the reference webhook connector, end to end through a served deployment (AC-1, AC-2)', () => {
  it('AC-1: event -> view -> approve -> the gate runs the call once; later events update the screen and run nothing again', async () => {
    const w = await world();
    const holdId = await w.held();
    await w.deliver();

    // The screen got one card, built from the display fields only.
    expect(w.stub.cards).toHaveLength(1);
    const card = w.stub.cards[0]!;
    expect(card).toMatchObject({ holdId, title: 'issue_refund (call hold)', agentSays: 'refund a customer', selfApproval: false });
    expect(card.facts).toEqual(expect.arrayContaining(['target: inv-42', 'measure: 20000', 'effect: refund']));
    expect(card.request).toContain('inv-42');
    expect(card.requestedBy).toBe(`${ALICE} via ${ALICE}-app (${issuer.issuer})`);
    // Decided by BOB through the API, and run once, by the gate.
    expect(w.calls).toEqual([{ invoice_id: 'inv-42', amount: 20_000 }]);
    const view = (await w.view(holdId))!;
    expect(view).toMatchObject({ status: 'completed', decided: { decision: 'approve', approverRole: 'finance' } });

    // The decision and the run arrive as events: the screen is updated, nothing is presented or run again.
    await w.deliver();
    expect(w.stub.updates).toEqual([
      { holdId, type: 'hold.decided', status: 'executing' },
      { holdId, type: 'hold.completed', status: 'completed' },
    ]);
    expect(w.stub.cards).toHaveLength(1);
    expect(w.calls).toHaveLength(1);
    expect(w.assembled.gate.holdEventMetrics()!.subscribers[0]).toMatchObject({ name: 'connector', failures: 0, delivered: 3 });

    // A redelivery of the same events (a retry after a lost answer) changes nothing either.
    const again = w.signed(await w.outbox(holdId));
    expect(await post(w.connector.url, again.body, again.headers)).toBe(204);
    await w.connector.receiver.idle();
    expect(w.stub.cards).toHaveLength(1);
    expect(w.calls).toHaveLength(1);
  });

  it('AC-1: a person answering later: the card waits, the answer approves through the API, the call runs once; a second answer is refused', async () => {
    const w = await world({ policy: 'later' });
    const holdId = await w.held();
    await w.deliver();
    expect(w.stub.cards.map((c) => c.holdId)).toEqual([holdId]);
    expect(w.calls).toEqual([]);
    expect((await w.view(holdId))!.status).toBe('pending');

    await w.stub.answer(holdId, 'approve');
    await w.assembled.gate.runsIdle();
    expect(w.calls).toHaveLength(1);
    await expect(w.stub.answer(holdId, 'approve')).rejects.toThrow('No card is waiting for that hold.');
  });

  it('AC-2: the screen denies: the hold is denied through the API and the call never runs', async () => {
    const w = await world({ policy: () => 'deny' });
    const holdId = await w.held();
    await w.deliver();
    expect(w.stub.cards).toHaveLength(1);
    await w.deliver();
    expect(w.calls).toEqual([]);
    expect(await w.view(holdId)).toMatchObject({ status: 'denied', decided: { decision: 'deny', approverRole: 'finance' } });
    expect(w.stub.updates).toEqual([{ holdId, type: 'hold.decided', status: 'denied' }]);
  });
});

// ─── AC-3: forged webhooks ──────────────────────────────────────────────────────

describe('the clock alarm through a connector (D-18-51)', () => {
  it('a decision refused with clock_unavailable (503) fails the delivery so it is retried; the hold stays pending; the retry after the clock catches up approves it once', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      // The deployment's own example connector never answers ('later'): only this receiver decides.
      const w = await world({ policy: 'later' });
      const holdId = await w.held();
      const shown: string[] = [];
      const r = runApprovalConnector({
        connector: { present: async (view) => (shown.push(view.holdId), { decision: 'approve' }) },
        client: createApproverClient({ socketPath: w.socketPath, token: token(BOB) }),
        receiver: { keyRing: { active: { id: 'wh-1', key: w.webhookKey }, retired: [] }, now: w.now },
      });
      const created = await w.outbox(holdId);
      expect(created.map((e) => e.type)).toEqual(['hold.created']);

      // The system clock steps back 60 s: the decision is refused and the delivery answered 500.
      w.advance(-60_000);
      expect(await r.receive(w.signed(created))).toBe(500);
      expect((await w.view(holdId))!.status).toBe('pending');
      expect(w.calls).toEqual([]);
      expect(w.assembled.gate.clockMetrics()).toMatchObject({ alarms: 1, active: true, refusals: 1 });

      // The sender's retry, once the clock has caught up: presented again, approved, run once.
      w.advance(60_000);
      expect(await r.receive(w.signed(created))).toBe(204);
      await w.assembled.gate.runsIdle();
      expect(shown).toEqual([holdId, holdId]);
      expect(w.calls).toEqual([{ invoice_id: 'inv-42', amount: 20_000 }]);
      expect((await w.view(holdId))!.status).toBe('completed');
      expect(w.assembled.gate.clockMetrics()).toMatchObject({ alarms: 1, active: false, refusals: 1 });
    } finally {
      warn.mockRestore();
    }
  });
});

describe('a journal that can\'t take a decision, through a connector (D9; 19-09)', () => {
  it('the API\'s 503 journal_unavailable is the client\'s journal_unavailable refusal: the delivery fails so it is retried; the hold stays pending; the retry approves it once', async () => {
    const key = randomBytes(32);
    const view = {
      holdId: 'hold_1', kind: 'call', tool: 'issue_refund', status: 'pending', statementDigest: `sha384:${'a'.repeat(96)}`, plan: null, selfApproval: false,
    };
    // A stand-in approver API: the journal can't take a decision until `full` is cleared (19-FORMAT-DRAFT §11.2's answer).
    let full = true;
    const decisions: string[] = [];
    const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
      req.resume();
      res.setHeader('content-type', 'application/json');
      if (req.method === 'GET') return void res.writeHead(200).end(JSON.stringify(view));
      decisions.push(req.url!);
      if (full) return void res.writeHead(503).end('{"error":"journal_unavailable"}');
      return void res.writeHead(200).end(JSON.stringify({ ok: true, status: 'executing' }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    });
    const client = createApproverClient({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, token: 'approver-token', timeoutMs: 10_000 });

    // The client answers the refusal, not an http_error: for a decision and for a dead-letter action.
    const request = { decision: 'approve' as const, statementDigest: view.statementDigest as never };
    expect(await client.decide('hold_1', request)).toEqual({ ok: false, reason: 'journal_unavailable' });
    expect(await client.act('hold_1', { action: 'mark_done' } as never)).toEqual({ ok: false, reason: 'journal_unavailable' });

    let now = T0;
    const sign = (events: readonly HoldEvent[]) => {
      const body = Buffer.from(JSON.stringify({ events, missed: 0 }), 'utf8');
      const timestamp = Math.floor(now / 1000);
      return {
        body,
        headers: {
          [HOLD_WEBHOOK_HEADERS.timestamp]: String(timestamp),
          [HOLD_WEBHOOK_HEADERS.keyId]: 'wh-1',
          [HOLD_WEBHOOK_HEADERS.signature]: holdWebhookSignature(key, timestamp, body),
        },
      };
    };
    const shown: string[] = [];
    const r = runApprovalConnector({
      connector: { present: async (v) => (shown.push(v.holdId), { decision: 'approve' }) },
      client,
      receiver: { keyRing: { active: { id: 'wh-1', key }, retired: [] }, now: () => now },
    });
    const created: HoldEvent[] = [{ v: 0, eventId: 'evt_1', type: 'hold.created', holdId: 'hold_1', kind: 'call', status: 'pending', approverRole: 'finance', seq: 1, at: T0 }];

    // The journal can't take it: the delivery is answered 500, so the sender retries it.
    expect(await r.receive(sign(created))).toBe(500);
    // The retry, once the journal can: presented again, approved once.
    full = false;
    now += 1_000;
    expect(await r.receive(sign(created))).toBe(204);
    expect(shown).toEqual(['hold_1', 'hold_1']);
    expect(decisions.filter((url) => url.endsWith('/decision'))).toHaveLength(3);
    // Delivered again later: already processed, nothing presented or decided again.
    now += 1_000;
    expect(await r.receive(sign(created))).toBe(204);
    expect(shown).toHaveLength(2);
    expect(decisions.filter((url) => url.endsWith('/decision'))).toHaveLength(3);
  });
});

describe('a forged webhook is ignored (AC-3)', () => {
  it('AC-3: forged, altered, unsigned, replayed and stale deliveries naming a real pending hold are refused (401) and change nothing; the genuine one still works', async () => {
    const w = await world();
    const holdId = await w.held();
    const genuine = await w.outbox(holdId);
    expect(genuine.map((e) => e.type)).toEqual(['hold.created']);

    const attacker = randomBytes(32);
    const forged = w.signed(genuine, { key: attacker });
    const altered = w.signed(genuine);
    const alteredBody = Buffer.from(altered.body.toString('utf8').replace('"missed":0', '"missed":1'));
    const reserialised = w.signed(genuine);
    const spaced = Buffer.from(JSON.stringify(JSON.parse(reserialised.body.toString('utf8')), null, 1));
    const unknownKey = w.signed(genuine, { keyId: 'wh-2' });
    const stale = w.signed(genuine, { timestamp: Math.floor(w.now() / 1000) - 301 });
    const attempts: [string, Buffer, Record<string, string>][] = [
      ['signed with another key under the real key ID', forged.body, forged.headers],
      ['a body changed after signing', alteredBody, altered.headers],
      ['a body re-serialised (not the raw bytes)', spaced, reserialised.headers],
      ['an unknown key ID', unknownKey.body, unknownKey.headers],
      ['no signature headers', forged.body, { 'content-type': 'application/json' }],
      ['a timestamp more than 300 s old', stale.body, stale.headers],
    ];
    for (const [label, body, headers] of attempts) {
      expect(await post(w.connector.url, body, headers), label).toBe(401);
    }
    await w.connector.receiver.idle();
    expect(w.stub.cards).toEqual([]);
    expect(w.calls).toEqual([]);
    expect((await w.view(holdId))!.status).toBe('pending');

    // The genuine delivery is processed once; replaying it is refused.
    const real = w.signed(genuine);
    expect(await post(w.connector.url, real.body, real.headers)).toBe(204);
    await w.assembled.gate.runsIdle();
    expect(w.stub.cards).toHaveLength(1);
    expect(w.calls).toHaveLength(1);
    expect(await post(w.connector.url, real.body, real.headers)).toBe(401);
    expect(w.stub.cards).toHaveLength(1);
    expect(w.calls).toHaveLength(1);
  });

  it('AC-3: only POST is taken', async () => {
    const w = await world();
    expect(await post(w.connector.url, '', {}, 'GET')).toBe(405);
    expect(w.stub.cards).toEqual([]);
  });
});

// ─── AC-4: the connector's own token ───────────────────────────────────────────

describe('a connector cannot see or approve a hold without its own approver token (AC-4)', () => {
  it('AC-4: with the agent\'s MCP-audience token, the genuine event leads nowhere: the API refuses (401), the delivery fails (500) and is retried, not swallowed', async () => {
    const w = await world({ connectorToken: token(ALICE, AUDIENCE_MCP) });
    const holdId = await w.held();
    await w.assembled.holdEventDelivery!.poll();
    // The retry is processed again (its events were taken out of seen), so failures grow and nothing is acknowledged.
    await until(() => w.assembled.gate.holdEventMetrics()!.subscribers[0]!.failures >= 2, 'a retried delivery');
    expect(w.assembled.gate.holdEventMetrics()!.subscribers[0]).toMatchObject({ delivered: 0, ackedThroughSeq: 0 });
    expect(w.stub.cards).toEqual([]);
    expect(w.calls).toEqual([]);
    expect((await w.view(holdId))!.status).toBe('pending');
  });

  it('AC-4: with another role\'s approver token, the hold is invisible (404): nothing is presented or decided, and the delivery is acknowledged', async () => {
    const w = await world({ connectorToken: token(CAROL) });
    const holdId = await w.held();
    await w.deliver();
    expect(w.assembled.gate.holdEventMetrics()!.subscribers[0]).toMatchObject({ delivered: 1, failures: 0 });
    expect(w.stub.cards).toEqual([]);
    expect(w.calls).toEqual([]);
    expect((await w.view(holdId))!.status).toBe('pending');
  });

  it('AC-4: a decision needs the decider\'s own token: the agent\'s token and a forged one are refused (401), and no client exists without a token', async () => {
    const w = await world({ policy: 'later' });
    const holdId = await w.held();
    const digest = (await w.view(holdId))!.statementDigest;
    for (const bad of [token(ALICE, AUDIENCE_MCP), 'eyJhbGciOiJub25lIn0.e30.']) {
      const client = createApproverClient({ socketPath: w.socketPath, token: bad });
      const error = await client.decide(holdId, { decision: 'approve', statementDigest: digest }).then(
        () => undefined,
        (e: unknown) => e as ApproverClientError,
      );
      expect(error).toBeInstanceOf(ApproverClientError);
      expect(error).toMatchObject({ code: 'invalid_token', status: 401, message: 'MCPack: the approver API answered HTTP 401 (invalid_token).' });
      expect(error!.message).not.toContain(bad);
    }
    await w.assembled.gate.runsIdle();
    expect(w.calls).toEqual([]);
    expect((await w.view(holdId))!.status).toBe('pending');
    for (const missing of [undefined, '', 'has space', 'line\nbreak', 'x'.repeat(8_193), 42]) {
      expect(() => createApproverClient({ socketPath: w.socketPath, token: missing as string })).toThrow(
        'MCPack: the approver client token must be a bearer token (RFC 6750 characters, at most 8192).',
      );
    }
  });
});

// ─── The receiver rules (18-14) ────────────────────────────────────────────────

/** A fake client over canned views: what the helper asks, and what it decides. */
function fakeClient(views: Map<string, HoldView>, opts: { decideAnswer?: () => unknown } = {}) {
  const decided: { holdId: string; request: unknown }[] = [];
  const listed: unknown[] = [];
  const client: ApproverClient = {
    listHolds: async (filter) => {
      listed.push(filter);
      const all = [...views.values()].filter((v) => v.status === 'pending');
      const start = filter?.cursor === undefined ? 0 : Number(filter.cursor);
      const page = all.slice(start, start + 2);
      return start + 2 < all.length ? { holds: page, next: String(start + 2) } : { holds: page };
    },
    getHold: async (holdId) => views.get(holdId),
    decide: async (holdId, req) => {
      decided.push({ holdId, request: req });
      return (opts.decideAnswer?.() ?? { ok: true, status: 'executing' }) as never;
    },
    listDeadLetters: async () => ({ items: [] }),
    getDeadLetter: async () => undefined,
    act: async () => ({ ok: false, reason: 'not_found' }),
  };
  return { client, decided, listed };
}

const viewOf = (holdId: string, status: HoldView['status'] = 'pending'): HoldView =>
  ({ holdId, kind: 'call', tool: 'issue_refund', status, statementDigest: `sha384:${'a'.repeat(96)}`, plan: null, selfApproval: false }) as HoldView;

const eventOf = (holdId: string, n: number, type: HoldEvent['type'] = 'hold.created'): HoldEvent => ({
  v: 0,
  eventId: `evt_${holdId}_${n}`,
  type,
  holdId,
  kind: 'call',
  status: type === 'hold.created' ? 'pending' : 'executing',
  approverRole: 'finance',
  seq: n,
  at: T0,
});

describe('createApproverClient passes a value it doesn\'t know through unchanged (the lists are open)', () => {
  it('a decision\'s and an action\'s reason, a refusal, a view\'s refusal and a dead letter\'s errorClass', async () => {
    const bodies: Record<string, unknown> = {
      'GET /v0/holds/hold_1': { holdId: 'hold_1', status: 'refused', refusal: 'newer_refusal' },
      'GET /v0/dead-letters/hold_1': { holdId: 'hold_1', executions: [{ errorClass: 'newer_class' }] },
      'POST /v0/holds/hold_1/decision': { ok: true, status: 'refused', refusal: 'newer_refusal' },
      'POST /v0/dead-letters/hold_1/action': { ok: false, reason: 'newer_reason' },
    };
    const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
      req.resume();
      const body = bodies[`${req.method} ${req.url}`];
      res.writeHead(body === undefined ? 404 : 200, { 'content-type': 'application/json' }).end(JSON.stringify(body ?? {}));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise((resolve) => (server.closeAllConnections(), server.close(resolve))));
    const client = createApproverClient({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, token: 'approver-token', timeoutMs: 10_000 });
    expect(await client.getHold('hold_1')).toMatchObject({ refusal: 'newer_refusal' });
    expect(await client.getDeadLetter('hold_1')).toMatchObject({ executions: [{ errorClass: 'newer_class' }] });
    expect(await client.decide('hold_1', { decision: 'approve', statementDigest: 'sha384:x' as never })).toMatchObject({ refusal: 'newer_refusal' });
    expect(await client.act('hold_1', { action: 'redispatch' } as never)).toEqual({ ok: false, reason: 'newer_reason' });
  });
});

describe('the connector\'s receiver: one seen map, raw bytes, 2xx for accepted deliveries, and seen cleared on a processing error', () => {
  const KEY = randomBytes(32);
  const RING: KeyRing = { active: { id: 'wh-1', key: KEY }, retired: [] };
  let clock = T0;
  const sign = (events: readonly HoldEvent[], missed = 0, timestamp = Math.floor(clock / 1000)) => {
    const body = Buffer.from(JSON.stringify({ events, missed }), 'utf8');
    return {
      body,
      headers: {
        [HOLD_WEBHOOK_HEADERS.timestamp]: String(timestamp),
        [HOLD_WEBHOOK_HEADERS.keyId]: 'wh-1',
        [HOLD_WEBHOOK_HEADERS.signature]: holdWebhookSignature(KEY, timestamp, body),
      },
    };
  };
  const run = (connector: ApprovalConnector, client: ApproverClient, extra: Record<string, unknown> = {}) =>
    runApprovalConnector({ connector, client, receiver: { keyRing: RING, now: () => clock, ...extra } });

  it('a refusal this version doesn\'t know fails the delivery, so the hold is read and presented again (not read as refused for good)', async () => {
    const views = new Map([['hold_1', viewOf('hold_1')]]);
    const answers: unknown[] = [{ ok: false, reason: 'newer_reason' }, { ok: false, reason: 'constructor' }, { ok: true, status: 'executing' }];
    const { client, decided } = fakeClient(views, { decideAnswer: () => answers.shift() });
    const shown: string[] = [];
    const r = run({ present: async (view) => (shown.push(view.holdId), { decision: 'approve' }) }, client);
    // The sender's retries: the same events, each signed at a later time.
    const retry = () => {
      clock += 1_000;
      return r.receive(sign([eventOf('hold_1', 1)]));
    };
    expect(await retry()).toBe(500);
    expect(await retry()).toBe(500);
    expect(await retry()).toBe(204);
    expect(shown).toEqual(['hold_1', 'hold_1', 'hold_1']);
    expect(decided).toHaveLength(3);
  });

  it('a refusal known to be final is answered 204 and not retried', async () => {
    const views = new Map([['hold_1', viewOf('hold_1')]]);
    const { client } = fakeClient(views, { decideAnswer: () => ({ ok: false, reason: 'already_decided' }) });
    const r = run({ present: async () => ({ decision: 'approve' }) }, client);
    expect(await r.receive(sign([eventOf('hold_1', 1)]))).toBe(204);
  });

  it('a retry carrying events already processed is answered 204 and processes nothing again', async () => {
    const views = new Map([['hold_1', viewOf('hold_1')]]);
    const { client, decided } = fakeClient(views);
    const shown: string[] = [];
    const r = run({ present: async (view) => (shown.push(view.holdId), { decision: 'approve' }) }, client);
    expect(await r.receive(sign([eventOf('hold_1', 1)]))).toBe(204);
    clock += 1_000;
    // A retry: new timestamp, same events.
    expect(await r.receive(sign([eventOf('hold_1', 1)]))).toBe(204);
    expect(shown).toEqual(['hold_1']);
    expect(decided).toEqual([{ holdId: 'hold_1', request: { decision: 'approve', statementDigest: viewOf('hold_1').statementDigest } }]);
  });

  it('a processing error deletes the delivery\'s event IDs from seen before the 500, so the retry is processed in full', async () => {
    const views = new Map([['hold_1', viewOf('hold_1')], ['hold_2', viewOf('hold_2')]]);
    let fail = true;
    const { client, decided } = fakeClient(views);
    const shown: string[] = [];
    const r = run(
      {
        present: async (view) => {
          shown.push(view.holdId);
          if (view.holdId === 'hold_2' && fail) throw new Error('screen down');
          return { decision: 'deny', attestation: 'c2lnbmVk' };
        },
      },
      client,
    );
    const events = [eventOf('hold_1', 1), eventOf('hold_2', 2)];
    expect(await r.receive(sign(events))).toBe(500);
    fail = false;
    clock += 1_000;
    expect(await r.receive(sign(events))).toBe(204);
    // hold_1 was presented once (remembered); hold_2 again, now successfully.
    expect(shown).toEqual(['hold_1', 'hold_2', 'hold_2']);
    expect(decided.map((d) => [d.holdId, (d.request as { attestation?: string }).attestation])).toEqual([
      ['hold_1', 'c2lnbmVk'],
      ['hold_2', 'c2lnbmVk'],
    ]);
  });

  it('one hold that fails doesn\'t stop the others, and the retry processes only what failed; a delivery without failures is unchanged', async () => {
    const ids = ['hold_1', 'hold_2', 'hold_3'];
    const views = new Map(ids.map((id) => [id, viewOf(id)] as const));
    const answers: unknown[] = [{ ok: false, reason: 'newer_reason' }, { ok: false, reason: 'engine_unavailable' }];
    const { client, decided } = fakeClient(views, { decideAnswer: () => answers.shift() ?? { ok: true, status: 'executing' } });
    const shown: string[] = [];
    const noted: string[] = [];
    let screenDown = true;
    const r = run(
      {
        present: async (view) => (shown.push(view.holdId), { decision: 'approve' }),
        onEvent: (e) => {
          noted.push(e.eventId);
          if (e.holdId === 'hold_y' && screenDown) throw new Error('screen down');
        },
      },
      client,
    );
    const events = [
      ...ids.map((id, i) => eventOf(id, i + 1)),
      eventOf('hold_x', 4, 'hold.decided'),
      eventOf('hold_y', 5, 'hold.expired'),
    ];
    expect(await r.receive(sign(events))).toBe(500);
    expect(shown).toEqual(ids);
    expect(noted).toEqual(['evt_hold_x_4', 'evt_hold_y_5']);
    screenDown = false;
    clock += 1_000;
    expect(await r.receive(sign(events))).toBe(204);
    // Only the two holds that failed (hold_1 and hold_2) and the one event that did are processed again.
    expect(shown).toEqual([...ids, 'hold_1', 'hold_2']);
    expect(noted).toEqual(['evt_hold_x_4', 'evt_hold_y_5', 'evt_hold_y_5']);
    expect(decided.map((d) => d.holdId)).toEqual(['hold_1', 'hold_2', 'hold_3', 'hold_1', 'hold_2']);
    // No failures: each event once, 204.
    expect(await r.receive(sign([eventOf('hold_z', 6, 'hold.decided')]))).toBe(204);
    expect(noted.filter((id) => id === 'evt_hold_z_6')).toHaveLength(1);
  });

  it('missed still resynchronises when an event failed, one hold that fails there doesn\'t stop the others, and a failed list is retried', async () => {
    const views = new Map(['hold_1', 'hold_2', 'hold_3', 'hold_4'].map((id) => [id, viewOf(id)] as const));
    const { client } = fakeClient(views);
    const list = client.listHolds;
    let listDown = false;
    client.listHolds = async (filter) => {
      if (listDown) throw new Error('unreachable');
      return list(filter);
    };
    const bad = new Set(['hold_1', 'hold_2']);
    const shown: string[] = [];
    const r = run(
      {
        present: async (view) => {
          shown.push(view.holdId);
          if (bad.has(view.holdId)) throw new Error('screen down');
          return undefined;
        },
      },
      client,
    );
    const events = [eventOf('hold_1', 1)];
    expect(await r.receive(sign(events, 3))).toBe(500);
    // hold_1 failed as an event and is not tried twice; hold_2 failed in the list, and the rest were still presented.
    expect(shown).toEqual(['hold_1', 'hold_2', 'hold_3', 'hold_4']);
    bad.clear();
    listDown = true;
    clock += 1_000;
    expect(await r.receive(sign(events, 3))).toBe(500);
    expect(shown.slice(4)).toEqual(['hold_1']);
    listDown = false;
    clock += 1_000;
    expect(await r.receive(sign(events, 3))).toBe(204);
    expect(shown.slice(5)).toEqual(['hold_2']);
  });

  it('a failure in the list alone answers 500', async () => {
    const { client } = fakeClient(new Map([['hold_1', viewOf('hold_1')]]));
    const r = run({ present: async () => Promise.reject(new Error('screen down')) }, client);
    expect(await r.receive(sign([], 1))).toBe(500);
  });

  for (const firstFails of [true, false]) {
    it(`events another delivery is still handling are not acknowledged, and nothing is shown twice (the first ${firstFails ? 'fails' : 'succeeds'})`, async () => {
      const { client } = fakeClient(new Map(['hold_1', 'hold_2'].map((id) => [id, viewOf(id)] as const)));
      const shown: string[] = [];
      let release!: () => void;
      const hung = new Promise<void>((resolve, reject) => {
        release = () => (firstFails ? reject(new Error('screen down')) : resolve());
      });
      let hang = true;
      const r = run(
        {
          present: async (view) => {
            shown.push(view.holdId);
            if (hang) await hung;
            return undefined;
          },
        },
        client,
      );
      const events = [eventOf('hold_1', 1)];
      const first = r.receive(sign(events));
      await vi.waitFor(() => expect(shown).toEqual(['hold_1']));
      hang = false;
      // The sender gave up and retries, with one new event, while the first delivery is still running.
      clock += 1_000;
      expect(await r.receive(sign([...events, eventOf('hold_2', 2)]))).toBe(500);
      expect(shown).toEqual(['hold_1', 'hold_2']);
      release();
      expect(await first).toBe(firstFails ? 500 : 204);
      clock += 1_000;
      expect(await r.receive(sign([...events, eventOf('hold_2', 2)]))).toBe(204);
      expect(shown).toEqual(firstFails ? ['hold_1', 'hold_2', 'hold_1'] : ['hold_1', 'hold_2']);
    });
  }

  it('a retryable refusal (the gate can\'t answer yet) fails the delivery so it is retried; a final refusal does not; a bad decision fails it', async () => {
    const views = new Map([['hold_1', viewOf('hold_1')], ['hold_2', viewOf('hold_2')], ['hold_3', viewOf('hold_3')]]);
    const answers: unknown[] = [{ ok: false, reason: 'caller_check_unavailable' }, { ok: true, status: 'executing' }, { ok: false, reason: 'already_decided' }];
    const { client, decided } = fakeClient(views, { decideAnswer: () => answers.shift() });
    const bad = new Set(['hold_3']);
    const r = run({ present: async (view) => (bad.has(view.holdId) ? ({ decision: 'maybe' } as never) : { decision: 'approve' }) }, client);
    expect(await r.receive(sign([eventOf('hold_1', 1)]))).toBe(500);
    clock += 1_000;
    expect(await r.receive(sign([eventOf('hold_1', 1)]))).toBe(204);
    expect(await r.receive(sign([eventOf('hold_2', 2)]))).toBe(204);
    expect(await r.receive(sign([eventOf('hold_3', 3)]))).toBe(500);
    expect(decided.map((d) => d.holdId)).toEqual(['hold_1', 'hold_1', 'hold_2']);
  });

  it('a hold unknown to this approver, or no longer pending, is skipped; other events go to onEvent; a connector without onEvent ignores them', async () => {
    const views = new Map([['hold_done', viewOf('hold_done', 'completed')]]);
    const { client } = fakeClient(views);
    const shown: string[] = [];
    const seenEvents: string[] = [];
    const r = run({ present: async (view) => (shown.push(view.holdId), undefined), onEvent: (e) => void seenEvents.push(`${e.type} ${e.holdId}`) }, client);
    expect(await r.receive(sign([eventOf('hold_gone', 1), eventOf('hold_done', 2), eventOf('hold_done', 3, 'hold.decided')]))).toBe(204);
    expect(shown).toEqual([]);
    expect(seenEvents).toEqual(['hold.decided hold_done']);
    const bare = run({ present: async () => undefined }, client);
    expect(await bare.receive(sign([eventOf('hold_x', 9, 'hold.expired')]))).toBe(204);
  });

  it('a delivery reporting missed events makes the helper list the pending holds, page by page, and present those it has not (TM-66)', async () => {
    const views = new Map(['hold_1', 'hold_2', 'hold_3', 'hold_4', 'hold_5'].map((id) => [id, viewOf(id)] as const));
    views.set('hold_6', viewOf('hold_6', 'denied'));
    const { client, listed } = fakeClient(views);
    const shown: [string, boolean][] = [];
    const r = run({ present: async (view, ctx: ApprovalConnectorContext) => (shown.push([view.holdId, ctx.event !== undefined]), undefined) }, client);
    expect(await r.receive(sign([eventOf('hold_1', 1)], 4))).toBe(204);
    expect(shown).toEqual([['hold_1', true], ['hold_2', false], ['hold_3', false], ['hold_4', false], ['hold_5', false]]);
    expect(listed).toEqual([{ status: 'pending', limit: 100 }, { status: 'pending', limit: 100, cursor: '2' }, { status: 'pending', limit: 100, cursor: '4' }]);
  });

  it('remembers at most 10,000 presented holds, forgetting the oldest first', async () => {
    const ids = Array.from({ length: 10_001 }, (_, i) => `hold_${i}`);
    const views = new Map(ids.map((id) => [id, viewOf(id)] as const));
    const { client } = fakeClient(views);
    let shown = 0;
    const r = run({ present: async () => void (shown += 1) }, client);
    expect(await r.receive(sign(ids.map((id, i) => eventOf(id, i + 1))))).toBe(204);
    expect(shown).toBe(10_001);
    clock += 1_000;
    // The oldest was forgotten: a later event for it presents it again; the newest is still remembered.
    expect(await r.receive(sign([{ ...eventOf('hold_0', 1), eventId: 'evt_new_0' }, { ...eventOf('hold_10000', 2), eventId: 'evt_new_1' }]))).toBe(204);
    expect(shown).toBe(10_002);
  });

  it('a body over the limit is 413 before it is read; a request that ends before its body is dropped; idle() waits for deliveries being processed', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { client } = fakeClient(new Map([['hold_1', viewOf('hold_1')]]));
    const r = run({ present: async () => (await gate, undefined) }, client, { maxBodyBytes: 64 });
    const server: Server = createServer(r.listener);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    });
    const { port } = server.address() as AddressInfo;
    expect(await post(`http://127.0.0.1:${port}/`, Buffer.alloc(65, 0x20), { 'content-type': 'application/json' })).toBe(413);
    // A declared body that never arrives in full.
    await new Promise<void>((resolve) => {
      const req = request({ host: '127.0.0.1', port, method: 'POST', headers: { 'content-length': '50' }, agent: false });
      req.on('error', () => resolve());
      req.write('{"events":');
      setTimeout(() => {
        req.destroy();
        resolve();
      }, 20);
    });
    const pending = r.receive(sign([eventOf('hold_1', 1)]));
    let idle = false;
    const waiting = r.idle().then(() => (idle = true));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(idle).toBe(false);
    release();
    expect(await pending).toBe(204);
    await waiting;
    expect(idle).toBe(true);
  });

  it('anything unforeseen while answering drops the connection: here, a receiver clock that fails after startup', async () => {
    const { client } = fakeClient(new Map());
    let reads = 0;
    const r = run({ present: async () => undefined }, client, {
      now: () => {
        reads += 1;
        if (reads > 1) throw new Error('clock gone');
        return clock;
      },
    });
    const server: Server = createServer(r.listener);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    });
    const { port } = server.address() as AddressInfo;
    const delivery = sign([eventOf('hold_1', 1)]);
    await expect(post(`http://127.0.0.1:${port}/`, delivery.body, delivery.headers)).rejects.toThrow();
  });

  it('is refused at startup without a connector, a client or a good receiver ring', () => {
    const { client } = fakeClient(new Map());
    const present = async () => undefined;
    expect(() => runApprovalConnector(undefined as never)).toThrow('MCPack: runApprovalConnector needs a connector with a present(view, ctx) function');
    expect(() => runApprovalConnector({ connector: { present, onEvent: 'x' } as never, client, receiver: { keyRing: RING } })).toThrow(
      'MCPack: runApprovalConnector needs a connector with a present(view, ctx) function',
    );
    expect(() => runApprovalConnector({ connector: { present }, client: {} as never, receiver: { keyRing: RING } })).toThrow(
      'MCPack: runApprovalConnector needs an approver client (createApproverClient).',
    );
    expect(() => runApprovalConnector({ connector: { present }, client, receiver: undefined as never })).toThrow(
      'MCPack: runApprovalConnector needs receiver options { keyRing }.',
    );
    expect(() => runApprovalConnector({ connector: { present }, client, receiver: { keyRing: RING, maxBodyBytes: 0 } })).toThrow(
      'MCPack: the connector receiver maxBodyBytes must be a positive integer.',
    );
    expect(() => runApprovalConnector({ connector: { present }, client, receiver: { keyRing: { active: { id: 'wh-1', key: new Uint8Array(3) }, retired: [] } } })).toThrow(
      'MCPack: keyRing.active (key ID "wh-1") must be 32 key bytes.',
    );
    expect(() => runApprovalConnector({ connector: { present }, client, receiver: { keyRing: RING, toleranceSeconds: -1 } })).toThrow(
      'MCPack: toleranceSeconds must be a positive number of seconds.',
    );
    // A missing delivery is refused, not thrown.
    return expect(runApprovalConnector({ connector: { present }, client, receiver: { keyRing: RING } }).receive(undefined as never)).resolves.toBe(401);
  });
});

// ─── The approver client ────────────────────────────────────────────────────────

describe('createApproverClient: the approver API v0 over the socket or loopback TCP', () => {
  it('lists, reads and decides holds, and lists, reads and acts on dead letters, as the token\'s principal', async () => {
    const w = await world({ policy: 'later' });
    const bob = createApproverClient({ socketPath: w.socketPath, token: async () => token(BOB) });
    const holdId = await w.held('inv-1');
    const pending = await bob.listHolds({ status: 'pending', limit: 1 });
    expect(pending.holds.map((h) => h.holdId)).toEqual([holdId]);
    expect(pending.next).toBeUndefined();
    const second = await w.held('inv-2');
    const page1 = await bob.listHolds({ limit: 1 });
    const page2 = await bob.listHolds({ limit: 1, cursor: page1.next! });
    expect([...page1.holds, ...page2.holds].map((h) => h.holdId).sort()).toEqual([holdId, second].sort());
    expect(await bob.getHold('hold_unknown')).toBeUndefined();
    const view = (await bob.getHold(holdId))!;
    // Extra keys are not sent (the API would refuse them).
    expect(await bob.decide(holdId, { decision: 'deny', statementDigest: view.statementDigest, note: 'x' } as never)).toEqual({ ok: true, status: 'denied' });
    expect(await bob.decide(holdId, { decision: 'approve', statementDigest: view.statementDigest })).toEqual({ ok: false, reason: 'already_decided' });
    expect(await bob.decide(second, { decision: 'approve', statementDigest: view.statementDigest, attestation: 'not base64url!' })).toEqual({
      ok: false,
      reason: 'attestation_invalid',
    });
    await expect(bob.decide(second, null as never)).rejects.toMatchObject({ code: 'invalid_request', status: 400 });
    await expect(bob.getHold('../x')).rejects.toThrow('MCPack: a hold ID is 1 to 128 characters of [A-Za-z0-9_-].');

    // A dead letter: ERIN (ops) lists, reads and settles it.
    w.hang();
    const stuck = await w.held('inv-3');
    const stuckView = (await bob.getHold(stuck))!;
    expect(await bob.decide(stuck, { decision: 'approve', statementDigest: stuckView.statementDigest })).toEqual({ ok: true, status: 'executing' });
    await w.assembled.gate.runsIdle();
    const erin = createApproverClient({ socketPath: w.socketPath, token: token(ERIN) });
    const letters = await erin.listDeadLetters({ limit: 10 });
    expect(letters.items.map((i) => i.holdId)).toEqual([stuck]);
    const letter = (await erin.getDeadLetter(stuck))!;
    expect(await erin.getDeadLetter('hold_unknown')).toBeUndefined();
    expect(await bob.listDeadLetters()).toEqual({ items: [] });
    const action = { action: 'settle_done' as const, executionId: letter.executions[0]!.id, statementDigest: letter.statementDigest, resultRef: 'upstream-1' };
    expect(await erin.act(stuck, action)).toMatchObject({ ok: true, status: 'completed' });
    // Settling again with the same action is idempotent; an unknown hold is a refusal (404), returned as the API's answer.
    expect(await erin.act(stuck, action)).toMatchObject({ ok: true, status: 'completed' });
    expect(await erin.act('hold_unknown', action)).toEqual({ ok: false, reason: 'not_found' });
  });

  it('over loopback TCP by URL, with the API\'s fixed error codes for anything that is not the route\'s answer', async () => {
    const w = await world({ policy: 'later' });
    const tcp = await w.surface.createApproverListener({ tcp: {} });
    cleanups.push(() => tcp.close());
    const { port } = tcp.address as { port: number };
    const holdId = await w.held();
    const bob = createApproverClient({ url: `http://127.0.0.1:${port}/`, token: token(BOB) });
    expect((await bob.listHolds()).holds.map((h) => h.holdId)).toEqual([holdId]);
    // A base path the listener doesn't serve: its fixed 404.
    const based = createApproverClient({ url: new URL(`http://localhost:${port}/approver`), token: token(BOB) });
    await expect(based.listHolds()).rejects.toMatchObject({ code: 'not_found', status: 404 });
    await expect(based.getHold(holdId)).resolves.toBeUndefined();
    await expect(based.decide(holdId, { decision: 'approve', statementDigest: 'sha384:x' as never })).rejects.toMatchObject({ code: 'not_found', status: 404 });
    // A malformed list query: 400.
    await expect(bob.listHolds({ status: 'nope' as never })).rejects.toMatchObject({ code: 'invalid_request', status: 400 });
    await expect(bob.listDeadLetters({ limit: 101 })).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(bob.getDeadLetter(holdId)).resolves.toBeUndefined();
  });

  it('answers that are not the route\'s JSON, too large or too slow, failed connections and https to a plain server are errors that repeat nothing', async () => {
    let mode = 'ok';
    const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
      req.resume();
      if (mode === 'slow') return;
      if (mode === 'html') return void res.writeHead(200, { 'content-type': 'text/html' }).end('<p>secret-body</p>');
      if (mode === 'teapot') return void res.writeHead(418).end(JSON.stringify({ error: 'secret-body' }));
      if (mode === 'shape') return void res.writeHead(200).end(JSON.stringify({ holds: 'secret-body', items: [], next: 5 }));
      if (mode === 'array') return void res.writeHead(200).end('[]');
      if (mode === 'post') return void res.writeHead(200).end(JSON.stringify({ ok: 'yes' }));
      if (mode === 'huge') {
        // 17 MiB, 1 MiB at a time with a pause between chunks, as a slow runner streams it: the
        // client's 16 MiB limit must decide, whatever the machine's speed, never its timeout.
        res.writeHead(200);
        const chunk = Buffer.alloc(1024 * 1024, 0x20);
        let sent = 0;
        const next = (): void => {
          if (res.destroyed) return;
          if (sent === 17) return void res.end();
          sent += 1;
          res.write(chunk);
          setTimeout(next, 10);
        };
        return next();
      }
      if (mode === 'cut') {
        // Dropped once the partial body is flushed: no timer to race.
        res.writeHead(200, { 'content-length': '100' });
        return void res.write('{"holds":', () => res.destroy());
      }
      res.writeHead(200).end(JSON.stringify({ holds: [], items: [] }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    });
    const { port } = server.address() as AddressInfo;
    const secretToken = 'secret-token-value';
    // A generous timeout for every case but the timeout's own, so on a slow machine no other case can time out
    // first; only `slow` (a server that never answers) uses the short one, and nothing else can end it.
    const client = createApproverClient({ url: `http://127.0.0.1:${port}`, token: secretToken, timeoutMs: 10_000 });
    const slowClient = createApproverClient({ url: `http://127.0.0.1:${port}`, token: secretToken, timeoutMs: 50 });
    const failure = async (fn: () => Promise<unknown>) => fn().then(() => undefined, (e: unknown) => e as ApproverClientError);
    expect(await client.listHolds()).toEqual({ holds: [], items: [] });
    const cases: [string, () => Promise<unknown>, Partial<ApproverClientError>][] = [
      ['html', () => client.listHolds(), { code: 'bad_response', status: 200, message: 'MCPack: the approver API answered HTTP 200 without JSON.' }],
      ['teapot', () => client.getHold('hold_1'), { code: 'http_error', status: 418, message: 'MCPack: the approver API answered HTTP 418 (http_error).' }],
      ['shape', () => client.listHolds(), { code: 'bad_response', message: 'MCPack: the approver API answered HTTP 200 with an unexpected body.' }],
      ['shape', () => client.listDeadLetters(), { code: 'bad_response' }],
      ['array', () => client.getDeadLetter('hold_1'), { code: 'bad_response' }],
      ['post', () => client.act('hold_1', {} as never), { code: 'http_error', status: 200 }],
      ['huge', () => client.listHolds(), { code: 'bad_response', message: 'MCPack: the approver API answer is too large.' }],
      ['cut', () => client.listHolds(), { code: 'network' }],
      ['slow', () => slowClient.listHolds(), { code: 'timeout', message: 'MCPack: the approver API did not answer within 50 ms.' }],
    ];
    for (const [m, fn, expected] of cases) {
      mode = m;
      const error = await failure(fn);
      expect(error, m).toBeInstanceOf(ApproverClientError);
      expect(error, m).toMatchObject(expected);
      expect(error!.message, m).not.toMatch(/secret|127\.0\.0\.1/);
    }
    // https to a plain-HTTP server: the TLS handshake fails; nothing is sent in clear.
    mode = 'ok';
    const tls = createApproverClient({ url: `https://127.0.0.1:${port}`, token: secretToken });
    expect(await failure(() => tls.listHolds())).toMatchObject({ code: 'network', message: expect.stringMatching(/^MCPack: the approver API could not be reached \(/) });
    // Nothing listening.
    const closed = await new Promise<number>((resolve) => {
      const probe = createNetServer().listen(0, '127.0.0.1', () => {
        const free = (probe.address() as AddressInfo).port;
        probe.close(() => resolve(free));
      });
    });
    const nowhere = createApproverClient({ url: `http://127.0.0.1:${closed}`, token: secretToken });
    expect(await failure(() => nowhere.listHolds())).toMatchObject({ code: 'network', message: 'MCPack: the approver API could not be reached (ECONNREFUSED).' });
  });

  it('20-RV-4: a timeoutMs past what a timer can keep (2^31 − 1 ms) doesn\'t time a request out at once', async () => {
    const server: Server = createServer((req, res) => {
      req.resume();
      setTimeout(() => res.writeHead(200).end(JSON.stringify({ holds: [], items: [] })), 50);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    });
    const { port } = server.address() as AddressInfo;
    const client = createApproverClient({ url: `http://127.0.0.1:${port}`, token: 'approver-token', timeoutMs: 2 ** 31 });
    expect(await client.listHolds()).toEqual({ holds: [], items: [] });
  });

  it('a token function is asked before each request; one that fails or gives no bearer token sends nothing', async () => {
    let requests = 0;
    const server: Server = createServer((req, res) => {
      requests += 1;
      res.writeHead(200).end(JSON.stringify({ holds: [] }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    });
    const { port } = server.address() as AddressInfo;
    const given: unknown[] = ['tok-1', 'tok-2', 'bad token', new Error('secret-provider-text')];
    let asked = 0;
    const client = createApproverClient({
      url: `http://127.0.0.1:${port}`,
      token: () => {
        asked += 1;
        const next = given.shift();
        if (next instanceof Error) throw next;
        return next as string;
      },
    });
    await client.listHolds();
    await client.listHolds();
    for (let i = 0; i < 2; i += 1) {
      const error = await client.listHolds().then(() => undefined, (e: unknown) => e as ApproverClientError);
      expect(error).toMatchObject({ code: 'token_unavailable', message: "MCPack: the approver client's token function failed or gave no bearer token." });
    }
    expect([asked, requests]).toEqual([4, 2]);
  });

  it('checks the socket before any token is sent: a socket of this user, not a symlink, in a 0700 directory of this user', async () => {
    let requests = 0;
    const live = async (dir: string): Promise<string> => {
      const path = join(dir, 'api.sock');
      const server = createServer((req, res) => {
        requests += 1;
        res.writeHead(200).end(JSON.stringify({ holds: [] }));
      });
      await new Promise<void>((resolve) => server.listen(path, resolve));
      cleanups.push(async () => {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
      });
      return path;
    };
    const uid = process.getuid!();
    const good = await live(await tempDir());
    expect(await createApproverClient({ socketPath: good, token: 'tok' }).listHolds()).toEqual({ holds: [] });
    expect(requests).toBe(1);

    const open = await tempDir();
    await fsp.chmod(open, 0o755);
    const openSocket = await live(open);
    const linkDir = await tempDir();
    const link = join(linkDir, 'link.sock');
    await fsp.symlink(good, link);
    const dirLinkParent = await tempDir();
    const dirLink = join(dirLinkParent, 'run');
    await fsp.symlink(dirname(good), dirLink);
    const file = join(await tempDir(), 'plain');
    await fsp.writeFile(file, 'x');
    const cases: [string, number | undefined, string][] = [
      [openSocket, uid, 'MCPack: the approver socket directory has mode 755; it must be 700; no token was sent.'],
      [link, uid, 'MCPack: the approver socket is not a socket (a symlink or another kind of file); no token was sent.'],
      [join(dirLink, 'api.sock'), uid, 'MCPack: the approver socket directory is not a directory (it may be a symlink); no token was sent.'],
      [file, uid, 'MCPack: the approver socket is not a socket (a symlink or another kind of file); no token was sent.'],
      // A path that can't be checked for another reason than not being there (a file in the way): still unsafe.
      [join(file, 'api.sock'), uid, 'MCPack: the approver socket could not be checked (ENOTDIR); no token was sent.'],
      [good, uid + 1, 'MCPack: the approver socket or its directory is owned by another user; no token was sent.'],
    ];
    for (const [path, as, message] of cases) {
      const client = createApproverClient({ socketPath: path, token: 'secret-token' }, { platform: 'linux', uid: as });
      const error = await client.listHolds().then(() => undefined, (e: unknown) => e as ApproverClientError);
      expect(error, path).toMatchObject({ code: 'unsafe_socket', message });
    }
    expect(requests).toBe(1);
  });

  it('B-20-13: a socket that doesn\'t exist (yet) is network, with one fixed message and nothing sent, in every socket mode', async () => {
    const dir = await tempDir();
    const missing = [join(dir, 'missing.sock'), join(dir, 'no-such-dir', 'missing.sock')];
    for (const path of missing) {
      const client = createApproverClient({ socketPath: path, token: 'secret-token' });
      const error = await client.listHolds().then(() => undefined, (e: unknown) => e as ApproverClientError);
      expect(error, path).toBeInstanceOf(ApproverClientError);
      expect(error, path).toMatchObject({ code: 'network', status: undefined, message: 'MCPack: no approver listener is listening at this socket yet; no token was sent.' });
      expect(error!.message).not.toMatch(/secret|missing|mcpack-ac-/);
    }
  });

  it('refuses bad options at creation, never repeating a URL or a token', () => {
    const secret = 'secret-token';
    const bad: [unknown, string][] = [
      [null, 'MCPack: createApproverClient needs an options object { socketPath | url | journal, token }.'],
      [
        { socketPath: '/x.sock', token: secret, extra: 1 },
        'MCPack: createApproverClient options have the unknown key "extra"; they accept "socketPath", "url", "journal", "token", "timeoutMs".',
      ],
      [{ token: secret }, 'MCPack: createApproverClient needs exactly one of socketPath, url and journal.'],
      [{ socketPath: '/x.sock', url: 'https://example.com', token: secret }, 'MCPack: createApproverClient needs exactly one of socketPath, url and journal.'],
      [{ socketPath: '/x.sock', journal: '/var/lib/mcpack/secret-dir', token: secret }, 'MCPack: createApproverClient needs exactly one of socketPath, url and journal.'],
      [{ url: 'https://example.com', journal: '/var/lib/mcpack/secret-dir', token: secret }, 'MCPack: createApproverClient needs exactly one of socketPath, url and journal.'],
      [{ socketPath: 'relative.sock', token: secret }, 'MCPack: the approver client socketPath must be an absolute path.'],
      [{ journal: 'relative/secret-dir', token: secret }, 'MCPack: the approver client journal must be an absolute path.'],
      [{ journal: 5, token: secret }, 'MCPack: the approver client journal must be an absolute path.'],
      [{ url: 'not a url secret-url', token: secret }, 'MCPack: the approver client url is not a valid URL.'],
      [{ url: 'http://example.com/secret-url', token: secret }, 'MCPack: the approver client url must use https: (http: only to a loopback host), but it uses http://.'],
      [{ url: 'ftp://example.com/secret-url', token: secret }, 'MCPack: the approver client url must use https: (http: only to a loopback host), but it uses ftp://.'],
      [{ url: 'https://user:secret-pass@example.com/', token: secret }, 'MCPack: the approver client url must have no user name, password, query or fragment.'],
      [{ url: 'https://example.com/?secret-url=1', token: secret }, 'MCPack: the approver client url must have no user name, password, query or fragment.'],
      [{ url: 'https://example.com/#secret-url', token: secret }, 'MCPack: the approver client url must have no user name, password, query or fragment.'],
      [{ url: 'https://example.com', token: secret, timeoutMs: 0 }, 'MCPack: the approver client timeoutMs must be a positive integer.'],
    ];
    for (const [options, message] of bad) {
      let error: Error | undefined;
      try {
        createApproverClient(options as never);
      } catch (e: unknown) {
        error = e as Error;
      }
      expect(error?.message).toBe(message);
      expect(error?.message).not.toMatch(/secret|example\.com/);
    }
    // POSIX only for the socket, as the listener, found from a journal or not.
    expect(() => createApproverClient({ socketPath: '/x.sock', token: secret }, { platform: 'win32', uid: undefined })).toThrow(
      'MCPack: the approver API is POSIX-only in this release (named pipes are planned).',
    );
    expect(() => createApproverClient({ journal: '/var/lib/mcpack/p', token: secret }, { platform: 'win32', uid: undefined })).toThrow(
      'MCPack: the approver API is POSIX-only in this release (named pipes are planned).',
    );
    // Construction stays synchronous and does no I/O: a journal that doesn't exist is only looked at by a request.
    lookup.mockClear();
    expect(typeof createApproverClient({ journal: '/nonexistent/mcpack/journal', token: secret }).listHolds).toBe('function');
    expect(lookup).not.toHaveBeenCalled();
    // https and a base path are fine.
    expect(Object.keys(createApproverClient({ url: 'https://approvals.example.com/mcpack/', token: secret })).sort()).toEqual([
      'act',
      'decide',
      'getDeadLetter',
      'getHold',
      'listDeadLetters',
      'listHolds',
    ]);
  });
});

// ─── The approver client from a journal (draft §5.5) ────────────────────────────

/** A stand-in approver API on a Unix socket at `path` (its directory 0700): every request answers `{ holds: [] }`. */
async function fakeApiAt(path: string): Promise<{ readonly requests: () => number }> {
  let requests = 0;
  const server = createServer((req, res) => {
    requests += 1;
    req.resume();
    res.writeHead(200).end(JSON.stringify({ holds: [] }));
  });
  await fsp.mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await new Promise<void>((resolve) => server.listen(path, resolve));
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  return { requests: () => requests };
}

/** A journal file in `dir`, as the file store writes it: the first checkpoint, then the listener duty's record naming `socket` when given. */
async function writeJournal(dir: string, socket?: string): Promise<void> {
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  const journal = new JournalBuilder();
  journal.add([firstCheckpoint(), writerRecord(1)]);
  if (socket !== undefined) journal.add([stateRecord(dutyKey('listener'), { v: 0, epoch: 1, writer: 1, at: JOURNAL_T0, socket })]);
  journal.writeTo(join(dir, 'journal'));
}

/** A journal directory whose `approver/approver.sock` is over the 103-byte socket path limit (§6.4). */
async function longJournalDir(): Promise<string> {
  const dir = join(await tempDir(), 'l'.repeat(50), 'm'.repeat(40));
  expect(journalSocketPath(dir)).toBeUndefined();
  return dir;
}

const NO_LISTENER = 'MCPack: no approver listener is listening at this socket yet; no token was sent.';

describe.skipIf(process.platform === 'win32')('createApproverClient({ journal }): the socket found as mcpack-approve --journal finds it (draft §5.5)', () => {
  it('a short journal path: <journal>/approver/approver.sock, with no journal read (a record naming another socket is ignored); found once, then kept', async () => {
    const journal = join(await tempDir(), 'j');
    await writeJournal(journal, join(await tempDir(), 'other.sock'));
    const api = await fakeApiAt(join(journal, 'approver', 'approver.sock'));
    lookup.mockClear();
    const client = createApproverClient({ journal, token: 'tok' });
    for (let i = 0; i < 3; i += 1) expect(await client.listHolds()).toEqual({ holds: [] });
    expect(api.requests()).toBe(3);
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(lookup).toHaveBeenCalledWith(journal);
    await expect(lookup.mock.results[0]!.value).resolves.toBe(join(journal, 'approver', 'approver.sock'));
  });

  it('a long journal path (over 103 bytes): the socket the listener duty\'s record names, read from the journal once, then kept', async () => {
    const journal = await longJournalDir();
    const socket = join(await tempDir(), 'deployment.sock');
    await writeJournal(journal, socket);
    const api = await fakeApiAt(socket);
    lookup.mockClear();
    const client = createApproverClient({ journal, token: 'tok' });
    expect(await client.listHolds()).toEqual({ holds: [] });
    expect(lookup).toHaveBeenCalledTimes(1);
    await expect(lookup.mock.results[0]!.value).resolves.toBe(socket);
    // Once found, the journal isn't read again, even after the journal is gone.
    await fsp.rm(join(journal, 'journal'));
    expect(await client.listHolds()).toEqual({ holds: [] });
    expect(await client.getHold('hold_1')).toEqual({ holds: [] });
    expect(api.requests()).toBe(3);
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it('before any listener ran: network with the fixed message and nothing sent; a later request finds the socket once the listener is up', async () => {
    const secretToken = 'secret-token-value';
    const failure = async (client: ApproverClient) => client.listHolds().then(() => undefined, (e: unknown) => e as ApproverClientError);

    // A long path: no journal yet, then a journal whose listener hasn't run, then one whose listener recorded its socket.
    const journal = await longJournalDir();
    const socket = join(await tempDir(), 'deployment.sock');
    const api = await fakeApiAt(socket);
    lookup.mockClear();
    const client = createApproverClient({ journal, token: secretToken });
    for (const step of [async () => undefined, () => writeJournal(journal)]) {
      await step();
      const error = await failure(client);
      expect(error).toBeInstanceOf(ApproverClientError);
      expect(error).toMatchObject({ code: 'network', status: undefined, message: NO_LISTENER });
      expect(error!.message).not.toMatch(/secret|deployment|mcpack-ac-/);
    }
    expect(api.requests()).toBe(0);
    await writeJournal(journal, socket);
    expect(await client.listHolds()).toEqual({ holds: [] });
    expect(await client.listHolds()).toEqual({ holds: [] });
    expect(api.requests()).toBe(2);
    // Looked up before each request until found (three), then kept.
    expect(lookup).toHaveBeenCalledTimes(3);

    // A short path: the path is the journal's own, found at once; the socket isn't there until the listener binds it.
    const short = join(await tempDir(), 'j');
    lookup.mockClear();
    const shortClient = createApproverClient({ journal: short, token: secretToken });
    expect(await failure(shortClient)).toMatchObject({ code: 'network', message: NO_LISTENER });
    const shortApi = await fakeApiAt(join(short, 'approver', 'approver.sock'));
    expect(await shortClient.listHolds()).toEqual({ holds: [] });
    expect(shortApi.requests()).toBe(1);
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it('the lookup counts against the request\'s timeoutMs: a lookup still running when it passes is a timeout, and nothing is sent after it', async () => {
    const journal = await longJournalDir();
    const socket = join(await tempDir(), 'deployment.sock');
    await writeJournal(journal, socket);
    const api = await fakeApiAt(socket);
    lookup.mockClear();
    // The journal read is slow: it ends only when the test lets it, after the request's 50 ms.
    let finish!: (socket: string | undefined) => void;
    lookup.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    const client = createApproverClient({ journal, token: 'tok', timeoutMs: 50 });
    const error = await client.listHolds().then(() => undefined, (e: unknown) => e as ApproverClientError);
    expect(error).toMatchObject({ code: 'timeout', message: 'MCPack: the approver API did not answer within 50 ms.' });
    finish(socket);
    for (let i = 0; i < 5; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
    expect(api.requests()).toBe(0);
    expect(lookup).toHaveBeenCalledTimes(1);
  });
});

// ─── The example and the package entry ──────────────────────────────────────────

describe('the example\'s card and the package entry', () => {
  it('a card shows the display fields only: a shortened fact by its size, no request for a plan hold, an unknown client', () => {
    const card = approvalCard({
      holdId: 'hold_p',
      kind: 'plan',
      tool: 'declare_intent',
      status: 'pending',
      statementDigest: `sha384:${'b'.repeat(96)}`,
      statement: { facts: { target: 'inv-1', note: { truncated: true, hash: 'hmac-sha384:ct-1:00' as never, bytes: 2048 } }, expiresAt: T0 } as never,
      requester: { kind: 'verified', issuer: 'https://issuer.example.com', subject: 'person-a', delegation: [] },
      request: { tool: 'x', args: { raw: '\u202e' } },
      requestDisplay: '{"raw":"\\u{202e}"}',
      plan: null,
      selfApproval: true,
    } as HoldView);
    expect(card).toEqual({
      holdId: 'hold_p',
      title: 'declare_intent (plan hold)',
      facts: ['target: inv-1', 'note: (shortened, 2048 bytes)'],
      request: '{"raw":"\\u{202e}"}',
      requestedBy: 'person-a via unknown client (https://issuer.example.com)',
      agentSays: undefined,
      expiresAt: T0,
      selfApproval: true,
    });
    expect(JSON.stringify(card)).not.toContain('\u202e');
    expect(approvalCard({ holdId: 'h', kind: 'call', tool: 't', status: 'completed', statementDigest: 'sha384:0' as never, plan: null, selfApproval: false } as HoldView)).toMatchObject({
      facts: [],
      requestedBy: undefined,
      expiresAt: undefined,
    });
  });

  it('the stub screen never answers a card the approver may not approve (self-approval): it waits for a person', async () => {
    const stub = stubScreen(() => 'approve');
    const decided: string[] = [];
    const answer = await stub.screen.show({ ...approvalCard(viewOf('hold_s')), selfApproval: true }, async (d) => void decided.push(d));
    expect(answer).toBeUndefined();
    await stub.answer('hold_s', 'deny');
    expect(decided).toEqual(['deny']);
  });

  it('the example connector notes a decision sent later that isn\'t accepted, or whose run names a reason, without saying the call did not run', async () => {
    const answers: unknown[] = [{ ok: false, reason: 'newer_reason' }, { ok: true, status: 'uncertain', refusal: 'newer_refusal' }, { ok: true, status: 'executing' }];
    const stub = stubScreen();
    const connector = screenConnector(stub.screen);
    for (const holdId of ['hold_1', 'hold_2', 'hold_3']) {
      await connector.present(viewOf(holdId), { event: undefined, decide: async () => answers.shift() as never });
      await stub.answer(holdId, 'approve');
    }
    expect(stub.notes).toEqual([
      { holdId: 'hold_1', text: 'Check this hold before deciding again: the answer was "newer_reason".' },
      { holdId: 'hold_2', text: 'Check this hold before deciding again: the answer was "newer_refusal".' },
    ]);
    expect(JSON.stringify(stub.notes)).not.toMatch(/did not run|will not run/);
  });

  it('the package entry exports the connector, the helper and the client', () => {
    expect(typeof publicApi.runApprovalConnector).toBe('function');
    expect(typeof publicApi.createApproverClient).toBe('function');
    expect(new publicApi.ApproverClientError('timeout', 'MCPack: x')).toBeInstanceOf(Error);
  });
});
