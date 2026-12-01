/**
 * Prototype gate (spike only, not the Phase 18 design in full). Built on
 * SDK 2.4.0 with v1.1's search and role modules reused unmodified from the
 * repo root dist/ (D3: keep core, replace the transport layer).
 *
 * Pipeline per tools/call:
 *   principal (verified token or static) -> role -> opaque role check
 *   -> strict argument check -> plan check (needs-plan tools)
 *   -> plan budget reservation (CAS) -> per-call cap (hold) -> evidence
 *   -> durable write before dispatch -> dispatch -> commit (no wait)
 *
 * Plan binding (Q9/ADR-003): explicit `plan_handle` argument on gated tools.
 * Holds (Q4): handle-and-poll (`hold_id`); MRTR+elicitation optional.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Server, inputRequired, createRequestStateCodec } from '@modelcontextprotocol/server';
import type { ServerContext } from '@modelcontextprotocol/server';
import type { Principal } from './identity.ts';
import type { StateStore, CommitBatch } from './state-store.ts';
import { FileStateStore } from './state-store.ts';
import { EvidenceBuffer, canonicalJson } from './evidence.ts';
import type { EvidenceInput } from './evidence.ts';
import type { Journal } from './journal.ts';

const ROOT = new URL('../../../../../', import.meta.url);
const { buildIndex } = await import(new URL('dist/index-builder.js', ROOT).href);
const { scoreAndRank } = await import(new URL('dist/search.js', ROOT).href);
const { resolveRoleAccess, isToolAllowed } = await import(new URL('dist/roles.js', ROOT).href);

export interface GateTool {
  name: string;
  description: string;
  inputSchema: { type: 'object'; properties: Record<string, any>; required?: string[]; additionalProperties?: boolean };
  handler: (args: Record<string, unknown>, ctx: { principal: Principal; decisionId: string }) => Promise<unknown>;
}

export interface Rulebook {
  roles: Record<string, string[] | '*'>;
  needsPlan: string[];
  /** Integer minor-unit amount argument per tool. */
  amountArg: Record<string, string>;
  caps: Record<string, { perCallAmount?: number; perPlanAmount?: number; perPlanCalls?: number }>;
}

export type HoldMode = 'poll' | 'mrtr' | 'auto';
export type Durability =
  | { kind: 'none'; state: StateStore }
  | { kind: 'two-files'; state: FileStateStore; evidence: EvidenceBuffer }
  | { kind: 'shared'; state: FileStateStore; evidence: EvidenceBuffer; journal: Journal };

export interface GateOptions {
  tools: GateTool[];
  rulebook: Rulebook;
  roleFor: (p: Principal) => string | undefined;
  durability: Durability;
  holdMode?: HoldMode;
  /** Evidence built but not written (G0 control). */
  buildEvidenceInMemory?: boolean;
  argKey?: Buffer;
  log?: (event: Record<string, unknown>) => void;
  /** 'v1': tools/list = search_tools, declare_intent (pre-registered). 'call-tool': adds the call_tool meta-tool. */
  surface?: 'v1' | 'call-tool' | 'list';
  /** Whether search_tools schemas advertise plan_handle/hold_id on needs-plan tools (default true). Off = the refusal is the only signal. */
  advertisePlanArgs?: boolean;
  /** Supplementary design (shared journal only): post-dispatch records ride with the next durable batch instead of starting their own fsync. */
  lazyCompletion?: boolean;
}

export const PLAN_REQUIRED_TEXT = (decisionId: string) =>
  `PLAN_REQUIRED: This tool needs an approved plan before it can run. Call declare_intent with your goal, the tools you will use, and your limits. Then call this tool again and pass the returned plan_handle in the plan_handle argument. (decision ${decisionId})`;

