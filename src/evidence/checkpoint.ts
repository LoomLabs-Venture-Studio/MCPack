/**
 * Checkpoints: the journal anchored outside itself (ADR-001 §4.4 "Checkpoints
 * anchor both chains", §4.5 "Checking against the checkpoint store", §4.8
 * startup check 4; ADR-004 decision 7, `Checkpoint`, `CheckpointStore`;
 * D-19-26; 19-FORMAT-DRAFT §6.1, §6.3, §9, §11.1; red team RT-02; plan 19-13).
 *
 * A checkpoint names a point of both chains: the journal record at `seq` and
 * its `head` hash, the evidence record at `evidenceSeq` and its
 * `evidenceHead`, the policy hash, and the hash setting for the records
 * after `seq`. The store keeps one chain of them per deployment, each naming
 * the one before it by digest (`prev`), and extends it only by
 * compare-and-append ({@link appendVerdict}).
 *
 * **At startup, in this order** (ADR-001 §4.5), when the sink keeps
 * checkpoints (`EvidenceSink.checkpoints`):
 * 1. **Read** the store's latest checkpoint L ({@link readStartupAnchor}),
 *    within {@link CHECKPOINT_READ_TIMEOUT_MS}. A read that fails, times out
 *    or answers something that isn't a checkpoint of this deployment refuses
 *    startup. It runs before the journal's write lock is taken.
 * 2. **Compare** ({@link StartupAnchor.verify}), inside the file store's
 *    `open`, after recovery and before this copy writes anything: the journal
 *    must not end before `L.seq` or its evidence chain before
 *    `L.evidenceSeq`, the records there must have L's hashes, and the setting
 *    for the records after `L.seq` must be L's. A refusal leaves the journal
 *    as recovery left it.
 * 3. **Extend** ({@link StartupAnchor.extend}), after the journal opened and
 *    before the drain sends anything: every `checkpoint` record after
 *    `L.seq` (a first checkpoint, a switch announcement, a restatement) is
 *    appended, each naming the one before. On a conflict the copy reads the
 *    store again and compares the journal with the new latest again (a full
 *    read), then goes on from it.
 *
 * **A store with no checkpoint for a journal that has records** refuses
 * startup (the store was reset, or names another deployment) unless the
 * operator confirms once that checkpoints are being enabled for an existing
 * journal: `config.evidence.enableCheckpointsAtSeq` set to the journal's last
 * seq, which the refusal prints. It then writes the state record
 * `mcpack/checkpoints-enabled` ({@link CHECKPOINTS_ENABLED_KEY}) and anchors
 * the journal's checkpoint records. A copy that verified it but skipped the
 * extend, because another copy held the drain duty, writes the record once
 * it takes that duty over ({@link writeCheckpointConfirmation}, 20-04).
 * Bound to the journal's last seq, a value left in the configuration
 * confirms nothing later.
 *
 * **While serving**, the drain anchors acknowledged evidence
 * ({@link createCheckpointer}): after the sink acknowledged a batch, at most
 * once every `checkpointIntervalMs`, and once more at a clean shutdown. A
 * routine checkpoint names the last acknowledged evidence record, so the
 * sink holds the record at its `evidenceSeq`. Nothing here is on a call's
 * path.
 *
 * **What it can't see:** records after the latest acknowledged checkpoint.
 * And a `local` store (the file sink's `checkpoints.jsonl`) is no tamper
 * alarm: whoever can rewrite the journal can rewrite it too (ADR-001 §4.8).
 *
 * @since v2.0 (Phase 19)
 */
import { createHash } from 'node:crypto';
import { canonicalise } from '../canonical.js';
import type { Digest } from '../crypto/digest.js';
import { refusedOnFence } from '../journal/duties.js';
import type { FileOps } from '../journal/fileops.js';
import { isHashSetting, parseDigest, type JournalRecord } from '../journal/format.js';
import { inspectJournal } from '../journal/recover.js';
import { describeValue } from '../roles.js';
import type { CommitBatch, CommitOptions, CommitResult, EvidenceRecord, HashSetting, Versioned } from '../state/store.js';
import type { Checkpoint, CheckpointStore } from './sink.js';

// ─── Constants ──────────────────────────────────────────────────────────────────

/** How long startup waits for the store's latest checkpoint (§11.1: 10 s). @since v2.0 (Phase 19) */
export const CHECKPOINT_READ_TIMEOUT_MS = 10_000;

/**
 * The state record of the one-time confirmation **[INTERNAL]**:
 * `{ v: 0, seq, evidenceSeq, ts }`, the journal's last seq and evidenceSeq
 * when checkpoints were enabled for it, and the gate time.
 *
 * @since v2.0 (Phase 19)
 */
export const CHECKPOINTS_ENABLED_KEY = 'mcpack/checkpoints-enabled';

/**
 * The deployment's last known anchor **[INTERNAL]** (20-04; carry 21):
 * `{ v: 0, seq }`, the highest seq of a checkpoint the store is known to
 * hold. Whichever copy learns of a higher one records it
 * ({@link recordAnchor}): startup, the drain's checkpoints, the compaction
 * duty when it reads the store. A compaction made while the store is away
 * carries it, so the `alarm_gap` its kept file may need at the raw-data
 * deadline names the stretch after it, not one from seq 1 (which a restart
 * refuses). The one-time confirmation clears it: the store it named was
 * replaced by an empty one.
 *
 * @since v2.0 (Phase 20)
 */
export const ANCHOR_KEY = 'mcpack/anchor';

/** How many times {@link recordAnchor} tries after a conflict. */
const ANCHOR_RECORD_TRIES = 3;

/** How many conflicts startup's extend step accepts before it refuses. @since v2.0 (Phase 19) */
export const MAX_STARTUP_CONFLICTS = 3;

/** Deployment IDs, as the manifest allows them (§5.2). */
const DEPLOYMENT_ID = /^[A-Za-z0-9._-]{1,64}$/;

const CHECKPOINT_KEYS: readonly string[] = Object.freeze(
  ['v', 'deployment', 'seq', 'head', 'evidenceSeq', 'evidenceHead', 'policyHash', 'setting', 'ts', 'prev'].sort(),
);

// ─── The last known anchor (20-04) ──────────────────────────────────────────────

/** The seq an {@link ANCHOR_KEY} record names, or null for anything else. @since v2.0 (Phase 20) */
export function readAnchorRecord(value: unknown): number | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const { v, seq } = value as Record<string, unknown>;
  return v === 0 && typeof seq === 'number' && Number.isSafeInteger(seq) && seq >= 0 ? seq : null;
}

/** What {@link recordAnchor} needs of the journal: a store's `get` and `commit`. @since v2.0 (Phase 20) */
export interface AnchorJournal {
  get(key: string, opts?: { readonly fresh?: boolean }): Promise<Versioned<unknown> | undefined>;
  commit(batch: CommitBatch, opts?: CommitOptions): Promise<CommitResult>;
}

