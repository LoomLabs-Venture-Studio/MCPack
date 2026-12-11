/**
 * Finding a deployment's approver socket from its journal directory
 * (19-FORMAT-DRAFT §6.4; plan 19-12). `mcpack-approve --journal` and
 * `createApproverClient({ journal })` (20-CONTRACTS-DRAFT §5.5) both use it;
 * it has its own module so the client doesn't import the CLI.
 *
 * @since v2.0 (Phase 19)
 */
import { join } from 'node:path';
import { DUTY_KEY_PREFIX, readDutyRecord } from '../journal/duties.js';
import { createFileOps } from '../journal/fileops.js';
import { inspectJournal } from '../journal/recover.js';
import { journalSocketPath } from './listener.js';

/**
 * The approver socket of the deployment whose journal directory is
 * `journalDir` (19-FORMAT-DRAFT §6.4; plan 19-12): `<dir>/approver/approver.sock`
 * when that path is at most 103 bytes. Otherwise the listener's socket is
 * `<os tmpdir>/mcpack-<uid>/<deployment.id>.sock`; the journal doesn't name
 * the deployment, so the path the listener duty last recorded in its epoch
 * record (`mcpack/duty/listener`) is read from the journal's complete
 * batches, without writing. Undefined when no listener recorded one.
 *
 * @since v2.0 (Phase 19)
 */
export async function journalSocketFor(journalDir: string): Promise<string | undefined> {
  const inJournal = journalSocketPath(journalDir);
  if (inJournal !== undefined) return inJournal;
  let socket: string | undefined;
  const key = `${DUTY_KEY_PREFIX}listener`;
  try {
    await inspectJournal(join(journalDir, 'journal'), createFileOps(), {
      onBatch: (batch) => {
        for (const record of batch.records) {
          if (record.kind !== 'state' || record.key !== key) continue;
          const found = readDutyRecord(record.value)?.socket;
          if (typeof found === 'string') socket = found;
        }
      },
    });
  } catch {
    // An unreadable journal names no socket.
  }
  return socket;
}
