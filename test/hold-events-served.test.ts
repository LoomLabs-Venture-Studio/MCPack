/**
 * Hold-event delivery in a served deployment (ADR-004 decision 11; D-18-05;
 * 18-15 Part A, the carry item from 18-14): `config.holdEvents` validated at
 * startup, the delivery duty started once the keys load, webhooks signed with
 * the deployment's `webhook` key and the gate clock, the duty's status beside
 * the gate's other operator metrics (`gate.holdEventMetrics()`), and
 * `handle.destroy()` stopping it.
 *
 * Deployments are assembled for real (`assemble`, `startAssembled`,
 * `servingSurface`) over a test memory store with a gate clock the test moves
 * by hand. The caller is a static principal and the approver the developer
 * approver, so no issuer is needed. Webhooks go to a local `node:http`
 * receiver on 127.0.0.1, which checks them with the public
 * `verifyHoldWebhook`. Nothing sleeps: the duty is polled by hand.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingHttpHeaders, Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBuildBackend } from '../src/backend.js';
import type { BuildToolDefinition } from '../src/backend.js';
import type { Principal } from '../src/contracts.js';
import type { HoldEventSubscriber } from '../src/events/delivery.js';
import { verifyHoldWebhook } from '../src/events/verify.js';
import { HOLD_WEBHOOK_HEADERS } from '../src/events/webhook.js';
import type { StaticPrincipalConfig } from '../src/identity/config.js';
import type { DeploymentKeysConfig, KeyRing } from '../src/keys/provider.js';
import type { Rulebook } from '../src/rulebook/types.js';
import { assemble, servingSurface, startAssembled } from '../src/serve.js';
import { assembleEnforcing } from './support/enforce.js';
import type { Assembled } from '../src/serve.js';
import { createGateClock } from '../src/state/memory-store.js';
import type { HoldEvent } from '../src/state/store.js';
import { createTestMemoryStateStore } from '../src/state/test-only.js';
import type { HoldEventsConfig, MCPackConfig } from '../src/types.js';
import { textOf } from './support/counting-upstream.js';

// ─── The deployment ────────────────────────────────────────────────────────────

const TENANT = 'local';
const CALLER: StaticPrincipalConfig = { issuer: 'static', subject: 'stdio', tenant: TENANT, userKey: '["static","stdio"]', role: 'agent' };
const DEVELOPER: StaticPrincipalConfig = { issuer: 'static', subject: 'dev-approver', tenant: TENANT, userKey: '["static","dev-approver"]', role: 'finance' };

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

/** The deployment's two tools; `refund` is issue_refund's handler. */
function toolsWith(refund: (args: Record<string, unknown>) => unknown): BuildToolDefinition[] {
  return [
    {
      name: 'issue_refund',
      inputSchema: {
        type: 'object',
        properties: { invoice_id: { type: 'string', maxLength: 64 }, amount: { type: 'integer', minimum: 0 } },
        required: ['invoice_id', 'amount'],
      },
      handler: refund as BuildToolDefinition['handler'],
    },
    { name: 'note', inputSchema: { type: 'object', properties: { text: { type: 'string' } } }, handler: () => 'noted' },
  ];
}

function configKeys(): DeploymentKeysConfig {
  return {
    request: { active: { id: 'req-1', key: randomBytes(32) } },
    requestState: { active: { id: 'rs-1', key: randomBytes(32) } },
    content: { active: { id: 'ct-1', key: randomBytes(32) } },
    webhook: { active: { id: 'wh-1', key: randomBytes(32) } },
    principal: { active: { id: 'pr-1', key: randomBytes(32) } },
  };
}

/** The ring a receiver holds: the deployment's webhook key, shared with it out of band. */
const receiverRing = (keys: DeploymentKeysConfig, purpose: keyof DeploymentKeysConfig = 'webhook'): KeyRing => ({
  active: { id: 'wh-1', key: keys[purpose].active.key as Uint8Array },
  retired: [],
});

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

/** Let the duty's chained microtasks and the loopback POST settle. */
const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

// ─── A webhook receiver on 127.0.0.1 ────────────────────────────────────────────

interface Captured {
  readonly url: string;
  readonly headers: IncomingHttpHeaders;
  readonly body: Buffer;
}