/**
 * Records `seq` as the deployment's last known anchor ({@link ANCHOR_KEY}),
 * unless the record already names it or a later one: a compare-and-set,
 * tried again (reading afresh) after a conflict, `durable: false` (it rides
 * the next flush; a crash before it lands leaves an older anchor, and a
 * restart after a long outage is then refused, as before 20-04). Never
 * throws: a journal that refuses or fails leaves the record as it was.
 *
 * @since v2.0 (Phase 20)
 */
export async function recordAnchor(journal: AnchorJournal, seq: number): Promise<void> {
  for (let attempt = 0; attempt < ANCHOR_RECORD_TRIES; attempt += 1) {
    try {
      const found = await journal.get(ANCHOR_KEY, attempt === 0 ? undefined : { fresh: true });
      if ((readAnchorRecord(found?.value) ?? -1) >= seq) return;
      const written = await journal.commit({ expect: { [ANCHOR_KEY]: found?.version ?? 0 }, put: { [ANCHOR_KEY]: { v: 0, seq } } }, { durable: false });
      if (written.ok) return;
    } catch {
      return;
    }
  }
}

/**
 * The one-time confirmation's batch: its {@link CHECKPOINTS_ENABLED_KEY}
 * record, and the last known anchor cleared (it named the store this empty
 * one replaced; 20-04).
 */
function confirmationPut(enable: { readonly seq: number; readonly evidenceSeq: number }, ts: number): Record<string, unknown> {
  return { [CHECKPOINTS_ENABLED_KEY]: { v: 0, ...enable, ts }, [ANCHOR_KEY]: null };
}

/**
 * 20-04 (carry 11): writes the one-time confirmation's record for a copy
 * that verified it at startup but skipped the extend (another copy held the
 * drain duty), once this copy holds that duty: exactly once across copies.
 * The record is read afresh, and nothing is written when it already names
 * `enable.seq`; otherwise a compare-and-set, with `fence` (the drain duty's),
 * read again after a conflict on the record, at most three times. A commit
 * refused on the fence's key is reported to `fenceRefused` (carry 27: the
 * duty re-reads its epoch record at once) and not tried again with that
 * fence. Resolves true once the record names `enable.seq`, false when it
 * couldn't be written (this copy tries again before its drain's next send,
 * and whenever it takes the duty).
 *
 * @since v2.0 (Phase 20)
 */
export async function writeCheckpointConfirmation(
  journal: AnchorJournal,
  enable: { readonly seq: number; readonly evidenceSeq: number },
  ts: number,
  fence: Readonly<Record<string, number>>,
  fenceRefused?: (fence: Readonly<Record<string, number>>) => void,
): Promise<boolean> {
  for (let attempt = 0; attempt < ANCHOR_RECORD_TRIES; attempt += 1) {
    const found = await journal.get(CHECKPOINTS_ENABLED_KEY, { fresh: true });
    const value = found?.value;
    if (typeof value === 'object' && value !== null && (value as { seq?: unknown }).seq === enable.seq) return true;
    const written = await journal.commit({ expect: { ...fence, [CHECKPOINTS_ENABLED_KEY]: found?.version ?? 0 }, put: confirmationPut(enable, ts) });
    if (written.ok) return true;
    if (refusedOnFence(fence, written)) {
      fenceRefused?.(fence);
      return false;
    }
  }
  return false;
}

// ─── The checkpoint chain ───────────────────────────────────────────────────────

/**
 * The digest a checkpoint's successor names in `prev` (ADR-004 `Checkpoint.prev`):
 * the RFC 8785 canonical JSON of `cp`, hashed with the method `cp.setting`
 * names, as `<alg>:<lowercase hex>`.
 *
 * @since v2.0 (Phase 19)
 */
export function checkpointDigest(cp: Checkpoint): Digest {
  const alg = cp.setting.alg;
  return `${alg}:${createHash(alg).update(canonicalise(cp, { undefinedMembers: 'omit' }), 'utf8').digest('hex')}`;
}

/**
 * What a compare-and-append store does with `cp` when `top` is its latest
 * (ADR-004 `CheckpointStore.append`): `'equal'`, acknowledge again (the
 * same checkpoint, canonically); `'append'`, it extends `top` (`prev` is
 * `top`'s digest, or null on an empty store; `seq` greater; `evidenceSeq`
 * no smaller); `'conflict'` otherwise, the history unchanged. The file sink's
 * local store and the tests' reference store both follow it.
 *
 * @since v2.0 (Phase 19)
 */
export function appendVerdict(top: Checkpoint | null, cp: Checkpoint): 'append' | 'equal' | 'conflict' {
  if (top === null) return cp.prev === null ? 'append' : 'conflict';
  if (canonicalise(top, { undefinedMembers: 'omit' }) === canonicalise(cp, { undefinedMembers: 'omit' })) return 'equal';
  return cp.prev === checkpointDigest(top) && cp.seq > top.seq && cp.evidenceSeq >= top.evidenceSeq ? 'append' : 'conflict';
}

const isSeq = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;

/**
 * Why `value` isn't a valid {@link Checkpoint}, or null when it is: exactly
 * ADR-004's fields, `v` 0, a deployment ID as the manifest allows, `seq` and
 * `evidenceSeq` from 1 with `evidenceSeq` at most `seq`, well-formed digests
 * (the policy hash in SHA-384, §7), a `HashSetting`, a whole `ts`, and `prev`
 * a digest or null.
 *
 * Every answer is a fixed text: none quotes a key or value of `value`
 * (B-20-7), so a store may pass it on in its refusal.
 *
 * @since v2.0 (Phase 19)
 */
export function checkpointProblem(value: unknown): string | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return 'it is not an object';
  const cp = value as Record<string, unknown>;
  const keys = Object.keys(cp).sort();
  // Name by name: joined, one name holding a comma could stand in for two (20-RV-5).
  if (keys.length !== CHECKPOINT_KEYS.length || keys.some((key, i) => key !== CHECKPOINT_KEYS[i])) {
    return 'its fields are not exactly the ten Checkpoint fields';
  }
  if (cp['v'] !== 0) return 'v is not 0';
  if (typeof cp['deployment'] !== 'string' || !DEPLOYMENT_ID.test(cp['deployment'])) return 'deployment is not a deployment ID';
  if (!isSeq(cp['seq'])) return 'seq is not a whole number from 1';
  if (!isSeq(cp['evidenceSeq']) || cp['evidenceSeq'] > cp['seq']) return 'evidenceSeq is not a whole number from 1 to seq';
  if (parseDigest(cp['head']) === null) return 'head is not a digest';
  if (parseDigest(cp['evidenceHead']) === null) return 'evidenceHead is not a digest';
  if (parseDigest(cp['policyHash'])?.alg !== 'sha384') return 'policyHash is not a sha384 digest';
  if (!isHashSetting(cp['setting'])) return 'setting is not a hash setting';
  if (typeof cp['ts'] !== 'number' || !Number.isSafeInteger(cp['ts']) || cp['ts'] < 0) return 'ts is not a whole number of milliseconds';
  if (cp['prev'] !== null && parseDigest(cp['prev']) === null) return 'prev is neither null nor a digest';
  return null;
}

