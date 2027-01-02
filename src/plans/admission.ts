/**
 * Admission limits for plans and plan holds (ADR-003 §3; D-18-18; RT-15).
 *
 * Counters are kept per person (`userKey`, so a second OAuth client of the
 * same person resets nothing) and deployment-wide, in the state store, and
 * change only in the same compare-and-set batch that creates the plan:
 *
 * - open plans per person (pending or approved and unexpired), default 32;
 * - pending holds per person, a plan hold counting for at least 15 minutes
 *   whatever its plan's expiry, default 32;
 * - creation rate per person, 60 a minute in bursts of up to 20, taken by
 *   every declare, approved or refused (R1-B-15);
 * - above-cap plan requests per person in 24 hours, the limit taken from the
 *   caller's role table, else the `'*'` table (FU-16), default 3. Only a plan
 *   held because it asks above its caps counts; an engine hold within the
 *   caps doesn't;
 * - open plans and pending holds deployment-wide, default 10,000.
 *
 * Over a limit: the generic `Plan denied.`, nothing created, and evidence
 * naming the limit. A refusal takes a creation-rate token too; once none is
 * left, the first refusal is recorded and later ones write nothing until a
 * token is taken again, so refusals can't grow the evidence without bound.
 * FU-12: auto-approved plans that expire unused are
 * counted per person; a burst of them over the configured count raises the
 * `plan.unused_burst` evidence rule and a metric.
 *
 * Every function here is pure: it reads a record and returns the next one.
 *
 * @since v2.0 (Phase 18)
 */
import type { AdmissionLimits, NormalisedRulebook } from '../rulebook/types.js';
import { DEFAULT_ADMISSION } from '../rulebook/types.js';

/** A plan hold counts toward the pending-hold limit for at least this long (ADR-003 §3). */
export const PLAN_HOLD_MIN_COUNT_MS = 15 * 60 * 1000;
/** The above-cap window (ADR-003 §3). */
export const ABOVE_CAP_WINDOW_MS = 24 * 3600 * 1000;
/** Default above-cap requests per person in the window (FU-16). */
export const DEFAULT_ABOVE_CAP_PER_DAY = 3;
/** Deployment-wide counting granularity: an entry counts until the end of its hour. */
const BUCKET_MS = 3600 * 1000;
/** The bucket of an entry that counts until `until`. */
const bucketOf = (until: number): string => String(Math.ceil(until / BUCKET_MS) * BUCKET_MS);

/**
 * The FU-12 setting: `count` auto-approved plans expiring unused within
 * `windowMs` is a burst. Internal; default 10 in one hour.
 *
 * @since v2.0 (Phase 18)
 */
export interface UnusedBurstSetting {
  readonly count: number;
  readonly windowMs: number;
}

/** @since v2.0 (Phase 18) */
export const DEFAULT_UNUSED_BURST: UnusedBurstSetting = Object.freeze({ count: 10, windowMs: 3600 * 1000 });

/** The evidence rule that names a refusing limit. */
export type AdmissionRule =
  | 'plan.rate_limit'
  | 'plan.open_limit'
  | 'plan.pending_hold_limit'
  | 'plan.above_cap_limit'
  | 'plan.deployment_limit';

/** One open plan of a person: its key, expiry, and whether it was approved by rule. */
export interface OpenPlanEntry {
  readonly key: string;
  readonly expiresAt: number;
  readonly auto: boolean;
}

/**
 * An above-cap request that created a hold: when it was made. One that a clock reset moved ({@link userAtReset}) has both,
 * from when it counts and when it was made.
 */
export type AboveCapEntry = number | readonly [from: number, made: number];

/** From when an above-cap request counts. */
const countsFrom = (entry: AboveCapEntry): number => (typeof entry === 'number' ? entry : entry[0]);

/**
 * A person's admission record.
 *
 * @since v2.0 (Phase 18)
 */
export interface UserAdmission {
  readonly open: readonly OpenPlanEntry[];
  /** For each pending plan hold, the instant it stops counting. */
  readonly holds: readonly number[];
  /**
   * Token bucket: tokens left at `at`. `dry`: a refusal without a token was
   * recorded; later ones write nothing until a token is taken again.
   */
  readonly rate: { readonly tokens: number; readonly at: number; readonly dry?: boolean };
  /** Above-cap requests that created a hold. */
  readonly aboveCap: readonly AboveCapEntry[];
  /** Expiry instants of auto-approved plans that expired unused (FU-12). */
  readonly unused: readonly number[];
}

