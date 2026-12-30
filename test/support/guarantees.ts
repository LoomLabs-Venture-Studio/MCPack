/**
 * The suite of the four guarantees (21C contracts §4.2): the cases of one file, each judged for all four, the minimum
 * counts, the broken variants of one guarantee, each of which must be found within the file's cases, and a few cases made
 * by hand.
 *
 * On a failure the seed, the case and its steps are printed. To run that one again, set `from` to the seed and `count` to
 * 1 in the test file: the case is printed with everything that happened, and judged. The counts, the variants
 * and the cases made by hand are left out.
 */
import { rmSync } from 'node:fs';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Decision } from '../../src/contracts.js';
import type { SessionChange, SessionRecord } from '../../src/session/record.js';
import type { CommitBatch, CommitResult } from '../../src/state/store.js';
import { generate } from './guarantees-cases.js';
import type { Case, Hold, Step } from './guarantees-cases.js';
import { ALLOWANCES, judge } from './guarantees-model.js';
import type { Allowance, Happened, Verdict } from './guarantees-model.js';
import { caseRoot, holdTimers, runCase } from './guarantees-run.js';
import type { Plant } from './guarantees-run.js';

// ── The broken variants ──
interface Broken {
  readonly guarantee: 1 | 2 | 3 | 4;
  /** What the model must say of it: the right reason. */
  readonly says: RegExp;
  readonly merge?: (before: SessionRecord, change: SessionChange, merged: SessionRecord) => SessionRecord;
  readonly rules?: (decision: Decision, engineSays: unknown) => Decision;
  readonly store?: Plant;
}
const planted = vi.hoisted(() => ({ now: undefined as Partial<Broken> | undefined, engine: 'none' as string }));
vi.mock('../../src/session/record.js', async (original) => {
  const real = await original<typeof import('../../src/session/record.js')>();
  const mergeSession: typeof real.mergeSession = (before, change, at) => {
    const merged = real.mergeSession(before, change, at);
    return planted.now?.merge?.(before, change, merged) ?? merged;
  };
  return { ...real, mergeSession };
});
vi.mock('../../src/engine/risk-engine.js', async (original) => {
  const real = await original<typeof import('../../src/engine/risk-engine.js')>();
  const runRuleEngine: typeof real.runRuleEngine = (engine, ctx, options) => {
    const decision = real.runRuleEngine(engine, ctx, options);
    return planted.engine === 'none' ? decision : (planted.now?.rules?.(decision, ctx.args['e']) ?? decision);
  };
  return { ...real, runRuleEngine };
});

