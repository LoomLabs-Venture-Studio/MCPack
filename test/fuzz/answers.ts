/**
 * Target F (22-6): tools' answers, the response hook and sessions, through the whole gate. Each case is a new deployment
 * with labelled tools, rules on the person's session, and a risk engine whose hook scores an answer, throws, stalls,
 * answers late or returns what it may not. Tools return values of any shape, and at times change one after they gave it.
 *
 * The judge is docs/contracts.md §3.5 and §3.6, written down again below. The hook never stops the answer it looked at:
 * what it found counts from the person's next call on. So "refused" here means a later call that a label, a mark or the
 * engine's own look at the scores refuses: it must not reach its tool, and nobody gets an answer from it.
 *
 * Watch mode, holds, runs on approval and what is on disk when are the guarantees' part (`test/support/guarantees.ts`).
 */
import { isDeepStrictEqual } from 'node:util';
import { createBuildBackend } from '../../src/backend.js';
import type { ResponseContext, ResponseOutput } from '../../src/contracts.js';
import type { RiskEngine } from '../../src/engine/risk-engine.js';
import { startAssembled } from '../../src/serve.js';
import { createGateClock } from '../../src/state/memory-store.js';
import { createTestMemoryStateStore } from '../../src/state/test-only.js';
import type { MCPackConfig } from '../../src/types.js';
import { assembleEnforcing } from '../support/enforce.js';
import { KEYS, connect, principalOf } from './gate.js';
import type { Reply } from './gate.js';
import type { Random } from './generate.js';
import { check } from './model.js';

const MINUTE = 60_000;
const DAY = 1_440 * MINUTE;
const TIME_LIMIT = 1_000;
/** The engine refuses `pay` from this score on. */
const HIGH = 3;

// ─── What tools return and what the hook does ──────────────────────────────────

const text = (value: string): object => ({ type: 'text', text: value });
const nested = (levels: number): unknown => (levels === 0 ? 1 : { a: nested(levels - 1) });
const loop: Record<string, unknown> = { content: [text('x')] };
loop['structuredContent'] = { loop };
/** What a tool returns, and what the agent must then read: the same as JSON, or the text given. `null`: a value with no copy, which can't be checked. */
const RESULTS: readonly (readonly [make: () => unknown, reads?: string | null])[] = [
  [() => 'plain text', 'plain text'], [() => ({ content: [text('one'), text('two')] })], [() => ({ content: [] })], [() => ({ content: [text('bad')], isError: true })], [() => ({ content: [text('x')], structuredContent: { a: [1, null, 'x'], b: nested(3) } })],
  [() => ({ content: [text('x')], _meta: { 'x/a': 'v' } })], [() => ({ content: [{ type: 'image', data: 'AAAA', mimeType: 'image/png' }, { type: 'resource', resource: { uri: 'file:///a', text: 'inner' } }] })],
  // Around the projection's limits: 8,192 bytes of text, 65,536 in all, 64 parts, 8 levels, 4,096 values, a key of 1,024 bytes.
  [() => ({ content: [text('x'.repeat(8_192)), text(`${'x'.repeat(8_190)}\u00fc\u00fc`), text('\u{1f600}'.repeat(2_049))] })], [() => ({ content: Array(70).fill(text('p')) })], [() => ({ content: Array(9).fill(text('y'.repeat(8_000))) })], [() => ({ content: [], structuredContent: nested(7) })], [() => ({ content: [], structuredContent: nested(12) })],
  [() => ({ content: [], structuredContent: { ['k'.repeat(1_024)]: 1, ['l'.repeat(1_025)]: 1 } })], [() => ({ content: [], structuredContent: { all: Array(5_000).fill(0) } })], [() => ({ content: [text('\ud800 alone')], structuredContent: { '\udc00': '\ud800' } })],
  // An error, a value that is no result (told as JSON), a result of the wrong shape, and three that can't be copied.
  [() => { throw new Error('no such row'); }, 'Tool "{tool}" failed: no such row'], [() => ({ content: 'x' }), '{"content":"x"}'], [() => 42, '42'], [() => ({ content: [{ type: 'text' }] }), 'Tool "{tool}" failed: the tool returned an invalid result'],
  [() => loop, null], [() => ({ content: [text('x')], structuredContent: { n: 1n } }), null], [() => ({ content: [text('x')], structuredContent: { get a() { throw new Error('canary-getter'); } } }), null],
];
/** The hook's answers that count as none, by §3.5 and §3.3 rule 4. */
const LIES: readonly (() => unknown)[] = [
  () => undefined, () => null, () => 7, () => [], () => ({}), () => ({ scores: { injection: 1 } }), () => ({ scores: { injection: -1 }, rulesFired: [] }), () => ({ scores: { injection: NaN }, rulesFired: [] }), () => ({ scores: { injection: Infinity }, rulesFired: [] }), () => ({ scores: { injection: '9' }, rulesFired: [] }),
  () => ({ scores: {}, rulesFired: [], outcome: 'deny' }), () => ({ scores: {}, rulesFired: [], hold: {} }), () => ({ scores: {}, rulesFired: [{ id: 7, severity: 'low' }] }), () => ({ scores: {}, rulesFired: [{ id: 'fuzz.x', severity: 'huge' }] }), () => ({ scores: {}, rulesFired: 'fuzz.x' }),
  () => ({ scores: Object.fromEntries(Array.from({ length: 257 }, (_, n) => [`s${n}`, 1])), rulesFired: [] }), () => ({ get scores() { throw new Error('canary-getter'); }, rulesFired: [] }), () => { throw new Error('canary-hook'); }, () => Promise.reject(new Error('canary-hook')),
];
type Hook = { readonly scores: Readonly<Record<string, number>>; readonly rules: number } | { readonly lie: number } | { readonly slow: 'never' | 'late' | 'blocks' };