/** The setting as `sha384 c3/p1`. */
function settingText(s: HashSetting): string {
  return `${s.alg} ${s.contentKeyId}/${s.principalKeyId}`;
}

// ─── Messages (§11.1) **[DOCUMENTED]** ─────────────────────────────────────────

const WONT_START = "the gate won't start without comparing the journal with it.";

/** §11.1 "Checkpoint store unreachable": no answer within the timeout. @since v2.0 (Phase 19) */
export function checkpointStoreUnreachable(timeoutMs: number): string {
  return `MCPack: the checkpoint store didn't answer within ${timeoutMs / 1000} s; ${WONT_START}`;
}

/** The store's read failed (§11.1's unreachable case, with the store's own error). @since v2.0 (Phase 19) */
export function checkpointStoreFailed(error: unknown): string {
  const text = error instanceof Error ? error.message : describeValue(error);
  return `MCPack: the checkpoint store's read failed (${text}); ${WONT_START}`;
}

/** The store answered something that isn't a checkpoint. @since v2.0 (Phase 19) */
export function checkpointStoreInvalid(problem: string): string {
  return `MCPack: the checkpoint store's latest checkpoint isn't a valid checkpoint (${problem}); ${WONT_START}`;
}

/**
 * The store's latest is a later format (draft §2.4): its `v`, a whole number
 * other than 0, is named; it is a number the store returned, never text.
 *
 * @since v2.0 (Phase 20)
 */
export function checkpointVersionUnknown(version: number): string {
  return `MCPack: the checkpoint store's latest checkpoint has version ${version}, which this gate can't read (it reads version 0); ${WONT_START}`;
}

/** The store's latest names another deployment. @since v2.0 (Phase 19) */
export function checkpointOtherDeployment(theirs: string, mine: string): string {
  return (
    `MCPack: the checkpoint store's latest checkpoint is for the deployment "${theirs}", but this deployment is "${mine}": ` +
    "the store is configured for another deployment. Give each deployment its own store; the gate won't start until then."
  );
}

/**
 * §11.1 "Behind the checkpoint store", reworded (CTO, 2026-12-09; for the
 * board's 19-18 review): the same facts, the journal's last seq and the
 * store's latest checkpoint seq, with the paths that work. Signed off, its
 * second option was `mcpack journal accept-truncation`, which can't act here:
 * the journal isn't damaged, so there is nothing to cut.
 *
 * @since v2.0 (Phase 19)
 */
export function behindCheckpointStore(journalSeq: number, checkpointSeq: number): string {
  return (
    `MCPack: the journal ends at seq ${journalSeq}, but the checkpoint store's latest checkpoint is seq ${checkpointSeq}: ` +
    'an acknowledged tail was lost or an older journal was restored. ' +
    `Restore a backup taken after seq ${checkpointSeq}. If the loss is accepted instead, start the store's history again: ` +
    'give the deployment an empty checkpoint store (for the default file sink, move evidence/checkpoints.jsonl in the ' +
    'journal directory aside) and, for a store you configured, confirm once with config.evidence.enableCheckpointsAtSeq. ' +
    'See docs/evidence.md.'
  );
}

/** The evidence chain ends before the store's latest checkpoint (T-C4 (c)). @since v2.0 (Phase 19) */
export function evidenceBehindCheckpointStore(journalEvidenceSeq: number, checkpoint: Checkpoint): string {
  return (
    `MCPack: the journal's evidence chain ends at evidenceSeq ${journalEvidenceSeq}, but the checkpoint store's latest checkpoint ` +
    `(seq ${checkpoint.seq}) covers evidenceSeq ${checkpoint.evidenceSeq}: acknowledged evidence was removed from the journal. ` +
    `Restore a backup taken after seq ${checkpoint.seq}.`
  );
}

/** A record the store anchored has another hash in the journal (T-C4 (b)). @since v2.0 (Phase 19) */
export function rewrittenAtCheckpoint(chain: 'journal' | 'evidence', at: number, found: string, checkpoint: Checkpoint): string {
  const where = chain === 'journal' ? `record at seq ${at}` : `evidence record at evidenceSeq ${at}`;
  const expected = chain === 'journal' ? checkpoint.head : checkpoint.evidenceHead;
  return (
    `MCPack: the journal's ${where} has the hash ${found}, but the checkpoint store's latest checkpoint (seq ${checkpoint.seq}) ` +
    `names ${expected}: the journal was rewritten after the store anchored it. Restore a backup taken after seq ${checkpoint.seq}; ` +
    'mcpack journal verify <dir> --checkpoints <file> shows the first divergence from a local checkpoints.jsonl.'
  );
}

/** The setting for the records after the checkpoint's seq differs. @since v2.0 (Phase 19) */
export function settingDiffersAtCheckpoint(found: HashSetting | null, checkpoint: Checkpoint): string {
  return (
    `MCPack: the journal's hash setting after seq ${checkpoint.seq} is ${found === null ? 'none' : settingText(found)}, but the ` +
    `checkpoint store's latest checkpoint names ${settingText(checkpoint.setting)}: the journal's switch history was rewritten. ` +
    `Restore a backup taken after seq ${checkpoint.seq}.`
  );
}

/** The latest checkpoint is before the journal's first record (after compaction) and nothing verified the stretch (19-15). @since v2.0 (Phase 19) */
export function checkpointBeforeJournal(firstSeq: number, checkpoint: Checkpoint): string {
  return (
    `MCPack: the checkpoint store's latest checkpoint is seq ${checkpoint.seq}, before this journal's first record (seq ${firstSeq}), ` +
    `so the journal can't be compared with it. Restore a backup that holds seq ${checkpoint.seq}.`
  );
}

/** CK-3: a store with no checkpoint for a journal that has records (ADR-001 §4.8 check 4). @since v2.0 (Phase 19) */
export function emptyCheckpointStore(deployment: string, headSeq: number): string {
  return (
    `MCPack: the checkpoint store has no checkpoint for the deployment "${deployment}", but the journal already holds records ` +
    `up to seq ${headSeq}: the store was reset, or it names another deployment. If checkpoints are being enabled for this ` +
    `existing journal, confirm it once with config.evidence.enableCheckpointsAtSeq = ${headSeq}, start, then remove it.`
  );
}

/** CK-3: the confirmation names another seq than the journal's last. @since v2.0 (Phase 19) */
export function enableCheckpointsMismatch(given: number, headSeq: number): string {
  return (
    `MCPack: config.evidence.enableCheckpointsAtSeq is ${given}, but the journal's last seq is ${headSeq}: the confirmation ` +
    `must name the journal as it is now. If checkpoints are being enabled for this existing journal, set it to ${headSeq}.`
  );
}

