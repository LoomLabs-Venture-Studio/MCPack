/**
 * Evidence sinks and the `evidence` configuration (ADR-004 decision 7,
 * `EvidenceSink`; ADR-001 §4.4; D-19-24, D-19-25; 19-FORMAT-DRAFT §6.1,
 * §10; plan 19-09).
 *
 * Every evidence record is first written to the journal, durably, before its
 * decision takes effect (board Q2 (a)). A sink is where records end up: the
 * drain (`src/evidence/drain.ts`) reads them from the journal after the
 * position the sink last acknowledged, sends them in batches and records the
 * new position. The **buffer** is the evidence in the journal the sink hasn't
 * acknowledged (`src/evidence/buffer.ts`); D9 decides what happens when it
 * can't grow.
 *
 * **Acknowledgement by `evidenceSeq`** (D-19-24; ADR-004 change-log item 22):
 * `write` resolves with `ackedThroughSeq`, the highest `evidenceSeq` the sink
 * holds durably, never a journal `seq`. A replay after a crash can send
 * records the sink already holds; a sink skips them (idempotent by
 * `evidenceSeq`).
 *
 * Without a configured sink, the reference file sink
 * ({@link fileEvidenceSink}, `src/evidence/file-sink.ts`) writes under
 * `<journal.dir>/evidence/`.
 *
 * @since v2.0 (Phase 19)
 */
import { describeValue } from '../roles.js';
import type { Digest, EvidenceRecord, HashSetting } from '../state/store.js';
import { fileSinkReopen } from './file-sink.js';

// ─── ADR-004's contracts **[PUBLIC, STABLE]** ──────────────────────────────────

/**
 * One checkpoint in the checkpoint store (ADR-001 §4.5, ADR-004 decision 7).
 * The store keeps one chain of checkpoints per deployment: each names the one
 * before it, so the gate can extend the chain only from the latest, which it
 * reads and verifies its journal against at startup before it appends
 * anything (19-13).
 *
 * @since v2.0 (Phase 19)
 */
export interface Checkpoint {
  readonly v: 0;
  /** Deployment ID from configuration. The store keeps one chain per deployment and answers reads only for it. */
  readonly deployment: string;
  /** Journal chain: the sequence number of the last record covered, and that record's `hash`. */
  readonly seq: number;
  readonly head: Digest;
  /** Evidence-only chain: the `evidenceSeq` of the last evidence record covered, and that record's `hash`. */
  readonly evidenceSeq: number;
  readonly evidenceHead: Digest;
  readonly policyHash: Digest;
  /** The setting for every record after `seq`: the new one on a switch announcement, otherwise the active one. Never weaker than the previous checkpoint's (decision 9). */
  readonly setting: HashSetting;
  readonly ts: number;
  /** Digest of the RFC 8785 canonical JSON of the checkpoint this one extends, in the method that checkpoint's `setting` names; null only on the deployment's first checkpoint. */
  readonly prev: Digest | null;
}

/**
 * Where tamper evidence comes from: a store the operator can't rewrite
 * (decision 7). Both calls are authenticated with the sink adapter's own
 * credentials and scoped to one deployment. A store that can only append
 * blindly doesn't qualify.
 *
 * @since v2.0 (Phase 19)
 */
export interface CheckpointStore {
  /** Where the store keeps checkpoints, as its adapter is configured. Only 'remote' counts as the off-machine tamper alarm (ADR-001 §4.8), which is never a basis for enforce mode; the reference file sink is 'local'. */
  readonly location: 'local' | 'remote';
  /**
   * Compare-and-append. The store accepts `cp` only if `cp.prev` is the digest of its latest checkpoint for the
   * deployment (null when it has none), `cp.seq` is greater than that checkpoint's and `cp.evidenceSeq` no smaller;
   * a `cp` equal to its latest is acknowledged again. Otherwise it answers 'conflict' and keeps its history unchanged.
   * Resolving `ok: true` is the acknowledgement.
   */
  append(cp: Checkpoint, signal: AbortSignal): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: 'conflict' }>;
  /** The latest checkpoint the store acknowledged for this deployment, or null. The gate reads it at startup before it appends anything (ADR-001 §4.5). */
  latest(signal: AbortSignal): Promise<Checkpoint | null>;
}

