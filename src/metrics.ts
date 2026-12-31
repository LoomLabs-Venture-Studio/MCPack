/**
 * `handle.metrics()` (board Q9 (a), D-19-30; 19-FORMAT-DRAFT §8
 * **[PUBLIC, STABLE]**): one frozen snapshot of this copy, counts and timings
 * only. No tokens, request contents, arguments, identities, pseudonyms or
 * hold IDs; the only names are configuration labels (rule IDs, subscriber
 * names, duty names).
 *
 * **Units** (§8): counts are integers since this copy started; `…Ms` are
 * milliseconds with three decimals; `…Bytes` are integers; `…At` is the
 * gate's time in ms since the epoch; p99 values are over the last 1,024
 * samples, and 0 with no samples.
 *
 * Each section comes from a provider registered at assembly (19-07: copy,
 * decisions, plans, holds, clock, journal, records, holdEvents). A section
 * with no provider is `null`: the feature isn't configured, or the plan that
 * reports it hasn't registered yet (`evidence` 19-09, `duties` 19-12,
 * `approverListener` 19-12).
 *
 * @since v2.0 (Phase 19)
 */

import type { GateMode } from './contracts.js';

/**
 * One frozen snapshot of this copy (19-FORMAT-DRAFT §8). Sections are `null`
 * when the feature isn't configured; `upstreams` is then `{}`. Field names, units and meanings are
 * stable from 2.0.0; minor releases may add fields, and `v` changes only on a
 * breaking change. It still reads after `destroy()`, with the last values.
 *
 * @since v2.0 (Phase 19); `clock.recordsLost` and each duty's `fenceRefusals` since Phase 20 (contracts draft §9, 20-10); `copy.mode` and `copy.enforcement` since Phase 21 (contracts draft §1.6, 21A-10); `decisions` and `plans` `wouldDeny` and `wouldHold` (draft §2.8, 21A-20)
 */
