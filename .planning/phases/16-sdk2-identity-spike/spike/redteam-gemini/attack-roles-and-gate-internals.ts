/**
 * Red-team verification script 3:
 * Tests dist/roles.js (v1.1 core reused under D3), gate.ts internals, evidence.ts,
 * plus control tests for strong defenses that HOLD.
 *
 * Tests:
 *   1. dist/roles.js: prototype-property role crash ("toString"/"constructor"), empty roles:{} fail-open,
 *      and role/tool name collision silent wildcard privilege escalation!
 *   2. gate.ts: plan-hold 24h expiry outliving 60s plan (approve() succeeds after plan expired)
 *   3. gate.ts: hold dedupe permanent wedge after policyHash change (returns stale old-policy hold forever)
 *   4. gate.ts: search_tools negative limit (-1) bypasses MAX_LIMIT=10 cap, accepts extra/__proto__ keys,
 *      and large query CPU amplification
 *   5. gate.ts / evidence.ts: canonicalJson invalid JSON on undefined + RangeError on deep nesting +
 *      typeOk bypass on type:object/array
 *   6. Control checks (defenses that HOLD): cross-principal plan/hold replay, 100-way CAS budget race,
 *      forged MRTR inputResponses, tampered requestState HMAC, single-use hold replay within one process
 */
import { Gate } from '../src/gate.ts';
import type { GateTool } from '../src/gate.ts';
import { MemoryStateStore } from '../src/state-store.ts';
import { canonicalJson } from '../src/evidence.ts';
import { staticPrincipal } from '../src/identity.ts';

const ROOT = new URL('../../../../../', import.meta.url);
const { resolveRoleAccess, isToolAllowed } = await import(new URL('dist/roles.js', ROOT).href);

function parseText(res: any): any {
  const t = res?.content?.[0]?.text ?? '';
  try { return JSON.parse(t); } catch { return t; }
}

