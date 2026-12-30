/**
 * The generator of the four guarantees' cases (21C contracts §4.2): one seed, one case of up to {@link MOST_STEPS} steps,
 * as plain data that a failure can print. What the steps do is `guarantees-run.ts`'s.
 */
import { seeded } from '../../src/conformance/seeded.js';
import type { Seeded } from '../../src/conformance/seeded.js';
import { LIMITS, TOOLS } from './guarantees-model.js';

export const MOST_STEPS = 12;
/** The device's own flush runs in one case of so many; what counts as flushed is noted in every one. */
export const REAL_FLUSH_EVERY = 100;
const HOUR = 3_600_000;

/** Where a step can hold a call, until a later step lets it go. */
export type Hold = 'commit' | 'flush' | 'engine' | 'tool' | 'detector';
type On = { readonly copy?: number; readonly 'hold at'?: Hold };
/** `q` asks for a hold, `e` is what the engine says, `d` what the detector finds, `t` how the tool answers. */
export type Args = { readonly q?: string; readonly e?: string; readonly d?: string; readonly t?: string };
export type Call = On & { readonly do: 'call'; readonly who: number; readonly agent: number; readonly tool: string; readonly args: Args };
export type Back = On & { readonly do: 'back'; readonly hold: number };
export type Decide = On & { readonly do: 'approve' | 'deny' | 'again'; readonly hold: number };
export type Step =
  | Call
  | Back
  | Decide
  | { readonly do: 'let go' | 'd9' | 'sweep' | 'compact' | 'reopen' | 'configure' | 'content key' | 'principal key' }
  | { readonly do: 'time out'; readonly limit: 'durable' | 'answer' | 'detector' | 'tool' }
  | { readonly do: 'clock' | 'clock reset'; readonly ms: number }
  | { readonly do: 'crash'; readonly torn: number };

/** A session to begin with, near the limits. */
export interface Near {
  readonly who: number;
  readonly record: Readonly<Record<string, unknown>>;
}
export interface Case {
  readonly seed: number;
  readonly mode: 'enforce' | 'watch';
  /** An engine with the response hook, one without, or none. */
  readonly engine: 'hook' | 'plain' | 'none';
  readonly copies: number;
  readonly persons: number;
  readonly realFlush: boolean;
  readonly near: readonly Near[];
  readonly steps: readonly Step[];
}

const NAMES = Object.keys(TOOLS);
/** Few names, so that answers meet on them; values that go up and down. */
const scores = (r: Seeded): string => {
  const names = r.shuffle(['harm', 'leak', 'spam', 'x1', 'x2', 'x3']).slice(0, 1 + r.int(3));
  return JSON.stringify(Object.fromEntries(names.map((name) => [name, r.pick([0, 0.2, 0.5, 0.5, 0.9, 7])])));
};
const detector = (r: Seeded): string | undefined => {
  const roll = r.next();
  return roll < 0.55 ? scores(r) : roll < 0.62 ? 'throws' : roll < 0.69 ? '{"harm":"NaN","leak":9}' : roll < 0.76 ? '{"harm":-1,"leak":8}' : roll < 0.81 ? 'slow' : undefined;
};

/** A record at, or a name or two under, a limit: in number, or in bytes with long names. */
function near(r: Seeded, who: number): Near {
  const names = (kind: keyof typeof LIMITS, prefix: string): string[] => {
    const { names: most, bytes } = LIMITS[kind];
    const left = r.int(3);
    if (r.chance(0.6)) return Array.from({ length: most - left }, (_, i) => `${prefix}${String(i).padStart(2, '0')}`);
    // Each name takes its text, two quotes and a comma; a score 25 more.
    const each = kind === 'classes' ? 64 : 120;
    const wide = each + 3 + (kind === 'scores' ? 25 : 0);
    return Array.from({ length: Math.min(most, Math.floor((bytes - 1 - left * 12) / wide)) }, (_, i) => `${prefix}${String(i).padStart(2, '0')}`.padEnd(each, 'y'));
  };
  const which = r.int(4);
  const full = (i: number): boolean => which === i || which === 3;
  const kept = full(2) ? ['harm', ...names('scores', 's_').slice(1)] : ['harm'];
  return {
    who,
    record: {
      tools: full(0) ? names('tools', 'old_') : ['old_tool'], toolsFull: false,
      classes: full(1) ? names('classes', 'c_') : [], classesFull: false,
      scores: Object.fromEntries(kept.sort().map((name) => [name, 0.3])), scoresFull: false, unscreened: {},
    },
  };
}