export interface MCPackMetrics {
  readonly v: 1;
  /** The gate's time when the snapshot was taken. */
  readonly at: number;
  readonly copy: {
    readonly writer: number | null;
    readonly generation: number | null;
    readonly startedAt: number;
    /** 'enforce' when config.enforce is given, else 'watch'. */
    readonly mode: GateMode;
    readonly enforcement: {
      /** Whether the separate-OS-user check ran: false for a deployment with neither config.enforce nor a rulebook, manifest or risk engine. */
      readonly checked: boolean;
      /** Every check that failed, by ID, in the order the check runs them (`CHECK_IDS`); empty in enforce mode. An open set: readers ignore IDs they don't know. */
      readonly failed: readonly string[];
    };
  };
  readonly decisions: {
    readonly allowed: number;
    readonly denied: number;
    readonly held: number;
    readonly refusedD9: number;
    readonly refusedClock: number;
    /** Watch mode: calls forwarded that enforce mode would have denied, and would have held. Count since this copy started; 0 in an enforce copy. */
    readonly wouldDeny: number;
    readonly wouldHold: number;
  };
  /** `refusals` is keyed by rule ID. */
  readonly plans: {
    readonly approved: number;
    readonly held: number;
    readonly unusedBursts: number;
    readonly refusals: Readonly<Record<string, number>>;
    /** Watch mode: plans approved that enforce mode would have denied, and would have held. Count since this copy started; 0 in an enforce copy. */
    readonly wouldDeny: number;
    readonly wouldHold: number;
  };
  readonly holds: {
    readonly sweeps: number;
    readonly sweepErrors: number;
    readonly expired: number;
    readonly uncertain: number;
    readonly deadLetters: number;
    readonly results: number;
    readonly tombstones: number;
    readonly operations: number;
    readonly windows: number;
  };
  readonly clock: {
    readonly alarms: number;
    readonly active: boolean;
    readonly stepMs: number;
    readonly largestStepMs: number;
    readonly refusals: number;
    readonly sweepsPaused: number;
    /** Clock evidence records lost: `raised` or `cleared` records the store refused twice (when written and once more with the next batch), and at a clean shutdown those not confirmed written by the close deadline or not tried because the store had failed. Count since this copy started. */
    readonly recordsLost: number;
  };
  readonly journal: null | {
    readonly state: 'ok' | 'failed';
    readonly headSeq: number;
    readonly bytes: number;
    readonly fsyncProbe: null | {
      readonly samples: number;
      readonly p50Ms: number;
      readonly p99Ms: number;
      readonly maxMs: number;
      readonly budgetMs: number;
      readonly ceilingMs: number;
      readonly overCeiling: boolean;
    };
    readonly flushes: number;
    readonly flushP99Ms: number;
    readonly lockWaitP99Ms: number;
    readonly durableWaitP99Ms: number;
    readonly durableTimeouts: number;
    readonly conflicts: {
      readonly version: number;
      readonly notAfter: number;
      readonly crossCopy: number;
      readonly recordTooLarge: number;
      readonly batchTooLarge: number;
    };
    readonly compactions: number;
    readonly lastCompactionAt: number | null;
    readonly keptFile: boolean;
  };
  readonly evidence: null | {
    readonly profile: 'minimal' | 'facts' | 'raw';
    readonly headEvidenceSeq: number;
    readonly ackedThroughEvidenceSeq: number;
    readonly bufferBytes: number;
    readonly bufferLimitBytes: number;
    readonly atLimit: boolean;
    readonly sinkWrites: number;
    readonly sinkFailures: number;
    readonly lastAckAt: number | null;
    readonly checkpoints: number;
    readonly checkpointFailures: number;
    readonly lastCheckpointSeq: number | null;
    readonly gapRecords: number;
  };
  /** `nearCap`: records whose size passed 80% of the record limit (ADR-001 §4.6). */
  readonly records: {
    readonly sizeP99Bytes: number;
    readonly nearCap: number;
    readonly truncatedFacts: number;
    readonly recordTooLargeAtHold: number;
    readonly recordTooLargeAtDecision: number;
  };
  readonly duties: null | Readonly<
    Record<
      'listener' | 'events' | 'drain' | 'sweep' | 'compaction',
      {
        readonly held: boolean;
        readonly epoch: number;
        readonly takeovers: number;
        /** This copy's writes for the duty refused because the duty's record had changed since the copy read its fence: another copy's compaction restated it, or another copy took the duty. Counted when the duty's re-read confirms it; refusals for other reasons aren't counted. Count since this copy started. */
        readonly fenceRefusals: number;
      }
    >
  >;
  readonly approverListener: null | { readonly active: boolean };
  /**
   * Tools' answers and sessions (docs/contracts.md §3.5, §3.6), since this copy started; null when sessions aren't in use.
   * Each counts answers, once each.
   * @since v2.0 (Phase 21)
   */
  readonly responses: null | {
    /** Answers the hook checked in time, with well-formed output. */
    readonly checked: number;
    /** Answers that left a mark on the session. */
    readonly unscreened: number;
    /** Answers not shown to the caller because their record failed. */
    readonly withheldFailed: number;
    /** Answers not shown to the caller because their record wasn't on disk when the wait ended. It may have landed later. */
    readonly withheldSlow: number;
  };
  /**
   * Proxy mode: each tool server under its ID; `{}` without one. Look an ID up with `Object.hasOwn`. Counts since this
   * copy started; `answered`, `refused`, `notSent` and `unknown` count `tools/call` requests, each once.
   * @since v2.0 (Phase 21)
   */
  readonly upstreams: Readonly<
    Record<
      string,
      {
        readonly transport: 'stdio' | 'http';
        /**
         * An open union: readers ignore a value they don't know. `exited` (stdio): it exited or no longer takes calls, and
         * stays so until a restart. `unreachable` (HTTP): what MCPack last sent couldn't be delivered, or no session could
         * be opened; the next call tries again, and `state` can stay so until a call sent after that has ended. `changed`
         * (HTTP): it lists other tools than at startup; no call is sent until a restart. A server that refuses MCPack's
         * credential is `serving`, also while a session is opened: `refused` counts calls answered with a status from 400
         * to 499, and calls that found no session are `notSent`.
         */
        readonly state: 'serving' | 'unreachable' | 'changed' | 'exited' | (string & {});
        /** Calls with the tool's own answer, an error or a withheld one included. */
        readonly answered: number;
        /** HTTP: calls answered with a status from 400 to 499. Always 0 for stdio. */
        readonly refused: number;
        /** Calls that never left the gate. HTTP: also one the gate cancelled before it was sent. Stdio: the calls made after the server had gone. */
        readonly notSent: number;
        /** Every other call: it may have run. Stdio: also every call the gate cancelled or timed out. */
        readonly unknown: number;
        /** HTTP: sessions opened, the first included. Always 0 for stdio. */
        readonly sessions: number;
        /** HTTP: messages withheld because they repeated a credential or the session ID. Always 0 for stdio. */
        readonly withheld: number;
      }
    >
  >;
  readonly holdEvents: null | {
    readonly readThroughSeq: number;
    readonly unscoped: number;
    readonly malformed: number;
    readonly readFailures: number;
    readonly cursorFailures: number;
    readonly subscribers: readonly {
      readonly name: string;
      readonly queued: number;
      readonly missed: number;
      readonly ackedThroughSeq: number;
      readonly delivering: boolean;
      readonly delivered: number;
      readonly failures: number;
    }[];
  };
}