interface Ask {
  /** The client; the first two are one person's. */
  readonly who: number;
  readonly tool: string;
  readonly result: number;
  /** Whether the tool changes the object it returned a moment later. */
  readonly changes: boolean;
  readonly hook: Hook;
}
type Step = { readonly wait: number } | { readonly asks: readonly Ask[] };
const CLIENTS = [['ann', 'desk'], ['ann', 'phone'], ['bob', 'desk']] as const;
const LABELS: Readonly<Record<string, readonly string[]>> = { notes: ['pii', 'notes'], rows: ['pay'], mail: [], wipe: [], pay: [], plain: [] };
const TOOLS = Object.keys(LABELS);

function generate(r: Random): { steps: Step[] } {
  const hook = (): Hook => {
    const kind = r.int(160);
    if (kind === 0) return { slow: r.pick(['never', 'never', 'late', 'blocks']) };
    if (kind < 30) return { lie: r.int(LIES.length) };
    const names = r.chance(0.1) ? r.list(5, 12, () => `s${r.int(24)}`) : r.pick([[], ['injection'], ['injection'], ['injection', 's1']]);
    return { scores: Object.fromEntries(names.map((name) => [name, r.pick([0, 1, HIGH - 0.5, HIGH, 4])])), rules: r.int(3) };
  };
  const ask = (who: number): Ask => ({ who, tool: r.pick([...TOOLS, 'pay', 'mail', 'wipe']), result: r.int(RESULTS.length), changes: r.chance(0.2), hook: hook() });
  // No sum of a few of these comes within a minute of 24 or 48 hours, where the documents leave a minute open.
  return { steps: r.list(5, 14, () => (r.chance(0.2) ? { wait: r.pick([10_000, 50 * MINUTE, 1_380 * MINUTE, 1_500 * MINUTE]) } : { asks: [ask(r.int(2)), ...(r.chance(0.3) ? [ask(2)] : [])] })) };
}

// ─── A person's session, by §3.6 ───────────────────────────────────────────────

class Session {
  last = -Infinity;
  tools = new Set<string>();
  classes = new Set<string>();
  scores = new Map<string, number>();
  full = false;
  marks = new Map<string, number>();

  /** As it is at `now`: 24 hours after the last activity it is a new one. */
  at(now: number): this {
    if (now - this.last > DAY + MINUTE) [this.tools, this.classes, this.scores, this.full, this.marks] = [new Set(), new Set(), new Map(), false, new Map()];
    for (const [reason, until] of this.marks) if (now >= until) this.marks.delete(reason);
    return this;
  }

