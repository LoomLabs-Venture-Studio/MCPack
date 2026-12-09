import type {
  EmbeddingProvider,
  MCPackConfig,
  ToolDefinition,
  ToolIndexEntry,
  ToolCallResult,
  SearchContext,
  SearchToolResponse,
  SearchResult,
  AnalyticsOptions,
  AnalyticsSnapshot,
} from './types.js';
import { buildIndex } from './index-builder.js';
import { scoreAndRank, keywordScoreForEntry } from './search.js';
import { HandleStore, SESSION_HANDLE_PREFIX } from './handles.js';
import { resolveRoleAccess } from './roles.js';
import { AnalyticsStore } from './analytics-store.js';
import { createAnalyticsView } from './evidence/analytics-view.js';
import type { AnalyticsView } from './evidence/analytics-view.js';
import { buildIndexingString } from './semantic-index-builder.js';
import {
  cosineSimilarity,
  minMaxNormalize,
  combineHybrid,
} from './hybrid-scoring.js';

// ─── search_tools arguments ─────────────────────────────────────────────────

/**
 * The one error text for `search_tools` arguments that break its contract:
 * an unknown key, a wrong type, a query out of bounds, a bad `tools` list,
 * both `query` and `tools`, or neither (D-17-25, fixes P-12's `search_tools`
 * part). Fixed: it echoes nothing the caller sent.
 *
 * @since v2.0 (Phase 17)
 */
export const SEARCH_ARGS_ERROR =
  'search_tools: invalid arguments. Pass "query" (a string of 1 to 1024 characters) or "tools" ' +
  '(a list of tool names whose full schemas to fetch again), not both. Optional: "limit" (a number), ' +
  '"detail" ("names", "descriptions" or "full"; only with "query") and "session_handle" ("new" or a ' +
  'handle from an earlier response). No other arguments are accepted.';

const MAX_QUERY_LENGTH = 1024;
const DEFAULT_LIMIT = 5;
const DEFAULT_MAX_RESULTS = 10;
/** The `session_handle` value that asks for a fresh session handle. */
const NEW_SESSION_HANDLE = 'new';
const SEARCH_ARG_NAMES: ReadonlySet<string> = new Set(['query', 'limit', 'detail', 'session_handle', 'tools']);

/** How much `search_tools` returns per tool. */
type DetailLevel = 'names' | 'descriptions' | 'full';

/** Validated `search_tools` arguments: a ranked query or an explicit re-fetch by name. */
type SearchArgs =
  | {
      readonly kind: 'query';
      readonly query: string;
      readonly limit: number;
      readonly detail: DetailLevel;
      readonly sessionHandle: string | undefined;
    }
  | {
      readonly kind: 'refetch';
      readonly names: readonly string[];
      readonly sessionHandle: string | undefined;
    };

/** Names of the tools whose schemas were delivered in full under one session. */
interface DeliveredSchemas {
  has(name: string): boolean;
  add(name: string): unknown;
}

/** A resolved session handle and its delivered-schema set. */
interface HandleSession {
  readonly handle: string;
  readonly delivered: Set<string>;
}

// ─── Helpers ────────────────────────────────────────────────────────────────

function errorResult(message: string): ToolCallResult {
  return { content: [{ type: 'text', text: message }], isError: true };
}

function jsonResult(response: SearchToolResponse): ToolCallResult {
  return { content: [{ type: 'text', text: JSON.stringify(response) }] };
}

/**
 * The client's limit (default 5) rounded down and clamped to [1, maxResults].
 * Unclamped, a negative limit sliced from the end of the ranked list and
 * returned more than maxResults schemas. A non-number or NaN counts as not
 * given (the v1.1 rule; the v2 path refuses both before getting here).
 */
function clampLimit(value: unknown, maxResults: number): number {
  const requested = typeof value === 'number' && !Number.isNaN(value) ? Math.floor(value) : DEFAULT_LIMIT;
  return Math.min(Math.max(requested, 1), maxResults);
}

/** Freeze `value` and every object inside it. */
function deepFreeze<T extends object>(value: T): T {
  for (const key of Reflect.ownKeys(value)) {
    const child: unknown = (value as Record<PropertyKey, unknown>)[key];
    if (typeof child === 'object' && child !== null) deepFreeze(child);
  }
  Object.freeze(value);
  return value;
}

/** Run `next` on a value now, or once it resolves. Keeps the no-vectors path synchronous. */
function whenReady<T, R>(value: T | Promise<T>, next: (ready: T) => R): R | Promise<R> {
  return value instanceof Promise ? value.then(next) : next(value);
}

