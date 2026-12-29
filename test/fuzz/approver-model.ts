/**
 * What the approver API must answer (22-4, target B), written from docs/approvals.md, docs/contracts.md §6 and §7, and
 * ADR-003 §5.2 (rule AR) and §5.10 (dead letters), not from `src/`. The state is a list of holds; {@link expected}
 * gives every answer the text allows to one request, each with the state after it.
 *
 * Where several refusals apply and the text names no order, any of them is accepted. What isn't loose: a hold this
 * principal may not see is `not_found`, a decision with a reason against it changes nothing, and a hold is decided once.
 */
import { isDeepStrictEqual } from 'node:util';
import { plainJson } from './model.js';
import { HOSTS, ORIGINS, TYPES } from './raw.js';

/** Someone with a token: the caller of a held call, or an approver. Every field is what the token says. */
export interface Who extends Readonly<Record<'issuer' | 'tenant' | 'subject' | 'person' | 'client' | 'role', string>> {
  /** The delegation chain; a hop may leave its issuer out. */
  readonly hops: readonly { readonly issuer?: string; readonly subject: string }[];
}

type RunEnd = 'completed' | 'uncertain' | 'settled';
export interface Hold {
  readonly id: string;
  readonly kind: 'call' | 'plan';
  readonly tool: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly caller: Who;
  /** The roles that may decide it: any one of them for a call, every one for a plan. */
  readonly roles: readonly string[];
  readonly digest: string;
  readonly expiresAt: number;
  /** How its runs end, first to last; the last one goes on for any later run. */
  readonly ends: readonly ('completed' | 'uncertain')[];
  readonly status: string;
  readonly refusal?: string;
  /** Unknown to everyone from then on. */
  readonly goneAt: number;
  readonly decisions: readonly { readonly who: Who; readonly decision: string }[];
  readonly runs: readonly RunEnd[];
  /** The runs' execution IDs, as the tool was told them; a run of this very moment has none yet. */
  readonly executions: readonly string[];
  readonly actions: readonly { readonly who: Who; readonly action: string; readonly at: number; readonly run?: number }[];
  /** A run started at this very moment: whoever looks may see it still going. */
  readonly running: boolean;
}
export interface State {
  readonly holds: readonly Hold[];
  readonly now: number;
  /** `late`: the system clock is behind the gate's. `closing`: the copy is shutting down. */
  readonly gate: 'open' | 'late' | 'closing';
  /** What `config.callerStatus` says of every caller. */
  readonly callers: 'active' | 'inactive' | 'unknown';
  /** Evidence records of decisions and actions, refused ones included. */
  readonly records: number;
}

export interface Request extends Readonly<Record<'via' | 'method' | 'target' | 'host' | 'origin' | 'type', string>> {
  readonly body: Buffer;
  /** Not all of it came. */
  readonly short: boolean;
  /** Whom the token names, when it is good for this API. */
  readonly who: Who | undefined;
}
export interface Outcome {
  readonly status: number;
  /** The JSON of the answer, or a test of it. */
  readonly body: unknown;
  readonly after: State;
}

const DAY = 24 * 3600 * 1000;
/** The size limit of every listener here: an attestation of 4 KiB fits. */
export const LIMIT = 6_000;
const NAMESPACES: Readonly<Record<string, string>> = { 'https://one.test.invalid': 'a', 'https://two.test.invalid': 'b', 'https://three.test.invalid': 'a' };
export const ISSUERS = Object.keys(NAMESPACES);
const STATUSES = ['pending', 'approved', 'executing', 'completed', 'failed', 'uncertain', 'not_done', 'refused', 'denied', 'expired', 'closed'];

// ─── Rule AR ───────────────────────────────────────────────────────────────────

const sameTenant = (a: Who, b: Who): boolean => a.tenant === b.tenant && NAMESPACES[a.issuer] === NAMESPACES[b.issuer];
const samePerson = (a: Who, b: Who): boolean => a.issuer === b.issuer && a.person === b.person;
const sameActor = (a: Who, b: Who): boolean => samePerson(a, b) && a.role === b.role;

/** Rule 4: one person, one issuer and subject (a hop without an issuer takes its token's), one client, or no way to tell. */
function overlap(a: Who, b: Who): boolean {
  const members = (w: Who): string[] => [w, ...w.hops].map((m) => `${m.issuer ?? w.issuer} ${m.subject}`);
  const unsure = (x: Who, y: Who): boolean => x.hops.some((hop) => hop.issuer === undefined && [y, ...y.hops].some((m) => m.subject === hop.subject));
  if (samePerson(a, b) || a.client === b.client || members(a).some((m) => members(b).includes(m))) return true;
  return a.issuer !== b.issuer && (unsure(a, b) || unsure(b, a));
}

