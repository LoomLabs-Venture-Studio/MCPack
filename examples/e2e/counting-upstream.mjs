/**
 * The example's upstream (D-20-08): a real SDK 2.x MCP server over stdio, the
 * server MCPack's proxy mode puts its gate in front of. Two tools:
 * `lookup_invoice` (a read) and `issue_refund` (an amount in cents).
 *
 * It keeps a ledger: every `tools/call` it receives is appended to the file
 * given by `--ledger=<file>` before it answers, one JSON line each, with the
 * tool, the exact `arguments` and the `_meta` as they arrived (see
 * `ledger.ts`). The ledger counts deliveries, not effects: nothing here
 * deduplicates, so a second run of a held call would show as a second line.
 * Without `--ledger` it records nothing (as when `mcpack manifest pins` starts
 * it only to list its tools).
 *
 * With `--journal=<file>`, the gate's journal file, each line also notes the
 * journal's size when the call arrived (`journalBytes`). The gate writes a
 * call's `authorized` evidence record before the call may run, so the
 * journal file up to that size already holds it: the auditor checks that
 * with `mcpack journal verify` on a copy of those bytes. That shows the record
 * was written to the file, not that it was fsynced.
 *
 * Self-tests of the example's checks, chosen by `MCPACK_E2E_FAULT` in its
 * environment. Each makes the run fail. Four of them act on "the large
 * refund": the one call the example makes over the rulebook's approval
 * threshold (`issue_refund` for more than 10,000 cents), which a watch gate
 * forwards at once and an enforce gate holds and runs on approval (a call
 * that carries MCPack's `mcpack/execution-id`). The upstream tells it by
 * either mark, so the same faults serve both modes:
 * - `deliver-twice`: it records the large refund twice, as if the gate had
 *   sent it twice;
 * - `deliver-at-shutdown`: when its stdin ends (the gate stopping), it
 *   records the large refund again, as if something had delivered it a second
 *   time during the shutdown;
 * - `evidence-after-delivery`: for the large refund, it notes the journal's
 *   size from its previous delivery, as if the gate had delivered the call
 *   before writing its `authorized` record;
 * - `fresh-run-key`: for the large refund, it records a fresh random
 *   `mcpack/idempotency-key`, a key MCPack didn't make (a watch gate sends
 *   none; an enforce gate sends the hold's own);
 * - `stderr-error-line`: when its stdin ends (the gate stopping), it writes
 *   an MCPack shutdown error line to its stderr, which is the gate's.
 */
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { createCountingUpstream } from './counting-tools.mjs';

/** The value of `--<name>=<value>`, or undefined. */
const option = (name) => {
  const arg = process.argv.slice(2).find((given) => given.startsWith(`--${name}=`));
  return arg === undefined ? undefined : arg.slice(`--${name}=`.length);
};
const fault = process.env.MCPACK_E2E_FAULT;
const upstream = createCountingUpstream({ ledger: option('ledger'), journal: option('journal'), fault });

// The gate ends this process's stdin when it stops (proxy mode's close: stdin, then SIGTERM, then SIGKILL).
if (fault === 'deliver-at-shutdown') {
  process.stdin.once('end', () => upstream.deliverLastLargeAgain());
}
if (fault === 'stderr-error-line') {
  process.stdin.once('end', () => {
    process.stderr.write('MCPack: at shutdown, the final drain failed (a self-test of the example); the shutdown went on.\n');
  });
}

await upstream.newServer().connect(new StdioServerTransport());
