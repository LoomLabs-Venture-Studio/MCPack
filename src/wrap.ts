import { createWrapBackend, snapshotConfig, snapshotToolDefinitions } from './backend.js';
import type { WrappableServer } from './backend.js';
import { WRAP_CONFIG_KEYS, assemble, servingSurface, startAssembled } from './serve.js';
import type { MCPackConfig, MCPackServer, ToolDefinition } from './types.js';

// ─── Entry Point ────────────────────────────────────────────────────────────────

/**
 * The upstream ID evidence records carry in wrap mode (D-19-39; 19-FORMAT-DRAFT
 * §3.2): every forwarded call names its upstream, as in proxy mode.
 *
 * Internal (19-05).
 */
const WRAP_UPSTREAM = Object.freeze({ id: 'wrap' });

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
 * - **Nothing of the caller reaches your server**: no token, no auth info,
 *   no request `_meta`; arguments arrive as a copy. Your handlers see a
 *   client named `mcpack-wrap`.
 * - **Cancellation is forwarded, and MCPack sets no timeout.** When a caller
 *   cancels a call, your handler's abort signal fires. How long a call may
 *   run is up to the caller's own timeout, as in build mode and v1.1.
 * - **Not forwarded:** requests from your server to the client (elicitation,
 *   sampling, roots) and its progress and log notifications.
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
  if (typeof (server as Partial<WrappableServer> | null | undefined)?.connect !== 'function') {
    throw new Error('MCPack: mcpack() needs an SDK 2.x Server or McpServer (an object with connect(transport)).');
  }
  // The shape is checked before your server is connected, so a refusal leaves it free (QA W7-L1).
  // Each own key is read once into a copy, which is all that is checked and
  // used: an inherited key is ignored, and a getter can't change its value
  // between the checks and the setup (QA W8-L5).
  const snapshot = snapshotConfig(config);
  const fallbackTools = snapshot.tools === undefined ? undefined : snapshotToolDefinitions(snapshot.tools, 'config.tools');
  if (fallbackTools !== undefined) snapshot.tools = fallbackTools;
  const wrapped = await createWrapBackend(server, { fallbackTools });
  try {
    // Every evidence record about a wrapped tool names its upstream as 'wrap' (D-19-39).
    const assembled = assemble(snapshot as MCPackConfig, { ...wrapped, configKeys: WRAP_CONFIG_KEYS, upstream: WRAP_UPSTREAM });
    return servingSurface(await startAssembled(assembled));
  } catch (error: unknown) {
    await wrapped.backend.close?.();
    throw error;
  }
}