/** The sections a provider can report. @since v2.0 (Phase 19) */
export type MetricsSection = Exclude<keyof MCPackMetrics, 'v' | 'at'>;

/** The sections that are never `null` (§8): their providers are registered at assembly. */
type RequiredSection = 'copy' | 'decisions' | 'plans' | 'holds' | 'clock' | 'records';

/** What each section's provider returns: never `null` itself; a missing provider gives `null`. */
export type MetricsProviders = {
  readonly [K in MetricsSection]: () => NonNullable<MCPackMetrics[K]>;
};

/** How many samples a p99 is computed over (§8). @since v2.0 (Phase 19) */
export const METRIC_SAMPLES = 1024;

/** Milliseconds with three decimals (§8). @since v2.0 (Phase 19) */
export function round3(ms: number): number {
  return Math.round(ms * 1000) / 1000;
}

/**
 * The last {@link METRIC_SAMPLES} values of a measurement, and their p99
 * (nearest rank; 0 with no samples).
 *
 * @since v2.0 (Phase 19)
 */
export class SampleWindow {
  readonly #values: number[] = [];
  #next = 0;

  add(value: number): void {
    if (this.#values.length < METRIC_SAMPLES) this.#values.push(value);
    else this.#values[this.#next] = value;
    this.#next = (this.#next + 1) % METRIC_SAMPLES;
  }

  /** The p99 of the window, nearest rank; 0 when empty. */
  p99(): number {
    if (this.#values.length === 0) return 0;
    const sorted = [...this.#values].sort((a, b) => a - b);
    return sorted[Math.max(0, Math.ceil(0.99 * sorted.length) - 1)]!;
  }
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const inner of Object.values(value)) deepFreeze(inner);
  }
  return value;
}

/**
 * The providers of one assembly and the snapshot they make.
 *
 * @since v2.0 (Phase 19)
 */
export interface MetricsRegistry {
  /** Register (or replace) a section's provider. A later plan registers its section once its feature runs. */
  register<K extends MetricsSection>(section: K, provider: MetricsProviders[K]): void;
  /** One frozen snapshot: each section from its provider, `null` without one. */
  snapshot(): MCPackMetrics;
}

/**
 * @param required - the providers of the sections that are never `null`.
 * @param at - the gate's time.
 * @since v2.0 (Phase 19)
 */
export function createMetricsRegistry(at: () => number, required: Pick<MetricsProviders, RequiredSection>): MetricsRegistry {
  const providers: Partial<Record<MetricsSection, () => unknown>> = { upstreams: () => ({}), ...required };
  const section = <K extends MetricsSection>(name: K): MCPackMetrics[K] =>
    (providers[name] === undefined ? null : (providers[name]() as MCPackMetrics[K])) as MCPackMetrics[K];
  return Object.freeze({
    register<K extends MetricsSection>(name: K, provider: MetricsProviders[K]): void {
      providers[name] = provider;
    },
    snapshot(): MCPackMetrics {
      // Copies, so freezing never freezes a provider's own objects.
      return deepFreeze(
        structuredClone({
          v: 1 as const,
          at: at(),
          copy: section('copy'),
          decisions: section('decisions'),
          plans: section('plans'),
          holds: section('holds'),
          clock: section('clock'),
          journal: section('journal'),
          evidence: section('evidence'),
          records: section('records'),
          duties: section('duties'),
          approverListener: section('approverListener'),
          holdEvents: section('holdEvents'),
          upstreams: section('upstreams'),
          responses: section('responses'),
        }),
      );
    },
  });
}