export function generate(seed: number, copies = 1): Case {
  const r = seeded(seed);
  const persons = r.chance(0.7) ? 1 : 2;
  const engine = seed % 3 === 0 ? r.pick(['plain', 'none'] as const) : 'hook';
  const mode = r.chance(0.25) ? 'watch' : 'enforce';
  const steps: Step[] = [];
  let holds = 0;
  /** What may be held now: a step that lets go is worth more then. */
  let waiting = 0;
  const on = (places: readonly Hold[], chance: number): On => {
    const holding = r.chance(chance);
    if (holding) waiting += 1;
    return { ...(copies === 1 ? {} : { copy: r.int(copies) }), ...(holding ? { 'hold at': r.pick(places) } : {}) };
  };
  const held = 0.42;
  const calling = (): void => {
    const e = engine === 'none' || r.chance(0.72) ? undefined : r.pick(['deny', 'hold', 'hold', 'allow!', 'hold!', 'throws']);
    const d = engine === 'hook' ? detector(r) : undefined;
    const q = r.chance(0.34) ? 'hold' : r.chance(0.06) ? 'never' : undefined;
    const t = r.chance(0.08) ? 'error' : undefined;
    const places: readonly Hold[] = engine === 'hook' ? ['flush', 'flush', 'tool', 'detector', 'engine', 'commit'] : engine === 'plain' ? ['flush', 'tool', 'tool', 'engine', 'commit'] : ['flush', 'tool', 'tool', 'commit'];
    const args = { ...(q === undefined ? {} : { q }), ...(e === undefined ? {} : { e }), ...(d === undefined ? {} : { d }), ...(t === undefined ? {} : { t }) };
    steps.push({ do: 'call', who: r.int(persons), agent: r.chance(0.7) ? 0 : 1, tool: r.pick(NAMES), args, ...on(places, held) });
    if (q === 'hold' || e?.startsWith('hold') === true) holds += 1;
  };
  /** Several steps that lead somewhere calls drawn one by one seldom do; other calls may still be under way. */
  const scenes: readonly (() => readonly Step[])[] = [
    // A run that nobody answers in time: a dead letter, run again; or a stored text of MCPack's own.
    () => [ask(r.pick(['pay', 'post', 'read_crm', 'send'])), { do: 'approve', hold: -1, 'hold at': 'tool' }, { do: 'time out', limit: 'tool' }, r.chance(0.6) ? { do: 'again', hold: -1 } : { do: 'back', hold: -1 }],
    // A stored answer whose check-back waits, while the clock may jump.
    () => [ask(r.pick(['pay', 'read_crm', 'audit'])), { do: 'approve', hold: -1 }, { do: 'back', hold: -1, 'hold at': r.pick(['flush', 'commit']) }, ...(r.chance(0.6) ? [{ do: 'clock', ms: 25 * HOUR } as const] : [{ do: r.pick(['approve', 'back', 'back'] as const), hold: -1 }])],
    // The same, and the clock jumps before the check-back has read the session: another call of the person has the turn.
    () => [{ ...ask('read_crm'), args: { q: 'hold', ...(engine === 'hook' ? { d: '{"harm":0.9}' } : {}) } }, { do: 'approve', hold: -1 }, { ...ask('read_mail'), args: {}, 'hold at': 'commit' }, { do: 'back', hold: -1 }, { do: 'clock', ms: 25 * HOUR }],
    // Two answers with the same finding, while the disk is slow with a third call.
    () => {
      const args = engine === 'hook' ? { d: scores(r) } : {};
      const read = (at: Hold): Step => ({ do: 'call', who: 0, agent: 0, tool: r.pick(['read_mail', 'read_crm']), args, 'hold at': at });
      const [first, last] = engine === 'hook' ? (['detector', 'flush'] as const) : (['tool', 'commit'] as const);
      return [read(first), read(first), read(last), { do: 'let go' }, { do: 'let go' }, ...(r.chance(0.8) ? [{ do: 'time out', limit: r.pick(['answer', 'answer', 'answer', 'durable'] as const) } as const] : [])];
    },
    // A dispatch that the disk doesn't confirm in time.
    () => [{ ...ask(r.pick(NAMES)), args: {}, 'hold at': 'flush' }, { do: 'time out', limit: 'durable' }],
  ];
  /** Two copies write one session: the first has read it, and commits only when the second's write is there. */
  const meet = (): readonly Step[] => {
    const one = (copy: number): Step => ({ do: 'call', who: 0, agent: copy, tool: r.pick(NAMES), args: engine === 'hook' ? { d: scores(r) } : {}, copy });
    const first = r.int(2);
    return [{ ...one(first), 'hold at': r.pick(['commit', 'commit', 'commit', 'commit', 'detector']) } as Step, one(1 - first), { do: 'let go' }];
  };
  const ask = (tool: string): Call => ({ do: 'call', who: 0, agent: 0, tool, args: { q: 'hold', ...(engine === 'hook' && r.chance(0.7) ? { d: scores(r) } : {}) } });
  const scene = (): void => {
    const next = copies > 1 && r.chance(0.55) ? meet() : r.pick(scenes)();
    if (steps.length + next.length > many) return;
    holds += 1;
    waiting += next.filter((each) => 'hold at' in each).length;
    steps.push(...next.map((each) => (copies > 1 && ['call', 'back', 'approve', 'again'].includes(each.do) ? { copy: r.int(copies), ...each } : each) as Step));
  };
  const kinds: readonly (readonly [number, () => void])[] = [
    [30, calling],
    [copies === 1 ? 9 : 40, scene],
    [15, () => (holds === 0 ? calling() : void steps.push({ do: 'approve', hold: r.int(8), ...on(['tool', 'detector', 'flush', 'engine', 'commit'], held) }))],
    [10, () => (holds === 0 ? calling() : void steps.push({ do: 'back', hold: r.int(8), ...on(['flush', 'commit'], held) }))],
    [2, () => (holds === 0 ? calling() : void steps.push({ do: 'deny', hold: r.int(8), ...on(['commit'], 0.2) }))],
    [3, () => (holds === 0 ? calling() : void steps.push({ do: 'again', hold: r.int(8), ...on(['tool', 'commit'], held) }))],
    [3, () => void steps.push({ do: 'time out', limit: r.pick(['durable', 'answer', 'detector', 'tool', 'tool']) })],
    [9, () => void steps.push({ do: 'clock', ms: r.pick([61_000, HOUR + 1_000, 90 * 60_000, 23 * HOUR, 24 * HOUR + 60_001, 25 * HOUR, 48 * HOUR + 60_001]) })],
    [3, () => void steps.push({ do: 'compact' })],
    [2, () => void steps.push({ do: 'crash', torn: r.pick([0, r.next(), 1]) })],
    [1.6, () => void steps.push({ do: 'reopen' })],
    [1.6, () => void steps.push({ do: 'configure' })],
    [1.6, () => void steps.push({ do: 'content key' })],
    [1.8, () => void steps.push({ do: 'principal key' })],
    [1.8, () => void steps.push({ do: 'clock reset', ms: r.pick([HOUR, 25 * HOUR, 72 * HOUR]) })],
    [1.8, () => void steps.push({ do: 'sweep' })],
    [1.8, () => void steps.push({ do: 'd9' })],
  ];
  const sum = kinds.reduce((all, [weight]) => all + weight, 0);
  const many = 6 + r.int(MOST_STEPS - 5);
  while (steps.length < many) {
    if (waiting > 0 && r.chance(0.12 + 0.12 * waiting)) {
      waiting -= 1;
      steps.push({ do: 'let go' });
      continue;
    }
    let roll = r.next() * sum;
    for (const [weight, add] of kinds) if ((roll -= weight) < 0) { add(); break; }
  }
  return {
    seed, mode, engine, copies, persons, realFlush: seed % REAL_FLUSH_EVERY === 0,
    near: seed % 5 === 0 ? Array.from({ length: persons }, (_, who) => near(r, who)) : [],
    steps,
  };
}
