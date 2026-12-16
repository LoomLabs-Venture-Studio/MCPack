/**
 * What a watch call forwards, and the unreserved path it takes (21A-17a; contracts draft 2.1 row 9, 2.4, B-21A-24;
 * WT-ordered, N11 (a), and the properties of row 9, each its own test).
 *
 * Deployments are assembled for real (`assemble`) over a test memory store with a stub backend that records exactly
 * what the gate hands it, so the comparison is made where the upstream would make it.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import type { CallToolResult } from '@modelcontextprotocol/server';
import type { GateHandlerContext, ToolBackend } from '../src/backend.js';
import { connectClientBackend, createBuildBackend, WRAP_CALL_TIMEOUT_MS } from '../src/backend.js';
import { OPERATION_META_KEY } from '../src/gate.js';
import type { DeploymentKeysConfig } from '../src/keys/provider.js';
import type { Rulebook } from '../src/rulebook/types.js';
import { assemble, servingSurface, startAssembled } from '../src/serve.js';
import type { Assembled } from '../src/serve.js';
import { createTestMemoryStateStore } from '../src/state/test-only.js';
import type { MCPackConfig, ToolDefinition } from '../src/types.js';
import { HEALTHY_IO, assembleEnforcing } from './support/enforce.js';

const keys = (): DeploymentKeysConfig => ({
  request: { active: { id: 'req-1', key: randomBytes(32) } },
  requestState: { active: { id: 'rs-1', key: randomBytes(32) } },
  content: { active: { id: 'ct-1', key: randomBytes(32) } },
  webhook: { active: { id: 'wh-1', key: randomBytes(32) } },
  principal: { active: { id: 'pr-1', key: randomBytes(32) } },
});

const TOOLS: ToolDefinition[] = [
  {
    name: 'refund',
    description: 'refund',
    inputSchema: {
      type: 'object',
      properties: { invoice: { type: 'string', maxLength: 64 }, amount: { type: 'integer', minimum: 0 }, extra: { type: 'object' } },
      required: ['invoice', 'amount'],
    },
  },
  { name: 'plain', description: 'plain', inputSchema: { type: 'object', properties: { b: { type: 'string' }, a: { type: 'string' } } } },
];

/** `refund`'s target is canonicalised and, with `onVariant: 'forward'`, forwarded in canonical form by enforce. */
const RULEBOOK: Rulebook = {
  version: 1,
  tools: {
    refund: {
      needsPlan: false,
      effect: 'refund',
      measure: { arg: '/amount', unit: 'USD cents' },
      target: { arg: '/invoice', canonicalise: ['trim', 'casefold'], pattern: '^inv-[0-9]+$', onVariant: 'forward' },
      sideEffects: 'once',
    },
    plain: { needsPlan: false },
  },
  planApproverRole: 'lead',
  planCaps: { '*': { tools: {}, maxExpiresInSeconds: 86_400 } },
} as Rulebook;

