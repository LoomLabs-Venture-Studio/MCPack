import { describe, it, expect, afterEach } from 'vitest';
import { Server } from '@modelcontextprotocol/server';
import type { CallToolResult } from '@modelcontextprotocol/server';
import type { AnalyticsSnapshot, MCPackConfig, MCPackHandle, ToolDefinition } from '../src/index.js';
import { createBuildBackend, createWrapBackend } from '../src/backend.js';
import type { BuildToolDefinition } from '../src/backend.js';
import { assemble } from '../src/serve.js';
import { connectGate } from './support/gate-harness.js';
import type { GateClient } from './support/gate-harness.js';

// ─── Fixtures ──────────────────────────────────────────────────────────────

const FOUR_TOOLS: ToolDefinition[] = [
  { name: 'tool1', description: 'first tool', inputSchema: { type: 'object' } },
  { name: 'tool2', description: 'second tool', inputSchema: { type: 'object' } },
  { name: 'tool3', description: 'third tool', inputSchema: { type: 'object' } },
  { name: 'tool4', description: 'fourth tool', inputSchema: { type: 'object' } },
];

const FOUR_TOOL_DEFS: BuildToolDefinition[] = FOUR_TOOLS.map((t) => ({
  ...t,
  inputSchema: { type: 'object' as const },
  handler: async () => ({
    content: [{ type: 'text', text: `${t.name} ok` }],
  }),
}));

const ROLES = {
  admin: '*' as const,
  reader: ['tool1', 'tool2'],
  analyst: ['tool3'],
};

