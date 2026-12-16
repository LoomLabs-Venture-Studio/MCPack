/**
 * Configuration generations across real copies (plan 19-08 Task 2; ADR-001
 * §4.3 "Rolling deploys", §4.7 item 10, §7 T-M5's generation forms; QA M4,
 * NEW-M2; 19-FORMAT-DRAFT §11.1, §11.2).
 *
 * - Upgrade: a copy that reads a higher generation stops taking new gated
 *   calls and deciding approvals, finishes its run on approval in flight and
 *   records its outcome, then exits (75).
 * - Rollback: a copy with a lower generation refuses to start; the running
 *   copies are untouched.
 * - Flapping: two configurations with one generation, started alternately,
 *   never evict each other: the second always refuses to start.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { drainingLine, SUPERSEDED_EXIT_CODE } from '../../src/serve.js';
import { lowerGenerationRefusal, sameGenerationRefusal } from '../../src/journal/file-store.js';
import { copyDeployment } from '../support/copy-runner.js';
import type { CallAnswer, CopyProcess, CopyTweak } from '../support/copy-runner.js';

const roots: string[] = [];
const procs: CopyProcess[] = [];

afterEach(async () => {
  for (const proc of procs.splice(0)) await proc.kill().catch(() => undefined);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function root(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mcpack-mc-gen-'));
  roots.push(dir);
  return dir;
}

type Decision = { readonly ok: boolean; readonly status?: string; readonly reason?: string };
type HoldState = { readonly status: string } | null;

async function heldRefund(proc: CopyProcess): Promise<string> {
  const plan = await proc.request<{ plan_handle: string }>('declare', { tool: 'refund', calls: 10 });
  const answer = await proc.request<CallAnswer>('call', { tool: 'refund', args: { amount: 150, plan_handle: plan.plan_handle } });
  return (JSON.parse(answer.text) as { hold_id: string }).hold_id;
}

describe('generations across copies', () => {
  it(
    'T-M5 (generations, upgrade): a copy that reads a higher generation finishes its run in flight, records its outcome, and exits; meanwhile it takes no new gated call and decides nothing',
    async () => {
      const d = copyDeployment(root(), { handlerTimeoutMs: 20_000 });
      const old = await d.start({ generation: 1 });
      procs.push(old);
      // A run on approval in flight on the old copy: its tool answers once released.
      const holdId = await heldRefund(old);
      await old.request('arm', { point: 'late' });
      expect(await old.request<Decision>('approve', { holdId, as: 'fin1' })).toEqual({ ok: true, status: 'executing' });
      await vi.waitFor(() => expect(d.upstream().some((l) => l.kind === 'seen' && l.holdId === holdId)).toBe(true));

      const next = await d.start({ generation: 2 });
      procs.push(next);
      await old.request('catchUp');
      expect(old.stderr).toContain(drainingLine(2, 1, 1));
      // No new gated call, no decision.
      const refused = await old.request<CallAnswer>('call', { tool: 'tip', args: { amount: 1 } });
      expect(refused.isError).toBe(true);
      expect(refused.text).toMatch(/^Refused\. \(decision dec_/);
      const other = await heldRefund(next);
      expect(await old.request<Decision>('approve', { holdId: other, as: 'fin1' })).toEqual({ ok: false, reason: 'journal_unavailable' });
      // It finishes the run, records the outcome, and only then exits.
      expect(await old.request<boolean>('release')).toBe(true);
      expect((await old.exited).code).toBe(SUPERSEDED_EXIT_CODE);
      expect(d.effects('refund').filter((l) => l.holdId === holdId)).toHaveLength(1);
      expect((await next.request<HoldState>('hold', { holdId }))?.status).toBe('completed');
      // The new generation decides what the old one wouldn't.
      expect(await next.request<Decision>('approve', { holdId: other, as: 'fin2' })).toEqual({ ok: true, status: 'executing' });
    },
    60_000,
  );

  it(
    'T-M5 (generations, rollback): a copy with a lower generation refuses to start, and the running copies are untouched',
    async () => {
      const d = copyDeployment(root());
      const current = await d.start({ generation: 5 });
      procs.push(current);
      await expect(d.start({ generation: 4 })).rejects.toThrow(lowerGenerationRefusal(4, 5));
      const answer = await current.request<CallAnswer>('call', { tool: 'tip', args: { amount: 1 } });
      expect(answer.isError).toBe(false);
      expect(current.stderr).not.toContain('started; this copy');
    },
    60_000,
  );

  it(
    'T-M5 (generations, flapping): two configurations with one generation, started alternately, never evict each other: the second refuses to start',
    async () => {
      const d = copyDeployment(root());
      const first = await d.start({ generation: 3, variant: 'a' });
      procs.push(first);
      await expect(d.start({ generation: 3, variant: 'b' })).rejects.toThrow(sameGenerationRefusal(3));
      expect((await first.request<CallAnswer>('call', { tool: 'tip', args: { amount: 1 } })).isError).toBe(false);
      // Alternately: with the first stopped, the other configuration still can't take generation 3.
      await first.close();
      await expect(d.start({ generation: 3, variant: 'b' })).rejects.toThrow(sameGenerationRefusal(3));
      const again = await d.start({ generation: 3, variant: 'a' });
      procs.push(again);
      expect((await again.request<CallAnswer>('call', { tool: 'tip', args: { amount: 1 } })).isError).toBe(false);
    },
    60_000,
  );
});

// 21A-03 (contracts draft §1.7, A-27, A-32): copies of one generation must also agree on the upstream's forwarded
// environment, the evidence sink and its checkpoint store, the D9 limits and the durable wait. Two real copies, each
// pair differing in exactly one of them.
describe('copies of one generation agree on what the fingerprint covers (fingerprint: 2)', () => {
  /** A proxy-style upstream, a sink of its own with a remote store, explicit D9 limits and a durable wait. */
  const BASE: CopyTweak = {
    forwardedEnv: { PATH: '/usr/bin', MCPACK_TEST_TOKEN: 'value-a' },
    sink: { name: 'mine', dir: 'sink-a', destination: 'bucket-a/prefix', store: { location: 'remote', destination: 'bucket-a/checkpoints' } },
    evidenceIo: { bufferLimitBytes: 20_000_000, reserveFreeBytes: 10_000_000 },
    durableWaitTimeoutMs: 2_000,
  };
  const over = (change: Partial<CopyTweak>): CopyTweak => ({ ...BASE, ...change });
  const sinkOver = (change: NonNullable<CopyTweak['sink']>): CopyTweak => over({ sink: { ...BASE.sink, ...change } });

  it(
    'MODE: a copy that differs in one of them from the running one is refused as another configuration of its generation; the same one starts',
    async () => {
      const d = copyDeployment(root());
      const first = await d.start({ generation: 3, tweak: BASE });
      procs.push(first);
      const differing: Record<string, CopyTweak> = {
        'a forwarded variable\'s value': over({ forwardedEnv: { PATH: '/usr/bin', MCPACK_TEST_TOKEN: 'value-b' } }),
        'the sink\'s name': sinkOver({ name: 'other' }),
        'the sink\'s destination': sinkOver({ destination: 'bucket-b/prefix' }),
        'the checkpoint store\'s destination (both remote)': sinkOver({ store: { location: 'remote', destination: 'bucket-b/checkpoints' } }),
        'the checkpoint store\'s location': sinkOver({ store: { location: 'local', destination: 'bucket-a/checkpoints' } }),
        'the buffer limit': over({ evidenceIo: { ...BASE.evidenceIo, bufferLimitBytes: 30_000_000 } }),
        'the free-space reserve': over({ evidenceIo: { ...BASE.evidenceIo, reserveFreeBytes: 20_000_000 } }),
        'the durable wait': over({ durableWaitTimeoutMs: 100 }),
      };
      for (const [what, tweak] of Object.entries(differing)) {
        await expect(d.start({ generation: 3, tweak }), what).rejects.toThrow(sameGenerationRefusal(3));
      }
      const same = await d.start({ generation: 3, tweak: BASE });
      procs.push(same);
      expect((await same.request<CallAnswer>('call', { tool: 'tip', args: { amount: 1 } })).isError).toBe(false);
    },
    180_000,
  );

  it(
    'MODE: the reference file sink: another directory, and declared against the default over the same directory, are refused',
    async () => {
      const d = copyDeployment(root());
      const first = await d.start({ generation: 4, tweak: { sink: { plain: true, dir: 'sink-a' } } });
      procs.push(first);
      await expect(d.start({ generation: 4, tweak: { sink: { plain: true, dir: 'sink-b' } } })).rejects.toThrow(sameGenerationRefusal(4));
      await first.close();
      // The default sink (not declared) over the journal's own folder, then the same files declared.
      const dflt = await d.start({ generation: 5 });
      procs.push(dflt);
      await expect(d.start({ generation: 5, tweak: { sink: { plain: true } } })).rejects.toThrow(sameGenerationRefusal(5));
      const again = await d.start({ generation: 5 });
      procs.push(again);
      expect((await again.request<CallAnswer>('call', { tool: 'tip', args: { amount: 1 } })).isError).toBe(false);
    },
    120_000,
  );
});

