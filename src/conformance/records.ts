/**
 * Chained evidence records for the conformance suite (contracts draft §3.2
 * `sampleEvidenceRecords`, §3.3 `SampleRecordOptions`; D-20-06).
 *
 * The records are chained by core's own journal chain (`prepareRecord`,
 * `JournalChain.seal`): the writer's path, with its shape, tag and chain
 * checks. So they carry real hashes on both chains, exactly as a journal
 * would hold them, and pass `verifyEvidenceChain`. State records are chained
 * between them, as in a journal, so a record's `seq` and its `evidenceSeq`
 * differ.
 *
 * The record builders below moved here from `test/support/journal-builder.ts`
 * (D-20-06), which imports them back; only {@link sampleEvidenceRecords} is
 * public, through the suite.
 *
 * @since v2.0 (Phase 20)
 */
import type { Digest, HashAlg, KeyedDigest } from '../crypto/digest.js';
import { JournalChain, prepareRecord, type EvidenceBody, type UnchainedRecord } from '../journal/chain.js';
import { HEX_LENGTH, isHashSetting, type JournalRecord } from '../journal/format.js';
import type { EvidenceRecord, HashSetting } from '../state/store.js';
import { booleanOption, deepFreeze, integerOption, readOptionsRecord, seedOption } from './contexts.js';
import { BASE_NOW, seeded } from './seeded.js';
import type { Seeded } from './seeded.js';

// ── The record builders (moved from test/support/journal-builder.ts) ────────

/** The default setting: SHA-384, content key c1, principal key p1. */
export const SETTING: HashSetting = Object.freeze({ alg: 'sha384', contentKeyId: 'c1', principalKeyId: 'p1' });

/** A policy hash (always SHA-384, §7). */
export const POLICY_HASH: Digest = `sha384:${'4b'.repeat(48)}`;

/** The first batch's header time in the journal tests. */
export const T0 = 1_765_270_000_000;

function fillHex(alg: HashAlg, fill: string): string {
  return fill.repeat(Math.ceil(HEX_LENGTH[alg] / fill.length)).slice(0, HEX_LENGTH[alg]);
}

/** A well-formed digest of `alg` (not a real hash). */
export function digestTag(alg: HashAlg, fill = 'd8'): Digest {
  return `${alg}:${fillHex(alg, fill)}`;
}

/** A well-formed keyed digest of `alg` under `keyId` (not a real HMAC). */
export function keyedTag(alg: HashAlg, keyId: string, fill = '7e'): KeyedDigest {
  return `hmac-${alg}:${keyId}:${fillHex(alg, fill)}`;
}

/** An evidence record before it is chained (`v` 0 and the fields given). */
export function unchainedEvidence(record: Record<string, unknown>): UnchainedRecord {
  return { kind: 'evidence', record: { v: 0, ...record } as EvidenceBody };
}

/** The deployment's first record. */
export function firstCheckpoint(setting: HashSetting = SETTING, ts = T0): UnchainedRecord {
  return unchainedEvidence({ ts, phase: 'checkpoint', decisionId: 'cp_first', policyHash: POLICY_HASH, reason: 'first', nextHash: setting });
}

export function stateRecord(key: string, value: unknown): UnchainedRecord {
  return { kind: 'state', key, value };
}

/** A caller evidence record whose tags all fit `setting`. */
export function callRecord(
  setting: HashSetting,
  decisionId: string,
  options: { readonly phase?: string; readonly holdId?: string | null; readonly ts?: number; readonly extra?: Record<string, unknown> } = {},
): UnchainedRecord {
  return unchainedEvidence({
    ts: options.ts ?? T0,
    phase: options.phase ?? 'authorized',
    decisionId,
    policyHash: POLICY_HASH,
    principalKey: keyedTag(setting.alg, setting.principalKeyId, 'c3'),
    role: 'support-agent',
    tool: 'refund_payment',
    argHash: keyedTag(setting.alg, setting.contentKeyId, 'a1'),
    outcome: 'allow',
    rulesFired: [],
    planId: null,
    holdId: options.holdId ?? null,
    facts: { amount: 4200 },
    ...options.extra,
  });
}

// ── Seeded samples ───────────────────────────────────────────────────────────

