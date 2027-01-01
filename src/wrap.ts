import { createWrapBackend, snapshotToolDefinitions } from './backend.js';
import type { WrappableServer } from './backend-types.js';
import { WRAP_CONFIG_KEYS, assemble, checkAtStartup, servingSurface, snapshotForStartup, startAssembled } from './serve.js';
import type { AssembleInternals } from './serve.js';
import type { MCPackConfig, MCPackServer, ToolDefinition } from './types.js';

// ─── Entry Point ────────────────────────────────────────────────────────────────

/**
 * Wrap an existing MCP server with MCPack's lazy tool discovery and role
 * checks, as an in-process proxy on SDK 2.x (D-17-06).
 *
 * MCPack connects `server` (an SDK 2.x `Server` or `McpServer`) to its own
 * in-memory transport, reads its tools page by page through an SDK client,
 * and freezes that list as the startup snapshot. Then it validates the
 * configuration exactly as build mode does (roles, identity, role mapping,
 * reserved and duplicate tool names) and returns the same serving surface as
 * `createMCPackServer`: `{ handle, serveStdio, createHttpListener }`.
 *
 * Things to know:
 * - **Serve through the returned functions.** Your server is now connected
 *   to MCPack's in-memory transport; do not connect it to stdio or HTTP
 *   yourself. Callers reach it only through MCPack's gate.
 * - **The tool list is fixed at startup.** A tool registered after wrapping
 *   is refused with `Unknown tool: <name>`, even for a role with `'*'` or
 *   `allowAll`, and `notifications/tools/list_changed` is ignored.
 * - **No token or auth info of the caller reaches your server**; arguments
 *   arrive as a copy. Of the request's `_meta`, your server receives only
 *   the keys MCPack lets through (docs/contracts.md §4.5): in enforce mode a
 *   valid `traceparent` and `tracestate` and the keys the tool's rule lists
 *   in `meta`; in watch mode every key it doesn't always strip (its own,
 *   MCP-reserved keys and `progressToken`). MCPack's own idempotency key and
 *   execution ID come last, and a run on approval carries only those. Your
 *   handlers see a client named `mcpack-wrap`.
 * - **Cancellation is forwarded, and MCPack sets no timeout.** When a caller
 *   cancels a call, your handler's abort signal fires. How long a call may
 *   run is up to the caller's own timeout, as in build mode and v1.1.
 * - **Only tools are served.** Your server's resources, prompts, completions,
 *   logging and instructions are not offered to clients; one stderr line at
 *   startup names those it declares. Requests from your server to the client
 *   (elicitation, sampling, roots) and its log notifications are not
 *   forwarded. Its progress is, numbers only (never the message), when the
 *   caller asked for progress on a live call.
 * - **The in-memory transport** is described by the SDK as intended for
 *   testing and development. MCPack uses it in-process, as ADR-002 decided
 *   after measuring it (D-17-39 item 3).
 * - **SDK 1.x servers are not supported**; MCPack v1.1.x wraps those.
 * - **`@modelcontextprotocol/client`** is an optional peer dependency that
 *   wrap mode needs; without it, `mcpack` rejects with an install hint.
 * - `config.tools` stands in for the server's list when its first
 *   tools/list page fails or it lists no tools (v1.1 behaviour). It must be
 *   an own key holding an array of tool definitions; a malformed one is
 *   refused even when the server lists its tools.
 *
 * The deployment keys (`config.keys`) load once before anything is served;
 * a failing or slow key provider rejects like a refused configuration.
 *
 * A refused configuration rejects with `MCPack: …` and disconnects your
 * server again, so you can fix the configuration and wrap it once more. An
 * unknown top-level key is refused too, including `name` and `version`,
 * which come from your server.
 *
 * @param server - An SDK 2.x `Server` or `McpServer` with its tools registered
 * @param config - Roles, identity and MCPack settings, as for build mode
 * @returns `{ handle, serveStdio, createHttpListener }`
 */
export async function mcpack(
  server: WrappableServer,
  config: MCPackConfig & { readonly tools?: readonly ToolDefinition[] } = {},
): Promise<MCPackServer> {
  return startWrap(server, config);
}

/**
 * Wrap mode with MCPack's own seams (`internal`: test stores and I/O, and the check's seam). The public entry point
 * is {@link mcpack}, which gives none. Not exported from the package.
 *
 * @internal
 * @since v2.0 (Phase 21)
 */
export async function startWrap(
  server: WrappableServer,
  config: MCPackConfig & { readonly tools?: readonly ToolDefinition[] } = {},
  internal: AssembleInternals = {},
): Promise<MCPackServer> {
  if (typeof (server as Partial<WrappableServer> | null | undefined)?.connect !== 'function') {
    throw new Error('MCPack: mcpack() needs an SDK 2.x Server or McpServer (an object with connect(transport)).');
  }
  // The shape is checked before your server is connected, so a refusal leaves it free (QA W7-L1).
  // Each own key is read once into a copy, which is all that is checked and
  // used: an inherited key is ignored, and a getter can't change its value
  // between the checks and the setup (QA W8-L5).
  // The snapshot is deep and its unknown keys are refused before the wrapped server is connected, then the
  // separate-OS-user check runs: all before anything starts (draft §1.5 steps 1 and 2).
  const snapshot = snapshotForStartup(config, WRAP_CONFIG_KEYS) as MCPackConfig & Record<string, unknown>;
  checkAtStartup(snapshot, internal);
  const fallbackTools = snapshot.tools === undefined ? undefined : snapshotToolDefinitions(snapshot.tools, 'config.tools');
  if (fallbackTools !== undefined) snapshot.tools = fallbackTools;
  const wrapped = await createWrapBackend(server, { fallbackTools });
  try {
    // The manifest pins the wrapped server's tools under upstream 'wrap' (19-06), and evidence records name it (D-19-39).
    const assembled = assemble(snapshot as MCPackConfig, { ...internal, ...wrapped, configKeys: WRAP_CONFIG_KEYS, toolUpstream: 'wrap' });
    return servingSurface(await startAssembled(assembled));
  } catch (error: unknown) {
    await wrapped.backend.close?.();
    throw error;
  }
}
