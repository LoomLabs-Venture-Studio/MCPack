/**
 * Q10 / D8 durability checks for the file StateStore + evidence journal.
 *
 *  1. kill -9 under concurrent load: every effect the child reported must be
 *     covered by a recovered reservation (a restart never refills a budget)
 *  2. single-writer lock: refused while the writer is alive, taken over after kill -9
 *  3. torn final write (simulated power loss): detected and truncated on recovery
 *  4. corrupt record mid-file: recovery stops there and reports it
 *  5. injected disk failure: the gate fails closed, no dispatch
 *
 * Writes results/q10-durability.json.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, appendFileSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes, createHash } from 'node:crypto';
import { Gate } from './src/gate.ts';
import type { GateTool } from './src/gate.ts';
import { FileStateStore } from './src/state-store.ts';
import { EvidenceBuffer } from './src/evidence.ts';
import { Journal, LockHeldError } from './src/journal.ts';
import { staticPrincipal } from './src/identity.ts';

const HANDLE = 'pln_durability_test_handle';
const planKey = `plan:${createHash('sha256').update(HANDLE).digest('base64url')}`;

function openGate(dir: string, onEffect: () => void) {
  const { journal, recovery } = Journal.open(join(dir, 'journal.log'), 'group');
  const shared = { journal, recovery };
  const state = FileStateStore.open('', 'group', shared);
  const tools: GateTool[] = [{ name: 'act', description: 'act', inputSchema: { type: 'object', required: ['n', 'amount'], properties: { n: { type: 'integer' }, amount: { type: 'integer' } } }, handler: async () => { onEffect(); return 'done'; } }];
  const gate = new Gate({ tools, rulebook: { roles: { op: '*' }, needsPlan: ['act'], amountArg: { act: 'amount' }, caps: {} }, roleFor: () => 'op', durability: { kind: 'shared', state, evidence: EvidenceBuffer.open('', 'group', Buffer.alloc(32, 7), shared), journal } });
  return { gate, journal, recovery, state };
}

if (process.argv[2] === '--child') {
  const dir = process.argv[3]!;
  let effects = 0;
  const { gate, state } = openGate(dir, () => { effects++; process.stdout.write(`EFFECT ${effects}\n`); });
  if (!state.get(planKey)) await state.commit({ put: { [planKey]: { id: 'plan_d', principalKey: staticPrincipal('op').budgetKey, tools: ['act'], maxCalls: 1e9, maxAmount: 1e15, usedCalls: 0, usedAmount: 0, status: 'approved', expiresAt: Date.now() + 3600_000, policyHash: gate.policyHash, goal: 'durability' } } });
  process.stdout.write('READY\n');
  const p = staticPrincipal('op');
  let n = 0;
  await Promise.all(Array.from({ length: 16 }, async () => { for (;;) await gate.call(p, 'act', { n: n++, amount: 1, plan_handle: HANDLE }); }));
} else {
  const results: Record<string, unknown> = {};
  const dir = mkdtempSync(join(tmpdir(), 'mcpack-durability-'));
  const self = new URL(import.meta.url).pathname;

  // 1 + 2: kill -9 under load, lock behavior
  const killAfter = 300 + Math.floor(Math.random() * 300);
  let lastEffect = 0;
  const child = spawn(process.execPath, [self, '--child', dir], { stdio: ['ignore', 'pipe', 'inherit'] });
  let lockWhileAlive = 'not tested';
  await new Promise<void>((resolve) => {
    let buf = '';
    child.stdout.on('data', (d) => {
      buf += d.toString();
      let i: number;
      while ((i = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        if (line === 'READY') {
          try { Journal.open(join(dir, 'journal.log'), 'group'); lockWhileAlive = 'opened (BAD)'; } catch (e) { lockWhileAlive = e instanceof LockHeldError ? 'refused: LockHeldError' : `error: ${(e as Error).message}`; }
        }
        const m = /^EFFECT (\d+)$/.exec(line);
        if (m) { lastEffect = Number(m[1]); if (lastEffect >= killAfter && !child.killed) { child.kill('SIGKILL'); } }
      }
    });
    child.on('exit', () => resolve());
  });
  const sizeAfterKill = statSync(join(dir, 'journal.log')).size;
  {
    const { journal, recovery, state } = openGate(dir, () => {});
    const plan = state.get<any>(planKey)!.value;
    const ev = (recovery.records as any[]).filter((r) => r.t === 'e');
    results.killDash9 = {
      effectsReportedBeforeKill: lastEffect,
      recoveredUsedCalls: plan.usedCalls,
      noRefill: plan.usedCalls >= lastEffect,
      authorizedEvidence: ev.filter((r) => r.phase === 'authorized').length,
      completedEvidence: ev.filter((r) => r.phase === 'completed').length,
      uncommittedReservations: plan.usedCalls - ev.filter((r) => r.phase === 'completed').length,
      evidenceChain: EvidenceBuffer.verifyChain(recovery.records),
      journalBytes: sizeAfterKill,
      tornTailAfterKill: recovery.tornTail,
      bytesTruncated: recovery.bytesTruncated,
      lock: { whileWriterAlive: lockWhileAlive, afterKill: recovery.lockTakenOverFromStalePid ? `stale lock from pid ${recovery.lockTakenOverFromStalePid} taken over` : 'no stale lock' },
    };
    await journal.close();
  }

  // 3: torn final write
  appendFileSync(join(dir, 'journal.log'), '{"t":"s","ops":[["plan:x",1,{"partial":tr');
  {
    const { journal, recovery } = openGate(dir, () => {});
    results.tornFinalWrite = { tornTail: recovery.tornTail, bytesTruncated: recovery.bytesTruncated, recordsKept: recovery.records.length, chain: EvidenceBuffer.verifyChain(recovery.records) };
    await journal.close();
  }

  // 4: corrupt record in the middle of the file
  {
    const p = join(dir, 'journal.log');
    const buf = readFileSync(p);
    const mid = Math.floor(buf.length / 2);
    buf[mid] = buf[mid] === 0x41 ? 0x42 : 0x41;
    writeFileSync(p, buf);
    const before = buf.length;
    const { journal, recovery } = openGate(dir, () => {});
    results.corruptMidFile = { corruptRecordAt: recovery.corruptRecordAt ?? null, bytesTruncated: recovery.bytesTruncated, fileBytesBefore: before, note: 'the prototype truncates at the first bad record; ADR-001 requires refusing to start on mid-file corruption instead (only a torn tail is repaired automatically)' };
    await journal.close();
  }

  // 5: injected disk failure -> fail closed
  {
    let effects = 0;
    const { gate, journal } = openGate(dir, () => { effects++; });
    const p = staticPrincipal('op');
    const ok = await gate.call(p, 'act', { n: 1, amount: 1, plan_handle: HANDLE });
    journal.injectFailure();
    const refused = await gate.call(p, 'act', { n: 2, amount: 1, plan_handle: HANDLE });
    results.diskFailure = { beforeFailure: ok.content[0].text, afterFailure: refused.content[0].text, isError: !!refused.isError, effects, failClosed: effects === 1 && !!refused.isError };
  }

  rmSync(dir, { recursive: true, force: true });
  writeFileSync(new URL('./results/q10-durability.json', import.meta.url), JSON.stringify({ generated_at: new Date().toISOString(), node: process.version, ...results }, null, 2));
  console.log(JSON.stringify(results, null, 1));
  process.exit(0);
}