async function receiver(): Promise<{ readonly url: (path?: string) => string; readonly got: Captured[]; next(): Promise<Captured> }> {
  const got: Captured[] = [];
  const waiting: Array<(c: Captured) => void> = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const captured = { url: req.url!, headers: req.headers, body: Buffer.concat(chunks) };
      got.push(captured);
      res.writeHead(204).end();
      waiting.shift()?.(captured);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const port = (server.address() as AddressInfo).port;
  return {
    url: (path = '/hooks') => `http://127.0.0.1:${port}${path}`,
    got,
    next: () => new Promise<Captured>((resolve) => waiting.push(resolve)),
  };
}

/** An in-process subscriber that records its deliveries and acknowledges them. Written as a class: `deliver` reads `this`. */
class Recorder implements HoldEventSubscriber {
  readonly events: HoldEvent[] = [];
  readonly scope: { readonly tenant: string; readonly roles: readonly string[] };
  constructor(
    readonly name: string,
    roles: readonly string[],
  ) {
    this.scope = { tenant: TENANT, roles };
  }
  async deliver(delivery: { readonly events: readonly HoldEvent[] }): Promise<{ readonly ackedThroughSeq: number }> {
    this.events.push(...delivery.events);
    return { ackedThroughSeq: delivery.events.reduce((top, e) => Math.max(top, e.seq), 0) };
  }
}

interface DeploymentInput {
  readonly holdEvents?: HoldEventsConfig;
  readonly keys?: DeploymentKeysConfig | false;
  /** Destroy the handle between assemble and startAssembled. */
  readonly destroyBeforeStart?: boolean;
}

async function deployment(input: DeploymentInput = {}) {
  const calls: unknown[] = [];
  let hang = false;
  const tools = toolsWith((args) => {
    calls.push(args);
    return hang ? new Promise(() => undefined) : 'refunded';
  });
  let t = T0;
  const memory = createTestMemoryStateStore({ clock: createGateClock({ wall: () => t }) });
  const tokenDir = await fsp.mkdtemp(join(tmpdir(), 'mcpack-he-'));
  cleanups.push(() => fsp.rm(tokenDir, { recursive: true, force: true }));
  const tokenFile = join(tokenDir, 'approver.token');
  await fsp.writeFile(tokenFile, randomBytes(32).toString('base64url'), { mode: 0o600 });
  const keys = input.keys === undefined ? configKeys() : input.keys;
  const config: MCPackConfig = {
    roles: ROLES,
    rulebook: RULEBOOK,
    ...(keys === false ? {} : { keys }),
    identity: { static: CALLER },
    developerApprover: { principal: DEVELOPER, tokenFile },
    ...(input.holdEvents === undefined ? {} : { holdEvents: input.holdEvents }),
  };
  const assembledFirst = assembleEnforcing(config, {
    ...createBuildBackend(tools),
    serverInfo: { name: 'hold-events-served-test', version: '1.0.0' },
    store: memory,
  });
  if (input.destroyBeforeStart === true) assembledFirst.handle.destroy();
  const assembled: Assembled = await startAssembled(assembledFirst);
  const surface = servingSurface(assembled);
  cleanups.push(() => surface.handle.destroy());
  const signal = new AbortController().signal;
  const caller = assembled.stdioPrincipal!;
  const call = async (principal: Principal, tool: string, args: Record<string, unknown>): Promise<Record<string, unknown>> =>
    JSON.parse(textOf(await assembled.gate.callTool(principal, tool, args, signal))) as Record<string, unknown>;
  return {
    assembled,
    surface,
    keys: keys as DeploymentKeysConfig,
    calls,
    now: () => t,
    advance: (ms: number) => void (t += ms),
    hang: () => void (hang = true),
    /** A plan for the caller and a refund held under it; the hold ID. */
    async held(invoice = 'inv-42', amount = 20_000): Promise<string> {
      const plan = await call(caller, 'declare_intent', { goal: 'refund a customer', tools: ['issue_refund'] });
      expect(plan.status).toBe('approved');
      const reply = await call(caller, 'issue_refund', { invoice_id: invoice, amount, plan_handle: plan.plan_handle });
      expect(reply.status).toBe('held');
      return reply.hold_id as string;
    },
    /** Approve as the developer approver (role finance). */
    async approve(holdId: string): Promise<unknown> {
      const approver = assembled.developer!.principal;
      const view = (await surface.handle.approvals.get(approver, holdId))!;
      return surface.handle.approvals.decide(approver, holdId, { decision: 'approve', statementDigest: view.statementDigest });
    },
  };
}

