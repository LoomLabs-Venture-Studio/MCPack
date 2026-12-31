/**
 * The approver listener as a single duty across real copies (plan 19-12 Task
 * 2; D-19-22; 19-FORMAT-DRAFT §6.4; ADR-004 decision 10 "Several copies";
 * ADR-001 §4.7 items 2, 8 and 10; carry C1, C2).
 *
 * - DU-6: two copies started at once: one listens, one stands by; the holder
 *   exits and the standby listens within one retry interval. A short-lived
 *   probe copy that takes the duty and is killed hands over the same way.
 * - DU-7: the default socket follows §6.4, in the journal directory and,
 *   when that path is too long, per deployment under the OS temp directory;
 *   `mcpack-approve --journal` finds both.
 * - 20-11b (draft §5.5, §5.6): `createApproverClient({ journal })` in the
 *   test's own process finds a long journal path's per-deployment socket from
 *   the journal; a standby copy's `whenActive()` resolves once the holder
 *   exits and it binds.
 * - T-M2: a hold created through copy A and approved through copy B's API
 *   runs once; check-backs through either copy see it and its result; one
 *   operation sent to both at once makes one hold.
 * - T-M10 (reads form): a generation-1 copy answers no approver read,
 *   dead-letter view, check-back or search_tools once a generation-2 copy
 *   started, gives up the listener within one retry interval, and exits.
 *
 * Every test starts real processes (`dist/`): at least 30 s each.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApproverClient } from '../../src/approver/client.js';
import { runApproveCli } from '../../src/approver/cli.js';
import { journalSocketPath } from '../../src/approver/listener.js';
import { DUTY_RETRY_MS } from '../../src/journal/duties.js';
import { SUPERSEDED_EXIT_CODE, SUPERSEDED_READ } from '../../src/serve.js';
import { copyDeployment } from '../support/copy-runner.js';
import type { CallAnswer, CopyDeployment, CopyProcess } from '../support/copy-runner.js';

const roots: string[] = [];
const procs: CopyProcess[] = [];

afterEach(async () => {
  for (const proc of procs.splice(0)) await proc.kill().catch(() => undefined);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function root(prefix = 'mcpack-mc-ap-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

type ListenerState = { readonly active: boolean; readonly address: { readonly socketPath?: string } } | null;
type Settled = { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly error: string };

/** One retry interval, with room for a bind and a poll on a loaded runner. */
const HANDOVER_MS = DUTY_RETRY_MS + 2_500;

async function start(d: CopyDeployment, options?: Parameters<CopyDeployment['start']>[0]): Promise<CopyProcess> {
  const proc = await d.start(options);
  procs.push(proc);
  return proc;
}

const active = async (proc: CopyProcess): Promise<boolean> => (await proc.request<ListenerState>('listener'))?.active === true;

/** Milliseconds until `proc`'s listener is active, polled every 50 ms. */
async function untilActive(proc: CopyProcess, timeoutMs: number): Promise<number> {
  const t0 = performance.now();
  await vi.waitFor(async () => expect(await active(proc)).toBe(true), { timeout: timeoutMs, interval: 50 });
  return performance.now() - t0;
}

async function heldRefund(proc: CopyProcess, amount = 150): Promise<string> {
  const plan = await proc.request<{ plan_handle: string }>('declare', { tool: 'refund', calls: 10 });
  const answer = await proc.request<CallAnswer>('call', { tool: 'refund', args: { amount, plan_handle: plan.plan_handle } });
  return (JSON.parse(answer.text) as { hold_id: string }).hold_id;
}

function cliIo() {
  const out = { stdout: '', stderr: '' };
  // The token file is in memory, whatever the temporary directory is on (`mcpack-approve` asks on Linux).
  return { out, io: { stdout: { write: (t: string) => (out.stdout += t) }, stderr: { write: (t: string) => (out.stderr += t) }, fileSystem: () => 0x01021994 } };
}

