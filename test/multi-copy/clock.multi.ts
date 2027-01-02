/**
 * The gate's time across copies, with real processes (plan 19-14; R-33;
 * FU-07; D-18-51; D-19-18, D-19-19; ADR-001 §7 T-T1, T-T2; 19-FORMAT-DRAFT
 * §2.1). Each copy's system clock is injected (`wallOffsetMs`, `setClock`);
 * the real clock is never changed, and nothing sleeps for a clock. The one
 * real wait (T-T1) lets a queued batch reach the write lock, as RA-1 does.
 *
 * - T-T1: a direct call's reservation waits at the write lock, held by
 *   another process, across its plan's expiry, with the plan's version
 *   unchanged: it is refused by `notAfter` and nothing is dispatched. The
 *   clock stands exactly at `expiresAt`, which counts as expired. The same
 *   for a plan hold's approval.
 * - T-T2: a backward step of an hour, on one copy and then on all copies:
 *   expired plans and holds stay expired, no header or record time written
 *   after the step is below any written before it, and the step is logged.
 * - CL-1: a copy whose clock is 10 s ahead puts another in the clock alarm
 *   once it reads its batches; the alarm clears when that copy's clock
 *   catches up. Every state is asserted after an explicit catch-up, on what
 *   the copy has read: copies also catch up in the background (the duties'
 *   retries, the sweep's fresh read), so when they read is never assumed.
 *   A copy started 10 s ahead does the same with its startup batches.
 * - CL-4: two copies starting at once after `mcpack journal clock-reset`
 *   process the request exactly once.
 *
 * Children run `dist/` (`npm run build` first).
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFileOps } from '../../src/journal/fileops.js';
import type { BatchHeader, JournalRecord } from '../../src/journal/format.js';
import { inspectJournal, recover } from '../../src/journal/recover.js';
import { MCPACK_EXIT, runMcpackCli } from '../../src/journal/tool.js';
import { CLOCK_UNAVAILABLE_TEXT, PLAN_HINT_TEXTS } from '../../src/pipeline/refusals.js';
import { copyDeployment, startLockHelper } from '../support/copy-runner.js';
import type { CallAnswer, CopyDeployment, CopyProcess, StartOptions } from '../support/copy-runner.js';

const roots: string[] = [];
const procs: CopyProcess[] = [];

afterEach(async () => {
  for (const proc of procs.splice(0)) await proc.kill().catch(() => undefined);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function root(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mcpack-mc-clock-'));
  roots.push(dir);
  return dir;
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

type Declared = { readonly status: string; readonly plan_handle?: string; readonly hold_id?: string };
type PlanState = { readonly version: number; readonly status: string; readonly expiresAt: number } | null;
type ClockState = { readonly now: number; readonly alarms: number; readonly active: boolean; readonly stepMs: number };
type Decision = { readonly ok: boolean; readonly status?: string; readonly reason?: string };

const plain = (text: string): string => text.replace(/ \(decision dec_[A-Za-z0-9_-]+\)$/, '');

async function copies(d: CopyDeployment, n: number, options: StartOptions = {}): Promise<CopyProcess[]> {
  const started = await d.startMany(n, options);
  procs.push(...started);
  return started;
}

/** Every batch of the journal, verified, with its records. */
async function batches(d: CopyDeployment): Promise<{ readonly header: BatchHeader; readonly records: readonly JournalRecord[] }[]> {
  const out: { header: BatchHeader; records: readonly JournalRecord[] }[] = [];
  await recover(d.journalPath, createFileOps(), { onBatch: (b) => void out.push({ header: b.header, records: b.records }) });
  expect((await inspectJournal(d.journalPath, createFileOps())).damage).toBeNull();
  return out;
}

/**
 * What a failed CL-4 needs to be understood (seen once under load): every batch that touches the plan, the
 * reset request or the clock, with its writer and header time, then both copies' writer numbers and stderr.
 */