interface Seen {
  readonly tool: string;
  /** `undefined`: the gate handed the backend no arguments. */
  readonly args: Record<string, unknown> | undefined;
  readonly ctx: GateHandlerContext;
  /** The operation records in the store while the backend was running the call. */
  readonly operations: readonly string[];
}

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function deployment(mode: 'watch' | 'enforce', input: { rulebook?: boolean } = {}) {
  const seen: Seen[] = [];
  const store = createTestMemoryStateStore();
  const backend: ToolBackend = {
    async call(name, args, ctx): Promise<CallToolResult> {
      const operations: string[] = [];
      for await (const [key] of store.scan('op/')) operations.push(key);
      seen.push({ tool: name, args, ctx, operations });
      return { content: [{ type: 'text', text: 'ok' }] };
    },
  };
  const useRulebook = input.rulebook !== false;
  const config: MCPackConfig = {
    roles: { agent: { tools: '*' }, lead: { tools: '*' } },
    defaultRole: 'agent',
    ...(useRulebook ? { rulebook: RULEBOOK, keys: keys() } : { allowAll: undefined }),
  } as MCPackConfig;
  if (!useRulebook) {
    delete (config as { allowAll?: unknown }).allowAll;
  }
  const given = { backend, toolDefinitions: TOOLS, serverInfo: { name: 'wb-test', version: '1.0.0' }, ...(useRulebook ? { store } : {}) };
  const assembled: Assembled = await startAssembled(
    mode === 'enforce' ? assembleEnforcing(config, given) : assemble(config, { ...given, enforceIo: HEALTHY_IO }),
  );
  const surface = servingSurface(assembled);
  cleanups.push(() => surface.handle.destroy());
  const signal = new AbortController().signal;
  return {
    seen,
    store,
    assembled,
    call: (tool: string, args: unknown, meta?: Record<string, unknown>) =>
      assembled.gate.callTool(assembled.stdioPrincipal, tool, args, signal, meta === undefined ? undefined : { meta }),
  };
}

describe('WT-ordered: arguments equal as sent in watch and canonical in enforce', () => {
  // Nesting, integer-like keys ('10' and '2' order numerically as properties, but 10 < 2 as canonical text), and a
  // target the rule would canonicalise ('  INV-7 ' -> 'inv-7').
  const SENT = { invoice: '  INV-7 ', amount: 500, extra: { z: 1, a: { y: 2, b: 1 }, '10': 'ten', '2': 'two' } };

  it('watch forwards the copy as sent (keys in the order sent, the target in the spelling sent); enforce forwards the canonical form', async () => {
    const watch = await deployment('watch');
    const enforce = await deployment('enforce');
    await watch.call('refund', SENT);
    await enforce.call('refund', SENT);
    // What the upstream receives, as the ledger records it: `JSON.stringify`.
    expect(JSON.stringify(watch.seen[0]!.args)).toBe(JSON.stringify(SENT));
    expect(JSON.stringify(enforce.seen[0]!.args)).toBe('{"amount":500,"extra":{"2":"two","10":"ten","a":{"b":1,"y":2},"z":1},"invoice":"inv-7"}');
    expect(JSON.stringify(watch.seen[0]!.args)).not.toBe(JSON.stringify(enforce.seen[0]!.args));
  });

  it('the same through call_tool, the same call path', async () => {
    const watch = await deployment('watch');
    await watch.call('call_tool', { name: 'refund', arguments: SENT });
    expect(JSON.stringify(watch.seen[0]!.args)).toBe(JSON.stringify(SENT));
  });

  it('a tool with no engine reading it goes on as sent in both modes, and a reserved argument is removed', async () => {
    const watch = await deployment('watch');
    await watch.call('plain', { b: 'x', plan_handle: 'pln_ignored', a: 'y' });
    expect(JSON.stringify(watch.seen[0]!.args)).toBe('{"b":"x","a":"y"}');
  });

  it('what stage 7 and argHash read is still the canonical form: a watch call\'s record hashes the canonical arguments, as enforce\'s', async () => {
    const watch = await deployment('watch');
    const enforce = await deployment('enforce');
    await watch.call('refund', SENT);
    await enforce.call('refund', SENT);
    const hashOf = async (d: Awaited<ReturnType<typeof deployment>>): Promise<unknown> => {
      for await (const [, entry] of d.store.scan('evidence/')) {
        const record = entry.value as { phase?: string; argHash?: string };
        if (record.phase === 'authorized') return record.argHash;
      }
      return undefined;
    };
    // The two deployments' keys differ, so the hashes can't be compared; the record carries one, as in enforce.
    expect(await hashOf(watch)).toMatch(/^hmac-sha384:ct-1:/);
    expect(await hashOf(enforce)).toMatch(/^hmac-sha384:ct-1:/);
  });
});

