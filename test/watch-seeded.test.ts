/**
 * WT-seeded (21A-24b; contracts draft 3.9, SC1): 10,000 seeded calls through a watch gate in wrap mode and 10,000
 * in build mode, each compared with the same call made with the gate off, in 3.9's scope: the tool's name, the
 * arguments as `JSON.stringify` writes them (key order included), and the `_meta` after the keys 3.9 removes on both
 * sides. Kept apart from `test/watch-verdicts.test.ts`: that file asserts what is recorded, this one what is forwarded.
 *
 * The calls come from `seeded()` (mulberry32: one seed, one sequence everywhere): key orders (including integer-like
 * keys, which JavaScript orders first), nesting, text outside the BMP, integers past 2^53, floats and `_meta` with
 * extension keys, trace keys, `baggage` and keys MCPack removes. A tenth of them break the rulebook (no usable amount),
 * and many are over its approval threshold, so the gate's risk stages run on the sequence: enforce mode would refuse
 * or hold those, a watch gate must forward every one. The test counts them: `metrics().decisions.wouldDeny` and
 * `wouldHold` are above zero, and no call was refused on risk.
 *
 * - Wrap mode: an SDK 2.x `Server` records `request.params`; the same server (a second instance) is called by a client
 *   directly for the gate-off side.
 * - Build mode: a handler records its `args` and `ctx.meta`; the gate-off side is the same echo `Server` as in wrap.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport, Server } from '@modelcontextprotocol/server';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { isAlwaysStripped } from '../examples/e2e/requests.js';
import { createBuildBackend, createWrapBackend } from '../src/backend.js';
import type { ToolBackend } from '../src/backend.js';
import { seeded } from '../src/conformance/seeded.js';
import type { Seeded } from '../src/conformance/seeded.js';
import type { DeploymentKeysConfig } from '../src/keys/provider.js';
import type { Rulebook } from '../src/rulebook/types.js';
import { assemble, servingSurface, startAssembled } from '../src/serve.js';
import { createTestMemoryStateStore } from '../src/state/test-only.js';
import type { MCPackConfig, ToolDefinition } from '../src/types.js';
import { HEALTHY_IO } from './support/enforce.js';

const CALLS = 10_000;
const SEED = 21_240_002;

const keys = (): DeploymentKeysConfig => ({
  request: { active: { id: 'req-1', key: randomBytes(32) } },
  requestState: { active: { id: 'rs-1', key: randomBytes(32) } },
  content: { active: { id: 'ct-1', key: randomBytes(32) } },
  webhook: { active: { id: 'wh-1', key: randomBytes(32) } },
  principal: { active: { id: 'pr-1', key: randomBytes(32) } },
});

const INPUT_SCHEMA = {
  type: 'object',
  properties: { amount: { type: 'integer', minimum: 0, maximum: 5_000_000 }, note: { type: 'string', maxLength: 64 } },
  required: ['amount'],
} as const;

const TOOLS: ToolDefinition[] = [{ name: 'pay', description: 'pay', inputSchema: INPUT_SCHEMA as never }];

/** `pay` is measured by `/amount` and held from 100: enforce would hold or refuse much of the sequence. */
const RULEBOOK: Rulebook = {
  version: 1,
  tools: { pay: { needsPlan: false, effect: 'payment', measure: { arg: '/amount', unit: 'cents' }, hold: { approvalThreshold: 100, approverRole: 'lead' }, sideEffects: 'once' } },
  planApproverRole: 'lead',
  planCaps: { '*': { tools: {}, maxExpiresInSeconds: 3600 } },
} as Rulebook;

// ─── The seeded calls ──────────────────────────────────────────────────────────

const STRINGS = ['', 'plain', 'café', '\u{1F600} emoji', '\u{1D4B3} script x', 'line\nbreak', 'quote " and \\', 'tab\there', '\u2028 separator', 'a'.repeat(40)];
const KEY_NAMES = ['b', 'a', 'z', 'm', '10', '2', '1', '100', 'é', '\u{1F600}', 'Z', 'key with space'];
const BIG_NUMBERS = [2 ** 53, 2 ** 53 + 2, 2 ** 60, 9_007_199_254_740_993, -(2 ** 63), 1e21, 123_456_789_012_345_680_000, 5e-7, 0.1 + 0.2, -1, 1.5e300];