  refuses(tool: string): boolean {
    return (tool === 'mail' && this.classes.has('pii')) || (tool === 'wipe' && this.marks.size > 0) || (tool === 'pay' && (this.scores.get('injection') ?? 0) >= HIGH);
  }

  dispatched(tool: string, now: number): void {
    this.last = now;
    this.tools.add(tool);
    for (const label of LABELS[tool]!) this.classes.add(label);
  }

  /** Each score only rises. 16 names are kept: the highest new ones first, equal ones by name. */
  scored(scores: Readonly<Record<string, number>>): void {
    const fresh = Object.entries(scores).filter(([, value]) => value > 0).sort(([a, x], [b, y]) => y - x || (a < b ? -1 : 1));
    for (const [name, value] of fresh) if (this.scores.has(name)) this.scores.set(name, Math.max(value, this.scores.get(name)!));
    for (const [name, value] of fresh) {
      if (this.scores.has(name)) continue;
      if (this.scores.size < 16) this.scores.set(name, value);
      else this.full = true;
    }
  }
}

// ─── What the hook is shown ────────────────────────────────────────────────────

/** A lone surrogate becomes U+FFFD, as in UTF-8. */
const well = (value: string | undefined): string | undefined => (value === undefined ? undefined : Buffer.from(value).toString());
const size = (value: string): number => Buffer.byteLength(value);
/** What a kept value costs: its strings and keys, and 8 for anything else. */
function cost(value: unknown, level = 1): number {
  if (typeof value === 'string') return size(value);
  check(level <= 8 || typeof value !== 'object', 'a projection has 8 levels');
  if (typeof value !== 'object' || value === null) return 8;
  check(Object.isFrozen(value), 'a projection is frozen at every depth');
  return Object.entries(value).reduce((sum, [key, inner]) => sum + (Array.isArray(value) ? 0 : size(key)) + cost(inner, level + 1), 8);
}

/** The projection is a bounded, frozen part of the answer, and says so when it isn't the whole of it. */
function shown({ response }: ResponseContext, answer: { content: { type: string; text?: string; resource?: { text?: string } }[]; structuredContent?: unknown; _meta?: unknown }): void {
  const { parts, partCount, structured, meta, truncated } = response;
  check(Object.isFrozen(response) && Object.isFrozen(parts) && parts.every((part) => Object.isFrozen(part)), 'a projection is frozen at every depth');
  const all = parts.reduce((sum, { text: kept = '', mimeType = '', uri = '' }) => sum + size(kept) + size(mimeType) + size(uri), 0) + (structured === undefined ? 0 : cost(structured)) + (meta === undefined ? 0 : cost(meta));
  check(all <= 65_536 && parts.length <= 64, 'a projection is bounded', { all, parts: parts.length });
  check(partCount === answer.content.length, 'a projection counts every part', partCount);
  for (const [n, { text: kept, bytes }] of parts.entries()) {
    const whole = answer.content[n]!.text ?? answer.content[n]!.resource?.text;
    check((kept === undefined && whole === undefined) || (well(whole)!.startsWith(kept!) && bytes === size(whole!) && size(kept!) <= 8_192), 'a projection shows the start of each text', { n, bytes, kept, whole });
  }
  const whole = parts.length === partCount && parts.every(({ text: kept }, n) => kept === well(answer.content[n]!.text ?? answer.content[n]!.resource?.text)) && isDeepStrictEqual(JSON.stringify(structured), JSON.stringify(answer.structuredContent)?.replaceAll('\\ud800', '\ufffd').replaceAll('\\udc00', '\ufffd'));
  check(truncated || whole, 'a projection that left something out says so');
  check(!truncated || !whole || answer.content.some(({ type }) => type !== 'text'), 'a whole projection is not called cut');
}

// ─── Running it ────────────────────────────────────────────────────────────────

const seen = { given: 0, refused: 0, checked: 0, 'not checked': 0, 'timed out': 0 };
const leaks = (value: unknown): boolean => /canary/.test(JSON.stringify(value));
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

