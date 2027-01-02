/** Reads what a busy run left behind, for the judge: the tool server's list, the evidence and the usage in the journal. */
import { createReadStream, existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { JOURNAL_CHAIN_OPTIONS } from '../../../src/journal/compaction.js';
import { JOURNAL_FILE } from '../../../src/journal/file-store.js';
import { createFileOps } from '../../../src/journal/fileops.js';
import { inspectJournal } from '../../../src/journal/recover.js';
import { verifyEvidenceChain } from '../../../src/evidence/verify.js';
import type { EvidenceChainOptions } from '../../../src/evidence/verify.js';
import type { HashSetting } from '../../../src/state/store.js';
import type { Arrival, Recorded, Usage } from './judge.js';
import { CAPS } from './rules.js';

const linesOf = (file: string): string[] => readFileSync(file, 'utf8').split('\n').filter((line) => line !== '');

export function* readArrivals(folder: string): Generator<Arrival> {
  for (const name of readdirSync(folder).filter((file) => file.startsWith('arrived-')).sort()) for (const line of linesOf(join(folder, name))) yield JSON.parse(line) as Arrival;
}

/** When the remote server saw a connection close that had brought no whole request, in order. */
export const readUnused = (folder: string): number[] =>
  readdirSync(folder).filter((file) => file.startsWith('unused-')).flatMap((name) => linesOf(join(folder, name)).map((line) => (JSON.parse(line) as { at: number }).at)).sort((a, b) => a - b);

/** How long a tool server had no time for anything new, each time (`watchStalls`). */
export const readStalls = (folder: string): number[] =>
  readdirSync(folder).filter((file) => file.startsWith('stalled-')).flatMap((name) => linesOf(join(folder, name)).map((line) => JSON.parse(line) as { from: number; to: number }).map(({ from, to }) => to - from));

/** The evidence as the sink has it, and whether its chain holds, checked with MCPack's own verifier, 2,000 records at a time. */
export function readEvidence(folder: string, setting: HashSetting, journalEnd: number): { readonly records: AsyncIterable<Recorded>; readonly chain: () => string | undefined } {
  let problem: string | undefined;
  let at: EvidenceChainOptions = { setting };
  let last = 0;
  const check = (batch: readonly Recorded[]): void => {
    if (problem !== undefined || batch.length === 0) return;
    const result = verifyEvidenceChain(batch, at);
    if (!result.ok) problem = `${result.problem} at record ${result.evidenceSeq ?? '?'}`;
    else if (last === 0 && (batch[0] as unknown as { evidenceSeq: number }).evidenceSeq !== 1) problem = 'the first record is missing';
    else {
      last = result.last!.evidenceSeq;
      at = { setting: result.setting, after: result.last! };
    }
  };
  async function* records(): AsyncGenerator<Recorded> {
    let batch: Recorded[] = [];
    for (const name of existsSync(folder) ? readdirSync(folder).filter((file) => /^evidence-\d{16}\.jsonl$/.test(file)).sort() : []) {
      for await (const line of createInterface({ input: createReadStream(join(folder, name)), crlfDelay: Infinity })) {
        const record = JSON.parse(line) as Recorded;
        batch.push(record);
        if (batch.length === 2_000) batch = (check(batch), []);
        yield record;
      }
    }
    check(batch);
  }
  return { records: records(), chain: () => problem ?? (last === journalEnd ? undefined : `the sink ends at record ${last}, the journal at ${journalEnd}`) };
}

export interface JournalRead {
  readonly usage: { readonly plans: Map<string, Usage>; readonly caps: Map<string, Usage> };
  readonly evidenceEnd: number;
  readonly setting: HashSetting;
  readonly damage: string | undefined;
}

/** What the closed journal has counted. Its state is the last value of each key, over the file from its start. */
export async function readJournal(folder: string): Promise<JournalRead> {
  const state = new Map<string, unknown>();
  const report = await inspectJournal(join(folder, JOURNAL_FILE), createFileOps(), {
    chainOptions: JOURNAL_CHAIN_OPTIONS,
    onBatch: ({ records }) => {
      for (const record of records) {
        if (record.kind !== 'state' || !/^(plan|rolling)\//.test(record.key)) continue;
        if (record.value === null) state.delete(record.key);
        else state.set(record.key, record.value);
      }
    },
  });
  const plans = new Map<string, Usage>();
  const windows: Usage[] = [];
  for (const [key, value] of state) {
    if (key.startsWith('plan/')) {
      const { goal, used } = value as { goal: string; used: Record<string, Usage> };
      plans.set(goal, Object.values(used)[0] ?? { calls: 0, measure: 0 });
    } else {
      const { buckets } = value as { buckets: [number, number, number][] };
      windows.push({ calls: buckets.reduce((sum, [, calls]) => sum + calls, 0), measure: buckets.reduce((sum, [, , measure]) => sum + measure, 0) });
    }
  }
  // A window's key is a keyed hash of its rule's name. There are two, and one counts calls that the other leaves out.
  windows.sort((a, b) => b.calls - a.calls);
  const caps = new Map(windows.length === 2 ? [[CAPS.calls.id, windows[0]!], [CAPS.money.id, windows[1]!]] : []);
  return { usage: { plans, caps }, evidenceEnd: report.evidenceSeq, setting: report.setting!, damage: report.damage?.description };
}
