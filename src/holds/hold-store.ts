/**
 * Call holds at rest (ADR-003 §5.1, §5.3, §5.5; ADR-004 `Hold`; D-18-16,
 * D-18-20).
 *
 * Store keys, all derived from the hold ID's keyed digest under the content
 * key (the raw hold ID is never a key):
 * - `hold/<d>`: the hold record (shared with 18-08's plan holds);
 * - `hold-request/<d>`: the sealed canonical request (purpose `request`);
 * - `hold-result/<d>`: the sealed result (purpose `result`), kept for the
 *   result retention period (default 24 h) after the hold is final;
 * - `hold-dedupe/<k>`: the dedupe index entry, keyed by a keyed digest of the
 *   principal key, the plan ID and the content hash.
 *
 * Every seal takes a seal number from the request key's one counter,
 * `seal-counter:<key check value>` in the {@link StateStore} (read plus
 * compare-and-set, {@link stateSealCounterStore}). A hold's creation also accounts for one
 * result seal per possible execution (`PERSISTED_LIMITS.attempts`), so a
 * result can always be sealed.
 *
 * After the result retention period the result is deleted and the hold stays
 * as a tombstone until the later of that and its plan's expiry plus a margin
 * (default 24 h); after that the hold ID is unknown (ADR-003 §5.5).
 *
 * The same sweep deletes the quotas' operation records past their retention
 * (`op/`) and usage windows whose buckets have all left the window
 * (`usage/`, `rolling/`; D-18-44).
 *
 * @since v2.0 (Phase 18)
 */
import { randomBytes } from 'node:crypto';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { PERSISTED_LIMITS } from '../contracts.js';
import type { Principal } from '../contracts.js';
import { keyedDigest, verifyKeyedDigest } from '../crypto/digest.js';
import type { Digest, KeyedDigest } from '../crypto/digest.js';
import { open, seal, sealAd, SEAL_BLOCK, SealCounter, sealCounterKey, SealLimitError } from '../crypto/seal.js';
import type { SealBlock, SealCounterOptions, SealCounterStore, SealedBlob } from '../crypto/seal.js';
import type { LoadedKey, LoadedKeyRing } from '../keys/provider.js';
import { HOLD_ID_PREFIX, holdKeyOf, principalDigest } from '../plans/plan-store.js';
import { buildEvidenceRecord, buildHoldEvent, withRecords } from '../state/records.js';
import type { Facts, HoldStatus, StateStore } from '../state/store.js';
import type { OperationRecord } from '../pipeline/reserve.js';
import { isSpent } from '../pipeline/rolling.js';
import type { WindowRecord } from '../pipeline/rolling.js';

const CONTENT_LABEL = 'mcpack-hold-content-v1';
const DEDUPE_LABEL = 'mcpack-hold-dedupe-v1';
const CALLER_LABEL = 'mcpack-caller-key-v1';

/** Result retention after a hold is final (ADR-003 §5.5). */
export const RESULT_RETENTION_MS = 24 * 3600 * 1000;
/** Tombstone margin after the plan's expiry (ADR-003 §5.5). */
export const TOMBSTONE_MARGIN_MS = 24 * 3600 * 1000;

const utf8 = (text: string): Uint8Array => Buffer.from(text, 'utf8');

/** Mint a hold ID: the prefix plus 192 random bits in base64url. */
export function mintHoldId(): string {
  return `${HOLD_ID_PREFIX}${randomBytes(24).toString('base64url')}`;
}

/** The store key of a hold's sealed request. */
export function requestKeyOf(holdKey: string): string {
  return `hold-request/${holdKey.slice('hold/'.length)}`;
}

/** The store key of a hold's sealed result. */
export function resultKeyOf(holdKey: string): string {
  return `hold-result/${holdKey.slice('hold/'.length)}`;
}

/** The input of a content hash: the tool and its canonical arguments. */
const contentInput = (tool: string, canonicalArgs: string): Uint8Array => utf8(`${JSON.stringify(tool)},${canonicalArgs}`);

/**
 * The keyed content hash of a call: the canonical `{tool, args}` under the
 * content key (ADR-004 `Hold.contentHash`).
 *
 * @since v2.0 (Phase 18)
 */
export function contentHashOf(ring: LoadedKeyRing, tool: string, canonicalArgs: string): KeyedDigest {
  return keyedDigest(ring, CONTENT_LABEL, contentInput(tool, canonicalArgs));
}

