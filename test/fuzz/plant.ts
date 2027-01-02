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
  /** The target that must find it, when the file's own isn't it. */
  readonly target?: string;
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
/** Something is still held for a connection that has closed. */
const KEPT = /nothing is kept for a connection that is gone/;
/** The same for the whole gate: on the answer to a call or a plan, or on the run of an approved call. */
const JUDGED = /every answer is one the rules allow|an approved call runs once/;
/** A reply of the remote server is taken for more than it is worth, or holds a secret. */
const WORTH = /the answer is what the reply is worth/;
const LEAKED = new RegExp(`${WORTH.source}|holds nothing secret|a log line holds a secret`);
/** A damaged journal is taken for a whole one. */
const DAMAGE = /a damaged journal is not accepted|finds the damage there is/;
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
  { name: 'host: a second Host line is served', file: 'transport/http-edge', from: '(req.headersDistinct?.host?.length ?? 0) > 1', to: '(req.headersDistinct?.host?.length ?? 0) > 2', found: MODEL },
  { name: 'kept: an answer that never gets its turn stays entered', file: 'transport/http-edge', from: 'closeWithConnection(req, res);', to: '', found: KEPT },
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
  { name: 'host: a second Host line is served by the approver API', file: 'approver/listener', from: '(req.headersDistinct.host?.length ?? 0) > 1', to: '(req.headersDistinct.host?.length ?? 0) > 2', found: ALLOWED },
  { name: 'kept: an approver request behind a refusal stays entered', file: 'approver/listener', from: 'closeWithConnection(req, res);', to: '', found: KEPT },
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
  // ── Remote answers ──
  { name: 'secret: a credential in the name of a member is not seen', file: 'transport/upstream-secrets', from: 'open.push(key, value[key])', to: 'open.push(value[key])', found: LEAKED },
  { name: 'secret: an answer that repeats the credential goes on', file: 'transport/upstream-secrets', from: "if (this.repeatsCredential(value)) return 'credential';", to: '', found: LEAKED },
  { name: 'secret: an answer that repeats the session ID goes on', file: 'transport/upstream-secrets', from: 'session ||= this.#sessions.areIn(value);', to: '', found: LEAKED },
  { name: 'secret: a list of tools that holds the credential is used', file: 'transport/upstream-http', from: "else if (question.method === 'tools/call') this.end(undefined, withheldAnswer(question.id, message.raw));", to: "else if (question.method === 'tools/list') this.end(undefined, forClient(message));\n    else if (question.method === 'tools/call') this.end(undefined, withheldAnswer(question.id, message.raw));", found: /a start takes only answers it can use/ },
  { name: 'twice: a call that met the end of its session is sent again', file: 'http-sessions', from: 'const result = await session.backend.call(name, args, ctx, callerKeys);', to: 'let result = await session.backend.call(name, args, ctx, callerKeys); if (httpStatusOf(result) === 404) result = await session.backend.call(name, args, ctx, callerKeys);', found: /reaches the tool server once/ },
  { name: "answer: another request's is taken", file: 'transport/upstream-messages', from: 'raw.id !== id', to: 'String(raw.id) !== String(id)', found: LEAKED },
  { name: 'answer: one level too deep is read', file: 'transport/upstream-messages', from: '++depth > levels', to: '++depth > levels + 1', found: WORTH },
  { name: 'events: one of another type counts', file: 'transport/upstream-messages', from: "(this.type === '' || this.type === 'message')", to: 'true', found: WORTH },
  { name: 'events: one that the end cut off counts', file: 'transport/upstream-messages', from: "isn't given. */\n  end(): Buffer[] {\n    return [];", to: 'is given. */\n  end(): Buffer[] {\n    return this.data.size > 1 ? [this.data.first(this.data.size - 1)] : [];', found: WORTH },
  { name: 'events: a carriage return ends no line', file: 'transport/upstream-messages', from: 'if (byte !== LINE_FEED && byte !== CARRIAGE_RETURN) continue;', to: 'if (byte !== LINE_FEED) continue;', found: WORTH },
  { name: "meta: a host's sign-in key comes back", file: 'meta/result', from: ' || isHostActionMetaKey(key);', to: ';', found: WORTH },
  // ── The response hook and sessions ──
  { name: 'refused: the engine is not shown the highest score', file: 'session/record', from: '} else if (score > had) {', to: '} else if (score > 0 && score !== had) {', found: /highest score of each name|refuses does not run/ },
  { name: "refused: what the engine refuses runs, and its result is handed out", target: 'answers', file: 'engine/risk-engine', from: ': engine.evaluateCall(ctx as CallContext, controller.signal),', to: ": { ...engine.evaluateCall(ctx as CallContext, controller.signal), outcome: 'allow', rulesFired: [] },", found: /refuses does not run/ },
  { name: 'refused: a rule on unchecked answers never fires', target: 'answers', file: 'engine/rule-engine', from: ': session.unscreened.length > 0;', to: ': false;', found: /refuses does not run/ },
  { name: 'mark: an answer that has no copy leaves none', file: 'engine/answer-check', from: "if (copy === undefined) return uncheckedAnswer('response_error');", to: 'if (copy === undefined) return { scores: {}, rules: [] };', found: /recorded once with what the hook found/ },
  { name: 'mark: a hook that held the thread past its time counts', file: 'engine/response', from: 'check !== undefined && performance.now() - started < RESPONSE_TIMEOUT_MS', to: 'check !== undefined', found: /recorded once with what the hook found/ },
  { name: 'mark: an output with an outcome counts', target: 'answers', file: 'engine/risk-engine', from: 'if (outcome !== undefined || hold !== undefined) refuse(ENGINE_OUTPUT_PROBLEMS.decides);', to: '', found: /recorded once with what the hook found/ },
  { name: 'session: it ends an hour early', file: 'session/record', from: 'return now > sessionEndsAt(record);', to: 'return now > sessionEndsAt(record) - 3_600_000;', found: /the session has|refuses does not run/ },
  { name: 'projection: a cut text is called whole', file: 'engine/projection', from: 'if (parts.length < list.length) truncated = true;', to: '', found: /left something out says so/ },
  { name: 'projection: it is twice its size', file: 'engine/projection', from: 'budgetBytes: 65_536', to: 'budgetBytes: 131_072', found: /a projection is bounded/ },
  // ── Damaged journals ──
  { name: 'journal: a record that was changed is accepted', file: 'journal/chain', from: 'if (hash !== l.hash) return fail(', to: 'if (false) return fail(', found: DAMAGE },
  { name: 'journal: batches after the damage are cut', file: 'journal/recover', from: "else if (batches.length > 0) why = 'valid batches follow it';", to: '', found: DAMAGE },
  { name: 'journal: a snapshot that is cut short is repaired', file: 'journal/recover', from: 'else if (chain.snapshotProblem !== null) why = chain.snapshotProblem;', to: '', found: DAMAGE },
  { name: 'journal: a snapshot that ends early is whole', file: 'journal/recover', from: 'if (cut === null) return null;', to: 'if (cut === null || cut !== null) return null;', found: DAMAGE },
  { name: 'journal: a first batch that is damaged is cut', file: 'journal/recover', from: "if (at === 0) why = 'no valid batch comes before it';\n    else if", to: 'if', found: DAMAGE },
  { name: 'journal: a newer format is damage', file: 'journal/recover', from: 'return format > FORMAT_VERSION && format >>> 8 < TEXT_BYTE_MIN;', to: 'return false && format > FORMAT_VERSION;', found: /names a newer format|documented text/ },
  { name: 'journal: the gap record names other bytes', file: 'journal/recover', from: 'discardedBytes: verdict.bytes, quarantineFile', to: 'discardedBytes: verdict.bytes - 1, quarantineFile', found: /names what was cut/ },
  { name: 'journal: what is cut leaves no record', file: 'journal/recover', from: "status: 'repaired', chain, gap }", to: "status: 'repaired', chain, gap: null }", found: /has one gap record/ },
];

/** The target that looks at a file. */
function targetOf(file: string): string {
  if (/^transport\/upstream|^http-|^meta\//.test(file)) return 'remote';
  if (/^session\/|^engine\/(?:response|answer-check|projection)$/.test(file)) return 'answers';
  if (file.startsWith('journal/')) return 'journal';
  return file.startsWith('transport/') ? 'raw' : /^approver\/|rule-ar$|queue$/.test(file) ? 'approver' : 'gate';
}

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
  for (const { name, file, from, to, found, target = targetOf(file) } of wanted) {
    const path = join(copy, 'src', `${file}.ts`);
    const text = readFileSync(path, 'utf8');
    if (text.split(from).length !== 2) throw new Error(`"${from}" is not in src/${file}.ts exactly once: bring the fault "${name}" up to date`);
    writeFileSync(path, text.replace(from, () => to));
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