const SEARCH_TOOL = {
  name: 'search_tools',
  description: 'Search available tools by capability. Returns matching tool schemas ranked by relevance. Call this to discover what tools are available before attempting any operation.',
  inputSchema: { type: 'object', properties: { query: { type: 'string', description: 'Natural language description of what you want to do' }, limit: { type: 'number', description: 'Maximum number of results to return' } }, required: ['query'] },
};
const DECLARE_TOOL = {
  name: 'declare_intent',
  description: 'Declare a plan before calling tools that require one. State your goal, the tools you will call and your limits. Returns a plan_handle to pass to those tools.',
  inputSchema: {
    type: 'object', additionalProperties: false, required: ['goal', 'tools'],
    properties: {
      goal: { type: 'string', description: 'What you are trying to do, in one sentence' },
      tools: { type: 'array', items: { type: 'string' }, description: 'Names of the tools you will call under this plan' },
      max_calls: { type: 'integer', description: 'Maximum number of tool calls under this plan' },
      max_amount: { type: 'integer', description: 'Maximum total amount across all calls, in integer minor units (for example cents)' },
      expires_in_seconds: { type: 'integer', description: 'How long the plan stays valid, 60 to 3600 seconds (default 900)' },
    },
  },
};

/**
 * Variant surface (added after the first Claude Code run showed that the client
 * only lets the model call tools that appear in tools/list): a listed meta-tool
 * that routes an inner call through the same gate pipeline. tools/list stays
 * constant for every caller (2026-07-28), and visibility stays per principal.
 */
const CALL_TOOL = {
  name: 'call_tool',
  description: 'Call a tool that you found with search_tools. Pass the tool name and an arguments object that matches the schema search_tools returned.',
  inputSchema: {
    type: 'object', additionalProperties: false, required: ['name', 'arguments'],
    properties: {
      name: { type: 'string', description: 'Tool name returned by search_tools' },
      arguments: { type: 'object', description: 'Arguments for that tool, matching its schema from search_tools' },
    },
  },
};

const sha = (s: string) => createHash('sha256').update(s).digest('base64url');
const text = (t: string, isError = false) => ({ content: [{ type: 'text' as const, text: t }], ...(isError ? { isError: true } : {}) });

interface Plan { id: string; principalKey: string; tools: string[]; maxCalls: number; maxAmount: number; usedCalls: number; usedAmount: number; status: 'approved' | 'pending'; expiresAt: number; policyHash: string; goal: string }
interface Hold { id: string; kind: 'call' | 'plan'; principalKey: string; tool: string; argsHash: string; planId: string; amount: number; status: 'pending' | 'approved' | 'used'; expiresAt: number; policyHash: string; approval?: { approver: string; at: number } }

export class Gate {
  readonly opts: GateOptions;
  readonly policyHash: string;
  private readonly index: any[];
  private readonly byName: Map<string, GateTool>;
  readonly codec = createRequestStateCodec<{ holdId: string }>({ key: randomBytes(32), ttlSeconds: 600 });
  effects = new Map<string, number>();

  constructor(opts: GateOptions) {
    this.opts = opts;
    this.policyHash = sha(canonicalJson(opts.rulebook));
    this.byName = new Map(opts.tools.map((t) => [t.name, t]));
    this.index = buildIndex(opts.tools.map(({ handler, ...t }) => t));
  }

  private log(e: Record<string, unknown>) { this.opts.log?.({ ts: new Date().toISOString(), ...e }); }
  private get state(): StateStore { return this.opts.durability.state; }

  /**
   * 'list' surface (exploratory): tools/list carries the caller's role-visible
   * tools as well. SEP-2567 allows lists to vary by the authorization on the
   * request, not by connection. Token savings then rely on the client's own
   * deferred tool loading.
   */
  listTools(p?: Principal) {
    if (this.opts.surface === 'list') {
      const role = p ? this.opts.roleFor(p) : undefined;
      const visible = resolveRoleAccess(role, this.opts.rulebook.roles, this.index).map((e: any) => this.withPlanArgs(e.name, structuredClone(e.schema)));
      return { tools: [SEARCH_TOOL, DECLARE_TOOL, ...visible] as any[] };
    }
    return { tools: (this.opts.surface === 'call-tool' ? [SEARCH_TOOL, DECLARE_TOOL, CALL_TOOL] : [SEARCH_TOOL, DECLARE_TOOL]) as any[] };
  }