const known = (s: State, hold: Hold | undefined): hold is Hold => hold !== undefined && s.now < hold.goneAt;
export const mayDecide = (s: State, who: Who, hold: Hold | undefined): hold is Hold => known(s, hold) && sameTenant(who, hold.caller) && hold.roles.includes(who.role);
/** Whether it is or was a dead letter this operator may act on. Only `pay` names dead-letter roles; nobody may act on another tool's. */
export const mayOperate = (s: State, who: Who, hold: Hold | undefined): hold is Hold =>
  known(s, hold) && hold.tool === 'pay' && (hold.runs[0] === 'uncertain' || hold.runs[0] === 'settled') && sameTenant(who, hold.caller) && ['ops', 'ops-lead'].includes(who.role);

// ─── Views ─────────────────────────────────────────────────────────────────────

type Json = Readonly<Record<string, unknown>>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const statusesOf = (hold: Hold): string[] => [hold.status, ...(hold.running ? ['executing'] : [])];
const requester = (w: Who): Json => ({ kind: 'verified', issuer: w.issuer, subject: w.subject, clientId: w.client, delegation: w.hops });

/** Whether `view` shows this hold as it is: the request and who asked only while it waits, and nothing that isn't in the docs' table. */
function isHoldView(view: unknown, hold: Hold, who: Who): boolean {
  if (!isObject(view)) return false;
  const { plan, agentStatement, statement, requesterSalt, requestSalt, requestDisplay, ...shown } = view;
  const last = hold.decisions.at(-1);
  const waits = view.status === 'pending';
  const { at, ...decided } = (shown.decided ?? {}) as Json;
  const want = {
    holdId: hold.id, kind: hold.kind, tool: hold.tool, statementDigest: hold.digest, selfApproval: overlap(who, hold.caller),
    status: view.status,
    ...(waits ? { requester: requester(hold.caller) } : {}),
    ...(waits && hold.kind === 'call' ? { request: { tool: hold.tool, args: hold.args } } : {}),
    ...(last === undefined ? {} : { decided: { decision: last.decision, approverRole: last.who.role } }),
    ...(hold.refusal === undefined ? {} : { refusal: hold.refusal }),
  };
  return (
    statusesOf(hold).includes(String(view.status)) && isDeepStrictEqual({ ...shown, ...(shown.decided === undefined ? {} : { decided }) }, want) &&
    waits === (requesterSalt !== undefined) && (waits && hold.kind === 'call') === (requestSalt !== undefined && requestDisplay !== undefined) &&
    (!waits || (isObject(statement) && statement.holdId === hold.id && statement.expiresAt === hold.expiresAt)) &&
    (hold.kind === 'plan' || (plan === null && agentStatement === undefined)) && (last === undefined || typeof at === 'number')
  );
}

function isDeadLetterView(view: unknown, hold: Hold): boolean {
  if (!isObject(view)) return false;
  const kept = view.request !== undefined;
  const runs = (view.executions as Json[]).map(({ id, outcome }) => ({ id, end: String(outcome).startsWith('settled') ? 'settled' : outcome }));
  return (
    view.holdId === hold.id && view.tool === hold.tool && view.statementDigest === hold.digest && statusesOf(hold).includes(String(view.status)) &&
    // The request, the caller and the key stay while it is a dead letter or runs again, and go with the last settlement.
    kept === ['uncertain', 'executing'].includes(String(view.status)) && kept === (view.idempotencyKey !== undefined) &&
    (!kept || isDeepStrictEqual([view.request, view.caller], [{ tool: hold.tool, args: hold.args }, requester(hold.caller)])) &&
    (hold.running || isDeepStrictEqual(runs, hold.runs.map((end, n) => ({ id: hold.executions[n], end }))))
  );
}