describe('arguments omitted stay omitted (B-21A-24)', () => {
  it('a watch call that omits `arguments` reaches the backend with none; `{}` and a plan_handle alone reach it as `{}`', async () => {
    const watch = await deployment('watch');
    await watch.call('plain', undefined);
    await watch.call('plain', {});
    await watch.call('plain', { plan_handle: 'pln_x' });
    await watch.call('call_tool', { name: 'plain' });
    await watch.call('call_tool', { name: 'plain', arguments: {} });
    expect(watch.seen.map((s) => s.args)).toEqual([undefined, {}, {}, undefined, {}]);
  });

  it('enforce still sends `{}` for a request that omits them', async () => {
    const enforce = await deployment('enforce');
    await enforce.call('plain', undefined);
    await enforce.call('refund', { invoice: 'inv-1', amount: 1 });
    expect(enforce.seen[0]!.args).toEqual({});
  });

  it('a build-mode handler receives {} for omitted arguments, in both modes', async () => {
    for (const mode of ['watch', 'enforce'] as const) {
      const got: unknown[] = [];
      const built = createBuildBackend([{ name: 'plain', description: 'p', inputSchema: { type: 'object' }, handler: (args) => (got.push(args), 'ok') }]);
      const config = { roles: { agent: { tools: '*' } }, defaultRole: 'agent', allowAll: undefined } as unknown as MCPackConfig;
      delete (config as { allowAll?: unknown }).allowAll;
      const given = { ...built, serverInfo: { name: 'wb', version: '1' } };
      const assembled = await startAssembled(mode === 'enforce' ? assembleEnforcing(config, given) : assemble(config, { ...given, enforceIo: HEALTHY_IO }));
      cleanups.push(() => servingSurface(assembled).handle.destroy());
      await assembled.gate.callTool(assembled.stdioPrincipal, 'plain', undefined, new AbortController().signal);
      expect(got).toEqual([{}]);
    }
  });

  it('the wrap and proxy client sends no `arguments` for undefined, `{}` for {}, and no timeout of MCPack\'s own (2_147_483_647 ms)', async () => {
    const sent: { params: Record<string, unknown>; options: { timeout?: number } }[] = [];
    const inner = {
      connect: async () => undefined,
      setNotificationHandler: () => undefined,
      request: async () => ({ tools: [{ name: 'plain', inputSchema: { type: 'object' } }] }),
      getServerVersion: () => ({ name: 'up', version: '1' }),
      callTool: async (params: Record<string, unknown>, options: { timeout?: number }) => (
        sent.push({ params, options }), { content: [{ type: 'text', text: 'ok' }] }
      ),
      close: async () => undefined,
    };
    const { backend } = await connectClientBackend(inner as never, {} as never, { noTools: 'none', defaultServerInfo: { name: 'd', version: '0' } });
    const ctx = Object.freeze({ toolName: 'plain', principal: undefined as never, role: undefined, signal: new AbortController().signal });
    await backend.call('plain', undefined, ctx);
    await backend.call('plain', {}, ctx);
    expect(sent.map((s) => Object.hasOwn(s.params, 'arguments'))).toEqual([false, true]);
    expect(sent[1]!.params['arguments']).toEqual({});
    for (const s of sent) expect(JSON.stringify(s)).not.toContain('mcpack/');
    expect(WRAP_CALL_TIMEOUT_MS).toBe(2_147_483_647);
    for (const s of sent) expect(s.options.timeout).toBe(2_147_483_647);
  });
});

