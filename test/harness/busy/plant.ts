/**
 * The busy test's self-test: a short run with nothing planted must pass, and each planted fault must be found, under its
 * own name, with the decision ID of the call it was planted in, and with nothing else found beside what it also is.
 * `npm run busy:self-test`.
 *
 * A fault is made where it would happen: in the tool server, on the wire, in a copy, in the sink's files. Two can't be
 * made from outside without breaking the chain as well, a record that was never written and a wrong count: those are
 * taken out of, or changed in, what was read.
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runBusy, verdictLines } from './busy.js';
import type { BusyOptions, BusyResult, Planted } from './busy.js';
import type { WireFault } from './deployment.js';
import { FAULTS } from './judge.js';
import type { Arrival, FaultName, Recorded } from './judge.js';
import { httpsLink } from './link-https.js';
import { stdioLink } from './link-stdio.js';
import type { Call } from './load.js';

interface Case {
  readonly what: string;
  /** Every fault that must be found, and how often. */
  readonly finds: Partial<Record<FaultName, number>>;
  readonly planted: Planted;
  /** The run it needs, where the usual short one isn't enough. */
  readonly load?: BusyOptions['load'];
  readonly note?: number;
  /** Over HTTPS: over stdio otherwise. */
  readonly https?: true;
}

/** Changes the first answer that says a payment ran; `undefined` loses it. */
function firstAnswer(change: (text: string) => string | undefined): WireFault {
  let done = false;
  return (message) => {
    const answer = message as { result?: { content?: { text?: string }[] } };
    const text = answer.result?.content?.[0]?.text;
    if (done || text === undefined || !text.startsWith('did ')) return message;
    done = true;
    const changed = change(text);
    return changed === undefined ? undefined : { ...answer, result: { ...answer.result, content: [{ type: 'text', text: changed }] } };
  };
}

/** Leaves out the first record of an ended call that `fits`. */
const without = (fits: (record: Recorded) => boolean) =>
  async function* (records: AsyncIterable<Recorded>): AsyncGenerator<Recorded> {
    let done = false;
    for await (const record of records) {
      if (!done && fits(record)) done = true;
      else yield record;
    }
  };

/** The tool server's list, where the answer to one payment that ran is said to have been lost. */
function* withLostAnswer(arrivals: Iterable<Arrival>, calls: readonly Call[]): Generator<Arrival> {
  const done = new Set(calls.filter((call) => call.tool === 'pay' && call.told === 'done').map((call) => call.ref));
  let changed = false;
  for (const arrival of arrivals) {
    if (changed || !done.has(arrival.ref)) yield arrival;
    else (changed = true), yield { ...arrival, will: 'drop' as const };
  }
}

/** The tool server's list with one more call, which the rules refuse: a payment without a plan. */
function* withRefused(arrivals: Iterable<Arrival>, calls: readonly Call[]): Generator<Arrival> {
  yield* arrivals;
  const { ref, tool, amount } = calls.find((call) => call.tool === 'pay' && call.expect === 'refuse' && call.plan === undefined && call.amount > 0)!;
  yield { ref, tool, amount, will: 'ok' };
}

const sinkFile = (folder: string): string => join(folder, readdirSync(folder).filter((name) => name.startsWith('evidence-')).sort()[0]!);
/** Changes the sink's first file, line by line. */
const spoil = (change: (lines: string[]) => string[]) => (folder: string): void => {
  const file = sinkFile(folder);
  writeFileSync(file, `${change(readFileSync(file, 'utf8').trimEnd().split('\n')).join('\n')}\n`);
};

const FILLING = { load: { rate: 250, seconds: 60 }, note: 11_000 } as const;

