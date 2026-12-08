import { Server } from '@modelcontextprotocol/server';
import type { CallToolResult, Tool } from '@modelcontextprotocol/server';
import { toolFailure } from './backend.js';
import type { GateHandlerContext, ToolBackend } from './backend.js';
import { RESERVED_TOOLS } from './contracts.js';
import type { CallToolArguments, Principal } from './contracts.js';
import type { MCPackEngine } from './core.js';
import { isUsablePrincipal } from './identity/resolver.js';
import { isToolAllowed } from './roles.js';
import type { RoleConfig, ToolCallResult, ToolDefinition } from './types.js';

// The gate uses the low-level `Server`, not `McpServer`: McpServer dispatches
// only tools registered with it and answers any other name with its own error
// text, which would break the opaque `Unknown tool: <name>` denial and
// call_tool parity.

// ─── Standard surface ───────────────────────────────────────────────────────────

/** Freeze `value` and every object inside it. */
function deepFreeze<T extends object>(value: T): T {
  for (const key of Reflect.ownKeys(value)) {
    const child: unknown = (value as Record<PropertyKey, unknown>)[key];
    if (typeof child === 'object' && child !== null) deepFreeze(child);
  }
  return Object.freeze(value);
}

/**
 * The `call_tool` definition (ADR-002 §1; text from the Phase 16 spike).
 * Frozen.
 *
 * @since v2.0 (Phase 17)
 */
export const CALL_TOOL_DEFINITION: ToolDefinition = deepFreeze({
  name: 'call_tool',
  description:
    'Call a tool that you found with search_tools. Pass the tool name and an arguments object that matches the schema search_tools returned.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['name', 'arguments'],
    properties: {
      name: { type: 'string', description: 'Tool name returned by search_tools' },
      arguments: { type: 'object', description: 'Arguments for that tool, matching its schema from search_tools' },
    },
  },
});

/**
 * The one error for `call_tool` arguments of the wrong shape. Fixed: it says
 * nothing about other tools and echoes nothing the caller sent.
 *
 * @since v2.0 (Phase 17)
 */
export const CALL_TOOL_SHAPE_ERROR = 'call_tool requires {"name": string, "arguments": object}.';

/** The standard surface's names; never a user tool, never callable through callPath. */
const RESERVED: ReadonlySet<string> = new Set<string>(RESERVED_TOOLS);

/** A non-null, non-array object whose prototype is `Object.prototype` or `null`. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Parse `call_tool`'s arguments: exactly `name` (a string) and optionally
 * `arguments` (a plain object; left out means `{}`). Reads own data
 * properties only, so an inherited or accessor `name` counts as missing.
 * Any other key, or a value of the wrong type, gives `undefined`.
 *
 * The inner name is not checked here: a reserved, unknown or hidden name goes
 * on to the call path and gets the same `Unknown tool` answer as a direct call.
 *
 * @since v2.0 (Phase 17)
 */
export function parseCallToolArguments(raw: unknown): CallToolArguments | undefined {
  if (!isPlainObject(raw)) return undefined;
  let name: unknown;
  let args: unknown;
  for (const key of Reflect.ownKeys(raw)) {
    if (key !== 'name' && key !== 'arguments') return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(raw, key)!;
    if (!('value' in descriptor)) return undefined;
    if (key === 'name') name = descriptor.value;
    else args = descriptor.value;
  }
  if (typeof name !== 'string') return undefined;
  if (args === undefined) return { name, arguments: {} };
  if (!isPlainObject(args)) return undefined;
  return { name, arguments: args };
}

/**
 * Refuse user tools that take a name of the standard surface
 * (`search_tools`, `declare_intent`, `call_tool`; D-17-08). Startup check.
 *
 * @since v2.0 (Phase 17)
 */
export function assertNoReservedToolNames(names: Iterable<string>): void {
  for (const name of names) {
    if (RESERVED.has(name)) {
      throw new Error(
        `MCPack: tool name ${JSON.stringify(name)} is reserved by MCPack's standard tool surface. Rename the tool.`,
      );
    }
  }
}

