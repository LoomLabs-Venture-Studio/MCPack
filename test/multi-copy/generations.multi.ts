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
 * - Principal keys (21C contracts §6.3): a copy refused because live sessions
 *   need a key it doesn't load leaves the running copy serving.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CHECK_IDS } from '../../src/enforce/check.js';
import { drainingLine, SUPERSEDED_EXIT_CODE } from '../../src/serve.js';
import { lowerGenerationRefusal, sameGenerationRefusal } from '../../src/journal/file-store.js';
import { createFileOps } from '../../src/journal/fileops.js';
import { inspectJournal } from '../../src/journal/recover.js';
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

describe('SS-7: a start that the check of the sessions\' keys refuses', () => {
  it(
    'a newer configuration without the retired principal key that sessions still need refuses, and the copy that serves goes on; its own configuration can start beside it',
    async () => {
      const d = copyDeployment(root());
      const first = await d.start({ generation: 1 });
      procs.push(first);
      expect(await first.request('joinSession', { person: 'ann' })).toMatchObject({ ok: true });
      await first.close();
      const serving = await d.start({ generation: 2, tweak: { principalKeys: ['p2', 'p1'] } });
      procs.push(serving);
      await expect(d.start({ generation: 3, tweak: { principalKeys: ['p2'] } })).rejects.toThrow(/1 sessions still need the principal key "p1", until .* Keep it in config\.keys until then\./);
      // The running copy reads all that the refused one left in the journal, and still serves.
      await serving.request('catchUp');
      expect((await serving.request<CallAnswer>('call', { tool: 'tip', args: { amount: 1 } })).isError).toBe(false);
      expect(serving.stderr).not.toContain('started; this copy');
      const beside = await d.start({ generation: 2, tweak: { principalKeys: ['p2', 'p1'] } });
      procs.push(beside);
      expect((await beside.request<CallAnswer>('call', { tool: 'tip', args: { amount: 1 } })).isError).toBe(false);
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


// 21A-09a (contracts draft §0.3, §1.7; MODE): the mode is a configuration choice and a change of it is a change of
// generation. Until 21A-17a the pipeline still enforces whatever the label says, so these assert the label, the
// same-generation refusal, supersession and the drain, not what a watch copy forwards.
describe('the mode across copies and generations (MODE)', () => {
  const WATCH: CopyTweak = { mode: 'watch' };

  /**
   * What a copy's check reports (21A-10; §1.6). Every child gets the healthy answers for all twelve checks
   * (test/support/enforce.ts), so the report is the same on any machine. The watch copy fails `launcher` and
   * `declaration` (no `config.enforce`), and `secrets` (its keys are fields of `config.keys`); `upstream` passes, as it isn't a proxy deployment (21A-13b).
   */
  const REPORT = {
    enforce: { checked: true, failed: [] },
    watch: { checked: true, failed: CHECK_IDS.filter((id) => id === 'secrets' || id === 'launcher' || id === 'declaration') },
  } as const;

  /** The journal's writer records, in order: `[generation, mode, enforcement]`. */
  async function writers(journalPath: string): Promise<Array<[number | null, string, unknown]>> {
    const found: Array<[number | null, string, unknown]> = [];
    const report = await inspectJournal(journalPath, createFileOps(), {
      onBatch: (batch) => {
        for (const record of batch.records) {
          if (record.kind === 'writer') found.push([record.generation, record.mode, record.enforcement]);
        }
      },
    });
    expect(report.damage).toBeNull();
    return found;
  }

  it(
    'MODE: two copies of one generation, one with config.enforce and one without, are refused as another configuration of the generation, in both orders',
    async () => {
      const d = copyDeployment(root());
      const enforcing = await d.start({ generation: 3 });
      procs.push(enforcing);
      expect(await enforcing.request<string>('mode')).toBe('enforce');
      await expect(d.start({ generation: 3, tweak: WATCH })).rejects.toThrow(sameGenerationRefusal(3));
      // A copy of the same mode still starts beside it.
      const beside = await d.start({ generation: 3 });
      procs.push(beside);
      // The other order, on a deployment of its own (the journal remembers the first configuration of a generation):
      // a watch copy first, an enforce copy refused.
      const e = copyDeployment(root());
      const watch = await e.start({ generation: 3, tweak: WATCH });
      procs.push(watch);
      expect(await watch.request<string>('mode')).toBe('watch');
      await expect(e.start({ generation: 3 })).rejects.toThrow(sameGenerationRefusal(3));
      const watchBeside = await e.start({ generation: 3, tweak: WATCH });
      procs.push(watchBeside);
      expect((await watchBeside.request<CallAnswer>('call', { tool: 'tip', args: { amount: 1 } })).isError).toBe(false);
    },
    120_000,
  );

  it.each([
    ['a watch generation superseded by an enforce one', WATCH, undefined, ['watch', 'enforce']],
    ['an enforce generation superseded by a watch one', undefined, WATCH, ['enforce', 'watch']],
  ] as const)(
    'MODE: %s: the older copy learns of the newer writer record, drains and exits 75, authorises nothing after it, and the newer copy and its writer record say its mode',
    async (_label, older, newer, [olderMode, newerMode]) => {
      const d = copyDeployment(root(), { handlerTimeoutMs: 20_000 });
      const old = await d.start({ generation: 1, ...(older === undefined ? {} : { tweak: older }) });
      procs.push(old);
      expect(await old.request<string>('mode')).toBe(olderMode);
      // A run in flight on the older copy keeps it alive while it drains: an enforce copy's is a run on approval; a
      // watch copy holds nothing (21A-17a), so its run is a direct call forwarded as it came in.
      let holdId: string | undefined;
      let direct: Promise<CallAnswer> | undefined;
      if (olderMode === 'enforce') {
        holdId = await heldRefund(old);
        await old.request('arm', { point: 'late' });
        expect(await old.request<Decision>('approve', { holdId, as: 'fin1' })).toEqual({ ok: true, status: 'executing' });
        await vi.waitFor(() => expect(d.upstream().some((l) => l.kind === 'seen' && l.holdId === holdId)).toBe(true));
      } else {
        await old.request('arm', { point: 'late' });
        direct = old.request<CallAnswer>('call', { tool: 'pay', args: { amount: 1 } });
        await vi.waitFor(() => expect(d.upstream().some((l) => l.kind === 'seen' && l.tool === 'pay')).toBe(true));
      }

      const next = await d.start({ generation: 2, ...(newer === undefined ? {} : { tweak: newer }) });
      procs.push(next);
      expect(await next.request<string>('mode')).toBe(newerMode);

      const before = d.effects('tip').length;
      const started = performance.now();
      await old.request('catchUp');
      expect(old.stderr).toContain(drainingLine(2, 1, 1));
      // Nothing of the older copy is authorised after the newer writer record: its call is the generic refusal and
      // the counting upstream sees no run of it.
      const refused = await old.request<CallAnswer>('call', { tool: 'tip', args: { amount: 1 } });
      expect(refused.isError).toBe(true);
      expect(refused.text).toMatch(/^Refused\. \(decision dec_/);
      expect(d.effects('tip')).toHaveLength(before);
      // Once its dispatched run settles, it exits (75), and the run ran once.
      expect(await old.request<boolean>('release')).toBe(true);
      expect((await old.exited).code).toBe(SUPERSEDED_EXIT_CODE);
      expect(performance.now() - started).toBeLessThan(30_000);
      if (holdId !== undefined) expect(d.effects('refund').filter((l) => l.holdId === holdId)).toHaveLength(1);
      else {
        expect((await direct!).isError).toBe(false);
        expect(d.effects('pay')).toHaveLength(1);
      }
      // The writer records say each copy's mode, in order, and the newer copy serves.
      expect(await writers(d.journalPath)).toEqual([
        [1, olderMode, REPORT[olderMode]],
        [2, newerMode, REPORT[newerMode]],
      ]);
      expect((await next.request<CallAnswer>('call', { tool: 'tip', args: { amount: 1 } })).isError).toBe(false);
      expect(d.effects('tip')).toHaveLength(before + 1);
    },
    120_000,
  );
});
