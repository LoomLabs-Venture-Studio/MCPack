/**
 * The backend contracts that public declarations reach (through `wrap.d.ts`,
 * `build.d.ts`, `serve.d.ts` and `proxy.d.ts`). They live apart from `backend.ts`, whose
 * declarations name `@modelcontextprotocol/client`: that package is an
 * optional peer, and a TypeScript user without it must still compile. Nothing
 * here may import it, nor `@modelcontextprotocol/node`
 * (`test/declaration-peers.test.ts`).
 */
import type { CallToolResult, Transport } from '@modelcontextprotocol/server';
import type { MCPackHandlerContext, ToolDefinition } from './types.js';

/**
 * What a tool handler receives besides its arguments: the public
 * {@link MCPackHandlerContext}. Four keys, plus `idempotencyKey` on an
 * operation MCPack named, and the run's fields on a held call run on approval
 * (`trigger`, `holdId`, `executionId`, `attempt`, `decisionId`): no token, no
 * `AuthInfo`, no transport session ID and no request `_meta` (D-17-19,
 * threat TM-02). The gate builds and freezes it.
 *
 * @since v2.0 (Phase 17)
 */
export type GateHandlerContext = MCPackHandlerContext;

/**
 * Where the gate sends a call it has allowed. Build mode dispatches to the
 * user's handlers; wrap mode (17-14) forwards to the wrapped server.
 *
 * `call` receives a copy of the arguments, never the caller's object. It
 * resolves to the tool's result, `isError: true` included; a rejection is
 * turned into a `Tool "<name>" failed: …` result by the gate.
 *
 * `callerKeys` (21A-21b; contracts draft 3.1, 3.2): the caller's `_meta` keys
 * the gate judged this call may pass on, never one of MCPack's own or an
 * MCP-reserved one. Given only on a live call that has some; never on a run
 * on approval or a re-dispatch (draft 3.6). Wrap and proxy mode put them on
 * the outgoing `_meta`; build mode hands them to the handler as `ctx.meta`, a deep, frozen copy (21A-22).
 *
 * @since v2.0 (Phase 17)
 */
export interface ToolBackend {
  call(
    name: string,
    args: Record<string, unknown> | undefined,
    ctx: GateHandlerContext,
    callerKeys?: Readonly<Record<string, unknown>>,
  ): Promise<CallToolResult>;
  close?(): Promise<void>;
}

/**
 * A build-mode tool: a tool definition plus the handler that runs it.
 *
 * @since v2.0 (Phase 17)
 */
export type BuildToolDefinition = ToolDefinition & {
  handler(args: Record<string, unknown>, ctx: GateHandlerContext): unknown;
};

/**
 * A server wrap mode can proxy: an SDK 2.x `Server` or `McpServer`. MCPack
 * connects it to its own in-memory transport.
 *
 * @since v2.0 (Phase 17)
 */
export interface WrappableServer {
  connect(transport: Transport): Promise<void>;
}

/**
 * What a client-side backend gives `assemble`: the backend, the frozen tool
 * snapshot, and the server's name and version (wrap and proxy mode). In proxy
 * mode `toolDefinitions` and `backend.call` have the tools' full names,
 * `<id>.<name>`; `listed` has the names the server gave them, which is what a
 * manifest pins and a later list is compared with.
 *
 * @since v2.0 (Phase 18)
 */
export interface ClientBackend {
  backend: ToolBackend;
  toolDefinitions: readonly ToolDefinition[];
  listed: readonly ToolDefinition[];
  serverInfo: { name: string; version: string };
}
