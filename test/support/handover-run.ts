/**
 * One handover under load, counted (22-23): two copies of this build serve a
 * deployment, each restarted by a supervisor whenever it exits; a build with
 * the next journal format ({@link newerBuildDist}, `takesOver`) starts among
 * them at a random moment; one party may be killed. {@link runHandover}
 * resolves with what is wrong afterwards ({@link HandoverReport.wrong}, empty
 * when nothing was lost or done twice). The short test
 * (`handover.multi.ts`) runs a few rounds; the long run runs many.
 *
 * Load: `tip` calls (some slow, now and then one whose tool never answers) and
 * `refund` calls that are held, half of them approved at once and the rest
 * after the handover. Every call has an amount of its own, so its records, its
 * run and its answer are matched by it (the `raw` evidence profile keeps the
 * arguments).
 *
 * **A machine that stands still** can keep a record from the disk for longer
 * than the durable wait (10 s here). What the gate then does is documented
 * (docs/evidence-rules.md, `journal.durable_timeout`), and it is all that is
 * allowed for it, only where the journal shows it: a call refused and never
 * run, with a `denied` and an `uncertain` record; an approval answered
 * `journal_unavailable`, its hold `failed` and never run, its usage given back.
 * Whoever asks again then is told the hold's status, `executing` too
 * (docs/approvals.md, "After a 503"): a yes only if the approval on disk was
 * decided after that question.
 *
 * Test-only; never imported from `src/`.
 * @since v2.0 (Phase 22)
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HEADER_BYTES } from '../../src/journal/format.js';
import type { MCPackMetrics } from '../../src/metrics.js';
import { copyDeployment, TAKE_OVER_STEPS } from './copy-runner.js';
import type { CallAnswer, CopyProcess, StartOptions, TakeOverStep } from './copy-runner.js';
import { newerBuildDist, NEWER_FORMAT } from './newer-build.js';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Who is killed: nobody; an older copy, at a random moment; the newer copy at a step, or once it serves; an older one is paused instead. */
export type HandoverFault = 'none' | 'old' | 'newer' | 'paused' | TakeOverStep;
export const HANDOVER_FAULTS: readonly HandoverFault[] = ['none', 'old', 'newer', 'paused', ...TAKE_OVER_STEPS];

export interface HandoverPlan {
  readonly fault: HandoverFault;
  /** Newer copies started at once (a desktop client starts two). */
  readonly newer: 1 | 2;
  /** Draws every random moment. */
  readonly random: () => number;
}

export interface HandoverReport {
  readonly wrong: string[];
  readonly calls: number;
  readonly answered: number;
  readonly refused: number;
  readonly runsOnApproval: number;
  readonly drained: number;
  readonly refusedStarts: number;
  /** From the newer copy's start until it served, ms. */
  readonly tookMs: number;
}

interface Slot {
  readonly options: StartOptions;
  proc: CopyProcess | undefined;
  /** The writer numbers of its copies that were killed, and paused. */
  killed: number[];
  paused: number[];
  exits: { readonly code: number | null; readonly signal: string | null; readonly stderr: string }[];
  refusals: string[];
}

interface JournalEvidence {
  readonly ts: number;
  readonly evidenceSeq: number;
  readonly hash: string;
  readonly phase: string;
  readonly decisionId: string;
  readonly tool?: string;
  readonly holdId?: string | null;
  readonly rulesFired?: readonly string[];
  readonly writer: number;
  readonly amount: number | undefined;
}

/** The first `amount` anywhere in a record's raw arguments. */
function amountOf(value: unknown): number | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  for (const [key, inner] of Object.entries(value)) {
    if (key === 'amount' && typeof inner === 'number') return inner;
    const found = amountOf(inner);
    if (found !== undefined) return found;
  }
  return undefined;
}

