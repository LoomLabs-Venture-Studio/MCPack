/**
 * Legal evidence records at the escaping bounds of the contracts draft §5.3
 * ("Escaping at the fields' real bounds"), so the record-fitting tests (21A-07a)
 * and the later plans that add fields build their vectors the same way.
 *
 * Every free-text field here is the longest the real limits allow, with each
 * character a C0 control character that JSON writes as six bytes (`\u0001`),
 * so a field of 64 bytes costs 386 bytes on the record.
 *
 * Test-only; never imported from `src/`.
 * @since v2.0 (Phase 21)
 */
import { PERSISTED_LIMITS } from '../../src/contracts.js';
import { withEvidenceProfile } from '../../src/evidence/profile.js';
import type { EvidenceProfile } from '../../src/evidence/profile.js';
import { createMemoryStateStore } from '../../src/state/memory-store.js';
import type { GateClock } from '../../src/state/memory-store.js';
import { buildCallerEvidence, committedBytesOf, withUpstreamEvidence } from '../../src/state/records.js';
import type { CallerEvidenceInput } from '../../src/state/records.js';
import type { CallerEvidenceRecord, KeyedDigest, StateStore } from '../../src/state/store.js';

/** `n` C0 control characters: `n` bytes of text, `6 * n` bytes of JSON. */
export const worstText = (n: number): string => '\u0001'.repeat(n);

/** A keyed digest as long as a record can hold one: `hmac-sha384` with a 32-character key ID, 141 bytes. */
export const longDigest = (fill = '0'): KeyedDigest => `hmac-sha384:${'k'.repeat(32)}:${fill.repeat(96)}` as KeyedDigest;

/** The C0 control characters JSON writes as six bytes each (`\u0001`), in code order: all but NUL and the five with short escapes. */
const SIX_BYTE: readonly string[] = Array.from({ length: 0x20 }, (_, c) => String.fromCharCode(c)).filter(
  (ch) => ch !== '\u0000' && JSON.stringify(ch).length === 8,
);

/**
 * A rule ID or score name of 64 bytes at the true legal maximum: 64 control characters, 386 bytes of JSON with its
 * quotes. Its first two characters make it distinct by `i` (up to 676 names) and sort the names in `i`'s order.
 */
export const worstName = (i: number): string => {
  const n = SIX_BYTE.length;
  if (!Number.isInteger(i) || i < 0 || i >= n * n) throw new RangeError(`worstName: ${i} is outside 0 to ${n * n - 1}`);
  return `${SIX_BYTE[Math.floor(i / n)]}${SIX_BYTE[i % n]}${'\u001f'.repeat(62)}`;
};

/** The legal-record builder's fields. */
export interface WorstOptions {
  readonly phase?: 'authorized' | 'denied' | 'plan' | 'held';
  readonly rules?: number;
  readonly scores?: number;
  readonly args?: unknown;
  readonly meta?: Record<string, unknown>;
  readonly cut?: readonly string[];
}

/**
 * A caller record at the escaping bounds: a role of 64 worst-escaped bytes, a tool of 128, `rules` rule IDs and
 * `scores` score names of 64, digests of 141 bytes. `meta`, which doesn't exist on the type until 21A-23, is
 * carried as the record's own field when given.
 */
export function worstRecord(options: WorstOptions = {}): CallerEvidenceRecord {
  const { phase = 'denied', rules = 4, scores = 0 } = options;
  const names = (count: number): string[] => Array.from({ length: count }, (_, i) => worstName(i));
  const input = {
    ts: 1_800_000_000_000,
    phase,
    decisionId: 'dec_AAAAAAAAAAAAAAAAAAAAAA',
    principalKey: longDigest('a'),
    role: worstText(PERSISTED_LIMITS.roleBytes),
    tool: worstText(PERSISTED_LIMITS.toolNameBytes),
    argHash: longDigest('b'),
    ...(options.args === undefined ? {} : { args: options.args }),
    outcome: phase === 'denied' ? 'deny' : 'allow',
    rulesFired: names(rules),
    ...(scores === 0 ? {} : { scores: Object.fromEntries(names(scores).sort().map((name) => [name, -0.0000012345678901234567])) }),
    planId: null,
    holdId: null,
    policyHash: `sha384:${'0'.repeat(96)}`,
    facts: null,
    ...(options.meta === undefined ? {} : { meta: options.meta }),
    ...(options.cut === undefined ? {} : { cut: options.cut }),
  } as unknown as CallerEvidenceInput;
  return buildCallerEvidence(input);
}

/**
 * A store whose commits stamp `upstream` and apply `profile`, as the gate's does, and take no more than the writer would.
 * Its `notAfter` checks read `clock`, the system clock when none is given: a test whose calls are at a fixed time
 * passes a clock at that time, or a batch's `notAfter` passes on the calendar and the commit is refused (21A-fix13).
 */
export function shapedStore(profile: EvidenceProfile = 'raw', upstream = 'up', clock?: GateClock): StateStore {
  return withEvidenceProfile(withUpstreamEvidence(createMemoryStateStore(clock === undefined ? {} : { clock }), () => upstream), profile);
}

/** `record` with its `facts` padded by `n` ASCII bytes (one byte a character). */
export function padded(record: CallerEvidenceRecord, n: number): CallerEvidenceRecord {
  return { ...record, facts: { pad: 'x'.repeat(n) } } as unknown as CallerEvidenceRecord;
}

/**
 * `record` padded until it is exactly `target` bytes as `store` commits it. The padding survives every fitting
 * step, so a test chooses where fitting stops.
 */
export function paddedTo(store: StateStore, record: CallerEvidenceRecord, target: number): CallerEvidenceRecord {
  const base = committedBytesOf(store, padded(record, 0));
  if (target < base) throw new Error(`the record is already ${base} bytes, over ${target}`);
  const result = padded(record, target - base);
  if (committedBytesOf(store, result) !== target) throw new Error('padding did not land on the target');
  return result;
}