/** A list's rows and the hold each one is. */
const rowsOf = (route: string, value: unknown): Json[] => ((value as Json)[route === 'holds' ? 'holds' : 'items'] ?? []) as Json[];
/** The holds a list must show, and may, to this principal. */
export function listed(s: State, route: string, who: Who, status?: string): { must: Hold[]; may: Hold[] } {
  const visible = s.holds.filter((hold) => (route === 'holds' ? mayDecide(s, who, hold) : mayOperate(s, who, hold)));
  const wanted = route === 'holds' ? status : 'uncertain';
  const may = visible.filter((hold) => wanted === undefined || statusesOf(hold).includes(wanted));
  return { must: may.filter((hold) => wanted === undefined || !hold.running), may };
}
function isPage(s: State, route: string, who: Who, value: unknown, page: { status?: string; limit: number; whole: boolean }): boolean {
  if (!isObject(value)) return false;
  const rows = rowsOf(route, value);
  const { must, may } = listed(s, route, who, page.status);
  const shown = rows.map((row) => may.find((hold) => hold.id === row.holdId));
  return (
    Object.keys(value).every((key) => ['holds', 'items', 'next'].includes(key)) && new Set(shown).size === rows.length && rows.length <= page.limit &&
    shown.every((hold, n) => hold !== undefined && (route === 'holds' ? isHoldView(rows[n], hold, who) : isDeadLetterView(rows[n], hold))) &&
    // From the start, all are there or a next page is promised.
    (!page.whole || value.next !== undefined || must.every((hold) => shown.includes(hold)))
  );
}

// ─── Decisions and actions ─────────────────────────────────────────────────────

const change = (s: State, hold: Hold, to: Partial<Hold>): State => ({ ...s, records: s.records + 1, holds: s.holds.map((h) => (h === hold ? { ...h, ...to } : h)) });
const ended = (s: State, hold: Hold): Partial<Hold> => ({ goneAt: Math.max(s.now, hold.expiresAt) + DAY });
const refused = (s: State, status: number, reason: string, after = { ...s, records: s.records + 1 }): Outcome => ({ status, body: { ok: false, reason }, after });
const error = (s: State, status: number, text: string): Outcome => ({ status, body: { error: text }, after: s });
/** The listener's own refusals: the docs name the status, and say that the body is `{"error":"…"}`. */
const other = (s: State, status: number): Outcome => ({ status, body: (value: unknown) => isObject(value) && /^[a-z_]+$/.test(String(value.error)) && Object.keys(value).length === 1, after: s });

function attestation(s: State, value: unknown): Outcome[] {
  if (value === undefined || (typeof value === 'string' && /^[\w-]{1,4096}$/.test(value))) return [];
  return [typeof value === 'string' && /^[\w-]+$/.test(value) ? refused(s, 413, 'attestation_too_large') : refused(s, 400, 'attestation_invalid')];
}

/** The run that an approval or a re-dispatch starts, unless the caller-status hook stands against it. */
function run(s: State, hold: Hold, to: Partial<Hold>, inactive: Outcome): Outcome {
  if (s.callers === 'unknown') return refused(s, 503, 'caller_check_unavailable');
  if (s.callers === 'inactive') return inactive;
  const end = hold.ends[Math.min(hold.runs.length, hold.ends.length - 1)]!;
  const after = change(s, hold, { ...to, status: end, runs: [...hold.runs, end], running: true, ...(end === 'completed' ? ended(s, hold) : {}) });
  return { status: 200, body: (value: unknown) => isObject(value) && isDeepStrictEqual({ ...value, newExecutionId: undefined }, { ok: true, status: 'executing', newExecutionId: undefined }), after };
}

