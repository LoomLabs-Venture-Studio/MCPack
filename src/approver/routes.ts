/**
 * The approver API's routes, wire v0 (ADR-004 decision 10): a thin HTTP
 * adapter over the {@link ApprovalQueue}. The listener
 * (`src/approver/listener.ts`) authenticates the caller first; these routes
 * only match a request, call the queue as that principal and map its answer
 * to an HTTP status.
 *
 * | Request | Answer |
 * |---|---|
 * | `GET /v0/holds?status=&cursor=&limit=` | `{ holds: HoldView[], next? }` |
 * | `GET /v0/holds/{holdId}` | `HoldView`, or 404 |
 * | `POST /v0/holds/{holdId}/decision` | `ApprovalDecisionResponse` |
 * | `GET /v0/dead-letters?cursor=&limit=` | `{ items: DeadLetterView[], next? }` |
 * | `GET /v0/dead-letters/{holdId}` | `DeadLetterView`, or 404 |
 * | `POST /v0/dead-letters/{holdId}/action` | `DeadLetterActionResponse` |
 *
 * **Statuses** ({@link REFUSAL_STATUS}): 404 `not_found`; 403
 * `self_approval`, `override_required`; 409 `already_decided`,
 * `stale_statement`, `stale_execution`, `attempt_limit`; 410 `expired`,
 * `request_deleted`; 413 `attestation_too_large`, `record_too_large`; 503
 * `request_key_unavailable`, `caller_check_unavailable`, `engine_unavailable`,
 * `clock_unavailable` (D-18-51), and `journal_unavailable` (D9, 19-09),
 * whose body is 19-FORMAT-DRAFT §11.2's `{"error":"journal_unavailable"}`;
 * 400 `attestation_invalid`; otherwise 200, including an approval whose run
 * was refused at its checks (`ok: true, status: 'refused'`). A malformed
 * query, body or action (the queue's `TypeError`) is 400; a store refusal or a
 * hold that kept changing (the queue's `Error`) is 503 with no detail. A
 * refusal body is the queue's answer itself (`{ ok: false, reason }`); every
 * other refusal is a fixed body that repeats nothing from the request.
 *
 * @since v2.0 (Phase 18)
 */
import type { Principal } from '../contracts.js';
import type { DeadLetterAction, DeadLetterRefusal, KnownDeadLetterRefusal } from '../approvals/dead-letter.js';
import { HOLD_PAGE_MAX, HOLD_STATUSES } from '../approvals/queue.js';
import type { ApprovalQueue } from '../approvals/queue.js';
import type { ApprovalDecisionRequest } from '../approvals/rule-ar.js';
import type { HoldStatus } from '../state/store.js';

/**
 * A complete answer: status, headers and body.
 *
 * @since v2.0 (Phase 18)
 */
export interface ApproverAnswer {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

/**
 * A matched route.
 *
 * @since v2.0 (Phase 18)
 */
export type ApproverRoute =
  | { readonly name: 'holds'; readonly query: string }
  | { readonly name: 'hold'; readonly holdId: string }
  | { readonly name: 'decision'; readonly holdId: string }
  | { readonly name: 'deadLetters'; readonly query: string }
  | { readonly name: 'deadLetter'; readonly holdId: string }
  | { readonly name: 'action'; readonly holdId: string };

/**
 * The HTTP status of each refusal (ADR-004 decision 10).
 *
 * @since v2.0 (Phase 18)
 */
export const REFUSAL_STATUS: Readonly<Record<KnownDeadLetterRefusal, number>> = Object.freeze({
  not_found: 404,
  self_approval: 403,
  override_required: 403,
  already_decided: 409,
  stale_statement: 409,
  stale_execution: 409,
  attempt_limit: 409,
  expired: 410,
  request_deleted: 410,
  attestation_too_large: 413,
  record_too_large: 413,
  request_key_unavailable: 503,
  caller_check_unavailable: 503,
  engine_unavailable: 503,
  clock_unavailable: 503,
  journal_unavailable: 503,
  watch_mode: 409,
  attestation_invalid: 400,
});

const BASE_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'content-type': 'application/json',
  // Views carry raw identities and requests: never cached, never sniffed.
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
});

/**
 * A JSON answer. `close` adds `Connection: close`, for refusals sent before
 * the body was read.
 *
 * @since v2.0 (Phase 18)
 */
