/**
 * The `declare_intent` tool (ADR-003 §3; D-18-01): its definition, strict
 * request validation and the wire results.
 *
 * - Limits are per tool on the wire (G1):
 *   `limits: { <tool>: { max_calls?, max_measure? } }`, the measure in the
 *   tool's own unit.
 * - A composite target is a `string[]`, one entry per part (D-18-35).
 * - An approved result echoes only the limits and targets the agent sent;
 *   no cap value ever reaches the wire (RT-08, PH-5).
 * - Every refusal reads the same: `Plan denied.` plus a random decision ID.
 *   It never says which tool, limit or rule (TM-19).
 *
 * @since v2.0 (Phase 18)
 */
import type { CallToolResult } from '@modelcontextprotocol/server';
import { PERSISTED_LIMITS } from '../contracts.js';
import type { PlanRequest } from '../engine/risk-engine.js';
import type { ToolDefinition } from '../types.js';

/** Most tools one plan may name (ADR-003 §3). */
export const MAX_PLAN_TOOLS = 10;
/** Upper bound of a requested limit, calls or measure. */
export const MAX_PLAN_LIMIT = 1_000_000_000;
/** Upper bound of `expires_in_seconds` (7 days). */
export const MAX_PLAN_EXPIRES_SECONDS = 7 * 24 * 3600;

/** The fixed text of every `declare_intent` refusal. */
export const PLAN_DENIED_TEXT = 'Plan denied.';

/** The fixed text of a held plan. */
export const PLAN_HELD_TEXT =
  'This plan is waiting for approval. Calls that pass this plan_handle are refused until a person approves it.';

/** Freeze `value` and every object inside it. */
function deepFreeze<T extends object>(value: T): T {
  for (const key of Reflect.ownKeys(value)) {
    const child: unknown = (value as Record<PropertyKey, unknown>)[key];
    if (typeof child === 'object' && child !== null) deepFreeze(child);
  }
  return Object.freeze(value);
}

/**
 * The `declare_intent` definition. Frozen.
 *
 * @since v2.0 (Phase 18)
 */
export const DECLARE_INTENT_DEFINITION: ToolDefinition = deepFreeze({
  name: 'declare_intent',
  description:
    'Declare a plan before calling tools that need one. Give your goal, the tools you will use and, per tool, ' +
    'your limits. Returns a plan_handle: pass it in the plan_handle argument of each call under the plan. ' +
    'Give max_calls for every tool: a plan without it may be denied.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['goal', 'tools'],
    properties: {
      goal: { type: 'string', maxLength: PERSISTED_LIMITS.goalChars, description: 'What you are trying to do, in a sentence.' },
      tools: {
        type: 'array',
        minItems: 1,
        maxItems: MAX_PLAN_TOOLS,
        uniqueItems: true,
        items: { type: 'string' },
        description: 'The tools the plan will call.',
      },
      limits: {
        type: 'object',
        description: 'Per tool: the most calls, and the most measure, in the tool\'s unit, the plan may use.',
        additionalProperties: {
          type: 'object',
          additionalProperties: false,
          properties: {
            max_calls: { type: 'integer', minimum: 1, maximum: MAX_PLAN_LIMIT, description: 'Most calls of this tool.' },
            max_measure: {
              type: 'integer',
              minimum: 0,
              maximum: MAX_PLAN_LIMIT,
              description: 'Most measure, in the tool\'s unit, across this tool\'s calls.',
            },
          },
        },
      },
      expires_in_seconds: { type: 'integer', minimum: 1, maximum: MAX_PLAN_EXPIRES_SECONDS },
      targets: {
        type: 'object',
        description:
          'Per tool, what the plan may act on. A target made of several arguments is a list of strings, one per part.',
        additionalProperties: {
          type: 'array',
          maxItems: PERSISTED_LIMITS.planTargets,
          items: { anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] },
        },
      },
    },
  },
});

const REQUEST_KEYS: ReadonlySet<string> = new Set(['goal', 'tools', 'limits', 'expires_in_seconds', 'targets']);
const LIMIT_KEYS: ReadonlySet<string> = new Set(['max_calls', 'max_measure']);
/** Parts of one composite target, at most. */
const MAX_TARGET_PARTS = 16;

function isPlain(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Own data properties only; an accessor or a symbol key refuses. */
function ownEntries(value: Record<string, unknown>): [string, unknown][] | undefined {
  const out: [string, unknown][] = [];
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string') return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
    if (!('value' in descriptor)) return undefined;
    out.push([key, descriptor.value]);
  }
  return out;
}

const isBoundedInt = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;

const fitsTarget = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && Buffer.byteLength(value, 'utf8') <= PERSISTED_LIMITS.targetBytes;

/**
 * Strictly validate a `declare_intent` request (ADR-003 §3): unknown keys
 * refused at every level, a bounded goal, 1 to 10 unique tool names, integer
 * limits within bounds and only for named tools, at most 10 targets per named
 * tool, each part at most 128 bytes. Undefined for anything else.
 *
 * @since v2.0 (Phase 18)
 */
