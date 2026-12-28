import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import type { MCPackConfig, MCPackHandle } from './types.js';
import { MCPackEngine } from './core.js';
import { isToolAllowed, snapshotRoleConfig, warnConfigMistakes } from './roles.js';

// NOTE: Uses low-level Server class. The SDK marks Server as @deprecated
// in favor of McpServer, but MCPack requires setRequestHandler() for
// handler interception, which McpServer does not expose.

// ─── Types ──────────────────────────────────────────────────────────────────────

type RawHandler = (request: any, extra: any) => Promise<any>;

// ─── Helpers ────────────────────────────────────────────────────────────────────

/**
 * The top-level keys mcpack() takes without a warning. `tools` is its fallback when the
 * server lists none; `name` and `version` are not read, but a config shared with build mode has them.
 */
const CONFIG_KEYS = ['name', 'version', 'tools', 'roles', 'defaultRole', 'index', 'session', 'embeddings'];

/** Upper bound on tools/list pages read at setup, so a server that never stops paginating can't hang mcpack(). */
const MAX_TOOL_LIST_PAGES = 1000;

/**
 * Read every page of the wrapped server's tools/list, following nextCursor,
 * so the index and the role/tool name check see every tool. Stops when there
 * is no next cursor, when a cursor repeats (a server that ignores the cursor),
 * or after MAX_TOOL_LIST_PAGES pages.
 *
 * If page 1 fails, returns [] so mcpack() keeps its existing behaviour (fall
 * back to config.tools, or report that no tools were found). If a later page
 * fails, throws "tools/list page N failed": the tools read so far are only
 * part of the server's list, and must not be replaced by config.tools either.
 */
async function listAllTools(listHandler: RawHandler): Promise<Tool[]> {
  const fakeExtra = {
    signal: new AbortController().signal,
    requestId: 0,
    sendNotification: async () => {},
    sendRequest: async () => {
      throw new Error('not available');
    },
  };
  const tools: Tool[] = [];
  const names = new Set<string>();
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < MAX_TOOL_LIST_PAGES; page++) {
    let result: any;
    try {
      result = await listHandler(
        { method: 'tools/list', params: cursor === undefined ? {} : { cursor } },
        fakeExtra,
      );
      for (const tool of result?.tools ?? []) {
        // Tool names are unique per server; on later pages skip names already
        // seen (a server that ignores the cursor sends the same page again).
        if (page > 0 && names.has(tool.name)) continue;
        names.add(tool.name);
        tools.push(tool);
      }
    } catch (err: unknown) {
      if (page === 0) return [];
      const cause = err instanceof Error ? err.message : String(err);
      throw new Error(`MCPack: tools/list page ${page + 1} failed: ${cause}`, { cause: err });
    }
    const next: unknown = result?.nextCursor;
    if (typeof next !== 'string' || next === '' || seenCursors.has(next)) break;
    seenCursors.add(next);
    cursor = next;
  }
  return tools;
}

// ─── Entry Point ────────────────────────────────────────────────────────────────

/**
 * Wrap an existing MCP Server with MCPack's lazy tool discovery.
 *
 * Captures the server's existing tools/list and tools/call handlers,
 * replaces them with MCPack interceptors, and returns a control handle.
 *
 * Must be called BEFORE `server.connect(transport)`.
 *
 * @param server - An MCP SDK Server instance with tools capability
 * @param config - Optional MCPack configuration (roles, index, session settings)
 * @returns MCPackHandle for lifecycle management (destroy, stats)
 */