/** Whether `canonicalArgs` for `tool` has the content hash `hash`, under any key of the ring. */
export function matchesContentHash(ring: LoadedKeyRing, tool: string, canonicalArgs: string, hash: string): boolean {
  return verifyKeyedDigest(ring, CONTENT_LABEL, contentInput(tool, canonicalArgs), hash);
}

/** The dedupe index key: principal, plan and content hash (ADR-003 §5.1). */
export function dedupeKeyOf(ring: LoadedKeyRing, budgetKey: string, planId: string | null, contentHash: string): string {
  return `hold-dedupe/${keyedDigest(ring, DEDUPE_LABEL, utf8(JSON.stringify([budgetKey, planId, contentHash])))}`;
}

/**
 * Keyed digests of the caller's identifiers (ADR-004 `Hold.callerKeys`), so
 * the self-approval check works after the sealed request is deleted.
 *
 * @since v2.0 (Phase 18)
 */
export function callerKeysOf(ring: LoadedKeyRing, principal: Principal): CallHoldRecord['callerKeys'] {
  const k = (value: unknown): KeyedDigest => keyedDigest(ring, CALLER_LABEL, utf8(JSON.stringify(value)));
  return {
    person: k(['person', principal.userKey]),
    subject: k(['subject', principal.issuer, principal.subject]),
    ...(principal.clientId === undefined ? {} : { client: k(['client', principal.clientId]) }),
    hops: principal.delegation.map((hop) => ({
      hop: k(['subject', hop.issuer ?? principal.issuer, hop.subject]),
      ...(hop.issuer === undefined ? { subjectOnly: k(['hop', hop.subject]) } : {}),
    })),
  };
}

/**
 * One run of a call hold (ADR-004 `ExecutionRecord`); written by the run on
 * approval (18-11).
 *
 * @since v2.0 (Phase 18)
 */
export interface ExecutionRecord {
  readonly id: string;
  readonly attempt: number;
  readonly startedAt: number;
  readonly reservedAt: number;
  readonly deadline: number;
  readonly outcome: 'running' | 'completed' | 'failed' | 'uncertain' | 'settled_done' | 'settled_not_done';
  readonly errorClass?: 'handler_timeout' | 'lost_reply' | 'copy_died' | 'switch' | 'tool_error';
  readonly finishedAt?: number;
}

/** Why an approved call did not run (ADR-004 `HoldRefusal`). */
export type HoldRefusal =
  | 'request_unreadable'
  | 'caller_inactive'
  | 'plan_expired'
  | 'policy_changed'
  | 'tool_not_available'
  | 'over_limits'
  | 'rules_changed';

/**
 * A stored call hold (ADR-004 `Hold`, kind `call`). The raw hold ID is kept
 * only sealed (`sealedId`), so the expiry sweep and a dedupe hit can name it.
 * `statementDigest` is not stored yet: the `HoldStatement` names the approver
 * API's resource, which arrives with 18-12/18-13 (change log).
 *
 * @since v2.0 (Phase 18)
 */
export interface CallHoldRecord {
  readonly v: 1;
  readonly kind: 'call';
  readonly status: HoldStatus;
  /** The keyed digest of the caller's `budgetKey` ({@link principalDigest}); never the raw key (R1-C-4). */
  readonly principalKey: KeyedDigest;
  /** The keyed digest of the caller's `userKey` (`personDigest`); never the raw key (R1-C-4). */
  readonly userKey: KeyedDigest;
  readonly tool: string;
  readonly contentHash: KeyedDigest;
  readonly planId: string | null;
  readonly planExpiresAt: number | null;
  readonly policyHash: Digest;
  readonly approverRole: string;
  readonly alsoApprovedBy: readonly string[];
  readonly callerKeys: {
    readonly person: KeyedDigest;
    readonly subject: KeyedDigest;
    readonly client?: KeyedDigest;
    readonly hops: readonly { readonly hop: KeyedDigest; readonly subjectOnly?: KeyedDigest }[];
  };
  readonly holdRules: readonly string[];
  readonly tenant?: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly facts: Facts;
  readonly executions: readonly ExecutionRecord[];
  /** The hold ID, sealed under the request key (associated data names the hold key). */
  readonly sealedId: SealedBlob;
  /** The dedupe index entry pointing at this hold while it is pending. */
  readonly dedupeKey: string;
  /** Result seals accounted for at creation under `sealKeyId`, not yet used. */
  readonly sealKeyId: string;
  /**
   * The check value of that request key's bytes. A carried seal is used only
   * when the active request key has both this ID and this check value, so a
   * key whose bytes changed under the same ID takes a fresh seal (R1-B-14, R1-C-5).
   */
  readonly sealKeyCheck: string;
  readonly resultSeals: number;
  readonly refusal?: HoldRefusal;
  readonly finishedAt?: number;
  /** Until when a stored result is kept. */
  readonly resultUntil?: number;
  /** Until when the tombstone answers a check-back; then the hold ID is unknown. */
  readonly tombstoneUntil?: number;
}

