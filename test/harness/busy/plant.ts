/**
 * The busy test's self-test: a short run with nothing planted must pass, and each planted fault must be found, under its
 * own name, with the decision ID of the call it was planted in, and with nothing else found beside what it also is.
 * `npm run busy:self-test`.
 *
 * Some faults are made where they would happen: in the tool server, on the wire, in a copy, in the sink's files. Each of
 * those needs a run of its own. The others are faults that only the gate itself could make. They are planted in what was
 * read from one honest run, which is then judged again: what such a gate would have told, sent and written.
 */
import { copyFileSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { RUN_FAILED_TEXT } from '../../../src/approvals/run.js';
import { NOT_SENT_WORDS, STOPPED_RUN_TEXT, stoppedText } from '../../../src/backend.js';
import { HOLD_TEXTS, holdStatusResult } from '../../../src/holds/check-back.js';
import { clockUnavailable, genericRefusal, planRequired, unavailable } from '../../../src/pipeline/refusals.js';
import { QUOTA_TEXTS } from '../../../src/pipeline/reserve.js';
import { keepOrRemove, runBusy, verdictLines } from './busy.js';
import type { BusyOptions, BusyResult, Planted, Read } from './busy.js';
import type { WireFault } from './deployment.js';
import { FAULTS } from './judge.js';
import type { Arrival, FaultName, Recorded } from './judge.js';
import { httpsLink } from './link-https.js';
import { stdioLink } from './link-stdio.js';
import { read } from './load.js';
import type { Call, Told } from './load.js';
import { digestOf } from './tool-server.mjs';

interface Case {
  readonly what: string;
  /** Every fault that must be found, and how often. None: it is an excuse that holds. */
  readonly finds: Partial<Record<FaultName, number>>;
  /** What may be found as well, by what the last record of the run happens to be. */
  readonly may?: FaultName;
  /** What the run must be said to have missed. */
  readonly misses?: RegExp;
  /** Over HTTPS: over stdio otherwise. */
  readonly https?: true;
}
interface Live extends Case {
  readonly planted: Planted;
  /** The run it needs, where the usual short one isn't enough. */
  readonly load?: BusyOptions['load'];
  readonly note?: number;
}
interface Changed extends Case {
  readonly how: (read: Read) => void;
}

// ── Faults made where they would happen ──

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
const FILLING = { load: { rate: 250, seconds: 60 }, note: 11_000 } as const;

const LIVE: readonly Live[] = [
  // Charged once and received twice is also a wrong usage, of the plan and of both caps, and one call more than the plan allows.
  { what: 'the gate sends a payment twice', finds: { 'arrived twice': 1, 'arrived against the rules': 1, 'wrong usage': 3 }, planted: { plant: 'twice' } },
  { what: 'the gate runs an approved call twice', finds: { 'arrived twice': 1, 'wrong usage': 2 }, planted: { plant: 'run-twice' } },
  { what: 'a call arrives that nobody sent and no record names', finds: { 'arrived without a record': 1, 'arrived against the rules': 1, 'wrong usage': 2 }, planted: { plant: 'no-record' } },
  { what: 'the gate says that a payment ran and never sent it', finds: { lost: 1, 'wrong usage': 3 }, planted: { plant: 'lost' } },
  { what: 'a caller is told that its call was refused, and it ran', finds: { 'told otherwise': 1 }, planted: { wire: firstAnswer(() => 'Refused. (decision dec_0000000000000000000000)') } },
  { what: "a caller gets another call's answer", finds: { 'told otherwise': 1 }, planted: { wire: firstAnswer((text) => `${text}0`) } },
  { what: 'an answer never comes', finds: { 'no answer': 1 }, planted: { wire: firstAnswer(() => undefined) } },
  { what: 'a copy takes 320 MiB in the first second and keeps it', finds: { 'memory growth': 1 }, planted: { leak: 1 }, load: { rate: 20, seconds: 15 } },
  { what: 'the journal is never compacted', finds: { 'journal not compacted': 1 }, planted: { plant: 'never-compacted' }, load: { rate: 250, seconds: 32 }, note: 11_000 },
  // Over HTTPS the gate has also to cope with answers that are lost: run nothing twice, and claim nothing.
  { what: 'over HTTPS, the gate sends a payment again after the connection dropped', finds: { 'arrived twice': 1, 'arrived against the rules': 1, 'wrong usage': 3 }, planted: { plant: 'resent' }, https: true },
];

// ── Faults planted in what was read ──

const refOf = (record: Recorded): unknown => (record.args as { ref?: unknown } | null | undefined)?.ref;
/** The first call that `fits`, and everything that was written down about it. */
function story(read: Read, fits: (call: Call) => boolean): { readonly call: Call; readonly pass: Recorded; readonly end: Recorded; readonly held: Recorded; readonly approval: Recorded; readonly arrival: Arrival } {
  const call = read.calls.find(fits)!;
  const pass = read.records.find((record) => record.phase === 'authorized' && refOf(record) === call.ref)!;
  const end = read.records.find(({ phase, decisionId }) => (phase === 'completed' || phase === 'uncertain') && decisionId.split('.')[0] === pass?.decisionId)!;
  const about = (phase: string): Recorded => read.records.find((record) => record.phase === phase && record.holdId === call.hold)!;
  return { call, pass, end, held: about('held'), approval: about('approval'), arrival: read.arrivals.find(({ ref }) => ref === call.ref)! };
}
function cut(read: Read, ...gone: (Recorded | Arrival)[]): void {
  read.records = read.records.filter((record) => !gone.includes(record));
  read.arrivals = read.arrivals.filter((arrival) => !gone.includes(arrival));
}
const ran = (tool: string) => (call: Call): boolean => call.tool === tool && call.told === 'done';
const uncertain = (...rulesFired: string[]) => ({ phase: 'uncertain', outcome: 'allow', rulesFired });
const failed = (...rulesFired: string[]) => ({ phase: 'completed', outcome: 'deny', rulesFired });
/** A call that ran is refused instead: it never arrived, and its record gives `rule`. */
function refuse(read: Read, { call, pass, end, arrival }: ReturnType<typeof story>, rule: string): void {
  cut(read, pass, end, arrival);
  Object.assign(call, { told: 'refused', decision: pass.decisionId });
  read.records.push({ phase: 'denied', decisionId: pass.decisionId, rulesFired: [rule] });
}
/** A call that was let through and never sent, and whose caller waited for `took`. */
const neverSent = (tool: string, took: number, told: Call['told'], ending: object) => (read: Read): void => {
  const { call, arrival, end } = story(read, ran(tool));
  Object.assign(call, { told, took });
  Object.assign(end, ending);
  cut(read, arrival);
};
/** The copy of the first payment whose outcome is unknown stood still for most of its limit, or the `other` copy did. */
function stall(read: Read, other = false): void {
  const call = read.calls.find(({ tool, told }) => tool === 'pay' && told === 'unknown')!;
  read.run = { ...read.run, stalls: [{ copy: other ? 1 - copyOf(call) : copyOf(call), from: call.sent + 500, to: call.sent + 4_800 }] };
}
const lateRecord = (took: number) => (read: Read): void => {
  const { call, pass, end, arrival } = story(read, ran('pay'));
  cut(read, arrival);
  Object.assign(call, { told: 'refused', decision: pass.decisionId, took });
  Object.assign(end, uncertain('journal.durable_timeout'));
  read.records.push({ phase: 'denied', decisionId: pass.decisionId, rulesFired: ['journal.durable_timeout'] });
};
const without = (fits: (record: Recorded) => boolean) => (read: Read): void => cut(read, read.records.find(fits)!);
const copyOf = ({ ref }: Call): number => Number(ref.slice(1)) % 2;

const CHANGED: readonly Changed[] = [
  // What ran, and should not have, or not so.
  { what: 'a refund runs that was neither held nor approved', finds: { 'arrived without an approval': 1 }, how: (read) => void Object.assign(story(read, ran('refund')).pass, { rulesFired: ['quota.reserved'], holdId: null }) },
  { what: "a refund runs on another call's approval", finds: { 'arrived without an approval': 1 }, how: (read) => {
    const { call, pass } = story(read, ran('refund'));
    Object.assign(pass, { holdId: story(read, (other) => ran('refund')(other) && other !== call).call.hold });
  } },
  { what: 'the gate writes no record of an approval', finds: { 'arrived without an approval': 1 }, how: (read) => cut(read, story(read, ran('refund')).approval) },
  { what: 'the gate writes no record that it held a call', finds: { 'arrived without an approval': 1, 'answered without a record': 1 }, how: (read) => cut(read, story(read, ran('refund')).held) },
  { what: 'the gate sends a call that it refused', finds: { 'arrived without a record': 1, 'arrived against the rules': 1, 'told otherwise': 1, 'wrong usage': 2 }, how: (read) => {
    const { ref, tool, amount, digest } = read.calls.find(({ why }) => why === 'plan.required')!;
    read.arrivals.push({ ref, tool, amount, digest, will: 'ok' });
  } },
  { what: 'the gate sends a look-up to another tool', finds: { 'arrived changed': 1 }, how: (read) => void Object.assign(story(read, ran('look_up')).arrival, { tool: 'report', digest: digestOf('report', {}) }) },
  { what: "the gate changes a call's text", finds: { 'arrived changed': 1 }, how: (read) => {
    const { arrival } = story(read, ran('look_up'));
    Object.assign(arrival, { digest: digestOf('look_up', { ref: arrival.ref, note: 'changed' }) });
  } },
  // What was let through, and lost.
  { what: 'a payment is let through and never sent, and its caller is told after the limit that nobody knows', finds: { lost: 1 }, how: neverSent('pay', 5_000, 'unknown', uncertain('quota.uncertain_timeout')) },
  { what: 'the same, told at once', finds: { lost: 1 }, how: neverSent('pay', 30, 'unknown', uncertain('quota.uncertain_error')) },
  { what: 'a look-up is let through and never sent, and its caller is told that it failed', finds: { lost: 1 }, how: neverSent('look_up', 5_000, 'failed', failed('quota.failed_timeout')) },
  { what: 'a payment is never sent while the other copy stood still', finds: { lost: 1 }, how: (read) => {
    neverSent('pay', 5_000, 'unknown', uncertain('quota.uncertain_timeout'))(read);
    stall(read, true);
  } },
  { what: 'excused: a payment is never sent while its own copy stood still', finds: {}, how: (read) => {
    neverSent('pay', 5_000, 'unknown', uncertain('quota.uncertain_timeout'))(read);
    stall(read);
  } },
  { what: 'a payment is said not to have been sent, and the tool server was there', finds: { lost: 1, 'wrong usage': 3 }, how: neverSent('pay', 30, 'not run', failed('quota.failed_not_sent', 'call.not_sent')) },
  // What the records say.
  { what: 'the gate writes no record of how a payment ended', finds: { 'no final record': 1 }, how: (read) => cut(read, story(read, ran('pay')).end) },
  { what: 'the gate writes no record of how an approved call ended', finds: { 'no final record': 1 }, how: (read) => cut(read, story(read, ran('refund')).end) },
  { what: 'the gate writes two records of how a payment ended', finds: { 'recorded otherwise': 1 }, how: (read) => void read.records.push(story(read, ran('pay')).end) },
  { what: 'a payment is done, and its record says that nobody knows', finds: { 'recorded otherwise': 1 }, how: (read) => void Object.assign(story(read, ran('pay')).end, uncertain('quota.uncertain_timeout')) },
  { what: 'a look-up is done, and its record says that it was never sent', finds: { 'recorded otherwise': 1 }, how: (read) => void Object.assign(story(read, ran('look_up')).end, failed('quota.failed_not_sent', 'call.not_sent')) },
  { what: 'a call of a flaky tool is done, recorded as failed, and not charged', finds: { 'recorded otherwise': 1 }, how: (read) => {
    Object.assign(story(read, ran('flaky')).end, failed('quota.failed_error'));
    const { calls, measure } = read.usage.caps.get('busy.calls')!;
    read.usage.caps.set('busy.calls', { calls: calls - 1, measure });
  } },
  { what: 'a refusal has no record', finds: { 'answered without a record': 1 }, how: without(({ rulesFired }) => rulesFired?.[0] === 'plan.required') },
  { what: 'an unknown tool is refused without a record', finds: { 'answered without a record': 1 }, how: without(({ rulesFired }) => rulesFired?.[0] === 'role.not_visible') },
  { what: 'a plan has counted one call too many', finds: { 'wrong usage': 1 }, how: ({ usage: { plans } }) => void plans.set('plan 1', { calls: plans.get('plan 1')!.calls + 1, measure: plans.get('plan 1')!.measure }) },
  // What the caller was told.
  { what: "the gate throws a payment's answer away and says that nobody knows", finds: { 'unknown without cause': 1 }, how: (read) => {
    const { call, end } = story(read, ran('pay'));
    Object.assign(call, { told: 'unknown', took: 300 });
    Object.assign(end, uncertain('quota.uncertain_error'));
  } },
  { what: 'an approved call is recorded as denied, and its caller told so', finds: { 'told otherwise': 1, 'wrong usage': 2 }, how: (read) => {
    const { call, pass, end, approval, arrival } = story(read, ran('refund'));
    cut(read, pass, end, arrival);
    Object.assign(approval, { rulesFired: ['approval.denied'] });
    Object.assign(call, { told: 'denied' });
  } },
  { what: 'a held call is still open at the end', finds: { 'hold left open': 1 }, how: (read) => void Object.assign(story(read, ran('refund')).call, { told: 'held' }) },
  // What was refused.
  { what: 'a payment is refused at once because its record was too late', finds: { 'refused without cause': 1 }, how: lateRecord(100) },
  { what: 'excused: the same after two seconds', finds: {}, how: lateRecord(2_050) },
  { what: 'a look-up, which shares nothing, is refused because others were faster', finds: { 'refused without cause': 1 }, how: (read) => refuse(read, story(read, ran('look_up')), 'quota.contention') },
  { what: 'a plan refuses a call before it is used up', finds: { 'refused without cause': 1, 'wrong usage': 3 }, how: (read) => refuse(read, story(read, (call) => ran('pay')(call) && call.plan === 'plan 2'), 'plan.over_limits') },
  { what: 'one copy refuses nearly everything', finds: { 'too many excuses': 1 }, misses: /^calls (through copy 2|of (look_up|report)):/, how: (read) => {
    for (const fits of read.calls.filter((call) => ['look_up', 'report'].includes(call.tool) && call.told === 'done' && copyOf(call) === 1)) refuse(read, story(read, (call) => call === fits), 'evidence.buffer_full');
  } },
  // What a run has to have met.
  { what: 'no call without a plan was refused', finds: {}, misses: /^a call refused by plan\.required$/, how: (read) => void (read.calls = read.calls.filter(({ why }) => why !== 'plan.required')) },
  { what: 'there was no plan for most payments', finds: {}, misses: /^plans for the payments/, how: (read) => void (read.run = { ...read.run, leftOut: read.calls.length }) },
  // Over HTTPS: an answer is lost only when the server says so.
  { what: 'over HTTPS, a payment whose answer was lost is said to be done', finds: { 'lost answer taken as known': 1 }, https: true, how: (read) => void Object.assign(story(read, ran('pay')).arrival, { will: 'drop' }) },
  { what: 'over HTTPS, a payment is said to be unknown, and the server had answered', finds: { 'unknown without cause': 1 }, https: true, how: (read) => void Object.assign(read.arrivals.find(({ tool, will }) => tool === 'pay' && will === 'drop')!, { will: 'ok' }) },
  { what: 'over HTTPS, a payment is said to be unknown, and never reached the server', finds: { lost: 1 }, https: true, how: (read) => cut(read, read.arrivals.find(({ tool, will }) => tool === 'pay' && will === 'drop')!) },
  { what: 'over HTTPS, a payment is said never to have reached a server that saw nothing of it', finds: { lost: 1, 'wrong usage': 3 }, https: true, how: neverSent('pay', 30, 'not run', failed('quota.failed_not_sent', 'call.not_sent')) },
];

/** Changes the sink's first file, line by line. */
const SPOILED: readonly (Pick<Case, 'what' | 'may'> & { readonly how: (lines: string[]) => string[] })[] = [
  { what: 'a record in the sink was changed', how: (lines) => lines.map((line, n) => (n === 20 ? line.replace(/"ts":(\d+)/, (_, ts: string) => `"ts":${Number(ts) + 1}`) : line)) },
  { what: "the sink's first record is gone", how: (lines) => lines.slice(1) },
  { what: "the sink's last record is gone", may: 'no final record', how: (lines) => lines.slice(0, -1) },
];

// ── MCPack's own answers ──

const first = (result: { readonly content: readonly unknown[] }): string => (result.content[0] as { text: string }).text;
/** What MCPack may answer, from its own source, and how the load must read it: one it doesn't know would count as a fault. */
const ANSWERS: readonly (readonly [string, Told])[] = [
  [first(genericRefusal('dec_x')), 'refused'], [first(planRequired('dec_x')), 'refused'], [first(clockUnavailable('dec_x')), 'refused'], [first(unavailable('dec_x')), 'unavailable'],
  [QUOTA_TEXTS.uncertain, 'unknown'], [QUOTA_TEXTS.failed, 'failed'], [RUN_FAILED_TEXT, 'failed'], [QUOTA_TEXTS.notKept, 'withheld'], [QUOTA_TEXTS.withheld, 'withheld'], [QUOTA_TEXTS.withheldNoEffects, 'withheld'],
  ...Object.values(NOT_SENT_WORDS).map((words) => [`Not run: ${words}. Nothing was sent.`, 'not run'] as const), [stoppedText('busy.pay'), 'not run'], [STOPPED_RUN_TEXT, 'not run'],
  ...(['completed', 'failed', 'uncertain', 'denied', 'expired', 'refused', 'closed'] as const).map((status) => [first(holdStatusResult(status, 'hold_x', 'dec_x', HOLD_TEXTS.uncertain)), ({ completed: 'withheld', uncertain: 'unknown', denied: 'denied', expired: 'expired' } as Partial<Record<string, Told>>)[status] ?? 'not run'] as const),
];

// ── The self-test ──

const say = (line: string): void => console.log(line);
const usual: BusyOptions = { link: stdioLink, copies: 2, load: { rate: 60, seconds: 6 }, note: 500, compactions: 0, say: () => undefined };
const only = process.argv[2];
const wanted = (what: string): boolean => only === undefined || what.includes(only);
let failures = 0;

/** Says whether a result is what its case must find, and nothing else. */
function check(result: BusyResult, { what, finds, may, misses }: Case): boolean {
  const found = new Map(result.verdict.faults.map(({ name, decisions }) => [name, decisions]));
  const wrong = result.missing.filter((text) => misses?.test(text) !== true).map((text) => `missing: ${text}`);
  if (misses !== undefined && result.missing.length === 0) wrong.push('nothing is said to be missing');
  for (const name of Object.keys(FAULTS) as FaultName[]) {
    const [want, got] = [finds[name] ?? 0, found.get(name)?.length ?? 0];
    if (want !== got && !(name === may && got === 1)) wrong.push(`${name}: found ${got}, planted ${want}`);
    // A fault about one call is found with that call's decision ID, which is how an operator looks it up.
    if (got > 0 && !/usage|chain|memory|journal|excuses/.test(name) && !/nobody sent|unknown tool|a payment twice|a payment again/.test(what) && found.get(name)!.some((id) => id === undefined)) wrong.push(`${name}: no decision ID`);
  }
  say(`${wrong.length === 0 ? 'PASS' : 'FAIL'}  ${what}: ${wrong.length === 0 ? [...Object.keys(finds), ...(misses === undefined ? [] : ['said to be missing'])].join(', ') || 'nothing found' : wrong.join('; ')}`);
  if (wrong.length > 0) for (const line of verdictLines(result, false)) say(line);
  failures += Number(wrong.length > 0);
  return wrong.length === 0;
}

const start = performance.now();
for (const [text, told] of wanted('answers') ? ANSWERS : []) {
  if (read(text, true, 'c0') === told) continue;
  say(`FAIL  answers: "${text}" is read as ${read(text, true, 'c0')}, not as ${told}`);
  failures += 1;
}
if (wanted('answers')) say(`${failures === 0 ? 'PASS' : 'FAIL'}  ${ANSWERS.length} answers of MCPack are read as what they say`);
const clean: Case = { what: 'nothing planted', finds: {} };
if (wanted(clean.what)) {
  const result = await runBusy({ ...usual, ...FILLING, compactions: 1 });
  for (const line of result.table) say(line);
  for (const line of keepOrRemove(result, !check(result, clean))) say(line);
}
for (const https of [false, true]) {
  const changed = CHANGED.filter((one) => (one.https === true) === https && wanted(one.what));
  const spoiled = https ? [] : SPOILED.filter(({ what }) => wanted(what));
  if (changed.length + spoiled.length === 0) continue;
  // Nothing planted here either: over HTTPS, the answers that the server loses on purpose are no fault.
  const honest = await runBusy({ ...usual, ...(https ? { link: httpsLink, load: { rate: 60, seconds: 15 } } : { load: { rate: 60, seconds: 10 } }) });
  if (https) for (const line of honest.table) say(line);
  let right = check(honest, { what: `${https ? 'over HTTPS' : 'over stdio'}, a run to plant faults in`, finds: {} });
  for (const one of changed) right = check(await honest.change(one.how), one) && right;
  const sink = join(honest.folder, 'journal', 'evidence');
  const file = join(sink, readdirSync(sink).filter((name) => name.startsWith('evidence-')).sort()[0]!);
  for (const { how, ...one } of spoiled) {
    copyFileSync(file, join(honest.folder, 'evidence-as-it-was'));
    writeFileSync(file, `${how(readFileSync(file, 'utf8').trimEnd().split('\n')).join('\n')}\n`);
    right = check(await honest.change(() => undefined), { ...one, finds: { 'broken chain': 1 } }) && right;
    copyFileSync(join(honest.folder, 'evidence-as-it-was'), file);
  }
  for (const line of keepOrRemove(honest, !right)) say(line);
}
for (const one of LIVE) {
  if (!wanted(one.what)) continue;
  const result = await runBusy({ ...usual, ...(one.https === true ? { link: httpsLink } : {}), ...(one.load === undefined ? {} : { load: one.load }), ...(one.note === undefined ? {} : { note: one.note }), planted: one.planted });
  for (const line of keepOrRemove(result, !check(result, one))) say(line);
}
say(`${failures === 0 ? 'PASS' : 'FAIL'}: ${failures} of the cases failed, in ${((performance.now() - start) / 1_000).toFixed(0)} s`);
process.exitCode = failures === 0 ? 0 : 1;