/**
 * The one place MCPack's structural `ToolDefinition` becomes the SDK's `Tool`
 * (the `tools/list` answer). Each definition is copied, so the SDK never holds
 * MCPack's frozen objects. The cast is safe for definitions MCPack builds
 * (`search_tools`, `call_tool`); the SDK validates the answer it sends.
 */
export function toSdkTools(definitions: readonly ToolDefinition[]): Tool[] {
  return definitions.map((definition) => structuredClone(definition) as Tool);
}

/** The engine's text-only result as the SDK's result type. */
function toCallToolResult(result: ToolCallResult): CallToolResult {
  const content = result.content.map((item) => ({ type: 'text' as const, text: item.text }));
  return result.isError === true ? { content, isError: true } : { content };
}

/**
 * A copy of call arguments for the backend: `{}` for none, a structured clone
 * of a plain object, or `undefined` for anything else (not an object, or not
 * cloneable). The backend never sees the caller's object.
 *
 * The copy has no own top-level `"__proto__"` key. The SDK drops that key from
 * a direct call's arguments while it parses the request, but `call_tool`'s
 * inner arguments sit one level deeper and keep it; dropping it here gives
 * both paths the same arguments (CT-4). Nested keys are left alone on both
 * paths, as the SDK leaves them; refusing prototype keys is the raw-byte
 * scan's job (Phase 18, R-16).
 */
function copyArguments(args: unknown): Record<string, unknown> | undefined {
  if (args === undefined) return {};
  if (!isPlainObject(args)) return undefined;
  let copy: Record<string, unknown>;
  try {
    copy = structuredClone(args);
  } catch {
    return undefined;
  }
  Reflect.deleteProperty(copy, '__proto__');
  return copy;
}

// ─── Gate ───────────────────────────────────────────────────────────────────────

/**
 * What the gate is built from, once per process (D-17-05).
 *
 * - `roles`: the startup role snapshot (`snapshotRoleConfig`), the same one
 *   the engine was built with; `undefined` only for `allowAll: true`.
 * - `roleOf`: the caller's role; `undefined` (or a throw) means no role, which
 *   sees no tools when roles are configured.
 * - `toolNames`: the startup snapshot of callable names. A name outside it is
 *   refused even for a `'*'` role or `allowAll` (D-17-36). Copied.
 *
 * @since v2.0 (Phase 17)
 */
export interface GateOptions {
  readonly engine: MCPackEngine;
  readonly roles: RoleConfig | undefined;
  roleOf(principal: Principal): string | undefined;
  readonly backend: ToolBackend;
  readonly toolNames: ReadonlySet<string>;
  readonly serverInfo: { readonly name: string; readonly version: string };
}

/**
 * The transport-agnostic gate.
 *
 * - `newServer`: a fresh low-level `Server` for one connection or request,
 *   with only `tools/list` and `tools/call`. The principal is an argument;
 *   nothing is read from `initialize`, client info, session IDs or headers.
 * - `callTool`: exactly what the `tools/call` handler does, for a name and
 *   its raw arguments.
 * - `listTools`: the standard surface, the same for every caller.
 *
 * @since v2.0 (Phase 17)
 */
export interface Gate {
  newServer(principal: Principal | null | undefined, opts?: { readonly implicitHandle?: string }): Server;
  callTool(
    principal: Principal | null | undefined,
    name: string,
    args: unknown,
    signal: AbortSignal,
    opts?: { readonly implicitHandle?: string },
  ): Promise<CallToolResult>;
  listTools(): ToolDefinition[];
  readonly engine: MCPackEngine;
}

/**
 * Build the gate. Everything heavy (engine, roles, backend, the name
 * snapshot) is captured here once; `newServer` only constructs a `Server` and
 * two handlers. Throws if a tool takes a reserved name.
 *
 * Every tool call, direct or through `call_tool`, goes through one call path
 * with one refusal condition: no usable principal, a reserved name, a name
 * outside the snapshot, or a name the caller's role can't see. Each refusal
 * records one `denial` event and returns exactly `Unknown tool: <name>`.
 *
 * A usable principal is what the identity hook itself accepts
 * (`isUsablePrincipal`): `undefined`, `null` (the IdentityResolver's refusal
 * value), a non-object, an unfrozen object or one missing a required field is
 * no principal, on every method, `search_tools` included.
 *
 * @since v2.0 (Phase 17)
 */