/** The deployment-wide record: per hour bucket end, entries counting until then. */
export interface DeploymentAdmission {
  readonly buckets: Readonly<Record<string, number>>;
}

/** @since v2.0 (Phase 18) */
export const EMPTY_USER: UserAdmission = Object.freeze({
  open: Object.freeze([]),
  holds: Object.freeze([]),
  rate: Object.freeze({ tokens: -1, at: 0 }),
  aboveCap: Object.freeze([]),
  unused: Object.freeze([]),
});

/** @since v2.0 (Phase 18) */
export const EMPTY_DEPLOYMENT: DeploymentAdmission = Object.freeze({ buckets: Object.freeze({}) });

/**
 * The admission limits for a role: the rulebook's, with the role's
 * overrides (FU-16), and its above-cap limit from the role's cap table, else
 * `'*'`'s, else 3. A role table without `aboveCapPerDay` takes `'*'`'s, so a
 * stricter `'*'` setting is never loosened.
 *
 * @since v2.0 (Phase 18)
 */
export function limitsFor(
  rulebook: NormalisedRulebook | undefined,
  role: string | undefined,
): AdmissionLimits & { readonly aboveCapPerDay: number } {
  const base = rulebook?.admission ?? DEFAULT_ADMISSION;
  const perRole =
    rulebook !== undefined && role !== undefined && Object.hasOwn(rulebook.admission.perRole, role)
      ? rulebook.admission.perRole[role]
      : undefined;
  const own =
    rulebook !== undefined && role !== undefined && Object.hasOwn(rulebook.planCaps, role) ? rulebook.planCaps[role] : undefined;
  const star = rulebook?.planCaps['*'];
  // Optional in the rulebook: a table that leaves it out falls back to '*', then to the default.
  const aboveCapOf = (table: { readonly aboveCapPerDay?: number } | undefined): number | undefined => table?.aboveCapPerDay;
  return Object.freeze({
    openPlans: perRole?.openPlans ?? base.openPlans,
    pendingHolds: perRole?.pendingHolds ?? base.pendingHolds,
    perMinute: perRole?.perMinute ?? base.perMinute,
    burst: perRole?.burst ?? base.burst,
    deploymentWide: perRole?.deploymentWide ?? base.deploymentWide,
    aboveCapPerDay: aboveCapOf(own) ?? aboveCapOf(star) ?? DEFAULT_ABOVE_CAP_PER_DAY,
  });
}

/**
 * Drop what no longer counts at `now`: expired open plans, holds past their
 * count, above-cap requests older than 24 hours, unused-plan instants older
 * than the burst window. An auto-approved plan that expired and `isUsed`
 * says was never used joins `unused`.
 *
 * @since v2.0 (Phase 18)
 */
export function pruneUser(
  user: UserAdmission,
  now: number,
  isUsed: (key: string) => boolean,
  burst: UnusedBurstSetting,
): UserAdmission {
  const open: OpenPlanEntry[] = [];
  const unused = user.unused.filter((at) => at > now - burst.windowMs);
  for (const entry of user.open) {
    if (entry.expiresAt > now) open.push(entry);
    else if (entry.auto && !isUsed(entry.key) && entry.expiresAt > now - burst.windowMs) unused.push(entry.expiresAt);
  }
  return {
    open,
    holds: user.holds.filter((until) => until > now),
    rate: user.rate,
    aboveCap: user.aboveCap.filter((entry) => countsFrom(entry) > now - ABOVE_CAP_WINDOW_MS),
    unused,
  };
}

/** The deployment record without buckets that ended at or before `now`, and its count. */
export function pruneDeployment(deployment: DeploymentAdmission, now: number): { record: DeploymentAdmission; count: number } {
  const buckets: Record<string, number> = {};
  let count = 0;
  for (const [end, n] of Object.entries(deployment.buckets)) {
    if (Number(end) > now) {
      buckets[end] = n;
      count += n;
    }
  }
  return { record: { buckets }, count };
}

/**
 * Tokens in the bucket at `now`; a fresh record starts full. A request can be judged after one that came later (it waited
 * for an engine, or lost to another copy): its older `now` refills nothing, and the record keeps the later time, so no
 * moment refills the bucket twice.
 */
function tokensAt(user: UserAdmission, limits: AdmissionLimits, now: number): number {
  if (user.rate.tokens < 0) return limits.burst;
  const refill = ((now - user.rate.at) * limits.perMinute) / 60_000;
  return Math.min(limits.burst, user.rate.tokens + Math.max(0, refill));
}