/**
 * Where records end up. Core's durable local buffer (the journal) writes and
 * fsyncs each record before its decision takes effect; the drain sends them
 * to the sink asynchronously and records what the sink acknowledged. A sink
 * must tolerate replays of records it already acknowledged (idempotent by
 * `evidenceSeq`). It can verify the evidence-only chain (`evidenceSeq`,
 * `evidencePrev`) of what it holds by itself, with `verifyEvidenceChain`.
 *
 * **`ackedThroughSeq` is an `evidenceSeq`** (D-19-24): the highest one the
 * sink holds durably, after this batch. It never moves back: a lower answer
 * than an earlier one is ignored, and an answer above the batch's last
 * record counts as that record.
 *
 * `write` gets at most 1 MiB of records at a time, in `evidenceSeq` order and
 * contiguous after what the sink acknowledged. A call that takes longer than
 * `evidence.sinkTimeoutMs`, throws or rejects is a failure: the drain aborts
 * `signal` and sends the same records again later, with backoff.
 *
 * @since v2.0 (Phase 19)
 */
export interface EvidenceSink {
  readonly name: string;
  write(batch: readonly EvidenceRecord[], signal: AbortSignal): Promise<{ readonly ackedThroughSeq: number }>;
  /** Present only when the sink keeps checkpoints (decision 7). Without it there is no tamper evidence, and a switch isn't anchored outside. */
  readonly checkpoints?: CheckpointStore;
  close(): Promise<void>;
}

// ─── `config.evidence` (§6.1) ───────────────────────────────────────────────────

/** §6.1: the D9 buffer's default limit, 256 MiB. @since v2.0 (Phase 19) */
export const DEFAULT_BUFFER_LIMIT_BYTES = 268_435_456;

/** §6.1: the smallest buffer limit, 16 MiB. @since v2.0 (Phase 19) */
export const MIN_BUFFER_LIMIT_BYTES = 16_777_216;

/** §6.1: the largest buffer limit, 64 GiB. @since v2.0 (Phase 19) */
export const MAX_BUFFER_LIMIT_BYTES = 68_719_476_736;

/** §6.1: the checkpoint interval's default, 5 s (19-13 appends checkpoints). @since v2.0 (Phase 19) */
export const DEFAULT_CHECKPOINT_INTERVAL_MS = 5_000;

/** §6.1: the sink timeout's default, 10 s. @since v2.0 (Phase 19) */
export const DEFAULT_SINK_TIMEOUT_MS = 10_000;

/** The sink timeout's range (§6.1 gives none; a [DOCUMENTED] choice, 19-09). */
const SINK_TIMEOUT_RANGE = [100, 600_000] as const;

/** The checkpoint interval's range (§6.1). */
const CHECKPOINT_INTERVAL_RANGE = [1_000, 600_000] as const;

/** Sink names: what a log line may name. */
const SINK_NAME_MAX = 128;

/** `config.evidence` needs a journal: the buffer is the journal's unacknowledged evidence. @since v2.0 (Phase 19) */
export const EVIDENCE_NEEDS_JOURNAL =
  'MCPack: config.evidence needs config.journal: evidence is written to the journal first, and the sink receives it from there.';

/**
 * `config.evidence` with its defaults (19-FORMAT-DRAFT §6.1). `sink`
 * undefined: the reference file sink under `<journal.dir>/evidence`, built
 * when the journal opens.
 *
 * @since v2.0 (Phase 19)
 */
export interface ResolvedEvidenceConfig {
  readonly sink: EvidenceSink | undefined;
  readonly bufferLimitBytes: number;
  readonly checkpointIntervalMs: number;
  readonly sinkTimeoutMs: number;
}

const EVIDENCE_KEYS: readonly string[] = ['sink', 'bufferLimitBytes', 'checkpointIntervalMs', 'sinkTimeoutMs'];

/** A whole number within `[min, max]`, or the refusal. */
function wholeIn(value: unknown, min: number, max: number, label: string, unit: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`MCPack: ${label} must be a whole number of ${unit} from ${min} to ${max}, but it is ${describeValue(value)}.`);
  }
  return value;
}

/**
 * `config.evidence` (19-FORMAT-DRAFT §6.1), validated at setup: refused
 * without `config.journal`; an object with only §6.1's keys; each number in
 * its range; a sink that has a `name`, `write` and `close` (and, if any,
 * `checkpoints` with `location`, `append` and `latest`). Each sink field is
 * read once, into a frozen adapter. Undefined without a journal.
 *
 * @since v2.0 (Phase 19)
 */