const CASES: readonly Case[] = [
  // Charged once and received twice is also a wrong usage: of the plan, and of both caps.
  { what: 'the gate sends a payment twice', finds: { 'arrived twice': 1, 'wrong usage': 3 }, planted: { plant: 'twice' } },
  { what: 'the gate runs an approved call twice', finds: { 'arrived twice': 1, 'wrong usage': 2 }, planted: { plant: 'run-twice' } },
  { what: 'a call arrives that nobody sent and no record names', finds: { 'arrived without a record': 1, 'arrived against the rules': 1, 'wrong usage': 2 }, planted: { plant: 'no-record' } },
  { what: 'the gate sends a call that it refused', finds: { 'arrived without a record': 1, 'arrived against the rules': 1, 'told otherwise': 1, 'wrong usage': 2 }, planted: { arrivals: withRefused } },
  { what: 'the gate says that a payment ran and never sent it', finds: { lost: 1, 'wrong usage': 3 }, planted: { plant: 'lost' } },
  { what: 'the gate writes no record of how a payment ended', finds: { 'no final record': 1 }, planted: { records: without(({ phase, rulesFired }) => phase === 'completed' && rulesFired?.[0] === 'quota.completed') } },
  { what: 'the gate writes no record of how an approved call ended', finds: { 'no final record': 1 }, planted: { records: without(({ rulesFired }) => rulesFired?.[0] === 'hold.completed') } },
  { what: 'a caller is told that its call was refused, and it ran', finds: { 'told otherwise': 1 }, planted: { wire: firstAnswer(() => 'Refused. (decision dec_0000000000000000000000)') } },
  { what: "a caller gets another call's answer", finds: { 'told otherwise': 1 }, planted: { wire: firstAnswer((text) => `${text}0`) } },
  { what: 'an answer never comes', finds: { 'no answer': 1 }, planted: { wire: firstAnswer(() => undefined) } },
  { what: 'a plan has counted one call too many', finds: { 'wrong usage': 1 }, planted: { usage: (plans) => void plans.set('plan 1', { calls: plans.get('plan 1')!.calls + 1, measure: plans.get('plan 1')!.measure }) } },
  { what: 'a record in the sink was changed', finds: { 'broken chain': 1 }, planted: { spoilEvidence: spoil((lines) => lines.map((line, n) => (n === 20 ? line.replace(/"ts":(\d+)/, (_, ts: string) => `"ts":${Number(ts) + 1}`) : line))) } },
  { what: "the sink's first record is gone", finds: { 'broken chain': 1 }, planted: { spoilEvidence: spoil((lines) => lines.slice(1)) } },
  { what: "the sink's last record is gone", finds: { 'broken chain': 1 }, planted: { spoilEvidence: spoil((lines) => lines.slice(0, -1)) } },
  { what: 'a copy takes 320 MiB and keeps it', finds: { 'memory growth': 1 }, planted: { leak: true }, load: { rate: 20, seconds: 15 } },
  { what: 'the journal is never compacted', finds: { 'journal too large': 1 }, planted: { plant: 'journal-too-large' }, ...FILLING },
  // Over HTTPS the gate has also to cope with answers that are lost: run nothing twice, and claim nothing.
  { what: 'over HTTPS, the gate sends a payment again after the connection dropped', finds: { 'arrived twice': 1, 'wrong usage': 3 }, planted: { plant: 'resent' }, https: true },
  { what: 'over HTTPS, a payment whose answer was lost is said to be done', finds: { 'lost answer taken as known': 1 }, planted: { arrivals: withLostAnswer }, https: true },
];

const say = (line: string): void => console.log(line);
const usual: BusyOptions = { link: stdioLink, copies: 2, load: { rate: 60, seconds: 6 }, note: 500, compactions: 0, say: () => undefined };
const only = process.argv[2];
let failed = 0;

/** What is wrong with a result, given what it must find. */
function problems(result: BusyResult, finds: Case['finds']): string[] {
  const found = new Map(result.verdict.faults.map(({ name, decisions }) => [name, decisions]));
  const wrong = [...result.missing.map((what) => `no sign of ${what}`)];
  for (const name of Object.keys(FAULTS) as FaultName[]) {
    const [want, got] = [finds[name] ?? 0, found.get(name)?.length ?? 0];
    if (want !== got) wrong.push(`${name}: found ${got}, planted ${want}`);
  }
  return wrong;
}

const start = performance.now();
if (only === undefined || only === 'none') {
  const clean = await runBusy({ ...usual, ...FILLING, compactions: 1 });
  for (const line of clean.table) say(line);
  const wrong = problems(clean, {});
  say(wrong.length === 0 ? 'PASS  nothing planted, nothing found' : `FAIL  nothing planted: ${wrong.join('; ')}`);
  if (wrong.length > 0) for (const line of verdictLines(clean, false)) say(line);
  failed += Number(wrong.length > 0);
}
// Nothing planted, over HTTPS: the answers that the server loses on purpose are no fault.
if (only === undefined || only === 'none over HTTPS') {
  const clean = await runBusy({ ...usual, link: httpsLink, load: { rate: 60, seconds: 15 } });
  for (const line of clean.table) say(line);
  const wrong = problems(clean, {});
  say(wrong.length === 0 ? 'PASS  over HTTPS, nothing planted, nothing found' : `FAIL  over HTTPS, nothing planted: ${wrong.join('; ')}`);
  if (wrong.length > 0) for (const line of verdictLines(clean, false)) say(line);
  failed += Number(wrong.length > 0);
}
for (const { what, finds, planted, load, note, https } of CASES) {
  if (only !== undefined && !what.includes(only)) continue;
  const result = await runBusy({ ...usual, ...(https === true ? { link: httpsLink } : {}), ...(load === undefined ? {} : { load }), ...(note === undefined ? {} : { note }), planted });
  const wrong = problems(result, finds);
  // A fault about one call is found with that call's decision ID, which is how an operator looks it up.
  for (const { name, decisions } of result.verdict.faults) {
    const nobody = planted.plant === 'no-record';
    if (!/usage|chain|memory|journal/.test(name) && !nobody && decisions.some((id) => id === undefined)) wrong.push(`${name}: no decision ID`);
  }
  say(`${wrong.length === 0 ? 'PASS' : 'FAIL'}  ${what}: ${wrong.length === 0 ? Object.keys(finds).join(', ') : wrong.join('; ')}`);
  failed += Number(wrong.length > 0);
}
say(`${failed === 0 ? 'PASS' : 'FAIL'}: ${failed} of the cases failed, in ${((performance.now() - start) / 1_000).toFixed(0)} s`);
process.exitCode = failed === 0 ? 0 : 1;