function decide(s: State, hold: Hold | undefined, who: Who, body: Json): Outcome[] {
  const wellFormed = Object.keys(body).every((key) => ['decision', 'statementDigest', 'attestation'].includes(key)) && ['approve', 'deny'].includes(body.decision as string);
  // A closing copy, or a late clock, answers before the hold is read, so the same for every hold.
  if (s.gate === 'closing') return [error(s, 503, 'journal_unavailable'), ...(wellFormed ? [] : [error(s, 400, 'invalid_request')])];
  if (!wellFormed) return [error(s, 400, 'invalid_request')];
  if (s.gate === 'late') return [refused(s, 503, 'clock_unavailable')];
  const decision = body.decision as 'approve' | 'deny';
  const against = typeof body.statementDigest === 'string' ? [] : [error(s, 400, 'invalid_request')];
  if (!mayDecide(s, who, hold)) return [...against, refused(s, 404, 'not_found')];
  against.push(...attestation(s, body.attestation));
  if (decision === 'approve' && overlap(who, hold.caller)) against.push(refused(s, 403, 'self_approval'));
  if (hold.decisions.some((d) => d.decision === decision && sameActor(d.who, who))) {
    // The same decision again: where the hold stands now, and no second record.
    against.push(...statusesOf(hold).map((status) => ({ status: 200, body: { ok: true, status, ...(hold.refusal === undefined ? {} : { refusal: hold.refusal }) }, after: s })));
  } else if (hold.status !== 'pending' || hold.decisions.some((d) => d.who.role === who.role)) {
    against.push(refused(s, 409, 'already_decided'), ...(hold.status === 'expired' ? [refused(s, 410, 'expired')] : []));
  } else if (s.now >= hold.expiresAt) {
    against.push(refused(s, 410, 'expired', change(s, hold, { status: 'expired', ...ended(s, hold) })));
  } else if (body.statementDigest !== hold.digest) {
    against.push(refused(s, 409, 'stale_statement'));
  }
  if (against.length > 0) return against;

  const decisions = [...hold.decisions, { who, decision }];
  const done = (status: string, refusal?: string): Outcome => ({
    status: 200,
    body: { ok: true, status, ...(refusal === undefined ? {} : { refusal }) },
    after: change(s, hold, { status, decisions, ...(refusal === undefined ? {} : { refusal }), ...(status === 'pending' ? {} : ended(s, hold)) }),
  });
  if (decision === 'deny') return [done('denied')];
  if (hold.kind === 'plan') return [done(hold.roles.every((role) => decisions.some((d) => d.who.role === role)) ? 'approved' : 'pending')];
  return [run(s, hold, { decisions }, done('refused', 'caller_inactive'))];
}

const REFERENCE = /^[A-Za-z0-9._:/-]{1,256}$/;
const FIELDS: Readonly<Record<string, readonly string[]>> = { settle_done: ['resultRef'], settle_not_done: ['proofRef', 'reason'], redispatch: [] };
/** The one proof the deployment's verifier confirms. */
export const PROOF = 'upstream/no-effect';

function act(s: State, hold: Hold | undefined, who: Who, body: Json): Outcome[] {
  const { action, executionId, resultRef, proofRef, reason } = body as Readonly<Record<string, string | undefined>>;
  const fields = typeof action === 'string' && Object.hasOwn(FIELDS, action) ? ['action', 'executionId', 'statementDigest', 'attestation', ...FIELDS[action]!] : [];
  const wellFormed =
    Object.keys(body).every((key) => fields.includes(key)) && fields.length > 0 && typeof executionId === 'string' && /^[\w-]{1,64}$/.test(executionId) &&
    [resultRef, proofRef].every((ref) => ref === undefined || (typeof ref === 'string' && REFERENCE.test(ref))) && (reason === undefined || typeof reason === 'string');
  if (s.gate === 'closing') return [error(s, 503, 'journal_unavailable'), ...(wellFormed ? [] : [error(s, 400, 'invalid_request')])];
  if (!wellFormed) return [error(s, 400, 'invalid_request')];
  if (s.gate === 'late') return [refused(s, 503, 'clock_unavailable')];
  const against = typeof body.statementDigest === 'string' ? [] : [error(s, 400, 'invalid_request')];
  if (!mayOperate(s, who, hold)) return [...against, refused(s, 404, 'not_found')];
  against.push(...attestation(s, body.attestation));
  if (overlap(who, hold.caller)) against.push(refused(s, 403, 'self_approval'));
  const at = hold.executions.indexOf(executionId);
  const latest = at === hold.runs.length - 1;
  const before = hold.actions.find((a) => a.action === action && a.at === at && sameActor(a.who, who));
  if (before !== undefined) {
    const again = before.run === undefined ? {} : { newExecutionId: hold.executions[before.run] };
    const same = (status: string) => (value: unknown): boolean => isDeepStrictEqual(value, { ok: true, status, ...again }) || (before.run !== undefined && hold.running);
    against.push(...statusesOf(hold).map((status) => ({ status: 200, body: same(status), after: s })));
  } else if (hold.runs[at] !== 'uncertain' || (action === 'redispatch' && !latest)) {
    against.push(refused(s, 409, 'stale_execution'), refused(s, 409, 'already_decided'));
  } else if (body.statementDigest !== hold.digest) {
    against.push(refused(s, 409, 'stale_statement'));
  }
  const written = reason !== undefined && reason.trim() !== '' && reason.length <= 500;
  // A proof is checked with the stored request's key, so it counts only while that is kept: until the hold is final.
  const proven = proofRef === PROOF && (hold.status === 'uncertain' || hold.running);
  const override = refused(s, 403, 'override_required');
  const needsOverride = action === 'settle_not_done' && !(who.role === 'ops-lead' && written);
  if (needsOverride && !proven) against.push(override);
  if (against.length > 0) return against;

  const actions = [...hold.actions, { who, action: action!, at, ...(action === 'redispatch' ? { run: hold.runs.length } : {}) }];
  if (action === 'redispatch') {
    return [run(s, hold, { actions }, { status: 200, body: { ok: true, status: 'uncertain', refusal: 'caller_inactive' }, after: change(s, hold, {}) })];
  }
  // An earlier run's settlement leaves the hold where its latest run put it.
  const status = action === 'settle_done' ? 'completed' : 'not_done';
  const after = change(s, hold, { actions, runs: hold.runs.map((end, n) => (n === at ? 'settled' : end)), ...(latest ? { status, ...ended(s, hold) } : {}) });
  const settled = (latest ? [status] : statusesOf(hold)).map((now) => ({ status: 200, body: { ok: true, status: now }, after }));
  // While the later run goes on, the request may be gone by the time the proof is checked.
  return needsOverride && hold.running ? [...settled, override] : settled;
}