/** A sealed request's plaintext (ADR-003 §5.3). */
export interface StoredRequest {
  readonly v: 1;
  readonly tool: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly principal: Principal;
  readonly role: string | null;
  readonly planId: string | null;
  readonly policyHash: Digest;
  /** `mcpack-idk2-` plus 128 random bits; never shown to the agent (ADR-003 §5.4). */
  readonly idempotencyKey: string;
  readonly requestSalt: string;
  readonly requestDigest: Digest;
  readonly requesterSalt: string;
  readonly requesterDigest: Digest;
}

/** A stored result: sealed, with whether it was cut to `heldResultBytes` and its full length. */
export interface StoredResult {
  readonly sealed: SealedBlob;
  readonly truncated: boolean;
  readonly bytes: number;
}

/** The dedupe index entry. */
export interface DedupeEntry {
  readonly holdKey: string;
}

/**
 * The seal counter's slice of a {@link StateStore}: one integer per key,
 * read fresh and written by compare-and-set (`seal-counter:<check value>`).
 * A missing key is version 0, as `CommitBatch.expect` reads it.
 *
 * @since v2.0 (Phase 18)
 */
export function stateSealCounterStore(store: StateStore): SealCounterStore {
  return {
    async get(key) {
      const found = await store.get<number>(key, { fresh: true });
      return found === undefined ? undefined : { value: found.value, version: found.version };
    },
    async compareAndSet(key, expectedVersion, value) {
      const result = await store.commit({ expect: { [key]: expectedVersion ?? 0 }, put: { [key]: value } });
      return result.ok;
    },
  };
}

/** The result's text, cut to `bytes` UTF-8 bytes at a code point boundary. */
function cutText(text: string, units: number): string {
  let n = units;
  const code = text.charCodeAt(n - 1);
  if (n > 0 && code >= 0xd800 && code <= 0xdbff) n -= 1;
  return text.slice(0, n);
}

/** The fixed text that marks a result cut to fit `heldResultBytes`. */
export const TRUNCATED_RESULT_TEXT = (bytes: number): string =>
  `[MCPack: this result was cut to fit 8 KiB; its full length was ${bytes} bytes.]`;

/**
 * A held call's result as stored for the check-back (ADR-003 §5.4; G10): as
 * is up to `heldResultBytes` (8 KiB) of JSON; a longer one keeps its text
 * content cut to fit, followed by one text item marking it truncated with its
 * full length. Other content items are dropped from a cut result; `isError`
 * is kept.
 *
 * @since v2.0 (Phase 18)
 */
export function truncateResult(
  result: CallToolResult,
  limit: number = PERSISTED_LIMITS.heldResultBytes,
): { readonly result: CallToolResult; readonly truncated: boolean; readonly bytes: number } {
  const bytes = Buffer.byteLength(JSON.stringify(result), 'utf8');
  if (bytes <= limit) return { result, truncated: false, bytes };
  const text = result.content
    .filter((item): item is { type: 'text'; text: string } => item.type === 'text')
    .map((item) => item.text)
    .join('\n');
  const build = (units: number): CallToolResult => ({
    content: [
      { type: 'text', text: cutText(text, units) },
      { type: 'text', text: TRUNCATED_RESULT_TEXT(bytes) },
    ],
    ...(result.isError === true ? { isError: true } : {}),
  });
  const size = (units: number): number => Buffer.byteLength(JSON.stringify(build(units)), 'utf8');
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (size(mid) <= limit) lo = mid;
    else hi = mid - 1;
  }
  return { result: build(lo), truncated: true, bytes };
}

/**
 * What the hold store is built from.
 *
 * @since v2.0 (Phase 18)
 */
export interface HoldStoreOptions {
  readonly store: StateStore;
  /** The content key ring (hold keys, content hashes, caller keys); read on every use. */
  contentKey(): LoadedKeyRing;
  /** The request key ring (sealing); read on every use. */
  requestKey(): LoadedKeyRing;
  /** Gate time; default `Date.now`. */
  now?(): number;
  readonly resultRetentionMs?: number;
  readonly tombstoneMarginMs?: number;
  /** Seal numbers one counter reservation takes (default 4,096). */
  readonly sealBlock?: number;
  readonly sealCounter?: SealCounterOptions;
}

