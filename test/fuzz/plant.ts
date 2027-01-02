/**
 * The fuzzers' self-test (22-4): puts one fault at a time into a copy of `src/` and runs the pull-request campaign of the
 * target that looks at that file. Each fault must be found, by the rule it breaks. A fuzzer that went blind, or a copy
 * that doesn't start, fails here.
 *
 * Its output goes to a public log, so it prints neither input nor seed nor case: a real fault in `src/` could stop a
 * planted run. For the rest, make the fault by hand at home and run `npm run fuzz`.
 *
 *   npm run fuzz:self-test            every fault, seed 1
 *   npm run fuzz:self-test -- depth   the faults whose name holds a word
 */
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

interface Fault {
  readonly name: string;
  readonly file: string;
  /** The code taken out, which must be there exactly once, and what is put in. */
  readonly from: string;
  readonly to: string;
  /** The rules it breaks: the finding must name one. */
  readonly found: RegExp;
}

/** The model and `src/` disagree on one message. */
const MODEL = /the answer is the signed one|gets its one signed answer|messages delivered are the ones|nothing else ran/;
/** The same for the approver API. */
const ALLOWED = /(every answer|a page) is one the rules allow/;
/** The same, or a call ran for somebody else. */
const MODEL_OR_CALLER = new RegExp(`${MODEL.source}|runs for its own caller`);
/** The connection is let go of while the client still sends. */
const RESET = /taken, not reset/;
/** The same for the whole gate: on the answer to a call or a plan, or on the run of an approved call. */
const JUDGED = /every answer is one the rules allow|an approved call runs once/;
const FAULTS: readonly Fault[] = [
  { name: 'depth: one level too many passes', file: 'transport/raw-scan', from: 'open.length >= maxDepth', to: 'open.length > maxDepth', found: MODEL },
  { name: 'names: the first 16 are forgotten when an object grows', file: 'transport/raw-scan', from: 'for (let k = base; k < spans.length; k += 2) set.add(', to: 'for (let k = base; k < base; k += 2) set.add(', found: MODEL },
  { name: 'names: an escaped forbidden name passes', file: 'transport/raw-scan', from: 'if (FORBIDDEN_KEYS.has(key))', to: 'if (!escaped && FORBIDDEN_KEYS.has(key))', found: MODEL },
  { name: 'id: 16 digits are repeated', file: 'transport/id-echo', from: 'MAX_NUMBER_ID_DIGITS = 15', to: 'MAX_NUMBER_ID_DIGITS = 16', found: MODEL },
  { name: 'id: a response gets its id back', file: 'transport/id-echo', from: 'if (kind === RESPONSE) return null;', to: '', found: MODEL },
  { name: 'text: broken UTF-8 is repaired', file: 'transport/ingress', from: 'fatal: true', to: 'fatal: false', found: MODEL },
  { name: 'body: a chunked body may be one byte over', file: 'transport/ingress', from: 'if (needed > maxBytes) {', to: 'if (needed > maxBytes + 1) {', found: MODEL },
  { name: 'record: anything is taken for a decision ID', file: 'transport/ingress', from: "typeof value === 'string' && DECISION_ID.test(value)", to: "typeof value === 'string'", found: MODEL },
  { name: 'line: a growing buffer loses what it held', file: 'transport/stdio', from: 'this.line.copy(grown, 0, 0, this.size);', to: '', found: MODEL },
  { name: 'hook: a truthy answer passes on stdio', file: 'transport/stdio', from: "this.scan(raw, 'stdio').ok === true", to: "this.scan(raw, 'stdio').ok", found: MODEL },
  { name: 'token: the tool is told the token', file: 'transport/http-edge', from: 'delete headers.authorization;', to: '', found: /holds a secret/ },
  { name: 'closing: one request after the last answer is served', file: 'transport/linger', from: 'if (later === undefined) return false;', to: 'if (later === undefined || later === 0) return false;', found: /signs in once|nothing is answered|nothing else ran/ },
  { name: 'continue: a body is asked for before sign-in', file: 'transport/http-edge', from: 'const target = req.url;', to: 'const target = req.url; if (awaitingContinue.has(req)) res.writeContinue();', found: /asked for a body/ },
  { name: 'caller: a connection keeps its first caller', file: 'transport/http-edge', from: 'const auth = await authenticateCaller(req.headers.authorization);', to: 'let auth = await authenticateCaller(req.headers.authorization); if (auth !== undefined) { const kept = req.socket as unknown as { first?: AuthInfo }; auth = kept.first ??= auth; }', found: MODEL_OR_CALLER },
  { name: 'host: a proxy header wins', file: 'transport/http-edge', from: 'host: req.headers.host,', to: "host: (req.headers['x-forwarded-host'] as string | undefined) ?? req.headers.host,", found: MODEL },
  { name: 'host: the first of a list is taken', file: 'transport/http-edge', from: 'host: req.headers.host,', to: "host: req.headers.host?.split(',')[0],", found: MODEL },
  { name: 'origin: the first of two lines is taken', file: 'transport/http-edge', from: 'origin: req.headers.origin,', to: "origin: req.headers.origin?.split(', ')[0],", found: MODEL },
  { name: 'caller: the last of repeated Authorization lines counts', file: 'transport/http-edge', from: 'const auth = await authenticateCaller(req.headers.authorization);', to: 'const auth = await authenticateCaller(req.headersDistinct.authorization?.at(-1));', found: MODEL_OR_CALLER },
  { name: 'closing: a 401 lets go of the connection', file: 'transport/http-edge', from: "if (answer.headers.connection === 'close') lingerOnClose(req.socket);", to: "if (answer.headers.connection === 'close' && answer !== CHALLENGE) lingerOnClose(req.socket);", found: RESET },
  { name: 'closing: a 413 in mid-read lets go of the connection', file: 'transport/http-edge', from: 'lingerOnClose(req.socket);\n  writeAnswer(res, TOO_LARGE);', to: 'writeAnswer(res, TOO_LARGE);', found: RESET },
  { name: 'text: a second low surrogate passes', file: 'transport/raw-scan', from: 'unit <= 0xdbff && bytes', to: 'bytes', found: MODEL },
  { name: 'origin: the fetch face does not look', file: 'transport/http-edge', from: "origin: request.headers.get('origin'),", to: 'origin: undefined,', found: MODEL },
  { name: "tenant: another tenant's hold is shown", file: 'approvals/rule-ar', from: 'actor.tenant !== input.tenant)', to: 'false)', found: ALLOWED },
  { name: "self: a caller's own approval counts", file: 'approvals/rule-ar', from: "self: input.decision === 'approve',", to: 'self: false,', found: ALLOWED },
  { name: 'self: one person approves through a second client', file: 'approvals/rule-ar', from: "if (approver.person === caller.person) return 'self';", to: '', found: ALLOWED },
  { name: "self: a hop of the caller's approves", file: 'approvals/rule-ar', from: 'some((key) => pairs.has(key))', to: 'some((key) => key === approver.subject)', found: ALLOWED },
  { name: 'twice: a decided hold is decided again', file: 'approvals/rule-ar', from: "hold.status !== 'pending' || ", to: '', found: ALLOWED },
  { name: 'expiry: an approval counts at the last instant', file: 'approvals/rule-ar', from: 'input.now >= hold.expiresAt', to: 'input.now > hold.expiresAt', found: ALLOWED },
  { name: 'cursor: every page is the first', file: 'approver/routes', from: '...(cursor === undefined ? {} : { cursor }), ', to: '', found: /the pages of a list end|no hold is on two pages/ },
  { name: "cursor: a dead letters' page skips to the end", file: 'approver/routes', from: 'queue.deadLetters(principal, page)', to: "queue.deadLetters(principal, page.cursor === undefined ? page : { cursor: '~' })", found: /a hold that was there all along/ },
  { name: 'closing: a closed gate answers 409', file: 'approver/routes', from: 'journalUnavailable: jsonAnswer(503,', to: 'journalUnavailable: jsonAnswer(409,', found: ALLOWED },
  { name: 'path: an ID is percent-decoded', file: 'approver/routes', from: 'const holdId = parts[3]!;', to: 'const holdId = decodeURIComponent(parts[3]!).trim();', found: ALLOWED },
  { name: 'twice: a decision is made two times', file: 'approver/listener', from: '// 6. The route.', to: "if (match.route.name === 'decision') await runRoute(input.queue, principal, match.route, body);", found: /recorded once|leaves the record|is one the rules allow/ },
  { name: 'evidence: a refused attempt is recorded as allowed', file: 'approvals/queue', from: "ctx.decisionId, ctx.now, 'deny', [rule], approval);", to: "ctx.decisionId, ctx.now, 'allow', [rule], approval);", found: /leaves the record/ },
  { name: 'cookie: a token in a cookie signs in', file: 'approver/listener', from: 'await authenticate(req.headers.authorization)', to: "await authenticate(req.headers.authorization ?? req.headers.cookie?.replace(/^token=/, 'Bearer '))", found: ALLOWED },
  { name: 'browser: an Origin passes on the socket', file: 'approver/listener', from: '} else if (req.headers.origin !== undefined) {', to: '} else if (false) {', found: ALLOWED },
  { name: 'cap: one call past a rolling cap runs', file: 'pipeline/rolling', from: 'sum.calls + 1 > cap.calls', to: 'sum.calls > cap.calls', found: JUDGED },
  { name: 'cap: a use stops counting before its window ends', file: 'pipeline/rolling', from: 'start + bucketWidth(windowSeconds) > now', to: 'start > now', found: JUDGED },
  { name: 'threshold: what a target had before is not counted', file: 'engine/rule-engine', from: 'measure + used > threshold', to: 'measure > threshold', found: JUDGED },
  { name: "plan: another person's handle is good", file: 'plans/plan-store', from: 'record === undefined || !samePrincipal(principalRing(), query.principal, record.principalKey)', to: 'record === undefined', found: JUDGED },
  { name: 'plan: one of several targets is enough', file: 'plans/plan-store', from: '!target.keys.every((k) => named.includes(k))', to: 'false', found: JUDGED },
  { name: 'plan: an expired one is good', file: 'plans/plan-store', from: "if (closed || query.now >= record.expiresAt) return { ok: false, hint: 'expired', rule: 'plan.expired' };", to: '', found: JUDGED },
  { name: 'secret: a cap answers like a limit the agent asked for', file: 'plans/plan-store', from: "rule: 'plan.over_cap_limit', generic: true", to: "rule: 'plan.over_cap_limit', generic: false", found: JUDGED },
  { name: 'hidden: a search names tools of other roles', file: 'core', from: 'return scoreAndRank(query, visible, Infinity).slice(0, limit);', to: 'return scoreAndRank(query, this.index, Infinity).slice(0, limit);', found: /holds nothing hidden|only the tools of the role/ },
  { name: 'record: an unknown tool leaves none', file: 'gate', from: "await recordDenied({ principal: caller, role, decisionId, tool: name, known: false, rulesFired: ['tool.unknown'] });", to: '', found: /leaves the record/ },
  { name: 'call_tool: an unknown argument is left out', file: 'gate', from: 'let innerArgs = inner.arguments;', to: 'let { extra: _, ...innerArgs } = inner.arguments;', found: JUDGED },
  { name: 'arguments: changed after the decision', file: 'pipeline/stages', from: 'config.dispatch(call, signal)', to: "config.dispatch({ ...call, canonicalArgs: call.canonicalArgs.replace('inv-7\"', 'inv-8\"') }, signal)", found: JUDGED },
  { name: 'twice: the tool gets a call two times', file: 'pipeline/stages', from: 'config.dispatch(call, signal)', to: 'config.dispatch(call, signal).then(() => config.dispatch(call, signal))', found: /recorded once when it ends|no answer tells of/ },
  { name: 'arguments: an unsafe integer passes', file: 'canonical', from: "if (Number.isInteger(value) && !Number.isSafeInteger(value)) throw new Refusal('unsafe_integer');", to: '', found: /every answer is one the rules allow|leaves the record/ },
  { name: 'holds: another client of the person gets the result', file: 'holds/check-back', from: '!callers.has(record.principalKey) || ', to: '', found: JUDGED },
  { name: 'holds: one approved for other rules runs', file: 'approvals/run', from: "if (!sameHold(record, runs, rule)) return final('rules_changed', 'rules.other_hold');", to: '', found: /approved call runs once/ },
  { name: 'holds: an approved one runs past a cap', file: 'approvals/run', from: 'if (!read.ok || !read.capsHaveRoom) {', to: 'if (!read.ok) {', found: /approved call runs once/ },
  { name: 'holds: one waits a minute only', file: 'holds/admit', from: 'DEFAULT_HOLD_TTL_MS = 24 * 3600 * 1000', to: 'DEFAULT_HOLD_TTL_MS = 60 * 1000', found: JUDGED },
  { name: 'holds: one ends a second after it is made', file: 'holds/admit', from: ': Math.min(now + ttl, planExpiresAt);', to: ': Math.min(now + 1000, planExpiresAt);', found: JUDGED },
  { name: 'holds: the same call under another plan gets the same hold', file: 'holds/hold-store', from: 'JSON.stringify([quotaKey, planId, contentHash])', to: 'JSON.stringify([quotaKey, contentHash])', found: JUDGED },
  { name: 'holds: a result is told for ever', file: 'holds/check-back', from: '(record.resultUntil !== undefined && now >= record.resultUntil)', to: 'false', found: JUDGED },
  { name: 'holds: a check-back ignores its arguments', file: 'holds/check-back', from: '!matchesContentHash(holds.contentKey(), input.tool, input.canonicalArgs, record.contentHash)', to: 'false', found: JUDGED },
  { name: 'holds: a plan hold counts only until its plan ends', file: 'plans/admission', from: 'const until = Math.max(plan.expiresAt, now + PLAN_HOLD_MIN_COUNT_MS);', to: 'const until = plan.expiresAt;', found: JUDGED },
  { name: 'holds: one that needs no hold any more is refused', file: 'approvals/run', from: "if (!sameHold(record, runs, rule)) return final(", to: "if (!sameHold(record, runs, rule) || runs.every((r) => r.decision.outcome !== 'hold')) return final(", found: /approved call runs once/ },
  { name: 'record: an approved run starts without its approval', file: 'approvals/run', from: 'evidence: input.parts.evidence,', to: 'evidence: [],', found: /leaves its records and no other/ },
  { name: 'record: a run ends twice', file: 'pipeline/reserve', from: '[record(got.value, next)]), ...(added?.evidence ?? [])];', to: '[record(got.value, next)]), ...(added?.evidence ?? []), ...(added?.evidence ?? [])];', found: /leaves its records and no other/ },
  { name: 'holds: one more may wait than the limit', file: 'holds/admit', from: 'holds.length + 1 > limits.pendingHolds', to: 'holds.length > limits.pendingHolds', found: JUDGED },
];