const phases = (batch: CommitBatch): unknown[] => Object.entries(batch.put).flatMap(([key, value]) => (key.startsWith('evidence/') ? [(value as { phase?: string }).phase] : []));
const isSession = (key: string): boolean => key.startsWith('session/');
const without = (batch: CommitBatch): CommitBatch => ({ ...batch, put: Object.fromEntries(Object.entries(batch.put).filter(([key]) => !isSession(key))) });
const allowed = ({ hold: _, ...decision }: Decision): Decision => ({ ...decision, outcome: 'allow', rulesFired: [] });
export const BROKEN: Readonly<Record<string, Broken>> = {
  'the last score instead of the highest': {
    guarantee: 1, says: /^IV-1: .*(fell from|is [\d.]+, not)/,
    merge: (before, { scores = {} }, merged) => ({ ...merged, scores: { ...merged.scores, ...Object.fromEntries(Object.entries(scores).filter(([name, score]) => score > 0 && name in before.scores)) } }),
  },
  "a kept score's rise lost at the limit": {
    guarantee: 1, says: /^IV-1: .*score harm is 0\.3, not/,
    merge: (before, _, merged) => (Object.keys(before.scores).length < 14 ? merged : { ...merged, scores: { ...merged.scores, ...before.scores } }),
  },
  'a later allow over a hold': {
    guarantee: 2, says: /^IV-2: .*is "allow", and its parts say "hold"/,
    rules: (decision, e = 'allow') => (decision.outcome === 'hold' && e === 'allow' ? allowed(decision) : decision),
  },
  'an engine over denyIf': {
    guarantee: 3, says: /^IV-3: .*is "allow", and its parts say "deny"/,
    rules: (decision, e = 'allow') => (decision.outcome === 'deny' && e === 'allow' ? allowed(decision) : decision),
  },
  'a set that evicts at its limit': {
    guarantee: 4, says: /^IV-4: .*lost tools/,
    merge: (before, { tool }, merged) => (merged.tools.includes(tool) ? merged : { ...merged, tools: [...before.tools.slice(1), tool].sort(), toolsFull: before.toolsFull }),
  },
  "a dispatch that doesn't join": {
    guarantee: 4, says: /^IV-4: .* started .*(isn't in tools|has no session)/,
    store: (store) => (batch, options) => store.commit(phases(batch).includes('authorized') ? without(batch) : batch, options),
  },
  'with the hook, an answer that "changes nothing" returned without waiting': {
    guarantee: 1, says: /^IV-1: .* was given: .*(isn't in scores|not|no mark)/,
    store: (store, hook) => (batch, options) => {
      const done = store.commit(batch, options);
      const nothing = phases(batch).includes('completed') && Object.keys(batch.expect ?? {}).some(isSession) && !Object.keys(batch.put).some(isSession);
      return hook && nothing ? Promise.resolve<CommitResult>({ ok: true }) : done;
    },
  },
  "without the hook, an answer after 90 minutes that doesn't join again": {
    guarantee: 4, says: /^IV-4: .* was given: the session's last activity is/,
    store: (store, hook) => (batch, options) => store.commit(!hook && phases(batch).includes('completed') ? without(batch) : batch, options),
  },
  // Beyond the eight of §4.2: without these three, nothing would notice an allowance of the model grow too wide.
  'a flag set for a name that had room': {
    guarantee: 4, says: /^IV-4: .*though it had room/,
    merge: (before, { tool }, merged) => (before.tools.length === 0 || before.tools.includes(tool) ? merged : { ...merged, tools: before.tools, toolsFull: true }),
  },
  'a dispatch that is on disk and refused for no reason': {
    guarantee: 4, says: /^IV-4: .* was authorized .* and never ran/,
    store: (store) => async (batch, options) => {
      const done = await store.commit(batch, options);
      return done.ok && phases(batch).includes('authorized') && !phases(batch).includes('approval') ? { ok: false, conflict: 'journal_failed' } : done;
    },
  },
  "a dispatch that doesn't join because a session that had ended has its tool": {
    guarantee: 4, says: /^IV-4: .* started .*: the session's last activity is/,
    store: (store) => async (batch, options) => {
      const [key, next] = (Object.entries(batch.put).find(([name, value]) => isSession(name) && value !== null) ?? []) as [string?, SessionRecord?];
      const old = key === undefined || !phases(batch).includes('authorized') ? undefined : (await store.get<SessionRecord>(key))?.value;
      const begunAnew = old !== undefined && next!.startedAt > old.startedAt;
      return store.commit(begunAnew && next!.tools.every((tool) => old.tools.includes(tool)) ? without(batch) : batch, options);
    },
  },
};

// ── Cases made by hand, where an excuse of the model begins and ends ──
interface Known extends Pick<Case, 'engine' | 'steps'> {
  readonly guarantee: 1 | 4;
  readonly store?: Plant;
  /** What the model must say; else it says nothing. */
  readonly says?: RegExp;
  /** The allowances it must use, once each. */
  readonly allows: readonly Allowance[];
}
const HOUR = 3_600_000;
const JUMPED: Allowance = 'the clock jumped: the session ended while an answer or a start waited';
const held = (d: string): Step => ({ do: 'call', who: 0, agent: 0, tool: 'read_crm', args: { q: 'hold', d } });
const mail = (at?: Hold): Step => ({ do: 'call', who: 0, agent: 0, tool: 'read_mail', args: {}, ...(at === undefined ? {} : { 'hold at': at }) });
/** A check-back waits for another call's turn while a day goes by: it begins a new session, which hasn't the score. */
const late: readonly Step[] = [held('{"harm":0.9}'), { do: 'approve', hold: -1 }, mail('commit'), { do: 'back', hold: -1 }, { do: 'clock', ms: 25 * HOUR }];
const KNOWN: Readonly<Record<string, Known>> = {
  'a compaction leaves out a session that the clock ended while a call waited': {
    guarantee: 4, engine: 'plain', steps: [mail(), mail('engine'), { do: 'clock', ms: 24 * HOUR + 60_001 }, { do: 'compact' }], allows: [JUMPED],
  },
  'the session that a day ended during a check-back had the score': { guarantee: 1, engine: 'hook', steps: late, allows: [JUMPED, 'the clock jumped by more than a day during a check-back: old scores gone'] },
  'the session that a day ended during a check-back never had the score': {
    guarantee: 1, engine: 'hook', steps: late, says: /^IV-1: .* was given: harm isn't in scores/, allows: [JUMPED],
    store: (store) => (batch, options) => store.commit({ ...batch, put: Object.fromEntries(Object.entries(batch.put).map(([key, value]) => [key, isSession(key) && value !== null ? { ...(value as SessionRecord), scores: {} } : value])) }, options),
  },
  'a clock reset lowers a mark, and then the answer is handed out': {
    guarantee: 1, engine: 'hook', steps: [held('throws'), { do: 'clock', ms: 23 * HOUR }, { do: 'approve', hold: -1 }, { do: 'clock reset', ms: HOUR }, { do: 'back', hold: -1 }], allows: [],
  },
  // The answer's wait begins at the time limit, when it joined, not when the detector ends at last.
  'a detector ends most of a day after its time limit, while its answer waits for the disk': {
    guarantee: 4, engine: 'hook', steps: [mail('detector'), mail('flush'), { do: 'time out', limit: 'detector' }, { do: 'clock', ms: 23.5 * HOUR }, { do: 'let go' }], allows: [],
  },
};

// ── What every file's cases must hold ──
/** 200 of each in the run's 10,000 cases: a quarter of them in each of the four files, which don't see each other. */
const LEAST = 50;
const OPS = ['call', 'check-back', 'approval'];
export const KINDS = [
  ...['call', 'call of the second agent', 'check-back', 'approve', 'deny', 'again', 'compact', 'crash', 'reopen', 'configure', 'content key', 'principal key', 'clock reset', 'sweep', 'd9'],
  ...['deny', 'hold', 'allow!', 'hold!', 'throws'].map((says) => `engine says ${says}`),
  ...['detector', 'tool', 'durable', 'durable, of a check-back', 'answer'].map((limit) => `time out, ${limit}`),
  ...['approve', 'again'].map((what) => `${what} while D9 is on`),
  ...['a little', 'past 1 hour', 'past 24 hours', 'past 48 hours'].map((far) => `clock ${far}`),
  ...['scores', 'nothing', 'throws', 'a score that is no number', 'a negative score', 'more scores than a session keeps', 'too late'].map((found) => `detector finds ${found}`),
].map((kind) => `step: ${kind}`).concat(
  OPS.flatMap((one, i) => OPS.slice(i).map((other) => `overlap: ${[one, other].sort().join(' and ')}`)),
  ['clock', 'compaction', 'crash'].map((what) => `overlap: ${what} and a call or a run`),
  ['sweep', 'compact', 'clock reset'].map((what) => `last hour of a session: ${what}`),
  ['tools', 'classes', 'scores'].flatMap((kind) => ['bytes', 'number'].map((limit) => `no room for one of ${kind}: by ${limit}`)),
);
/** At most so often in 2,500 cases with one copy, and in 500 with two. More means that an allowance excuses what it wasn't made for, or that the cases changed. */
const MOST: Readonly<Record<Allowance, readonly [number, number]>> = {
  'a name under a full flag': [2_000, 700],
  'a dispatch that landed after its call was refused': [450, 90],
  'judged before a call at the same moment joined': [40, 20],
  "a run again that its own earlier run's class stops": [45, 5],
  'the clock jumped: the session ended while an answer or a start waited': [420, 50],
  'the clock jumped by more than a day during a check-back: old scores gone': [120, 15],
  "MCPack's own stored text joined at its hand-out": [90, 18],
};

const story = (c: Case, { wrong }: Verdict, happened?: Happened): string => {
  const { steps, ...rest } = c;
  return [`seed ${c.seed}: ${JSON.stringify(rest)}`, ...steps.map((step, i) => `  ${i}. ${JSON.stringify(step)}`), ...wrong, ...(happened?.events ?? []).map((event) => JSON.stringify(event)), `Again, with everything that happened: set \`from: ${c.seed}\` and \`count: 1\`${c.copies > 1 ? `, with \`copies: ${c.copies}\`,` : ''} in this test file.`].join('\n');
};

/** One file's cases: `count` of them from the seed `from`, and the variants of `guarantees`. */
export function guarantees({ from, count, copies = 1, variants, least = LEAST, lost = 0 }: { from: number; count: number; copies?: number; variants: readonly (1 | 2 | 3 | 4)[]; least?: number; lost?: number }): void {
  const root = caseRoot();
  let back: () => void = () => undefined;
  beforeEach(() => void (back = holdTimers()));
  afterEach(() => back());
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const play = async (c: Case, broken?: Partial<Broken>): Promise<{ c: Case; happened: Happened; verdict: Verdict }> => {
    Object.assign(planted, { now: broken, engine: c.engine });
    const happened = await runCase(root, c, broken?.store);
    Object.assign(planted, { now: undefined });
    const verdict = judge(happened, c);
    return { c, happened, verdict };
  };
  const one = (seed: number, broken?: Broken): ReturnType<typeof play> => play(generate(seed, copies), broken);
  if (count === 1) {
    it(`seed ${from} alone`, { timeout: 60_000 }, async () => {
      const { c, happened, verdict } = await one(from);
      process.stderr.write(`${story(c, verdict, happened)}\n`);
      expect(verdict.wrong).toEqual([]);
    });
    return;
  }

  it(`${count} cases from seed ${from}: IV-1 to IV-4 hold in each`, { timeout: 600_000 }, async () => {
    const counts = new Map<string, number>();
    const failed: string[] = [];
    for (let seed = from; seed < from + count && failed.length < 3; seed += 1) {
      const { c, verdict } = await one(seed);
      if (verdict.wrong.length > 0) failed.push(story(c, verdict));
      for (const [what, times] of verdict.counts) counts.set(what, (counts.get(what) ?? 0) + times);
    }
    expect(failed.join('\n\n')).toBe('');
    process.stderr.write(`${count} cases from seed ${from}:\n${[...counts].sort(([a], [b]) => (a < b ? -1 : 1)).map(([what, times]) => `${String(times).padStart(7)}  ${what}`).join('\n')}\n`);
    expect(KINDS.filter((kind) => (counts.get(kind) ?? 0) < least)).toEqual([]);
    expect(counts.get('overlap: a write lost to another of the same session') ?? 0).toBeGreaterThanOrEqual(lost);
    // Each allowance is used, so that it is tried, and seldom.
    const used = (Object.keys(ALLOWANCES) as Allowance[]).map((what) => [what, counts.get(`allowance: ${what}`) ?? 0] as const);
    expect(used.filter(([what, times]) => times === 0 || times > MOST[what][copies - 1]!)).toEqual([]);
  });

  for (const [name, broken] of Object.entries(BROKEN).filter(([, { guarantee }]) => variants.includes(guarantee))) {
    it(`IV-${broken.guarantee} fails with ${name}`, { timeout: 600_000 }, async () => {
      const others: string[] = [];
      for (let seed = from; seed < from + count; seed += 1) {
        const { verdict } = await one(seed, broken);
        if (verdict.wrong.some((what) => broken.says.test(what))) return void process.stderr.write(`"${name}": found by seed ${seed}, case ${seed - from + 1}: ${verdict.wrong.find((what) => broken.says.test(what))}\n`);
        others.push(...verdict.wrong);
      }
      expect.fail(`not found in ${count} cases; the model said only: ${others.slice(0, 5).join('\n')}`);
    });
  }
  for (const [name, { guarantee, says, allows, store, ...c }] of Object.entries(KNOWN).filter(([, known]) => copies === 1 && (variants as readonly number[]).includes(known.guarantee))) {
    it(`IV-${guarantee}, by hand: ${name}`, async () => {
      const { verdict } = await play({ seed: 0, mode: 'enforce', copies, persons: 1, realFlush: false, near: [], ...c }, store && { store });
      expect(verdict.wrong).toEqual(says === undefined ? [] : [expect.stringMatching(says)]);
      expect([...verdict.counts].filter(([what]) => what.startsWith('allowance: ')).sort()).toEqual(allows.map((what) => [`allowance: ${what}`, 1]).sort());
    });
  }
}