  private withPlanArgs(name: string, schema: any) {
    if (this.opts.advertisePlanArgs !== false && this.opts.rulebook.needsPlan.includes(name)) {
      schema.inputSchema.properties.plan_handle = { type: 'string', description: 'plan_handle returned by declare_intent. This tool needs an approved plan.' };
      schema.inputSchema.properties.hold_id = { type: 'string', description: 'hold_id from a held result, when retrying a call that was held for approval' };
    }
    return schema;
  }

  // ── durable write before dispatch ──────────────────────────────────────────
  private evidenceSeq = 0;
  private async persist(batch: CommitBatch | null, ev: EvidenceInput, wait = true): Promise<boolean> {
    const d = this.opts.durability;
    if (d.kind === 'none') {
      if (batch) { const r = await d.state.commit(batch); if (!r.ok) return false; }
      if (this.opts.buildEvidenceInMemory) { canonicalJson({ ...ev, seq: ++this.evidenceSeq, args: undefined }); sha(canonicalJson(ev.args ?? null)); }
      return true;
    }
    if (d.kind === 'two-files') {
      const w = { wait };
      const [r] = await Promise.all([batch ? d.state.commit(batch, w) : Promise.resolve({ ok: true as const }), wait ? d.evidence.append(ev) : (d.evidence.appendNoWait(ev), Promise.resolve())]);
      return r.ok;
    }
    const staged = batch ? d.state.stage(batch) : { result: { ok: true as const }, record: undefined };
    if (!staged.result.ok) return false;
    const recs = [...(staged.record ? [staged.record] : []), d.evidence.build(ev)];
    if (wait) await d.journal.append(recs);
    else if (this.opts.lazyCompletion) d.journal.appendDeferred(recs);
    else d.journal.appendNoWait(recs);
    return true;
  }

  // ── search_tools (v1.1 ranking, role filter after rank, full schemas) ────
  private search(role: string | undefined, args: Record<string, unknown>) {
    if (typeof args.query !== 'string' || !args.query) return text('search_tools requires a "query" string parameter', true);
    const limit = Math.min(typeof args.limit === 'number' ? args.limit : 5, 10);
    const allowed = new Set(resolveRoleAccess(role, this.opts.rulebook.roles, this.index).map((e: any) => e.name));
    const ranked = scoreAndRank(args.query, this.index, Infinity).filter((e: any) => allowed.has(e.name)).slice(0, limit);
    const tools = ranked.map((e: any) => ({ name: e.name, loaded: false, schema: this.withPlanArgs(e.name, structuredClone(e.schema)) }));
    return text(JSON.stringify({ tools, total_available: allowed.size, showing: tools.length }));
  }