function value(r: Seeded, depth: number): unknown {
  const kind = r.int(depth >= 3 ? 6 : 8);
  switch (kind) {
    case 0:
      return r.pick(STRINGS);
    case 1:
      return String.fromCodePoint(0x1f600 + r.int(80), 0x61 + r.int(26));
    case 2:
      return r.int(1_000_000);
    case 3:
      return r.pick(BIG_NUMBERS);
    case 4:
      return r.chance(0.5);
    case 5:
      return null;
    case 6:
      return object(r, depth + 1, 1 + r.int(5));
    default:
      return Array.from({ length: r.int(4) }, () => value(r, depth + 1));
  }
}

function object(r: Seeded, depth: number, size: number): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const name of r.shuffle(KEY_NAMES).slice(0, size)) out[name] = value(r, depth);
  return out;
}

/** The arguments of call `index`: `amount` and `note` among extra keys in a shuffled order; about one in ten has no usable amount. */
function argumentsOf(r: Seeded): Record<string, unknown> {
  const fields: Array<[string, unknown]> = [];
  if (!r.chance(0.1)) fields.push(['amount', r.chance(0.5) ? r.int(100) : 100 + r.int(2_000_000)]);
  else if (r.chance(0.5)) fields.push(['amount', r.pick(['12', -4, 1.5])]);
  if (r.chance(0.7)) fields.push(['note', r.pick(STRINGS).slice(0, 60)]);
  // Extra keys fail the rulebook's strict parse (a would-be refusal at the arguments stage); half the calls have none, so the rule stage runs on them.
  if (r.chance(0.5)) for (const [name, item] of Object.entries(object(r, 1, 1 + r.int(4)))) fields.push([`x_${name}`, item]);
  const out: Record<string, unknown> = {};
  for (const [name, item] of r.shuffle(fields)) out[name] = item;
  return out;
}

/** `_meta` for call `index`: extension keys, trace keys, `baggage` and keys MCPack removes, every value unique to the call. */
function metaOf(r: Seeded, index: number): Record<string, unknown> | undefined {
  if (r.chance(0.15)) return undefined;
  const entries: Array<[string, unknown]> = [];
  for (let k = 0; k < 1 + r.int(5); k += 1) {
    entries.push([`ext${k}.example/key`, r.pick<unknown>([`v${index}`, index, { n: index, list: [index, `s${index}`] }, [index], null, r.chance(0.5)])]);
  }
  if (r.chance(0.5)) entries.push(['traceparent', `00-${index.toString(16).padStart(32, '0')}-${(index + 1).toString(16).padStart(16, '0')}-01`]);
  if (r.chance(0.3)) entries.push(['tracestate', `seed=s${index}`]);
  if (r.chance(0.3)) entries.push(['baggage', `call=${index}`]);
  if (r.chance(0.2)) entries.push(['mcpack/execution-id', `exe_forged_${index}`]);
  if (r.chance(0.2)) entries.push(['io.modelcontextprotocol/related-task', { taskId: `t${index}` }]);
  const out: Record<string, unknown> = {};
  for (const [name, item] of r.shuffle(entries)) out[name] = item;
  return out;
}

interface Call {
  readonly arguments: Record<string, unknown>;
  readonly meta: Record<string, unknown> | undefined;
}

function sequence(): Call[] {
  const r = seeded(SEED);
  return Array.from({ length: CALLS }, (_, index) => ({ arguments: argumentsOf(r), meta: metaOf(r, index) }));
}

// ─── What the upstream received ────────────────────────────────────────────────

/** One call as an upstream saw it: the tool's name, `JSON.stringify` of the arguments, and its `_meta` in 3.9's scope. */
interface Seen {
  readonly name: string;
  readonly args: string;
  /** The `_meta` as received (before the scope's removals). */
  readonly meta: unknown;
}