/** The store-key prefix of a person's admission record in enforce mode. @since v2.0 (Phase 21) */
export const USER_ADMISSION_PREFIX = 'admission/user/';

/** The store-key prefix of a person's admission record in watch mode (21A-18; A-16). @since v2.0 (Phase 21) */
export const WATCH_USER_ADMISSION_PREFIX = 'admission/watch/user/';

/**
 * The deployment-wide admission record of a watch copy's plans (21A-19; A-16): its own key, so a watch plan never takes
 * enforce's capacity (`admission/deployment`).
 *
 * @since v2.0 (Phase 21)
 */
export const WATCH_DEPLOYMENT_ADMISSION_KEY = 'admission/watch/deployment';

/**
 * A person's admission record with the carried old ones added (19-15): every
 * listed instant counts, and the creation rate has the fewest tokens of any.
 * For decisions only; {@link pruneCarried} gives it the old records.
 *
 * @since v2.0 (Phase 19)
 */
export function mergeAdmission(user: UserAdmission, older: readonly UserAdmission[], limits: AdmissionLimits, now: number): UserAdmission {
  let rate = user.rate;
  let tokens = tokensAt(user, limits, now);
  for (const old of older) {
    const t = tokensAt(old, limits, now);
    if (t < tokens) {
      tokens = t;
      rate = { tokens: t, at: Math.max(now, rate.at, old.rate.at) };
    }
  }
  return {
    ...user,
    open: [...user.open, ...older.flatMap((o) => o.open)],
    holds: [...user.holds, ...older.flatMap((o) => o.holds)],
    aboveCap: [...user.aboveCap, ...older.flatMap((o) => o.aboveCap)],
    unused: [...user.unused, ...older.flatMap((o) => o.unused)],
    rate,
  };
}

/**
 * The carried records as they stand at `now` (21A-18; G21A-R3-2): each pruned with {@link pruneUser}, every carried plan
 * taken as used, so an expired carried plan is neither counted nor turned into a new unused-burst instant. The balance is
 * kept as stored.
 *
 * @since v2.0 (Phase 21)
 */
export function pruneCarried(older: readonly UserAdmission[], now: number, burst: UnusedBurstSetting): UserAdmission[] {
  return older.map((old) => pruneUser(old, now, () => true, burst));
}

/**
 * The record a decision writes after it took a token (21A-18; C21A-R3-6): the active record `own` with its own lists, and
 * the merged bucket after the token (`mergedTokens - 1` at `now`, `mergedTokens` the fewest of the active and every
 * carried record). The carried lists stay in their old-key records, read only, until they end.
 *
 * @since v2.0 (Phase 21)
 */
export function withMergedBalance(own: UserAdmission, merged: UserAdmission): UserAdmission {
  return { ...own, rate: merged.rate };
}

/**
 * Take one creation-rate token for a declare, approved or refused (R1-B-15):
 * the record with one token fewer, or undefined when none is left.
 *
 * @since v2.0 (Phase 18)
 */
export function takeToken(user: UserAdmission, limits: AdmissionLimits, now: number): UserAdmission | undefined {
  const tokens = tokensAt(user, limits, now);
  return tokens < 1 ? undefined : { ...user, rate: { tokens: tokens - 1, at: Math.max(now, user.rate.at) } };
}

/**
 * The limits of every role a person's record can be read with: the rulebook's own, and each role's. One person can come
 * with another role tomorrow.
 *
 * @since v2.0 (Phase 22)
 */
export function everyLimit(rulebook: NormalisedRulebook | undefined): readonly AdmissionLimits[] {
  return [undefined, ...Object.keys(rulebook?.admission.perRole ?? {})].map((role) => limitsFor(rulebook, role));
}

/**
 * Whether the record limits nobody at `at`, nor at any later time: nothing in it counts, its last token was taken by then,
 * and the bucket is full for each of `limits`. Every function here then answers as it does for no record
 * ({@link EMPTY_USER}), so the record can be deleted. An auto-approved plan inside the unused-burst window keeps it, used or
 * not: only the copy that saw the call knows. A bucket that never refills (`perMinute: 0`) keeps it for good.
 *
 * @since v2.0 (Phase 22)
 */
export function isSpentAdmission(user: UserAdmission, at: number, limits: readonly AdmissionLimits[], burst: UnusedBurstSetting): boolean {
  const left = pruneUser(user, at, () => false, burst);
  if (left.open.length + left.holds.length + left.aboveCap.length + left.unused.length > 0) return false;
  return user.rate.at <= at && limits.every((limit) => tokensAt(user, limit, at) >= limit.burst);
}