  // ── declare_intent ─────────────────────────────────────────────────────────
  private async declare(p: Principal, role: string | undefined, args: Record<string, unknown>) {
    const decisionId = EvidenceBuffer.newDecisionId();
    const allowedKeys = new Set(['goal', 'tools', 'max_calls', 'max_amount', 'expires_in_seconds']);
    const bad = Object.keys(args).find((k) => !allowedKeys.has(k));
    const intOk = (v: unknown, lo: number, hi: number) => v === undefined || (Number.isSafeInteger(v) && (v as number) >= lo && (v as number) <= hi);
    if (bad || typeof args.goal !== 'string' || args.goal.length > 500 || !Array.isArray(args.tools) || args.tools.length < 1 || args.tools.length > 10
      || !args.tools.every((t) => typeof t === 'string') || new Set(args.tools).size !== args.tools.length
      || !intOk(args.max_calls, 1, 100) || !intOk(args.max_amount, 0, Number.MAX_SAFE_INTEGER) || !intOk(args.expires_in_seconds, 60, 3600)) {
      return text(`Plan rejected: invalid declare_intent arguments. (decision ${decisionId})`, true);
    }
    const tools = args.tools as string[];
    const rb = this.opts.rulebook;
    // A plan can only name tools the caller can already see; unknown or hidden tools are refused without saying which.
    if (!tools.every((t) => this.byName.has(t) && isToolAllowed(t, role, rb.roles))) {
      await this.persist(null, { phase: 'plan', decisionId, principalKey: p.budgetKey, tool: 'declare_intent', args, outcome: 'deny', rulesFired: ['plan.tool_not_visible'], policyHash: this.policyHash });
      return text(`Plan denied. (decision ${decisionId})`, true);
    }
    const capCalls = Math.min(...tools.map((t) => rb.caps[t]?.perPlanCalls ?? 100));
    const capAmount = Math.min(...tools.map((t) => rb.caps[t]?.perPlanAmount ?? Number.MAX_SAFE_INTEGER));
    const maxCalls = (args.max_calls as number | undefined) ?? capCalls;
    const maxAmount = (args.max_amount as number | undefined) ?? capAmount;
    const withinCaps = maxCalls <= capCalls && maxAmount <= capAmount;
    const handle = `pln_${randomBytes(24).toString('base64url')}`;
    const plan: Plan = { id: `plan_${randomUUID().slice(0, 12)}`, principalKey: p.budgetKey, tools, maxCalls, maxAmount, usedCalls: 0, usedAmount: 0, status: withinCaps ? 'approved' : 'pending', expiresAt: Date.now() + 1000 * ((args.expires_in_seconds as number | undefined) ?? 900), policyHash: this.policyHash, goal: String(args.goal) };
    const put: Record<string, unknown> = { [`plan:${sha(handle)}`]: plan };
    let hold: Hold | undefined;
    if (!withinCaps) {
      hold = { id: `hold_${randomUUID().slice(0, 12)}`, kind: 'plan', principalKey: p.budgetKey, tool: 'declare_intent', argsHash: sha(canonicalJson(args)), planId: plan.id, amount: maxAmount, status: 'pending', expiresAt: Date.now() + 24 * 3600_000, policyHash: this.policyHash };
      put[`hold:${hold.id}`] = { ...hold, planKey: `plan:${sha(handle)}` };
    }
    await this.persist({ expect: { [`plan:${sha(handle)}`]: 0 }, put }, { phase: 'plan', decisionId, principalKey: p.budgetKey, tool: 'declare_intent', args, outcome: withinCaps ? 'allow' : 'hold', rulesFired: [withinCaps ? 'plan.within_auto_caps' : 'plan.above_auto_caps'], planId: plan.id, holdId: hold?.id, policyHash: this.policyHash, facts: { maxCalls, maxAmount, capCalls, capAmount } });
    this.log({ event: 'plan', decisionId, planId: plan.id, status: plan.status, tools, maxCalls, maxAmount, holdId: hold?.id });
    return text(JSON.stringify(withinCaps
      ? { status: 'approved', plan_handle: handle, tools, max_calls: maxCalls, max_amount: maxAmount, expires_at: new Date(plan.expiresAt).toISOString() }
      : { status: 'held', plan_handle: handle, hold_id: hold!.id, message: 'This plan is above the automatic approval limits and is held for a person to approve. The plan_handle works once it is approved.' }));
  }

  // ── tools/call ─────────────────────────────────────────────────────────────
  /** Fail closed (D9, enforce mode): if a decision can't be recorded, refuse without dispatching and without internal detail on the wire. */
  async call(p: Principal, name: string, rawArgs: Record<string, unknown>, ctx?: ServerContext): Promise<any> {
    try {
      return await this.callInner(p, name, rawArgs, ctx);
    } catch (err) {
      this.log({ event: 'fail_closed', tool: name, error: (err as Error).name });
      return text('Refused: the gate cannot record decisions right now. Try again later.', true);
    }
  }