/** A hold as read: its store key and version, and the record. */
export interface ReadHold {
  readonly key: string;
  readonly version: number;
  readonly record: CallHoldRecord;
}

/**
 * The hold store: reading, sealing, results and the sweep.
 *
 * @since v2.0 (Phase 18)
 */
export interface HoldStore {
  readonly store: StateStore;
  contentKey(): LoadedKeyRing;
  requestKey(): LoadedKeyRing;
  now(): number;
  readonly resultRetentionMs: number;
  readonly tombstoneMarginMs: number;
  /** A call hold by its ID, or undefined (unknown, or a plan hold). */
  read(holdId: string, opts?: { readonly fresh?: boolean }): Promise<ReadHold | undefined>;
  /** A call hold by its store key. */
  readByKey(key: string, opts?: { readonly fresh?: boolean }): Promise<ReadHold | undefined>;
  /** Take `count` seals under the active request key (all or nothing; `SealLimitError` when they can't be had). */
  takeSeals(count: number): Promise<SealBlock>;
  /** The hold ID of a record, from its sealed form. */
  holdIdOf(key: string, record: CallHoldRecord): string;
  /** The stored result of a hold, if one is kept. */
  readResult(holdId: string, hold: ReadHold): Promise<CallToolResult | undefined>;
  /**
   * Store a run's result and make the hold final (`completed` or `failed`),
   * for a hold in `executing` or `uncertain` (ADR-003 §5.4). False when the
   * hold changed meanwhile.
   */
  recordResult(input: {
    readonly holdId: string;
    readonly result: CallToolResult;
    readonly status: 'completed' | 'failed';
    readonly decisionId: string;
  }): Promise<boolean>;
  /** The batch parts that move a pending hold to `expired`. */
  expireParts(holdId: string, hold: ReadHold, now: number, decisionId: string): ExpireParts;
  /**
   * Expire pending holds past their expiry; delete results past retention and
   * tombstones past their end; delete operation records past their retention
   * and spent usage windows.
   */
  sweep(): Promise<SweepReport>;
}

/** What one sweep did; `errors` counts records it skipped after a failure. */
export interface SweepReport {
  readonly expired: number;
  readonly results: number;
  readonly tombstones: number;
  /** Operation records deleted past their retention. */
  readonly operations: number;
  /** Usage-window and rolling-cap records deleted once every bucket left the window. */
  readonly windows: number;
  readonly errors: number;
}

/** What expiring a pending hold puts in a batch. */
export interface ExpireParts {
  readonly expect: Readonly<Record<string, number>>;
  readonly put: Readonly<Record<string, unknown>>;
  readonly evidence: ReturnType<typeof buildEvidenceRecord>;
  readonly event: ReturnType<typeof buildHoldEvent>;
}

/** Final-state times: result retention, then the tombstone (ADR-003 §5.5). */
export function finalTimes(
  record: Pick<CallHoldRecord, 'planExpiresAt' | 'expiresAt'>,
  finishedAt: number,
  retentionMs: number,
  marginMs: number,
): { readonly finishedAt: number; readonly resultUntil: number; readonly tombstoneUntil: number } {
  const resultUntil = finishedAt + retentionMs;
  const tombstoneUntil = Math.max(resultUntil, (record.planExpiresAt ?? record.expiresAt) + marginMs);
  return { finishedAt, resultUntil, tombstoneUntil };
}

const eventId = (): string => `evt_${randomBytes(16).toString('base64url')}`;

/**
 * Build the hold store.
 *
 * @since v2.0 (Phase 18)
 */
