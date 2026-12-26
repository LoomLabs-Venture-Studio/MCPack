/**
 * Settlements that meet are all made (21B PR 5a; contracts draft 3.4, HU-O9):
 * calls that share a plan and a window and fail at the same instant all get
 * their usage back, each with its own final record.
 *
 * A real gate over the journal's file store and a stdio upstream that never
 * answers `issue_refund`; killing it fails every call in flight at once. The
 * same with two copies in processes of their own: `test/multi-copy/settlement.multi.ts`.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StrictSchema } from '../src/canonical.js';
import type { Principal } from '../src/contracts.js';
import { MCPackEngine } from '../src/core.js';
import { createGate } from '../src/gate.js';
import { prepareJournalDir } from '../src/journal/dir.js';
import { createFileStateStore } from '../src/journal/file-store.js';
import { createFileOps, nodeRawFs } from '../src/journal/fileops.js';
import type { WindowRecord } from '../src/pipeline/rolling.js';
import type { PlanRecord } from '../src/plans/plan-store.js';
import { createProxyBackend, readUpstreams } from '../src/proxy.js';
import { snapshotRoleConfig } from '../src/roles.js';
import type { Rulebook } from '../src/rulebook/types.js';
import { normaliseRulebook, policyHash } from '../src/rulebook/validate.js';
import { createGateClock } from '../src/state/memory-store.js';
import type { CallerEvidenceRecord } from '../src/state/store.js';
import { textOf } from './support/counting-upstream.js';
import { key, lockTable, person, ring } from './support/journal-gate.js';

const FIXTURE = fileURLToPath(new URL('./support/proxy-upstream.mjs', import.meta.url));
const TOOL = 'issue_refund';
const ALICE = person('person-a');
/** Calls that fail together (HU-O9). */
const CALLS = 128;
const TEST_TIMEOUT = 60_000;

const SCHEMA: StrictSchema = {
  type: 'object',
  properties: { invoice_id: { type: 'string' }, amount: { type: 'integer', minimum: 0 } },
  required: ['invoice_id', 'amount'],
};

/** Refunds under one plan, one rolling cap and one cumulative window, held from 100; a failed one had no effect. */
const RULEBOOK = {
  version: 1,
  planApproverRole: 'finance',
  planCaps: { '*': { tools: { [TOOL]: { calls: 1_000, measure: 1_000_000 } }, maxExpiresInSeconds: 86_400 } },
  rollingCaps: [{ id: 'refunds-day', tools: [TOOL], windowSeconds: 86_400, calls: 1_000 }],
  admission: { openPlans: 50, pendingHolds: 50, perMinute: 10_000, burst: 10_000, deploymentWide: 10_000 },
  tools: {
    [TOOL]: {
      needsPlan: true,
      effect: 'refund',
      measure: { arg: '/amount', unit: 'cents' },
      hold: { approvalThreshold: 900_000, when: [{ id: 'refund.large', arg: '/amount', op: 'gt', value: 99 }], approverRole: 'finance' },
      sideEffects: 'none',
      handlerTimeoutMs: 60_000,
    },
  },
} as unknown as Rulebook;

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const keys = { content: ring(key('c1')), principal: ring(key('p1')), request: ring(key('r1')) };