async function planTrail(d: CopyDeployment, planKey: string, copies_: readonly CopyProcess[], paid: CopyProcess): Promise<string> {
  const lines: string[] = [`paid on writer ${paid.writer}; copies are writers ${copies_.map((c) => c.writer).join(' and ')}`];
  await recover(d.journalPath, createFileOps(), {
    onBatch: (batch) => {
      const parts: string[] = [];
      for (const r of batch.records) {
        if (r.kind === 'state' && r.key === planKey) {
          const plan = r.value as Record<string, unknown> | null;
          parts.push(`plan seq ${r.seq}: ${plan === null ? 'deleted' : `${String(plan['status'])}, expiresAt ${String(plan['expiresAt'])}, used ${JSON.stringify(plan['used'])}`}`);
        } else if (r.kind === 'state' && r.key === 'mcpack/clock-reset') {
          parts.push(`request seq ${r.seq}: ${JSON.stringify(r.value)}`);
        } else if (r.kind === 'evidence' && r.record.phase === 'clock') {
          parts.push(`clock seq ${r.record.seq}: ${JSON.stringify((r.record as unknown as Record<string, unknown>)['clock'])}`);
        }
      }
      if (parts.length > 0) lines.push(`batch seq ${batch.header.firstSeq}, writer ${batch.header.writer}, time ${batch.header.time}: ${parts.join('; ')}`);
    },
  });
  for (const copy of copies_) lines.push(`writer ${copy.writer} stderr:\n${copy.stderr}`);
  return lines.join('\n');
}

function evidence(list: readonly { readonly records: readonly JournalRecord[] }[]): Record<string, unknown>[] {
  return list.flatMap((b) => b.records.filter((r) => r.kind === 'evidence').map((r) => r.record as unknown as Record<string, unknown>));
}

