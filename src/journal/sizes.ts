/**
 * Record sizes near their caps (ADR-001 §4.6 "Operational metrics for the
 * caps"; ADR-004 decision 12; R-14; 19-FORMAT-DRAFT §8 `records`; plan 19-15).
 *
 * The file store measures every record it queues, as the record limit
 * measures it (the UTF-8 of `JSON.stringify([key, value])`), and keeps:
 * - the p99 size over the last 1,024 records (`records.sizeP99Bytes`);
 * - how many passed 80% of the 16 KiB limit (`records.nearCap`).
 *
 * The gate adds the counts of shortened facts and of `record_too_large`
 * refusals at hold time and at decision time (`gate.recordMetrics()`).
 *
 * **The warning** **[DOCUMENTED]**: once the p99 size passes 80% of the record
 * limit, one log line ({@link nearCapWarning}), so a deployment drifting
 * toward `record_too_large` refusals hears of it before its callers do. It is
 * logged again only after the p99 fell back below the line and passed it
 * again, so a deployment that stays near the cap logs it once.
 *
 * @since v2.0 (Phase 19)
 */
import { PERSISTED_LIMITS } from '../contracts.js';
import { SampleWindow } from '../metrics.js';

/** The share of the record limit past which a record counts as near the cap (ADR-001 §4.6). @since v2.0 (Phase 19) */
export const NEAR_CAP_SHARE = 0.8;

/** Records whose size passed this count in `metrics().records.nearCap`. @since v2.0 (Phase 19) */
export const NEAR_CAP_BYTES = NEAR_CAP_SHARE * PERSISTED_LIMITS.recordBytes;

/** The p99 is judged only once this many records were measured, so one large record doesn't warn alone. @since v2.0 (Phase 19) */
export const NEAR_CAP_MIN_SAMPLES = 100;

/**
 * The near-cap warning **[DOCUMENTED]** (ADR-001 §4.6): the p99 record size,
 * the limit, the share, and what callers will meet.
 *
 * @since v2.0 (Phase 19)
 */
export function nearCapWarning(p99Bytes: number, nearCap: number): string {
  const limit = PERSISTED_LIMITS.recordBytes;
  return (
    `MCPack: warning: journal records are near their size limit: the p99 record is ${Math.round(p99Bytes)} bytes of ${limit} ` +
    `(${Math.round((100 * p99Bytes) / limit)}%; ${nearCap} ${nearCap === 1 ? 'record' : 'records'} past ${Math.round(NEAR_CAP_SHARE * 100)}% so far). ` +
    'Calls whose records would pass the limit are refused (record_too_large); look at large facts, approver attestations, ' +
    "held requests and the 'raw' evidence profile. See docs/journal.md (record sizes)."
  );
}

/**
 * The sizes of the records one copy queued.
 *
 * @since v2.0 (Phase 19)
 */
export interface RecordSizes {
  /** One record's size, in bytes, as the record limit measures it. */
  add(bytes: number): void;
  /** `metrics().records`' size fields. */
  metrics(): { readonly sizeP99Bytes: number; readonly nearCap: number };
  /** Whether the warning is in force (the p99 is past the line). */
  readonly warning: boolean;
}

/**
 * Options of {@link createRecordSizes}.
 *
 * @since v2.0 (Phase 19)
 */
export interface RecordSizesOptions {
  /** The operator log; default `console.error`. */
  readonly log?: (line: string) => void;
}

/**
 * Track record sizes (module comment).
 *
 * @since v2.0 (Phase 19)
 */
export function createRecordSizes(options: RecordSizesOptions = {}): RecordSizes {
  const log = options.log ?? ((line: string) => console.error(line));
  const window = new SampleWindow();
  let samples = 0;
  let nearCap = 0;
  let warning = false;
  return {
    add(bytes) {
      window.add(bytes);
      samples += 1;
      if (bytes > NEAR_CAP_BYTES) nearCap += 1;
      // The p99 is a sort of at most 1,024 samples: judged only when this record could move it across the line.
      if (samples < NEAR_CAP_MIN_SAMPLES || (bytes > NEAR_CAP_BYTES) === warning) return;
      const p99 = window.p99();
      if (!warning && p99 > NEAR_CAP_BYTES) {
        warning = true;
        log(nearCapWarning(p99, nearCap));
      } else if (warning && p99 <= NEAR_CAP_BYTES) {
        warning = false;
      }
    },
    metrics: () => ({ sizeP99Bytes: window.p99(), nearCap }),
    get warning() {
      return warning;
    },
  };
}