// ─── Delivery ───────────────────────────────────────────────────────────────────

describe('hold events in a served deployment: config.holdEvents, started after the keys load', () => {
  it('a webhook to a local node:http receiver on 127.0.0.1 gets a signed delivery for a new hold, which verifyHoldWebhook accepts; an in-process subscriber gets the same event; the status is gate.holdEventMetrics()', async () => {
    const r = await receiver();
    const inProcess = new Recorder('in-process', ['finance']);
    const d = await deployment({
      holdEvents: {
        // A path and a query: neither may reach the default name, which is stored and reported.
        webhooks: [{ url: r.url('/hooks/T000/secret-path?token=secret-query'), scope: { tenant: TENANT, roles: ['finance'] } }],
        subscribers: [inProcess],
      },
    });
    const delivery = d.assembled.holdEventDelivery!;
    const port = new URL(r.url()).port;
    const metrics = d.assembled.gate.holdEventMetrics()!;
    expect(metrics.subscribers.map((s) => s.name)).toEqual([`webhook http://127.0.0.1:${port}`, 'in-process']);
    expect(JSON.stringify(metrics)).not.toContain('secret');

    const arriving = r.next();
    const holdId = await d.held();
    await delivery.poll();
    const captured = await arriving;
    expect(captured.url).toBe('/hooks/T000/secret-path?token=secret-query');
    expect(captured.headers['content-type']).toBe('application/json');
    expect(captured.headers[HOLD_WEBHOOK_HEADERS.keyId]).toBe('wh-1');
    // Stamped with the gate clock, not the machine's.
    expect(captured.headers[HOLD_WEBHOOK_HEADERS.timestamp]).toBe(String(Math.floor(T0 / 1000)));

    const verdict = verifyHoldWebhook({ headers: captured.headers, body: captured.body, keyRing: receiverRing(d.keys), seen: new Map(), now: d.now });
    expect(verdict).toMatchObject({ ok: true, keyId: 'wh-1', duplicates: 0, missed: 0 });
    const events = (verdict as { events: readonly HoldEvent[] }).events;
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: 'hold.created', holdId, kind: 'call', status: 'pending', approverRole: 'finance' });
    // Signed with the webhook key only (D-18-43): the content key, with the same ID, doesn't verify it.
    expect(verifyHoldWebhook({ headers: captured.headers, body: captured.body, keyRing: receiverRing(d.keys, 'content'), seen: new Map(), now: d.now })).toEqual({
      ok: false,
      reason: 'bad_signature',
    });

    await flush();
    expect(inProcess.events.map((e) => e.eventId)).toEqual([events[0]!.eventId]);
    const after = d.assembled.gate.holdEventMetrics()!;
    expect(after.readThroughSeq).toBe(events[0]!.seq);
    expect(after.subscribers.map((s) => [s.delivered, s.failures, s.ackedThroughSeq])).toEqual([
      [1, 0, events[0]!.seq],
      [1, 0, events[0]!.seq],
    ]);

    // The decision and the run reach both, in order.
    const decidedArriving = r.next();
    expect(await d.approve(holdId)).toEqual({ ok: true, status: 'executing' });
    await d.assembled.gate.runsIdle();
    expect(d.calls).toHaveLength(1);
    await delivery.poll();
    const decided = verifyHoldWebhook({ headers: (await decidedArriving).headers, body: r.got[1]!.body, keyRing: receiverRing(d.keys), seen: new Map(), now: d.now });
    expect((decided as { events: readonly HoldEvent[] }).events.map((e) => e.type)).toEqual(['hold.decided', 'hold.completed']);
    await flush();
    expect(inProcess.events.map((e) => e.type)).toEqual(['hold.created', 'hold.decided', 'hold.completed']);
  });

  it('a dead letter reaches a subscriber scoped to the tool\'s dead-letter role (deadLetterRolesOf), and only from hold.uncertain on', async () => {
    const ops = new Recorder('ops', ['ops']);
    const lead = new Recorder('ops-lead', ['ops-lead']);
    const d = await deployment({ holdEvents: { subscribers: [ops, lead] } });
    d.hang();
    const holdId = await d.held();
    await d.approve(holdId);
    await d.assembled.gate.runsIdle();
    await d.assembled.holdEventDelivery!.poll();
    await flush();
    // The dead-letter role and the override role both hear the dead letter, from the event that made it one.
    for (const r of [ops, lead]) {
      expect(r.events.map((e) => [e.type, e.status, e.holdId])).toEqual([
        ['hold.created', 'pending', holdId],
        ['hold.decided', 'executing', holdId],
        ['hold.uncertain', 'uncertain', holdId],
      ]);
    }
  });

  it('destroy() stops delivery: nothing reaches anyone after it (20-11a: a call after it is refused, so no hold is made), and the duty reads nothing more', async () => {
    const r = await receiver();
    const inProcess = new Recorder('in-process', ['finance']);
    const d = await deployment({
      holdEvents: { webhooks: [{ url: r.url(), scope: { tenant: TENANT, roles: ['finance'] }, name: 'approvals' }], subscribers: [inProcess] },
    });
    const delivery = d.assembled.holdEventDelivery!;
    const arriving = r.next();
    await d.held('inv-1');
    await delivery.poll();
    await arriving;
    await flush();
    const before = d.assembled.gate.holdEventMetrics()!;
    expect(before.subscribers.map((s) => s.delivered)).toEqual([1, 1]);

    d.surface.handle.destroy();
    expect(textOf(await d.assembled.gate.callTool(d.assembled.stdioPrincipal!, 'issue_refund', { invoice_id: 'inv-2', amount: 20_000 }, new AbortController().signal))).toMatch(/^Refused\./);
    await delivery.poll();
    await flush();
    expect(r.got).toHaveLength(1);
    expect(inProcess.events).toHaveLength(1);
    expect(d.assembled.gate.holdEventMetrics()).toEqual(before);
  });

  it('no duty without config.holdEvents, or when the handle is destroyed before startup finishes', async () => {
    const plain = await deployment();
    expect(plain.assembled.holdEventDelivery).toBeUndefined();
    expect(plain.assembled.gate.holdEventMetrics()).toBeUndefined();

    const inProcess = new Recorder('in-process', ['finance']);
    const early = await deployment({ holdEvents: { subscribers: [inProcess] }, destroyBeforeStart: true });
    expect(early.assembled.holdEventDelivery).toBeUndefined();
    expect(early.assembled.gate.holdEventMetrics()).toBeUndefined();
    // 20-11a: a destroyed copy takes no call, so no hold is made either.
    expect(textOf(await early.assembled.gate.callTool(early.assembled.stdioPrincipal!, 'issue_refund', { invoice_id: 'inv-1', amount: 20_000 }, new AbortController().signal))).toMatch(/^Refused\./);
    await flush();
    expect(inProcess.events).toEqual([]);
  });

  it('an in-process subscriber\'s name and scope are read once, at startup: later changes to the object change nothing', async () => {
    const recorder = new Recorder('first', ['finance']);
    let reads = 0;
    const subscriber: HoldEventSubscriber = {
      get name() {
        reads += 1;
        return reads === 1 ? 'first' : 'second';
      },
      scope: { tenant: TENANT, roles: ['finance'] },
      deliver: (delivery) => recorder.deliver(delivery),
    };
    const d = await deployment({ holdEvents: { subscribers: [subscriber] } });
    (subscriber.scope as { roles: readonly string[] }).roles = ['lead'];
    await d.held();
    await d.assembled.holdEventDelivery!.poll();
    await flush();
    expect(reads).toBe(1);
    expect(d.assembled.gate.holdEventMetrics()!.subscribers.map((s) => s.name)).toEqual(['first']);
    expect(recorder.events.map((e) => e.type)).toEqual(['hold.created']);
  });
});

