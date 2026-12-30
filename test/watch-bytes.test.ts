/**
 * WT-bytes (21A-24b; contracts draft 3.9, SC1): what a watch gate forwards is what the same client would have sent
 * the upstream with the gate off, in the scope 3.9 names and no wider. Kept apart from `test/watch-verdicts.test.ts`:
 * a verdict test asserts what is recorded, this asserts what the upstream receives.
 *
 * The example's own requests (`examples/e2e/requests.ts`: the ones `run.ts` makes) go twice to the example's counting
 * upstream (`counting-upstream.mjs`): straight to it, and through the example's watch gate (`gate.ts`: proxy mode over
 * stdio, with the example's manifest and rulebook, run from the built package in `dist/`). The upstream's ledger
 * records `params` as it received them (`name`, `arguments ?? null`, `_meta`), and the two ledgers are compared line by
 * line. The client is a raw JSON-RPC one over the child's stdio, so each request is the same bytes on both runs, and
 * `1e999` can be written on the wire, which an SDK client can't.
 *
 * 3.9's scope:
 * - `params.name`: equal in the ledgers. The client calls the gate with the upstream's ID in front (`counting.`).
 * - `params.arguments`: `JSON.stringify` equal, key order and absence included (the ledger's `arguments ?? null`).
 * - `params._meta`: equal after removing, on both sides, `progressToken`, the keys rules 1 to 4 drop or strip (2a
 *   included), the keys rules 10 and 11 drop and the SDK's per-request envelope keys (`io.modelcontextprotocol/*`).
 * Not covered: the JSON-RPC `id`, whitespace and escape spelling, framing, anything the upstream's SDK adds.
 *
 * Build first (`npm run build`): the gate runs from `dist/`.
 */
import { describe, expect, it } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { isAlwaysStripped } from '../examples/e2e/requests.js';
import { LARGE_REFUND, LOOKUP, SMALL_REFUND, UNPLANNED_REFUND, agentMeta, agentOwnKeys } from '../examples/e2e/requests.js';
import { parseLedger } from '../examples/e2e/ledger.js';
import type { Delivery } from '../examples/e2e/ledger.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const UPSTREAM = join(ROOT, 'examples/e2e/counting-upstream.mjs');
const GATE = join(ROOT, 'examples/e2e/gate.ts');
const MCPACK_BIN = join(ROOT, 'dist/bin/mcpack.js');

/** A JSON value the test writes on the wire as the literal `1e999` (an SDK client can't send it). */
const INFINITY_MARK = '__e2e_1e999__';
/** The key past which rule 1 drops (3.2): the first 32 keys, in the order sent. */
const KEY_LIMIT = 32;

interface Request {
  readonly label: string;
  readonly tool: string;
  /** `undefined`: no `arguments` key on the wire. */
  readonly arguments?: Record<string, unknown>;
  readonly meta: Record<string, unknown>;
}

/** Many extension keys, after the agent's own four: 40 keys in all. */
const manyKeys = (): Record<string, unknown> => Object.fromEntries(Array.from({ length: 36 }, (_, i) => [`many.example/k${String(i).padStart(2, '0')}`, `value-${i}`]));

/** The script: the example's own calls (no plan handle: 3.9's scope has none), then the four special requests. */
function script(): Request[] {
  const calls: Omit<Request, 'meta'>[] = [
    { label: 'lookup', tool: 'lookup_invoice', arguments: LOOKUP },
    { label: 'refund with no plan', tool: 'issue_refund', arguments: UNPLANNED_REFUND },
    { label: 'small refund', tool: 'issue_refund', arguments: SMALL_REFUND },
    { label: 'large refund (keys not in canonical order)', tool: 'issue_refund', arguments: LARGE_REFUND },
  ];
  const requests: Request[] = calls.map((call, index) => ({ ...call, meta: agentMeta(index + 1) }));
  const n = (): number => requests.length + 1;
  requests.push({ label: 'no arguments', tool: 'lookup_invoice', meta: agentMeta(n()) });
  requests.push({
    label: 'reserved keys',
    tool: 'lookup_invoice',
    arguments: LOOKUP,
    meta: { ...agentMeta(n()), ...agentOwnKeys(n()), 'io.modelcontextprotocol/related-task': { taskId: `task-${n()}` } },
  });
  requests.push({ label: '40 keys', tool: 'lookup_invoice', arguments: LOOKUP, meta: { ...agentMeta(n()), ...manyKeys() } });
  requests.push({ label: 'a 1e999 value', tool: 'lookup_invoice', arguments: LOOKUP, meta: { ...agentMeta(n()), 'infinite.example/value': INFINITY_MARK } });
  return requests;
}

/** A JSON-RPC client over a child's stdio, writing each request as given. */
class RawClient {
  readonly stderr: string[] = [];
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, (message: Record<string, unknown>) => void>();
  private readonly closed: Promise<void>;
  private nextId = 1;

