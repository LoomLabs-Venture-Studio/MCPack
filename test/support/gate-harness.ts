/**
 * Public-API driver for gate tests (17-PATTERNS item 29). Connects an SDK 2.x
 * `Client` to `gate.newServer(principal)` over `InMemoryTransport`, so tests
 * exercise the gate exactly as a client would, with no SDK internals.
 *
 * Behaviour tests only: a hand-built server over InMemoryTransport never
 * negotiates protocol 2026-07-28 (no `server/discover`); the era tests use
 * real HTTP and stdio clients (17-17).
 *
 * Test-only; never imported from `src/`.
 * @since v2.0 (Phase 17)
 */
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import type { CallToolResult } from '@modelcontextprotocol/server';
import type { Principal } from '../../src/contracts.js';
import { admitPrincipal } from '../../src/identity/limits.js';
import type { Gate } from '../../src/gate.js';
import type { ToolDefinition } from '../../src/types.js';

/** One client connection to one gate server, with a fixed principal. */
export interface GateClient {
  listTools(): Promise<ToolDefinition[]>;
  callTool(name: string, args?: Record<string, unknown>): Promise<CallToolResult>;
  /** Call `search_tools` and parse its JSON text; throws on an `isError` result. */
  search(args: Record<string, unknown>): Promise<unknown>;
  /**
   * The `result` of the last response the server sent, as JSON text, exactly
   * as the server put it on the transport (before the client re-parses it,
   * which normalises key order). For byte-level comparisons.
   */
  lastResultJson(): string | undefined;
  close(): Promise<void>;
}

/** Connect a fresh SDK client to `gate.newServer(principal, opts)`. */
export async function connectGate(
  gate: Gate,
  principal: Principal,
  opts?: { readonly implicitHandle?: string },
): Promise<GateClient> {
  const [serverEnd, clientEnd] = InMemoryTransport.createLinkedPair();
  let lastResultJson: string | undefined;
  const send = serverEnd.send.bind(serverEnd);
  serverEnd.send = (message, options) => {
    if ('result' in message) lastResultJson = JSON.stringify(message.result);
    return send(message, options);
  };
  const server = gate.newServer(principal, opts);
  await server.connect(serverEnd);
  const client = new Client({ name: 'gate-harness', version: '0.0.0' });
  await client.connect(clientEnd);

  return {
    async listTools() {
      return (await client.listTools()).tools;
    },
    callTool(name, args = {}) {
      return client.callTool({ name, arguments: args });
    },
    async search(args) {
      const result = await client.callTool({ name: 'search_tools', arguments: args });
      const first = result.content[0];
      if (result.isError === true || first?.type !== 'text') {
        throw new Error(`search_tools failed: ${JSON.stringify(result)}`);
      }
      return JSON.parse(first.text) as unknown;
    },
    lastResultJson() {
      return lastResultJson;
    },
    async close() {
      await client.close();
      await server.close();
    },
  };
}

/**
 * A frozen static principal for tests. `budgetKey` and `userKey` default to
 * values derived from issuer, tenant, subject and client ID, so two
 * principals with different subjects never share handles.
 *
 * Admitted, as the identity runtime's principals are (draft §7, 20-07b): the
 * gate and the approvals use it as it is. One whose overrides fail the
 * identity check is returned frozen but not admitted, so they treat it as an
 * unusable principal.
 */
export function testPrincipal(overrides: Partial<Principal> = {}): Principal {
  const issuer = overrides.issuer ?? 'test-issuer';
  const subject = overrides.subject ?? 'test-subject';
  const base: Principal = {
    kind: 'static',
    issuer,
    subject,
    delegation: [],
    scopes: [],
    budgetKey: JSON.stringify([issuer, overrides.tenant ?? null, subject, overrides.clientId ?? null]),
    userKey: JSON.stringify([issuer, subject]),
    ...overrides,
  };
  const frozen = Object.freeze({
    ...base,
    delegation: Object.freeze(base.delegation.map((hop) => Object.freeze({ ...hop }))),
    scopes: Object.freeze([...base.scopes]),
  });
  return admitPrincipal(frozen) ?? frozen;
}