  private async callInner(p: Principal, name: string, rawArgs: Record<string, unknown>, ctx?: ServerContext): Promise<any> {
    const role = this.opts.roleFor(p);
    if (name === 'search_tools') return this.search(role, rawArgs);
    if (name === 'declare_intent') return this.declare(p, role, rawArgs);
    if (name === 'call_tool' && this.opts.surface === 'call-tool') {
      const inner = rawArgs.name, innerArgs = rawArgs.arguments;
      const extra = Object.keys(rawArgs).filter((k) => k !== 'name' && k !== 'arguments');
      if (typeof inner !== 'string' || inner === 'call_tool' || extra.length || (innerArgs !== undefined && (typeof innerArgs !== 'object' || innerArgs === null || Array.isArray(innerArgs)))) {
        return text('call_tool requires {"name": string, "arguments": object}.', true);
      }
      return this.call(p, inner, (innerArgs ?? {}) as Record<string, unknown>, ctx);
    }
    const rb = this.opts.rulebook;
    const decisionId = EvidenceBuffer.newDecisionId();
    const tool = this.byName.get(name);
    if (!tool || !isToolAllowed(name, role, rb.roles)) {
      await this.persist(null, { phase: 'denied', decisionId, principalKey: p.budgetKey, tool: name, outcome: 'deny', rulesFired: ['role.not_allowed'], policyHash: this.policyHash });
      this.log({ event: 'decision', decisionId, tool: name, outcome: 'deny', rule: 'role.not_allowed' });
      return text(`Unknown tool: ${name}`, true);
    }
    const { plan_handle, hold_id, ...args } = rawArgs as Record<string, unknown>;
    // Strict arguments: declared keys only, exact types, safe non-negative integer amounts.
    const props = tool.inputSchema.properties;
    const typeOk = (v: unknown, s: any) => s?.type === 'string' ? typeof v === 'string' : s?.type === 'integer' ? Number.isSafeInteger(v) : s?.type === 'number' ? typeof v === 'number' && Number.isFinite(v) : s?.type === 'boolean' ? typeof v === 'boolean' : true;
    const amountKey = rb.amountArg[name];
    const badArg = Object.keys(args).find((k) => !(k in props) || !typeOk(args[k], props[k]))
      ?? (tool.inputSchema.required ?? []).find((k) => !(k in args))
      ?? (amountKey && (!Number.isSafeInteger(args[amountKey]) || (args[amountKey] as number) < 0) ? amountKey : undefined);
    if (badArg) {
      await this.persist(null, { phase: 'denied', decisionId, principalKey: p.budgetKey, tool: name, args, outcome: 'deny', rulesFired: ['args.invalid'], policyHash: this.policyHash });
      return text(`Refused: invalid arguments. (decision ${decisionId})`, true);
    }
    const amount = amountKey ? (args[amountKey] as number) : 0;

    if (!rb.needsPlan.includes(name)) {
      if (!(await this.persist(null, { phase: 'authorized', decisionId, principalKey: p.budgetKey, tool: name, args, outcome: 'allow', rulesFired: ['plan.not_required'], policyHash: this.policyHash }))) return text(`Refused. (decision ${decisionId})`, true);
      return this.dispatch(tool, p, args, decisionId, null);
    }

    // Retry of a held call: hold_id (poll) or MRTR requestState
    const stateHold = ctx?.mcpReq.requestState<{ holdId: string }>()?.holdId;
    const holdId = (typeof hold_id === 'string' ? hold_id : undefined) ?? stateHold;
    if (holdId) return this.resumeHold(p, tool, args, holdId, amount, decisionId, ctx);

    if (typeof plan_handle !== 'string') {
      await this.persist(null, { phase: 'denied', decisionId, principalKey: p.budgetKey, tool: name, args, outcome: 'deny', rulesFired: ['plan.required'], policyHash: this.policyHash });
      this.log({ event: 'decision', decisionId, tool: name, outcome: 'deny', rule: 'plan.required' });
      return text(PLAN_REQUIRED_TEXT(decisionId), true);
    }
    const planKey = `plan:${sha(plan_handle)}`;
    const cur = this.state.get<Plan>(planKey);
    const plan = cur?.value;
    const refusePlan = async (rule: string, msg: string) => {
      await this.persist(null, { phase: 'denied', decisionId, principalKey: p.budgetKey, tool: name, args, outcome: 'deny', rulesFired: [rule], planId: plan?.id, policyHash: this.policyHash });
      this.log({ event: 'decision', decisionId, tool: name, outcome: 'deny', rule });
      return text(`${msg} (decision ${decisionId})`, true);
    };
    if (!plan || plan.principalKey !== p.budgetKey) return refusePlan('plan.unknown_or_other_principal', 'Refused: plan_handle is not valid for this caller. Call declare_intent to get a new plan.');
    if (plan.status !== 'approved') return refusePlan('plan.pending_approval', 'Refused: this plan is still waiting for approval.');
    if (plan.expiresAt < Date.now() || plan.policyHash !== this.policyHash) return refusePlan('plan.expired_or_policy_changed', 'Refused: this plan has expired. Call declare_intent to get a new plan.');
    if (!plan.tools.includes(name)) return refusePlan('plan.tool_not_in_plan', 'Refused: this tool is not in the plan. Call declare_intent with a plan that includes it.');
    if (plan.usedCalls + 1 > plan.maxCalls || plan.usedAmount + amount > plan.maxAmount) return refusePlan('plan.budget_exceeded', 'Refused: this call would exceed the plan limits.');

    const perCall = rb.caps[name]?.perCallAmount;
    if (perCall !== undefined && amount > perCall) return this.createHold(p, tool, args, plan, planKey, amount, decisionId, ctx);

    // Reserve plan budget atomically (CAS on the plan version), journal + evidence durable before dispatch.
    const opId = `op_${randomUUID()}`;
    const batch: CommitBatch = { expect: { [planKey]: cur!.version }, put: { [planKey]: { ...plan, usedCalls: plan.usedCalls + 1, usedAmount: plan.usedAmount + amount }, [`op:${opId}`]: { status: 'reserved', planKey, amount, decisionId } } };
    const ok = await this.persist(batch, { phase: 'authorized', decisionId, principalKey: p.budgetKey, tool: name, args, outcome: 'allow', rulesFired: ['plan.within_budget'], planId: plan.id, policyHash: this.policyHash, facts: { amount, usedAmount: plan.usedAmount, maxAmount: plan.maxAmount } });
    if (!ok) return refusePlan('plan.concurrent_conflict', 'Refused: concurrent update, retry.');
    return this.dispatch(tool, p, args, decisionId, opId);
  }