  constructor(command: string, args: readonly string[]) {
    const { MCPACK_E2E_FAULT: _fault, ...env } = process.env;
    this.child = spawn(command, [...args], { stdio: ['pipe', 'pipe', 'pipe'], env, cwd: ROOT });
    createInterface({ input: this.child.stdout }).on('line', (line) => {
      let message: Record<string, unknown>;
      try {
        message = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return;
      }
      const resolve = typeof message.id === 'number' ? this.pending.get(message.id) : undefined;
      if (resolve !== undefined) resolve(message);
    });
    createInterface({ input: this.child.stderr }).on('line', (line) => this.stderr.push(line));
    this.closed = new Promise((resolve) => this.child.once('close', () => resolve()));
  }

  /** Send one request, `text` being its JSON; the response's message. */
  private send(id: number, text: string): Promise<Record<string, unknown>> {
    return new Promise((resolve) => {
      this.pending.set(id, resolve);
      this.child.stdin.write(`${text}\n`);
    });
  }

  request(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    // The one value JSON.stringify can't write: the literal 1e999.
    const text = JSON.stringify({ jsonrpc: '2.0', id, method, params }).replace(`"${INFINITY_MARK}"`, '1e999');
    return this.send(id, text);
  }

  notify(method: string): void {
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method })}\n`);
  }

  async initialize(): Promise<void> {
    const reply = await this.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'wt-bytes', version: '1.0.0' } });
    expect(reply.error, JSON.stringify(reply)).toBeUndefined();
    this.notify('notifications/initialized');
  }

  /** End the child's stdin (the gate stops in order) and wait for it to exit. */
  async close(): Promise<void> {
    this.child.stdin.end();
    await this.closed;
  }
}

/** What each hop's reply said, for a failure message. */
const brief = (reply: Record<string, unknown>): string => JSON.stringify(reply).slice(0, 300);

/** `prefix`: what the gate has in front of the upstream's own tool names; nothing with the gate off. */
async function sendScript(client: RawClient, requests: readonly Request[], prefix = ''): Promise<void> {
  await client.initialize();
  for (const request of requests) {
    const reply = await client.request('tools/call', {
      name: `${prefix}${request.tool}`,
      ...(request.arguments === undefined ? {} : { arguments: request.arguments }),
      _meta: request.meta,
    });
    // The upstream or the gate answered the call (an error result is still an answer; a protocol error is not).
    expect(reply.result, `${request.label}: ${brief(reply)}`).toBeDefined();
  }
}

/** The ledger of one run. */
function ledgerOf(file: string): readonly Delivery[] {
  return parseLedger(readFileSync(file, 'utf8'));
}

/** Run the script straight to the counting upstream (the gate off). */
async function runDirect(dir: string, requests: readonly Request[]): Promise<readonly Delivery[]> {
  const ledger = join(dir, 'direct-ledger.jsonl');
  const client = new RawClient(process.execPath, [UPSTREAM, `--ledger=${ledger}`]);
  await sendScript(client, requests);
  await client.close();
  return ledgerOf(ledger);
}

/** Run the script through the example's watch gate: proxy mode over stdio, in front of the same upstream. */
async function runGated(dir: string, requests: readonly Request[]): Promise<{ ledger: readonly Delivery[]; stderr: readonly string[] }> {
  const run = join(dir, 'gated');
  const made = spawnSync('mkdir', ['-m', '700', run]);
  expect(made.status).toBe(0);
  const keys = spawnSync(process.execPath, [MCPACK_BIN, 'keys', 'init', join(run, 'keys.json'), '--json'], { encoding: 'utf8' });
  expect(keys.status, keys.stderr).toBe(0);
  const client = new RawClient(process.execPath, ['--import', 'tsx', GATE, run]);
  await sendScript(client, requests, 'counting.');
  await client.close();
  return { ledger: ledgerOf(join(run, 'ledger.jsonl')), stderr: client.stderr };
}

/** The keys of `request`'s `_meta` that 3.9 removes on both sides: they are a documented difference, not forwarded or not comparable. */
function removedKeys(request: Request): Set<string> {
  const removed = new Set<string>(['progressToken']);
  Object.keys(request.meta).forEach((key, index) => {
    if (index >= KEY_LIMIT || isAlwaysStripped(key) || request.meta[key] === INFINITY_MARK) removed.add(key);
  });
  return removed;
}

/** `meta` as 3.9 compares it: without the removed keys and the SDK's envelope keys; `undefined` when nothing is left. */
function scoped(meta: Delivery['_meta'], removed: ReadonlySet<string>): Record<string, unknown> | undefined {
  if (meta === undefined) return undefined;
  const kept = Object.entries(meta).filter(([key]) => !removed.has(key) && !key.startsWith('io.modelcontextprotocol/'));
  return kept.length === 0 ? undefined : Object.fromEntries(kept);
}

describe('WT-bytes: a watch gate forwards what the same client sends the upstream with the gate off (draft 3.9)', () => {
  it('the ledgers match line by line in 3.9\'s scope; the reserved, many-key and infinite-value requests differ as documented, and no more', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wt-bytes-'));
    try {
      const requests = script();
      const direct = await runDirect(dir, requests);
      const { ledger: gated, stderr } = await runGated(dir, requests);

      expect(direct, 'every request reached the upstream with the gate off').toHaveLength(requests.length);
      expect(gated, `every request reached the upstream through the gate (the gate's stderr: ${stderr.join(' | ')})`).toHaveLength(requests.length);
      // The gate is in watch mode, not enforce: the run is the one the example prints its mode line for.
      expect(stderr.some((line) => line.startsWith("e2e-gate: ready: serving stdio as the agent; handle.metrics().copy.mode is 'watch'"))).toBe(true);
      // The one other line: a watch gate names the tool server it starts itself, once.
      expect(stderr.filter((line) => line.startsWith('MCPack:') && !line.startsWith('MCPack: watch mode ') && !line.startsWith('MCPack: warning: fsync p99'))).toEqual([
        "MCPack: this gate starts tool server \"counting\" as the gate's own user: it could read every key and credential, approve calls and change the record.",
      ]);

      for (const [index, request] of requests.entries()) {
        const off = direct[index]!;
        const on = gated[index]!;
        const removed = removedKeys(request);
        const label = request.label;
        // params.name
        expect(on.tool, label).toBe(off.tool);
        // params.arguments: JSON.stringify equal, key order and absence included (the ledger writes `arguments ?? null`).
        expect(JSON.stringify(on.arguments), label).toBe(JSON.stringify(off.arguments));
        expect(JSON.stringify(on.arguments), `${label}: the arguments as the client sent them`).toBe(JSON.stringify(request.arguments ?? null));
        // params._meta, after the removals on both sides.
        expect(JSON.stringify(scoped(on._meta, removed)), label).toBe(JSON.stringify(scoped(off._meta, removed)));
        // ... and the scope is not empty: the extension key, traceparent, tracestate and baggage did arrive, each request's own.
        expect(Object.keys(scoped(on._meta, removed) ?? {}).slice(0, 4), label).toEqual(['e2e-agent/note', 'traceparent', 'tracestate', 'baggage']);
        expect((on._meta ?? {})['e2e-agent/note'], label).toBe(request.meta['e2e-agent/note']);
        expect((on._meta ?? {}).traceparent, label).toBe(request.meta.traceparent);
      }

      // Each value is unique to its request, so a key the SDK also sets could not pass for the agent's.
      const traceparents = gated.map((delivery) => (delivery._meta ?? {}).traceparent);
      expect(new Set(traceparents).size).toBe(requests.length);

      // The documented differences, the whole of them. The ordinary requests (0 to 4) match with nothing removed.
      for (const index of [0, 1, 2, 3, 4]) {
        expect(JSON.stringify(gated[index]!._meta), requests[index]!.label).toBe(JSON.stringify(direct[index]!._meta));
      }
      // No arguments: neither side's upstream saw any (null in the ledger), though the gate checked and recorded the call.
      expect(requests[4]!.arguments).toBeUndefined();
      expect(gated[4]!.arguments).toBeNull();
      expect(direct[4]!.arguments).toBeNull();

      const keysOf = (delivery: Delivery): string[] => Object.keys(delivery._meta ?? {});
      // Reserved keys (rules 3 and 4): the upstream sees them with the gate off, never through it.
      const reserved = requests[5]!;
      expect(keysOf(direct[5]!).filter((key) => !keysOf(gated[5]!).includes(key)).sort()).toEqual(['io.modelcontextprotocol/related-task', 'mcpack/execution-id', 'mcpack/idempotency-key']);
      expect(keysOf(gated[5]!).filter((key) => !keysOf(direct[5]!).includes(key))).toEqual([]);
      expect(JSON.stringify(gated[5]!._meta)).not.toContain(String(reserved.meta['mcpack/execution-id']));
      // Many keys (rule 1): the first 32 of the 40 in the order sent, as far as they pass; the rest dropped.
      const many = requests[6]!;
      const sentKeys = Object.keys(many.meta);
      expect(sentKeys).toHaveLength(40);
      expect(keysOf(direct[6]!)).toEqual(sentKeys);
      expect(keysOf(gated[6]!)).toEqual(sentKeys.slice(0, KEY_LIMIT));
      // An infinite value (rule 2a): the key is dropped by the gate; the upstream behind no gate receives it (as null in a ledger).
      expect(keysOf(direct[7]!)).toContain('infinite.example/value');
      expect(keysOf(gated[7]!)).not.toContain('infinite.example/value');
      expect(keysOf(gated[7]!)).toEqual(keysOf(direct[7]!).filter((key) => key !== 'infinite.example/value'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});