/** The most records {@link sampleEvidenceRecords} makes at once. */
export const MAX_SAMPLE_RECORDS = 1_000_000;
/** The largest clock step back {@link sampleEvidenceRecords} takes: a day. */
const MAX_STEP_BACK_MS = 86_400_000;
/** The key O3 adds to every caller record (§3.3). No MCPack record ever uses it. */
export const PROBE_FIELD = 'conformanceProbe';

/**
 * `sampleEvidenceRecords`' options (docs/contracts.md §14.3).
 *
 * @since v2.0 (Phase 20)
 */
export interface SampleRecordOptions {
  readonly seed?: number;
  readonly setting?: HashSetting; // default { alg: 'sha384', contentKeyId: 'c1', principalKeyId: 'p1' }
  /** Make ts go back by this many ms at the middle record (a clock reset), as O2 uses. */
  readonly clockStepBackMs?: number;
  /** Add `"conformanceProbe": 1` to every caller record, inside both chains, as O3 uses. No MCPack record ever uses this key. */
  readonly probeField?: boolean;
}

/** What to make (internal): `count` records, or records until their JSON reaches `minBytes`. */
export interface SampleSpec {
  readonly count?: number;
  readonly minBytes?: number;
  readonly seed: number;
  readonly setting: HashSetting;
  readonly clockStepBackMs: number;
  readonly probeField: boolean;
}

/** A chained sample (internal): every journal record (state ones included) in seq order, and the evidence ones. */
export interface ChainedSample {
  readonly journal: readonly JournalRecord[];
  readonly records: readonly EvidenceRecord[];
  readonly setting: HashSetting;
  /** The evidence records' JSON in UTF-8 bytes, as the drain measures them. */
  readonly bytes: number;
}

const PHASES = [
  { phase: 'authorized', outcome: 'allow' },
  { phase: 'completed', outcome: 'allow' },
  { phase: 'denied', outcome: 'deny' },
  { phase: 'held', outcome: 'hold' },
] as const;
const SAMPLE_TOOLS = ['refund_payment', 'send_email', 'delete_rows', 'ping'] as const;
const SAMPLE_ROLES = ['support-agent', 'agent', 'lead', null] as const;

const randomHex = (r: Seeded, alg: HashAlg): string => Buffer.from(r.bytes(HEX_LENGTH[alg] / 2)).toString('hex');
const randomId = (r: Seeded, prefix: string): string => `${prefix}${Buffer.from(r.bytes(16)).toString('base64url')}`;

/** One seeded caller record whose tags fit `setting`. */
function sampleCaller(r: Seeded, setting: HashSetting, ts: number, probe: boolean): UnchainedRecord {
  const { phase, outcome } = r.pick(PHASES);
  return unchainedEvidence({
    ts,
    phase,
    decisionId: randomId(r, 'dec_'),
    policyHash: POLICY_HASH,
    principalKey: `hmac-${setting.alg}:${setting.principalKeyId}:${randomHex(r, setting.alg)}`,
    role: r.pick(SAMPLE_ROLES),
    tool: r.pick(SAMPLE_TOOLS),
    argHash: r.chance(0.9) ? `hmac-${setting.alg}:${setting.contentKeyId}:${randomHex(r, setting.alg)}` : null,
    outcome,
    rulesFired: outcome === 'allow' ? [] : [outcome === 'deny' ? 'sample.deny' : 'sample.hold'],
    planId: r.chance(0.3) ? randomId(r, 'pln_') : null,
    holdId: outcome === 'hold' ? randomId(r, 'hold_') : null,
    facts: r.chance(0.7) ? { amount: r.int(100_000), currency: r.pick(['eur', 'usd', 'gbp']) } : null,
    ...(probe ? { [PROBE_FIELD]: 1 } : {}),
  });
}

/**
 * Chain a seeded sample (internal): the deployment's first checkpoint, then
 * caller records, each after zero or one state record, through core's chain.
 * Stops at `count` evidence records, or once their JSON reaches `minBytes`.
 * Every record returned is deep-frozen.
 */