/** Startup's extend step met too many conflicts. @since v2.0 (Phase 19) */
export function checkpointStoreKeepsChanging(conflicts: number): string {
  return (
    `MCPack: the checkpoint store's latest checkpoint changed ${conflicts} times while this copy extended it: another process ` +
    "appends checkpoints for this deployment. The gate won't start until the store's history is its own."
  );
}

/** The store's latest went back after a conflict. @since v2.0 (Phase 19) */
export function checkpointStoreWentBack(before: number, after: number): string {
  return (
    `MCPack: the checkpoint store's latest checkpoint went back from seq ${before} to seq ${after} while this copy extended it: ` +
    "a store that loses acknowledged checkpoints can't anchor the journal. The gate won't start."
  );
}

/** Startup couldn't get a checkpoint acknowledged. @since v2.0 (Phase 19) */
export function checkpointAppendFailed(seq: number, cause: string): string {
  return `MCPack: the checkpoint store didn't acknowledge the checkpoint at seq ${seq} (${cause}); the gate won't start until it holds it.`;
}

/**
 * `config.evidence` split for {@link readEnableCheckpointsAtSeq}: the value
 * without `enableCheckpointsAtSeq` (for `readEvidenceConfig`, which reads
 * §6.1's keys), and that key's value. Anything but a plain object with the
 * key is returned as it is, for `readEvidenceConfig` to judge.
 *
 * @since v2.0 (Phase 19)
 */
export function splitCheckpointConfirmation(evidence: unknown): { readonly rest: unknown; readonly enableAtSeq: unknown } {
  if (typeof evidence !== 'object' || evidence === null || Array.isArray(evidence) || !Object.hasOwn(evidence, 'enableCheckpointsAtSeq')) {
    return { rest: evidence, enableAtSeq: undefined };
  }
  const { enableCheckpointsAtSeq: enableAtSeq, ...rest } = evidence as Record<string, unknown>;
  return { rest, enableAtSeq };
}

/** `config.evidence.enableCheckpointsAtSeq`, validated: undefined or a whole number from 1. @since v2.0 (Phase 19) */
export function readEnableCheckpointsAtSeq(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (!isSeq(value)) {
    throw new Error(`MCPack: config.evidence.enableCheckpointsAtSeq must be the journal's last seq, a whole number from 1, but it is ${describeValue(value)}.`);
  }
  return value;
}

// ─── Reading the store ──────────────────────────────────────────────────────────

/**
 * Starts a timer that calls `fire` after `ms`; returns its cancel. The
 * default is `setTimeout`; tests inject one (the store-read timeout).
 *
 * @since v2.0 (Phase 19)
 */
export type CheckpointTimer = (ms: number, fire: () => void) => () => void;

const realTimer: CheckpointTimer = (ms, fire) => {
  const timer = setTimeout(fire, ms);
  timer.unref();
  return () => clearTimeout(timer);
};

/**
 * Runs `call` with a signal aborted after `ms`; rejects with `timedOut()`
 * then, or as soon as `outer` aborts (20-11a: a shutdown's deadline), even
 * when the call ignores its signal.
 */
async function withDeadline<T>(call: (signal: AbortSignal) => Promise<T>, ms: number, timer: CheckpointTimer, timedOut: () => Error, outer?: AbortSignal): Promise<T> {
  const controller = new AbortController();
  let cancel: (() => void) | undefined;
  let aborted: (() => void) | undefined;
  const deadline = new Promise<never>((_, reject) => {
    cancel = timer(ms, () => {
      const error = timedOut();
      controller.abort(error);
      reject(error);
    });
    if (outer !== undefined) {
      aborted = () => {
        const error = new Error('aborted at the shutdown deadline');
        controller.abort(error);
        reject(error);
      };
      if (outer.aborted) aborted();
      else outer.addEventListener('abort', aborted, { once: true });
    }
  });
  try {
    return await Promise.race([Promise.resolve().then(() => call(controller.signal)), deadline]);
  } finally {
    cancel!();
    if (aborted !== undefined) outer?.removeEventListener('abort', aborted);
  }
}

/** Options of {@link readLatestCheckpoint}. @since v2.0 (Phase 19) */
export interface ReadLatestOptions {
  readonly deployment: string;
  /** Default {@link CHECKPOINT_READ_TIMEOUT_MS}. */
  readonly timeoutMs?: number;
  readonly timer?: CheckpointTimer;
}

/**
 * The `v` of an object whose `v` is a whole number from 1: a checkpoint of a
 * later format (§2.4), whatever its other fields. Startup refuses it by name;
 * the file store's `latest` passes such a line on as it is, so it can.
 *
 * @internal
 */
export function laterCheckpointVersion(value: unknown): number | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const v = (value as { readonly v?: unknown }).v;
  return Number.isSafeInteger(v) && (v as number) >= 1 ? (v as number) : undefined;
}

/**
 * The store's latest checkpoint for `deployment`, or null; throws the
 * refusal when the read fails, times out, or answers something that isn't a
 * checkpoint of this deployment.
 *
 * @since v2.0 (Phase 19)
 */
export async function readLatestCheckpoint(store: CheckpointStore, options: ReadLatestOptions): Promise<Checkpoint | null> {
  const timeoutMs = options.timeoutMs ?? CHECKPOINT_READ_TIMEOUT_MS;
  const unreachable = new Error(checkpointStoreUnreachable(timeoutMs));
  let latest: unknown;
  try {
    latest = await withDeadline((signal) => store.latest(signal), timeoutMs, options.timer ?? realTimer, () => unreachable);
  } catch (error: unknown) {
    if (error === unreachable) throw error;
    throw new Error(checkpointStoreFailed(error));
  }
  if (latest === null) return null;
  // §2.4: a later format is refused by name; anything else that isn't a checkpoint, by checkpointProblem's fixed texts.
  const version = laterCheckpointVersion(latest);
  if (version !== undefined) throw new Error(checkpointVersionUnknown(version));
  const problem = checkpointProblem(latest);
  if (problem !== null) throw new Error(checkpointStoreInvalid(problem));
  const cp = latest as Checkpoint;
  if (cp.deployment !== options.deployment) throw new Error(checkpointOtherDeployment(cp.deployment, options.deployment));
  return cp;
}

// ─── Comparing a journal with checkpoints ───────────────────────────────────────

/**
 * How a journal differs from a checkpoint: it ends before its `seq`
 * (`behind`) or its `evidenceSeq` (`evidence_behind`); the record there has
 * another hash (`head`, `evidence_head`); the setting after `seq` differs
 * (`setting`); or the checkpoint is before the journal's first record
 * (`before_journal`, only after compaction).
 *
 * @since v2.0 (Phase 19)
 */
export type DivergenceKind = 'behind' | 'evidence_behind' | 'head' | 'evidence_head' | 'setting' | 'before_journal';

/** @since v2.0 (Phase 19) */
export interface Divergence {
  readonly kind: DivergenceKind;
  /** Its index in the list the matcher was given. */
  readonly index: number;
  readonly checkpoint: Checkpoint;
  /** What the journal has there: a seq (`behind`, `before_journal`), an evidenceSeq, a hash, a setting, or null. */
  readonly found: number | string | HashSetting | null;
  /** The §11.1-style refusal text. */
  readonly message: string;
}