/**
 * The record after a refusal without a token was recorded: later refusals
 * write nothing until a token is taken again (R1-B-15).
 *
 * @since v2.0 (Phase 18)
 */
export function markDry(user: UserAdmission): UserAdmission {
  return { ...user, rate: { ...user.rate, dry: true } };
}

/**
 * What one plan adds: whether it is held, whether it asks above its caps
 * (only that counts toward the above-cap limit; an engine hold within the caps
 * doesn't), its expiry, and its store key.
 */
export interface Admit {
  readonly key: string;
  readonly expiresAt: number;
  readonly held: boolean;
  readonly aboveCap: boolean;
  readonly now: number;
  /**
   * Whether the entry is an auto-approved plan, which counts toward the unused-burst alert when it expires unused.
   * Default: not held. A watch plan is never held (it weighs 1 and holds nothing) and is auto only when enforce would
   * have approved it (21A-19).
   */
  readonly auto?: boolean | undefined;
}

/**
 * Admit one plan against the pruned records, or name the limit that refuses
 * it. Order: deployment-wide, rate, open plans, then for a held plan the
 * above-cap and pending-hold limits.
 *
 * @since v2.0 (Phase 18)
 */
export function admit(
  user: UserAdmission,
  deployment: { record: DeploymentAdmission; count: number },
  limits: AdmissionLimits & { readonly aboveCapPerDay: number },
  plan: Admit,
):
  | { readonly ok: true; readonly user: UserAdmission; readonly deployment: DeploymentAdmission }
  | { readonly ok: false; readonly rule: AdmissionRule } {
  const { now } = plan;
  const adds = plan.held ? 2 : 1;
  if (deployment.count + adds > limits.deploymentWide) return { ok: false, rule: 'plan.deployment_limit' };
  const tokens = tokensAt(user, limits, now);
  if (tokens < 1) return { ok: false, rule: 'plan.rate_limit' };
  if (user.open.length + 1 > limits.openPlans) return { ok: false, rule: 'plan.open_limit' };
  let holds = user.holds;
  let aboveCap = user.aboveCap;
  const buckets: Record<string, number> = { ...deployment.record.buckets };
  const count = (until: number): void => {
    const end = bucketOf(until);
    buckets[end] = (buckets[end] ?? 0) + 1;
  };
  count(plan.expiresAt);
  if (plan.held) {
    if (plan.aboveCap && user.aboveCap.length + 1 > limits.aboveCapPerDay) return { ok: false, rule: 'plan.above_cap_limit' };
    if (user.holds.length + 1 > limits.pendingHolds) return { ok: false, rule: 'plan.pending_hold_limit' };
    const until = Math.max(plan.expiresAt, now + PLAN_HOLD_MIN_COUNT_MS);
    holds = [...holds, until];
    if (plan.aboveCap) aboveCap = [...aboveCap, now];
    count(until);
  }
  return {
    ok: true,
    user: {
      open: [...user.open, { key: plan.key, expiresAt: plan.expiresAt, auto: plan.auto ?? !plan.held }],
      holds,
      rate: { tokens: tokens - 1, at: Math.max(now, user.rate.at) },
      aboveCap,
      unused: user.unused,
    },
    deployment: { buckets },
  };
}

/**
 * D-18-49: an approved hold, call or plan, stops counting toward the
 * person's pending-hold limit when it is approved. The record with one entry
 * for `until` taken out, the instant the hold was counting until (a call
 * hold's `expiresAt`, a plan hold's `countsUntil`); entries with the same
 * instant are interchangeable. Unchanged when there is none (already past
 * and pruned). A denied or expired hold is never released: it keeps counting
 * until its original end (a plan hold at least
 * {@link PLAN_HOLD_MIN_COUNT_MS}), so refused requests can't be churned to
 * dodge the limit. The one exception is {@link giveBack}.
 *
 * @since v2.0 (Phase 18)
 */
export function releaseHold(user: UserAdmission, until: number): UserAdmission {
  const at = user.holds.indexOf(until);
  if (at === -1) return user;
  return { ...user, holds: [...user.holds.slice(0, at), ...user.holds.slice(at + 1)] };
}

/** What one item that a startup ended gives its person back ({@link giveBack}). @since v2.0 (Phase 21) */
export interface AdmissionReturn {
  /** A plan's store key: its entry in `open`. */
  readonly planKey?: string;
  /** The instant a waiting hold was counting until: one entry in `holds`. */
  readonly until?: number;
  /** When an above-cap request was made: one entry in `aboveCap`. */
  readonly aboveCapAt?: number;
}

