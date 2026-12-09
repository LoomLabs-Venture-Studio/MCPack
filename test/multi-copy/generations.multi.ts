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
import type { CallAnswer, CopyProcess } from '../support/copy-runner.js';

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
