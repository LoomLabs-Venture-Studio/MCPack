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
 * The contract types (`EvidenceSink`, `CheckpointStore`, `Checkpoint`) are
 * declared in `src/contracts.ts` (20-14b; contracts draft §1.2) and
 * re-exported here.
 *
 * @since v2.0 (Phase 19)
 */

import type { Checkpoint, CheckpointStore, EvidenceRecord, EvidenceSink } from '../contracts.js';
import { hasLoneSurrogate } from '../canonical.js';
import { describeValue } from '../roles.js';
import { fileSinkReopen } from './file-sink.js';

export type { Checkpoint, CheckpointStore, EvidenceSink } from '../contracts.js';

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

/** The longest `destination`, in UTF-8 bytes (draft §1.7, A-32). */
const DESTINATION_MAX_BYTES = 512;

/**
 * An adapter's `destination` (A-32), read once: a string of 1 to 512 UTF-8 bytes without a lone surrogate or a NUL,
 * or the refusal. The refusal names what was given by kind, never its content (it may be a place the operator
 * keeps private).
 */
function readDestination(value: unknown, label: string): string {
  const rule = 'must be a string of 1 to 512 UTF-8 bytes, without a lone surrogate or a NUL';
  if (typeof value !== 'string') throw new Error(`MCPack: ${label} ${rule}, but it is ${describeValue(value)}.`);
  const bytes = Buffer.byteLength(value, 'utf8');
  if (bytes < 1) throw new Error(`MCPack: ${label} ${rule}, but it is the string "".`);
  if (bytes > DESTINATION_MAX_BYTES) throw new Error(`MCPack: ${label} ${rule}, but it is a string of ${bytes} bytes.`);
  if (hasLoneSurrogate(value)) throw new Error(`MCPack: ${label} ${rule}, but it is a string with a lone surrogate.`);
  if (value.includes('\u0000')) throw new Error(`MCPack: ${label} ${rule}, but it is a string with a NUL.`);
  return value;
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
  const destination = readDestination(sink.destination, 'config.evidence.sink.destination');
  return Object.freeze({
    name,
    destination,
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
  const destination = readDestination(store.destination, 'config.evidence.sink.checkpoints.destination');
  return Object.freeze({
    location,
    destination,
    append: (cp: Checkpoint, signal: AbortSignal) => (append as CheckpointStore['append']).call(store, cp, signal),
    latest: (signal: AbortSignal) => (latest as CheckpointStore['latest']).call(store, signal),
  });
}