export async function mcpack(
  server: Server,
  config: MCPackConfig = {},
): Promise<MCPackHandle> {
  // 1. Capture original handlers before overwriting
  const handlers = (server as any)._requestHandlers as
    | Map<string, RawHandler>
    | undefined;
  if (!handlers) {
    throw new Error(
      'MCPack: server._requestHandlers not found. Ensure you are passing an MCP SDK Server instance.',
    );
  }

  const originalCallHandler = handlers.get('tools/call');
  const originalListHandler = handlers.get('tools/list');

  // 2. Call-and-capture tool definitions via original tools/list handler (every
  // page). A failing first page yields [] (fallback below); a failing later
  // page throws, and must not fall back to config.tools.
  let tools: Tool[] = [];
  if (originalListHandler) {
    tools = await listAllTools(originalListHandler);
  }

  // 3. Fallback to config.tools only if page 1 failed or the server listed nothing
  if (tools.length === 0 && (config as any).tools) {
    tools = (config as any).tools;
  }
  // Throw if still empty -- MCPack requires tools
  if (tools.length === 0) {
    throw new Error('MCPack: no tools found on server. Ensure tools are registered before calling mcpack()');
  }

  // Snapshot roles and defaultRole once: a validated, frozen copy taken before
  // the engine starts or handlers are replaced. The engine and the tools/call
  // handler both use this copy, never config.roles, so later changes to the
  // caller's config object have no effect.
  const roles = snapshotRoleConfig(config.roles, tools.map((tool) => tool.name));
  const defaultRole = config.defaultRole;
  warnConfigMistakes(config, CONFIG_KEYS);

  // 4. Create engine
  const engine = new MCPackEngine(tools, { ...config, roles, defaultRole });

  if (defaultRole && roles && !Object.hasOwn(roles, defaultRole)) {
    console.warn(`MCPack: defaultRole "${defaultRole}" is not defined in roles config. Sessions will see no tools.`);
  }

  // 5. Replace tools/list handler
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    return engine.handleToolsList();
  });

  // 6. Replace tools/call handler
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const name = request.params.name;
    const args = (request.params.arguments == null ? {} : request.params.arguments) as Record<string, unknown>;

    // Route search_tools to engine
    if (name === 'search_tools') {
      const sessionId = (extra as any).sessionId as string | undefined;
      return engine.handleSearchTools(args, sessionId);
    }

    // Defense-in-depth: role check before proxying
    if (!isToolAllowed(name, defaultRole, roles)) {
      // Phase 9: emit denial event BEFORE the opaque "Unknown tool" return
      // (REQ-v11-analytics-events — capture denials at the rejection branch).
      engine.analytics.record({
        type: 'denial',
        tool: name,
        role: defaultRole ?? '',
        ts: Date.now(),
      });
      return {
        content: [{ type: 'text', text: `Unknown tool: ${name}` }],
        isError: true,
      };
    }

    // Proxy to original handler
    if (!originalCallHandler) {
      // Phase 9: emit denial event here too — user-facing message is identical
      // "Unknown tool" (this branch is reached when wrap mode has no underlying
      // handler for the named tool — semantically equivalent to a denial).
      engine.analytics.record({
        type: 'denial',
        tool: name,
        role: defaultRole ?? '',
        ts: Date.now(),
      });
      return {
        content: [{ type: 'text', text: `Unknown tool: ${name}` }],
        isError: true,
      };
    }

    try {
      const result = await originalCallHandler(request, extra);
      const sessionId = (extra as any).sessionId as string | undefined;
      // WR-02 fix: handlers may cleanly report failure via `{ isError: true,
      // content: [...] }` without throwing — MCP convention. Treat that as a
      // failure (do NOT emit `call` event AND do NOT markToolLoaded), matching
      // the catch-branch contract. Otherwise:
      //   1. topTools/callCount inflate by clean-error returns.
      //   2. markToolLoaded prematurely consumes the session's "schema delivered"
      //      gate, so the next successful call returns {loaded: true} without
      //      delivering the schema.
      const isCleanError =
        result &&
        typeof result === 'object' &&
        (result as { isError?: unknown }).isError === true;
      if (!isCleanError) {
        engine.markToolLoaded(name, sessionId);
        // Phase 9: emit call event AFTER markToolLoaded, BEFORE return
        // (success path only — failures in the catch branch DO NOT emit per CONTEXT.md).
        engine.analytics.record({
          type: 'call',
          tool: name,
          role: defaultRole ?? '',
          ts: Date.now(),
        });
      }
      return result;
    } catch (err: any) {
      return {
        content: [{ type: 'text', text: `Tool "${name}" failed: ${err.message ?? 'Unknown error'}` }],
        isError: true,
      };
    }
  });

  // 7. Return MCPackHandle
  return {
    destroy: () => engine.destroy(),
    stats: () => engine.stats(),
    // Phase 9: operator-only analytics surface — REQ-v11-analytics-api.
    // Architectural boundary: never wire-protocol exposed; never appears in
    // the engine's discovery response. The closure here delegates to
    // engine.getAnalytics(options) which composes config.roles + index +
    // analytics.snapshot() — see core.ts.
    getAnalytics: (options) => engine.getAnalytics(options),
  };
}