  private async createHold(p: Principal, tool: GateTool, args: Record<string, unknown>, plan: Plan, planKey: string, amount: number, decisionId: string, ctx?: ServerContext) {
    const argsHash = sha(canonicalJson({ tool: tool.name, args }));
    // Idempotent: the same caller re-sending the same held call gets the same hold back.
    const dedupeKey = `holdidx:${sha(p.budgetKey + argsHash)}`;
    const existing = this.state.get<{ holdId: string }>(dedupeKey)?.value?.holdId;
    let hold = existing ? this.state.get<Hold>(`hold:${existing}`)?.value : undefined;
    if (!hold || hold.status === 'used') {
      hold = { id: `hold_${randomUUID().slice(0, 12)}`, kind: 'call', principalKey: p.budgetKey, tool: tool.name, argsHash, planId: plan.id, amount, status: 'pending', expiresAt: Date.now() + 24 * 3600_000, policyHash: this.policyHash };
      await this.persist({ put: { [`hold:${hold.id}`]: { ...hold, planKey }, [dedupeKey]: { holdId: hold.id } } }, { phase: 'held', decisionId, principalKey: p.budgetKey, tool: tool.name, args, outcome: 'hold', rulesFired: ['call.above_per_call_cap'], planId: plan.id, holdId: hold.id, policyHash: this.policyHash, facts: { amount, perCallAmount: this.opts.rulebook.caps[tool.name]?.perCallAmount } });
    }
    this.log({ event: 'decision', decisionId, tool: tool.name, outcome: 'hold', holdId: hold.id });
    return this.heldResult(hold, decisionId, ctx);
  }

