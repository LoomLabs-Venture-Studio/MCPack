/**
 * The optional MRTR hold prompt (ADR-003 §5.9; D-18-02, D-18-06, D-18-13;
 * plan 18-17).
 *
 * With `holdPrompt: 'mrtr'`, a call held at stage 8 is answered, for a client
 * that can show it, with an `InputRequiredResult` instead of the `HeldResult`:
 *
 * - one form elicitation with the fixed {@link HOLD_PROMPT_MESSAGE} and the
 *   schema {@link HOLD_PROMPT_SCHEMA}: one optional boolean `continue` with
 *   `default: true` and no `required`, so one Accept is enough (17-20
 *   finding 3: a required boolean had to be toggled before Accept);
 * - a `requestState` from the 18-05 codec (`src/crypto/request-state.ts`):
 *   only the hold ID and an expiry, HMAC-sealed under the `requestState` key
 *   and bound to the caller's principal, minted on the gate clock (R1-B-7).
 *   It lasts as long as its hold: its expiry is the hold's `expires_at`, at
 *   most the hold lifetime (24 h) from now, so the person may answer the form
 *   whenever they like while the hold can still be decided (CTO, 18-17
 *   review). The agent never saw the `hold_id`, so a shorter state would
 *   strand the retry.
 *
 * The client retries the same call with that `requestState`. The gate runs the
 * retry as exactly the documented check-back, the tool called with only
 * `hold_id` (ADR-003 §5.5): stages 2 and 3, never anything that runs, forwards
 * or reserves. A state not issued to this principal, under an unknown key,
 * tampered with or past its lifetime names no hold, so the retry gets the
 * unknown-hold answer on the check-back's one path (CB-2, CB-5). The retry's
 * answer is never prompted again: a still-pending hold answers `HeldResult`
 * with its `hold_id`, so the agent can check back later.
 *
 * Nothing in `inputResponses` is ever read. Accept, decline, cancel or a
 * forged `{ approved: true }` all mean only "check again" (TM-30, MR-3);
 * approval comes only from an approver.
 *
 * Who is prompted ({@link canPromptHold}): a request served on protocol
 * 2026-07-28 whose per-request envelope declares form elicitation, read the
 * way the SDK's own multi-round-trip seam reads it. Everyone else, 2025-era
 * clients included, gets the `HeldResult` (MR-4).
 *
 * @since v2.0 (Phase 18)
 */
import { CLIENT_CAPABILITIES_META_KEY, inputRequired, PROTOCOL_VERSION_META_KEY } from '@modelcontextprotocol/server';
import type { CallToolResult, InputRequiredResult } from '@modelcontextprotocol/server';
import type { Principal } from '../contracts.js';
import { decodeRequestState, encodeRequestState } from '../crypto/request-state.js';
import type { LoadedKeyRing } from '../keys/provider.js';
import { DEFAULT_HOLD_TTL_MS } from './admit.js';

/**
 * The only protocol revision MCPack prompts on. A later revision is not
 * prompted (`HeldResult`) until MCPack is checked against it.
 *
 * @since v2.0 (Phase 18)
 */
export const MRTR_PROTOCOL_VERSION = '2026-07-28';

/**
 * The key of the prompt's one input request (`inputRequests`).
 *
 * @since v2.0 (Phase 18)
 */
export const HOLD_PROMPT_INPUT_KEY = 'mcpack_hold';

/**
 * The prompt's fixed message: no hold ID, no argument, nothing the caller sent.
 *
 * @since v2.0 (Phase 18)
 */
export const HOLD_PROMPT_MESSAGE =
  'HELD: this call is waiting for a person to approve it. An approver will decide; if they approve, MCPack runs ' +
  'the call once, by itself. Continue to check on it now or later. Your answer here never approves the call.';

/**
 * The prompt's elicitation schema (D-18-06): one optional boolean `continue`,
 * `default: true`, and no `required`. Frozen.
 *
 * @since v2.0 (Phase 18)
 */
export const HOLD_PROMPT_SCHEMA = Object.freeze({
  type: 'object' as const,
  properties: Object.freeze({ continue: Object.freeze({ type: 'boolean' as const, default: true }) }),
});

/**
 * The MRTR material of one `tools/call` request, made by the gate's wire
 * handler only with `holdPrompt: 'mrtr'`. Internal.
 *
 * @since v2.0 (Phase 18)
 */
export interface HoldPromptCall {
  /** The request's `requestState` as the SDK lifted it from the params, unverified; undefined when it carried none. */
  readonly requestState: unknown;
  /** Set by the call path when the call was held at stage 8: the hold and the caller its state is bound to. */
  held?: { readonly holdId: string; readonly expiresAt: number; readonly principal: Principal };
}

/** An own data property of a plain JSON object, else undefined. */
function own(value: unknown, key: string): unknown {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor !== undefined && 'value' in descriptor ? descriptor.value : undefined;
}

/**
 * The protocol a gate server instance serves, as its transport tells it
 * (20-06, S3). Internal.
 *
 * - `era`: the SDK's `McpRequestContext.era` for the instance, which both
 *   `createMcpHandler` and `serveStdio` give the factory: `'modern'` for
 *   2026-07-28 traffic (per-request envelope), `'legacy'` for the 2025 era.
 * - `negotiated`: on a 2025-era stdio connection, the revision its
 *   `initialize` negotiated, which MCPack's stdio transport records when the
 *   SDK's `Server` calls `Transport.setProtocolVersion`. Absent over HTTP,
 *   where a 2025-era instance serves one request without a handshake.
 *
 * @since v2.0 (Phase 20)
 */