interface Seen {
  head?: string;
  setting?: HashSetting | null;
  evidenceHead?: string;
}

/**
 * Compares a journal, read record by record ({@link observe}), with a list of
 * checkpoints. Holds only what the checkpoints name, never the records.
 *
 * @since v2.0 (Phase 19)
 */
export class CheckpointMatcher {
  readonly #checkpoints: readonly Checkpoint[];
  readonly #bySeq = new Map<number, number[]>();
  readonly #byEvidenceSeq = new Map<number, number[]>();
  readonly #seen: Seen[];
  #active: HashSetting | null = null;
  #firstSeq: number | null = null;
  #headSeq = 0;
  #evidenceSeq = 0;

  constructor(checkpoints: readonly Checkpoint[]) {
    this.#checkpoints = checkpoints;
    this.#seen = checkpoints.map(() => ({}));
    checkpoints.forEach((cp, i) => {
      (this.#bySeq.get(cp.seq) ?? this.#bySeq.set(cp.seq, []).get(cp.seq)!).push(i);
      (this.#byEvidenceSeq.get(cp.evidenceSeq) ?? this.#byEvidenceSeq.set(cp.evidenceSeq, []).get(cp.evidenceSeq)!).push(i);
    });
  }

  /** The next record of the journal, in order. */
  observe(record: JournalRecord): void {
    const seq = record.kind === 'evidence' ? record.record.seq : record.seq;
    this.#firstSeq ??= seq;
    this.#headSeq = seq;
    const hash = record.kind === 'evidence' ? record.record.hash : record.hash;
    if (record.kind === 'evidence') {
      const evidence = record.record as unknown as { readonly evidenceSeq: number; readonly phase: string; readonly nextHash?: HashSetting };
      if (evidence.phase === 'checkpoint') this.#active = evidence.nextHash!;
      this.#evidenceSeq = evidence.evidenceSeq;
      for (const i of this.#byEvidenceSeq.get(evidence.evidenceSeq) ?? []) this.#seen[i]!.evidenceHead = hash;
    }
    for (const i of this.#bySeq.get(seq) ?? []) {
      this.#seen[i]!.head = hash;
      this.#seen[i]!.setting = this.#active;
    }
  }

  /** The last seq and evidenceSeq observed (0 for none). */
  get headSeq(): number {
    return this.#headSeq;
  }

  get evidenceSeq(): number {
    return this.#evidenceSeq;
  }

  /** The first seq observed, or null. */
  get firstSeq(): number | null {
    return this.#firstSeq;
  }

  /** How checkpoint `i` differs from what was observed, or null when it matches. */
  divergenceOf(i: number): Divergence | null {
    const checkpoint = this.#checkpoints[i]!;
    const seen = this.#seen[i]!;
    const at = (kind: DivergenceKind, found: Divergence['found'], message: string): Divergence => ({ kind, index: i, checkpoint, found, message });
    if (this.#firstSeq !== null && checkpoint.seq < this.#firstSeq) return at('before_journal', this.#firstSeq, checkpointBeforeJournal(this.#firstSeq, checkpoint));
    if (this.#headSeq < checkpoint.seq) return at('behind', this.#headSeq, behindCheckpointStore(this.#headSeq, checkpoint.seq));
    if (this.#evidenceSeq < checkpoint.evidenceSeq) return at('evidence_behind', this.#evidenceSeq, evidenceBehindCheckpointStore(this.#evidenceSeq, checkpoint));
    if (seen.head !== checkpoint.head) return at('head', seen.head!, rewrittenAtCheckpoint('journal', checkpoint.seq, seen.head!, checkpoint));
    // An evidence record before the journal's first one (compaction) can't be compared; its seq record was.
    if (seen.evidenceHead !== undefined && seen.evidenceHead !== checkpoint.evidenceHead) {
      return at('evidence_head', seen.evidenceHead, rewrittenAtCheckpoint('evidence', checkpoint.evidenceSeq, seen.evidenceHead, checkpoint));
    }
    const setting = seen.setting ?? null;
    if (setting === null || canonicalise(setting, { undefinedMembers: 'omit' }) !== canonicalise(checkpoint.setting, { undefinedMembers: 'omit' })) return at('setting', setting, settingDiffersAtCheckpoint(setting, checkpoint));
    return null;
  }
}

/**
 * The journal at `journalPath` read once, read-only (the 19-04 verifier;
 * safe while copies write), and compared with `checkpoints`: the first
 * divergence in list order, or null. Damage stops the read where it is.
 *
 * @since v2.0 (Phase 19)
 */
export async function compareJournalFile(journalPath: string, fileOps: FileOps, checkpoints: readonly Checkpoint[]): Promise<Divergence | null> {
  const matcher = new CheckpointMatcher(checkpoints);
  await inspectJournal(journalPath, fileOps, {
    onBatch: ({ records }) => {
      for (const record of records) matcher.observe(record);
    },
  });
  for (let i = 0; i < checkpoints.length; i += 1) {
    const divergence = matcher.divergenceOf(i);
    if (divergence !== null) return divergence;
  }
  return null;
}

// ─── Building checkpoints ───────────────────────────────────────────────────────

/** A checkpoint at evidence record `record`, with `setting` after it. */
function checkpointAt(deployment: string, record: EvidenceRecord, setting: HashSetting, ts: number, prev: Checkpoint | null): Checkpoint {
  return Object.freeze({
    v: 0,
    deployment,
    seq: record.seq,
    head: record.hash,
    evidenceSeq: record.evidenceSeq,
    evidenceHead: record.hash,
    policyHash: record.policyHash,
    setting: Object.freeze({ alg: setting.alg, contentKeyId: setting.contentKeyId, principalKeyId: setting.principalKeyId }),
    ts,
    prev: prev === null ? null : checkpointDigest(prev),
  });
}

/** Appends `cp` within `timeoutMs`: the store's answer, or the failure's text. */
async function appendWithin(
  store: CheckpointStore,
  cp: Checkpoint,
  timeoutMs: number,
  timer: CheckpointTimer,
  outer?: AbortSignal,
): Promise<'ok' | 'conflict' | { readonly failed: string }> {
  try {
    const answer = await withDeadline((signal) => store.append(cp, signal), timeoutMs, timer, () => new Error(`no answer within ${timeoutMs / 1000} s`), outer);
    if (answer?.ok === true) return 'ok';
    if (answer?.ok === false && answer.reason === 'conflict') return 'conflict';
    return { failed: `it answered ${describeValue(answer)}` };
  } catch (error: unknown) {
    return { failed: error instanceof Error ? error.message : describeValue(error) };
  }
}

// ─── Startup: read, compare, extend ─────────────────────────────────────────────

/**
 * Options of {@link readStartupAnchor}.
 *
 * @since v2.0 (Phase 19)
 */
export interface StartupAnchorOptions extends ReadLatestOptions {
  readonly store: CheckpointStore;
  /**
   * Whether the operator declared the store (`config.evidence.sink.checkpoints`).
   * Only a declared store, empty for a journal that has records, needs the
   * one-time confirmation; the default file sink's local store, which is no
   * alarm, then starts anchoring the journal as it is.
   */
  readonly declared: boolean;
  /** `config.evidence.enableCheckpointsAtSeq`: the one-time confirmation (CK-3). */
  readonly enableAtSeq?: number;
}

/** What the file store tells {@link StartupAnchor.verify} about the recovered journal. @since v2.0 (Phase 19) */
export interface RecoveredJournal {
  readonly status: 'empty' | 'clean' | 'repaired';
  readonly headSeq: number;
  readonly evidenceSeq: number;
  /**
   * The latest checkpoint predates the journal's first record (a compaction snapshot), and the file store verified
   * that stretch: through compaction's kept file, a direct link, or an `alarm_gap` naming it (19-15).
   */
  readonly beforeJournal?: boolean;
}

/** What {@link StartupAnchor.extend} needs once the journal is open. @since v2.0 (Phase 19) */
export interface ExtendContext {
  /** Writes the confirmation's state record (the open file store's commit). */
  readonly commit: (put: Record<string, unknown>) => Promise<{ readonly ok: boolean }>;
  /** The journal file and its FileOps, for a full read after a conflict. */
  readonly journalPath: string;
  readonly fileOps: FileOps;
  /** The gate's time (the state record's `ts`). */
  readonly gateNow: () => number;
}

/**
 * Step 1 of startup's check (ADR-001 §4.5): read the store's latest
 * checkpoint, within the timeout. Steps 2 and 3 are the returned anchor's.
 *
 * @since v2.0 (Phase 19)
 */
export async function readStartupAnchor(options: StartupAnchorOptions): Promise<StartupAnchor> {
  return new StartupAnchor(options, await readLatestCheckpoint(options.store, options));
}

/**
 * One startup's comparison with the store, and the checkpoints it then
 * appends (module comment).
 *
 * @since v2.0 (Phase 19)
 */
export class StartupAnchor {
  readonly #options: StartupAnchorOptions;
  #latest: Checkpoint | null;
  #matcher: CheckpointMatcher;
  /** `checkpoint` records after the latest's seq, in order, with the setting after each. */
  readonly #pending: { readonly record: EvidenceRecord; readonly setting: HashSetting }[] = [];
  #enable: { readonly seq: number; readonly evidenceSeq: number } | null = null;
  /** Whether {@link extend} wrote the confirmation's record. */
  #confirmed = false;
  #verified = false;
  #appended = 0;
  #lastAppendedSeq: number | null = null;

  constructor(options: StartupAnchorOptions, latest: Checkpoint | null) {
    this.#options = options;
    this.#latest = latest;
    this.#matcher = new CheckpointMatcher(latest === null ? [] : [latest]);
  }

  /** The store's latest checkpoint as this copy last read or extended it. */
  get latest(): Checkpoint | null {
    return this.#latest;
  }

  /**
   * 20-04 (carry 11): the confirmation this copy verified and {@link extend}
   * didn't write (this copy skipped it: another copy held the drain duty),
   * or null. {@link writeCheckpointConfirmation} writes it once this copy
   * holds that duty.
   */
  get unwrittenConfirmation(): { readonly seq: number; readonly evidenceSeq: number } | null {
    return this.#confirmed ? null : this.#enable;
  }

  /** How many checkpoints {@link extend} appended, and the last one's seq (null for none): §8's counts start there. */
  get appended(): { readonly count: number; readonly lastSeq: number | null } {
    return { count: this.#appended, lastSeq: this.#lastAppendedSeq };
  }

  /** Each journal record, in order: those recovery read, then this copy's startup batch. */
  observe(record: JournalRecord): void {
    this.#matcher.observe(record);
    if (record.kind !== 'evidence' || record.record.phase !== 'checkpoint') return;
    const evidence = record.record as unknown as EvidenceRecord & { readonly nextHash: HashSetting };
    if (evidence.seq > (this.#latest?.seq ?? 0)) this.#pending.push({ record: evidence, setting: evidence.nextHash });
  }

  /**
   * Step 2, after recovery and before this copy writes: throws the refusal
   * when the journal is behind the latest checkpoint or diverges from it, or
   * when the store is empty for a journal that has records and the one-time
   * confirmation doesn't name its last seq.
   */
  verify(recovered: RecoveredJournal): void {
    const latest = this.#latest;
    if (latest === null) {
      // A new journal: its first checkpoint is this copy's to append. Otherwise the one-time confirmation (CK-3),
      // which a declared store needs and which, when given, must name the journal's last seq.
      const given = this.#options.enableAtSeq;
      if (recovered.status !== 'empty' && given !== undefined) {
        if (given !== recovered.headSeq) throw new Error(enableCheckpointsMismatch(given, recovered.headSeq));
        this.#enable = { seq: recovered.headSeq, evidenceSeq: recovered.evidenceSeq };
      } else if (recovered.status !== 'empty' && this.#options.declared) {
        throw new Error(emptyCheckpointStore(this.#options.deployment, recovered.headSeq));
      }
    } else {
      const divergence = this.#matcher.divergenceOf(0);
      if (divergence !== null && !(divergence.kind === 'before_journal' && recovered.beforeJournal === true)) throw new Error(divergence.message);
    }
    this.#verified = true;
  }

  /**
   * Step 3, once the journal is open: the confirmation's state record (when
   * it was given), then every `checkpoint` record after the latest's seq,
   * each appended as a compare-and-append naming the one before. On a
   * conflict: read again, compare the whole journal with the new latest,
   * and go on from it, at most {@link MAX_STARTUP_CONFLICTS} times. Resolves
   * with the store's latest; throws the refusal otherwise.
   */
  async extend(context: ExtendContext): Promise<Checkpoint | null> {
    if (!this.#verified) throw new Error("MCPack: internal: the checkpoint store's latest wasn't compared with the journal.");
    const { deployment } = this.#options;
    const timeoutMs = this.#options.timeoutMs ?? CHECKPOINT_READ_TIMEOUT_MS;
    const timer = this.#options.timer ?? realTimer;
    if (this.#enable !== null) {
      const written = await context.commit(confirmationPut(this.#enable, context.gateNow()));
      if (!written.ok) throw new Error('MCPack: internal: the journal refused the checkpoints-enabled record.');
      this.#confirmed = true;
    }
    let conflicts = 0;
    let next = 0;
    while (next < this.#pending.length) {
      const { record, setting } = this.#pending[next]!;
      const cp = checkpointAt(deployment, record, setting, record.ts, this.#latest);
      const answer = await appendWithin(this.#options.store, cp, timeoutMs, timer);
      if (answer === 'ok') {
        this.#latest = cp;
        this.#appended += 1;
        this.#lastAppendedSeq = cp.seq;
        next += 1;
        continue;
      }
      if (answer !== 'conflict') throw new Error(checkpointAppendFailed(cp.seq, answer.failed));
      conflicts += 1;
      if (conflicts > MAX_STARTUP_CONFLICTS) throw new Error(checkpointStoreKeepsChanging(MAX_STARTUP_CONFLICTS));
      // Read again, compare again (the whole journal, which now holds this copy's startup batch), go on from there.
      const before = this.#latest?.seq ?? 0;
      const again = await readLatestCheckpoint(this.#options.store, this.#options);
      if (again === null || again.seq < before) throw new Error(checkpointStoreWentBack(before, again?.seq ?? 0));
      const divergence = await compareJournalFile(context.journalPath, context.fileOps, [again]);
      if (divergence !== null) throw new Error(divergence.message);
      this.#latest = again;
      while (next < this.#pending.length && this.#pending[next]!.record.seq <= again.seq) next += 1;
    }
    return this.#latest;
  }
}

// ─── While serving: the drain's checkpoints ─────────────────────────────────────

/**
 * Options of {@link createCheckpointer}.
 *
 * @since v2.0 (Phase 19)
 */
export interface CheckpointerOptions {
  readonly store: CheckpointStore;
  readonly deployment: string;
  /** The active hash setting: the setting after every record this copy anchors. */
  readonly setting: HashSetting;
  /** `evidence.checkpointIntervalMs`: at most one append per interval. */
  readonly intervalMs: number;
  /** `evidence.sinkTimeoutMs`: an append or read slower than this is a failure. */
  readonly timeoutMs: number;
  /** The store's latest after startup. */
  readonly latest: Checkpoint | null;
  /** What startup appended ({@link StartupAnchor.appended}): §8's counts start there. */
  readonly appended?: { readonly count: number; readonly lastSeq: number | null };
  /** The gate's time (a checkpoint's `ts`). */
  readonly gateNow: () => number;
  /** After a conflict: the journal compared with the store's new latest; null when it matches. */
  readonly verify: (cp: Checkpoint) => Promise<Divergence | null>;
  /** The operator log; default `console.error`. */
  readonly log?: (line: string) => void;
  /**
   * 20-04: the store holds `cp` (appended, or adopted after a conflict): the
   * deployment's last known anchor ({@link recordAnchor}). Awaited; a throw
   * is ignored.
   */
  readonly onAnchored?: (cp: Checkpoint) => void | Promise<void>;
  /** A monotonic millisecond clock for the interval; default `performance.now`. */
  readonly now?: () => number;
  readonly timer?: CheckpointTimer;
}

/**
 * The drain's checkpoints (module comment).
 *
 * @since v2.0 (Phase 19)
 */
export interface Checkpointer {
  /** The sink acknowledged evidence through `record`, and the position is recorded. */
  acked(record: EvidenceRecord): void;
  /**
   * A clean shutdown (20-11a; draft §5.1 step 6): the interval's timer
   * cancelled; an append in flight waited for until `deadline` (the
   * checkpointer's `now()`), and aborted then; then at most one attempt at
   * the newest acknowledged record, only with time left (its timeout the
   * smaller of `timeoutMs` and the time left; aborted at `deadline`), and
   * after a conflict nothing is read or tried again. Then nothing more.
   * Every call returns the first call's promise.
   */
  close(options?: { readonly deadline?: number }): Promise<void>;
  /**
   * §8's checkpoint fields, this copy's: the checkpoints it appended (startup's
   * included), the appends that failed or met a conflict, and the seq of the
   * last one it appended (null until it appends one, as `lastAckAt`).
   */
  metrics(): { readonly checkpoints: number; readonly checkpointFailures: number; readonly lastCheckpointSeq: number | null };
}

/** The operator line when the store holds a checkpoint this journal doesn't match. @since v2.0 (Phase 19) */
export function checkpointDivergedWhileServing(message: string): string {
  return `${message.replace(/^MCPack: /, 'MCPack: the checkpoint store moved on: ')} This copy appends no more checkpoints; the next start refuses.`;
}

/**
 * The drain's checkpoints (module comment): after acknowledged evidence, at
 * most every `intervalMs`, and once at {@link Checkpointer.close}.
 *
 * @since v2.0 (Phase 19)
 */
export function createCheckpointer(options: CheckpointerOptions): Checkpointer {
  const now = options.now ?? (() => performance.now());
  const timer = options.timer ?? realTimer;
  const log = options.log ?? ((line: string) => console.error(line));
  let anchored = options.latest;
  /** The newest acknowledged record not yet anchored, and its checkpoint once built (kept, so a retry is the same checkpoint). */
  let candidate: { readonly record: EvidenceRecord; built?: Checkpoint } | null = null;
  let lastAppendAt = Number.NEGATIVE_INFINITY;
  let cancel: (() => void) | undefined;
  let running: Promise<void> | undefined;
  /** The append in flight's abort (20-11a: the shutdown's deadline aborts it). */
  let attempt: AbortController | undefined;
  let failed = false;
  let closed = false;
  let closing: Promise<void> | undefined;
  const counts = { checkpoints: options.appended?.count ?? 0, checkpointFailures: 0 };
  /** The seq of the last checkpoint this copy appended (§8 `lastCheckpointSeq`, like `lastAckAt`: this copy's). */
  let lastAppendedSeq = options.appended?.lastSeq ?? null;

  const newer = (record: EvidenceRecord): boolean => record.seq > (anchored?.seq ?? 0) && record.evidenceSeq >= (anchored?.evidenceSeq ?? 0);

  /** 20-04: tell the journal the store holds `cp`. */
  const learned = async (cp: Checkpoint): Promise<void> => {
    try {
      await options.onAnchored?.(cp);
    } catch {
      // Ignored: the anchor recorded stays the older one (see recordAnchor).
    }
  };

  /**
   * One append of the candidate; on a conflict, read the store again and compare. The shutdown's attempt
   * (`last`, 20-11a) has the time left as its timeout, and reads nothing again after a conflict.
   */
  const appendOnce = async (last?: { readonly timeoutMs: number }): Promise<void> => {
    const pending = candidate!;
    pending.built ??= checkpointAt(options.deployment, pending.record, options.setting, options.gateNow(), anchored);
    const controller = new AbortController();
    attempt = controller;
    let answer: Awaited<ReturnType<typeof appendWithin>>;
    try {
      answer = await appendWithin(options.store, pending.built, last?.timeoutMs ?? options.timeoutMs, timer, controller.signal);
    } finally {
      if (attempt === controller) attempt = undefined;
    }
    lastAppendAt = now();
    if (answer === 'ok') {
      anchored = pending.built;
      counts.checkpoints += 1;
      lastAppendedSeq = anchored.seq;
      if (candidate === pending) candidate = null;
      await learned(anchored);
      return;
    }
    counts.checkpointFailures += 1;
    if (answer !== 'conflict' || last !== undefined) return;
    let latest: Checkpoint | null;
    try {
      latest = await readLatestCheckpoint(options.store, { deployment: options.deployment, timeoutMs: options.timeoutMs, timer });
    } catch {
      return;
    }
    const divergence = latest === null ? null : await options.verify(latest);
    if (latest === null || divergence !== null) {
      failed = true;
      log(checkpointDivergedWhileServing(divergence?.message ?? checkpointStoreWentBack(anchored?.seq ?? 0, 0)));
      return;
    }
    anchored = latest;
    // The next attempt names the new latest; a candidate it already covers is dropped.
    if (candidate !== null) candidate = newer(candidate.record) ? { record: candidate.record } : null;
    await learned(latest);
  };

  const run = (): void => {
    cancel = undefined;
    running = appendOnce().finally(() => {
      running = undefined;
      schedule();
    });
  };

  const schedule = (): void => {
    if (candidate === null || failed || closed || cancel !== undefined || running !== undefined) return;
    cancel = timer(Math.max(0, lastAppendAt + options.intervalMs - now()), run);
  };

  /** Whether `work` settles by `deadline` (`now()`), timed with the checkpointer's timer; never rejects. */
  const settlesBy = (work: Promise<unknown>, deadline: number): Promise<boolean> => {
    const settled = work.then(
      () => true,
      () => true,
    );
    if (deadline === Number.POSITIVE_INFINITY) return settled;
    return new Promise<boolean>((resolve) => {
      const stop = timer(Math.max(0, deadline - now()), () => resolve(false));
      void settled.then(() => {
        stop();
        resolve(true);
      });
    });
  };

  return {
    acked(record: EvidenceRecord): void {
      if (failed || closed || !newer(record) || (candidate !== null && record.seq <= candidate.record.seq)) return;
      candidate = { record };
      schedule();
    },
    close(closeOptions: { readonly deadline?: number } = {}): Promise<void> {
      closing ??= (async () => {
        closed = true;
        cancel?.();
        cancel = undefined;
        const deadline = closeOptions.deadline ?? Number.POSITIVE_INFINITY;
        // An append in flight, until the deadline; aborted then, with nothing tried after it.
        if (running !== undefined && !(await settlesBy(running, deadline))) {
          attempt?.abort();
          return;
        }
        const left = deadline - now();
        if (candidate === null || failed || left <= 0) return;
        await appendOnce({ timeoutMs: Math.min(options.timeoutMs, left) });
      })();
      return closing;
    },
    metrics() {
      return { ...counts, lastCheckpointSeq: lastAppendedSeq };
    },
  };
}

// ─── checkpoints.jsonl ──────────────────────────────────────────────────────────

/**
 * A `checkpoints.jsonl` file read: its checkpoints in order, and whether its
 * last line was incomplete (an append that never completed, so never
 * acknowledged, and ignored).
 *
 * @since v2.0 (Phase 19)
 */
export interface CheckpointsFile {
  readonly checkpoints: readonly Checkpoint[];
  readonly tornLine: boolean;
}

/**
 * Reads `checkpoints.jsonl` **[DOCUMENTED]** (§6.3; this plan defines it)
 * line by line: UTF-8, one {@link Checkpoint} per line as its canonical
 * JSON, each line ended by `\n`, in append order; blank lines are skipped.
 * The first checkpoint's `prev` is null and each later one's is the digest
 * of the one before ({@link checkpointDigest}); `seq` rises and
 * `evidenceSeq` never falls, all for one deployment. A last line without its
 * `\n` is an append that never completed (never acknowledged) and is
 * ignored. Only the previous checkpoint is held, so a long file streams.
 *
 * @since v2.0 (Phase 19)
 */
export class CheckpointsFileReader {
  #previous: Checkpoint | null = null;
  #lines = 0;

  /** The next complete line (without its `\n`): the checkpoint, null for a blank line, or the problem with its 1-based line. */
  line(text: string): Checkpoint | null | { readonly line: number; readonly problem: string } {
    this.#lines += 1;
    if (text === '') return null;
    const at = (problem: string) => ({ line: this.#lines, problem });
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      return at('not JSON');
    }
    const problem = checkpointProblem(value);
    if (problem !== null) return at(problem);
    const cp = value as Checkpoint;
    if (canonicalise(cp, { undefinedMembers: 'omit' }) !== text) return at('not in canonical JSON (RFC 8785)');
    const before = this.#previous;
    if (appendVerdict(before, cp) !== 'append') {
      return at(before === null ? 'the first checkpoint names a predecessor' : "it doesn't extend the line before (prev, seq or evidenceSeq)");
    }
    if (before !== null && cp.deployment !== before.deployment) return at(`it names the deployment "${cp.deployment}", not "${before.deployment}"`);
    this.#previous = cp;
    return cp;
  }

  /** The 1-based number of the last line read. */
  get lines(): number {
    return this.#lines;
  }
}

/**
 * A `checkpoints.jsonl` file read whole: its checkpoints in order, and
 * whether its last line was incomplete.
 *
 * @since v2.0 (Phase 19)
 */
export interface CheckpointsFile {
  readonly checkpoints: readonly Checkpoint[];
  readonly tornLine: boolean;
}

/**
 * `checkpoints.jsonl` text parsed whole ({@link CheckpointsFileReader}'s
 * rules), or the first problem with its 1-based line.
 *
 * @since v2.0 (Phase 19)
 */
export function parseCheckpointsFile(text: string): CheckpointsFile | { readonly line: number; readonly problem: string } {
  const lines = text.split('\n');
  const torn = lines.pop() !== '';
  const reader = new CheckpointsFileReader();
  const checkpoints: Checkpoint[] = [];
  for (const line of lines) {
    const read = reader.line(line);
    if (read === null) continue;
    if ('problem' in read) return read;
    checkpoints.push(read);
  }
  return { checkpoints, tornLine: torn };
}

/**
 * What a divergence is, in a line for `mcpack journal verify --checkpoints`
 * **[DOCUMENTED]**.
 *
 * @since v2.0 (Phase 19)
 */
export function divergenceDescription(d: Divergence): string {
  const cp = d.checkpoint;
  switch (d.kind) {
    case 'behind':
      return `the journal ends at seq ${String(d.found)}, before the checkpoint's seq ${cp.seq}`;
    case 'evidence_behind':
      return `the journal's evidence chain ends at evidenceSeq ${String(d.found)}, before the checkpoint's evidenceSeq ${cp.evidenceSeq}`;
    case 'head':
      return `the record at seq ${cp.seq} has the hash ${String(d.found)}, but the checkpoint names ${cp.head}`;
    case 'evidence_head':
      return `the evidence record at evidenceSeq ${cp.evidenceSeq} has the hash ${String(d.found)}, but the checkpoint names ${cp.evidenceHead}`;
    case 'setting':
      return `the hash setting after seq ${cp.seq} is ${d.found === null ? 'none' : settingText(d.found as HashSetting)}, but the checkpoint names ${settingText(cp.setting)}`;
    case 'before_journal':
      return `the checkpoint's seq ${cp.seq} is before the journal's first record (seq ${String(d.found)})`;
  }
}