export async function runHandover(root: string, plan: HandoverPlan): Promise<HandoverReport> {
  const { random, fault } = plan;
  const d = copyDeployment(root, {
    tipCap: 1_000_000, handlerTimeoutMs: 3_000, durableWaitTimeoutMs: 10_000, slowMs: 300, evidenceProfile: 'raw', compactionTimers: false,
    admission: { openPlans: 32, pendingHolds: 50, perMinute: 6_000, burst: 1_000, deploymentWide: 10_000 },
  });
  const dist = newerBuildDist(root, { takesOver: true });
  const wrong: string[] = [];
  const check = (ok: boolean, what: string): void => void (ok || wrong.push(what));

  // Supervisors: whatever exits, or refuses to start, is started again.
  let stopping = false;
  const supervise = async (slot: Slot): Promise<void> => {
    for (let first = true; !stopping; first = false) {
      const { takeOver, ...tweak } = slot.options.tweak ?? {};
      try {
        const proc = await d.start({ ...slot.options, tweak: { ...tweak, ...(first && takeOver !== undefined ? { takeOver } : {}) } });
        slot.proc = proc;
        const { code, signal } = await proc.exited;
        slot.proc = undefined;
        slot.exits.push({ code, signal, stderr: proc.stderr });
      } catch (error: unknown) {
        slot.refusals.push(error instanceof Error ? error.message : String(error));
      }
      await sleep(100);
    }
  };
  const slotOf = (options: StartOptions): Slot => ({ options, proc: undefined, killed: [], paused: [], exits: [], refusals: [] });
  const old = [slotOf({}), slotOf({})];
  const step = TAKE_OVER_STEPS.find((s) => s === fault);
  const newer = Array.from({ length: plan.newer }, (_, i) =>
    slotOf({ dist, tweak: { mode: 'enforce', ...(i === 0 && step !== undefined ? { takeOver: { dieAt: step } } : {}) } }),
  );
  const loops = old.map(supervise);
  const live = (): CopyProcess[] => [...old, ...newer].flatMap((slot) => slot.proc ?? []);
  const pick = (): CopyProcess | undefined => live()[Math.floor(random() * live().length)];
  /** The answer, or undefined when the copy died first. */
  const ask = <T>(copy: CopyProcess, op: string, args: Record<string, unknown>): Promise<T | undefined> =>
    Promise.race([copy.request<T>(op, args).catch(() => undefined), copy.exited.then(() => undefined)]);
  const kill = async (slot: Slot): Promise<void> => {
    const proc = slot.proc;
    if (proc === undefined) return;
    slot.killed.push(proc.writer);
    await proc.kill();
  };
  const serving = async (slots: readonly Slot[], ms: number): Promise<void> => {
    const end = performance.now() + ms;
    while (slots.some((slot) => slot.proc === undefined)) {
      if (performance.now() > end) throw new Error(`no copy served in ${ms} ms: ${JSON.stringify([...old, ...newer].map((s) => [s.refusals.slice(-1), s.exits.slice(-1)]))}`);
      await sleep(10);
    }
  };

  const calls: { readonly amount: number; readonly answer: CallAnswer | undefined }[] = [];
  const holds: { readonly holdId: string; readonly amount: number; approved: boolean; unavailable: boolean; askedAt: number }[] = [];
  let loading = true;
  let amount = 100;
  const next = (): number => ((amount += 1) % 1_000 === 0 ? (amount += 1) : amount);
  try {
    await serving(old, 30_000);
    const { plan_handle: planHandle } = await old[0]!.proc!.request<{ plan_handle: string }>('declare', { tool: 'refund', calls: 10_000 });

    const lane = async (): Promise<void> => {
      while (loading) {
        const copy = pick();
        if (copy !== undefined) {
          const id = next();
          calls.push({ amount: id, answer: await ask<CallAnswer>(copy, 'call', { tool: 'tip', args: { amount: id } }) });
        }
        await sleep(5 + random() * 40);
      }
    };
    const approve = async (copy: CopyProcess, hold: (typeof holds)[number]): Promise<void> => {
      const clock = await ask<{ readonly now: number }>(copy, 'clock', {});
      if (clock === undefined) return;
      hold.askedAt = clock.now;
      const decided = await ask<{ readonly ok: boolean; readonly reason?: string }>(copy, 'approve', { holdId: hold.holdId, as: 'fin1' });
      if (decided?.ok === true) hold.approved = true;
      if (decided?.reason === 'journal_unavailable') hold.unavailable = true;
    };
    const holder = async (): Promise<void> => {
      while (loading) {
        const copy = pick();
        if (copy !== undefined) {
          const id = next();
          const answer = await ask<CallAnswer>(copy, 'call', { tool: 'refund', args: { amount: id, plan_handle: planHandle } });
          const held = answer === undefined || !answer.text.startsWith('{') ? undefined : (JSON.parse(answer.text) as { hold_id?: string }).hold_id;
          if (held !== undefined) {
            holds.push({ holdId: held, amount: id, approved: false, unavailable: false, askedAt: 0 });
            const other = pick();
            if ((random() < 0.5 || holds.filter((h) => !h.approved).length > 30) && other !== undefined) await approve(other, holds.at(-1)!);
          }
        }
        await sleep(100 + random() * 100);
      }
    };
    const load = [lane(), lane(), lane(), lane(), holder()];
    await sleep(300 + random() * 1_500);
    // Now and then a tool that never answers is in flight when the newer version comes.
    if (random() < 0.3) load.push(ask<CallAnswer>(old[0]!.proc!, 'call', { tool: 'tip', args: { amount: 1_000 } }).then((answer) => void calls.push({ amount: 1_000, answer })));

    const from = performance.now();
    loops.push(...newer.map(supervise));
    if (fault === 'old') void sleep(random() * 6_000).then(() => kill(old[1]!));
    if (fault === 'paused') {
      const proc = old[1]!.proc!;
      old[1]!.paused.push(proc.writer);
      proc.signal('SIGSTOP');
      await sleep(500 + random() * 5_000);
      proc.signal('SIGCONT');
    }
    await serving(newer, 90_000);
    const tookMs = performance.now() - from;
    if (fault === 'newer') {
      await sleep(random() * 500);
      await kill(newer[0]!);
      await serving(newer, 60_000);
    }
    await sleep(500);
    loading = false;
    await Promise.all(load);

    // What was held before can be approved after, on the newer copy.
    const survivor = newer[0]!.proc!;
    for (const hold of holds) if (!hold.approved) await approve(survivor, hold);
    await survivor.request('runsIdle');
    // An outcome a killed copy left open is the sweep's, after the run's deadline.
    if (fault === 'old' || fault === 'newer') await sleep(5_000);
    // A run that a killed copy left `executing` ends as `uncertain` once its deadline has passed: wait for that end.
    const statusOf = async (holdId: string): Promise<{ status: string }> => {
      const end = performance.now() + 60_000;
      for (;;) {
        const state = await survivor.request<{ status: string }>('hold', { holdId });
        if (state.status !== 'executing' || performance.now() > end) return state;
        await sleep(100);
      }
    };
    const statuses = await Promise.all(holds.map(async (hold) => ({ hold, state: await statusOf(hold.holdId) })));
    const rolling = (await survivor.request<[string, { buckets: [number, number, number][] }][]>('scan', { prefix: 'rolling/' })).flatMap(([, window]) => window.buckets.map((b) => b[1]));
    const plans = await survivor.request<[string, unknown][]>('scan', { prefix: 'plan/' });

    stopping = true;
    if (newer[1]?.proc !== undefined) await newer[1].proc.close();
    // Only the copy with the drain duty sends what is left: the last one takes a freed duty at its next try, within 5 s.
    for (const end = performance.now() + 60_000; (await survivor.request<MCPackMetrics>('metricsAll')).duties?.drain.held !== true; ) {
      if (performance.now() > end) throw new Error('the last copy never took the drain duty');
      await sleep(50);
    }
    await survivor.request('destroy', { timeoutMs: 20_000 });
    await survivor.close();
    await Promise.all(loops);

    // ── What the disk says ──
    const load2 = <T>(path: string): Promise<T> => import(new URL(path, dist).href) as Promise<T>;
    const { inspectJournal } = await load2<typeof import('../../src/journal/recover.js')>('journal/recover.js');
    const { createFileOps } = await load2<typeof import('../../src/journal/fileops.js')>('journal/fileops.js');
    const { readFileSinkRecords } = await load2<typeof import('../../src/evidence/file-sink-reader.js')>('evidence/file-sink-reader.js');
    const { verifyEvidenceChain } = await load2<typeof import('../../src/evidence/verify.js')>('evidence/verify.js');
    const journal: JournalEvidence[] = [];
    const raw = readFileSync(d.journalPath);
    const formats: number[] = [];
    for (let at = 0; at < raw.length; at += HEADER_BYTES + raw.readUInt32LE(at + 24)) formats.push(raw.readUInt16LE(at + 4));
    const report = await inspectJournal(d.journalPath, createFileOps(), {
      onBatch: ({ header, records }) => {
        for (const record of records) {
          if (record.kind === 'evidence') journal.push({ ...(record.record as unknown as JournalEvidence), writer: header.writer, amount: amountOf(record.record) });
        }
      },
    });
    check(report.damage === null && report.tornTail === null, `the journal is damaged or torn: ${report.message ?? 'torn'}`);
    const firstNew = formats.indexOf(NEWER_FORMAT);
    check(firstNew > 0 && formats.slice(firstNew).every((f) => f === NEWER_FORMAT), 'a batch of the older format follows one of the newer');

    const sink = (await readFileSinkRecords(join(d.journalDir, 'evidence'))) as readonly JournalEvidence[];
    check(JSON.stringify(sink.map((r) => [r.evidenceSeq, r.hash])) === JSON.stringify(journal.map((r) => [r.evidenceSeq, r.hash])), `the sink holds ${sink.length} records, the journal ${journal.length}, or in another order`);
    check(sink.every((r, i) => r.evidenceSeq === i + 1), "the sink's records are not 1, 2, 3, …");
    const chain = verifyEvidenceChain(sink, { setting: { alg: 'sha384', contentKeyId: 'c1', principalKeyId: 'p1' } });
    check(chain.ok, `the evidence chain: ${JSON.stringify(chain).slice(0, 200)}`);

    const killed = new Set([...old, ...newer].flatMap((slot) => slot.killed));
    // A pause longer than the handler timeout is a tool that didn't answer in time.
    const paused = new Set(old.flatMap((slot) => slot.paused));
    const mayBeUncertain = (writer: number | undefined, id: number | undefined): boolean => killed.has(writer!) || paused.has(writer!) || id === 1_000;
    // `denied` beside `authorized`: the durable wait passed, so the call was refused and never ran.
    const FINAL = new Set(['completed', 'uncertain', 'denied']);
    const upstream = d.upstream();
    const count = (kind: string, id: number): number => upstream.filter((l) => l.kind === kind && l.amount === id).length;
    const authorized = journal.filter((r) => r.phase === 'authorized');
    // The module comment's machine that stood still, as the journal shows it.
    const fired = (r: JournalEvidence, ...rules: readonly string[]): boolean => rules.every((rule) => r.rulesFired?.includes(rule) === true);
    const cameLate = (finals: readonly JournalEvidence[]): boolean =>
      finals.map((r) => r.phase).sort().join() === 'denied,uncertain' && finals.every((r) => fired(r, 'journal.durable_timeout'));
    const toldYes = (hold: (typeof holds)[number]): boolean => hold.approved && journal.some((r) => r.phase === 'approval' && r.holdId === hold.holdId && r.ts >= hold.askedAt);
    const approvedLate = (hold: (typeof holds)[number]): boolean =>
      hold.unavailable && !toldYes(hold) && journal.some((r) => r.phase === 'completed' && r.holdId === hold.holdId && fired(r, 'hold.failed', 'call.not_sent', 'journal.durable_timeout'));
    for (const a of authorized) {
      const finals = journal.filter((r) => FINAL.has(r.phase) && r.decisionId.replace(/\.(completed|uncertain)$/, '') === a.decisionId);
      // `denied` says that it never ran, whoever was killed. (A copy that lived and gave no answer is found below.)
      const answer = calls.find((c) => c.amount === a.amount)?.answer;
      if (finals.some((r) => r.phase === 'denied')) {
        check(count('seen', a.amount!) === 0 && (answer === undefined || answer.text.startsWith('Refused.')), `amount ${a.amount}: denied, but it ran ${count('seen', a.amount!)} times and its caller got: ${answer?.text}`);
      }
      if (cameLate(finals)) continue;
      if (!killed.has(a.writer)) check(finals.length === 1, `amount ${a.amount}: authorized by writer ${a.writer}, which lived, with ${finals.length} final records`);
      if (finals.some((r) => r.phase === 'uncertain')) check(mayBeUncertain(a.writer, a.amount), `amount ${a.amount}: uncertain, though its copy lived and its tool answered`);
    }
    for (const { amount: id, answer } of calls) {
      const mine = authorized.filter((r) => r.amount === id).length;
      check(count('seen', id) <= 1, `amount ${id} ran ${count('seen', id)} times`);
      if (answer === undefined) {
        const by = authorized.find((r) => r.amount === id)?.writer;
        check(by === undefined || killed.has(by), `amount ${id} was run by writer ${by}, which lived, and its caller got no answer`);
        continue;
      }
      // Its final record is checked above, by its `authorized` one: it follows the answer without waiting for the disk, so only a killed copy may lack it.
      if (!answer.isError) check(mine === 1 && count('effect', id) === 1, `amount ${id} was answered: ${mine} authorized records, ${count('effect', id)} runs`);
      else if (answer.text.startsWith('Refused.')) check(count('seen', id) === 0, `amount ${id} was refused and ran`);
      else check(mayBeUncertain(authorized.find((a) => a.amount === id)?.writer, id), `amount ${id}: ${answer.text}`);
    }
    const late = holds.filter(approvedLate);
    for (const { hold, state } of statuses) {
      if (late.includes(hold)) {
        check(state.status === 'failed' && count('seen', hold.amount) === 0, `hold of ${hold.amount}, approved too late, is ${state.status} and ran ${count('seen', hold.amount)} times`);
        continue;
      }
      check(hold.approved, `the hold of ${hold.amount} could not be approved after the handover`);
      const by = authorized.find((r) => r.holdId === hold.holdId)?.writer ?? 0;
      // A copy killed between its run's `authorized` record and the tool: the call never left, and nobody can know that.
      const diedBeforeTheTool = count('seen', hold.amount) === 0 && killed.has(by) && state.status === 'uncertain';
      check(count('seen', hold.amount) === 1 || diedBeforeTheTool, `hold of ${hold.amount} ran ${count('seen', hold.amount)} times`);
      check(state.status === 'completed' || mayBeUncertain(by, undefined), `hold of ${hold.amount} is ${state.status}, run by writer ${by}`);
    }
    // Usage: every authorized tip and refund is charged once (none of these tools gives its use back), but for a run whose approval came too late.
    const tips = authorized.filter((r) => r.tool === 'tip').length;
    const charged = rolling.reduce((sum, n) => sum + n, 0);
    check(charged === tips, `the rolling cap counts ${charged} calls, the evidence ${tips}`);
    const refunds = authorized.filter((r) => r.tool === 'refund').length - late.length;
    check(JSON.stringify(plans).includes(`"calls":${refunds}`) || refunds === 0, `the plan doesn't count ${refunds} runs: ${JSON.stringify(plans.map(([, p]) => (p as { usage?: unknown }).usage))}`);

    // The older copies left as they should, and none ever met the newer format while it ran.
    const exits = old.flatMap((slot) => slot.exits);
    for (const exit of exits) {
      if (exit.signal === 'SIGKILL') continue;
      check(exit.code === 75 && exit.stderr.includes('a newer version of MCPack is taking over this journal; this copy'), `an older copy exited with ${exit.code}: ${exit.stderr.slice(-300)}`);
      check(!exit.stderr.includes('stopped writing the journal'), 'an older copy met the newer format');
    }
    const refusals = old.flatMap((slot) => slot.refusals);
    for (const text of refusals) check(/is taking over this journal; this version won't start|was written by a newer version of MCPack/.test(text), `an older start failed otherwise: ${text.slice(-300)}`);
    // No newer copy takes another's hold for a still newer version's: each serves until it is killed or closed.
    for (const slot of newer) {
      check(slot.exits.every((e) => e.code === 0 || e.signal === 'SIGKILL'), `a newer copy left: ${JSON.stringify(slot.exits.map((e) => [e.code, e.stderr.slice(-300)]))}`);
      check(slot.refusals.length <= (slot === newer[0] && step !== undefined ? 1 : 0), `a newer start was refused: ${slot.refusals.at(-1)?.slice(-300)}`);
    }
    return {
      wrong, calls: calls.length, answered: calls.filter((c) => c.answer?.isError === false).length, refused: calls.filter((c) => c.answer?.text.startsWith('Refused.')).length,
      runsOnApproval: holds.length, drained: exits.filter((e) => e.code === 75).length, refusedStarts: refusals.length, tookMs,
    };
  } finally {
    loading = false;
    stopping = true;
    // A copy still starting is killed once it is there; then no supervisor starts another.
    let over = false;
    const ended = Promise.all(loops).then(() => void (over = true));
    while (!over) {
      for (const copy of live()) {
        copy.signal('SIGCONT');
        await copy.kill().catch(() => undefined);
      }
      await Promise.race([ended, sleep(50)]);
    }
  }
}
