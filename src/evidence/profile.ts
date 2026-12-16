/**
 * The evidence profile (ADR-004 decision 7; board decision 14;
 * 19-FORMAT-DRAFT §3.2, §5): what an evidence record may disclose in clear.
 *
 * - `minimal`: keyed hashes only. `facts` is null and `args` and `meta`
 *   absent, so nothing derived from the arguments appears unkeyed.
 * - `facts` (the default): the facts the rulebook declares for the tool,
 *   computed by the gate (the target, the measure and its unit, the effect,
 *   the cumulative usage, `mixedScript`, `nonAscii`); `args` absent; `meta`
 *   without `values` and `redacted` (names, counts and a keyed hash only).
 * - `raw`: the declared facts, the arguments (`args`) and `meta` whole, an
 *   explicit opt-in.
 *
 * **One enforcement point.** {@link withEvidenceProfile} applies the profile
 * to every evidence record as the gate's store commits it, so no writer can
 * disclose more than the profile allows. Writers read the profile only to
 * skip work it would discard: facts under `minimal`, arguments outside `raw`.
 *
 * **Facts** are the hold view's computation (`holdFacts`, the facts an
 * approver sees) bounded by its truncation rule (`fitFacts`;
 * `PERSISTED_LIMITS.factsBytes`, 1 KiB). A held call keeps the hold's own
 * facts, where the target is mandatory and facts that don't fit deny the
 * call (ADR-001 §4.6). Every other record bounds them instead, so a call that
 * would run anyway is never refused for its evidence: any string fact may be
 * shortened to its `TruncatedFact`, and when they still don't fit (an `each`
 * target with many elements) the element facts become one `target` fact, the
 * `TruncatedFact` of the canonical JSON array of the elements, in order.
 *
 * **Arguments** under `raw` are a fresh copy of the call's canonical form,
 * on the records that decide a call once its arguments parsed (`authorized`,
 * `held`, `denied`) and on `plan` records; never on records about its
 * outcome. A record they would push past the record limit is fitted first
 * (`fitRecord`, contracts draft §5.3: the profile is applied, then measured);
 * one that still doesn't fit is refused by the store like any other
 * (`record_too_large`).
 *
 * @since v2.0 (Phase 19)
 */
import { canonicalise } from '../canonical.js';
import { PERSISTED_LIMITS } from '../contracts.js';
import type { MetaEvidence } from '../contracts.js';
import { fitFacts, truncatedFact } from '../approver/hold-view.js';
import { holdFacts } from '../holds/admit.js';
import type { LoadedKeyRing } from '../keys/provider.js';
import type { Manifest } from '../manifest/manifest.js';
import type { StagedCall } from '../pipeline/stages.js';
import type { NormalisedToolRule } from '../rulebook/types.js';
import { mapEvidence } from '../state/records.js';
import type { Facts, StateStore } from '../state/store.js';

/**
 * What evidence records may disclose (ADR-004 decision 7): the manifest's
 * `evidence.profile` (19-FORMAT-DRAFT §5.2).
 *
 * @since v2.0 (Phase 19)
 */
export type EvidenceProfile = Manifest['evidence']['profile'];

/** The default (board decision 14), when the manifest names none or there is no manifest. */
export const DEFAULT_EVIDENCE_PROFILE: EvidenceProfile = 'facts';

const NONE: ReadonlySet<string> = new Set();
const jsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), 'utf8');
const isTargetFact = (key: string): boolean => key === 'target' || key.startsWith('target.');

/**
 * The declared facts of a call that isn't held, bounded to
 * `PERSISTED_LIMITS.factsBytes` (see the module comment), or null when its
 * target can't be read. Truncated values are keyed with the content key.
 *
 * @since v2.0 (Phase 19)
 */
export function callFacts(rule: NormalisedToolRule | undefined, call: StagedCall, contentRing: LoadedKeyRing): Facts | null {
  const facts = holdFacts(rule, call);
  if (facts === undefined) return null;
  const fitted = fitFacts(facts, NONE, contentRing);
  if (fitted !== undefined) return fitted;
  // Too many target elements: one keyed hash binds them all, in order.
  const elements = Object.keys(facts).filter(isTargetFact).map((key) => facts[key]);
  const target = truncatedFact(contentRing, canonicalise(elements));
  const rest = Object.fromEntries(Object.entries(facts).filter(([key]) => !isTargetFact(key)));
  // What `"target":<fact>,` adds; the rest is non-target facts, each string shortened if need be, so it always fits.
  const room = PERSISTED_LIMITS.factsBytes - jsonBytes({ target }) + 1;
  return Object.freeze({ ...fitFacts(rest, NONE, contentRing, room)!, target });
}

/**
 * A call's arguments for the `raw` profile: a fresh copy of its canonical
 * form, never the object a tool receives.
 *
 * @since v2.0 (Phase 19)
 */
export function rawArgs(call: { readonly canonicalArgs: string }): unknown {
  return JSON.parse(call.canonicalArgs);
}

/**
 * `store`, except that every caller record a batch writes discloses only
 * what `profile` allows: under `minimal` its `facts` become null and `args`
 * and `meta` are dropped; under `facts`, `args` is dropped and `meta` keeps
 * its names, count and hash, without `meta.values` and `meta.redacted`
 * (contracts draft 3.5); `raw` changes nothing. Gate records carry none of
 * them and pass unchanged.
 *
 * @since v2.0 (Phase 19)
 */
export function withEvidenceProfile(store: StateStore, profile: EvidenceProfile): StateStore {
  if (profile === 'raw') return store;
  return mapEvidence(store, (record) => {
    if (!('principalKey' in record)) return record;
    const dropFacts = profile === 'minimal' && record.facts !== null;
    const meta = metaFor(profile, record.meta);
    if (!dropFacts && !Object.hasOwn(record, 'args') && meta === record.meta) return record;
    const { args: _args, meta: _meta, ...rest } = record;
    return Object.freeze({
      ...rest,
      facts: profile === 'minimal' ? null : record.facts,
      ...(meta === undefined ? {} : { meta }),
    }) as typeof record;
  }, true);
}

/** A record's `meta` as `profile` (not `raw`) allows it: none under `minimal`; under `facts`, without its values. */
function metaFor(profile: Exclude<EvidenceProfile, 'raw'>, meta: MetaEvidence | undefined): MetaEvidence | undefined {
  if (meta === undefined || profile === 'minimal') return undefined;
  if (!Object.hasOwn(meta, 'values') && !Object.hasOwn(meta, 'redacted')) return meta;
  const { values: _values, redacted: _redacted, ...kept } = meta;
  return Object.freeze(kept);
}