export function createHoldStore(opts: HoldStoreOptions): HoldStore {
  const { store } = opts;
  const clock = opts.now ?? ((): number => Date.now());
  const retention = opts.resultRetentionMs ?? RESULT_RETENTION_MS;
  const margin = opts.tombstoneMarginMs ?? TOMBSTONE_MARGIN_MS;
  const blockSize = opts.sealBlock ?? SEAL_BLOCK;
  const counter = new SealCounter(stateSealCounterStore(store), opts.sealCounter);
  let block: SealBlock | undefined;

  const readByKey = async (key: string, o: { readonly fresh?: boolean } = {}): Promise<ReadHold | undefined> => {
    const found = await store.get<CallHoldRecord | { readonly kind: 'plan' }>(key, o);
    if (found === undefined || found.value.kind !== 'call') return undefined;
    return { key, version: found.version, record: found.value as CallHoldRecord };
  };

  /** One counter reservation at a time per copy, so concurrent holds share a block instead of contending. */
  let refill: Promise<void> | undefined;
  const reserveBlock = async (key: LoadedKey, count: number): Promise<void> => {
    try {
      block = await counter.reserve(key, Math.max(blockSize, count));
    } catch (error) {
      if (!(error instanceof SealLimitError) || count >= blockSize) throw error;
      // Fewer than a block left: take exactly what this hold needs.
      block = await counter.reserve(key, count);
    }
  };
  const takeSeals = async (count: number): Promise<SealBlock> => {
    for (;;) {
      const key = opts.requestKey().active;
      const current = block;
      if (current !== undefined && current.keyId === key.id && current.checkValue === key.checkValue && current.remaining >= count) {
        return current.split(count);
      }
      if (refill === undefined) {
        refill = reserveBlock(key, count).finally(() => {
          refill = undefined;
        });
      }
      await refill;
    }
  };

  const idAd = (key: string, record: Pick<CallHoldRecord, 'contentHash'>): Uint8Array =>
    sealAd('request', `id:${key}`, record.contentHash);

  const holdIdOf = (key: string, record: CallHoldRecord): string =>
    Buffer.from(open(opts.requestKey(), record.sealedId, idAd(key, record))).toString('utf8');

  const evidenceFor = (
    holdId: string,
    record: CallHoldRecord,
    phase: 'completed' | 'expired',
    decisionId: string,
    now: number,
    rule: string,
  ): ReturnType<typeof buildEvidenceRecord> =>
    buildEvidenceRecord({
      ts: now,
      phase,
      decisionId: `${decisionId}.${phase}`,
      // The record keeps the principal's keyed digest, as every evidence record carries it.
      principalKey: record.principalKey,
      tool: record.tool,
      argHash: record.contentHash,
      outcome: phase === 'completed' ? 'allow' : 'deny',
      rulesFired: [rule],
      planId: record.planId,
      holdId,
      policyHash: record.policyHash,
      facts: null,
    });

  const expireParts: HoldStore['expireParts'] = (holdId, hold, now, decisionId) => {
    const { key, version, record } = hold;
    const next: CallHoldRecord = { ...record, status: 'expired', ...finalTimes(record, now, retention, margin) };
    return {
      expect: { [key]: version },
      put: { [key]: next, [requestKeyOf(key)]: null },
      evidence: evidenceFor(holdId, record, 'expired', decisionId, now, 'hold.expired'),
      event: buildHoldEvent({
        eventId: eventId(),
        type: 'hold.expired',
        holdId,
        kind: 'call',
        status: 'expired',
        approverRole: record.approverRole,
        at: now,
      }),
    };
  };

  return {
    store,
    contentKey: () => opts.contentKey(),
    requestKey: () => opts.requestKey(),
    now: clock,
    resultRetentionMs: retention,
    tombstoneMarginMs: margin,
    read: (holdId, o) => readByKey(holdKeyOf(opts.contentKey(), holdId), o),
    readByKey,
    takeSeals,
    holdIdOf,

    async readResult(holdId, hold) {
      const found = await store.get<StoredResult>(resultKeyOf(hold.key));
      if (found === undefined) return undefined;
      const plain = open(opts.requestKey(), found.value.sealed, sealAd('result', holdId, hold.record.contentHash));
      return JSON.parse(Buffer.from(plain).toString('utf8')) as CallToolResult;
    },

    async recordResult({ holdId, result, status, decisionId }) {
      const hold = await readByKey(holdKeyOf(opts.contentKey(), holdId), { fresh: true });
      if (hold === undefined || (hold.record.status !== 'executing' && hold.record.status !== 'uncertain')) return false;
      const { key, version, record } = hold;
      const now = clock();
      const cut = truncateResult(result);
      // A seal accounted for at creation, unless the request key has changed since: another ID, or
      // other bytes under the same ID (its check value), takes a fresh seal (R1-C-5).
      const active = opts.requestKey().active;
      const own = record.sealKeyId === active.id && record.sealKeyCheck === active.checkValue && record.resultSeals > 0;
      const seals = own ? counter.carried(active, 1) : await takeSeals(1);
      const sealed = seal(opts.requestKey(), utf8(JSON.stringify(cut.result)), sealAd('result', holdId, record.contentHash), seals);
      const next: CallHoldRecord = {
        ...record,
        status,
        resultSeals: own ? record.resultSeals - 1 : record.resultSeals,
        ...finalTimes(record, now, retention, margin),
      };
      const stored: StoredResult = { sealed, truncated: cut.truncated, bytes: cut.bytes };
      const committed = await store.commit(
        withRecords(
          { expect: { [key]: version }, put: { [key]: next, [resultKeyOf(key)]: stored, [requestKeyOf(key)]: null } },
          {
            evidence: [evidenceFor(holdId, record, 'completed', decisionId, now, `hold.${status}`)],
            events: [
              buildHoldEvent({
                eventId: eventId(),
                type: 'hold.completed',
                holdId,
                kind: 'call',
                status,
                approverRole: record.approverRole,
                at: now,
              }),
            ],
          },
        ),
      );
      return committed.ok;
    },

    expireParts,

    async sweep() {
      const now = clock();
      let expired = 0;
      let results = 0;
      let tombstones = 0;
      let errors = 0;
      const found: [string, number, CallHoldRecord][] = [];
      for await (const [key, entry] of store.scan('hold/')) {
        const value = entry.value as CallHoldRecord | { readonly kind: 'plan' };
        if (value.kind === 'call') found.push([key, entry.version, value as CallHoldRecord]);
      }
      /** One record; a failure (an unreadable sealed ID, a store error) skips it and is counted. */
      const one = async (key: string, version: number, record: CallHoldRecord): Promise<void> => {
        if (record.status === 'pending') {
          if (now < record.expiresAt) return;
          const holdId = holdIdOf(key, record);
          const parts = expireParts(holdId, { key, version, record }, now, `swp_${randomBytes(16).toString('base64url')}`);
          const dedupe = await store.get<DedupeEntry>(record.dedupeKey);
          const put: Record<string, unknown> = { ...parts.put };
          const expect: Record<string, number> = { ...parts.expect };
          if (dedupe?.value.holdKey === key) {
            put[record.dedupeKey] = null;
            expect[record.dedupeKey] = dedupe.version;
          }
          const ok = await store.commit(withRecords({ expect, put }, { evidence: [parts.evidence], events: [parts.event] }));
          if (ok.ok) expired += 1;
          return;
        }
        if (record.tombstoneUntil !== undefined && now >= record.tombstoneUntil) {
          const ok = await store.commit({ expect: { [key]: version }, put: { [key]: null, [resultKeyOf(key)]: null } });
          if (ok.ok) tombstones += 1;
          return;
        }
        if (record.resultUntil !== undefined && now >= record.resultUntil) {
          const result = await store.get(resultKeyOf(key));
          if (result === undefined) return;
          const ok = await store.commit({ expect: { [resultKeyOf(key)]: result.version }, put: { [resultKeyOf(key)]: null } });
          if (ok.ok) results += 1;
        }
      };
      for (const [key, version, record] of found) {
        try {
          await one(key, version, record);
        } catch {
          errors += 1;
        }
      }

      // Operation records past their retention, and spent usage windows (D-18-44).
      // Each delete expects the version read, so a record changed meanwhile stays.
      const remove = async (key: string, version: number): Promise<boolean> => {
        try {
          return (await store.commit({ expect: { [key]: version }, put: { [key]: null } })).ok;
        } catch {
          errors += 1;
          return false;
        }
      };
      const stale: [string, number][] = [];
      for await (const [key, entry] of store.scan('op/')) {
        const keepUntil = (entry.value as Partial<OperationRecord>).keepUntil;
        if (typeof keepUntil === 'number' && now >= keepUntil) stale.push([key, entry.version]);
      }
      let operations = 0;
      for (const [key, version] of stale) if (await remove(key, version)) operations += 1;
      const spent: [string, number][] = [];
      for (const prefix of ['usage/', 'rolling/']) {
        for await (const [key, entry] of store.scan(prefix)) {
          if (isSpent(entry.value as WindowRecord, now)) spent.push([key, entry.version]);
        }
      }
      let windows = 0;
      for (const [key, version] of spent) if (await remove(key, version)) windows += 1;
      return { expired, results, tombstones, operations, windows, errors };
    },
  };
}

/** One definition with 18-08's plan holds: the hold ID prefix and the hold's store key. */
export { HOLD_ID_PREFIX, holdKeyOf, sealCounterKey };