/**
 * Validate `search_tools` arguments strictly. Every own key must be a known
 * argument held as an own, enumerable data property: a symbol key, an
 * accessor or a non-enumerable property refuses the arguments, even for a
 * known name (17-07 decision 9; QA W4-L2). A polluted `Object.prototype`
 * contributes nothing. Returns `undefined` for anything outside the contract.
 */
function parseSearchArgs(args: unknown, maxResults: number): SearchArgs | undefined {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return undefined;
  const values = new Map<string, unknown>();
  for (const key of Reflect.ownKeys(args)) {
    if (typeof key !== 'string' || !SEARCH_ARG_NAMES.has(key)) return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(args, key)!;
    if (!('value' in descriptor) || descriptor.enumerable !== true) return undefined;
    values.set(key, descriptor.value);
  }
  const query = values.get('query');
  const limit = values.get('limit');
  const detail = values.get('detail');
  const sessionHandle = values.get('session_handle');
  const tools = values.get('tools');

  if (sessionHandle !== undefined && typeof sessionHandle !== 'string') return undefined;
  if (limit !== undefined && (typeof limit !== 'number' || Number.isNaN(limit))) return undefined;
  if (detail !== undefined && detail !== 'names' && detail !== 'descriptions' && detail !== 'full') return undefined;

  if (tools !== undefined) {
    // A re-fetch always returns full schemas, so it takes no query and no lighter detail level.
    if (query !== undefined || (detail !== undefined && detail !== 'full')) return undefined;
    const names = parseToolNames(tools, maxResults);
    return names === undefined ? undefined : { kind: 'refetch', names, sessionHandle };
  }
  if (typeof query !== 'string' || query.length === 0 || query.length > MAX_QUERY_LENGTH) return undefined;
  return {
    kind: 'query',
    query,
    limit: clampLimit(limit, maxResults),
    detail: detail ?? 'full',
    sessionHandle,
  };
}

/** A non-empty array of at most `maxResults` strings, duplicates dropped; else `undefined`. */
function parseToolNames(value: unknown, maxResults: number): string[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > maxResults) return undefined;
  const names: string[] = [];
  for (let i = 0; i < value.length; i++) {
    if (!Object.hasOwn(value, i)) return undefined;
    const name: unknown = value[i];
    if (typeof name !== 'string') return undefined;
    if (!names.includes(name)) names.push(name);
  }
  return names;
}

// ─── MCPackEngine ───────────────────────────────────────────────────────────

/**
 * Core engine that composes the leaf modules (index-builder, search, roles,
 * the handle store) into a single integration point. Transport-agnostic: the
 * gate supplies the caller's role and budget key with each call.
 *
 * Internal to the package -- not exported from src/index.ts.
 * Used by both wrap mode (Phase 2) and build mode (Phase 3).
 */
export class MCPackEngine {
  private readonly config: MCPackConfig;
  private readonly index: ToolIndexEntry[];
  /** v2 session handles (`ses_`), bound to the caller's budget key; each holds its delivered-schema set. */
  private readonly handles: HandleStore<Set<string>>;
  /**
   * The v2 `search_tools` definition: `query` or `tools`, plus `limit`,
   * `detail` and `session_handle`; no other arguments (`additionalProperties:
   * false`). Frozen.
   *
   * @since v2.0 (Phase 17)
   */
  public readonly searchToolDefinition: ToolDefinition;

  /** Tools whose returned schemas advertise `plan_handle` (18-08); set once by the gate. */
  private planHandleTools: ReadonlySet<string> = new Set();
  /** The advertised schema per tool, built once. */
  private readonly advertisedSchemas = new Map<string, ToolDefinition>();

  /**
   * Advertise the reserved `plan_handle` argument in the schemas
   * `search_tools` returns for these tools, the ones that need a plan
   * (ADR-003 §6, D-18-17). The stored index is unchanged.
   *
   * @since v2.0 (Phase 18)
   */
  advertisePlanHandle(tools: Iterable<string>): void {
    this.planHandleTools = new Set(tools);
    this.advertisedSchemas.clear();
  }