describe('T-T1: a batch held at the write lock across its plan expiry is refused by notAfter', () => {
  it(
    "T-T1: a direct call's reservation waits at the write lock (another process holds it) while the copy's clock reaches the plan's expiresAt exactly: refused by notAfter, nothing dispatched, the plan's version unchanged",
    async () => {
      const d = copyDeployment(root(), { durableWaitTimeoutMs: 30_000, holdSweepMs: 0 });
      const [a, b] = await copies(d, 2);
      const lock = await startLockHelper(d.root);
      procs.push(lock);
      await lock.request('open', { dir: d.journalDir });
      // Copy B declares the plan; copy A spends it.
      const declared = await b!.request<Declared>('declare', { tool: 'pay', calls: 5, seconds: 60 });
      expect(declared.status).toBe('approved');
      await new Promise((resolve) => setTimeout(resolve, 900));
      const before = await a!.request<PlanState>('plan', { handle: declared.plan_handle });
      expect(before?.status).toBe('approved');
      const notAfter = (await a!.request<{ conflicts: { notAfter: number } }>('metrics')).conflicts.notAfter;

      await lock.request('hold', { dir: d.journalDir, name: 'write', mode: 'exclusive' });
      const call = a!.request<CallAnswer>('call', { tool: 'pay', args: { amount: 5, plan_handle: declared.plan_handle } });
      // The reservation passes stage 6 on A's clock and waits at the lock (a process wait, not a clock wait).
      await new Promise((resolve) => setTimeout(resolve, 500));
      // A's clock stands exactly at the plan's expiry: a call then counts as expired.
      await a!.request('setClock', { at: before!.expiresAt });
      await lock.request('release', { dir: d.journalDir, name: 'write' });
      const answer = await call;
      expect(answer.isError).toBe(true);
      expect(answer.text).toMatch(/^Refused\. \(decision dec_/);
      expect(d.upstream().filter((line) => line.tool === 'pay')).toEqual([]);
      expect((await a!.request<{ conflicts: { notAfter: number } }>('metrics')).conflicts.notAfter).toBe(notAfter + 1);
      const after = await a!.request<PlanState>('plan', { handle: declared.plan_handle });
      expect(after).toEqual(before);
      // The refusal is recorded with the commit-time rule.
      const denied = evidence(await batches(d)).filter((r) => r['phase'] === 'denied' && r['tool'] === 'pay');
      expect(denied.map((r) => r['rulesFired'])).toEqual([['plan.expired_at_commit']]);
    },
    60_000,
  );

  it(
    "T-T1: a plan hold's approval waits at the write lock while the approving copy's clock reaches the plan's expiresAt: refused by notAfter, and the plan is never approved",
    async () => {
      const d = copyDeployment(root(), { durableWaitTimeoutMs: 30_000, holdSweepMs: 0 });
      const [a, b] = await copies(d, 2);
      const lock = await startLockHelper(d.root);
      procs.push(lock);
      await lock.request('open', { dir: d.journalDir });
      // Above the cap: held for the finance role.
      const declared = await b!.request<Declared>('declare', { tool: 'pay', calls: 200_000, seconds: 60 });
      expect(declared.status).toBe('held');
      await new Promise((resolve) => setTimeout(resolve, 900));
      const before = await a!.request<PlanState>('plan', { handle: declared.plan_handle });
      expect(before?.status).toBe('pending');
      const notAfter = (await a!.request<{ conflicts: { notAfter: number } }>('metrics')).conflicts.notAfter;

      await lock.request('hold', { dir: d.journalDir, name: 'write', mode: 'exclusive' });
      const decision = a!.request<Decision>('approve', { holdId: declared.hold_id, as: 'fin1' });
      await new Promise((resolve) => setTimeout(resolve, 500));
      await a!.request('setClock', { at: before!.expiresAt });
      await lock.request('release', { dir: d.journalDir, name: 'write' });
      const decided = await decision;
      expect(decided.status).not.toBe('approved');
      expect((await a!.request<{ conflicts: { notAfter: number } }>('metrics')).conflicts.notAfter).toBe(notAfter + 1);
      expect((await a!.request<PlanState>('plan', { handle: declared.plan_handle }))?.status).not.toBe('approved');
      expect(plain((await a!.request<CallAnswer>('call', { tool: 'pay', args: { amount: 5, plan_handle: declared.plan_handle } })).text)).toMatch(/^Refused/);
      expect(d.upstream().filter((line) => line.tool === 'pay')).toEqual([]);
      await batches(d);
    },
    60_000,
  );
});

describe('T-T2: a backward clock step, on one copy and on all copies', () => {
  it(
    'T-T2: an hour back on one copy, then on both: expired plans and holds stay expired, nothing written after the step carries an earlier time, and the step is logged',
    async () => {
      const d = copyDeployment(root());
      const [a, b] = await copies(d, 2);
      // A plan for an hour and a refund held on it (the hold expires with the plan).
      const declared = await a!.request<Declared>('declare', { tool: 'refund', calls: 10, seconds: 3_600 });
      const held = JSON.parse((await a!.request<CallAnswer>('call', { tool: 'refund', args: { amount: 150, plan_handle: declared.plan_handle } })).text) as Declared;
      expect(held.status).toBe('held');
      // Two hours later on both copies: the plan has expired, and the sweep expires the hold.
      await a!.request('setClock', { offsetMs: 2 * HOUR });
      await b!.request('setClock', { offsetMs: 2 * HOUR });
      await vi.waitFor(async () => expect(await b!.request<{ status: string }>('hold', { holdId: held.hold_id })).toMatchObject({ status: 'expired' }), {
        timeout: 20_000,
        interval: 50,
      });
      expect(plain((await b!.request<CallAnswer>('call', { tool: 'refund', args: { amount: 5, plan_handle: declared.plan_handle } })).text)).toBe(PLAN_HINT_TEXTS.expired);
      // Each copy's gate time just before the step, once it has read everything written so far.
      await a!.request('catchUp');
      await b!.request('catchUp');
      const stepSeq = (await batches(d)).at(-1)!.header.firstSeq;
      const before = new Map([
        [a!.writer, (await a!.request<ClockState>('clock')).now],
        [b!.writer, (await b!.request<ClockState>('clock')).now],
      ]);

      // One copy steps an hour back: its gate time holds; it is in the alarm and says so.
      await a!.request('setClock', { offsetMs: HOUR });
      const stepped = await a!.request<ClockState>('clock');
      expect(stepped.active).toBe(true);
      expect(stepped.stepMs).toBeGreaterThanOrEqual(HOUR - 1_000);
      expect(stepped.now).toBeGreaterThanOrEqual(before.get(a!.writer)!);
      await vi.waitFor(() => expect(a!.stderr).toMatch(/MCPack: clock alarm: the system clock is \d+ ms behind the gate's time/));
      expect(plain((await a!.request<CallAnswer>('call', { tool: 'refund', args: { amount: 5, plan_handle: declared.plan_handle } })).text)).toBe(CLOCK_UNAVAILABLE_TEXT);
      expect(await a!.request<{ status: string }>('hold', { holdId: held.hold_id })).toMatchObject({ status: 'expired' });
      // The other copy, on time, still answers that the plan has expired.
      expect(plain((await b!.request<CallAnswer>('call', { tool: 'refund', args: { amount: 5, plan_handle: declared.plan_handle } })).text)).toBe(PLAN_HINT_TEXTS.expired);

      // Both copies step back.
      await b!.request('setClock', { offsetMs: HOUR });
      await b!.request('catchUp');
      expect((await b!.request<ClockState>('clock')).active).toBe(true);
      expect(plain((await b!.request<CallAnswer>('call', { tool: 'refund', args: { amount: 5, plan_handle: declared.plan_handle } })).text)).toBe(CLOCK_UNAVAILABLE_TEXT);
      expect(await b!.request<{ status: string }>('hold', { holdId: held.hold_id })).toMatchObject({ status: 'expired' });

      // The clocks catch up: the alarm clears, and the plan and hold are still expired.
      await a!.request('setClock', { offsetMs: 2 * HOUR });
      await b!.request('setClock', { offsetMs: 2 * HOUR });
      expect((await a!.request<ClockState>('clock')).active).toBe(false);
      expect((await b!.request<ClockState>('clock')).active).toBe(false);
      await vi.waitFor(() => expect(a!.stderr).toContain('MCPack: clock alarm cleared'));
      expect(plain((await a!.request<CallAnswer>('call', { tool: 'refund', args: { amount: 5, plan_handle: declared.plan_handle } })).text)).toBe(PLAN_HINT_TEXTS.expired);
      expect(await a!.request<{ status: string }>('hold', { holdId: held.hold_id })).toMatchObject({ status: 'expired' });
      await a!.close();
      await b!.close();

      // Header times never decrease, and nothing a copy wrote after the step carries a time before its gate time then.
      const all = await batches(d);
      for (let i = 1; i < all.length; i += 1) expect(all[i]!.header.time).toBeGreaterThanOrEqual(all[i - 1]!.header.time);
      const later = all.filter((x) => x.header.firstSeq > stepSeq && before.has(x.header.writer));
      expect(new Set(later.map((x) => x.header.writer))).toEqual(new Set(before.keys()));
      for (const batch of later) {
        const floor = before.get(batch.header.writer)!;
        expect(batch.header.time).toBeGreaterThanOrEqual(floor);
        for (const record of evidence([batch])) expect(record['ts'] as number).toBeGreaterThanOrEqual(floor);
      }
      // Each copy recorded its alarm: raised, then cleared.
      const clocks = evidence(all).filter((r) => r['phase'] === 'clock').map((r) => (r['clock'] as { event: string }).event);
      expect(clocks.filter((e) => e === 'raised')).toHaveLength(2);
      expect(clocks.filter((e) => e === 'cleared')).toHaveLength(2);
    },
    60_000,
  );
});

describe('CL-1: copies whose clocks are more than 5 s apart', () => {
  it(
    'CL-1: a copy 10 s ahead puts another in the clock alarm once it reads its batches; the alarm clears when its clock catches up',
    async () => {
      const d = copyDeployment(root());
      const [behind] = await copies(d, 1);
      const [ahead] = await copies(d, 1);
      // Having read every batch the other copy wrote, on time so far: no alarm.
      await behind!.request('catchUp');
      expect((await behind!.request<ClockState>('clock')).active).toBe(false);
      // The other copy's clock steps 10 s ahead (a forward step raises nothing there), and it writes a batch.
      await ahead!.request('setClock', { offsetMs: 10_000 });
      expect((await ahead!.request<CallAnswer>('call', { tool: 'note', args: {} })).text).toBe('noted');
      // Having read it: in the alarm.
      await behind!.request('catchUp');
      const raised = await behind!.request<ClockState>('clock');
      expect(raised).toMatchObject({ alarms: 1, active: true });
      expect(raised.stepMs).toBeGreaterThan(5_000);
      await vi.waitFor(() => expect(behind!.stderr).toContain('MCPack: clock alarm: the system clock is'));
      // Its clock catches up (time sync): the alarm clears.
      await behind!.request('setClock', { offsetMs: 10_000 });
      expect(await behind!.request<ClockState>('clock')).toMatchObject({ alarms: 1, active: false });
      await vi.waitFor(() => expect(behind!.stderr).toContain('MCPack: clock alarm cleared'));
      expect((await ahead!.request<ClockState>('clock')).alarms).toBe(0);
      await ahead!.close();
      await behind!.close();
      const clocks = evidence(await batches(d)).filter((r) => r['phase'] === 'clock').map((r) => (r['clock'] as { event: string }).event);
      expect(clocks).toEqual(['raised', 'cleared']);
    },
    60_000,
  );

  it(
    'CL-1: a copy started 10 s ahead: its startup batches put the copy on time in the clock alarm once it reads them',
    async () => {
      const d = copyDeployment(root());
      // The copy on time starts first (one started after would restore the ahead copy's time at recovery, in the alarm).
      const [behind] = await copies(d, 1);
      await behind!.request('catchUp');
      expect((await behind!.request<ClockState>('clock')).active).toBe(false);
      const [ahead] = await copies(d, 1, { wallOffsetMs: 10_000 });
      // The ahead copy wrote its writer record at startup, stamped by its clock: once read, the alarm.
      await behind!.request('catchUp');
      const raised = await behind!.request<ClockState>('clock');
      expect(raised).toMatchObject({ alarms: 1, active: true });
      expect(raised.stepMs).toBeGreaterThan(5_000);
      expect((await ahead!.request<ClockState>('clock')).alarms).toBe(0);
      await ahead!.close();
      await behind!.close();
    },
    60_000,
  );
});

describe('CL-4 (processes): two copies starting at once after a reset request', () => {
  it(
    'CL-4: after mcpack journal clock-reset, two copies started at once process the request exactly once; both run on the system clock and the expired plan stays expired',
    async () => {
      // No sweep: it would close the plan at the jumped time, or once it expired.
      const d = copyDeployment(root(), { holdSweepMs: 0 });
      // A plan for an hour, then records a day ahead.
      const [z] = await copies(d, 1);
      const declared = await z!.request<Declared>('declare', { tool: 'pay', calls: 5, seconds: 3_600 });
      expect(declared.status).toBe('approved');
      await z!.request('setClock', { offsetMs: DAY });
      expect((await z!.request<CallAnswer>('call', { tool: 'note', args: {} })).text).toBe('noted');
      await new Promise((resolve) => setTimeout(resolve, 1500));
      await z!.close();

      let stdout = '';
      let stderr = '';
      const code = await runMcpackCli(['journal', 'clock-reset', d.journalDir, '--yes'], {
        stdout: { write: (text: string) => (stdout += text) },
        stderr: { write: (text: string) => (stderr += text) },
      });
      expect({ code, stderr }).toEqual({ code: MCPACK_EXIT.ok, stderr: '' });
      expect(stdout).toContain('Recorded: a clock reset request');

      const [a, b] = await copies(d, 2);
      await a!.request('catchUp');
      await b!.request('catchUp');
      const planKey = await a!.request<string>('planKey', { handle: declared.plan_handle });
      for (const copy of [a!, b!]) {
        expect((await copy.request<ClockState>('clock')).active).toBe(false);
        const answer = plain((await copy.request<CallAnswer>('call', { tool: 'pay', args: { amount: 1, plan_handle: declared.plan_handle } })).text);
        // Seen once under load (CL-4 follow-up): a failure names the plan's history and both copies' logs.
        const why = answer === PLAN_HINT_TEXTS.expired ? '' : await planTrail(d, planKey, [a!, b!], copy);
        expect(answer, why).toBe(PLAN_HINT_TEXTS.expired);
      }
      const lines = [a!, b!].flatMap((copy) => copy.stderr.split('\n').filter((line) => line.startsWith('MCPack: clock reset:')));
      expect(lines).toHaveLength(1);
      await a!.close();
      await b!.close();
      const resets = evidence(await batches(d)).filter((r) => r['phase'] === 'clock' && (r['clock'] as { event: string }).event === 'reset');
      expect(resets).toHaveLength(1);
    },
    60_000,
  );
});