/** Where copies of one deployment keep their journal, and the locks they share. */
function home(): { readonly dir: string; readonly locks: ReturnType<typeof lockTable> } {
  const dir = mkdtempSync(join(tmpdir(), 'mcpack-settle-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, locks: lockTable() };
}

/** One copy: a gate over the journal in `at`, and its own stdio upstream. `fsyncMs`: what each of its flushes takes on top. */
async function startCopy(at = home(), options: { readonly fsyncMs?: number } = {}) {
  const log = join(at.dir, `upstream-${randomBytes(4).toString('hex')}.log`);
  const upstream = await createProxyBackend(
    readUpstreams([{ id: 'payments', transport: 'stdio', command: process.execPath, args: [FIXTURE, `--log=${log}`, `--hang=${TOOL}`] }]),
  );
  cleanups.push(() => upstream.backend.close?.());
  const roles = snapshotRoleConfig({ agent: { tools: [TOOL] }, finance: { tools: [] } }, [TOOL], { mode: 'enforce', allowAll: false });
  const definitions = upstream.toolDefinitions.filter((tool) => tool.name === TOOL);
  const rb = normaliseRulebook(RULEBOOK, { tools: definitions, roles, mode: 'enforce', keys: true, warn: () => undefined });
  const fsync = async (fd: number): Promise<void> => {
    if (options.fsyncMs !== undefined) await new Promise((resolve) => setTimeout(resolve, options.fsyncMs));
    return nodeRawFs.fsync(fd);
  };
  const fileOps = createFileOps({ ...nodeRawFs, fsync });
  const store = createFileStateStore({
    dir: await prepareJournalDir(join(at.dir, 'journal'), { fileOps }),
    fileOps,
    locks: at.locks.provider(),
    clock: createGateClock(),
    setting: { alg: 'sha384', contentKeyId: 'c1', principalKeyId: 'p1' },
    identity: { generation: 1, fingerprint: `sha384:${'f'.repeat(96)}`, manifest: null, mode: 'enforce' },
    policyHash: policyHash(rb),
  });
  await store.open();
  const engine = new MCPackEngine(definitions, { roles });
  const gate = createGate({
    engine,
    roles,
    roleOf: (p) => (p.subject === 'person-a' ? 'agent' : 'finance'),
    backend: upstream.backend,
    toolNames: new Set([TOOL]),
    serverInfo: { name: 'settlement-test', version: '0.0.0' },
    schemas: new Map([[TOOL, SCHEMA]]),
    rulebook: rb,
    policyHash: policyHash(rb),
    store,
    contentKey: () => keys.content,
    principalKey: () => keys.principal,
    requestKey: () => keys.request,
    holdSweepMs: 0,
  });
  cleanups.push(async () => {
    gate.destroy();
    engine.destroy();
    await store.close();
  });
  const signal = new AbortController().signal;
  const call = async (principal: Principal, tool: string, args: Record<string, unknown>) => textOf(await gate.callTool(principal, tool, args, signal));
  const seen = (): { event: string; pid?: number }[] =>
    existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as { event: string; pid?: number }) : [];
  return {
    gate,
    store,
    call,
    flushes: () => store.journalMetrics().flushes,
    async plan(): Promise<string> {
      return (JSON.parse(await call(ALICE, 'declare_intent', { goal: 'refund', tools: [TOOL] })) as { plan_handle: string }).plan_handle;
    },
    /** Resolves once the upstream holds `n` calls. */
    waiting: (n: number) => vi.waitFor(() => expect(seen().filter((e) => e.event === 'call')).toHaveLength(n), { timeout: 30_000, interval: 10 }),
    /** Kill the upstream: every call it holds fails at once. */
    kill: () => process.kill(seen().find((e) => e.event === 'start')!.pid!, 'SIGKILL'),
    /** The usage the plan and every window still count, the operations not settled, and the final records by rule. */
    async left() {
      const values = async <T>(prefix: string): Promise<T[]> => {
        const out: T[] = [];
        for await (const [, entry] of store.scan(prefix, { fresh: true })) out.push(entry.value as T);
        return out;
      };
      const final: Record<string, number> = {};
      const decisions = new Set<string>();
      await store.flush();
      for (const record of await store.readAfter(0, { limit: 1_000_000 })) {
        if (record.kind !== 'evidence' || record.record.phase !== 'completed') continue;
        const { decisionId, rulesFired } = record.record as unknown as CallerEvidenceRecord;
        final[rulesFired[0]!] = (final[rulesFired[0]!] ?? 0) + 1;
        decisions.add(decisionId);
      }
      const windows = [...(await values<WindowRecord>('usage/')), ...(await values<WindowRecord>('rolling/'))];
      return {
        plan: (await values<PlanRecord>('plan/')).map((plan) => plan.used[TOOL]),
        windows: windows.map((w) => w.buckets.reduce((sum, [, calls, measure]) => ({ calls: sum.calls + calls, measure: sum.measure + measure }), { calls: 0, measure: 0 })),
        unsettled: (await values<{ status: string }>('op/')).filter((op) => op.status === 'reserved').length,
        final,
        decisions: decisions.size,
      };
    },
  };
}

const NOTHING = { calls: 0, measure: 0 };

describe('HU-O9: calls that fail together', () => {
  it(`${CALLS} calls of one plan and one rolling cap that fail at the same instant all get their usage back, each with its completed record`, async () => {
    const copy = await startCopy();
    const plan_handle = await copy.plan();
    const calls = Promise.all(Array.from({ length: CALLS }, (_, i) => copy.call(ALICE, TOOL, { invoice_id: `inv-${i}`, amount: 2, plan_handle })));
    await copy.waiting(CALLS);
    expect((await copy.left()).plan).toEqual([{ calls: CALLS, measure: 2 * CALLS }]);
    const before = copy.flushes();
    copy.kill();
    for (const answer of await calls) expect(answer).toMatch(/^Failed: the tool did not answer\./);
    process.stdout.write(`HU-O9: ${copy.flushes() - before} flushes settled ${CALLS} calls\n`);
    expect(await copy.left()).toEqual({ plan: [NOTHING], windows: [NOTHING, NOTHING], unsettled: 0, final: { 'quota.failed_error': CALLS }, decisions: CALLS });
  }, TEST_TIMEOUT);
});