  /** A tool's schema as returned: with `plan_handle` added for a tool that needs a plan. */
  private advertised(schema: ToolDefinition): ToolDefinition {
    if (!this.planHandleTools.has(schema.name)) return schema;
    let out = this.advertisedSchemas.get(schema.name);
    if (out === undefined) {
      const copy = structuredClone(schema);
      const input = copy.inputSchema as { properties?: Record<string, unknown> } & Record<string, unknown>;
      out = deepFreeze<ToolDefinition>({
        ...copy,
        inputSchema: {
          ...input,
          properties: {
            ...(input.properties ?? {}),
            plan_handle: {
              type: 'string',
              description: 'The plan_handle declare_intent returned for a plan that includes this tool.',
            },
          },
        } as unknown as ToolDefinition['inputSchema'],
      });
      this.advertisedSchemas.set(schema.name, out);
    }
    return out;
  }
  // ─── Phase 9: analytics state (additive — bounded in-memory event log) ───
  /**
   * In-memory analytics store. Since 2.0 it holds the `search` and `miss`
   * events, recorded here at `search_tools`: per copy, and never in evidence
   * (query text never reaches a record). Calls and denials are
   * {@link analyticsView}'s. MCPackEngine itself is internal (Phase 02 DEC),
   * so this is not a public-API change.
   *
   * @since v1.1 (Phase 9); searches and misses only since v2.0 (Phase 19)
   */
  public readonly analytics: AnalyticsStore;
  /**
   * Calls and denials, a view over evidence records (D-19-33;
   * `src/evidence/analytics-view.ts`): the gate feeds it the records its
   * store commits, and catch-up the records other copies wrote. The last
   * 10,000.
   *
   * @since v2.0 (Phase 19)
   */
  public readonly analyticsView: AnalyticsView;
  // ─── Phase 7: semantic index build state (additive — null/undefined when embeddings absent) ───
  /** Vector store keyed by tool name. `null` until the build completes successfully (or as no-op for empty tool surface). */
  private semanticIndex: Map<string, Float32Array> | null = null;
  /** Promise tracking the in-flight build. `undefined` if `embeddings` was not configured. Test fixtures may await this. */
  private indexBuildPromise: Promise<void> | undefined = undefined;
  // ─── Phase 8: query-path warn-once state ───
  /** Set to true after the first query-embedding-failure warning is logged. Prevents log-spam if the provider is consistently broken (DEC-v11-08-04 — warn once per engine instance for the whole process lifetime). */
  private hasWarnedQueryEmbeddingFailure: boolean = false;