// ─── A request ─────────────────────────────────────────────────────────────────

/** Every answer the text allows to `q`; the order of the listener's own refusals is left open. */
export function expected(s: State, q: Request): Outcome[] {
  const early: Outcome[] = [];
  if (q.via === 'tcp' ? HOSTS[q.host] !== true || ORIGINS[q.origin] !== true : q.origin !== '') early.push(other(s, 403));
  // Node itself answers a target that is neither a path nor a URL.
  if (!q.target.startsWith('/')) early.push({ status: 400, body: undefined, after: s });
  const [, route, id, verb, query] = /^\/v0\/(holds|dead-letters)(?:\/([\w-]{1,128})(?:\/(decision|action))?)?(?:\?(.*))?$/s.exec(q.target) ?? [];
  if (route === undefined || (id !== undefined && query) || (verb !== undefined && (verb === 'decision') !== (route === 'holds'))) return [...early, error(s, 404, 'not_found')];
  if (q.method !== (verb === undefined ? 'GET' : 'POST')) early.push(other(s, 405));
  if (verb !== undefined && TYPES[q.type] !== true) early.push(other(s, 415));
  if (verb !== undefined && q.body.length > LIMIT) early.push(other(s, 413));
  if (q.who === undefined) early.push(error(s, 401, 'invalid_token'));
  const { who } = q;
  // What never came whole decides nothing: no answer, or Node's own.
  if (q.short) early.push({ status: 0, body: undefined, after: s }, { status: 400, body: undefined, after: s });
  if (early.length > 0 || who === undefined) return early;

  const hold = s.holds.find((h) => h.id === id);
  if (verb !== undefined) {
    const body = plainJson(q.body);
    if (!isObject(body)) return [error(s, 400, 'invalid_request')];
    return verb === 'decision' ? decide(s, hold, who, body) : act(s, hold, who, body);
  }
  const ok = (test: (value: unknown) => boolean): Outcome => ({ status: 200, body: test, after: s });
  if (id !== undefined) {
    const sees = route === 'holds' ? mayDecide(s, who, hold) : mayOperate(s, who, hold);
    if (!sees) return [error(s, 404, 'not_found')];
    // A dead letter of this very moment may not be one yet.
    const notYet = route === 'dead-letters' && hold!.running && hold!.runs.length === 1 ? [error(s, 404, 'not_found')] : [];
    return [...notYet, ok((value) => (route === 'holds' ? isHoldView(value, hold!, who) : isDeadLetterView(value, hold!)))];
  }
  const asked = [...new URLSearchParams(query ?? '')];
  const { status, cursor, limit = '50' } = Object.fromEntries(asked) as Record<string, string | undefined>;
  const names = ['cursor', 'limit', ...(route === 'holds' ? ['status'] : [])];
  const page = ok((value) => isPage(s, route, who, value, { ...(status ? { status } : {}), limit: Number(limit), whole: !cursor }));
  const good = asked.every(([name], n) => names.includes(name) && asked.findIndex(([other]) => other === name) === n) && (!status || STATUSES.includes(status)) && /^\d+$/.test(limit) && Number(limit) >= 1 && Number(limit) <= 100;
  if (!good) return [error(s, 400, 'invalid_request')];
  // Only a cursor the API gave is sure to be taken, and nothing says that an empty or padded value is.
  return cursor !== undefined || status === '' || limit.startsWith('0') ? [error(s, 400, 'invalid_request'), page] : [page];
}