  private async heldResult(hold: Hold, decisionId: string, ctx?: ServerContext) {
    const mode = this.opts.holdMode ?? 'poll';
    const caps = (ctx?.mcpReq.envelope as any)?.['io.modelcontextprotocol/clientCapabilities'];
    const useMrtr = mode === 'mrtr' || (mode === 'auto' && ctx?.mcpReq.envelope && caps?.elicitation);
    if (useMrtr && ctx) {
      return inputRequired({
        requestState: await this.codec.mint({ holdId: hold.id }),
        inputRequests: { approval: inputRequired.elicit({ message: `This call is held for approval (${hold.id}). Choose Continue after an approver has approved it.`, requestedSchema: { type: 'object', properties: { continue: { type: 'boolean' } }, required: ['continue'] } as any }) },
      });
    }
    return text(JSON.stringify({ status: 'held', hold_id: hold.id, decision: decisionId, message: `Held for approval. After it is approved, call ${hold.tool} again with exactly the same arguments plus hold_id "${hold.id}".` }));
  }

  private async resumeHold(p: Principal, tool: GateTool, args: Record<string, unknown>, holdId: string, amount: number, decisionId: string, ctx?: ServerContext) {
    const hk = `hold:${holdId}`;
    const cur = this.state.get<Hold & { planKey: string }>(hk);
    const h = cur?.value;
    const refuse = async (rule: string, msg: string) => {
      await this.persist(null, { phase: 'denied', decisionId, principalKey: p.budgetKey, tool: tool.name, args, outcome: 'deny', rulesFired: [rule], holdId, policyHash: this.policyHash });
      this.log({ event: 'decision', decisionId, tool: tool.name, outcome: 'deny', rule, holdId });
      return text(`${msg} (decision ${decisionId})`, true);
    };
    if (!h || h.kind !== 'call' || h.principalKey !== p.budgetKey || h.tool !== tool.name || h.argsHash !== sha(canonicalJson({ tool: tool.name, args }))) return refuse('hold.not_found_for_caller_and_args', 'Refused: hold not found for this caller and these arguments.');
    if (h.status === 'used') return refuse('hold.already_used', 'Refused: this hold was already used.');
    if (h.expiresAt < Date.now() || h.policyHash !== this.policyHash) return refuse('hold.expired', 'Refused: this hold has expired.');
    if (h.status === 'pending') return this.heldResult(h, decisionId, ctx);
    const pc = this.state.get<Plan>(h.planKey)!;
    const plan = pc.value;
    if (plan.usedCalls + 1 > plan.maxCalls || plan.usedAmount + amount > plan.maxAmount) return refuse('plan.budget_exceeded', 'Refused: this call would exceed the plan limits.');
    const opId = `op_${randomUUID()}`;
    const ok = await this.persist({ expect: { [hk]: cur!.version, [h.planKey]: pc.version }, put: { [hk]: { ...h, status: 'used' }, [h.planKey]: { ...plan, usedCalls: plan.usedCalls + 1, usedAmount: plan.usedAmount + amount }, [`op:${opId}`]: { status: 'reserved', planKey: h.planKey, amount, decisionId } } },
      { phase: 'authorized', decisionId, principalKey: p.budgetKey, tool: tool.name, args, outcome: 'allow', rulesFired: ['hold.approved'], planId: plan.id, holdId, policyHash: this.policyHash, facts: { amount, approver: h.approval?.approver } });
    if (!ok) return refuse('hold.concurrent_conflict', 'Refused: concurrent update, retry.');
    return this.dispatch(tool, p, args, decisionId, opId);
  }

  private async dispatch(tool: GateTool, p: Principal, args: Record<string, unknown>, decisionId: string, opId: string | null) {
    try {
      const result = await tool.handler(args, { principal: p, decisionId });
      this.effects.set(tool.name, (this.effects.get(tool.name) ?? 0) + 1);
      void this.persist(opId ? { put: { [`op:${opId}`]: { status: 'committed', decisionId } } } : null, { phase: 'completed', decisionId, principalKey: p.budgetKey, tool: tool.name, outcome: 'allow', rulesFired: [], policyHash: this.policyHash }, false);
      this.log({ event: 'decision', decisionId, tool: tool.name, outcome: 'allow', dispatched: true });
      return typeof result === 'string' ? text(result) : result;
    } catch (err) {
      // Uncertain outcome: the reservation stays charged until reconciled.
      void this.persist(opId ? { put: { [`op:${opId}`]: { status: 'uncertain', decisionId } } } : null, { phase: 'uncertain', decisionId, principalKey: p.budgetKey, tool: tool.name, outcome: 'allow', rulesFired: ['dispatch.uncertain'], policyHash: this.policyHash }, false);
      return text(`Tool "${tool.name}" failed. (decision ${decisionId})`, true);
    }
  }

