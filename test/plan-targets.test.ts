/**
 * Plan targets (ADR-003 §3a, RT-05; D-18-35): PT-1 (a call on a target
 * outside the plan gets "not in the plan" and nothing runs), PT-2 (a plan
 * hold carries its targets; a sensitive tool without targets is denied),
 * PT-3 (every hint stays one of the fixed texts, with no target value).
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { createBuildBackend } from '../src/backend.js';
import type { BuildToolDefinition } from '../src/backend.js';
import type { StrictSchema } from '../src/canonical.js';
import type { Principal } from '../src/contracts.js';
import { MCPackEngine } from '../src/core.js';
import { createGate } from '../src/gate.js';
import type { PlanHoldRecord, PlanRecord } from '../src/plans/plan-store.js';
import { GENERIC_REFUSAL_TEXT, PLAN_HINT_TEXTS, PLAN_REQUIRED_TEXT } from '../src/pipeline/refusals.js';
import { snapshotRoleConfig } from '../src/roles.js';
import type { Rulebook } from '../src/rulebook/types.js';
import { normaliseRulebook, policyHash } from '../src/rulebook/validate.js';
import { createMemoryStateStore } from '../src/state/memory-store.js';
import type { MemoryStateStore } from '../src/state/memory-store.js';
import { testPrincipal } from './support/gate-harness.js';

const AGENT = testPrincipal({ subject: 'agent-1' });

const SCHEMAS: Record<string, StrictSchema> = {
  void_invoice: {
    type: 'object',
    properties: { invoice_id: { type: 'string' }, units: { type: 'integer' } },
    required: ['invoice_id', 'units'],
  },
  close_account: { type: 'object', properties: { account: { type: 'string' } }, required: ['account'] },
};
const NAMES = Object.keys(SCHEMAS);
const ROLES = { agent: { tools: NAMES }, lead: { tools: '*' as const } };
const RULEBOOK: Rulebook = {
  version: 1,
  tools: {
    void_invoice: {
      needsPlan: true,
      measure: { arg: 'units', unit: 'units' },
      target: { arg: 'invoice_id', canonicalise: ['trim', 'nfkc', 'casefold', 'stripLeadingZeros'], pattern: 'inv-[0-9]+', onVariant: 'forward' },
    },
    close_account: {
      needsPlan: true,
      target: { arg: 'account', canonicalise: ['trim'], pattern: 'acct_[a-z0-9]+', sensitive: true },
    },
  },
  planApproverRole: 'lead',
  planCaps: { '*': { tools: { void_invoice: { calls: 5, measure: 10_000 }, close_account: { calls: 1 } }, maxExpiresInSeconds: 3600 } },
};

const engines: MCPackEngine[] = [];
afterEach(() => {
  for (const engine of engines.splice(0)) engine.destroy();
});

function fixture(rulebook: Rulebook = RULEBOOK): {
  store: MemoryStateStore;
  ran: string[];
  declare(args: unknown, principal?: Principal): Promise<CallToolResult>;
  call(tool: string, args: Record<string, unknown>): Promise<CallToolResult>;
} {
  const ran: string[] = [];
  const { backend, toolDefinitions } = createBuildBackend(
    NAMES.map((name) => ({
      name,
      inputSchema: SCHEMAS[name] as BuildToolDefinition['inputSchema'],
      handler: (args: Record<string, unknown>) => {
        ran.push(`${name} ${JSON.stringify(args)}`);
        return `ran ${name}`;
      },
    })),
  );
  const roles = snapshotRoleConfig(ROLES, NAMES, { mode: 'enforce', allowAll: false });
  const rb = normaliseRulebook(rulebook, { tools: toolDefinitions, roles, mode: 'enforce', keys: true, warn: () => undefined });
  const engine = new MCPackEngine(toolDefinitions, { roles });
  engines.push(engine);
  const store = createMemoryStateStore();
  const gate = createGate({
    mode: 'enforce',
    engine,
    roles,
    roleOf: () => 'agent',
    backend,
    toolNames: new Set(NAMES),
    serverInfo: { name: 'targets-test', version: '0.0.0' },
    schemas: new Map(Object.entries(SCHEMAS)),
    rulebook: rb,
    policyHash: policyHash(rb),
    store,
  });
  const signal = new AbortController().signal;
  return {
    store,
    ran,
    declare: (args, principal = AGENT) => gate.callTool(principal, 'declare_intent', args, signal),
    call: (tool, args) => gate.callTool(AGENT, tool, args, signal),
  };
}

const textOf = (result: CallToolResult): string => (result.content[0] as { text: string }).text;
const bodyOf = (result: CallToolResult): Record<string, unknown> => JSON.parse(textOf(result)) as Record<string, unknown>;
const norm = (text: string): string => text.replace(/dec_[A-Za-z0-9_-]{22}/g, 'dec_X');
const NOT_IN_PLAN = `${PLAN_HINT_TEXTS.not_in_plan} (decision dec_X)`;

async function values<T>(store: MemoryStateStore, prefix: string): Promise<T[]> {
  const out: T[] = [];
  for await (const [, entry] of store.scan(prefix)) out.push(entry.value as T);
  return out;
}

describe('plan targets', () => {
  it('PT-1: a call on a target outside the plan gets "not in the plan"; nothing runs; any spelling of a named target matches', async () => {
    const { declare, call, ran, store } = fixture();
    const reply = bodyOf(await declare({ goal: 'void one invoice', tools: ['void_invoice'], targets: { void_invoice: ['INV-42'] } }));
    expect(reply.status).toBe('approved');
    expect(reply.targets).toEqual({ void_invoice: ['INV-42'] }); // echoed as sent
    expect((await values<PlanRecord>(store, 'plan/'))[0]!.targets).toEqual({ void_invoice: ['inv-42'] });
    const handle = reply.plan_handle;

    expect(norm(textOf(await call('void_invoice', { invoice_id: 'inv-999', units: 1, plan_handle: handle })))).toBe(NOT_IN_PLAN);
    expect(ran).toEqual([]);
    // SP-4's spellings of the same invoice all match the plan.
    for (const spelling of [' inv-0042', 'INV-042 ', 'ＩＮＶ－００４２']) {
      expect(textOf(await call('void_invoice', { invoice_id: spelling, units: 1, plan_handle: handle }))).toBe('ran void_invoice');
    }
    expect(ran).toHaveLength(3);
    // A target that does not match the pattern is refused at stage 5 (SP-4, ADR-003 §3a): the generic refusal.
    expect(norm(textOf(await call('void_invoice', { invoice_id: 'xyz', units: 1, plan_handle: handle })))).toBe(`${GENERIC_REFUSAL_TEXT} (decision dec_X)`);
    // A plan naming a target outside the pattern is denied.
    expect(norm(textOf(await declare({ goal: 'x', tools: ['void_invoice'], targets: { void_invoice: ['nope'] } })))).toBe(
      'Plan denied. (decision dec_X)',
    );
  });

  it('PT-1: a plan without targets for a non-sensitive tool is not narrowed by target', async () => {
    const { declare, call } = fixture();
    const handle = bodyOf(await declare({ goal: 'any invoice', tools: ['void_invoice'] })).plan_handle;
    expect(textOf(await call('void_invoice', { invoice_id: 'inv-7', units: 1, plan_handle: handle }))).toBe('ran void_invoice');
  });

  it('PT-2: a plan for a sensitive tool without targets is denied; a plan hold carries the canonical targets in its scope', async () => {
    const { declare, store } = fixture();
    expect(norm(textOf(await declare({ goal: 'close', tools: ['close_account'] })))).toBe('Plan denied. (decision dec_X)');
    const held = bodyOf(
      await declare({
        goal: 'close two',
        tools: ['close_account'],
        limits: { close_account: { max_calls: 2 } },
        targets: { close_account: [' acct_a1', 'acct_b2'] },
      }),
    );
    expect(held.status).toBe('held');
    const hold = (await values<PlanHoldRecord>(store, 'hold/'))[0]!;
    expect(hold.planScope.targets).toEqual({ close_account: ['acct_a1', 'acct_b2'] });
    expect(hold.planScope.limits).toEqual({ close_account: { calls: 2, measure: 2 } });
    // Different targets give a different scope (the statement digest over it is 18-11's).
    await declare({ goal: 'close two', tools: ['close_account'], limits: { close_account: { max_calls: 2 } }, targets: { close_account: ['acct_c3'] } });
    const scopes = (await values<PlanHoldRecord>(store, 'hold/')).map((h) => JSON.stringify(h.planScope.targets));
    expect(new Set(scopes).size).toBe(2);
  });

  it('PT-3: over 300 random plans and calls, every hint is one of the fixed texts plus a decision ID, with no target value in it', async () => {
    const { declare, call } = fixture();
    let state = 0x18080303;
    const next = (): number => {
      state = (Math.imul(state, 1103515245) + 12345) >>> 0;
      return state / 4294967296;
    };
    const ids = ['inv-1', 'INV-22', ' inv-0333', 'inv-4444', 'bogus', 'inv-55555'];
    const allowed = new Set([...Object.values(PLAN_HINT_TEXTS), PLAN_REQUIRED_TEXT, 'Refused.'].map((t) => `${t} (decision dec_X)`));
    const handles: unknown[] = [undefined, 'pln_garbage'];
    for (let i = 0; i < 300; i++) {
      if (next() < 0.2) {
        const targets = ids.filter(() => next() < 0.3).filter((t) => t !== 'bogus');
        const req: Record<string, unknown> = { goal: `g${i}`, tools: ['void_invoice'], limits: { void_invoice: { max_measure: Math.floor(next() * 200) } } };
        if (targets.length > 0) req.targets = { void_invoice: targets };
        const reply = await declare(req);
        if (reply.isError !== true) handles.push(bodyOf(reply).plan_handle);
        continue;
      }
      const invoice = ids[Math.floor(next() * ids.length)]!;
      const handle = handles[Math.floor(next() * handles.length)];
      const args: Record<string, unknown> = { invoice_id: invoice, units: Math.floor(next() * 300) };
      if (handle !== undefined) args.plan_handle = handle;
      const result = await call('void_invoice', args);
      const text = textOf(result);
      if (text === 'ran void_invoice') continue;
      expect(allowed.has(norm(text)), text).toBe(true);
      expect(norm(text).toLowerCase()).not.toContain(invoice.trim().toLowerCase());
    }
  });
});

describe('a plan for a tool with no cap', () => {
  it('that gives no number of calls is denied (plan.no_limit)', async () => {
    const { declare, store } = fixture({ ...RULEBOOK, planCaps: {} });
    expect(norm(textOf(await declare({ goal: 'void invoices', tools: ['void_invoice'] })))).toBe('Plan denied. (decision dec_X)');
    expect(await values<PlanRecord>(store, 'plan/')).toEqual([]);
  });

  it('that gives max_calls is held, and its unset measure is a limit that stops nothing in practice', async () => {
    const { declare, store } = fixture({ ...RULEBOOK, planCaps: {} });
    const reply = bodyOf(await declare({ goal: 'void invoices', tools: ['void_invoice'], limits: { void_invoice: { max_calls: 2 } } }));
    expect(reply.status).toBe('held');
    expect((await values<PlanRecord>(store, 'plan/'))[0]!.limits).toEqual({ void_invoice: { calls: 2, measure: 1_000_000_000 } });
  });
});