export function jsonAnswer(status: number, value: unknown, extra: Readonly<Record<string, string>> = {}, close = false): ApproverAnswer {
  const body = JSON.stringify(value);
  const headers: Record<string, string> = { ...BASE_HEADERS, 'content-length': String(Buffer.byteLength(body, 'utf8')), ...extra };
  if (close) headers.connection = 'close';
  return Object.freeze({ status, headers: Object.freeze(headers), body });
}

/** Fixed answers: none repeats anything from the request. */
export const ANSWERS = Object.freeze({
  /** An unknown path, before anything is read: the connection closes. */
  notFound: jsonAnswer(404, { error: 'not_found' }, {}, true),
  /** A hold or dead letter the principal may not see, or that doesn't exist: the same body. */
  holdNotFound: jsonAnswer(404, { error: 'not_found' }),
  invalidRequest: jsonAnswer(400, { error: 'invalid_request' }),
  /** More than one `Host` line, before anything is read: the connection closes. */
  repeatedHost: jsonAnswer(400, { error: 'invalid_request' }, {}, true),
  unavailable: jsonAnswer(503, { error: 'unavailable' }),
  /** D9 (19-09): the journal can't take a decision; the hold stays pending (§11.2's wire text). */
  journalUnavailable: jsonAnswer(503, { error: 'journal_unavailable' }),
  unauthorized: jsonAnswer(
    401,
    { error: 'invalid_token' },
    { 'www-authenticate': 'Bearer error="invalid_token", error_description="The access token is invalid."' },
    true,
  ),
  forbidden: jsonAnswer(403, { error: 'forbidden' }, {}, true),
  unsupportedMediaType: jsonAnswer(415, { error: 'unsupported_media_type' }, {}, true),
  tooLarge: jsonAnswer(413, { error: 'too_large' }, {}, true),
});

/** 405 naming the one method the path takes. */
function methodNotAllowed(allow: 'GET' | 'POST'): ApproverAnswer {
  return jsonAnswer(405, { error: 'method_not_allowed' }, { allow }, true);
}

/** A hold ID as a path segment: base64url-ish, bounded. Anything else can't be a hold. */
const HOLD_ID_SEGMENT = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * Match a request line to a route: the route, or the fixed answer (404 for an
 * unknown path, 405 for the wrong method). The target must be origin-form
 * (`/path?query`); a hold ID segment is never percent-decoded.
 *
 * @since v2.0 (Phase 18)
 */
export function matchRoute(
  method: string | undefined,
  target: string | undefined,
): { readonly ok: true; readonly route: ApproverRoute; readonly body: boolean } | { readonly ok: false; readonly answer: ApproverAnswer } {
  if (target === undefined || !target.startsWith('/') || target.startsWith('//')) return { ok: false, answer: ANSWERS.notFound };
  const mark = target.indexOf('?');
  const path = mark === -1 ? target : target.slice(0, mark);
  const query = mark === -1 ? '' : target.slice(mark + 1);
  const parts = path.split('/');
  // ['', 'v0', collection, id?, verb?]
  if (parts.length < 3 || parts.length > 5 || parts[0] !== '' || parts[1] !== 'v0') return { ok: false, answer: ANSWERS.notFound };
  const collection = parts[2];
  if (collection !== 'holds' && collection !== 'dead-letters') return { ok: false, answer: ANSWERS.notFound };
  const holds = collection === 'holds';
  let route: ApproverRoute;
  let verb: 'GET' | 'POST' = 'GET';
  if (parts.length === 3) {
    route = holds ? { name: 'holds', query } : { name: 'deadLetters', query };
  } else {
    const holdId = parts[3]!;
    if (!HOLD_ID_SEGMENT.test(holdId)) return { ok: false, answer: ANSWERS.notFound };
    if (parts.length === 4) {
      route = holds ? { name: 'hold', holdId } : { name: 'deadLetter', holdId };
    } else if (holds && parts[4] === 'decision') {
      route = { name: 'decision', holdId };
      verb = 'POST';
    } else if (!holds && parts[4] === 'action') {
      route = { name: 'action', holdId };
      verb = 'POST';
    } else {
      return { ok: false, answer: ANSWERS.notFound };
    }
    // Only the lists take a query.
    if (query !== '') return { ok: false, answer: ANSWERS.notFound };
  }
  if (method !== verb) return { ok: false, answer: methodNotAllowed(verb) };
  return { ok: true, route, body: verb === 'POST' };
}

