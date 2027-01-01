import { createBuildBackend, snapshotToolDefinitions } from './backend.js';
import type { BuildToolDefinition } from './backend-types.js';
import {
  BUILD_CONFIG_KEYS,
  assemble,
  assertUniqueToolNames,
  checkAtStartup,
  servingSurface,
  snapshotForStartup,
  startAssembled,
} from './serve.js';
import type { AssembleInternals } from './serve.js';
import type { MCPackConfig, MCPackServer, MCPackServerConfig } from './types.js';

/**
 * True when `value` is missing or a non-array with `length` 0: the v1.1.1
 * "is empty" refusal. An array is checked after it is copied; anything else
 * is refused by the copy as not an array.
 */
function isEmptyNonArray(value: unknown): boolean {
  if (!value) return true;
  if (Array.isArray(value)) return false;
  try {
    return (Object(value) as { length?: unknown }).length === 0;
  } catch {
    return false;
  }
}

/**
 * `config.tools` as build mode takes it, copied once and checked: at least one tool, each one's shape, no name twice.
 * Proxy mode reads its own tools with it too (21D).
 *
 * @internal
 * @since v2.0 (Phase 21)
 */
export function readConfiguredTools(listed: unknown): BuildToolDefinition[] {
  if (isEmptyNonArray(listed)) {
    throw new Error('MCPack: config.tools is empty. Provide at least one tool definition.');
  }
  // Each tool's shape, checked on a copy, before its name is used (QA W7-L1, W8-L5).
  const tools = snapshotToolDefinitions(listed, 'config.tools') as BuildToolDefinition[];
  if (tools.length === 0) {
    throw new Error('MCPack: config.tools is empty. Provide at least one tool definition.');
  }
  // Refused here, before the build backend would let the last duplicate win.
  assertUniqueToolNames(tools.map((tool) => tool.name));
  return tools;
}

// ─── Entry Point ────────────────────────────────────────────────────────────────

/**
 * Create an MCP server with lazy tool discovery, on SDK 2.x (build mode).
 *
 * Everything is validated and built once, here: the roles, the identity
 * configuration, the engine and its index, and the gate. Every
 * misconfiguration rejects with `MCPack: …` before the engine exists, so before any
 * embedding call. Serving builds one SDK server per stdio connection or HTTP
 * request around that engine.
 *
 * Every caller sees `search_tools` and `call_tool`. A tool call runs only if
 * the caller's role allows it, and handlers receive the caller's principal,
 * never its token.
 *
 * @param config - Server identity, tool definitions with handlers, roles and identity
 * Async since v2.0 (D-18-28): the deployment keys (`config.keys`) load once
 * before anything is served, and a refused configuration or a failing or slow
 * key provider rejects the returned Promise.
 *
 * @returns a Promise of `{ handle, serveStdio, createHttpListener }`
 */
export async function createMCPackServer(config: MCPackServerConfig): Promise<MCPackServer> {
  return startBuild(config);
}

/**
 * Build mode with MCPack's own seams (`internal`: test stores and I/O, and the check's seam). The public entry point
 * is {@link createMCPackServer}, which gives none. Not exported from the package.
 *
 * @internal
 * @since v2.0 (Phase 21)
 */
export async function startBuild(config: MCPackServerConfig, internal: AssembleInternals = {}): Promise<MCPackServer> {
  // Not an object (null, an array…): refused before any key is read (QA W7-L1).
  // Then each own key is read once into a copy, which is all that is checked
  // and used: no inherited key, no second read of a getter (QA W8-L5).
  // The snapshot is deep, and its unknown keys are refused, before anything else (draft §1.5 steps 1 and 2); then
  // the separate-OS-user check. Build starts no backend, but the check still comes before the handlers are built.
  const snapshot = snapshotForStartup(config, BUILD_CONFIG_KEYS) as MCPackServerConfig & Record<string, unknown>;
  checkAtStartup(snapshot as MCPackConfig, internal);
  // v1.1.1 checks and texts, before the tools are read.
  if (!snapshot.name) {
    throw new Error('MCPack: config.name is required');
  }
  if (!snapshot.version) {
    throw new Error('MCPack: config.version is required');
  }
  const tools = readConfiguredTools(snapshot.tools);
  snapshot.tools = tools;

  const assembled = assemble(snapshot as MCPackConfig, {
    ...internal,
    ...createBuildBackend(tools),
    serverInfo: { name: snapshot.name as string, version: snapshot.version as string },
  });
  return servingSurface(await startAssembled(assembled));
}