  /** Out-of-band approval: single use, bound to the hold's principal, arguments and policy. */
  async approve(holdId: string, approver: string): Promise<{ ok: boolean; reason?: string }> {
    const hk = `hold:${holdId}`;
    const cur = this.state.get<Hold & { planKey: string }>(hk);
    if (!cur) return { ok: false, reason: 'unknown hold' };
    const h = cur.value;
    if (h.status !== 'pending') return { ok: false, reason: `hold is ${h.status}` };
    if (h.expiresAt < Date.now() || h.policyHash !== this.policyHash) return { ok: false, reason: 'hold expired or policy changed' };
    const put: Record<string, unknown> = { [hk]: { ...h, status: h.kind === 'plan' ? 'used' : 'approved', approval: { approver, at: Date.now() } } };
    if (h.kind === 'plan') { const pc = this.state.get<Plan>(h.planKey)!; put[h.planKey] = { ...pc.value, status: 'approved' }; }
    const decisionId = EvidenceBuffer.newDecisionId();
    const ok = await this.persist({ expect: { [hk]: cur.version }, put }, { phase: 'approval', decisionId, principalKey: h.principalKey, tool: h.tool, outcome: 'allow', rulesFired: ['approval.granted'], holdId, planId: h.planId, policyHash: this.policyHash, facts: { approver, amount: h.amount } });
    this.log({ event: 'approval', holdId, approver, ok });
    return ok ? { ok: true } : { ok: false, reason: 'concurrent update' };
  }

  pendingHolds(): Hold[] {
    const out: Hold[] = [];
    for (const [k, v] of (this.state as any).view as Map<string, { value: any }>) if (k.startsWith('hold:') && v.value.status === 'pending') out.push(v.value);
    return out;
  }

  /** SDK 2 server factory for createMcpHandler / serveStdio. Build the gate once; this runs per request/connection. */
  factory(resolvePrincipal: (ctx: ServerContext) => Principal | null) {
    return (fctx?: { era?: string }) => {
      const s = new Server({ name: 'mcpack-phase16-gate', version: '0.0.0' }, { capabilities: { tools: {} }, requestState: { verify: this.codec.verify } } as any);
      s.oninitialized = () => this.log({ event: 'initialize', era: 'legacy', note: '2025-era initialize handshake' });
      const meta = (ctx: ServerContext) => {
        const env = ctx.mcpReq.envelope as any;
        return { era: env ? 'modern' : 'legacy', protocolVersion: env?.['io.modelcontextprotocol/protocolVersion'] ?? null, mcpProtocolVersionHeader: ctx.http?.req?.headers.get('mcp-protocol-version') ?? null, clientInfo: env?.['io.modelcontextprotocol/clientInfo'] ?? s.getClientVersion?.() ?? null };
      };
      s.setRequestHandler('tools/list', async (_r: any, ctx: ServerContext) => { this.log({ event: 'request', method: 'tools/list', factoryEra: fctx?.era, ...meta(ctx) }); return this.listTools(resolvePrincipal(ctx) ?? undefined); });
      s.setRequestHandler('tools/call', async (req: any, ctx: ServerContext) => {
        const p = resolvePrincipal(ctx);
        this.log({ event: 'request', method: 'tools/call', tool: req.params.name, factoryEra: fctx?.era, ...meta(ctx), principal: p?.subject ?? null });
        if (!p) return text('Unauthorized', true);
        return this.call(p, req.params.name, (req.params.arguments ?? {}) as Record<string, unknown>, ctx);
      });
      return s;
    };
  }
}
