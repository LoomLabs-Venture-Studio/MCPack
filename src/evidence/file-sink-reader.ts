/**
 * `readFileSinkRecords` (20-CONTRACTS-DRAFT §5.4 **[PUBLIC, STABLE]**; plan
 * 20-12b, Q3 E): the records a file sink holds, without globbing, in the
 * order `verifyEvidenceChain` takes them.
 *
 * - **Reads** every `evidence-<16 digits>.jsonl` in `dir` (the file sink's
 *   names, `EVIDENCE_FILE`), in name order, which is `evidenceSeq` order; one
 *   parsed record per line, as written. Other files (`checkpoints.jsonl`
 *   among them) are ignored.
 * - **Returns `unknown[]`.** It checks no record's shape:
 *   `verifyEvidenceChain` does.
 * - **Torn tail.** Only the newest file's final line, when it has no `\n`,
 *   is dropped: a write the sink never acknowledged, which it cuts itself the
 *   next time it opens. A line without `\n` at the end of an older file is
 *   read like any other.
 * - **Bad lines.** Any other line that isn't a JSON object (including an
 *   empty line, or bytes that aren't UTF-8) rejects, naming the file and the
 *   line number, never the line's contents.
 * - **Directories.** A missing or unreadable `dir` rejects; a directory with
 *   no evidence files gives `[]`.
 * - **`afterEvidenceSeq`**, a whole number from 0: records whose
 *   `evidenceSeq` is a number at or below it are left out. A record without
 *   a numeric `evidenceSeq` is kept, so `verifyEvidenceChain` reports it
 *   rather than it vanishing.
 * - **Memory.** It reads the whole directory into memory, file by file.
 *
 * Read while the sink writes, it sees each file as it is at its read: a
 * write in progress at the end of the newest file is a torn tail, dropped.
 *
 * @since v2.0 (Phase 20)
 */
import { readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { describeValue } from '../roles.js';
import { EVIDENCE_FILE } from './file-sink.js';

/** Lines are UTF-8: anything else is a bad line, never a replacement character. A BOM is kept, so JSON.parse refuses it. */
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** An error's code (`ENOENT`, `EACCES`, …), or its kind when it has none. */
function codeOf(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && /^E[A-Z0-9]+$/.test(code)) return code;
  return error instanceof Error ? error.name : typeof error;
}

/** The line as a JSON object, or undefined. The parser's message is never kept: it can quote the line. */
function parseLine(bytes: Uint8Array): Readonly<Record<string, unknown>> | undefined {
  let value: unknown;
  try {
    value = JSON.parse(UTF8.decode(bytes));
  } catch {
    return undefined;
  }
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Readonly<Record<string, unknown>>) : undefined;
}

/**
 * Every record a file sink holds in `dir`, in order (docs/contracts.md §15.4).
 * Rejects with `MCPack: …` for invalid arguments, a missing or unreadable
 * directory or file, and a bad line.
 *
 * @since v2.0 (Phase 20)
 */
export async function readFileSinkRecords(directory: string, options?: { readonly afterEvidenceSeq?: number }): Promise<readonly unknown[]> {
  if (typeof directory !== 'string' || directory === '') {
    throw new TypeError(`MCPack: readFileSinkRecords needs dir, the file sink's directory, but it is ${describeValue(directory)}.`);
  }
  // Listed and opened at one spelling, the one `join` gives: behind a link, a `..` as written leads elsewhere.
  const dir = resolve(directory);
  const given: unknown = options;
  if (given !== undefined && (typeof given !== 'object' || given === null || Array.isArray(given))) {
    throw new TypeError(`MCPack: readFileSinkRecords' options must be an object { afterEvidenceSeq? }, but they are ${describeValue(given)}.`);
  }
  const after: unknown = options?.afterEvidenceSeq;
  if (after !== undefined && !(typeof after === 'number' && Number.isSafeInteger(after) && after >= 0)) {
    throw new TypeError(`MCPack: readFileSinkRecords' afterEvidenceSeq must be a whole number from 0, but it is ${describeValue(after)}.`);
  }
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (error: unknown) {
    const code = codeOf(error);
    const what = code === 'ENOENT' ? "doesn't exist" : `can't be read (${code})`;
    throw new Error(`MCPack: the evidence directory ${JSON.stringify(dir)} ${what}.`, { cause: error });
  }
  const files = names.filter((name) => EVIDENCE_FILE.test(name)).sort();
  const records: unknown[] = [];
  for (const [index, name] of files.entries()) {
    const path = join(dir, name);
    let bytes: Buffer;
    try {
      bytes = await readFile(path);
    } catch (error: unknown) {
      throw new Error(`MCPack: the evidence file ${JSON.stringify(path)} can't be read (${codeOf(error)}).`, { cause: error });
    }
    const newest = index === files.length - 1;
    let start = 0;
    for (let line = 1; start < bytes.length; line += 1) {
      const end = bytes.indexOf(0x0a, start);
      // The newest file's last line without its line end: a write the sink never acknowledged.
      if (end < 0 && newest) break;
      const stop = end < 0 ? bytes.length : end;
      const record = parseLine(bytes.subarray(start, stop));
      if (record === undefined) throw new Error(`MCPack: line ${line} of the evidence file ${JSON.stringify(path)} isn't a JSON object.`);
      const seq = record['evidenceSeq'];
      if (!(after !== undefined && typeof seq === 'number' && seq <= after)) records.push(record);
      start = stop + 1;
    }
  }
  return Object.freeze(records);
}