/** A list query: only the named keys, each at most once; undefined otherwise. */
function readQuery(query: string, keys: readonly string[]): Map<string, string> | undefined {
  const out = new Map<string, string>();
  for (const [key, value] of new URLSearchParams(query)) {
    if (!keys.includes(key) || out.has(key)) return undefined;
    out.set(key, value);
  }
  return out;
}

const LIMIT = /^[1-9][0-9]{0,2}$/;
/** A list cursor: a hold key's digest (`hmac-<alg>:<keyId>:<hex>`). */
const CURSOR = /^[A-Za-z0-9_:.-]{1,256}$/;

/** The page filter of a list query; undefined when malformed. */
function pageOf(query: Map<string, string>): { cursor?: string; limit?: number } | undefined {
  const cursor = query.get('cursor');
  const limit = query.get('limit');
  if (cursor !== undefined && !CURSOR.test(cursor)) return undefined;
  if (limit !== undefined && (!LIMIT.test(limit) || Number(limit) > HOLD_PAGE_MAX)) return undefined;
  return { ...(cursor === undefined ? {} : { cursor }), ...(limit === undefined ? {} : { limit: Number(limit) }) };
}

const DECISION_KEYS: ReadonlySet<string> = new Set(['decision', 'statementDigest', 'attestation']);

/** A decision body with nothing but `ApprovalDecisionRequest`'s keys; the queue checks the values. */
function onlyDecisionKeys(body: object): boolean {
  return Reflect.ownKeys(body).every((key) => typeof key === 'string' && DECISION_KEYS.has(key));
}

/** The queue's `TypeError`s (a malformed request) are 400; anything else it throws is 503. */
function failure(error: unknown): ApproverAnswer {
  return error instanceof TypeError && error.message.startsWith('MCPack: ') ? ANSWERS.invalidRequest : ANSWERS.unavailable;
}

/** A decision's or action's answer: 200, a refusal at its status, or D9's fixed 503 (§11.2). */
function refusalAnswer(answer: { readonly ok: true } | { readonly ok: false; readonly reason: DeadLetterRefusal }): ApproverAnswer {
  if (answer.ok) return jsonAnswer(200, answer);
  return answer.reason === 'journal_unavailable' ? ANSWERS.journalUnavailable : jsonAnswer(REFUSAL_STATUS[answer.reason as KnownDeadLetterRefusal], answer);
}

/**
 * Run a matched route as `principal`. `body` is the parsed JSON object of a
 * POST (the listener refuses any other body). Never throws.
 *
 * @since v2.0 (Phase 18)
 */
export async function runRoute(queue: ApprovalQueue, principal: Principal, route: ApproverRoute, body?: object): Promise<ApproverAnswer> {
  try {
    switch (route.name) {
      case 'holds': {
        const query = readQuery(route.query, ['status', 'cursor', 'limit']);
        const page = query === undefined ? undefined : pageOf(query);
        const status = query?.get('status');
        if (page === undefined || (status !== undefined && !HOLD_STATUSES.has(status))) return ANSWERS.invalidRequest;
        const filter = { ...page, ...(status === undefined ? {} : { status: status as HoldStatus }) };
        return jsonAnswer(200, await queue.list(principal, filter));
      }
      case 'hold': {
        const view = await queue.get(principal, route.holdId);
        return view === undefined ? ANSWERS.holdNotFound : jsonAnswer(200, view);
      }
      case 'decision': {
        if (body === undefined || !onlyDecisionKeys(body)) return ANSWERS.invalidRequest;
        return refusalAnswer(await queue.decide(principal, route.holdId, body as ApprovalDecisionRequest));
      }
      case 'deadLetters': {
        const query = readQuery(route.query, ['cursor', 'limit']);
        const page = query === undefined ? undefined : pageOf(query);
        if (page === undefined) return ANSWERS.invalidRequest;
        return jsonAnswer(200, await queue.deadLetters(principal, page));
      }
      case 'deadLetter': {
        const view = await queue.deadLetter(principal, route.holdId);
        return view === undefined ? ANSWERS.holdNotFound : jsonAnswer(200, view);
      }
      case 'action': {
        if (body === undefined) return ANSWERS.invalidRequest;
        return refusalAnswer(await queue.act(principal, route.holdId, body as DeadLetterAction));
      }
    }
  } catch (error: unknown) {
    return failure(error);
  }
}