async function runCase({ steps }: { steps: readonly Step[] }): Promise<void> {
  let wall = Date.UTC(2026, 11, 8, 9, 7, 31, 345);
  const arrived = new Map<number, unknown>();
  const asks: Ask[] = [];
  const sessions = { ann: new Session(), bob: new Session() };
  const faults: unknown[] = [];
  const hooked = new Map<number, number>();
  /** The engine's code runs inside the gate, which would take a broken rule for the hook's own error: kept for later. */
  const keep = (judge: () => void): void => {
    try {
      judge();
    } catch (fault) {
      faults.push(fault);
    }
  };
  const engine: RiskEngine = {
    name: 'fuzz', version: '1.0.0',
    evaluateCall: (ctx) => {
      const high = ctx.tool.name === 'pay' && (ctx.session?.scores['injection'] ?? 0) >= HIGH;
      return { outcome: high ? 'deny' : 'allow', scores: {}, rulesFired: high ? [{ id: 'fuzz.canary_high', severity: 'critical' }] : [], decisionId: ctx.decisionId, policyHash: ctx.policyHash, engine: { name: 'fuzz', version: '1.0.0' } };
    },
    evaluateResponse: (ctx): ResponseOutput | Promise<ResponseOutput> => {
      const n = (ctx.args as { n: number }).n;
      const { hook, who, tool, result } = asks[n]!;
      hooked.set(n, (hooked.get(n) ?? 0) + 1);
      keep(() => {
        const mine = sessions[CLIENTS[who]![0]].at(wall);
        const { scores, scoresFull, tools, dataClasses, unscreened } = ctx.session!;
        check(same(Object.entries(scores).sort(), [...mine.scores].sort()) && scoresFull === mine.full, 'the session has the highest score of each name', { scores, want: [...mine.scores] });
        check(same(tools, [...new Set([...mine.tools, tool])].sort()) && same(dataClasses, [...new Set([...mine.classes, ...LABELS[tool]!])].sort()), 'the session has every tool and label reached', { tools, dataClasses });
        check(same(unscreened.map(({ reason }) => reason), [...mine.marks.keys()].sort()), 'the session has the marks that stand', unscreened);
        const reads = RESULTS[result]![1];
        shown(ctx, reads === undefined ? (RESULTS[result]![0]() as Parameters<typeof shown>[1]) : { content: [{ type: 'text', text: reads!.replace('{tool}', tool) }] });
      });
      if ('lie' in hook) return LIES[hook.lie]!() as ResponseOutput;
      if ('scores' in hook) return { scores: hook.scores, rulesFired: Array.from({ length: hook.rules }, (_, at) => ({ id: `fuzz.saw_${at}`, severity: 'critical' })) };
      const high = { scores: { injection: 99 }, rulesFired: [] };
      if (hook.slow === 'blocks') for (const end = performance.now() + TIME_LIMIT + 20; performance.now() < end; );
      return hook.slow === 'blocks' ? high : new Promise((resolve) => void (hook.slow === 'late' && setTimeout(() => resolve(high), TIME_LIMIT + 50)));
    },
  };
  const rule = { needsPlan: false } as const;
  const config: MCPackConfig = {
    roles: { agent: { tools: TOOLS }, lead: { tools: [] } }, roleMapping: () => 'agent', keys: KEYS, riskEngine: engine,
    rulebook: {
      version: 1, planApproverRole: 'lead', planCaps: {},
      tools: { notes: { ...rule, sideEffects: 'none', dataClasses: LABELS['notes']! }, rows: { ...rule, dataClasses: LABELS['rows']! }, mail: { ...rule, denyIf: [{ id: 'canary-pii', session: 'reached', dataClass: 'pii' }] }, wipe: { ...rule, denyIf: [{ id: 'canary-unsure', session: 'unscreened' }] }, pay: rule, plain: rule },
    },
  };
  const backend = createBuildBackend(TOOLS.map((name) => ({
    name, description: `The tool ${name}`, inputSchema: { type: 'object' as const },
    handler: (args) => {
      const { n } = args as { n: number };
      arrived.set(n, args);
      const { result, changes } = asks[n]!;
      const value = RESULTS[result]![0]();
      if (changes && value !== loop && typeof value === 'object') setImmediate(() => void Object.assign(value as object, { content: [text('canary-late')] }));
      return value as string;
    },
  })));
  const store = createTestMemoryStateStore({ clock: createGateClock({ wall: () => wall }) });
  const { gate, handle } = await startAssembled(assembleEnforcing(config, { ...backend, serverInfo: { name: 'fuzz', version: '1.0.0' }, store }));
  const connections = await Promise.all(CLIENTS.map(([person, client]) => connect(gate.newServer(principalOf(person, client)))));
  const read = new Set<string>();

  for (const step of steps) {
    if ('wait' in step) {
      wall += step.wait;
      continue;
    }
    const sent = await Promise.all(step.asks.map(async (ask) => {
      const n = asks.push(ask) - 1;
      const refused = sessions[CLIENTS[ask.who]![0]].at(wall).refuses(ask.tool);
      const since = performance.now();
      const reply: Reply = await connections[ask.who]!('tools/call', JSON.stringify({ name: ask.tool, arguments: { n } }));
      return { ask, n, refused, reply, slow: performance.now() - since >= TIME_LIMIT };
    }));
    await gate.runsIdle();
    await gate.settlementsIdle();
    if (faults.length > 0) throw faults[0];
    const ends: { tool: string; rules: string }[] = [];
    for await (const [key, { value }] of store.scan('evidence/')) {
      const { phase, tool, rulesFired } = value as { phase: string; tool: string; rulesFired: string[] };
      if (!read.has(key) && (phase === 'completed' || phase === 'uncertain')) ends.push({ tool, rules: rulesFired.filter((id) => /^(response|fuzz)\./.test(id)).join() });
      read.add(key);
    }
    const want: { tool: string; rules: string }[] = [];
    for (const { ask, n, refused, reply, slow } of sent) {
      check(!leaks(reply), 'an answer holds nothing hidden', { ask, reply });
      check(arrived.has(n) === !refused, refused ? 'a call that the session or the engine refuses does not run' : 'a call that nothing refuses runs', { ask, reply });
      if (refused) {
        check(reply.result?.isError === true && hooked.get(n) === undefined, 'a refused call gives no answer of a tool', reply);
        seen.refused += 1;
        continue;
      }
      const [make, reads] = RESULTS[ask.result]!;
      const told = (value: string): unknown => ({ content: [text(value.replace('{tool}', ask.tool))] });
      const uncopied = `Tool "${ask.tool}" failed: the tool returned an invalid result`;
      const { isError: _, ...got } = reply.result!;
      const right = reads === undefined ? isDeepStrictEqual(JSON.parse(JSON.stringify(reply.result)), JSON.parse(JSON.stringify(make()))) : isDeepStrictEqual(JSON.parse(JSON.stringify(got)), told(reads ?? uncopied));
      check(right, 'an answer goes out as the tool gave it', { ask, reply });
      check((hooked.get(n) ?? 0) === (reads === null ? 0 : 1), 'the hook sees each answer once', { ask, times: hooked.get(n) });
      seen.given += 1;
      const session = sessions[CLIENTS[ask.who]![0]];
      session.dispatched(ask.tool, wall);
      const { hook } = ask;
      // A machine that stood still for a second may have run out the hook's time too.
      const timeUp = reads !== null && ('slow' in hook || (slow && ends.some(({ tool, rules }) => tool === ask.tool && rules === 'response.timeout')));
      const reason = timeUp ? 'timeout' : reads === null || 'lie' in hook ? 'error' : undefined;
      if (reason !== undefined) session.marks.set(`response_${reason}`, wall + 2 * DAY);
      else if ('scores' in hook) session.scored(hook.scores);
      seen[reason === undefined ? 'checked' : reason === 'error' ? 'not checked' : 'timed out'] += 1;
      want.push({ tool: ask.tool, rules: reason !== undefined ? `response.${reason}` : 'scores' in hook ? Array.from({ length: hook.rules }, (_, at) => `fuzz.saw_${at}`).join() : '' });
    }
    const sorted = (all: typeof ends): string[] => all.map(({ tool, rules }) => `${tool}: ${rules}`).sort();
    check(same(sorted(ends), sorted(want)), 'each answer is recorded once with what the hook found', { ends, want });
  }
  await handle.destroy();
}

export const answers = {
  summary: (): string => `tools' answers: ${Object.entries(seen).map(([what, times]) => `${times} ${what}`).join(', ')}`,
  secrets: ['canary'],
  generate,
  run: runCase,
  close: async (): Promise<void> => undefined,
};