export function readEvidenceConfig(value: unknown, hasJournal: boolean): ResolvedEvidenceConfig | undefined {
  if (value !== undefined && !hasJournal) throw new Error(EVIDENCE_NEEDS_JOURNAL);
  if (!hasJournal) return undefined;
  const raw = value === undefined ? {} : value;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error(
      `MCPack: config.evidence must be an object { sink?, bufferLimitBytes?, checkpointIntervalMs?, sinkTimeoutMs? }, but it is ${describeValue(raw)}.`,
    );
  }
  for (const key of Object.keys(raw)) {
    if (!EVIDENCE_KEYS.includes(key)) {
      throw new Error(
        `MCPack: config.evidence has the unknown key ${JSON.stringify(key)}; it accepts ${EVIDENCE_KEYS.map((k) => JSON.stringify(k)).join(', ')}.`,
      );
    }
  }
  const own = (key: string): unknown => (Object.hasOwn(raw, key) ? (raw as Record<string, unknown>)[key] : undefined);
  return Object.freeze({
    sink: readSink(own('sink')),
    bufferLimitBytes: wholeIn(
      own('bufferLimitBytes') ?? DEFAULT_BUFFER_LIMIT_BYTES, MIN_BUFFER_LIMIT_BYTES, MAX_BUFFER_LIMIT_BYTES,
      'config.evidence.bufferLimitBytes', 'bytes',
    ),
    checkpointIntervalMs: wholeIn(
      own('checkpointIntervalMs') ?? DEFAULT_CHECKPOINT_INTERVAL_MS, CHECKPOINT_INTERVAL_RANGE[0], CHECKPOINT_INTERVAL_RANGE[1],
      'config.evidence.checkpointIntervalMs', 'milliseconds',
    ),
    sinkTimeoutMs: wholeIn(
      own('sinkTimeoutMs') ?? DEFAULT_SINK_TIMEOUT_MS, SINK_TIMEOUT_RANGE[0], SINK_TIMEOUT_RANGE[1],
      'config.evidence.sinkTimeoutMs', 'milliseconds',
    ),
  });
}

/**
 * `config.evidence.sink`: an `EvidenceSink`, each field read once into a
 * frozen adapter; undefined for the default. MCPack's own file sink
 * (`fileEvidenceSink`, recognised by identity: it has a reopen) is returned as
 * it is: it is frozen already, and the drain finds its reopen on it (carry
 * 22, 20-02; plan 19-12, review I-5).
 */
function readSink(value: unknown): EvidenceSink | undefined {
  if (value === undefined) return undefined;
  if (fileSinkReopen(value) !== undefined) return value as EvidenceSink;
  const shape = 'an EvidenceSink { name, write, close, checkpoints? }';
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`MCPack: config.evidence.sink must be ${shape}, but it is ${describeValue(value)}.`);
  }
  const sink = value as Partial<EvidenceSink>;
  const name: unknown = sink.name;
  const write: unknown = sink.write;
  const close: unknown = sink.close;
  const checkpoints: unknown = sink.checkpoints;
  if (typeof name !== 'string' || name === '' || name.length > SINK_NAME_MAX) {
    throw new Error(`MCPack: config.evidence.sink.name must be a non-empty string of at most ${SINK_NAME_MAX} characters.`);
  }
  if (typeof write !== 'function' || typeof close !== 'function') {
    throw new Error(`MCPack: config.evidence.sink must be ${shape}: write and close must be functions.`);
  }
  const store = checkpoints === undefined ? undefined : readCheckpointStore(checkpoints);
  return Object.freeze({
    name,
    write: (batch: readonly EvidenceRecord[], signal: AbortSignal) => (write as EvidenceSink['write']).call(sink, batch, signal),
    close: () => (close as EvidenceSink['close']).call(sink),
    ...(store === undefined ? {} : { checkpoints: store }),
  });
}

/** `config.evidence.sink.checkpoints`: a `CheckpointStore`, each field read once. */
function readCheckpointStore(value: unknown): CheckpointStore {
  const shape = "a CheckpointStore { location: 'local' | 'remote', append, latest }";
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`MCPack: config.evidence.sink.checkpoints must be ${shape}, but it is ${describeValue(value)}.`);
  }
  const store = value as Partial<CheckpointStore>;
  const location: unknown = store.location;
  const append: unknown = store.append;
  const latest: unknown = store.latest;
  if ((location !== 'local' && location !== 'remote') || typeof append !== 'function' || typeof latest !== 'function') {
    throw new Error(`MCPack: config.evidence.sink.checkpoints must be ${shape}.`);
  }
  return Object.freeze({
    location,
    append: (cp: Checkpoint, signal: AbortSignal) => (append as CheckpointStore['append']).call(store, cp, signal),
    latest: (signal: AbortSignal) => (latest as CheckpointStore['latest']).call(store, signal),
  });
}