// ─── Startup refusals ───────────────────────────────────────────────────────────

describe('config.holdEvents is checked at startup; no refusal repeats a webhook URL', () => {
  const SECRET_URL = 'http://example.com/hooks/T000/SECRETPATH?token=SECRETQUERY';
  const scope = { tenant: TENANT, roles: ['finance'] };
  const sub = (name: unknown, extra: Record<string, unknown> = {}): HoldEventSubscriber =>
    ({ name, scope, deliver: async () => ({ ackedThroughSeq: 0 }), ...extra }) as unknown as HoldEventSubscriber;
  /** With `keys: false`, no keys and no rulebook (which needs keys in enforce mode, and is checked first). */
  const assembleWith = (holdEvents: unknown, keys: boolean = true) => () =>
    assembleEnforcing(
      {
        roles: ROLES,
        ...(keys ? { keys: configKeys(), rulebook: RULEBOOK } : {}),
        identity: { static: CALLER },
        holdEvents: holdEvents as HoldEventsConfig,
      },
      {
        ...createBuildBackend(toolsWith(() => 'x')),
        serverInfo: { name: 'refusals', version: '1.0.0' },
        store: createTestMemoryStateStore(),
      },
    );

  it.each<[string, unknown, string]>([
    ['not an object', SECRET_URL, 'MCPack: config.holdEvents must be an object { webhooks?, subscribers? }, but it is a string.'],
    ['an array', [], 'MCPack: config.holdEvents must be an object { webhooks?, subscribers? }, but it is an array.'],
    ['null', null, 'MCPack: config.holdEvents must be an object { webhooks?, subscribers? }, but it is null.'],
    ['an unknown key', { hooks: [] }, 'MCPack: config.holdEvents has the unknown key "hooks"; it accepts "webhooks", "subscribers".'],
    ['webhooks not an array', { webhooks: SECRET_URL }, 'MCPack: config.holdEvents.webhooks must be an array, but it is a string.'],
    ['subscribers not an array', { subscribers: 5 }, 'MCPack: config.holdEvents.subscribers must be an array, but it is a number.'],
    ['nothing to deliver to', {}, 'MCPack: config.holdEvents needs at least one webhook or subscriber.'],
    ['empty lists', { webhooks: [], subscribers: [] }, 'MCPack: config.holdEvents needs at least one webhook or subscriber.'],
    ['a webhook given as a string', { webhooks: [SECRET_URL] }, 'MCPack: config.holdEvents.webhooks[0] must be an object { url, scope, name? }, but it is a string.'],
    ['a webhook given as null', { webhooks: [null] }, 'MCPack: config.holdEvents.webhooks[0] must be an object { url, scope, name? }, but it is null.'],
    ['an unknown webhook key', { webhooks: [{ url: 'https://example.com/h', scope, secret: 'x' }] }, 'MCPack: config.holdEvents.webhooks[0] has the unknown key "secret"; it accepts "url", "scope", "name".'],
    ['plain http to a non-loopback host', { webhooks: [{ url: SECRET_URL, scope }] }, 'MCPack: config.holdEvents.webhooks[0].url must use https: (http: only to a loopback host), but it uses http://.'],
    ['another scheme', { webhooks: [{ url: 'ftp://user:SECRETPASS@example.com/x', scope }] }, 'MCPack: config.holdEvents.webhooks[0].url must use https: (http: only to a loopback host), but it uses ftp://.'],
    ['not a URL', { webhooks: [{ url: 'SECRETPATH not a url', scope }] }, 'MCPack: config.holdEvents.webhooks[0].url is not a valid URL.'],
    ['no URL', { webhooks: [{ scope }] }, 'MCPack: config.holdEvents.webhooks[0].url is not a valid URL.'],
    ['no scope', { webhooks: [{ url: 'https://example.com/h' }] }, 'MCPack: config.holdEvents.webhooks[0].scope must be an object { tenant, roles }.'],
    ['an empty tenant', { webhooks: [{ url: 'https://example.com/h', scope: { tenant: '', roles: ['finance'] } }] }, 'MCPack: config.holdEvents.webhooks[0].scope.tenant must be a canonical tenant (a non-empty string of at most 289 bytes).'],
    ['no roles', { webhooks: [{ url: 'https://example.com/h', scope: { tenant: TENANT, roles: [] } }] }, 'MCPack: config.holdEvents.webhooks[0].scope.roles must be a non-empty array of role names.'],
    ['an unknown role', { webhooks: [{ url: 'https://example.com/h', scope: { tenant: TENANT, roles: ['finance', 'fiance'] } }] }, 'MCPack: config.holdEvents.webhooks[0].scope.roles names "fiance", which is not a role in config.roles.'],
    ['an empty name', { webhooks: [{ url: 'https://example.com/h', scope, name: '' }] }, 'MCPack: config.holdEvents.webhooks[0].name must be a non-empty string of at most 128 characters.'],
    ['a long name', { webhooks: [{ url: 'https://example.com/h', scope, name: 'n'.repeat(129) }] }, 'MCPack: config.holdEvents.webhooks[0].name must be a non-empty string of at most 128 characters.'],
    ['two webhooks to one origin, unnamed', { webhooks: [{ url: 'https://example.com/a/SECRETPATH', scope }, { url: 'https://example.com/b/SECRETPATH', scope }] }, "MCPack: config.holdEvents.webhooks[1] has the same name as config.holdEvents.webhooks[0]; give each a distinct name (it keys the subscriber's delivery position)."],
    ['a webhook and a subscriber with one name', { webhooks: [{ url: 'https://example.com/h', scope, name: 'approvals' }], subscribers: [sub('approvals')] }, "MCPack: config.holdEvents.subscribers[0] has the same name as config.holdEvents.webhooks[0]; give each a distinct name (it keys the subscriber's delivery position)."],
    ['a subscriber that is not an object', { subscribers: [SECRET_URL] }, 'MCPack: config.holdEvents.subscribers[0] must be a HoldEventSubscriber { name, scope, deliver }, but it is a string.'],
    ['a subscriber without a name', { subscribers: [sub(undefined)] }, 'MCPack: config.holdEvents.subscribers[0].name must be a non-empty string of at most 128 characters.'],
    ['a subscriber with a bad scope', { subscribers: [sub('s', { scope: { tenant: TENANT, roles: 'finance' } })] }, 'MCPack: config.holdEvents.subscribers[0].scope.roles must be a non-empty array of role names.'],
    ['a subscriber without deliver', { subscribers: [sub('s', { deliver: 'nope' })] }, 'MCPack: config.holdEvents.subscribers[0].deliver must be a function.'],
  ])('refuses %s', (_label, holdEvents, message) => {
    const error = (() => {
      try {
        assembleWith(holdEvents)();
      } catch (e: unknown) {
        return e as Error;
      }
      return undefined;
    })();
    expect(error?.message).toBe(message);
    for (const secret of ['SECRET', 'example.com']) expect(error?.message).not.toContain(secret);
  });

  it('refuses webhooks without the deployment keys (the webhook key signs), and subscribers without them (the content key finds the hold)', () => {
    expect(assembleWith({ webhooks: [{ url: SECRET_URL.replace('http:', 'https:'), scope }] }, false)).toThrow(
      "MCPack: config.holdEvents.webhooks need the deployment's webhook key, which signs every delivery: set config.keys.",
    );
    expect(assembleWith({ subscribers: [sub('s')] }, false)).toThrow(
      "MCPack: config.holdEvents needs config.keys: the delivery duty finds each event's hold under the content key.",
    );
  });

  it('accepts webhooks to https and to loopback http, named or by origin, beside subscribers', () => {
    const assembled = assembleWith({
      webhooks: [
        { url: new URL('https://approvals.example.com/hooks/SECRETPATH'), scope },
        { url: 'http://localhost:8080/a', scope, name: 'local-a' },
        { url: 'http://[::1]:8080/b', scope: { tenant: TENANT, roles: ['ops', 'ops-lead'] } },
      ],
      subscribers: [sub('in-process')],
    })();
    cleanups.push(() => assembled.handle.destroy());
    expect(assembled.holdEvents!.webhooks.map((w) => w.name)).toEqual(['webhook https://approvals.example.com', 'local-a', 'webhook http://[::1]:8080']);
    expect(assembled.holdEvents!.subscribers.map((s) => s.name)).toEqual(['in-process']);
    expect(Object.isFrozen(assembled.holdEvents) && Object.isFrozen(assembled.holdEvents!.webhooks[0])).toBe(true);
  });
});