/**
 * The keys 3.9 removes from the comparison, on both sides, for a request that sent `sent`: `progressToken`, MCPack's and
 * MCP's reserved keys (rules 3 and 4), and a `tracestate` sent without a `traceparent` (rule 10, which drops it in
 * both modes). Rules 1 and 11 (32 keys, 8 KiB) are not reached: a call sends at most nine keys, a few hundred bytes.
 */
function removedFrom(sent: Record<string, unknown> | undefined): ReadonlySet<string> {
  const removed = new Set<string>(['progressToken']);
  for (const key of Object.keys(sent ?? {})) if (isAlwaysStripped(key)) removed.add(key);
  if (sent === undefined || !('traceparent' in sent)) removed.add('tracestate');
  return removed;
}

/** `meta` without the removed keys, as text. */
function scopedMeta(meta: unknown, removed: ReadonlySet<string>): string {
  if (typeof meta !== 'object' || meta === null) return 'none';
  const kept = Object.entries(meta).filter(([key]) => !removed.has(key));
  return kept.length === 0 ? 'none' : JSON.stringify(Object.fromEntries(kept));
}

/** A low-level SDK 2.x server with `pay`, recording each call. */
function echoServer(seen: Seen[]): Server {
  const server = new Server({ name: 'echo-upstream', version: '1.0.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler('tools/list', () => ({ tools: TOOLS.map((tool) => ({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema })) as never }));
  server.setRequestHandler('tools/call', (request) => {
    seen.push({ name: request.params.name, args: JSON.stringify(request.params.arguments ?? null), meta: request.params._meta });
    return { content: [{ type: 'text', text: 'ok' }] };
  });
  return server;
}

const ok = (): CallToolResult => ({ content: [{ type: 'text', text: 'ok' }] });
const closers: Array<() => unknown> = [];
afterAll(async () => {
  while (closers.length > 0) await closers.pop()!();
});

/** An SDK client on a fresh in-memory pair to `connect`ed server. */
async function clientTo(connect: (transport: InMemoryTransport) => Promise<unknown>): Promise<Client> {
  const [serverEnd, clientEnd] = InMemoryTransport.createLinkedPair();
  await connect(serverEnd);
  const client = new Client({ name: 'seeded-agent', version: '1.0.0' });
  await client.connect(clientEnd);
  closers.push(() => client.close());
  return client;
}

/** A watch deployment (rulebook, test store) over `backend`; an SDK client of its own connected to the gate, and its metrics. */
async function watchClient(backend: ToolBackend, toolDefinitions: readonly ToolDefinition[]) {
  const config = { roles: { agent: { tools: '*' }, lead: { tools: '*' } }, defaultRole: 'agent', rulebook: RULEBOOK, keys: keys() } as MCPackConfig;
  const assembled = await startAssembled(
    assemble(config, { backend, toolDefinitions, serverInfo: { name: 'wt-seeded', version: '1.0.0' }, store: createTestMemoryStateStore(), enforceIo: HEALTHY_IO }),
  );
  const surface = servingSurface(assembled);
  closers.push(() => surface.handle.destroy());
  const client = await clientTo((transport) => assembled.gate.newServer(assembled.stdioPrincipal).connect(transport));
  return { client, metrics: () => surface.handle.metrics() };
}

/** Make every call through `client`; how many answered as an error (a refusal, a failure). */
async function callAll(client: Client, calls: readonly Call[]): Promise<number> {
  let errors = 0;
  for (const call of calls) {
    const result = (await client.callTool({ name: 'pay', arguments: call.arguments, ...(call.meta === undefined ? {} : { _meta: call.meta }) })) as CallToolResult;
    if (result.isError === true) errors += 1;
  }
  return errors;
}

/** Each of `off` and `on` equal, call by call, in the scope. The first difference is reported with its call. */
function expectSame(calls: readonly Call[], off: readonly Seen[], on: readonly Seen[]): void {
  expect(off).toHaveLength(calls.length);
  expect(on).toHaveLength(calls.length);
  let different = -1;
  for (let i = 0; i < calls.length; i += 1) {
    const removed = removedFrom(calls[i]!.meta);
    if (on[i]!.name !== off[i]!.name || on[i]!.args !== off[i]!.args || scopedMeta(on[i]!.meta, removed) !== scopedMeta(off[i]!.meta, removed)) {
      different = i;
      break;
    }
  }
  expect(different, different < 0 ? '' : `call ${different}: with the gate ${JSON.stringify(on[different])}, without ${JSON.stringify(off[different])}`).toBe(-1);
}

describe('WT-seeded: 10,000 seeded calls, with and without a watch gate, equal in 3.9\'s scope; none blocked on risk', () => {
  const calls = sequence();

  it('the sequence covers what it claims: key orders, integer-like keys, text outside the BMP, big integers, `_meta` and rulebook breakers', () => {
    const texts = calls.map((call) => JSON.stringify(call.arguments));
    expect(texts.some((text) => /[\u{10000}-\u{10FFFF}]/u.test(text))).toBe(true);
    expect(texts.some((text) => text.includes('9007199254740992') || text.includes('1152921504606847000'))).toBe(true);
    expect(texts.some((text) => /"x_10":.*"x_2":/.test(text))).toBe(true);
    expect(new Set(texts.map((text) => Object.keys(JSON.parse(text) as object).join(','))).size).toBeGreaterThan(500);
    expect(calls.filter((call) => call.meta === undefined).length).toBeGreaterThan(1_000);
    expect(calls.filter((call) => call.meta !== undefined && Object.keys(call.meta).some(isAlwaysStripped)).length).toBeGreaterThan(1_000);
    expect(calls.filter((call) => typeof call.arguments.amount !== 'number' || !Number.isInteger(call.arguments.amount)).length).toBeGreaterThan(500);
    expect(calls.filter((call) => typeof call.arguments.amount === 'number' && call.arguments.amount >= 100).length).toBeGreaterThan(2_000);
  });

  it('wrap mode: the upstream receives the same name, arguments and _meta through the gate as without it', async () => {
    const off: Seen[] = [];
    const direct = await clientTo((transport) => echoServer(off).connect(transport));
    expect(await callAll(direct, calls)).toBe(0);

    const on: Seen[] = [];
    const wrapped = await createWrapBackend(echoServer(on));
    closers.push(() => wrapped.backend.close?.());
    const { client, metrics } = await watchClient(wrapped.backend, wrapped.toolDefinitions);
    // Nothing is refused: every call is answered by the upstream.
    expect(await callAll(client, calls)).toBe(0);

    expectSame(calls, off, on);
    const { decisions } = metrics();
    expect(decisions.wouldHold, 'enforce mode would hold calls of the sequence; the gate saw them').toBeGreaterThan(1_000);
    expect(decisions.wouldDeny, 'and would refuse the ones with no usable amount').toBeGreaterThan(300);
    expect(decisions.held).toBe(0);
    expect(decisions.denied, 'no call blocked on risk').toBe(0);
    expect(decisions.allowed, 'every call forwarded').toBe(CALLS);
  }, 300_000);

  it('build mode: the handler receives the same arguments and _meta (`ctx.meta`) as the upstream does without the gate', async () => {
    const off: Seen[] = [];
    const direct = await clientTo((transport) => echoServer(off).connect(transport));
    expect(await callAll(direct, calls)).toBe(0);

    const on: Seen[] = [];
    const built = createBuildBackend([
      {
        name: 'pay',
        description: 'pay',
        inputSchema: INPUT_SCHEMA as never,
        handler: (args, ctx) => {
          on.push({ name: ctx.toolName, args: JSON.stringify(args), meta: ctx.meta });
          return ok();
        },
      },
    ]);
    const { client, metrics } = await watchClient(built.backend, built.toolDefinitions);
    expect(await callAll(client, calls)).toBe(0);

    expectSame(calls, off, on);
    const { decisions } = metrics();
    expect(decisions.wouldHold).toBeGreaterThan(1_000);
    expect(decisions.wouldDeny).toBeGreaterThan(300);
    expect(decisions.denied).toBe(0);
    expect(decisions.allowed).toBe(CALLS);
  }, 300_000);
});