export function parsePlanRequest(raw: unknown): PlanRequest | undefined {
  if (!isPlain(raw)) return undefined;
  const entries = ownEntries(raw);
  if (entries === undefined) return undefined;
  const fields = new Map(entries);
  for (const key of fields.keys()) if (!REQUEST_KEYS.has(key)) return undefined;

  const goal = fields.get('goal');
  if (typeof goal !== 'string' || [...goal].length > PERSISTED_LIMITS.goalChars) return undefined;

  const tools = fields.get('tools');
  if (!Array.isArray(tools) || tools.length < 1 || tools.length > MAX_PLAN_TOOLS) return undefined;
  if (!tools.every((t) => typeof t === 'string' && t.length > 0)) return undefined;
  if (new Set(tools).size !== tools.length) return undefined;
  const named = new Set(tools as string[]);

  let limits: Record<string, { max_calls?: number; max_measure?: number }> | undefined;
  if (fields.has('limits')) {
    const rawLimits = fields.get('limits');
    if (!isPlain(rawLimits)) return undefined;
    const limitEntries = ownEntries(rawLimits);
    if (limitEntries === undefined) return undefined;
    limits = Object.create(null) as Record<string, { max_calls?: number; max_measure?: number }>;
    for (const [tool, value] of limitEntries) {
      if (!named.has(tool) || !isPlain(value)) return undefined;
      const inner = ownEntries(value);
      if (inner === undefined) return undefined;
      const limit: { max_calls?: number; max_measure?: number } = {};
      for (const [key, n] of inner) {
        if (!LIMIT_KEYS.has(key)) return undefined;
        if (key === 'max_calls' && !isBoundedInt(n, 1, MAX_PLAN_LIMIT)) return undefined;
        if (key === 'max_measure' && !isBoundedInt(n, 0, MAX_PLAN_LIMIT)) return undefined;
        limit[key as 'max_calls' | 'max_measure'] = n as number;
      }
      limits[tool] = Object.freeze(limit);
    }
  }

  const expires = fields.get('expires_in_seconds');
  if (expires !== undefined && !isBoundedInt(expires, 1, MAX_PLAN_EXPIRES_SECONDS)) return undefined;

  let targets: Record<string, (string | readonly string[])[]> | undefined;
  if (fields.has('targets')) {
    const rawTargets = fields.get('targets');
    if (!isPlain(rawTargets)) return undefined;
    const targetEntries = ownEntries(rawTargets);
    if (targetEntries === undefined) return undefined;
    targets = Object.create(null) as Record<string, (string | readonly string[])[]>;
    for (const [tool, list] of targetEntries) {
      if (!named.has(tool) || !Array.isArray(list)) return undefined;
      if (list.length < 1 || list.length > PERSISTED_LIMITS.planTargets) return undefined;
      const values: (string | readonly string[])[] = [];
      for (const item of list as unknown[]) {
        if (Array.isArray(item)) {
          if (item.length < 1 || item.length > MAX_TARGET_PARTS || !item.every(fitsTarget)) return undefined;
          values.push(Object.freeze([...(item as string[])]));
        } else if (fitsTarget(item)) {
          values.push(item);
        } else {
          return undefined;
        }
      }
      targets[tool] = values;
    }
  }

  return Object.freeze({
    goal,
    tools: Object.freeze([...(tools as string[])]),
    ...(limits === undefined ? {} : { limits: Object.freeze(limits) }),
    ...(expires === undefined ? {} : { expires_in_seconds: expires as number }),
    ...(targets === undefined ? {} : { targets: Object.freeze(targets) }),
  });
}

/**
 * What `declare_intent` returns (ADR-004 `PlanResult`, per tool after G1).
 * `approved` echoes only what the agent sent.
 *
 * @since v2.0 (Phase 18)
 */
export type PlanResult =
  | {
      readonly status: 'approved';
      readonly plan_handle: string;
      readonly tools: readonly string[];
      readonly limits?: Readonly<Record<string, { readonly max_calls?: number; readonly max_measure?: number }>>;
      readonly targets?: Readonly<Record<string, readonly (string | readonly string[])[]>>;
      readonly expires_at: string;
    }
  | { readonly status: 'held'; readonly plan_handle: string; readonly hold_id: string; readonly message: string };

/** The wire form of an approved or held plan: its JSON as one text block. */
export function planResultToWire(result: PlanResult): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(result) }] };
}

/**
 * The one `declare_intent` refusal: fixed text plus the decision ID.
 *
 * @since v2.0 (Phase 18)
 */
export function planDenied(decisionId: string): CallToolResult {
  return { content: [{ type: 'text', text: `${PLAN_DENIED_TEXT} (decision ${decisionId})` }], isError: true };
}

/**
 * The approved result, from the request: only the limits and targets the
 * agent sent, as it sent them.
 */
export function approvedResult(request: PlanRequest, handle: string, expiresAt: number): PlanResult {
  return {
    status: 'approved',
    plan_handle: handle,
    tools: [...request.tools],
    ...(request.limits === undefined ? {} : { limits: { ...request.limits } }),
    ...(request.targets === undefined ? {} : { targets: { ...request.targets } }),
    expires_at: new Date(expiresAt).toISOString(),
  };
}