/** An SDK 2.x server listing FOUR_TOOLS; its tools/call answers "<name> ok" for any name. */
function fourToolServer(): Server {
  const server = new Server({ name: 'test', version: '1.0.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler('tools/list', async () => ({ tools: FOUR_TOOLS as never }));
  server.setRequestHandler('tools/call', async (request) => ({
    content: [{ type: 'text', text: `${request.params.name} ok` }],
  }));
  return server;
}

const wrapClients: GateClient[] = [];

afterEach(async () => {
  for (const client of wrapClients.splice(0)) await client.close();
});

/**
 * Wrap mode as mcpack() assembles it (17-14): the wrap backend over `server`,
 * then assemble, with a client connected as the defaultRole's static principal
 * (stdio's caller).
 */
async function buildWrapServer(
  opts: { defaultRole?: string; server?: Server; roles?: MCPackConfig['roles'] } = {},
): Promise<{ client: GateClient; handle: MCPackHandle }> {
  const wrapped = await createWrapBackend(opts.server ?? fourToolServer());
  const assembled = assemble({ roles: opts.roles ?? ROLES, defaultRole: opts.defaultRole ?? 'reader' }, wrapped);
  const client = await connectGate(assembled.gate, assembled.stdioPrincipal!);
  wrapClients.push(client);
  return { client, handle: assembled.handle };
}

// ─── Build mode on the v2 assembly (17-13) ────────────────────────────────

const buildClients: GateClient[] = [];

afterEach(async () => {
  for (const client of buildClients.splice(0)) await client.close();
});

/**
 * Build mode as createMCPackServer assembles it, with a client connected as the
 * defaultRole's static principal (stdio's caller). `implicitSession` gives the
 * connection a pinned session handle, as stdio does.
 */
async function buildServer(
  config: MCPackConfig & { tools: BuildToolDefinition[] },
  opts: { implicitSession?: boolean } = {},
): Promise<{ client: GateClient; handle: MCPackHandle }> {
  const { backend, toolDefinitions } = createBuildBackend(config.tools);
  const assembled = assemble(config, { backend, toolDefinitions, serverInfo: { name: 'test', version: '1.0.0' } });
  const principal = assembled.stdioPrincipal!;
  const implicitHandle =
    opts.implicitSession === true ? assembled.engine.mintSessionHandle(principal.budgetKey, { pinned: true }) : undefined;
  const client = await connectGate(assembled.gate, principal, { implicitHandle });
  buildClients.push(client);
  return { client, handle: assembled.handle };
}

/** The first content block's text. */
function textOf(result: CallToolResult): string {
  const first = result.content[0];
  return first?.type === 'text' ? first.text : '';
}

// ─── Test 1: Wave 0 sentinel ──────────────────────────────────────────────

describe('Phase 9 Wave 0 sentinel — baseline tests still pass with emission wired', () => {
  it('records zero events on a fresh handle (no requests issued yet)', async () => {
    const { handle } = await buildWrapServer();
    const snap = handle.getAnalytics();
    expect(snap.searches).toEqual([]);
    expect(snap.calls).toEqual([]);
    expect(snap.denials).toEqual([]);
    expect(snap.misses).toEqual([]);
    handle.destroy();
  });
});

// ─── Tests 2-6: Engine emission end-to-end ────────────────────────────────

describe('Phase 9 — engine emission end-to-end', () => {
  it('search_tools emits a search event after results are computed (wrap mode)', async () => {
    const { client, handle } = await buildWrapServer();
    await client.callTool('search_tools', { query: 'first', limit: 5 });
    const snap = handle.getAnalytics();
    expect(snap.searches.length).toBeGreaterThanOrEqual(1);
    expect(snap.searches[0]?.query).toBe('first');
    handle.destroy();
  });

  it('search_tools emits a miss event when matches are empty (wrap mode)', async () => {
    const { client, handle } = await buildWrapServer();
    await client.callTool('search_tools', { query: 'xyz_no_match_qq' });
    const snap = handle.getAnalytics();
    expect(snap.misses.length).toBeGreaterThanOrEqual(1);
    // Both search and miss emit at the same site; both should be present.
    expect(snap.searches.length).toBeGreaterThanOrEqual(1);
    handle.destroy();
  });

  it('wrap mode tools/call emits a call event on the success path', async () => {
    const { client, handle } = await buildWrapServer({ defaultRole: 'reader' });
    // reader has tool1+tool2 — tool1 is allowed, and the wrapped server answers it.
    expect(textOf(await client.callTool('tool1'))).toBe('tool1 ok');
    const snap = handle.getAnalytics();
    const tools = snap.calls.map((c) => c.tool);
    expect(tools).toContain('tool1');
    handle.destroy();
  });

  it('wrap mode tools/call emits a denial event when role blocks (Pr1 partial)', async () => {
    const { client, handle } = await buildWrapServer({ defaultRole: 'reader' });
    // tool3 is NOT in reader's allowed set — should denial-emit.
    await client.callTool('tool3');
    const snap = handle.getAnalytics(); // operator-unscoped: denial visible
    const denials = snap.denials.map((d) => d.tool);
    expect(denials).toContain('tool3');
    handle.destroy();
  });

  it('build mode tools/call emits call AND denial events at correct sites', async () => {
    const { client, handle } = await buildServer({
      tools: FOUR_TOOL_DEFS,
      roles: ROLES,
      defaultRole: 'reader',
    });
    // tool1 allowed → call event
    await client.callTool('tool1');
    // tool3 denied → denial event
    await client.callTool('tool3');
    const snap = handle.getAnalytics();
    const calls = snap.calls.map((c) => c.tool);
    const denials = snap.denials.map((d) => d.tool);
    expect(calls).toContain('tool1');
    expect(denials).toContain('tool3');
    handle.destroy();
  });
});

// ─── Test 7: a call is a completed allowed call (2.0, D-19-33) ─────────────
//
// v1.1 counted only results without isError. Since 2.0 calls come from
// evidence records, which keep no result status: a handler that throws or
// answers isError made a completed allowed call, and counts (CHANGELOG
// upgrade notes). WR-02's other half, the schema-delivery gate, is unchanged.

describe('2.0 — handler failures are completed calls (a call is a completed allowed call)', () => {
  it('build mode: a handler that throws still makes one call event, as its completed record says', async () => {
    const throwingDef: BuildToolDefinition = {
      name: 'throwsTool',
      description: 'tool that always throws',
      inputSchema: { type: 'object' },
      handler: async () => {
        throw new Error('boom');
      },
    };
    const { client, handle } = await buildServer({
      tools: [throwingDef],
      roles: { admin: '*' },
      defaultRole: 'admin',
    });
    const result = await client.callTool('throwsTool');
    expect(result.isError).toBe(true);
    const snap = handle.getAnalytics();
    expect(snap.calls.map((c) => [c.tool, c.role])).toEqual([['throwsTool', 'admin']]);
    expect(snap.denials).toEqual([]);
    handle.destroy();
  });

  it('WR-02 regression (build mode): a handler returning {isError: true, content: [...]} makes one call event but does NOT mark the schema delivered', async () => {
    const cleanErrorDef: BuildToolDefinition = {
      name: 'cleanError',
      description: 'tool that reports failure via isError without throwing',
      inputSchema: { type: 'object' },
      handler: async () => ({
        content: [{ type: 'text', text: 'validation failed' }],
        isError: true,
      }),
    };
    const { client, handle } = await buildServer(
      {
        tools: [cleanErrorDef],
        roles: { admin: '*' },
        defaultRole: 'admin',
      },
      { implicitSession: true },
    );
    // First call returns isError: it is a completed call (2.0), but it must
    // not consume the session's "schema delivered" gate.
    const result1 = await client.callTool('cleanError');
    expect(result1.isError).toBe(true);
    expect(textOf(result1)).toBe('validation failed');
    const snap1 = handle.getAnalytics();
    expect(snap1.calls.map((c) => c.tool)).toEqual(['cleanError']);
    // Verify the schema was NOT marked delivered by issuing a search and
    // checking it comes back in full (not gated to {loaded: true}).
    const searchResult = await client.callTool('search_tools', {
      query: 'tool that reports failure',
    });
    const parsed = JSON.parse(textOf(searchResult));
    const cleanErrorEntry = parsed.tools.find(
      (t: { name: string }) => t.name === 'cleanError',
    );
    // Schema delivered (loaded: false with full schema) — proves the failed
    // call did NOT prematurely flip the session's loadedTools gate.
    expect(cleanErrorEntry?.loaded).toBe(false);
    expect(cleanErrorEntry).toHaveProperty('schema');
    handle.destroy();
  });

  it('WR-02 regression (wrap mode): a handler returning {isError: true} via the wrapped tools/call makes one call event', async () => {
    const server = new Server({ name: 'test', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler('tools/list', async () => ({
      tools: [{ name: 'cleanError', description: 'fails cleanly', inputSchema: { type: 'object' as const } }],
    }));
    server.setRequestHandler('tools/call', async () => ({
      content: [{ type: 'text', text: 'validation failed' }],
      isError: true,
    }));
    const { client, handle } = await buildWrapServer({ server, roles: { admin: '*' }, defaultRole: 'admin' });
    const result = await client.callTool('cleanError');
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe('validation failed');
    const snap = handle.getAnalytics();
    expect(snap.calls.map((c) => [c.tool, c.role])).toEqual([['cleanError', 'admin']]);
    handle.destroy();
  });
});

// ─── 2.0: calls and denials from evidence records (D-19-33) ───────────────

describe('2.0 — denials come from evidence records', () => {
  it('an unknown name appears as its keyed hash, never the name, in both modes', async () => {
    const wrap = await buildWrapServer({ defaultRole: 'reader' });
    const build = await buildServer({ tools: FOUR_TOOL_DEFS, roles: ROLES, defaultRole: 'reader' });
    for (const { client, handle } of [wrap, build]) {
      expect(textOf(await client.callTool('typo_tool'))).toBe('Unknown tool: typo_tool');
      expect(textOf(await client.callTool('tool3'))).toBe('Unknown tool: tool3');
      const snap = handle.getAnalytics();
      expect(snap.denials.map((d) => d.role)).toEqual(['reader', 'reader']);
      expect(snap.denials[0]!.tool).toMatch(/^hmac-sha384:[^:]+:[0-9a-f]{96}$/);
      // A known name stays clear: only names the gate does not serve are hashed.
      expect(snap.denials[1]!.tool).toBe('tool3');
      expect(JSON.stringify(snap)).not.toContain('typo_tool');
      // The role still counts its own denials (WR-01).
      expect(snap.summary.byRole['reader']!.denialCount).toBe(2);
      handle.destroy();
    }
  });

  it('a request without a usable principal is refused as before, but is no denial: there is no caller to record', async () => {
    const { backend, toolDefinitions } = createBuildBackend(FOUR_TOOL_DEFS);
    const assembled = assemble({ roles: ROLES, defaultRole: 'reader' }, { backend, toolDefinitions, serverInfo: { name: 'test', version: '1.0.0' } });
    const signal = new AbortController().signal;
    expect(textOf(await assembled.gate.callTool(undefined, 'tool1', {}, signal))).toBe('Unknown tool: tool1');
    expect(textOf(await assembled.gate.callTool(null, 'search_tools', { query: 'first' }, signal))).toBe('Unknown tool: search_tools');
    const snap = assembled.handle.getAnalytics();
    expect(snap.denials).toEqual([]);
    expect(snap.searches).toEqual([]);
    assembled.handle.destroy();
  });
});

// ─── Tests 8-9: Handle API ────────────────────────────────────────────────

describe('Phase 9 — handle API exposed on both modes', () => {
  it('wrap mode handle exposes getAnalytics returning AnalyticsSnapshot shape', async () => {
    const { handle } = await buildWrapServer();
    const snap: AnalyticsSnapshot = handle.getAnalytics();
    expect(snap).toHaveProperty('searches');
    expect(snap).toHaveProperty('calls');
    expect(snap).toHaveProperty('denials');
    expect(snap).toHaveProperty('misses');
    expect(snap).toHaveProperty('summary');
    expect(snap.summary).toHaveProperty('byRole');
    handle.destroy();
  });

  it('build mode handle exposes getAnalytics; role-scoped vs operator-unscoped semantics work', async () => {
    const { client, handle } = await buildServer({
      tools: FOUR_TOOL_DEFS,
      roles: ROLES,
      defaultRole: 'reader',
    });
    await client.callTool('tool1'); // reader allowed
    await client.callTool('tool3'); // reader denied
    const op = handle.getAnalytics();
    const scoped = handle.getAnalytics({ role: 'reader' });
    // Operator sees both
    expect(op.calls.length).toBeGreaterThanOrEqual(1);
    expect(op.denials.length).toBeGreaterThanOrEqual(1);
    // reader-scoped: reader's denial-for-tool3 EXCLUDED (not in reader's allowed set)
    expect(scoped.denials.map((d) => d.tool)).not.toContain('tool3');
    handle.destroy();
  });
});

// ─── Tests 10-13: Privacy invariants Pr1-Pr4 ─────────────────────────────

describe('Phase 9 — privacy invariants Pr1-Pr4', () => {
  it('Pr1: role-scoped denial query EXCLUDES events for tools not in role allowed set', async () => {
    const { client, handle } = await buildServer({
      tools: FOUR_TOOL_DEFS,
      roles: ROLES,
      defaultRole: 'reader',
    });
    // reader has tool1+tool2; deny tool3 (out-of-role) and tool4 (out-of-role).
    await client.callTool('tool3'); // denial emitted
    await client.callTool('tool4'); // denial emitted
    // Hit !handler branch with a non-existent name (in-role allowed but no dispatch entry would
    // require an in-role tool with no handler — instead we exercise the !isToolAllowed path
    // for non-existent tool to simulate a denial event). 'nonexistent' is not in reader's allowed
    // set, so it hits !isToolAllowed (a denial for an out-of-role tool name).
    await client.callTool('nonexistent');
    const scoped = handle.getAnalytics({ role: 'reader' });
    // reader-scoped query MUST NOT include tool3, tool4 in denials (out-of-reader's allowed set)
    const denials = scoped.denials.map((d) => d.tool);
    expect(denials).not.toContain('tool3');
    expect(denials).not.toContain('tool4');
    expect(denials).not.toContain('nonexistent');
    handle.destroy();
  });

  it('Pr2: role-scoped search/miss EXCLUDES events authored by other roles', async () => {
    const { client, handle } = await buildServer({
      tools: FOUR_TOOL_DEFS,
      roles: ROLES,
      defaultRole: 'reader', // engine emits all search events with role='reader'
    });
    await client.callTool('search_tools', { query: 'first' });
    await client.callTool('search_tools', { query: 'second' });
    const adminScoped = handle.getAnalytics({ role: 'admin' });
    const readerScoped = handle.getAnalytics({ role: 'reader' });
    // admin scoped: zero searches because event.role === 'reader' !== 'admin'
    expect(adminScoped.searches).toHaveLength(0);
    // reader scoped: both searches present
    expect(readerScoped.searches.length).toBeGreaterThanOrEqual(2);
    handle.destroy();
  });

  it('Pr3: operator unscoped query returns full data including out-of-role tool names in denials', async () => {
    const { client, handle } = await buildServer({
      tools: FOUR_TOOL_DEFS,
      roles: ROLES,
      defaultRole: 'reader',
    });
    await client.callTool('tool3'); // reader denied for tool3
    const op = handle.getAnalytics(); // no role arg
    const denialTools = op.denials.map((d) => d.tool);
    expect(denialTools).toContain('tool3'); // tool name visible in operator view
    handle.destroy();
  });

  it('Pr4: wildcard role (*) sees full universe of events', async () => {
    const { client, handle } = await buildServer({
      tools: FOUR_TOOL_DEFS,
      roles: ROLES,
      defaultRole: 'admin', // admin = '*'
    });
    // Issue calls covering all 4 tools (admin allowed all)
    await client.callTool('tool1');
    await client.callTool('tool2');
    await client.callTool('tool3');
    await client.callTool('tool4');
    const adminScoped = handle.getAnalytics({ role: 'admin' });
    const calls = adminScoped.calls.map((c) => c.tool).sort();
    expect(calls).toEqual(['tool1', 'tool2', 'tool3', 'tool4']);
    handle.destroy();
  });
});

// ─── Tests 14-16: RBAC architectural Pr5+Pr6 + Gate 5 ─────────────────────

describe('Phase 9 — RBAC architectural invariants (Pr5, Pr6, Gate 5)', () => {
  it('Pr5: tools/call with name "getAnalytics" returns "Unknown tool: getAnalytics" via the wire (build mode)', async () => {
    const { client, handle } = await buildServer({
      tools: FOUR_TOOL_DEFS,
      roles: ROLES,
      defaultRole: 'admin',
    });
    const result = await client.callTool('getAnalytics', {});
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe('Unknown tool: getAnalytics');
    handle.destroy();
  });

  it('Pr6: tools/list returns exactly the standard surface, search_tools and call_tool (architectural lock)', async () => {
    const { client, handle } = await buildServer({
      tools: FOUR_TOOL_DEFS,
      roles: ROLES,
      defaultRole: 'admin',
    });
    const response = { tools: await client.listTools() };
    expect(response.tools).toHaveLength(3);
    expect(response.tools.map((t) => t.name)).toEqual(['search_tools', 'declare_intent', 'call_tool']);
    handle.destroy();
  });

  it.each(['reader', 'admin'])('Pr5 (wrap mode, %s): tools/call with name "getAnalytics" returns "Unknown tool: getAnalytics"', async (role) => {
    // The wrapped server would answer any name, but "getAnalytics" is not in
    // the startup snapshot, so it is refused even for admin's '*' (IE-7).
    const { client, handle } = await buildWrapServer({ defaultRole: role });
    const result = await client.callTool('getAnalytics', {});
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe('Unknown tool: getAnalytics');
    handle.destroy();
  });
});

// ─── Tests 17-18: Dead-tool detection at integration level ────────────────

describe('Phase 9 — dead-tool detection at integration level', () => {
  it('deadTools includes role-visible tools that were never called via tools/call', async () => {
    const { client, handle } = await buildServer({
      tools: FOUR_TOOL_DEFS,
      roles: ROLES,
      defaultRole: 'reader',
    });
    // reader sees tool1 + tool2; call only tool1
    await client.callTool('tool1');
    const snap = handle.getAnalytics({ role: 'reader' });
    expect(snap.summary.byRole.reader?.deadTools).toEqual(['tool2']);
    handle.destroy();
  });

  it('deadTools — search-emitted tools that were never called via tools/call REMAIN in deadTools (Pitfall 5 integration)', async () => {
    const { client, handle } = await buildServer({
      tools: FOUR_TOOL_DEFS,
      roles: ROLES,
      defaultRole: 'reader',
    });
    // search_tools may return tool1/tool2 in results, but no actual call occurs.
    await client.callTool('search_tools', { query: 'first' });
    const snap = handle.getAnalytics({ role: 'reader' });
    // Both reader-visible tools should remain in deadTools (search emission alone does not "use" them).
    expect(snap.summary.byRole.reader?.deadTools.sort()).toEqual(['tool1', 'tool2']);
    handle.destroy();
  });
});

// ─── Tests 19-22: WR-03 rename-safe RBAC parity (Phase 8 pattern) ─────────

describe('Phase 9 — WR-03 rename-safe RBAC parity (Phase 8 pattern: response.tools.map((t) => t.name))', () => {
  // These 4 tests use the LITERAL Phase 8 rename-safe pattern `response.tools.map((t) => t.name)`
  // against the wrap-mode and build-mode `tools/list` responses. The verify grep
  // `tools\.map\(\(?t\)? => t\.name\)` is the literal regex Phase 8 enforces (test/hybrid-ranking.test.ts
  // lines 131, 146-147, 178, 206, 243). The four occurrences below are the canonical sites for that grep.

  it('WR-03 #1 (build mode, admin wildcard): tools/list response yields [search_tools, call_tool]', async () => {
    const { client, handle } = await buildServer({
      tools: FOUR_TOOL_DEFS,
      roles: ROLES,
      defaultRole: 'admin',
    });
    const response = { tools: await client.listTools() };
    // WR-03 occurrence #1: literal `tools.map((t) => t.name)` against the tools/list response.
    const names = response.tools.map((t) => t.name);
    expect(names).toEqual(['search_tools', 'declare_intent', 'call_tool']);
    handle.destroy();
  });

  it('WR-03 #2 (build mode, reader subset): tools/list response yields [search_tools, call_tool] regardless of role surface', async () => {
    const { client, handle } = await buildServer({
      tools: FOUR_TOOL_DEFS,
      roles: ROLES,
      defaultRole: 'reader',
    });
    const response = { tools: await client.listTools() };
    // WR-03 occurrence #2: literal `tools.map((t) => t.name)`.
    const names = response.tools.map((t) => t.name);
    expect(names).toEqual(['search_tools', 'declare_intent', 'call_tool']);
    expect(names).not.toContain('tool1'); // even allowed underlying tools never appear here
    handle.destroy();
  });

  it('WR-03 #3 (wrap mode, reader subset): tools/list response yields [search_tools, call_tool]', async () => {
    const { client, handle } = await buildWrapServer({ defaultRole: 'reader' });
    const response = { tools: await client.listTools() };
    // WR-03 occurrence #3: literal `tools.map((t) => t.name)`.
    const names = response.tools.map((t) => t.name);
    expect(names).toEqual(['search_tools', 'declare_intent', 'call_tool']);
    expect(names).not.toContain('tool1');
    handle.destroy();
  });

  it('WR-03 #4 (wrap mode, admin wildcard): tools/list response yields [search_tools, call_tool]', async () => {
    const { client, handle } = await buildWrapServer({ defaultRole: 'admin' });
    const response = { tools: await client.listTools() };
    // WR-03 occurrence #4: literal `tools.map((t) => t.name)`.
    const names = response.tools.map((t) => t.name);
    expect(names).toEqual(['search_tools', 'declare_intent', 'call_tool']);
    handle.destroy();
  });
});