describe('row 9: a watch call takes the unreserved path', () => {
  it('no operation record is written, even for a rulebook tool with a side effect, and the records are an authorized and a completed', async () => {
    const watch = await deployment('watch');
    await watch.call('refund', { invoice: 'inv-1', amount: 1 });
    expect(watch.seen[0]!.operations).toEqual([]);
    const phases: string[] = [];
    for await (const [, entry] of watch.store.scan('evidence/')) phases.push((entry.value as { phase: string }).phase);
    expect(phases.sort()).toEqual(['authorized', 'completed']);
    // The same call in enforce holds an operation record while it runs: the test tells the paths apart.
    const enforce = await deployment('enforce');
    await enforce.call('refund', { invoice: 'inv-1', amount: 1 });
    expect(enforce.seen[0]!.operations).toHaveLength(1);
  });

  it('no idempotency key, execution ID or MCPack operation reaches the backend, even when an operation ID is offered', async () => {
    const watch = await deployment('watch');
    await watch.call('refund', { invoice: 'inv-2', amount: 2 }, { [OPERATION_META_KEY]: 'op-offered' });
    const ctx = watch.seen[0]!.ctx;
    expect(ctx.idempotencyKey).toBeUndefined();
    expect(ctx.executionId).toBeUndefined();
    expect(Object.keys(ctx).sort()).toEqual(['principal', 'role', 'signal', 'toolName']);
    // Enforce names the operation and gives the key.
    const enforce = await deployment('enforce');
    await enforce.call('refund', { invoice: 'inv-2', amount: 2 }, { [OPERATION_META_KEY]: 'op-offered' });
    expect(typeof enforce.seen[0]!.ctx.idempotencyKey).toBe('string');
  });

  it('a retry carrying an operation ID is not reconciled: it runs again', async () => {
    const watch = await deployment('watch');
    for (let i = 0; i < 2; i += 1) await watch.call('refund', { invoice: 'inv-3', amount: 3 }, { [OPERATION_META_KEY]: 'op-same' });
    expect(watch.seen).toHaveLength(2);
    const enforce = await deployment('enforce');
    for (let i = 0; i < 2; i += 1) await enforce.call('refund', { invoice: 'inv-3', amount: 3 }, { [OPERATION_META_KEY]: 'op-same' });
    expect(enforce.seen).toHaveLength(1);
  });
});

describe('N11 (a): a deployment with neither rulebook nor risk engine blocks the same in both modes', () => {
  it('identity, roles and the always-on checks block identically; only what is forwarded differs', async () => {
    const watch = await deployment('watch', { rulebook: false });
    const enforce = await deployment('enforce', { rulebook: false });
    const hostile: [string, unknown][] = [
      ['plain', 'not an object'],
      ['plain', JSON.parse('{"a":"x","__proto__":{"b":1}}')],
      ['plain', { a: Number.NaN }],
      ['plain', { a: new Date(0) }],
      ['no_such_tool', {}],
    ];
    const answers = async (d: typeof watch): Promise<string[]> => {
      const out: string[] = [];
      for (const [tool, args] of hostile) {
        const result = await d.call(tool, args);
        out.push(JSON.stringify([result.isError, ((result.content[0] as { text: string }).text).replace(/dec_[A-Za-z0-9_-]+/, 'dec')]));
      }
      return out;
    };
    expect(await answers(watch)).toEqual(await answers(enforce));
    expect(watch.seen).toEqual([]);
    expect(enforce.seen).toEqual([]);
    // No principal: the same refusal in both modes.
    for (const d of [watch, enforce]) {
      const result = await d.assembled.gate.callTool(undefined, 'plain', {}, new AbortController().signal);
      expect(result).toMatchObject({ isError: true, content: [{ text: 'Unknown tool: plain' }] });
    }
    // What differs is what is forwarded: arguments omitted.
    await watch.call('plain', undefined);
    await enforce.call('plain', undefined);
    expect([watch.seen[0]!.args, enforce.seen[0]!.args]).toEqual([undefined, {}]);
  });

  it('keeps no journal, so D9 and the fence do not apply to it in either mode: no evidence is written, the call runs', async () => {
    for (const mode of ['watch', 'enforce'] as const) {
      const d = await deployment(mode, { rulebook: false });
      expect((await d.call('plain', { a: 'x' })).isError).not.toBe(true);
      expect(d.seen).toHaveLength(1);
    }
  });
});
