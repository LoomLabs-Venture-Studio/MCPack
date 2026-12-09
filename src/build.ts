import { createBuildBackend, snapshotConfig, snapshotToolDefinitions } from './backend.js';
import type { BuildToolDefinition } from './backend.js';
import { assemble, assertUniqueToolNames, servingSurface, startAssembled } from './serve.js';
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
  // Not an object (null, an array…): refused before any key is read (QA W7-L1).
  // Then each own key is read once into a copy, which is all that is checked
  // and used: no inherited key, no second read of a getter (QA W8-L5).
  const snapshot = snapshotConfig(config);
  // v1.1.1 checks and texts, before the tools are read.
  if (!snapshot.name) {
    throw new Error('MCPack: config.name is required');
  }
  if (!snapshot.version) {
    throw new Error('MCPack: config.version is required');
  }
  const listed = snapshot.tools;
  if (isEmptyNonArray(listed)) {
    throw new Error('MCPack: config.tools is empty. Provide at least one tool definition.');
  }
  // Each tool's shape, checked on a copy, before its name is used (QA W7-L1, W8-L5).
  const tools = snapshotToolDefinitions(listed, 'config.tools') as BuildToolDefinition[];
  if (tools.length === 0) {
    throw new Error('MCPack: config.tools is empty. Provide at least one tool definition.');
  }
  snapshot.tools = tools;
  // Refused here, before the build backend would let the last duplicate win.
  assertUniqueToolNames(tools.map((tool) => tool.name));

  const assembled = assemble(snapshot as MCPackConfig, {
    ...createBuildBackend(tools),
    serverInfo: { name: snapshot.name as string, version: snapshot.version as string },
  });
  return servingSurface(await startAssembled(assembled));
}