export interface ServedProtocol {
  readonly era: 'legacy' | 'modern';
  readonly negotiated?: () => string | undefined;
}

/**
 * The protocol revision a request is served on, from public SDK sources only:
 * on a 2026-07-28 instance, the revision the request's own envelope claims
 * (`ctx.mcpReq.envelope`; the SDK checked that claim before it built or bound
 * the instance, and over HTTP an instance serves exactly that request); on a
 * 2025-era instance, the revision its connection's `initialize` negotiated,
 * if the transport recorded one. Undefined without a served protocol (an
 * instance MCPack's transports didn't build, such as an in-memory one).
 *
 * @since v2.0 (Phase 20)
 */
export function servedRevision(served: ServedProtocol | undefined, envelope: unknown): string | undefined {
  if (served === undefined) return undefined;
  if (served.era === 'modern') {
    const claim = own(envelope, PROTOCOL_VERSION_META_KEY);
    return typeof claim === 'string' ? claim : undefined;
  }
  const negotiated = served.negotiated?.();
  return typeof negotiated === 'string' ? negotiated : undefined;
}

/**
 * Whether a request may be answered with the prompt (MR-4): the request is
 * served on protocol 2026-07-28 (`negotiated`, from {@link servedRevision}:
 * the era and revision MCPack's transports report, 20-06), the request's own
 * envelope (`ctx.mcpReq.envelope`) names that revision too, and its client
 * capabilities declare form elicitation: `elicitation.form`, or a bare
 * `elicitation: {}` (no `form` and no `url`), as the SDK's seam reads them.
 *
 * Both checks are needed: on a stdio connection that negotiated a 2025
 * revision, the SDK still lifts envelope keys a client puts in `_meta`, while
 * the connection stays on the 2025 era and revision.
 *
 * @since v2.0 (Phase 18)
 */
export function canPromptHold(negotiated: string | undefined, envelope: unknown): boolean {
  if (negotiated !== MRTR_PROTOCOL_VERSION || own(envelope, PROTOCOL_VERSION_META_KEY) !== MRTR_PROTOCOL_VERSION) return false;
  const elicitation = own(own(envelope, CLIENT_CAPABILITIES_META_KEY), 'elicitation');
  if (typeof elicitation !== 'object' || elicitation === null || Array.isArray(elicitation)) return false;
  return own(elicitation, 'form') !== undefined || own(elicitation, 'url') === undefined;
}

/**
 * The hold ID and expiry (ms) of a stage-8 answer when it is a `HeldResult`
 * (the gate's own JSON text, `hold_id` and `expires_at`); undefined for
 * anything else, such as an admission refusal, so nothing is prompted.
 *
 * @since v2.0 (Phase 18)
 */
export function heldHoldOf(result: CallToolResult): { readonly holdId: string; readonly expiresAt: number } | undefined {
  const first = result.content[0];
  if (result.isError === true || result.content.length !== 1 || first?.type !== 'text') return undefined;
  let body: unknown;
  try {
    body = JSON.parse(first.text);
  } catch {
    return undefined;
  }
  const holdId = own(body, 'hold_id');
  const expires = own(body, 'expires_at');
  const expiresAt = typeof expires === 'string' ? Date.parse(expires) : Number.NaN;
  if (own(body, 'status') !== 'held' || typeof holdId !== 'string' || !Number.isSafeInteger(expiresAt)) return undefined;
  return { holdId, expiresAt };
}

/**
 * Mint the prompt's `requestState` for `holdId`, bound to `principal`. It
 * expires with its hold: at `holdExpiresAt`, but never more than the hold
 * lifetime (`DEFAULT_HOLD_TTL_MS`, 24 h) after the gate clock's `now`
 * (R1-B-7).
 *
 * @since v2.0 (Phase 18)
 */
export function mintHoldPromptState(
  ring: LoadedKeyRing,
  holdId: string,
  principal: Principal,
  now: number,
  holdExpiresAt: number,
): string {
  return encodeRequestState(ring, holdId, principal, { now, expiresAt: Math.min(holdExpiresAt, now + DEFAULT_HOLD_TTL_MS) });
}

/**
 * The hold ID a retry's `requestState` names for `principal` at the gate
 * clock's `now` (R1-B-7), or `''` for anything else, which the check-back
 * answers as an unknown hold.
 *
 * @since v2.0 (Phase 18)
 */
export function holdIdOfState(ring: LoadedKeyRing, state: unknown, principal: Principal, now: number): string {
  return decodeRequestState(ring, state, principal, { now }) ?? '';
}

/**
 * The prompt: an `InputRequiredResult` with one form elicitation
 * ({@link HOLD_PROMPT_MESSAGE}, {@link HOLD_PROMPT_SCHEMA}) and the
 * `requestState`. The SDK gets its own copy of the schema.
 *
 * @since v2.0 (Phase 18)
 */
export function holdPromptResult(requestState: string): InputRequiredResult {
  return inputRequired({
    inputRequests: {
      [HOLD_PROMPT_INPUT_KEY]: inputRequired.elicit({ message: HOLD_PROMPT_MESSAGE, requestedSchema: structuredClone(HOLD_PROMPT_SCHEMA) }),
    },
    requestState,
  });
}