describe('the approver listener as a single duty', () => {
  it(
    'DU-6: two copies start at once; one listens and one stands by; the holder exits and the standby takes the socket within one retry interval; a short-lived probe copy that takes the duty and is killed hands over the same way',
    async () => {
      const d = copyDeployment(root(), { approverToken: true, deploymentId: 'du6' });
      const [a, b] = await d.startMany(2);
      procs.push(a!, b!);
      const [la, lb] = await Promise.all([a!.request<ListenerState>('listen'), b!.request<ListenerState>('listen')]);
      // createApproverListener resolves in both; the duty decides which one listens.
      expect([la, lb].every((l) => l !== null)).toBe(true);
      await vi.waitFor(async () => expect([await active(a!), await active(b!)].filter(Boolean)).toHaveLength(1), { timeout: 15_000 });
      const [holder, standby] = (await active(a!)) ? [a!, b!] : [b!, a!];
      const socketPath = journalSocketPath(d.journalDir)!;
      expect((await holder.request<ListenerState>('listener'))?.address.socketPath).toBe(socketPath);
      // The socket answers the deployment's approver API.
      const client = createApproverClient({ socketPath, token: readFileSync(d.tokenFile!, 'utf8').trim() });
      expect((await client.listHolds()).holds).toEqual([]);
      // The holder exits cleanly; the standby listens within one retry interval.
      await holder.close();
      const took = await untilActive(standby, HANDOVER_MS);
      expect(took).toBeLessThan(HANDOVER_MS);
      expect((await client.listHolds()).holds).toEqual([]);
      await standby.close();

      // Probe, then the real process (carry C2): the probe takes the duty and is killed.
      const e = copyDeployment(root(), { approverToken: true, deploymentId: 'du6p' });
      const probe = await start(e);
      await probe.request('listen');
      await untilActive(probe, 15_000);
      const real = await start(e);
      await real.request('listen');
      expect(await active(real)).toBe(false);
      await probe.kill();
      const handed = await untilActive(real, HANDOVER_MS);
      expect(handed).toBeLessThan(HANDOVER_MS);
      // The probe's leftover socket file was replaced, not refused: the real copy answers on it.
      const client2 = createApproverClient({ socketPath: journalSocketPath(e.journalDir)!, token: readFileSync(e.tokenFile!, 'utf8').trim() });
      expect((await client2.listHolds()).holds).toEqual([]);
    },
    90_000,
  );

  it(
    'DU-7: the default socket path follows §6.4 (the journal directory, else per deployment under the OS temp directory), and mcpack-approve --journal finds it',
    async () => {
      // A journal directory whose approver socket path fits 103 bytes.
      const d = copyDeployment(root(), { approverToken: true, deploymentId: 'du7short' });
      const a = await start(d);
      const state = await a.request<ListenerState>('listen');
      expect(state?.address.socketPath).toBe(join(d.journalDir, 'approver', 'approver.sock'));
      await untilActive(a, 15_000);
      const run = cliIo();
      expect(await runApproveCli(['list', '--journal', d.journalDir, '--token-file', d.tokenFile!], run.io)).toBe(0);
      expect(run.out.stdout).toBe('No holds.\n');

      // One whose path is too long: an enforce copy refuses the per-deployment socket under the OS temp directory
      // (21A-12b) and a watch copy binds nothing (21A-20), so a copy with such a path names its socket, and the journal's
      // listener record carries the name.
      const deep = join(root(), 'x'.repeat(40), 'y'.repeat(40));
      mkdirSync(deep, { recursive: true });
      const e = copyDeployment(deep, { approverToken: true, deploymentId: `du7long-${process.pid}` });
      expect(journalSocketPath(e.journalDir)).toBeUndefined();
      const named = join(root(), 'approver.sock');
      const b = await start(e);
      const longState = await b.request<ListenerState>('listen', { socketPath: named });
      expect(longState?.address.socketPath).toBe(named);
      await untilActive(b, 15_000);
      const run2 = cliIo();
      expect(await runApproveCli(['list', '--journal', e.journalDir, '--token-file', e.tokenFile!], run2.io)).toBe(0);
      expect(run2.out.stdout).toBe('No holds.\n');
      await b.close();
      // A clean close removes the socket file.
      expect(() => readFileSync(named)).toThrow();

      // A watch copy of a deployment never binds, whatever its path: inactive, and whenActive() rejects at once.
      const w = copyDeployment(root(), { approverToken: true, deploymentId: 'du7watch' });
      const watching = await start(w, { tweak: { mode: 'watch' } });
      const watchState = await watching.request<ListenerState>('listen');
      expect(watchState).toMatchObject({ active: false, address: { socketPath: join(w.journalDir, 'approver', 'approver.sock') } });
      await expect(watching.request('whenActive')).rejects.toThrow(
        "MCPack: this deployment runs in watch mode (config.enforce isn't given), so its approver listener never listens.",
      );
      expect(() => readFileSync(join(w.journalDir, 'approver', 'approver.sock'))).toThrow();
      expect(await active(watching)).toBe(false);
    },
    60_000,
  );

  it(
    "§5.5, §5.6: an approver tool in its own process finds a long journal path's socket from the journal alone, and a standby copy's whenActive() resolves once the holder exits and it binds",
    async () => {
      // A journal directory whose socket path is over 103 bytes: the per-deployment socket, named only in the journal.
      const deep = join(root(), 'w'.repeat(40), 'z'.repeat(40));
      mkdirSync(deep, { recursive: true });
      const id = `wa-${process.pid}`;
      const d = copyDeployment(deep, { approverToken: true, deploymentId: id });
      expect(journalSocketPath(d.journalDir)).toBeUndefined();
      const client = createApproverClient({ journal: d.journalDir, token: readFileSync(d.tokenFile!, 'utf8').trim() });
      // Before any copy ran: nothing is listening yet, and nothing is sent.
      await expect(client.listHolds()).rejects.toMatchObject({
        code: 'network',
        message: 'MCPack: no approver listener is listening at this socket yet; no token was sent.',
      });

      // 21A-12b, 21A-20: as above, the socket is named.
      const named = join(root(), 'approver.sock');
      const a = await start(d);
      await a.request('listen', { socketPath: named });
      // The first copy takes the duty: its whenActive() resolves once it listens.
      expect(await a.request<ListenerState>('whenActive')).toMatchObject({ active: true });
      const b = await start(d);
      await b.request('listen', { socketPath: named });
      expect(await active(b)).toBe(false);
      let standbyListening = false;
      const standby = b.request<ListenerState>('whenActive').then((state) => {
        standbyListening = true;
        return state;
      });
      // The client finds the holder's socket from the listener duty's record.
      expect((await client.listHolds()).holds).toEqual([]);
      expect(standbyListening).toBe(false);
      expect(await active(b)).toBe(false);

      await a.close();
      const state = await standby;
      expect(state?.active).toBe(true);
      expect(state?.address.socketPath).toBe(named);
      // Every copy of the deployment uses the same path, so the client's kept path still reaches the API.
      expect((await client.listHolds()).holds).toEqual([]);
      await b.close();
    },
    90_000,
  );

  it(
    "T-M2: a hold created through copy A, approved through copy B's API, runs once; check-backs through either copy find it and A returns the stored result; one operation sent to A and B at once makes one hold",
    async () => {
      const d = copyDeployment(root(), { approverToken: true, deploymentId: 'tm2' });
      // B starts first and holds the listener duty; A stands by.
      const b = await start(d);
      await b.request('listen');
      await untilActive(b, 15_000);
      const a = await start(d);
      await a.request('listen');
      expect(await active(a)).toBe(false);

      // A creates the hold; a check-back through B right after finds it.
      const holdId = await heldRefund(a);
      const early = await b.request<CallAnswer>('call', { tool: 'refund', args: { hold_id: holdId } });
      expect(early.text).toContain(holdId);
      expect(early.text).toMatch(/HELD/);

      // Approved through the API B serves.
      const client = createApproverClient({ socketPath: journalSocketPath(d.journalDir)!, token: readFileSync(d.tokenFile!, 'utf8').trim() });
      const view = await client.getHold(holdId);
      expect(view?.holdId).toBe(holdId);
      const decided = await client.decide(holdId, { decision: 'approve', statementDigest: view!.statementDigest });
      expect(decided.ok).toBe(true);
      // It runs once, and a check-back through A returns the stored result.
      await vi.waitFor(async () => expect((await a.request<{ status: string }>('hold', { holdId }))?.status).toBe('completed'), { timeout: 20_000 });
      expect(d.effects('refund').filter((l) => l.holdId === holdId)).toHaveLength(1);
      expect((await a.request<CallAnswer>('call', { tool: 'refund', args: { hold_id: holdId } })).text).toBe('done refund');

      // The same operation sent to both copies at once: one hold, the same answer.
      const plan = await a.request<{ plan_handle: string }>('declare', { tool: 'refund', calls: 10 });
      const args = { amount: 175, plan_handle: plan.plan_handle };
      const [fromA, fromB] = await Promise.all([
        a.request<CallAnswer>('callOp', { tool: 'refund', args, operationId: 'op_tm2_same' }),
        b.request<CallAnswer>('callOp', { tool: 'refund', args, operationId: 'op_tm2_same' }),
      ]);
      const holdOf = (answer: CallAnswer): string | undefined => (/"hold_id":"([^"]+)"/.exec(answer.text) ?? [])[1];
      expect(holdOf(fromA)).toBeDefined();
      expect(holdOf(fromB)).toBe(holdOf(fromA));
      const listed = await client.listHolds({ status: 'pending' });
      expect(listed.holds.map((h) => h.holdId)).toEqual([holdOf(fromA)]);
      expect(d.effects('refund')).toHaveLength(1);
    },
    90_000,
  );

  it(
    'T-M10 (reads form): a generation-1 copy holding the listener answers no approver read, dead-letter view, check-back or search_tools after a generation-2 copy starts, gives up the listener within one retry interval, and exits after draining',
    async () => {
      const d = copyDeployment(root(), { approverToken: true, deploymentId: 'tm10', exitDelayMs: 1_000 });
      const old = await start(d, { generation: 1 });
      await old.request('listen');
      await untilActive(old, 15_000);
      const holdId = await heldRefund(old);
      // Before: every read answers.
      const before = await old.request<Settled[]>('reads', { holdId });
      expect(before.map((r) => r.ok)).toEqual([true, true, true, true]);
      expect(JSON.stringify((before[2] as { value: unknown }).value)).toContain('HELD');

      const next = await start(d, { generation: 2 });
      await next.request('listen');
      const t0 = performance.now();
      // After: reads catch up first, so the old copy sees generation 2 and refuses all four.
      const after = await old.request<Settled[]>('reads', { holdId });
      expect(after[0]).toEqual({ ok: false, error: SUPERSEDED_READ });
      expect(after[1]).toEqual({ ok: false, error: SUPERSEDED_READ });
      for (const read of after.slice(2)) {
        expect(read.ok).toBe(true);
        expect((read as { value: CallAnswer }).value.isError).toBe(true);
        expect((read as { value: CallAnswer }).value.text).toMatch(/^Refused\. \(decision dec_/);
      }
      // The new generation takes the listener within one retry interval of the old copy giving it up.
      await untilActive(next, HANDOVER_MS);
      expect(performance.now() - t0).toBeLessThan(HANDOVER_MS);
      // The old copy drains and exits.
      expect((await old.exited).code).toBe(SUPERSEDED_EXIT_CODE);
      // The new generation serves the hold the old one made.
      const client = createApproverClient({ socketPath: journalSocketPath(d.journalDir)!, token: readFileSync(d.tokenFile!, 'utf8').trim() });
      expect((await client.getHold(holdId))?.holdId).toBe(holdId);
    },
    60_000,
  );
});