export function chainSample(spec: SampleSpec): ChainedSample {
  const r = seeded(spec.seed);
  const { setting } = spec;
  const alg = setting.alg;
  // The record at which ts steps back: the middle one, when there is a step and a record before it.
  const step = spec.count !== undefined && spec.count >= 2 && spec.clockStepBackMs > 0 ? Math.floor(spec.count / 2) : -1;
  let chain = JournalChain.empty();
  const journal: JournalRecord[] = [];
  const records: EvidenceRecord[] = [];
  let bytes = 0;
  let ts = BASE_NOW;
  let batch = 0;
  const done = (): boolean => (spec.count !== undefined ? records.length >= spec.count : bytes >= spec.minBytes!);
  while (!done()) {
    const index = records.length;
    const unchained: UnchainedRecord[] = [];
    if (index === 0) {
      unchained.push(firstCheckpoint(setting, ts));
    } else {
      ts = index === step ? ts - spec.clockStepBackMs : ts + 1 + r.int(1000);
      if (r.chance(0.5)) unchained.push(stateRecord(`usage/${randomId(r, 'u_')}`, { used: r.int(10_000) }));
      unchained.push(sampleCaller(r, setting, ts, spec.probeField));
    }
    // Header times only rise: a step back in `ts` is not a step back of the journal's clock.
    const sealed = chain.seal(
      unchained.map((u) => prepareRecord(u, alg)),
      { time: BASE_NOW + batch, writer: 1 },
    );
    chain = sealed.next;
    batch += 1;
    for (const record of sealed.records) {
      deepFreeze(record);
      journal.push(record);
      if (record.kind !== 'evidence') continue;
      const evidence = record.record as unknown as EvidenceRecord;
      records.push(evidence);
      bytes += Buffer.byteLength(JSON.stringify(evidence), 'utf8');
    }
  }
  return Object.freeze({ journal: Object.freeze(journal), records: Object.freeze(records), setting, bytes });
}

/** `setting`: a hash setting, copied and frozen; default {@link SETTING}. */
function settingOption(value: unknown): HashSetting {
  if (value === undefined) return SETTING;
  if (!isHashSetting(value)) {
    throw new TypeError('MCPack: options.setting must be a hash setting { alg, contentKeyId, principalKeyId }: alg sha256, sha384 or sha512, and two key IDs.');
  }
  return Object.freeze({ alg: value.alg, contentKeyId: value.contentKeyId, principalKeyId: value.principalKeyId });
}

/**
 * `count` valid, chained evidence records (both chains, real hashes), seeded;
 * for a sink's own tests (docs/contracts.md §14.2). The first is the
 * deployment's first checkpoint, which every evidence chain starts with; the
 * rest are caller records. Between them, state records take journal `seq`s
 * the sink never sees, so `seq` and `evidenceSeq` differ. Every record, and
 * the result, are deep-frozen; each passes `verifyEvidenceChain` with the
 * returned `setting`.
 *
 * - `seed` (default 1): the same seed gives the same records.
 * - `setting` (default `{ alg: 'sha384', contentKeyId: 'c1', principalKeyId: 'p1' }`): the hash method and key IDs
 *   of every hash and tag.
 * - `clockStepBackMs` (default 0, at most a day): `ts` goes back by this much at the middle record, a clock
 *   reset (O2). With a `count` of 1 there is no step; otherwise `ts` only rises.
 * - `probeField` (default false): every caller record carries `"conformanceProbe": 1`, inside both chains (O3).
 *
 * `count` is a whole number from 1 to 1,000,000. Invalid input throws
 * `MCPack: …`.
 *
 * @since v2.0 (Phase 20)
 */
export function sampleEvidenceRecords(count: number, options?: SampleRecordOptions): { readonly records: readonly EvidenceRecord[]; readonly setting: HashSetting } {
  if (typeof count !== 'number' || !Number.isInteger(count) || count < 1 || count > MAX_SAMPLE_RECORDS) {
    throw new TypeError('MCPack: sampleEvidenceRecords needs a count: a whole number from 1 to 1,000,000.');
  }
  const o = readOptionsRecord(options, 'sampleEvidenceRecords', ['seed', 'setting', 'clockStepBackMs', 'probeField']);
  const sample = chainSample({
    count,
    seed: seedOption(o.seed),
    setting: settingOption(o.setting),
    clockStepBackMs: integerOption(o.clockStepBackMs, 'clockStepBackMs', 0, MAX_STEP_BACK_MS, 0),
    probeField: booleanOption(o.probeField, 'probeField', false),
  });
  return Object.freeze({ records: sample.records, setting: sample.setting });
}