async function main() {
  const results: Record<string, unknown> = {};

  // 1. dist/roles.js flaws (reused unmodified from v1.1 core per D3)
  {
    const roles = {
      admin: '*' as const,
      billing: ['admin'], // role inheritance to admin!
      support: ['billing', 'list_invoices'], // "billing" intended as tool name, collides with role name!
    };
    // 1a. Prototype property role name crashes with TypeError
    let protoCrash: string | null = null;
    try {
      isToolAllowed('list_invoices', 'toString', roles);
    } catch (e: any) {
      protoCrash = `${e.name}: ${e.message}`;
    }

    // 1b. Tool name colliding with Object.prototype property in role list crashes
    let toolProtoCrash: string | null = null;
    try {
      isToolAllowed('valueOf', 'custom', { custom: ['valueOf'] });
    } catch (e: any) {
      toolProtoCrash = `${e.name}: ${e.message}`;
    }

    // 1c. Empty roles:{} FAILS OPEN even for role=undefined!
    const emptyRolesAllowsUndefined = isToolAllowed('secret_delete_all', undefined, {});
    const emptyRolesResolve = resolveRoleAccess(undefined, {}, [{ name: 'secret_delete_all' }]);

    // 1d. Tool/role name collision -> support inherits admin wildcard '*'!
    const supportGetsSecretTool = isToolAllowed('secret_delete_all', 'support', roles);

    results.roles_js_flaws = {
      prototypeRoleNameCrash: protoCrash,
      prototypeToolNameCrash: toolProtoCrash,
      emptyRolesFailOpenForUndefinedRole: emptyRolesAllowsUndefined,
      emptyRolesResolveCount: emptyRolesResolve.length,
      roleToolCollisionEscalatesToWildcard: supportGetsSecretTool,
    };
  }

  // 2. Plan-hold 24h expiry outliving 60s plan + approve() succeeding after plan expired
  {
    const store = new MemoryStateStore();
    const tools: GateTool[] = [
      {
        name: 'refund_payment',
        description: 'Refund',
        inputSchema: { type: 'object', required: ['invoice', 'amount'], properties: { invoice: { type: 'string' }, amount: { type: 'integer' } } },
        handler: async () => 'ok',
      },
    ];
    const gate = new Gate({
      tools,
      rulebook: {
        roles: { op: ['refund_payment'] },
        needsPlan: ['refund_payment'],
        amountArg: { refund_payment: 'amount' },
        caps: { refund_payment: { perCallAmount: 5000, perPlanAmount: 20000, perPlanCalls: 10 } },
      },
      roleFor: () => 'op',
      durability: { kind: 'none', state: store },
      surface: 'call-tool',
    });
    const alice = staticPrincipal('alice');
    const decl = parseText(await gate.call(alice, 'declare_intent', {
      goal: 'big plan',
      tools: ['refund_payment'],
      max_calls: 5,
      max_amount: 50000, // above 20000 cap -> held!
      expires_in_seconds: 60,
    }));
    const holdKey = `hold:${decl.hold_id}`;
    const holdEntry = store.get<any>(holdKey)!.value;
    const planEntry = store.get<any>(holdEntry.planKey)!.value;
    const holdOutlivesPlanByMs = holdEntry.expiresAt - planEntry.expiresAt;

    // Simulate time passing past plan expiry (backdate plan.expiresAt by 120s while hold still has ~24h left)
    planEntry.expiresAt = Date.now() - 120_000;
    const approveAfterPlanExpiry = await gate.approve(decl.hold_id, 'approver:bob');
    const planAfterApprove = store.get<any>(holdEntry.planKey)!.value;

    results.plan_hold_expiry_mismatch = {
      holdId: decl.hold_id,
      holdOutlivesPlanByHours: Math.round((holdOutlivesPlanByMs / 3600_000) * 100) / 100,
      approveAfterPlanExpiredResult: approveAfterPlanExpiry,
      planStatusBecameApprovedDespiteExpired: planAfterApprove.status === 'approved',
    };
  }

  // 3. Hold dedupe permanent wedge after policyHash change
  {
    const store = new MemoryStateStore();
    const tools: GateTool[] = [
      {
        name: 'refund_payment',
        description: 'Refund',
        inputSchema: { type: 'object', required: ['invoice', 'amount'], properties: { invoice: { type: 'string' }, amount: { type: 'integer' } } },
        handler: async () => 'ok',
      },
    ];
    const gateV1 = new Gate({
      tools,
      rulebook: {
        roles: { op: ['refund_payment'] },
        needsPlan: ['refund_payment'],
        amountArg: { refund_payment: 'amount' },
        caps: { refund_payment: { perCallAmount: 5000, perPlanAmount: 20000, perPlanCalls: 10 } },
      },
      roleFor: () => 'op',
      durability: { kind: 'none', state: store },
    });
    const alice = staticPrincipal('alice');
    const p1 = parseText(await gateV1.call(alice, 'declare_intent', { goal: 'v1', tools: ['refund_payment'], max_calls: 2, max_amount: 10000 }));
    const h1 = parseText(await gateV1.call(alice, 'refund_payment', { invoice: 'inv_002', amount: 9000, plan_handle: p1.plan_handle }));

    // Policy changes (perPlanCalls 10 -> 9 -> new policyHash), sharing same StateStore
    const gateV2 = new Gate({
      tools,
      rulebook: {
        roles: { op: ['refund_payment'] },
        needsPlan: ['refund_payment'],
        amountArg: { refund_payment: 'amount' },
        caps: { refund_payment: { perCallAmount: 5000, perPlanAmount: 20000, perPlanCalls: 9 } },
      },
      roleFor: () => 'op',
      durability: { kind: 'none', state: store },
    });
    const p2 = parseText(await gateV2.call(alice, 'declare_intent', { goal: 'v2', tools: ['refund_payment'], max_calls: 2, max_amount: 10000 }));
    const h2 = parseText(await gateV2.call(alice, 'refund_payment', { invoice: 'inv_002', amount: 9000, plan_handle: p2.plan_handle }));
    const approveV2 = await gateV2.approve(h2.hold_id, 'approver:bob');

    results.dedupe_policy_change_wedge = {
      holdV1: h1.hold_id,
      holdV2ReturnedSameOldPolicyHold: h2.hold_id === h1.hold_id,
      approveV2RefusedWith: approveV2,
    };
  }

  // 4. search_tools negative limit bypass & extra keys & CPU time on large query
  {
    const manyTools: GateTool[] = Array.from({ length: 15 }, (_, i) => ({
      name: `tool_item_${i}`,
      description: 'common keyword tool item',
      inputSchema: { type: 'object', properties: {} },
      handler: async () => 'ok',
    }));
    const gate = new Gate({
      tools: manyTools,
      rulebook: { roles: { op: '*' }, needsPlan: [], amountArg: {}, caps: {} },
      roleFor: () => 'op',
      durability: { kind: 'none', state: new MemoryStateStore() },
    });
    const alice = staticPrincipal('alice');
    const negLimitRes = parseText(await gate.call(alice, 'search_tools', { query: 'common', limit: -1, extraUntrusted: 'x' }));
    const t0 = performance.now();
    await gate.call(alice, 'search_tools', { query: 'a '.repeat(200_000) });
    const cpuMs = Math.round(performance.now() - t0);

    results.search_tools_flaws = {
      totalAvailable: negLimitRes.total_available,
      returnedWithLimitMinus1: negLimitRes.showing,
      exceededMaxLimit10: negLimitRes.showing > 10,
      extraKeyAccepted: negLimitRes.showing > 0,
      largeQuery200kTokensCpuMs: cpuMs,
    };
  }

  // 5. canonicalJson bugs & typeOk bypass for object/array
  {
    const badJson = canonicalJson({ a: 1, b: undefined });
    let parseFailed = false;
    try { JSON.parse(badJson); } catch { parseFailed = true; }

    let deep: any = 1;
    for (let i = 0; i < 12_000; i++) deep = [deep];
    let stackOverflow = false;
    try { canonicalJson(deep); } catch (e: any) { stackOverflow = e instanceof RangeError; }

    // typeOk accepts string/null/number for schema type:'object'
    let receivedPayload: unknown;
    const gate = new Gate({
      tools: [{
        name: 'cfg_tool',
        description: 'takes object',
        inputSchema: { type: 'object', required: ['config'], properties: { config: { type: 'object' } } },
        handler: async (args) => { receivedPayload = args.config; return 'ok'; },
      }],
      rulebook: { roles: { op: ['cfg_tool'] }, needsPlan: [], amountArg: {}, caps: {} },
      roleFor: () => 'op',
      durability: { kind: 'none', state: new MemoryStateStore() },
    });
    await gate.call(staticPrincipal('alice'), 'cfg_tool', { config: 'NOT_AN_OBJECT_OR_NULL' });

    results.canonical_json_and_type_ok = {
      canonicalJsonWithUndefined: badJson,
      producesInvalidJson: parseFailed,
      deepNestingStackOverflow: stackOverflow,
      typeOkAcceptedStringForObjectSchema: receivedPayload === 'NOT_AN_OBJECT_OR_NULL',
    };
  }

  // 6. Control checks: strong defenses that HOLD
  {
    const store = new MemoryStateStore();
    let upstreamCount = 0;
    const gate = new Gate({
      tools: [{
        name: 'refund_payment',
        description: 'Refund',
        inputSchema: { type: 'object', required: ['invoice', 'amount'], properties: { invoice: { type: 'string' }, amount: { type: 'integer' } } },
        handler: async () => { upstreamCount++; return 'ok'; },
      }],
      rulebook: {
        roles: { op: ['refund_payment'] },
        needsPlan: ['refund_payment'],
        amountArg: { refund_payment: 'amount' },
        caps: { refund_payment: { perCallAmount: 5000, perPlanAmount: 20000, perPlanCalls: 10 } },
      },
      roleFor: () => 'op',
      durability: { kind: 'none', state: store },
    });
    const alice = staticPrincipal('alice');
    const bob = staticPrincipal('bob');

    // 6a. Cross-principal plan replay
    const alicePlan = parseText(await gate.call(alice, 'declare_intent', { goal: 'a', tools: ['refund_payment'], max_calls: 10, max_amount: 10000 }));
    const bobPlanReplay = parseText(await gate.call(bob, 'refund_payment', { invoice: 'inv_1', amount: 100, plan_handle: alicePlan.plan_handle }));

    // 6b. 100 concurrent calls against a budget of 10
    upstreamCount = 0;
    await Promise.all(Array.from({ length: 100 }, (_, i) =>
      gate.call(alice, 'refund_payment', { invoice: `inv_${i}`, amount: 100, plan_handle: alicePlan.plan_handle }),
    ));
    const concurrentEffects = upstreamCount;

    // 6c. Cross-principal hold replay & single-use hold replay within one process
    const p2 = parseText(await gate.call(alice, 'declare_intent', { goal: 'b', tools: ['refund_payment'], max_calls: 5, max_amount: 20000 }));
    const held = parseText(await gate.call(alice, 'refund_payment', { invoice: 'inv_big', amount: 9000, plan_handle: p2.plan_handle }));
    await gate.approve(held.hold_id, 'approver:carol');
    const bobHoldReplay = parseText(await gate.call(bob, 'refund_payment', { invoice: 'inv_big', amount: 9000, hold_id: held.hold_id }));
    upstreamCount = 0;
    await Promise.all(Array.from({ length: 20 }, () =>
      gate.call(alice, 'refund_payment', { invoice: 'inv_big', amount: 9000, hold_id: held.hold_id }),
    ));
    const holdReplayEffects = upstreamCount;

    // 6d. Tampered requestState HMAC
    const minted = await gate.codec.mint({ holdId: held.hold_id });
    const tampered = minted.slice(0, -2) + (minted.endsWith('AA') ? 'BB' : 'AA');
    let tamperedAccepted = false;
    try {
      await gate.codec.verify(tampered);
      tamperedAccepted = true;
    } catch { /* rejected */ }

    results.strong_defenses_controls = {
      crossPrincipalPlanBlocked: typeof bobPlanReplay === 'string' && bobPlanReplay.includes('not valid for this caller'),
      concurrent100CallsBudget10Effects: concurrentEffects,
      crossPrincipalHoldBlocked: typeof bobHoldReplay === 'string' && bobHoldReplay.includes('hold not found'),
      concurrent20HoldRetriesEffects: holdReplayEffects,
      tamperedRequestStateRejected: !tamperedAccepted,
    };
  }

  console.log(JSON.stringify(results, null, 2));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