const root = fileURLToPath(new URL('../../', import.meta.url));
const wanted = FAULTS.filter(({ name }) => name.includes(process.argv[2] ?? ''));
if (wanted.length === 0) throw new Error(`no fault has "${process.argv[2]}" in its name`);
const copy = mkdtempSync(join(tmpdir(), 'mcpack-fuzz-'));
let blind = 0;
try {
  for (const path of ['src', 'test/fuzz', 'test/support', 'package.json', 'tsconfig.json']) cpSync(join(root, path), join(copy, path), { recursive: true });
  // Without the saved cases: the new ones alone must find each fault.
  rmSync(join(copy, 'test/fuzz/saved'), { recursive: true });
  mkdirSync(join(copy, 'test/fuzz/saved'));
  symlinkSync(join(root, 'node_modules'), join(copy, 'node_modules'));
  for (const { name, file, from, to, found } of wanted) {
    const path = join(copy, 'src', `${file}.ts`);
    const text = readFileSync(path, 'utf8');
    if (text.split(from).length !== 2) throw new Error(`"${from}" is not in src/${file}.ts exactly once: bring the fault "${name}" up to date`);
    writeFileSync(path, text.replace(from, () => to));
    const target = file.startsWith('transport/') ? 'raw' : /^approver\/|rule-ar$|queue$/.test(file) ? 'approver' : 'gate';
    const { status, stderr } = spawnSync(process.execPath, ['--import', 'tsx', 'test/fuzz/run.ts', '--target', target, '--quiet'], { cwd: copy, encoding: 'utf8', maxBuffer: 1 << 28 });
    writeFileSync(path, text);
    const ok = status === 1 && found.test(/^rule: (.*)$/m.exec(stderr)?.[1] ?? '');
    if (!ok) blind += 1;
    const why = ok ? '' : `: exit ${status}${/^FINDING /m.test(stderr) ? ', the run stopped on something else' : ''}`;
    process.stdout.write(`${ok ? 'found ' : 'MISSED'} src/${file}.ts, ${name}${why}\n`);
  }
} finally {
  rmSync(copy, { recursive: true, force: true });
}
if (blind > 0) process.exitCode = 1;
