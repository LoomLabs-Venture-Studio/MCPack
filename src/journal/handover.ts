/**
 * The handover to a newer version (22-23; ADR-001 §4.7, amendment of
 * 2026-12-28): the older copy's side, the only side this version has.
 *
 * A version that writes a journal format this one can't read must be alone
 * when it writes the first batch of it. It says so with one more lock,
 * `handover`: whoever holds it exclusively is about to write the journal in a
 * way this copy may not be able to read. A lock and not a record, because a
 * lock ends with its holder: a request can't go stale or need a format.
 *
 * - A running copy looks at least every 5 s ({@link watchHandover}), and
 *   leaves as it does for a newer generation (`startDrain` in `serve.ts`).
 * - A copy that starts looks before it takes the presence lock, and refuses:
 *   one a supervisor restarts for ever can't keep the newer one from being
 *   alone.
 * - The offline commands that write look too, and refuse.
 *
 * This version never takes the lock exclusively. **A look** takes it shared
 * and lets it go in the same step, so looks never stand in each other's way.
 * **Held** means busy at every try for {@link HANDOVER_CONFIRM_MS}: a newer
 * copy waits for this one to leave, so its lock is still there then, while the
 * try of a newer copy that finds nothing to take over is gone. A lock file still
 * being made (several copies start at once, on a slow disk without hard links)
 * is busy too, but nobody holds it.
 *
 * @since v2.0 (Phase 22)
 */
import type { LockProvider } from './locks.js';
import { waitForLock } from './wait.js';

/** How often a running copy looks. With the confirmation, it acts within 5 s of the lock being taken. @since v2.0 (Phase 22) */
export const HANDOVER_LOOK_MS = 4_000;

/** How long the lock must read busy, at every try, to count as held; and the step between tries. @since v2.0 (Phase 22) */
export const HANDOVER_CONFIRM_MS = 500;
const HANDOVER_STEP_MS = 50;

/** A start while a newer version takes the journal over **[DOCUMENTED]**. @since v2.0 (Phase 22) */
export const HANDOVER_START_REFUSAL =
  "MCPack: a newer version of MCPack is taking over this journal; this version won't start beside it. Upgrade this copy or stop it.";

/** An offline command then **[DOCUMENTED]** (exit 1). @since v2.0 (Phase 22) */
export const HANDOVER_COMMAND_REFUSAL =
  'a newer version of MCPack is taking over this journal: let it finish or stop it, then run this again with the version that runs on the journal; nothing was changed';

/**
 * The operator line when a running copy leaves for a newer version
 * **[DOCUMENTED]**: its writer number, pid and runs in flight. Logged once.
 *
 * @since v2.0 (Phase 22)
 */
export function handoverDrainLine(writer: number | null, runs: number): string {
  return (
    `MCPack: a newer version of MCPack is taking over this journal; this copy (writer ${writer ?? 'unknown'}, pid ${process.pid}) ` +
    `stops taking new calls, finishes ${runs} ${runs === 1 ? 'run' : 'runs'} in flight, and exits.`
  );
}

/** One look: true when nobody holds the lock exclusively. Nobody can hold it before its file is made. */
function handoverFree(locks: LockProvider): boolean {
  if (!locks.tryShared('handover')) return locks.making?.('handover') === true;
  locks.release('handover');
  return true;
}

/**
 * Whether a newer version holds the lock (module comment). Answers "no" at
 * once; "yes" takes the confirmation. Rejects when the lock file can't be used.
 *
 * @since v2.0 (Phase 22)
 */
export async function handoverHeld(locks: LockProvider, confirmMs = HANDOVER_CONFIRM_MS): Promise<boolean> {
  return !(await waitForLock(() => handoverFree(locks), { timeoutMs: confirmMs, stepMs: HANDOVER_STEP_MS }));
}

/** @since v2.0 (Phase 22) */
export interface HandoverWatchOptions {
  readonly locks: LockProvider;
  /** Called once, when the lock is held; the watch has ended then. */
  readonly onHeld: () => void;
  readonly log: (line: string) => void;
  /** Tests only. */
  readonly everyMs?: number;
  readonly confirmMs?: number;
}

/**
 * A running copy's looks: one now, then on a timer that keeps no process
 * alive. No call waits for one or makes one. A lock file that can't be used is
 * logged once and tried again. Returns the way to end the watch: nothing is
 * called after it.
 *
 * @since v2.0 (Phase 22)
 */
export function watchHandover(options: HandoverWatchOptions): () => void {
  let looking = false;
  let ended = false;
  let logged = false;
  const look = async (): Promise<void> => {
    if (looking) return;
    looking = true;
    const held = await handoverHeld(options.locks, options.confirmMs).catch((error: unknown) => {
      if (!ended && !logged) {
        logged = true;
        options.log(`${error instanceof Error ? error.message : String(error)} Until it can, this copy doesn't notice a newer version that wants the journal.`);
      }
      return false;
    });
    looking = false;
    if (!held || ended) return;
    end();
    options.onHeld();
  };
  const timer = setInterval(() => void look(), options.everyMs ?? HANDOVER_LOOK_MS);
  timer.unref();
  const end = (): void => {
    ended = true;
    clearInterval(timer);
  };
  void look();
  return end;
}
