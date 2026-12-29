/**
 * An approver is told that a hold is decided only once that is on disk
 * (ADR-003 §5.2 rule 6; QA of PR #52).
 *
 * A decision whose batch is held up for longer than the durable wait is
 * answered `journal_unavailable`, and its batch stays queued. This copy's
 * reads see it, because the next batch follows it, but it may never be
 * written: another copy's decision can come first, or this copy can die, and
 * the hold is then pending again for another approver. So before an answer
 * says what was read (a repeat's status, `already_decided`, a dead letter's
 * settled or newer run), {@link whetherOnDisk} waits for the batch that made
 * it, for at most the durable wait. When that batch is lost, the decision is
 * made afresh, and waits for its own batch as any decision does.
 *
 * Only this copy's queued batches are waited for. A batch that another copy
 * appended and hasn't flushed yet counts as on disk here; the store's commit
 * is the one place that would ask about it ({@link StateStore}).
 *
 * @since v2.0 (Phase 21)
 */
import { decisionUnavailable, rejectionConflict } from '../evidence/buffer.js';
import type { StateStore } from '../state/store.js';

/**
 * How often a view is read again, at most, when its hold was decided between two of its reads; then it is shown as read.
 *
 * @since v2.0 (Phase 21)
 */
export const VIEW_READS_AGAIN = 3;

/**
 * Whether what was read at the versions in `expect` is on disk:
 *
 * - `on_disk`: it is, at once when none of it was queued;
 * - `read_again`: it moved, or was never written: decide again from a fresh read;
 * - `unavailable`: not within the durable wait, or the journal failed: answer `journal_unavailable`, as the decision
 *   that is still queued was answered.
 *
 * @since v2.0 (Phase 21)
 */
export async function whetherOnDisk(store: StateStore, expect: Readonly<Record<string, number>>): Promise<'on_disk' | 'read_again' | 'unavailable'> {
  const asked = await store.commit({ expect, put: {} }).catch((error: unknown) => {
    if (rejectionConflict(error) === 'journal_failed') return { ok: false as const, conflict: 'journal_failed' };
    throw error;
  });
  if (asked.ok) return 'on_disk';
  return decisionUnavailable(asked.conflict) ? 'unavailable' : 'read_again';
}