  constructor(tools: readonly ToolDefinition[], config: MCPackConfig) {
    this.config = config;
    this.index = buildIndex(tools);
    this.handles = new HandleStore<Set<string>>({
      prefix: SESSION_HANDLE_PREFIX,
      ttlMs: config.session?.ttl,
    });
    this.analytics = new AnalyticsStore();
    this.analyticsView = createAnalyticsView();
    const maxResults = this.maxResults();
    this.searchToolDefinition = deepFreeze<ToolDefinition>({
      name: 'search_tools',
      description:
        'Search available tools by capability. Returns matching tool schemas ranked by relevance. Call this to discover what tools are available before attempting any operation. Pass query, or tools to re-fetch full schemas.',
      inputSchema: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'Natural language description of what you want to do',
            minLength: 1,
            maxLength: MAX_QUERY_LENGTH,
          },
          limit: {
            type: 'number',
            description: 'Maximum number of results to return',
          },
          detail: {
            type: 'string',
            enum: ['names', 'descriptions', 'full'],
            description:
              "What to return for each tool: 'names', 'descriptions' (names and descriptions) or 'full' schemas (the default).",
          },
          session_handle: {
            type: 'string',
            description:
              "Optional. Pass 'new' to start a session, then the session_handle from the response on later calls: schemas already delivered under it come back as {loaded: true} instead of in full.",
          },
          tools: {
            type: 'array',
            items: { type: 'string' },
            minItems: 1,
            maxItems: maxResults,
            description:
              'Tool names whose full schemas to fetch again, for example after {loaded: true}. Use instead of query.',
          },
        },
        additionalProperties: false,
      },
    });
    // ─── Phase 7: kick off semantic index build if configured ───
    // CRITICAL: do NOT await — constructor MUST return synchronously per
    // REQ-v11-tools-list-no-regression and REQ-v11-public-api-lock.
    // The .catch attached in the same statement prevents unhandledRejection.
    if (config.embeddings) {
      this.indexBuildPromise = this.buildSemanticIndex(
        tools,
        config.embeddings.provider,
      ).catch((err: unknown) => {
        // Failure path: leave this.semanticIndex as null; isIndexReady() returns false;
        // future queries fall back to v1.0 keyword scoring automatically.
        // RBAC invariant: log the provider's error message only — NEVER tool names.
        const message = err instanceof Error ? err.message : String(err);
        console.warn(`MCPack: semantic index build failed: ${message}`);
      });
    }
  }

  /**
   * Returns true when the semantic index is fully built and ready for use.
   *
   * Returns false when:
   *   - `embeddings` was not configured (no build kicked off; semanticIndex stays null)
   *   - the build is still in flight (Promise pending)
   *   - the build failed (rejection caught; semanticIndex stays null; warning logged)
   *
   * Phase 8's hybrid query path SHOULD route to v1.0 keyword scoring when
   * this returns false. The query path MUST NOT await the build promise —
   * that would violate REQ-v11-perf-budget (50ms p99) and REQ-v11-tools-list-no-regression.
   *
   * Internal to the package — `MCPackEngine` is not exported from `src/index.ts`
   * (Phase 02 DEC). Phase 8 consumes this from inside the same engine class.
   *
   * @since v1.1 (Phase 7)
   */
  isIndexReady(): boolean {
    return this.semanticIndex !== null;
  }

  /**
   * Returns true when the semantic index has at least one vector available
   * for hybrid query scoring.
   *
   * Distinct from `isIndexReady()`:
   *   - `isIndexReady()` answers "did the build process complete?" — locked Phase 7
   *     semantics, returns true even for empty-tools no-op (empty Map).
   *   - `hasVectors()` answers "are there actually vectors to query semantically?"
   *     Used by Phase 8's hybrid query path to decide between the hybrid path
   *     and the v1.0 keyword fallback.
   *
   * Returns false when:
   *   - `embeddings` was not configured (no build kicked off; semanticIndex stays null)
   *   - the build is still in flight (semanticIndex still null)
   *   - the build failed (.catch in constructor leaves semanticIndex null)
   *   - the build succeeded with an empty tool surface (semanticIndex is `new Map()`, size 0)
   *
   * Internal to the package — `MCPackEngine` is not exported from `src/index.ts`
   * (Phase 02 DEC). Phase 8 consumes this from inside the same engine class.
   *
   * @since v1.1 (Phase 8)
   */
  hasVectors(): boolean {
    return this.semanticIndex !== null && this.semanticIndex.size > 0;
  }

  /**
   * Handle a v2 `search_tools` call for the caller described by `ctx`.
   *
   * 1. Validate `args` strictly; anything outside the contract gets one
   *    `isError` result with the fixed text {@link SEARCH_ARGS_ERROR}, before
   *    any state is touched.
   * 2. Role from `ctx.role` only, never the configured default role.
   * 3. Session handle: `session_handle`, else `ctx.implicitHandle`, else none.
   *    No handle means full schemas and no per-caller state (D-17-24). A
   *    handle is looked up for `ctx.owner`; an unknown, expired or foreign
   *    handle is answered exactly like `'new'`: a fresh handle (IH-2).
   * 4. `query`: the v1.1 ranking (rank, then filter by role) and the v1.1
   *    `search`/`miss` analytics events; results at the requested detail level.
   *    Only `detail: 'full'` marks schemas delivered under the handle.
   *    `tools`: full schemas of the role-visible names among those asked for;
   *    hidden and unknown names are both left out (IH-7). No analytics event.
   *
   * Synchronous unless semantic vectors are available (the v1.1 rule).
   *
   * @since v2.0 (Phase 17)
   */
  searchTools(args: unknown, ctx: SearchContext): ToolCallResult | Promise<ToolCallResult> {
    const parsed = parseSearchArgs(args, this.maxResults());
    if (parsed === undefined) return errorResult(SEARCH_ARGS_ERROR);

    const role = ctx.role;
    const session = this.resolveSession(parsed.sessionHandle ?? ctx.implicitHandle, ctx.owner);
    if (parsed.kind === 'refetch') return this.refetchSchemas(parsed.names, role, session);

    const { query, limit, detail } = parsed;
    return whenReady(this.rankQuery(query, role, limit), (matches) => {
      const results = this.deliverResults(matches, detail, session?.delivered);
      this.recordSearch(query, role, results);
      return this.searchResponse(results, this.countAllowed(role), session);
    });
  }

  /**
   * Mint a session handle for `owner` (the principal's budget key). stdio's
   * serveStdio mints the implicit per-connection session with
   * `{ pinned: true }` and releases it when the connection closes.
   *
   * @since v2.0 (Phase 17)
   */
  mintSessionHandle(owner: string, opts?: { readonly pinned?: boolean }): string {
    return this.handles.mint(owner, new Set<string>(), opts);
  }

  /**
   * Release a session handle, pinned or not. Unknown handles are ignored.
   *
   * @since v2.0 (Phase 17)
   */
  releaseSessionHandle(handle: string): void {
    this.handles.delete(handle);
  }

  /**
   * Rank the tool surface for `query` and keep the first `limit` tools the
   * role may see. Hybrid scoring when vectors are available (asynchronous,
   * because `embedQuery` is); the v1.0 keyword path otherwise (synchronous).
   * Both paths filter by role after ranking (REQ-v11-role-filter-after-rank).
   *
   * @since v1.1 (Phase 8)
   */
  private rankQuery(
    query: string,
    role: string | undefined,
    limit: number,
  ): ToolIndexEntry[] | Promise<ToolIndexEntry[]> {
    if (this.hasVectors()) return this.rankHybrid(query, role, limit);
    return this.scoreAndRankKeywordWithRoleAfter(query, role, limit);
  }

  /**
   * Async half of the hybrid query path. Awaits `embedQuery`, then either
   * runs the hybrid scoring path (when query embedding succeeds) or falls
   * through to the keyword path (when query embedding fails — warn already
   * logged at most once by embedQuery).
   *
   * @internal Phase 8 — only invoked from `rankQuery` when `hasVectors()` returns true.
   * @since v1.1 (Phase 8)
   */
  private async rankHybrid(
    query: string,
    role: string | undefined,
    limit: number,
  ): Promise<ToolIndexEntry[]> {
    const queryVec = await this.embedQuery(query);
    if (queryVec !== null) {
      // Hybrid path: rank-then-filter against full surface (REQ-v11-hybrid-ranking).
      return this.scoreAndRankHybrid(query, queryVec, role, limit);
    }
    // Query embedding failed — fall through to keyword (warn already logged at most once by embedQuery).
    return this.scoreAndRankKeywordWithRoleAfter(query, role, limit);
  }

  /**
   * Turn ranked matches into results at `detail`. At `'full'` with a
   * delivered set, a tool already delivered comes back as `{ name, loaded:
   * true }` and every other tool is returned in full and marked delivered;
   * without a set, every tool is returned in full. `'names'` and
   * `'descriptions'` never mark anything delivered (IH-5).
   *
   * The `'full'` branch keeps v1.0's has/add order on the set (Pitfall 7
   * carry-forward).
   */
  private deliverResults(
    matches: ToolIndexEntry[],
    detail: DetailLevel,
    delivered: DeliveredSchemas | undefined,
  ): SearchResult[] {
    return matches.map((entry): SearchResult => {
      if (detail === 'names') return { name: entry.name };
      if (detail === 'descriptions') return { name: entry.name, description: entry.description };
      if (delivered !== undefined) {
        if (delivered.has(entry.name)) return { name: entry.name, loaded: true };
        delivered.add(entry.name);
      }
      return { name: entry.name, loaded: false, schema: this.advertised(entry.schema) };
    });
  }

  /**
   * Emit the `search` event for one ranked query, and the `miss` event at the
   * same site when nothing matched (Phase 9, unchanged). Exactly once per
   * ranked `search_tools` call on either path.
   */
  private recordSearch(query: string, role: string | undefined, results: SearchResult[]): void {
    const analyticsTs = Date.now();
    this.analytics.record({
      type: 'search',
      query,
      role: role ?? '',
      tools: results.map((r) => r.name),
      ts: analyticsTs,
    });
    if (results.length === 0) {
      this.analytics.record({
        type: 'miss',
        query,
        role: role ?? '',
        ts: analyticsTs,
      });
    }
  }

  /** Number of tools `role` may see (`total_available`). */
  private countAllowed(role: string | undefined): number {
    return resolveRoleAccess(role, this.config.roles, this.index).length;
  }

  /**
   * Resolve the session handle for one call. `undefined` (no handle asked
   * for) creates no state. `'new'`, and any handle that is unknown, expired
   * or another owner's, get a freshly minted handle; the three cases are
   * indistinguishable to the caller (IH-2).
   */
  private resolveSession(requested: string | undefined, owner: string): HandleSession | undefined {
    if (requested === undefined) return undefined;
    if (requested !== NEW_SESSION_HANDLE) {
      const delivered = this.handles.get(requested, owner);
      if (delivered !== undefined) return { handle: requested, delivered };
    }
    const delivered = new Set<string>();
    return { handle: this.handles.mint(owner, delivered), delivered };
  }

  /**
   * Explicit re-fetch: full schemas for the role-visible tools among `names`,
   * in the order asked, each marked delivered under the session handle.
   * Hidden and unknown names are both left out, so their answers are
   * identical (IH-7).
   */
  private refetchSchemas(
    names: readonly string[],
    role: string | undefined,
    session: HandleSession | undefined,
  ): ToolCallResult {
    const allowed = resolveRoleAccess(role, this.config.roles, this.index);
    const visible = new Map<string, ToolIndexEntry>();
    for (const entry of allowed) {
      if (!visible.has(entry.name)) visible.set(entry.name, entry);
    }
    const results: SearchResult[] = [];
    for (const name of names) {
      const entry = visible.get(name);
      if (entry === undefined) continue;
      session?.delivered.add(name);
      results.push({ name, loaded: false, schema: this.advertised(entry.schema) });
    }
    return this.searchResponse(results, allowed.length, session);
  }

  /** The v2 response envelope; `session_handle` only when a handle is in use. */
  private searchResponse(
    results: SearchResult[],
    totalAvailable: number,
    session: HandleSession | undefined,
  ): ToolCallResult {
    const response: SearchToolResponse = {
      tools: results,
      total_available: totalAvailable,
      showing: results.length,
    };
    if (session !== undefined) response.session_handle = session.handle;
    return jsonResult(response);
  }

  /** `config.index.maxResults`, default 10. */
  private maxResults(): number {
    return this.config.index?.maxResults ?? DEFAULT_MAX_RESULTS;
  }

  /**
   * Stop the handle timers and clear every session handle.
   */
  destroy(): void {
    this.handles.destroy();
  }

  /**
   * Return current engine statistics. `sessions` counts live session handles
   * (minted and implicit stdio ones) and nothing else.
   */
  stats(): { sessions: number; tools: number } {
    return { sessions: this.handles.size, tools: this.index.length };
  }

  /**
   * Compute an analytics snapshot from recorded events (Phase 9 — REQ-v11-analytics-api).
   *
   * Operator-only entry point. Reachable only from `MCPackHandle.getAnalytics`,
   * which is callable from host-process code that holds the handle. Never
   * wire-protocol exposed; never appears in tools/list (Gate 5 enforcement
   * of REQ-v11-analytics-rbac-integrity).
   *
   * @param options - Optional `{ role?: string }`:
   *   - undefined or `options.role` undefined: operator-unscoped (full event data).
   *   - `options.role` provided: role-scoped — events EXCLUDED if they involve a
   *     tool outside the role's allowed set (per DEC-v11-09-02).
   *
   * Searches and misses come from {@link analytics}; calls and denials from
   * {@link analyticsView}, the evidence records (D-19-33). The shape is v1.1's.
   *
   * @returns A JSON-shaped AnalyticsSnapshot. Computed on each call (no caching);
   *   for 10,000-event budgets the cost is sub-millisecond.
   *
   * @since v1.1 (Phase 9); calls and denials from evidence since v2.0 (Phase 19)
   */
  getAnalytics(options?: AnalyticsOptions): AnalyticsSnapshot {
    return this.analytics.snapshot(this.config.roles, this.index, options, this.analyticsView.events());
  }

  /**
   * Embed the user's query as a single-item batch and return the resulting
   * Float32Array. Returns null on any failure (provider rejection, malformed
   * result, contract violation), with the caller falling through to the v1.0
   * keyword fallback path.
   *
   * Failure semantics (DEC-v11-08-04):
   *   - Catch all rejections internally — DO NOT propagate to the MCP caller
   *     (would break the session). Same principle as Phase 7's build-failure handling.
   *   - Log a single locked-format warning: `MCPack: query embedding failed: ${err.message}`.
   *     Format mirrors Phase 7's build-failure warn and MUST NOT include tool names,
   *     query text, or role information (RBAC invariant + WR-03 fix).
   *   - Use `hasWarnedQueryEmbeddingFailure` flag for warn-once-per-engine-instance.
   *     One warning per engine instance for the whole process lifetime, NOT one per query.
   *   - Return null so the caller branches to keyword fallback without try/catch noise.
   *
   * @internal Phase 8 — called from rankHybrid when hasVectors() is true.
   * @since v1.1 (Phase 8)
   */
  private async embedQuery(query: string): Promise<Float32Array | null> {
    // Defensive: this method is only called when hasVectors() is true, which
    // implies config.embeddings is set. Re-check defensively so a future refactor
    // letting hasVectors() and embeddings drift doesn't trigger a NullPointerException.
    if (!this.config.embeddings) return null;

    try {
      // Single-item batch per DEC-v11-01 + REQ-v11-semantic-query-path.
      const vectors = await this.config.embeddings.provider([query]);

      // Validate parallel-array contract for single-item batch.
      if (
        !Array.isArray(vectors) ||
        vectors.length !== 1 ||
        !Array.isArray(vectors[0])
      ) {
        throw new Error(
          `provider returned malformed result for single-item batch`,
        );
      }

      return new Float32Array(vectors[0]);
    } catch (err: unknown) {
      if (!this.hasWarnedQueryEmbeddingFailure) {
        this.hasWarnedQueryEmbeddingFailure = true;
        const message = err instanceof Error ? err.message : String(err);
        // RBAC invariant: locked format `MCPack: query embedding failed:` followed
        // by err.message ONLY. NEVER include tool names, query text, or role info.
        console.warn(`MCPack: query embedding failed: ${message}`);
      }
      return null; // caller falls through to keyword path
    }
  }

  /**
   * Hybrid scoring path: rank the FULL index along both tracks (semantic via
   * cosineSimilarity, keyword via keywordScoreForEntry), per-query min-max
   * normalize each track to [0,1], combine via the locked formula, sort by
   * hybrid score descending, drop zero-score entries, apply role filter
   * (rank-then-filter pivot — REQ-v11-role-filter-after-rank), slice to limit.
   *
   * Caller (rankHybrid) only invokes this when hasVectors() returned true
   * AND embedQuery returned a non-null Float32Array. Inside this method,
   * this.semanticIndex is therefore non-null and non-empty by precondition.
   *
   * @internal Phase 8 — uses Plan 08-01's pure helpers and Plan 07's semanticIndex.
   * @since v1.1 (Phase 8)
   */
  private scoreAndRankHybrid(
    query: string,
    queryVec: Float32Array,
    role: string | undefined,
    limit: number,
  ): ToolIndexEntry[] {
    // Precondition guaranteed by hasVectors() check at the call site.
    const vectors = this.semanticIndex!;

    // Score each entry along both tracks. Iterate this.index (the keyword index
    // built by Phase 1 buildIndex) — this is the FULL tool surface, NOT
    // role-filtered. Role filter applies AFTER ranking per REQ-v11-role-filter-after-rank.
    const semanticScores: number[] = [];
    const keywordScores: number[] = [];
    for (const entry of this.index) {
      // Semantic: pull the tool's vector from the build map. If a tool somehow
      // isn't in the map (defensive — should not happen if buildSemanticIndex
      // and buildIndex were given the same tool surface), score 0.
      const toolVec = vectors.get(entry.name);
      // WR-01 fix: graceful fallback if cosineSimilarity throws on dimension
      // mismatch (e.g., provider returned a query vector of a different
      // dimension than the build vectors — provider misbehavior, model swap,
      // or version drift). Score this tool as 0 on the semantic track so it
      // falls through to keyword-only ranking via min-max normalization,
      // rather than propagating the throw to the MCP caller (which would fail
      // the tools/call request — inconsistent with embedQuery's failure
      // philosophy: "never propagate to the MCP caller — would break the
      // session", core.ts ~309).
      let semScore = 0;
      if (toolVec) {
        try {
          semScore = cosineSimilarity(queryVec, toolVec);
        } catch {
          // Dimension mismatch (or any other cosine throw) → score 0 silently.
          // No console.warn here: the warn-once surface for query-path issues
          // is owned by embedQuery, and a per-tool dim-mismatch in the hybrid
          // path is the same class of provider misbehavior. RBAC invariant
          // also forbids logging tool names, which would be required to make
          // a per-tool warn meaningful.
          semScore = 0;
        }
      }
      semanticScores.push(semScore);
      // Keyword: per-tool deterministic score via Plan 08-01's helper.
      keywordScores.push(keywordScoreForEntry(query, entry));
    }

    // Per-query min-max normalize each track to [0, 1] (DEC-v11-08-02).
    const semanticNorm = minMaxNormalize(semanticScores);
    const keywordNorm = minMaxNormalize(keywordScores);

    // Apply hybrid formula: (semanticWeight·semNorm) + (keywordWeight·kwNorm).
    // Defaults 0.7/0.3 when weights omitted (REQ-v11-hybrid-ranking + DEC-v11-08-01).
    //
    // WR-02 fix: per-field defaults — the original `?? { 0.7, 0.3 }` only
    // defaulted when `weights` was wholly absent. A partial object like
    // `{ semanticWeight: 0.5 }` would pass through with `keywordWeight =
    // undefined`, producing silent NaN scores in combineHybrid. Defaulting
    // each field individually makes partial-weights ergonomic from JS callers
    // and keeps the engine resilient. combineHybrid still validates finiteness
    // as a defense-in-depth boundary check (caught at call site here, not
    // surfaced to MCP caller).
    const userWeights = this.config.embeddings?.weights;
    const weights = {
      semanticWeight: userWeights?.semanticWeight ?? 0.7,
      keywordWeight: userWeights?.keywordWeight ?? 0.3,
    };
    const hybridScores = combineHybrid(semanticNorm, keywordNorm, weights);

    // Build (entry, score) pairs, sort descending by hybrid score.
    const indexed = this.index.map((entry, i) => ({
      entry,
      score: hybridScores[i]!,
    }));
    indexed.sort((a, b) => b.score - a.score);

    // Drop zero-score entries (no signal at all on either track after normalization).
    //
    // LOCKED: per DEC-v11-08-02 — single/two-tool surface degenerates
    // intentionally. Min-max normalization sends the per-query MINIMUM raw
    // score to 0 even when that score was non-zero, and `max === min`
    // (single-tool / all-equal-on-track) yields all-zeros. The strict `> 0`
    // filter therefore drops entries that had real raw signal but were the
    // per-query minimum on both tracks. This is documented behavior, not a
    // bug — see CONTEXT.md DEC-v11-08-02 + REVIEW.md WR-03. Do NOT relax to
    // `>= 0` or change to a pre-normalization signal indicator without a
    // board-approved DEC update; doing so changes the observable contract for
    // every existing test and consumer.
    const withSignal = indexed.filter((x) => x.score > 0);

    // Apply role filter AFTER ranking (rank-then-filter pivot — REQ-v11-role-filter-after-rank).
    const allowed = resolveRoleAccess(role, this.config.roles, this.index);
    const allowedNames = new Set(allowed.map((e) => e.name));

    return withSignal
      .filter((x) => allowedNames.has(x.entry.name))
      .slice(0, limit)
      .map((x) => x.entry);
  }

  /**
   * Keyword-only scoring path with role-filter-after-rank pivot.
   *
   * Used for:
   *   (1) the no-vectors branch (embeddings absent OR build pending OR build failed
   *       OR build succeeded with empty tool surface), AND
   *   (2) the query-embedding-failure fallback (embedQuery returned null).
   *
   * Wave 0 empirical check verified that rank-then-filter produces byte-identical
   * observable behavior to v1.0's filter-then-rank for all 124 baseline tests +
   * Plan 08-01's ≥14 tests. The keyword scorer is deterministic per-tool — its
   * score for tool X depends only on (query, X), not on what other tools are in
   * the candidate set. So the role-allowed subset's ordering is the same either way.
   *
   * @internal Phase 8 — replaces the v1.0 inline `scoreAndRank(query, allowed, limit)`
   *   call site with a unified rank-then-filter implementation.
   * @since v1.1 (Phase 8)
   */
  private scoreAndRankKeywordWithRoleAfter(
    query: string,
    role: string | undefined,
    limit: number,
  ): ToolIndexEntry[] {
    // Score the FULL surface (rank-then-filter pivot — REQ-v11-role-filter-after-rank).
    // Pass Infinity as limit so scoreAndRank doesn't truncate before role filter applies.
    const allRanked = scoreAndRank(query, this.index, Infinity);
    const allowed = resolveRoleAccess(role, this.config.roles, this.index);
    const allowedNames = new Set(allowed.map((e) => e.name));
    return allRanked.filter((e) => allowedNames.has(e.name)).slice(0, limit);
  }

  /**
   * Build the semantic index by composing per-tool indexing strings, batching
   * them through the configured EmbeddingProvider, and storing the resulting
   * vectors as Float32Array keyed by tool name.
   *
   * Single batch call: pass N indexing strings (see `buildIndexingString`),
   * expect N vectors in the same order. This is the `EmbeddingProvider`
   * contract (batch in, vectors out in the same order, DEC-v11-01), and one
   * call lets the provider batch the whole tool surface itself.
   *
   * Validates:
   *   - vectors.length === tools.length (parallel-array contract)
   *   - all vectors share the same dimensionality (provider contract)
   *
   * Empty tool surface is a no-op (assigns empty Map, returns).
   *
   * Throws on contract violation. Caller (constructor kickoff) attaches `.catch`
   * to log the failure and leave `semanticIndex` null.
   *
   * @internal Phase 7 — Phase 8 consumes the resulting `semanticIndex` for cosine similarity.
   */
  private async buildSemanticIndex(
    tools: readonly ToolDefinition[],
    provider: EmbeddingProvider,
  ): Promise<void> {
    if (tools.length === 0) {
      // Empty surface: build is a no-op. Mark "ready" with empty map.
      // Defense-in-depth: both wrap.ts and build.ts throw on empty tools at
      // their entry points, so this branch is unreachable in practice — but
      // direct MCPackEngine construction (e.g., in tests) may exercise it.
      this.semanticIndex = new Map();
      return;
    }

    const indexingStrings = tools.map((t) => buildIndexingString(t));
    const vectors = await provider(indexingStrings);

    // Validate parallel-array contract.
    if (vectors.length !== tools.length) {
      throw new Error(
        `MCPack: provider returned ${vectors.length} vectors for ${tools.length} tools (parallel-array contract violation)`,
      );
    }

    // Validate dimension consistency across the batch.
    if (vectors.length > 0) {
      const dim = vectors[0]!.length;
      for (let i = 1; i < vectors.length; i++) {
        if (vectors[i]!.length !== dim) {
          throw new Error(
            `MCPack: provider returned vectors of inconsistent dimensions (vector[0]=${dim}, vector[${i}]=${vectors[i]!.length})`,
          );
        }
      }
    }

    // Assemble vector store. Wrap each number[] in Float32Array for dense
    // contiguous storage (Phase 8 cosine-similarity will want this).
    this.semanticIndex = new Map(
      tools.map((t, i) => [t.name, new Float32Array(vectors[i]!)]),
    );
  }
}