/**
 * The exception to D-18-49 (21B draft §5.5): an item ended because the operator's change made it unusable stops counting
 * at once, so its person can ask again; an agent can't cause one. The record without the item's own entries, one of each
 * at most; unchanged (the same object) when none is there, already past and pruned. The creation rate, the unused plans
 * and the deployment-wide count stay as they are.
 *
 * @since v2.0 (Phase 21)
 */
export function giveBack(user: UserAdmission, item: AdmissionReturn): UserAdmission {
  const open = user.open.filter((entry) => entry.key !== item.planKey);
  const { holds } = item.until === undefined ? user : releaseHold(user, item.until);
  const at = item.aboveCapAt === undefined ? -1 : user.aboveCap.findIndex((entry) => (typeof entry === 'number' ? entry : entry[1]) === item.aboveCapAt);
  if (open.length === user.open.length && holds === user.holds && at === -1) return user;
  return { ...user, open, holds, aboveCap: user.aboveCap.filter((_, i) => i !== at) };
}

/** What a clock reset takes back: the gate's time goes from `mark`, the old high-water mark, to no earlier than `to`. */
export interface ResetRange {
  readonly mark: number;
  readonly to: number;
}

/**
 * A person's record as a clock reset leaves it: every time in (`to`, `mark`] becomes `to`. A plan or hold that had ended by
 * the mark stays ended, and what the person did during the jump limits them as if they had done it at `to`, not until the
 * real clock gets to the jump's time: the creation rate refills from `to` on, with the tokens it had, and an above-cap
 * request counts for a day from `to`. Times after the mark are those of plans and holds still open; they stay. The same
 * object when nothing changes.
 *
 * @since v2.0 (Phase 22)
 */
export function userAtReset(user: UserAdmission, { mark, to }: ResetRange): UserAdmission {
  const jumped = (at: number): boolean => at > to && at <= mark;
  const low = (at: number): number => (jumped(at) ? to : at);
  const times = [...user.open.map((entry) => entry.expiresAt), ...user.holds, user.rate.at, ...user.aboveCap.map(countsFrom), ...user.unused];
  if (!times.some(jumped)) return user;
  return {
    ...user,
    open: user.open.map((entry) => ({ ...entry, expiresAt: low(entry.expiresAt) })),
    holds: user.holds.map(low),
    rate: { ...user.rate, at: low(user.rate.at) },
    // With when it was made, by which an item ended later finds it (`giveBack`).
    aboveCap: user.aboveCap.map((entry) => (jumped(countsFrom(entry)) ? [to, typeof entry === 'number' ? entry : entry[1]] : entry)),
    unused: user.unused.map(low),
  };
}

/** The record with its above-cap requests as times alone: shorter, but {@link giveBack} no longer finds one that was moved. */
export function withoutMade(user: UserAdmission): UserAdmission {
  return { ...user, aboveCap: user.aboveCap.map(countsFrom) };
}

/**
 * The deployment-wide record as a clock reset leaves it. An entry counts until the end of its hour, which would now come
 * later by the whole jump, also for what had ended by the mark. So of each bucket stays what `people`, the records it
 * counts, still have open after the mark. The same object when nothing changes.
 *
 * @since v2.0 (Phase 22)
 */
export function deploymentAtReset(deployment: DeploymentAdmission, people: readonly UserAdmission[], mark: number): DeploymentAdmission {
  const open: Record<string, number> = {};
  for (const user of people) {
    for (const until of [...user.open.map((entry) => entry.expiresAt), ...user.holds]) {
      if (until > mark) open[bucketOf(until)] = (open[bucketOf(until)] ?? 0) + 1;
    }
  }
  const buckets: Record<string, number> = {};
  let changed = false;
  for (const [end, n] of Object.entries(deployment.buckets)) {
    const left = Math.min(n, open[end] ?? 0);
    if (left > 0) buckets[end] = left;
    changed ||= left !== n;
  }
  return changed ? { buckets } : deployment;
}

/**
 * FU-12: whether the person's unused auto-approved plans make a burst. On a
 * burst the caller records the evidence and the metric and clears `unused`,
 * so one burst alerts once.
 *
 * @since v2.0 (Phase 18)
 */
export function isUnusedBurst(user: UserAdmission, burst: UnusedBurstSetting): boolean {
  return user.unused.length >= burst.count;
}
