import { assertConfigObject, assertToolDefinitions, createBuildBackend } from './backend.js';
import { assemble, assertUniqueToolNames, servingSurface } from './serve.js';
import type { MCPackServer, MCPackServerConfig } from './types.js';

// ─── Entry Point ────────────────────────────────────────────────────────────────

/**
 * Create an MCP server with lazy tool discovery, on SDK 2.x (build mode).
 *
 * Everything is validated and built once, here: the roles, the identity
 * configuration, the engine and its index, and the gate. Every
 * misconfiguration throws `MCPack: …` before the engine exists, so before any
 * embedding call. Serving builds one SDK server per stdio connection or HTTP
 * request around that engine.
 *
 * Every caller sees `search_tools` and `call_tool`. A tool call runs only if
 * the caller's role allows it, and handlers receive the caller's principal,
 * never its token.
 *
 * @param config - Server identity, tool definitions with handlers, roles and identity
 * @returns `{ handle, serveStdio, createHttpListener }`
 */
export function createMCPackServer(config: MCPackServerConfig): MCPackServer {
  // Not an object (null, an array…): refused before any key is read (QA W7-L1).
  assertConfigObject(config);
  // v1.1.1 checks and texts, before the tools are read.
  if (!config.name) {
    throw new Error('MCPack: config.name is required');
  }
  if (!config.version) {
    throw new Error('MCPack: config.version is required');
  }
  if (!config.tools || config.tools.length === 0) {
    throw new Error('MCPack: config.tools is empty. Provide at least one tool definition.');
  }
  // Each tool's shape, before its name is read (QA W7-L1).
  assertToolDefinitions(config.tools, 'config.tools');
  // Refused here, before the build backend would let the last duplicate win.
  assertUniqueToolNames(config.tools.map((tool) => tool.name));

  return servingSurface(
    assemble(config, {
      ...createBuildBackend(config.tools),
      serverInfo: { name: config.name, version: config.version },
    }),
  );
}