export function createGate(opts: GateOptions): Gate {
  const engine = opts.engine;
  const roles = opts.roles;
  const backend = opts.backend;
  const roleOf = opts.roleOf;
  const toolNames: ReadonlySet<string> = new Set(opts.toolNames);
  assertNoReservedToolNames(toolNames);
  const serverInfo = { name: opts.serverInfo.name, version: opts.serverInfo.version };

  const listTools = (): ToolDefinition[] => [engine.searchToolDefinition, CALL_TOOL_DEFINITION];

  /** The caller's role; a role mapping that throws or returns a non-string gives no role (fail closed). */
  const roleFor = (principal: Principal): string | undefined => {
    try {
      const role: unknown = roleOf(principal);
      return typeof role === 'string' ? role : undefined;
    } catch {
      return undefined;
    }
  };

  /** The one refusal: one `denial` event and the opaque answer. */
  const deny = (name: string, role: string | undefined): CallToolResult => {
    engine.analytics.record({ type: 'denial', tool: name, role: role ?? '', ts: Date.now() });
    return { content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true };
  };

  /** The single call path for a direct call and for `call_tool`'s inner call. */
  const callPath = async (
    principal: Principal | null | undefined,
    name: string,
    args: unknown,
    signal: AbortSignal,
  ): Promise<CallToolResult> => {
    const caller = isUsablePrincipal(principal) ? principal : undefined;
    const role = caller === undefined ? undefined : roleFor(caller);
    if (caller === undefined || RESERVED.has(name) || !toolNames.has(name) || !isToolAllowed(name, role, roles)) {
      return deny(name, role);
    }
    const copy = copyArguments(args);
    if (copy === undefined) return toolFailure(name, new Error('arguments must be a JSON object'));
    const ctx: GateHandlerContext = Object.freeze({ toolName: name, principal: caller, role, signal });
    let result: CallToolResult;
    try {
      result = await backend.call(name, copy, ctx);
    } catch (error: unknown) {
      return toolFailure(name, error);
    }
    if (result.isError !== true) {
      engine.analytics.record({ type: 'call', tool: name, role: role ?? '', ts: Date.now() });
    }
    return result;
  };

  const callTool = async (
    principal: Principal | null | undefined,
    name: string,
    args: unknown,
    signal: AbortSignal,
    callOpts?: { readonly implicitHandle?: string },
  ): Promise<CallToolResult> => {
    if (name === 'search_tools') {
      if (!isUsablePrincipal(principal)) return deny(name, undefined);
      const result = await engine.searchTools(args, {
        role: roleFor(principal),
        owner: principal.budgetKey,
        implicitHandle: callOpts?.implicitHandle,
      });
      return toCallToolResult(result);
    }
    if (name === 'call_tool') {
      const inner = parseCallToolArguments(args);
      if (inner === undefined) return { content: [{ type: 'text', text: CALL_TOOL_SHAPE_ERROR }], isError: true };
      return callPath(principal, inner.name, inner.arguments, signal);
    }
    return callPath(principal, name, args, signal);
  };

  const newServer = (principal: Principal | null | undefined, serverOpts?: { readonly implicitHandle?: string }): Server => {
    const implicitHandle = serverOpts?.implicitHandle;
    const server = new Server({ ...serverInfo }, { capabilities: { tools: {} } });
    server.setRequestHandler('tools/list', () => ({ tools: toSdkTools(listTools()) }));
    // The SDK asks low-level tools/call handlers to project their results for
    // the connection's era (SEP-2106): a non-object structuredContent gains a
    // JSON text block, and on the 2025 era is wrapped as { result }. Results
    // without structuredContent (every denial, the shape error, the failure
    // text) pass unchanged. No user tool's outputSchema is ever advertised in
    // tools/list, so the advertised schema is undefined.
    server.setRequestHandler('tools/call', async (request, ctx) =>
      server.projectCallToolResult(
        await callTool(principal, request.params.name, request.params.arguments, ctx.mcpReq.signal, { implicitHandle }),
        undefined,
      ),
    );
    return server;
  };

  return { newServer, callTool, listTools, engine };
}
