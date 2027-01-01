/**
 * The `mcpack` operator command (plan 19-10; 19-FORMAT-DRAFT §9, §11.1;
 * D-19-31; ADR-001 §4.5; T-C5):
 * - T-C5: for a byte flipped mid-file and a CRLF-converted journal, the
 *   startup refusal lists the discard list and both commands; its
 *   accept-truncation command, run as printed, succeeds and writes a `gap`
 *   record naming the range; with one more batch appended it refuses (exit 1,
 *   §9's signed-off code for a digest mismatch; the plan's "exit 2" predates
 *   the sign-off).
 * - BIN-1: `journal verify` exits 0 on a clean journal and 3 on a damaged
 *   one; the `--json` keys are exactly the documented ones.
 * - BIN-2: `journal restore` of a valid backup works; an invalid backup exits
 *   3; the damaged journal is kept.
 * - BIN-3: `restore` and `accept-truncation` exit 1 while a child process
 *   holds the shared presence lock, and without `--yes` when stdin isn't a
 *   terminal; a terminal's "yes" goes ahead.
 * - BIN-4: usage errors exit 2; `--version` prints the package version.
 * - BIN-5: `manifest hash` equals the hash `assemble` computes for the same
 *   file, reformatted or not.
 * - BIN-6: `manifest check` exits 3 with the path of the first error for each
 *   SL-6 case; `--json` has the documented keys.
 * - BIN-7 (19-13): `journal verify --checkpoints <file>` exits 0 when the
 *   journal matches every checkpoint in a `checkpoints.jsonl`, and 3 with the
 *   first divergence when it doesn't; a file that isn't one exits 3.
 * - BIN-8 (20-12a; 20-CONTRACTS-DRAFT §5.2): `manifest pins` lists a stdio
 *   command's tools over every page, as proxy mode starts it, and prints the
 *   pins startup computes for them; pasted into a manifest, they start the
 *   proxy. Every upstream it starts is gone when it returns (checked by PID).
 *
 * Every run goes through `cli()`, which checks that no raw control, BiDi or
 * invisible character reaches stdout or stderr. Journals live under the OS
 * temp directory, never a Windows drive. Tests that start a child process
 * have 30 s.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { createBuildBackend, MAX_TOOL_LIST_PAGES, type BuildToolDefinition } from '../src/backend.js';
import { canonicalise } from '../src/canonical.js';
import { prepareJournalDir } from '../src/journal/dir.js';
import { createFileOps, type FileOps } from '../src/journal/fileops.js';
import { encodeBatch, encodeRecord, HEADER_BYTES, type BatchHeader, type EvidenceEnvelope, type JournalRecord } from '../src/journal/format.js';
import { TORN_TAIL_MAX_BYTES, discardListAfter, JournalDamagedError, recover } from '../src/journal/recover.js';
import { checkpointDigest } from '../src/evidence/checkpoint.js';
import type { Checkpoint } from '../src/evidence/sink.js';
import {
  asciiJson,
  COPY_RUNNING,
  JOURNAL_VERIFY_CHECKPOINTS_JSON_KEYS,
  JOURNAL_VERIFY_JSON_KEYS,
  MCPACK_EXIT,
  MCPACK_USAGE,
  noConfirmation,
  NOTHING_TO_KEEP,
  OFFLINE_WRITER,
  RESTORE_TEMP_FILE,
  runMcpackCli,
  type McpackCliIo,
} from '../src/journal/tool.js';
import { MANIFEST_CHECK_JSON_KEYS } from '../src/manifest/cli.js';
import { createMCPackProxy, createMCPackServer } from '../src/index.js';
import { loadManifest, manifestToolEntry, manifestToolPins, MANIFEST_MAX_BYTES } from '../src/manifest/manifest.js';
import { isEnvName, pinsFromUpstream } from '../src/manifest/pins.js';
import { readUpstreams } from '../src/proxy.js';
import type { KeyProvider } from '../src/keys/provider.js';
import type { Rulebook } from '../src/rulebook/types.js';
import { assemble } from '../src/serve.js';
import { OS_ADDED } from './support/child-env.js';
import { assembleEnforcing } from './support/enforce.js';
import { createMemoryStateStore } from '../src/state/memory-store.js';
import type { StateStore } from '../src/state/store.js';
import { faultFs } from './support/fault-fs.js';
import {
  callRecord,
  compactionRecord,
  crlf,
  cut,
  firstCheckpoint,
  flipByte,
  formatOneJournal,
  JournalBuilder,
  keyedTag,
  POLICY_HASH,
  restatement,
  SETTING,
  smallJournal,
  stateRecord,
  switchCheckpoint,
  T0,
  withNewerBatch,
  writerRecord,
  type BuiltBatch,
} from './support/journal-builder.js';

// ── Fixtures ─────────────────────────────────────────────────────────────────

const ROOT = mkdtempSync(join(tmpdir(), 'mcpack-cli-'));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

const ops: FileOps = createFileOps();
const NOW = 1_765_300_000_000;
/** Child-process tests: generous, for slow CI runners. */
const CHILD = { timeout: 30_000 };
const VERSION = (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version;

/** Raw characters that must never reach a terminal (newlines aside). */
const RAW = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

interface Run {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs the command in-process and checks its output is terminal-safe. */
async function cli(argv: readonly string[], options: Partial<Pick<McpackCliIo, 'stdin' | 'fileOps' | 'now'>> = {}): Promise<Run> {
  let stdout = '';
  let stderr = '';
  const code = await runMcpackCli(argv, {
    stdout: { write: (text: string) => (stdout += text) },
    stderr: { write: (text: string) => (stderr += text) },
    now: () => NOW,
    ...options,
  });
  expect(stdout.replace(/\n/g, '')).not.toMatch(RAW);
  expect(stderr.replace(/\n/g, '')).not.toMatch(RAW);
  return { code, stdout, stderr };
}

/** A terminal on stdin that will type `input` (or nothing, then end). */
function tty(input: string | null): PassThrough & { readonly isTTY: true } {
  const stream = Object.assign(new PassThrough(), { isTTY: true as const });
  stream.end(input ?? undefined);
  return stream;
}

let dirs = 0;
/** A fresh journal directory (0700) holding `bytes` as its journal (none when undefined). */
function journalDir(bytes?: Uint8Array, name = 'j'): { readonly dir: string; readonly path: string } {
  const dir = join(ROOT, `${name}${++dirs}`);
  mkdirSync(dir, { mode: 0o700 });
  chmodSync(dir, 0o700);
  const path = join(dir, 'journal');
  if (bytes !== undefined) writeFileSync(path, bytes, { mode: 0o600 });
  return { dir, path };
}

/** The rejection of `promise` (fails the test if it resolves). */
async function rejection<T = Error>(promise: Promise<unknown>): Promise<T> {
  return promise.then(
    () => {
      throw new Error('expected a rejection');
    },
    (e: unknown) => e as T,
  );
}

/** The arguments of the refusal's accept-truncation command, as printed (paths here are plain shell words). */
function option2(message: string): string[] {
  const line = message.split('\n').find((l) => l.trim().startsWith('mcpack journal accept-truncation '));
  if (line === undefined) throw new Error('no accept-truncation command in the refusal');
  return line.trim().split(' ').slice(1);
}

/** Every batch of a journal that verifies, with its records. */
async function batchesOf(path: string): Promise<{ readonly header: BatchHeader; readonly records: readonly JournalRecord[] }[]> {
  const out: { header: BatchHeader; records: readonly JournalRecord[] }[] = [];
  const result = await recover(path, ops, { onBatch: (b) => void out.push({ header: b.header, records: b.records }) });
  expect(result.status).toBe('clean');
  return out;
}

/** A small journal with a byte flipped in batch `k`'s payload: its refusal, and everything needed to check a truncation. */
async function flipped(k = 3, batches = 6): Promise<{ b: JournalBuilder; bytes: Uint8Array; dir: string; path: string; target: BuiltBatch; refusal: JournalDamagedError }> {
  const b = smallJournal(batches);
  const target = b.batches[k]!;
  const bytes = flipByte(b.bytes(), target.offset + HEADER_BYTES + 9);
  const { dir, path } = journalDir(bytes);
  const refusal = await rejection<JournalDamagedError>(recover(path, ops));
  expect(refusal).toBeInstanceOf(JournalDamagedError);
  return { b, bytes, dir, path, target, refusal };
}

/** The keys of the JSON example under `heading` in docs/journal.md. */
function documentedKeys(heading: string): string[] {
  const doc = readFileSync(new URL('../docs/journal.md', import.meta.url), 'utf8');
  const at = doc.indexOf(heading);
  expect(at).toBeGreaterThanOrEqual(0);
  const block = /```json\n([\s\S]*?)\n```/.exec(doc.slice(at));
  return Object.keys(JSON.parse(block![1]!) as object);
}

/** A child process holding the journal's presence lock shared, as a running copy does. */
const HOLDER = `
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.argv[1]);
db.exec('PRAGMA busy_timeout = 0');
db.exec('CREATE TABLE IF NOT EXISTS lock (id INTEGER PRIMARY KEY CHECK (id = 1), v INTEGER NOT NULL); INSERT OR IGNORE INTO lock (id, v) VALUES (1, 0);');
db.exec('BEGIN');
db.prepare('SELECT v FROM lock WHERE id = 1').get();
process.stdout.write('held\\n');
setInterval(() => {}, 60000);
`;

async function holdPresence(dir: string): Promise<ChildProcess> {
  await prepareJournalDir(dir, { fileOps: ops });
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '-e', HOLDER, join(dir, 'locks', 'presence.lock')], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const exited = new Promise<void>((done) => child.once('exit', () => done()));
  cleanups.push(async () => {
    child.kill();
    await exited;
  });
  await new Promise<void>((done, fail) => {
    child.stdout!.once('data', () => done());
    child.once('exit', (code) => fail(new Error(`the lock holder exited (${String(code)})`)));
  });
  return child;
}

// ── T-C5 ─────────────────────────────────────────────────────────────────────

describe('T-C5: the refusal, then accept-truncation exactly as printed', () => {
  it('T-C5: a byte flipped mid-file: the refusal lists the discard list and both commands; its command succeeds and writes the gap record', async () => {
    const { b, bytes, dir, path, target, refusal } = await flipped();
    const afterSeq = target.firstSeq - 1;
    const last = b.batches.at(-1)!;
    // The refusal: the damage, the list, its digest and both commands with real values.
    expect(refusal.message).toContain(`Damage: journal, byte offset ${target.offset}: batch seq ${target.firstSeq}–${target.lastSeq} from writer 1 fails its checksum, and valid batches follow it.`);
    expect(refusal.message).toContain(`Accepting a truncation discards 3 acknowledged batches, seq ${b.batches[4]!.firstSeq}–${last.lastSeq} (writer 1):`);
    expect(refusal.message).toContain(`Discard-list digest: ${refusal.discardDigest}`);
    expect(refusal.message).toContain(`mcpack journal restore ${dir} --from BACKUP_DIR`);
    const args = option2(refusal.message);
    expect(args).toEqual(['journal', 'accept-truncation', dir, '--after-seq', String(afterSeq), '--discard-digest', refusal.discardDigest]);
    // verify prints the same list, digest and commands.
    const verified = await cli(['journal', 'verify', dir]);
    expect(verified.code).toBe(MCPACK_EXIT.invalid);
    expect(verified.stdout).toContain(`  mcpack journal accept-truncation ${dir} --after-seq ${afterSeq} --discard-digest ${refusal.discardDigest}\n`);

    const run = await cli([...args, '--yes']);
    expect(run).toMatchObject({ code: MCPACK_EXIT.ok, stderr: '' });
    const quarantineFile = `quarantine/accepted-${afterSeq}-${NOW}.bin`;
    expect(run.stdout).toBe(
      [
        `Accepting a truncation discards 3 acknowledged batches, seq ${b.batches[4]!.firstSeq}–${last.lastSeq} (writer 1):`,
        '  3 calls, 3 holds, 0 approvals, 3 quota changes.',
        `  ${(bytes.length - target.offset).toLocaleString('en-US')} bytes after seq ${afterSeq}, from byte offset ${target.offset}. IDs: mcpack journal verify ${dir}`,
        `The bytes are kept in ${quarantineFile}, and a gap record at seq ${target.firstSeq} names seq ${target.firstSeq}–${last.lastSeq}.`,
        `Accepted: the journal ends at seq ${target.firstSeq} (the gap record, under the offline tools' writer 0); the discarded bytes are in ${quarantineFile}. Start the gate again.`,
        '',
      ].join('\n'),
    );
    // The bytes are quarantined exactly; the journal is the kept prefix and one gap batch.
    expect(readFileSync(join(dir, quarantineFile))).toEqual(Buffer.from(bytes.subarray(target.offset)));
    const batches = await batchesOf(path);
    expect(batches).toHaveLength(4);
    const gapBatch = batches[3]!;
    // Writer 0, reserved for offline tools, with no writer record: 19-04's verifier accepts it, and the copies'
    // highest writer number stays 1, so the next copy still takes 2.
    expect(OFFLINE_WRITER).toBe(0);
    expect(gapBatch.header).toMatchObject({ firstSeq: target.firstSeq, count: 1, writer: OFFLINE_WRITER, time: NOW });
    expect(gapBatch.records.map((r) => r.kind)).toEqual(['evidence']);
    expect((await recover(path, ops)).maxWriter).toBe(1);
    const gap = (gapBatch.records[0] as EvidenceEnvelope).record as unknown as Record<string, unknown>;
    expect(gap).toMatchObject({
      v: 0,
      phase: 'gap',
      seq: target.firstSeq,
      ts: NOW,
      policyHash: POLICY_HASH,
      cause: 'accepted_truncation',
      lastGoodSeq: afterSeq,
      discardedBytes: bytes.length - target.offset,
      discarded: { fromSeq: target.firstSeq, throughSeq: last.lastSeq },
      quarantineFile,
    });
    expect(gap.decisionId).toMatch(/^gap_[A-Za-z0-9_-]{22}$/);
    expect(statSync(path).size).toBe(target.offset + HEADER_BYTES + gapBatch.header.payloadBytes);
    expect(await cli(['journal', 'verify', dir])).toMatchObject({ code: MCPACK_EXIT.ok });
  });

  it('T-C5: a CRLF-converted journal (sparing the first batch): the printed command succeeds and the gap names the range', async () => {
    const b = new JournalBuilder();
    b.add([firstCheckpoint(), writerRecord(1)]);
    b.add([stateRecord('usage/a', { used: 1 })], { writer: 10 }); // writer 10 puts an LF in this header
    for (let i = 0; i < 4; i += 1) b.add([callRecord(SETTING, `dec_${i}`)]);
    const converted = crlf(b.bytes());
    const { dir, path } = journalDir(converted);
    const refusal = await rejection<JournalDamagedError>(recover(path, ops));
    expect(refusal.message).toMatch(/the batch after seq 2 has a header that fails its checksum, and valid batches follow it\./);
    expect(refusal.message).toContain(`mcpack journal restore ${dir} --from BACKUP_DIR`);
    expect(refusal.discard.batches.length).toBeGreaterThan(0);
    const run = await cli([...option2(refusal.message), '--yes']);
    expect(run.code).toBe(MCPACK_EXIT.ok);
    const throughSeq = Math.max(...refusal.discard.batches.map((x) => x.lastSeq));
    const batches = await batchesOf(path);
    expect(batches).toHaveLength(2);
    expect((batches[1]!.records[0] as EvidenceEnvelope).record).toMatchObject({
      phase: 'gap',
      seq: 3,
      cause: 'accepted_truncation',
      lastGoodSeq: 2,
      discardedBytes: converted.length - b.batches[1]!.offset,
      discarded: { fromSeq: 3, throughSeq },
    });
    // The gap batch is the offline tools' writer 0.
    expect(batches[1]!.header.writer).toBe(OFFLINE_WRITER);
  });

  it('T-C5: with one more batch appended after the list was shown, the same command refuses (exit 1) and changes nothing', async () => {
    const { b, bytes, dir, path, refusal } = await flipped();
    const extra = encodeBatch({ writer: 7, firstSeq: b.batches.at(-1)!.lastSeq + 1, time: T0 + 60_000, frames: b.batches[1]!.records.map(encodeRecord) });
    const grown = Buffer.concat([bytes, extra]);
    writeFileSync(path, grown);
    const run = await cli([...option2(refusal.message), '--yes']);
    expect(run.code).toBe(MCPACK_EXIT.refused);
    const recomputed = (await discardListAfter(path, refusal.damage.afterSeq, ops)).digest;
    expect(recomputed).not.toBe(refusal.discardDigest);
    expect(run.stderr).toBe(
      `mcpack: the discard list after seq ${refusal.damage.afterSeq} has the digest ${recomputed}, not the ${refusal.discardDigest} you gave: ` +
        `the journal isn't the one that list was made from, so nothing was changed. Review it again with: mcpack journal verify ${dir}\n`,
    );
    expect(run.stdout).toBe('');
    expect(readFileSync(path)).toEqual(grown);
    expect(readdirSync(join(dir, 'quarantine'))).toEqual([]);
  });
});

// ── accept-truncation: the rest ──────────────────────────────────────────────

describe('journal accept-truncation', () => {
  it('quarantines first, then writes and fsyncs the gap batch, then cuts and fsyncs, then fsyncs the directory', async () => {
    const { dir, path, refusal } = await flipped();
    const faults = faultFs();
    const run = await cli([...option2(refusal.message), '--yes'], { fileOps: createFileOps(faults.raw) });
    expect(run.code).toBe(MCPACK_EXIT.ok);
    const q = join(dir, `quarantine/accepted-${refusal.damage.afterSeq}-${NOW}.bin`);
    // The prepared directory's own fsyncs come first; from the quarantine file on, the order is the plan's.
    const order = faults.fsynced.slice(faults.fsynced.indexOf(join(dir, 'quarantine')));
    expect(order).toEqual([join(dir, 'quarantine'), q, path, path, dir]);
  });

  it('a failure after the gap batch is written leaves a journal the next start refuses again, never one that verifies without its gap', async () => {
    const { b, dir, path, target, refusal } = await flipped();
    const faults = faultFs().fail('ftruncate', 'EIO');
    const run = await cli([...option2(refusal.message), '--yes'], { fileOps: createFileOps(faults.raw) });
    expect(run).toMatchObject({ code: MCPACK_EXIT.io, stderr: 'mcpack: the journal failed (ftruncate: EIO); nothing more is written or acknowledged until a restart.\n' });
    expect(existsSync(join(dir, `quarantine/accepted-${refusal.damage.afterSeq}-${NOW}.bin`))).toBe(true);
    const again = await rejection<JournalDamagedError>(recover(path, ops));
    // The gap record is in the journal (seq afterSeq + 1); the old bytes after it are the damage now.
    expect(again.damage.afterSeq).toBe(target.firstSeq);
    expect(again.discard.batches.at(-1)!.lastSeq).toBe(b.batches.at(-1)!.lastSeq);
  });

  it('--after-seq 0 (the first batch damaged, as by a CRLF conversion) is refused (exit 1) before anything is read; verify offers a new history instead', async () => {
    const converted = crlf(smallJournal(3, { writer: 10 }).bytes());
    const { dir, path } = journalDir(converted);
    const refusal = await rejection<JournalDamagedError>(recover(path, ops));
    // The startup refusal no longer offers a truncation here; typed by hand, with the list's real digest, it is refused.
    expect(refusal.damage.afterSeq).toBe(0);
    expect(refusal.message).not.toContain('accept-truncation');
    expect(refusal.message).toContain('  Option 2, accepting a truncation, isn\'t available: the first batch is damaged, so nothing valid remains to keep.');
    const args = ['journal', 'accept-truncation', dir, '--after-seq', '0', '--discard-digest', refusal.discardDigest];
    for (const extra of [['--yes'], []]) {
      expect(await cli([...args, ...extra])).toEqual({ code: MCPACK_EXIT.refused, stdout: '', stderr: `mcpack: ${NOTHING_TO_KEEP}\n` });
    }
    expect(NOTHING_TO_KEEP).toBe(
      "--after-seq 0 keeps nothing: when the journal's first batch is damaged, nothing valid remains to keep. Restore a backup with " +
        'mcpack journal restore, or stop every copy and move the journal directory away to start a new history; nothing was changed',
    );
    expect(readFileSync(path)).toEqual(Buffer.from(converted));
    expect(readdirSync(dir)).toEqual(['journal']);
    const verified = await cli(['journal', 'verify', dir]);
    expect(verified.code).toBe(MCPACK_EXIT.invalid);
    // As the startup refusal: the damage and both options, without a truncation's list.
    expect(verified.stdout).toBe(
      [
        `journal: no valid batch in ${converted.length.toLocaleString('en-US')} bytes`,
        `damage: journal, byte offset 0: ${refusal.damage.description}.`,
        'Option 1, restore from a backup, then start again:',
        `  mcpack journal restore ${dir} --from BACKUP_DIR`,
        "Option 2, accepting a truncation, isn't available: the first batch is damaged, so nothing valid remains to keep.",
        '  To start a new history instead, stop every copy and move the journal directory away.',
        '',
      ].join('\n'),
    );
  });

  it('a gap with no complete batch after the cut names the bytes, not a seq range', async () => {
    // Garbage after the last batch, more than one batch long: not a torn tail.
    const b = smallJournal(2);
    const bytes = Buffer.concat([b.bytes(), Buffer.alloc(TORN_TAIL_MAX_BYTES + 1, 0xab)]);
    const { dir, path } = journalDir(bytes);
    const refusal = await rejection<JournalDamagedError>(recover(path, ops));
    expect(refusal.discard.batches).toEqual([]);
    const run = await cli([...option2(refusal.message), '--yes']);
    expect(run.code).toBe(MCPACK_EXIT.ok);
    expect(run.stdout).toContain('Accepting a truncation discards no acknowledged batches:\n  0 calls, 0 holds, 0 approvals, 0 quota changes.\n');
    expect(run.stdout).toContain(`a gap record at seq ${b.chain.headSeq + 1} names the discarded bytes.`);
    const gap = (await batchesOf(path)).at(-1)!.records[0] as EvidenceEnvelope;
    expect(gap.record).toMatchObject({ phase: 'gap', lastGoodSeq: b.chain.headSeq, discardedBytes: TORN_TAIL_MAX_BYTES + 1 });
    expect(gap.record).not.toHaveProperty('discarded');
  });

  it('refuses (exit 1) an --after-seq that is not a verified batch end, and when nothing follows it; nothing changes', async () => {
    const { bytes, dir, path, target, refusal } = await flipped();
    const digest = refusal.discardDigest;
    const inside = await cli(['journal', 'accept-truncation', dir, '--after-seq', '1', '--discard-digest', digest, '--yes']);
    expect(inside).toMatchObject({
      code: MCPACK_EXIT.refused,
      stderr: "mcpack: seq 1 is inside the batch that ends at seq 2; truncate after a batch's last seq; nothing was changed\n",
    });
    const past = await cli(['journal', 'accept-truncation', dir, '--after-seq', String(target.lastSeq), '--discard-digest', digest, '--yes']);
    expect(past.code).toBe(MCPACK_EXIT.refused);
    expect(past.stderr).toContain(`the journal is damaged after seq ${target.firstSeq - 1}, before seq ${target.lastSeq}; a truncation keeps only verified batches; nothing was changed`);
    expect(readFileSync(path)).toEqual(Buffer.from(bytes));
    // A clean journal: nothing follows its last seq.
    const clean = smallJournal(2);
    const c = journalDir(clean.bytes());
    const { digest: empty } = await discardListAfter(c.path, clean.chain.headSeq, ops);
    const nothing = await cli(['journal', 'accept-truncation', c.dir, '--after-seq', String(clean.chain.headSeq), '--discard-digest', empty, '--yes']);
    expect(nothing).toMatchObject({
      code: MCPACK_EXIT.refused,
      stderr: `mcpack: nothing follows seq ${clean.chain.headSeq}, so there is no truncation to accept; nothing was changed\n`,
    });
  });

  it('a missing directory or journal, a directory that is not private, and an I/O failure exit 4', async () => {
    const { refusal, dir, path, bytes } = await flipped();
    const args = option2(refusal.message);
    const elsewhere = join(ROOT, 'nowhere');
    expect(await cli(['journal', 'accept-truncation', elsewhere, ...args.slice(3), '--yes'])).toMatchObject({
      code: MCPACK_EXIT.io,
      stderr: `mcpack: there is no journal directory at ${elsewhere}\n`,
    });
    const empty = journalDir();
    expect(await cli(['journal', 'accept-truncation', empty.dir, ...args.slice(3), '--yes'])).toMatchObject({
      code: MCPACK_EXIT.io,
      stderr: `mcpack: there is no journal at ${empty.path}\n`,
    });
    chmodSync(dir, 0o755);
    expect(await cli([...args, '--yes'])).toMatchObject({
      code: MCPACK_EXIT.io,
      stderr: 'mcpack: the journal directory must belong to this user with mode 0700, but it has mode 0755.\n',
    });
    chmodSync(dir, 0o700);
    const faults = faultFs().fail('fsync', 'EIO');
    const failed = await cli([...args, '--yes'], { fileOps: createFileOps(faults.raw) });
    expect(failed.code).toBe(MCPACK_EXIT.io);
    expect(failed.stderr).toMatch(/^mcpack: the journal failed \(fsync(Dir)?: EIO\); nothing more is written or acknowledged until a restart\.\n$/);
    // A read error while recomputing the list (the look for a newer format, which decides nothing then, met the first), and a directory that can't be examined.
    const unreadable = await cli([...args, '--yes'], { fileOps: createFileOps(faultFs().fail('read', 'EIO').fail('read', 'EIO').raw) });
    expect(unreadable).toMatchObject({ code: MCPACK_EXIT.io, stderr: 'mcpack: EIO: injected fault, read\n' });
    const hidden = await cli([...args, '--yes'], { fileOps: createFileOps(faultFs().fail('lstat', 'EACCES').raw) });
    expect(hidden).toMatchObject({ code: MCPACK_EXIT.io, stderr: 'mcpack: EACCES: injected fault, lstat\n' });
    expect(readFileSync(path)).toEqual(Buffer.from(bytes));
  });
});

// ── BIN-1: verify ────────────────────────────────────────────────────────────

describe('BIN-1: journal verify', () => {
  it('BIN-1: a clean journal exits 0 with §9\'s summary', async () => {
    const { dir } = journalDir(smallJournal(4).bytes());
    expect(await cli(['journal', 'verify', dir])).toEqual({
      code: MCPACK_EXIT.ok,
      stdout: 'journal: 18 records in 5 batches, seq 1–18, evidence 1–9; setting sha384 c1/p1 since seq 1\nwriter: writer 1, generation 7, mode enforce, report not recorded\ndamage: none\n',
      stderr: '',
    });
  });

  it('BIN-1: --json has exactly the documented keys, with the summary\'s values', async () => {
    expect(documentedKeys('#### `journal verify --json`')).toEqual([...JOURNAL_VERIFY_JSON_KEYS]);
    const { dir } = journalDir(smallJournal(4).bytes());
    const run = await cli(['journal', 'verify', dir, '--json']);
    expect(run.code).toBe(MCPACK_EXIT.ok);
    const json = JSON.parse(run.stdout) as Record<string, unknown>;
    expect(Object.keys(json)).toEqual([...JOURNAL_VERIFY_JSON_KEYS]);
    expect(json).toEqual({
      records: 18,
      batches: 5,
      seq: { first: 1, last: 18 },
      evidenceSeq: { first: 1, last: 9 },
      settings: [{ fromSeq: 1, alg: 'sha384', contentKeyId: 'c1', principalKeyId: 'p1', reason: 'first' }],
      tail: null,
      damage: null,
      writers: [{ seq: 2, writer: 1, generation: 7, mode: 'enforce', enforcement: null }],
      unknownPhases: { records: 0, phases: [] },
    });
  });

  it('21A-10: one writer: line per writer record, old and new, in text and in --json (contracts draft §1.8)', async () => {
    const b = new JournalBuilder();
    b.add([firstCheckpoint(), writerRecord(1)]);
    b.add([writerRecord(2, T0, { mode: 'watch', enforcement: { checked: true, failed: ['ancestor_user', 'launcher', 'declaration'] } })]);
    b.add([writerRecord(3, T0, { mode: 'enforce', enforcement: { checked: true, failed: [] } })]);
    b.add([writerRecord(4, T0, { mode: 'watch', enforcement: { checked: false, failed: [] }, generation: null })]);
    const { dir } = journalDir(b.bytes());
    const text = await cli(['journal', 'verify', dir]);
    expect(text.code).toBe(MCPACK_EXIT.ok);
    expect(text.stdout.split('\n').filter((line) => line.startsWith('writer:'))).toEqual([
      'writer: writer 1, generation 7, mode enforce, report not recorded',
      'writer: writer 2, generation 7, mode watch, failed ancestor_user launcher declaration',
      'writer: writer 3, generation 7, mode enforce, failed none',
      'writer: writer 4, generation none, mode watch, check not run',
    ]);
    // The summary stays the first line and the verdict the one after the writers.
    expect(text.stdout.split('\n')[0]).toMatch(/^journal: /);
    expect(text.stdout).toMatch(/writer 4[^\n]*\ndamage: none\n$/);
    const json = JSON.parse((await cli(['journal', 'verify', dir, '--json'])).stdout) as { writers: unknown[] };
    expect(json.writers).toEqual([
      { seq: 2, writer: 1, generation: 7, mode: 'enforce', enforcement: null },
      { seq: 3, writer: 2, generation: 7, mode: 'watch', enforcement: { checked: true, failed: ['ancestor_user', 'launcher', 'declaration'] } },
      { seq: 4, writer: 3, generation: 7, mode: 'enforce', enforcement: { checked: true, failed: [] } },
      { seq: 5, writer: 4, generation: null, mode: 'watch', enforcement: { checked: false, failed: [] } },
    ]);
  });

  it('BIN-1: a damaged journal exits 3 with the damage, every discarded batch with its IDs, the digest and both options', async () => {
    const { b, dir, target, refusal } = await flipped(3, 4);
    const last = b.batches[4]!;
    const run = await cli(['journal', 'verify', dir]);
    expect(run.code).toBe(MCPACK_EXIT.invalid);
    expect(run.stdout).toBe(
      [
        `journal: 10 records in 3 batches, seq 1–10, evidence 1–5; setting sha384 c1/p1 since seq 1`,
        'writer: writer 1, generation 7, mode enforce, report not recorded',
        `damage: journal, byte offset ${target.offset}: batch seq 11–14 from writer 1 fails its checksum, and valid batches follow it.`,
        'Accepting a truncation discards 1 acknowledged batch, seq 15–18 (writer 1):',
        '  1 call, 1 hold, 0 approvals, 1 quota change.',
        `  seq 15–18, writer 1, byte offset ${last.offset}, ${new Date(last.time).toISOString()}:`,
        '    calls: dec_4',
        '    holds: hold_4',
        `    quota changes: ${(last.records[0] as { key: string }).key}`,
        `  Discard-list digest: ${refusal.discardDigest}`,
        'Option 1, restore from a backup, then start again:',
        `  mcpack journal restore ${dir} --from BACKUP_DIR`,
        'Option 2, accept exactly the listed truncation, then start again:',
        `  mcpack journal accept-truncation ${dir} --after-seq 10 --discard-digest ${refusal.discardDigest}`,
        '',
      ].join('\n'),
    );
    const json = JSON.parse((await cli(['journal', 'verify', dir, '--json'])).stdout) as { damage: Record<string, unknown>; tail: unknown };
    expect(Object.keys(json.damage)).toEqual(['offset', 'kind', 'batch', 'afterSeq', 'description', 'discardDigest', 'discard']);
    expect(json.damage).toEqual({ ...refusal.damage, discardDigest: refusal.discardDigest, discard: JSON.parse(JSON.stringify(refusal.discard)) });
    expect(json.tail).toBeNull();
  });

  it('BIN-1: a batch with no calls, holds, approvals or quota changes says so; several writers are listed', async () => {
    const b = smallJournal(2);
    b.add([stateRecord('mcpack/x', 1)], { writer: 3 });
    b.add([stateRecord('mcpack/y', 2)], { writer: 4 });
    const bytes = flipByte(b.bytes(), b.batches[2]!.offset + HEADER_BYTES + 9);
    const run = await cli(['journal', 'verify', journalDir(bytes).dir]);
    expect(run.stdout).toContain('Accepting a truncation discards 2 acknowledged batches, seq 11–12 (writers 3 and 4):\n  0 calls, 0 holds, 0 approvals, 0 quota changes.\n');
    expect(run.stdout).toContain('    no calls, holds, approvals or quota changes\n');
  });

  it('BIN-1: an incomplete last batch exits 0: no damage, a tail line, and tail in --json', async () => {
    const b = smallJournal(3);
    const last = b.batches.at(-1)!;
    const { dir } = journalDir(cut(b.bytes(), last.offset + 50));
    const run = await cli(['journal', 'verify', dir]);
    expect(run.code).toBe(MCPACK_EXIT.ok);
    expect(run.stdout).toBe(
      'journal: 10 records in 3 batches, seq 1–10, evidence 1–5; setting sha384 c1/p1 since seq 1\nwriter: writer 1, generation 7, mode enforce, report not recorded\ndamage: none\n' +
        `tail: the last 50 bytes, from byte offset ${last.offset}, are an incomplete batch after seq 10: a write in progress, ` +
        'or a torn tail the next start quarantines and records with a gap record.\n',
    );
    const json = JSON.parse((await cli(['journal', 'verify', dir, '--json'])).stdout) as Record<string, unknown>;
    expect(json).toMatchObject({ tail: { offset: last.offset, bytes: 50, afterSeq: 10 }, damage: null });
  });

  it('BIN-1: an empty journal, one with no valid batch, a hash switch and counts past a thousand', async () => {
    const empty = await cli(['journal', 'verify', journalDir(new Uint8Array(0)).dir, '--json']);
    expect(JSON.parse(empty.stdout)).toEqual({ records: 0, batches: 0, seq: null, evidenceSeq: null, settings: [], tail: null, damage: null, writers: [], unknownPhases: { records: 0, phases: [] } });
    expect((await cli(['journal', 'verify', journalDir(new Uint8Array(0)).dir])).stdout).toBe('journal: empty\ndamage: none\n');
    const converted = crlf(smallJournal(1, { writer: 10 }).bytes());
    const none = await cli(['journal', 'verify', journalDir(converted).dir]);
    expect(none.code).toBe(MCPACK_EXIT.invalid);
    expect(none.stdout.split('\n')[0]).toBe(`journal: no valid batch in ${converted.length.toLocaleString('en-US')} bytes`);

    const b = new JournalBuilder();
    b.add([firstCheckpoint()]);
    b.add([switchCheckpoint({ alg: 'sha384', contentKeyId: 'c2', principalKeyId: 'p1' })]);
    b.add(Array.from({ length: 1000 }, (_, i) => stateRecord(`k/${i}`, i)));
    const run = await cli(['journal', 'verify', journalDir(b.bytes()).dir]);
    expect(run.stdout).toBe(
      'journal: 1,002 records in 3 batches, seq 1–1002, evidence 1–2; setting sha384 c1/p1 since seq 1, then sha384 c2/p1 since seq 3\ndamage: none\n',
    );
    const single = new JournalBuilder();
    single.add([firstCheckpoint()]);
    expect((await cli(['journal', 'verify', journalDir(single.bytes()).dir])).stdout).toContain('journal: 1 record in 1 batch, seq 1, evidence 1;');
  });

  it('BIN-1: journal strings are escaped in text and ASCII in --json, exactly recoverable', async () => {
    const odd = 'dec_\u001b[31m\u202eevil\u200b';
    const b = smallJournal(2);
    b.add([callRecord(SETTING, odd)]);
    const bytes = flipByte(b.bytes(), b.batches[2]!.offset + HEADER_BYTES + 9);
    const { dir } = journalDir(bytes);
    const text = await cli(['journal', 'verify', dir]);
    expect(text.stdout).toContain('    calls: dec_\\u{1b}[31m\\u{202e}evil\\u{200b}\n');
    const json = await cli(['journal', 'verify', dir, '--json']);
    expect(json.stdout).toMatch(/^[\x20-\x7e\n]*$/);
    expect(json.stdout).toContain('dec_\\u001b[31m\\u202eevil\\u200b');
    expect((JSON.parse(json.stdout) as { damage: { discard: { batches: { calls: string[] }[] } } }).damage.discard.batches[0]!.calls).toEqual([odd]);
    // An argument with control characters is escaped too.
    const named = await cli(['journal', 'verify', join(ROOT, 'x\u001b[2J')]);
    expect(named.stderr).toBe(`mcpack: there is no journal at ${join(ROOT, 'x\\u{1b}[2J', 'journal')}\n`);
    expect(asciiJson({ s: 'é\u{1f600}' })).toBe('{\n  "s": "\\u00e9\\ud83d\\ude00"\n}');
  });

  it('BIN-1: a journal replaced during the read (compaction) is read again; replaced every time, it exits 4', async () => {
    const b = smallJournal(2);
    const { dir, path } = journalDir(b.bytes());
    const replace = (): void => {
      writeFileSync(join(dir, 'next'), b.bytes(), { mode: 0o600 });
      renameSync(join(dir, 'next'), path);
    };
    let swaps = 0;
    const once = faultFs().before('open', (file, flags) => {
      if (file === path && flags === 'r' && swaps++ === 0) replace();
    });
    expect(await cli(['journal', 'verify', dir], { fileOps: createFileOps(once.raw) })).toMatchObject({ code: MCPACK_EXIT.ok });
    expect(swaps).toBe(2);
    const always = faultFs().before('open', (file, flags) => {
      if (file === path && flags === 'r') replace();
    });
    expect(await cli(['journal', 'verify', dir], { fileOps: createFileOps(always.raw) })).toEqual({
      code: MCPACK_EXIT.io,
      stdout: '',
      stderr: 'mcpack: the journal was replaced (by compaction) during each of 3 reads; run verify again\n',
    });
  });

  it('BIN-1: a missing journal, a system error and an unexpected failure exit 4', async () => {
    const { dir, path } = journalDir();
    expect(await cli(['journal', 'verify', dir])).toMatchObject({ code: MCPACK_EXIT.io, stderr: `mcpack: there is no journal at ${path}\n` });
    writeFileSync(path, smallJournal(1).bytes());
    const denied = await cli(['journal', 'verify', dir], { fileOps: createFileOps(faultFs().fail('open', 'EACCES').raw) });
    expect(denied).toMatchObject({ code: MCPACK_EXIT.io, stderr: 'mcpack: EACCES: injected fault, open\n' });
    const lstatDenied = await cli(['journal', 'verify', dir], { fileOps: createFileOps(faultFs().fail('lstat', 'EACCES').raw) });
    expect(lstatDenied.stderr).toBe('mcpack: EACCES: injected fault, lstat\n');
    const odd = faultFs().before('stat', () => {
      throw new TypeError('not a system error');
    });
    expect(await cli(['journal', 'verify', dir], { fileOps: createFileOps(odd.raw) })).toMatchObject({
      code: MCPACK_EXIT.io,
      stderr: 'mcpack: unexpected failure (TypeError)\n',
    });
    const thrown = faultFs().before('stat', () => {
      throw 'a string';
    });
    expect((await cli(['journal', 'verify', dir], { fileOps: createFileOps(thrown.raw) })).stderr).toBe('mcpack: unexpected failure (string)\n');
  });
});

// ── BIN-2: restore ───────────────────────────────────────────────────────────

describe('BIN-2: journal restore', () => {
  /** A backup directory holding `bytes` as its journal. */
  const backupOf = (bytes: Uint8Array): string => journalDir(bytes, 'backup').dir;

  it('BIN-2: a valid backup replaces a damaged journal, which is kept as journal.damaged-<ms> (the same file)', async () => {
    const { bytes, dir, path, target } = await flipped();
    const inode = statSync(path).ino;
    const good = smallJournal(3).bytes();
    const backup = backupOf(good);
    const run = await cli(['journal', 'restore', dir, '--from', backup, '--yes']);
    expect(run.code).toBe(MCPACK_EXIT.ok);
    expect(run.stdout).toBe(
      [
        'Backup: 14 records in 4 batches, seq 1–14, evidence 1–7; setting sha384 c1/p1 since seq 1; verifies clean.',
        `The journal now: damaged at byte offset ${target.offset} (batch seq 11–14 from writer 1 fails its checksum, and valid batches follow it).`,
        `Restoring keeps the journal as journal.damaged-${NOW} and puts the backup's journal in its place.`,
        'Warning: if a checkpoint store holds a checkpoint after seq 14, the gate will still refuse to start, by design: the backup is older than evidence already anchored.',
        `Restored: the journal is the backup's, seq 1–14; the replaced journal is kept as journal.damaged-${NOW}. Start the gate again.`,
        '',
      ].join('\n'),
    );
    expect(readFileSync(path)).toEqual(Buffer.from(good));
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const kept = join(dir, `journal.damaged-${NOW}`);
    expect(readFileSync(kept)).toEqual(Buffer.from(bytes));
    expect(statSync(kept).ino).toBe(inode);
    expect(existsSync(join(dir, RESTORE_TEMP_FILE))).toBe(false);
    expect((await recover(path, ops)).status).toBe('clean');
  });

  it('BIN-2: an invalid backup (damaged or empty) exits 3; the damaged journal stays as it was', async () => {
    const { bytes, dir, path } = await flipped();
    const damagedBackup = backupOf(flipByte(smallJournal(3).bytes(), 200));
    const run = await cli(['journal', 'restore', dir, '--from', damagedBackup, '--yes']);
    expect(run.code).toBe(MCPACK_EXIT.invalid);
    expect(run.stderr).toMatch(/^mcpack: the backup's journal is damaged, so nothing was restored: byte offset \d+: .+\n$/);
    expect(run.stdout).toBe('');
    const empty = await cli(['journal', 'restore', dir, '--from', backupOf(new Uint8Array(0)), '--yes']);
    expect(empty).toMatchObject({ code: MCPACK_EXIT.invalid, stderr: "mcpack: the backup's journal is empty, so nothing was restored\n" });
    expect(readFileSync(path)).toEqual(Buffer.from(bytes));
    expect(readdirSync(dir).filter((name) => name.startsWith('journal'))).toEqual(['journal']);
  });

  it('BIN-2: a backup ending in an incomplete batch is restored; a clean journal is described; no journal at all is fine', async () => {
    const b = smallJournal(3);
    const torn = cut(b.bytes(), b.batches.at(-1)!.offset + 30);
    const current = smallJournal(4);
    const { dir, path } = journalDir(current.bytes());
    const run = await cli(['journal', 'restore', dir, '--from', backupOf(torn), '--yes']);
    expect(run.code).toBe(MCPACK_EXIT.ok);
    expect(run.stdout).toContain('Backup: 10 records in 3 batches, seq 1–10, evidence 1–5; setting sha384 c1/p1 since seq 1; verifies, with an incomplete last batch.\n');
    expect(run.stdout).toContain('The journal now: 18 records in 5 batches, seq 1–18, evidence 1–9; setting sha384 c1/p1 since seq 1; verifies clean.\n');
    expect(readFileSync(path)).toEqual(Buffer.from(torn));
    const none = journalDir();
    const fresh = await cli(['journal', 'restore', none.dir, '--from', backupOf(b.bytes()), '--yes']);
    expect(fresh.code).toBe(MCPACK_EXIT.ok);
    expect(fresh.stdout).toContain("The journal now: none.\nRestoring puts the backup's journal in place.\n");
    expect(fresh.stdout).toContain("Restored: the journal is the backup's, seq 1–14. Start the gate again.\n");
    expect(readdirSync(none.dir).filter((name) => name.startsWith('journal'))).toEqual(['journal']);
  });

  it('BIN-2: a stale copy from an interrupted restore is replaced', async () => {
    const { dir, path } = await flipped();
    writeFileSync(join(dir, RESTORE_TEMP_FILE), 'stale');
    const good = smallJournal(2).bytes();
    expect((await cli(['journal', 'restore', dir, '--from', backupOf(good), '--yes'])).code).toBe(MCPACK_EXIT.ok);
    expect(readFileSync(path)).toEqual(Buffer.from(good));
  });

  it('BIN-2: refusals: no directory or backup journal (4), the journal directory as its own backup (2), an I/O failure (4)', async () => {
    const { dir, path, bytes } = await flipped();
    const elsewhere = join(ROOT, 'missing-dir');
    expect(await cli(['journal', 'restore', elsewhere, '--from', dir, '--yes'])).toMatchObject({
      code: MCPACK_EXIT.io,
      stderr: `mcpack: there is no journal directory at ${elsewhere}\n`,
    });
    const emptyBackup = journalDir();
    expect(await cli(['journal', 'restore', dir, '--from', emptyBackup.dir, '--yes'])).toMatchObject({
      code: MCPACK_EXIT.io,
      stderr: `mcpack: there is no journal to restore at ${emptyBackup.path}\n`,
    });
    expect(await cli(['journal', 'restore', dir, '--from', `${dir}/.`, '--yes'])).toMatchObject({
      code: MCPACK_EXIT.usage,
      stderr: 'mcpack: --from must be a backup directory, not the journal directory itself (see mcpack --help)\n',
    });
    const backup = backupOf(smallJournal(2).bytes());
    const faults = faultFs().fail('fsync', 'EIO');
    const failed = await cli(['journal', 'restore', dir, '--from', backup, '--yes'], { fileOps: createFileOps(faults.raw) });
    expect(failed.code).toBe(MCPACK_EXIT.io);
    expect(failed.stderr).toMatch(/^mcpack: the journal failed \(fsync(Dir)?: EIO\)/);
    expect(readFileSync(path)).toEqual(Buffer.from(bytes));
    // Failing once the copy exists: the journal is untouched. The failed file operations refuse to remove the
    // copy too (fail closed); the next restore replaces it.
    await prepareJournalDir(dir, { fileOps: ops });
    const late = await cli(['journal', 'restore', dir, '--from', backup, '--yes'], { fileOps: createFileOps(faultFs().fail('fsync', 'EIO').raw) });
    expect(late.code).toBe(MCPACK_EXIT.io);
    expect(existsSync(join(dir, RESTORE_TEMP_FILE))).toBe(true);
    expect(readFileSync(path)).toEqual(Buffer.from(bytes));
    expect((await cli(['journal', 'restore', dir, '--from', backup, '--yes'])).code).toBe(MCPACK_EXIT.ok);
    expect(existsSync(join(dir, RESTORE_TEMP_FILE))).toBe(false);
  });
});

// ── BIN-3: copies running, and confirmation ──────────────────────────────────

// ── 21A-02: a newer format, everywhere the journal is opened ────────────────

describe('21A-02: a journal of a newer format is refused by every command, with the startup text, and nothing is offered or written', () => {
  const TEXT = 'MCPack: the journal was written by a newer version of MCPack (format 4); this version reads formats 1, 2 and 3. Upgrade this copy or stop it.';
  /** A journal of three format-3 batches and then a newer MCPack's. */
  function newerJournal(name = 'newer'): { dir: string; path: string; bytes: Uint8Array; newer: BuiltBatch } {
    const { bytes, newer } = withNewerBatch(smallJournal(2), 4);
    return { ...journalDir(bytes, name), bytes, newer };
  }
  const OFFERS = /Accepting a truncation|Discard-list|digest|accept-truncation|Option [12]/;

  it('journal verify exits 3 (the code a damaged journal gets), the text on stderr in place of the damage and option lines, no discard list, digest or accept-truncation command', async () => {
    const { dir, path, bytes } = newerJournal();
    const before = { bytes: readFileSync(path), mtime: statSync(path).mtimeMs };
    const run = await cli(['journal', 'verify', dir]);
    expect(run.code).toBe(MCPACK_EXIT.invalid);
    expect(run.stderr).toBe(`${TEXT}\n`);
    expect(run.stdout).toBe('journal: 10 records in 3 batches, seq 1–10, evidence 1–5; setting sha384 c1/p1 since seq 1\nwriter: writer 1, generation 7, mode enforce, report not recorded\n');
    expect(run.stdout + run.stderr).not.toMatch(OFFERS);
    expect(readFileSync(path)).toEqual(before.bytes);
    expect(Buffer.from(before.bytes)).toEqual(Buffer.from(bytes));
    expect(statSync(path).mtimeMs).toBe(before.mtime);
  });

  it('journal verify --json: the documented keys, the text in damage.description, and no discard or discardDigest', async () => {
    const { dir, newer } = newerJournal();
    const run = await cli(['journal', 'verify', dir, '--json']);
    expect(run.code).toBe(MCPACK_EXIT.invalid);
    expect(run.stderr).toBe('');
    const json = JSON.parse(run.stdout) as Record<string, unknown>;
    expect(Object.keys(json)).toEqual([...JOURNAL_VERIFY_JSON_KEYS]);
    expect(json['damage']).toEqual({ offset: newer.offset, kind: 'newer_format', batch: null, afterSeq: newer.firstSeq - 1, description: TEXT });
    expect(json['tail']).toBeNull();
  });

  it('journal verify reads formats 1 and 3 together: a Phase 20 journal, and one that continues in format 3, exit 0', async () => {
    const b = smallJournal(3);
    const phase20 = journalDir(formatOneJournal(b.batches));
    expect((await cli(['journal', 'verify', phase20.dir])).code).toBe(MCPACK_EXIT.ok);
    const next = b.add([stateRecord(`usage/${keyedTag('sha384', 'c1', 'aa')}`, { used: 1 })]);
    appendFileSync(phase20.path, next.bytes);
    const run = await cli(['journal', 'verify', phase20.dir]);
    expect(run).toMatchObject({ code: MCPACK_EXIT.ok, stderr: '' });
    expect(run.stdout).toContain('damage: none');
  });

  it('journal accept-truncation exits 1 with the text, writes nothing and names no digest, whatever --after-seq and digest it is given', async () => {
    const { dir, path, newer } = newerJournal();
    const before = readFileSync(path);
    const mtime = statSync(path).mtimeMs;
    // The digest of the (empty) list a truncation after the last verified batch would have: the tool must refuse before comparing it.
    const { digest } = await discardListAfter(path, newer.firstSeq - 1, ops);
    for (const afterSeq of [newer.firstSeq - 1, 5, 1]) {
      const given = afterSeq === newer.firstSeq - 1 ? digest : `sha384:${'0'.repeat(96)}`;
      const run = await cli(['journal', 'accept-truncation', dir, '--after-seq', String(afterSeq), '--discard-digest', given, '--yes']);
      expect(run.code).toBe(MCPACK_EXIT.refused);
      expect(run.stderr).toBe(`${TEXT}\n`);
      expect(run.stdout).toBe('');
      expect(readFileSync(path)).toEqual(before);
      expect(statSync(path).mtimeMs).toBe(mtime);
      // Refused before the directory is prepared: not even its subdirectories are made.
      expect(readdirSync(dir)).toEqual(['journal']);
    }
  });

  it('a newer batch behind damage: verify exits 3 with no digest or accept-truncation line, accept-truncation exits 1 and leaves the file byte-identical', async () => {
    const b = smallJournal(3);
    const target = b.batches[2]!;
    const { bytes } = withNewerBatch(b, 4);
    const { dir, path } = journalDir(flipByte(bytes, target.offset + HEADER_BYTES + 9));
    const before = readFileSync(path);
    const run = await cli(['journal', 'verify', dir]);
    expect(run).toMatchObject({ code: MCPACK_EXIT.invalid, stderr: `${TEXT}\n` });
    expect(run.stdout + run.stderr).not.toMatch(OFFERS);
    const json = JSON.parse((await cli(['journal', 'verify', dir, '--json'])).stdout) as { damage: Record<string, unknown> };
    expect(json.damage).toMatchObject({ kind: 'newer_format', description: TEXT });
    expect(json.damage).not.toHaveProperty('discard');
    expect(json.damage).not.toHaveProperty('discardDigest');
    for (const afterSeq of [1, 6]) {
      const cut = await cli(['journal', 'accept-truncation', dir, '--after-seq', String(afterSeq), '--discard-digest', `sha384:${'0'.repeat(96)}`, '--yes']);
      expect(cut).toMatchObject({ code: MCPACK_EXIT.refused, stdout: '', stderr: `${TEXT}\n` });
    }
    expect(readFileSync(path)).toEqual(before);
  });

  it('journal clock-reset exits 1 with the text and writes nothing (it would otherwise append a format-2 batch behind the newer one)', async () => {
    const { dir, path } = newerJournal();
    const before = readFileSync(path);
    const run = await cli(['journal', 'clock-reset', dir, '--yes']);
    expect(run).toMatchObject({ code: MCPACK_EXIT.refused, stdout: '', stderr: `${TEXT}\n` });
    expect(readFileSync(path)).toEqual(before);
  });

  it('the commands that write say so before they ask for a lock: a copy that runs holds the presence lock', CHILD, async () => {
    const { dir } = newerJournal();
    const current = journalDir(smallJournal(2).bytes(), 'current').dir;
    await holdPresence(dir);
    await holdPresence(current);
    for (const argv of [
      ['journal', 'accept-truncation', dir, '--after-seq', '1', '--discard-digest', `sha384:${'0'.repeat(96)}`, '--yes'],
      ['journal', 'clock-reset', dir, '--yes'],
      ['journal', 'restore', current, '--from', dir, '--yes'],
    ]) {
      expect(await cli(argv)).toEqual({ code: MCPACK_EXIT.refused, stdout: '', stderr: `${TEXT}\n` });
    }
    // Over a newer version's journal, a backup of this version's is what `restore` is for: only the running copy stops it.
    expect(await cli(['journal', 'restore', dir, '--from', current, '--yes'])).toEqual({ code: MCPACK_EXIT.refused, stdout: '', stderr: `mcpack: ${COPY_RUNNING}\n` });
  });

  it('journal restore refuses a backup of a newer format (exit 1), and the journal in place is as it was', async () => {
    const current = journalDir(smallJournal(2).bytes(), 'current');
    const backup = newerJournal('backup');
    const before = readFileSync(current.path);
    const run = await cli(['journal', 'restore', current.dir, '--from', backup.dir, '--yes']);
    expect(run).toMatchObject({ code: MCPACK_EXIT.refused, stdout: '', stderr: `${TEXT}\n` });
    expect(readFileSync(current.path)).toEqual(before);
    expect(readdirSync(current.dir).filter((name) => name.startsWith('journal'))).toEqual(['journal']);
  });
});

describe('BIN-3: every copy stopped, and a "yes"', () => {
  it('BIN-3: restore and accept-truncation exit 1 while a child process holds the shared presence lock, and work once it is gone', CHILD, async () => {
    const { bytes, dir, path, refusal } = await flipped();
    const backup = journalDir(smallJournal(2).bytes(), 'backup').dir;
    const holder = await holdPresence(dir);
    for (const argv of [
      ['journal', 'restore', dir, '--from', backup, '--yes'],
      [...option2(refusal.message), '--yes'],
    ]) {
      expect(await cli(argv)).toEqual({ code: MCPACK_EXIT.refused, stdout: '', stderr: `mcpack: ${COPY_RUNNING}\n` });
    }
    expect(readFileSync(path)).toEqual(Buffer.from(bytes));
    expect(readdirSync(join(dir, 'quarantine'))).toEqual([]);
    const gone = new Promise((done) => holder.once('exit', done));
    holder.kill();
    await gone;
    expect((await cli([...option2(refusal.message), '--yes'])).code).toBe(MCPACK_EXIT.ok);
  });

  it('BIN-3: verify reads while a copy holds the presence lock', CHILD, async () => {
    const { dir } = journalDir(smallJournal(2).bytes());
    await holdPresence(dir);
    expect((await cli(['journal', 'verify', dir])).code).toBe(MCPACK_EXIT.ok);
  });

  it('BIN-3: without --yes and with no terminal on stdin, both refuse (exit 1) before reading anything', async () => {
    const { bytes, dir, path, refusal } = await flipped();
    const backup = journalDir(smallJournal(2).bytes(), 'backup').dir;
    const piped = Object.assign(new PassThrough(), { isTTY: false });
    for (const stdin of [undefined, piped]) {
      const options = stdin === undefined ? {} : { stdin };
      expect(await cli(['journal', 'restore', dir, '--from', backup], options)).toEqual({
        code: MCPACK_EXIT.refused,
        stdout: '',
        stderr: `mcpack: ${noConfirmation('restore')}\n`,
      });
      expect(await cli(option2(refusal.message), options)).toEqual({
        code: MCPACK_EXIT.refused,
        stdout: '',
        stderr: `mcpack: ${noConfirmation('accept-truncation')}\n`,
      });
    }
    expect(noConfirmation('restore')).toBe('restore changes the journal, so it needs a "yes": run it on a terminal to confirm, or give --yes; nothing was changed');
    expect(readFileSync(path)).toEqual(Buffer.from(bytes));
    // Not even the lock files were opened.
    expect(readdirSync(dir)).toEqual(['journal']);
  });

  it('BIN-3: on a terminal, "yes" goes ahead; anything else, or nothing, refuses (exit 1) and changes nothing', async () => {
    const { bytes, dir, path, refusal } = await flipped();
    const backup = journalDir(smallJournal(2).bytes(), 'backup').dir;
    for (const answer of ['no\n', 'y\n', null]) {
      const r = await cli(['journal', 'restore', dir, '--from', backup], { stdin: tty(answer) });
      expect(r.code).toBe(MCPACK_EXIT.refused);
      expect(r.stderr).toBe('Restore the backup? Type "yes" to go ahead: mcpack: not confirmed; nothing was changed\n');
      const a = await cli(option2(refusal.message), { stdin: tty(answer) });
      expect(a.code).toBe(MCPACK_EXIT.refused);
      expect(a.stderr).toBe('Accept the truncation? Type "yes" to go ahead: mcpack: not confirmed; nothing was changed\n');
    }
    expect(readFileSync(path)).toEqual(Buffer.from(bytes));
    expect(readdirSync(join(dir, 'quarantine'))).toEqual([]);
    expect(existsSync(join(dir, RESTORE_TEMP_FILE))).toBe(false);

    const accepted = await cli(option2(refusal.message), { stdin: tty(' yes \n') });
    expect(accepted.code).toBe(MCPACK_EXIT.ok);
    expect(accepted.stdout).toContain('Accepted: the journal ends at seq');
    const restored = await cli(['journal', 'restore', dir, '--from', backup], { stdin: tty('yes\n') });
    expect(restored.code).toBe(MCPACK_EXIT.ok);
    expect(readFileSync(path)).toEqual(readFileSync(join(backup, 'journal')));
  });
});

// ── BIN-4: usage and version ─────────────────────────────────────────────────

describe('BIN-4: usage errors, --help and --version', () => {
  it.each([
    [[], 'a command is needed: journal verify, restore, accept-truncation or clock-reset; manifest hash, check or pins; keys init; enforce check'],
    [['frob'], 'unknown command "frob"; the commands are journal, manifest, keys and enforce'],
    [['journal'], 'journal needs a command: verify, restore, accept-truncation or clock-reset'],
    [['manifest'], 'manifest needs a command: hash, check or pins'],
    [['keys'], 'keys needs a command: init'],
    [['keys', 'make'], 'unknown command "keys make"; keys\' command is init'],
    [['keys', 'init'], 'keys init takes one key file'],
    [['keys', 'init', 'a', 'b'], 'keys init takes one key file'],
    [['keys', 'init', ''], 'the key file must not be empty'],
    [['keys', 'init', 'k', '--yes'], '--yes does not apply to keys init'],
    [['keys', 'init', 'k', '--json', '--json'], '--json is given more than once'],
    [['keys', 'init', 'k', '--upstream', 'local'], '--upstream does not apply to keys init'],
    [['journal', 'clock'], 'unknown command "journal clock"; journal\'s commands are verify, restore, accept-truncation or clock-reset'],
    [['journal', 'verify'], 'journal verify takes one journal directory'],
    [['journal', 'verify', 'a', 'b'], 'journal verify takes one journal directory'],
    [['manifest', 'hash'], 'manifest hash takes one manifest file'],
    [['journal', 'verify', ''], 'the journal directory must not be empty'],
    [['journal', 'verify', 'd', '--nope'], "Unknown option '--nope'"],
    [['journal', 'verify', 'd', '--json', '--json'], '--json is given more than once'],
    [['journal', 'restore', 'd', '--from', ''], '--from must not be empty'],
    [['journal', 'verify', 'd', '--yes'], '--yes does not apply to journal verify'],
    [['manifest', 'hash', 'f', '--json'], '--json does not apply to manifest hash'],
    [['journal', 'restore', 'd', '--yes'], '--from is required: the backup directory whose journal to restore'],
    [['journal', 'accept-truncation', 'd', '--yes'], '--after-seq is required: the seq the refusal printed'],
    [['journal', 'accept-truncation', 'd', '--after-seq', '1'], '--discard-digest is required: the discard-list digest the refusal printed'],
    ...['-1', '1.5', '01', 'x', '9007199254740992'].map((seq) => [
      ['journal', 'accept-truncation', 'd', `--after-seq=${seq}`, '--discard-digest', `sha384:${'0'.repeat(96)}`],
      '--after-seq must be a whole number from 0, as the refusal printed it',
    ]),
    ...[`sha256:${'0'.repeat(64)}`, `sha384:${'A'.repeat(96)}`, 'sha384:00', 'nope'].map((digest) => [
      ['journal', 'accept-truncation', 'd', '--after-seq', '3', '--discard-digest', digest],
      '--discard-digest must be the digest the refusal printed: sha384: and 96 lowercase hex digits',
    ]),
  ] as [string[], string][])('BIN-4: %j is a usage error (exit 2)', async (argv, message) => {
    expect(await cli(argv)).toEqual({ code: MCPACK_EXIT.usage, stdout: '', stderr: `mcpack: ${message} (see mcpack --help)\n` });
  });

  it('BIN-4: --version prints the package version; --help and -h print the usage, wherever they appear', async () => {
    expect(await cli(['--version'])).toEqual({ code: MCPACK_EXIT.ok, stdout: `${VERSION}\n`, stderr: '' });
    for (const argv of [['--help'], ['-h'], ['journal', 'verify', '--help'], ['--help', '--version']]) {
      expect(await cli(argv)).toEqual({ code: MCPACK_EXIT.ok, stdout: MCPACK_USAGE, stderr: '' });
    }
    for (const command of ['journal verify', 'journal restore', 'journal accept-truncation', 'manifest hash', 'manifest check', 'keys init']) {
      expect(MCPACK_USAGE).toContain(`  ${command} <`);
    }
    expect(MCPACK_USAGE).toContain('Exit status: 0 done or clean; 1 refused');
  });

  it('BIN-4: the exit codes are §9\'s, and a failing stderr still gets its code', async () => {
    expect(MCPACK_EXIT).toEqual({ ok: 0, refused: 1, usage: 2, invalid: 3, io: 4 });
    const closed = {
      write: () => {
        throw new Error('EPIPE');
      },
    };
    expect(await runMcpackCli(['frob'], { stdout: closed, stderr: closed })).toBe(MCPACK_EXIT.usage);
    expect(await runMcpackCli(['--help'], { stdout: closed, stderr: closed })).toBe(MCPACK_EXIT.io);
  });

  it('the bin shim: src/bin/mcpack.ts passes process.argv after the program name and sets process.exitCode', async () => {
    const { argv, exitCode } = process;
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const written = (spy: typeof out): string => spy.mock.calls.map(([text]) => String(text)).join('');
    try {
      process.argv = [argv[0]!, 'mcpack', 'frobnicate'];
      await import('../src/bin/mcpack.js');
      expect(process.exitCode).toBe(MCPACK_EXIT.usage);
      expect(written(err)).toBe('mcpack: unknown command "frobnicate"; the commands are journal, manifest, keys and enforce (see mcpack --help)\n');
      vi.resetModules();
      process.argv = [argv[0]!, 'mcpack', '--version'];
      await import('../src/bin/mcpack.js');
      expect(process.exitCode).toBe(MCPACK_EXIT.ok);
      expect(written(out)).toBe(`${VERSION}\n`);
    } finally {
      process.argv = argv;
      process.exitCode = exitCode;
    }
  });
});

// ── BIN-5 and BIN-6: the manifest ────────────────────────────────────────────

const MANIFESTS = join(ROOT, 'manifests');
mkdirSync(MANIFESTS);
let manifests = 0;
/** A manifest file: an object as indented JSON, or text as given. */
function manifestFile(content: unknown): string {
  const file = join(MANIFESTS, `manifest-${++manifests}.json`);
  writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
  return file;
}

const TOOLS: BuildToolDefinition[] = [
  {
    name: 'list_invoices',
    description: 'List invoices',
    inputSchema: { type: 'object', properties: { customer: { type: 'string', maxLength: 64 } } },
    handler: () => 'invoices',
  },
  {
    name: 'refund_payment',
    description: 'Refund a payment',
    inputSchema: {
      type: 'object',
      properties: { invoice_id: { type: 'string', maxLength: 64 }, amount: { type: 'integer', minimum: 0 } },
      required: ['invoice_id', 'amount'],
    },
    handler: () => 'refunded',
  },
];

const pins = () => TOOLS.map((tool) => manifestToolEntry(tool, 'local'));

const RULEBOOK: Rulebook = {
  version: 1,
  planApproverRole: 'finance-lead',
  planCaps: {},
  tools: {
    list_invoices: { needsPlan: false },
    refund_payment: { needsPlan: true, effect: 'refund', measure: { arg: '/amount', unit: 'USD cents' } },
  },
};

function doc(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    mcpackManifest: 1,
    deployment: { id: 'payments-prod', generation: 7 },
    evidence: { profile: 'facts' },
    hooks: {},
    rulebook: null,
    tools: pins(),
    ...over,
  };
}

const keys: KeyProvider = {
  name: 'test',
  load: async (purpose) => ({ active: { id: `${purpose}-1`, key: createHash('sha256').update(purpose).digest() }, retired: [] }),
};
const ROLES = { agent: { tools: '*' as const }, 'finance-lead': { tools: '*' as const } };

/** A store that is neither memory nor process-shared and isn't the test store: what a deployment would run on. */
function productionStore(): StateStore {
  return { ...createMemoryStateStore(), durability: 'durable', sharing: 'host' };
}

describe('BIN-5: manifest hash', () => {
  it('BIN-5: prints the hash assemble computes for the same file, reformatted or not', async () => {
    const content = doc({ rulebook: RULEBOOK });
    const file = manifestFile(content);
    const run = await cli(['manifest', 'hash', file]);
    expect(run.code).toBe(MCPACK_EXIT.ok);
    expect(run.stdout).toMatch(/^sha384:[0-9a-f]{96}\n$/);
    const hash = run.stdout.trim();
    // Reformatted: no whitespace, keys in another order.
    const reordered = Object.fromEntries(Object.entries(content).reverse());
    const other = manifestFile(JSON.stringify(reordered));
    expect((await cli(['manifest', 'hash', other])).stdout).toBe(`${hash}\n`);
    for (const path of [file, other]) {
      const assembled = assembleEnforcing({ roles: ROLES, keys, manifest: { file: path, hash: hash as never } }, {
        ...createBuildBackend(TOOLS),
        serverInfo: { name: 'payments', version: '1.0.0' },
        store: productionStore(),
      });
      cleanups.push(() => assembled.handle.destroy());
      expect(assembled.manifest!.hash).toBe(hash);
    }
  });

  it('BIN-5: an invalid manifest exits 3 with its path; a missing one exits 4', async () => {
    const bad = manifestFile(doc({ deployment: { id: 'p', generation: 0 } }));
    const run = await cli(['manifest', 'hash', bad]);
    expect(run.code).toBe(MCPACK_EXIT.invalid);
    expect(run.stderr).toMatch(/^mcpack: manifest\.deployment\.generation must be a positive integer/);
    const missing = join(MANIFESTS, 'missing.json');
    expect(await cli(['manifest', 'hash', missing])).toEqual({
      code: MCPACK_EXIT.io,
      stdout: '',
      stderr: `mcpack: the manifest file ${JSON.stringify(missing)} can't be read (ENOENT)\n`,
    });
  });
});

describe('BIN-6: manifest check', () => {
  /** `check` exits 3, naming `path` first, with `fragment` in the message. */
  async function refusedAt(content: unknown, path: string, fragment: string): Promise<void> {
    const file = manifestFile(content);
    const run = await cli(['manifest', 'check', file]);
    expect(run.code).toBe(MCPACK_EXIT.invalid);
    expect(run.stdout).toBe('');
    expect(run.stderr.startsWith(`mcpack: ${path} `)).toBe(true);
    expect(run.stderr).toContain(fragment);
    expect(run.stderr.endsWith(`(in the manifest file ${JSON.stringify(file)}).\n`)).toBe(true);
  }

  const text = (): string => JSON.stringify(doc());
  const { description: _description, ...partial } = pins()[0]!;
  const entries = pins();

  it.each([
    // Unknown keys.
    ['an unknown key at the top', doc({ extra: 1 }), 'manifest', 'has the unknown key "extra"'],
    ['an unknown key in deployment', doc({ deployment: { id: 'p', generation: 1, name: 'x' } }), 'manifest.deployment', '"name"'],
    ['an unknown key in evidence', doc({ evidence: { profile: 'facts', sink: 'file' } }), 'manifest.evidence', '"sink"'],
    ['an unknown hook', doc({ hooks: { responseHook: '1' } }), 'manifest.hooks', '"responseHook"'],
    ['an unknown key in a tool entry', doc({ tools: [{ ...pins()[0], title: 'x' }, pins()[1]] }), 'manifest.tools[0]', '"title"'],
    // Missing keys.
    ...['mcpackManifest', 'deployment', 'rulebook', 'tools'].map((key) => {
      const content = doc();
      delete content[key];
      return [`a missing ${key}`, content, 'manifest', `is missing "${key}"`];
    }),
    ['a missing deployment ID', doc({ deployment: { generation: 1 } }), 'manifest.deployment', 'is missing "id"'],
    ['a missing generation', doc({ deployment: { id: 'p' } }), 'manifest.deployment', 'is missing "generation"'],
    ['a tool entry missing a field', doc({ tools: [partial] }), 'manifest.tools[0]', 'is missing "description"'],
    // Duplicate keys, refused names.
    ['a duplicate key at the top', text().replace('{"mcpackManifest":1,', '{"mcpackManifest":1,"mcpackManifest":1,'), 'manifest', 'has the key "mcpackManifest" twice'],
    ['an escaped duplicate', text().replace('"deployment":{"id":"payments-prod",', '"deployment":{"id":"payments-prod","\\u0069d":"other",'), 'manifest.deployment', 'has the key "id" twice'],
    [
      'a duplicate in an array element',
      text().replace(JSON.stringify(entries), `[${JSON.stringify(entries[0])},${JSON.stringify(entries[1]).replace('{"name":', '{"name":"x","name":')}]`),
      'manifest.tools[1]',
      'has the key "name" twice',
    ],
    ['__proto__', text().replace('{"mcpackManifest":1,', '{"__proto__":{},"mcpackManifest":1,'), 'manifest', 'has the key "__proto__", a name refused anywhere'],
    ['constructor', text().replace('"hooks":{}', '"hooks":{"constructor":"1"}'), 'manifest.hooks', 'has the key "constructor", a name refused anywhere'],
    ['prototype', text().replace('"rulebook":null', '"rulebook":{"tools":{"a":[{"prototype":1}]}}'), 'manifest.rulebook.tools.a[0]', 'has the key "prototype"'],
    // Field rules.
    ...(['', 'payments prod', 'a'.repeat(65), 'payments/prod', 7] as unknown[]).map((id) => [
      `a deployment ID of ${JSON.stringify(id)}`,
      doc({ deployment: { id, generation: 1 } }),
      'manifest.deployment.id',
      'must be 1 to 64 letters, digits',
    ]),
    ...([0, -1, 1.5, '7', 2 ** 53] as unknown[]).map((generation) => [
      `a generation of ${JSON.stringify(generation)}`,
      doc({ deployment: { id: 'p', generation } }),
      'manifest.deployment.generation',
      'must be a positive integer',
    ]),
    ['a format other than 1', doc({ mcpackManifest: 2 }), 'manifest.mcpackManifest', 'must be 1, but it is number 2'],
    ['an unknown evidence profile', doc({ evidence: { profile: 'full' } }), 'manifest.evidence.profile', 'must be "minimal", "facts" or "raw"'],
    ['an empty hook version', doc({ hooks: { roleMapping: '' } }), 'manifest.hooks.roleMapping', 'must be a version of 1 to 64'],
    ['a hook version outside ASCII', doc({ hooks: { callerStatus: 'v1é' } }), 'manifest.hooks.callerStatus', 'printable ASCII'],
    ['a rulebook that is a string', doc({ rulebook: 'rules.json' }), 'manifest.rulebook', 'must be a rulebook object, or null'],
    ['tools that are not an array', doc({ tools: {} }), 'manifest.tools', 'must be an array of tool entries'],
    ['an empty tool name', doc({ tools: [{ ...pins()[0], name: '' }] }), 'manifest.tools[0].name', 'must be a tool name'],
    ['an upstream outside the ID rule', doc({ tools: [{ ...pins()[0], upstream: 'Payments' }] }), 'manifest.tools[0].upstream', '"wrap" (wrap mode)'],
    ['a digest of another method', doc({ tools: [{ ...pins()[0], description: `sha256:${'0'.repeat(64)}` }] }), 'manifest.tools[0].description', 'must be a sha384 digest'],
    ['the same tool twice', doc({ tools: [pins()[0], pins()[1], pins()[0]] }), 'manifest.tools[2]', 'pins tool "list_invoices" from upstream "local" again'],
    ['a manifest that is an array', [doc()], 'manifest', 'must be an object, but it is an array'],
  ] as [string, unknown, string, string][])('BIN-6: SL-6 case: %s exits 3 with its path', async (_label, content, path, fragment) => {
    await refusedAt(content, path, fragment);
  });

  it('BIN-6: SL-6 cases without a JSON path: too large, not UTF-8, not JSON, too deep, a directory (3); a missing file (4)', async () => {
    const run = async (file: string): Promise<Run> => cli(['manifest', 'check', file]);
    const large = manifestFile(`{"pad":"${'x'.repeat(MANIFEST_MAX_BYTES)}"}`);
    expect(await run(large)).toMatchObject({ code: MCPACK_EXIT.invalid, stderr: `mcpack: the manifest file ${JSON.stringify(large)} is larger than 4 MiB (4194304 bytes), the most a manifest may be.\n` });
    const latin1 = join(MANIFESTS, 'latin1.json');
    writeFileSync(latin1, Buffer.from([0x7b, 0x22, 0xe9, 0x22, 0x3a, 0x31, 0x7d]));
    expect(await run(latin1)).toMatchObject({ code: MCPACK_EXIT.invalid, stderr: `mcpack: the manifest file ${JSON.stringify(latin1)} isn't valid UTF-8.\n` });
    const notJson = manifestFile('{"mcpackManifest":1,');
    expect((await run(notJson)).stderr).toContain(`mcpack: the manifest file ${JSON.stringify(notJson)} isn't valid JSON (`);
    const deep = manifestFile(`{"rulebook":${'['.repeat(70)}${']'.repeat(70)}}`);
    expect((await run(deep)).stderr).toBe(`mcpack: the manifest file ${JSON.stringify(deep)} nests objects and arrays deeper than 64 levels.\n`);
    const folder = join(MANIFESTS, 'a-directory');
    mkdirSync(folder);
    expect(await run(folder)).toMatchObject({ code: MCPACK_EXIT.invalid, stderr: `mcpack: the manifest file ${JSON.stringify(folder)} isn't a regular file\n` });
    const missing = join(MANIFESTS, 'nothing.json');
    expect(await run(missing)).toMatchObject({ code: MCPACK_EXIT.io, stderr: `mcpack: the manifest file ${JSON.stringify(missing)} can't be read (ENOENT)\n` });
  });

  it.each([
    ['an unknown rulebook key', { ...RULEBOOK, display: true }, 'manifest.rulebook', 'has the unknown key "display"; it accepts "version", "tools", "planCaps", "planApproverRole", "rollingCaps", "admission"'],
    ['a version other than 1', { ...RULEBOOK, version: 2 }, 'manifest.rulebook.version', 'must be 1, but it is number 2'],
    ['tools that are not an object', { ...RULEBOOK, tools: [] }, 'manifest.rulebook.tools', 'must be an object, but it is an array'],
    ['a rule for a tool the manifest does not pin', { ...RULEBOOK, tools: { ...RULEBOOK.tools, delete_customer: { needsPlan: false } } }, 'manifest.rulebook.tools["delete_customer"]', 'is a rule for "delete_customer", which is not a tool the manifest pins'],
    ['a rule named like an Object.prototype member', { ...RULEBOOK, tools: { toString: { needsPlan: false } } }, 'manifest.rulebook.tools["toString"]', 'is an Object.prototype member name and cannot be a tool name'],
    ['a rule that is not an object', { ...RULEBOOK, tools: { list_invoices: true } }, 'manifest.rulebook.tools["list_invoices"]', 'must be an object, but it is boolean true'],
    ['no plan approver role', { version: 1, tools: {} }, 'manifest.rulebook.planApproverRole', 'is missing; a plan hold for a tool without its own hold would have no approver'],
    ['an empty plan approver role', { ...RULEBOOK, planApproverRole: '' }, 'manifest.rulebook.planApproverRole', 'must be a non-empty string'],
    ['plan caps that are not an object', { ...RULEBOOK, planCaps: [] }, 'manifest.rulebook.planCaps', 'must be an object'],
    ['rolling caps that are not an array', { ...RULEBOOK, rollingCaps: {} }, 'manifest.rulebook.rollingCaps', 'must be an array'],
    ['admission that is not an object', { ...RULEBOOK, admission: 5 }, 'manifest.rulebook.admission', 'must be an object'],
  ])('BIN-6: the rulebook\'s shape: %s exits 3 with its path', async (_label, rulebook, path, fragment) => {
    await refusedAt(doc({ rulebook }), path, fragment);
  });

  it('BIN-6: a valid manifest: the summary, and --json with exactly the documented keys', async () => {
    expect(documentedKeys('#### `manifest check --json`')).toEqual([...MANIFEST_CHECK_JSON_KEYS]);
    const file = manifestFile(doc({ rulebook: RULEBOOK, hooks: { roleMapping: '2026-12-01', riskEngine: 'rules-1.4' }, evidence: { profile: 'raw' } }));
    const hash = (await cli(['manifest', 'hash', file])).stdout.trim();
    expect(await cli(['manifest', 'check', file])).toEqual({
      code: MCPACK_EXIT.ok,
      stdout: [
        `manifest: ${hash}`,
        'deployment: payments-prod, generation 7',
        'evidence profile: raw',
        'tools: 2 (local: 2)',
        'rulebook: version 1, 2 tool rules, plan approver role "finance-lead"',
        'hooks: roleMapping 2026-12-01, riskEngine rules-1.4',
        'Startup also checks the rulebook against the served tools and the roles, and the pins against the tools served.',
        '',
      ].join('\n'),
      stderr: '',
    });
    const json = await cli(['manifest', 'check', file, '--json']);
    const parsed = JSON.parse(json.stdout) as Record<string, unknown>;
    expect(Object.keys(parsed)).toEqual([...MANIFEST_CHECK_JSON_KEYS]);
    expect(parsed).toEqual({
      hash,
      deployment: { id: 'payments-prod', generation: 7 },
      profile: 'raw',
      tools: 2,
      rulebook: { version: 1, rules: 2 },
      hooks: { roleMapping: '2026-12-01', riskEngine: 'rules-1.4' },
    });
  });

  it('BIN-6: no rulebook, no hooks, no tools, one rule; a role with invisible characters is escaped', async () => {
    const bare = await cli(['manifest', 'check', manifestFile(doc({ tools: [], evidence: undefined, hooks: undefined }))]);
    expect(bare.stdout).toContain('evidence profile: facts\ntools: 0\nrulebook: none\nhooks: none\n');
    const json = JSON.parse((await cli(['manifest', 'check', manifestFile(doc()), '--json'])).stdout) as Record<string, unknown>;
    expect(json).toMatchObject({ rulebook: null, hooks: {}, tools: 2 });
    const odd = { ...RULEBOOK, planApproverRole: 'lead\u202e\u001b[0m', tools: { list_invoices: { needsPlan: false } } };
    const run = await cli(['manifest', 'check', manifestFile(doc({ rulebook: odd }))]);
    // Quoted as JSON (ESC becomes \u001b there), then escaped for the terminal (U+202E becomes \u{202e}).
    expect(run.stdout).toContain('rulebook: version 1, 1 tool rule, plan approver role "lead\\u{202e}\\u001b[0m"\n');
  });
});

// ── BIN-7: journal verify --checkpoints (19-13) ───────────────────────────────

describe('BIN-7: journal verify --checkpoints compares the journal with a checkpoints.jsonl', () => {
  const H = (fill: string) => `sha384:${fill.repeat(48)}` as const;
  const recSeq = (r: JournalRecord): number => (r.kind === 'evidence' ? r.record.seq : r.seq);
  const recHash = (r: JournalRecord): string => (r.kind === 'evidence' ? r.record.hash : r.hash);

  /** Checkpoints at `seqs` of `b`'s journal, each with the last evidence record at or before it, chained (after `tamper`). */
  function checkpointsOf(b: JournalBuilder, seqs: readonly number[], tamper: (cp: Checkpoint, i: number) => Checkpoint = (cp) => cp): Checkpoint[] {
    const records = b.batches.flatMap((x) => x.records);
    const out: Checkpoint[] = [];
    seqs.forEach((seq, i) => {
      const at = records.find((r) => recSeq(r) === seq);
      const evidence = records.filter((r): r is EvidenceEnvelope => r.kind === 'evidence' && r.record.seq <= seq).pop()!.record;
      const prev = out[out.length - 1];
      const cp: Checkpoint = {
        v: 0, deployment: 'payments', seq, head: (at === undefined ? H('5e') : recHash(at)) as Checkpoint['head'], evidenceSeq: evidence.evidenceSeq,
        evidenceHead: evidence.hash, policyHash: POLICY_HASH, setting: SETTING, ts: T0, prev: null,
      };
      const changed = tamper(cp, i);
      out.push({ ...changed, prev: prev === undefined ? null : checkpointDigest(prev) });
    });
    return out;
  }
  const jsonl = (cps: readonly Checkpoint[]): string => cps.map((cp) => `${canonicalise(cp, { undefinedMembers: 'omit' })}\n`).join('');

  /** A journal directory and a checkpoints file in its evidence directory. */
  function withCheckpoints(b: JournalBuilder, text: string | Uint8Array): { readonly dir: string; readonly file: string } {
    const { dir } = journalDir(b.bytes());
    mkdirSync(join(dir, 'evidence'), { mode: 0o700 });
    const file = join(dir, 'evidence', 'checkpoints.jsonl');
    writeFileSync(file, text);
    return { dir, file };
  }

  it('BIN-7: a matching checkpoints file exits 0; --json adds checkpoints with the documented keys', async () => {
    const b = smallJournal(4);
    const { dir, file } = withCheckpoints(b, jsonl(checkpointsOf(b, [1, 6, 18])));
    expect(await cli(['journal', 'verify', dir, '--checkpoints', file])).toEqual({
      code: MCPACK_EXIT.ok,
      stdout:
        'journal: 18 records in 5 batches, seq 1–18, evidence 1–9; setting sha384 c1/p1 since seq 1\nwriter: writer 1, generation 7, mode enforce, report not recorded\ndamage: none\n' +
        `checkpoints: 3 checkpoints in ${file}, seq 1–18; the journal matches every one\n`,
      stderr: '',
    });
    const run = await cli(['journal', 'verify', dir, '--json', '--checkpoints', file]);
    expect(run.code).toBe(MCPACK_EXIT.ok);
    const json = JSON.parse(run.stdout) as Record<string, Record<string, unknown>>;
    expect(Object.keys(json)).toEqual([...JOURNAL_VERIFY_JSON_KEYS, 'checkpoints']);
    expect(Object.keys(json['checkpoints']!)).toEqual([...JOURNAL_VERIFY_CHECKPOINTS_JSON_KEYS]);
    expect(json['checkpoints']).toEqual({ file, count: 3, seq: { first: 1, last: 18 }, notCompared: 0, tornLine: false, divergence: null });
    // Without the flag, verify's JSON is unchanged.
    expect(Object.keys(JSON.parse((await cli(['journal', 'verify', dir, '--json'])).stdout) as object)).toEqual([...JOURNAL_VERIFY_JSON_KEYS]);
  });

  it('BIN-7: a diverging checkpoints file exits 3 with the first checkpoint the journal diverges from', async () => {
    const b = smallJournal(4);
    const actual = recHash(b.batches.flatMap((x) => x.records).find((r) => recSeq(r) === 6)!);
    const cps = checkpointsOf(b, [1, 6, 10, 18], (cp, i) => (i === 1 || i === 3 ? { ...cp, head: H(i === 1 ? '6f' : '7f') } : cp));
    const { dir, file } = withCheckpoints(b, jsonl(cps));
    const run = await cli(['journal', 'verify', dir, '--checkpoints', file]);
    expect(run.code).toBe(MCPACK_EXIT.invalid);
    expect(run.stderr).toBe('');
    expect(run.stdout.split('\n').slice(3)).toEqual([
      `checkpoints: 4 checkpoints in ${file}, seq 1–18`,
      `divergence: line 2, the checkpoint at seq 6: the record at seq 6 has the hash ${actual}, but the checkpoint names ${H('6f')}.`,
      '',
    ]);
    const json = JSON.parse((await cli(['journal', 'verify', dir, '--checkpoints', file, '--json'])).stdout) as { checkpoints: Record<string, unknown> };
    expect(json.checkpoints['divergence']).toEqual({
      line: 2, kind: 'head', seq: 6, evidenceSeq: 3, expected: H('6f'), found: actual,
      description: `the record at seq 6 has the hash ${actual}, but the checkpoint names ${H('6f')}`,
    });
  });

  it.each([
    ['behind', (cp: Checkpoint) => ({ ...cp, seq: 30 }), 30, 'the journal ends at seq 18, before the checkpoint\'s seq 30'],
    ['evidence_behind', (cp: Checkpoint) => ({ ...cp, evidenceSeq: 12 }), 12, "the journal's evidence chain ends at evidenceSeq 9, before the checkpoint's evidenceSeq 12"],
    ['evidence_head', (cp: Checkpoint) => ({ ...cp, evidenceHead: H('e1') }), H('e1'), `the evidence record at evidenceSeq 9 has the hash`],
    ['setting', (cp: Checkpoint) => ({ ...cp, setting: { ...SETTING, principalKeyId: 'p9' } }), { ...SETTING, principalKeyId: 'p9' }, 'the hash setting after seq 18 is sha384 c1/p1, but the checkpoint names sha384 c1/p9'],
  ] as const)('BIN-7: %s: exit 3, with what the checkpoint names and what the journal has', async (kind, tamper, expected, description) => {
    const b = smallJournal(4);
    const { dir, file } = withCheckpoints(b, jsonl(checkpointsOf(b, [18], tamper)));
    const run = await cli(['journal', 'verify', dir, '--checkpoints', file, '--json']);
    expect(run.code).toBe(MCPACK_EXIT.invalid);
    const divergence = (JSON.parse(run.stdout) as { checkpoints: { divergence: Record<string, unknown> } }).checkpoints.divergence;
    expect(divergence).toMatchObject({ line: 1, kind, expected });
    expect(divergence['description']).toContain(description);
  });

  it('BIN-7: a torn last line is ignored; an empty file has none; checkpoints before a compacted journal are not compared', async () => {
    const b = smallJournal(2);
    const torn = withCheckpoints(b, `${jsonl(checkpointsOf(b, [1]))}\n{"v":0,"dep`);
    expect((await cli(['journal', 'verify', torn.dir, '--checkpoints', torn.file])).stdout).toContain(
      `checkpoints: 1 checkpoint in ${torn.file}, seq 1; an incomplete last line (an append that never completed) is ignored; the journal matches every one\n`,
    );
    const empty = withCheckpoints(b, '');
    expect((await cli(['journal', 'verify', empty.dir, '--checkpoints', empty.file])).stdout).toContain(`checkpoints: none in ${empty.file}\n`);
    const tornOnly = withCheckpoints(b, '{"v"');
    expect((await cli(['journal', 'verify', tornOnly.dir, '--checkpoints', tornOnly.file])).stdout).toContain(
      `checkpoints: none in ${tornOnly.file} (an incomplete last line, an append that never completed, is ignored)\n`,
    );

    // A compaction snapshot starting at seq 50: a checkpoint at seq 10 is before it; one at seq 52 is compared.
    const r = new JournalBuilder();
    r.add([restatement(), compactionRecord(50, 51)], { start: { seq: 50, evidenceSeq: 20, prev: H('aa'), evidencePrev: H('bb') } });
    r.add([callRecord(SETTING, 'dec_9')]);
    const snap = r.batches.flatMap((x) => x.records);
    const before: Checkpoint = { v: 0, deployment: 'payments', seq: 10, head: H('10'), evidenceSeq: 5, evidenceHead: H('10'), policyHash: POLICY_HASH, setting: SETTING, ts: T0, prev: null };
    const after: Checkpoint = { ...before, seq: 52, head: recHash(snap[2]!) as Checkpoint['head'], evidenceSeq: 21, evidenceHead: recHash(snap[2]!) as Checkpoint['head'], prev: checkpointDigest(before) };
    const compacted = withCheckpoints(r, jsonl([before, after]));
    const run = await cli(['journal', 'verify', compacted.dir, '--checkpoints', compacted.file]);
    expect(run.code).toBe(MCPACK_EXIT.ok);
    expect(run.stdout).toContain(
      `checkpoints: 2 checkpoints in ${compacted.file}, seq 10–52; 1 checkpoint is before the journal's first record, not compared; the journal matches every other one\n`,
    );
  });

  it('BIN-7: a file that is not a checkpoints.jsonl exits 3 with its line; a missing one exits 4; a damaged journal still compares what verifies', async () => {
    const b = smallJournal(2);
    const good = jsonl(checkpointsOf(b, [1]));
    for (const [text, message] of [
      [`${good}nope\n`, 'line 2: not JSON'],
      [`${good}{"v":0}\n`, 'line 2: its fields are'],
      [jsonl(checkpointsOf(b, [1, 4])).split('\n').reverse().join('\n').replace(/^\n/, '') + '\n', 'line 1: the first checkpoint names a predecessor'],
      [`\ufeff${good}`, 'line 1: not JSON'],
    ] as const) {
      const { dir, file } = withCheckpoints(b, text);
      const run = await cli(['journal', 'verify', dir, '--checkpoints', file]);
      expect(run).toMatchObject({ code: MCPACK_EXIT.invalid, stdout: '' });
      expect(run.stderr).toContain(`mcpack: ${file} ${message}`);
    }
    const bad = withCheckpoints(b, Buffer.concat([Buffer.from(good), Buffer.from([0xff, 0xfe, 0x0a])]));
    expect((await cli(['journal', 'verify', bad.dir, '--checkpoints', bad.file])).stderr).toBe(`mcpack: ${bad.file} line 2: not UTF-8\n`);
    const long = withCheckpoints(b, `${good}${'x'.repeat(70_000)}`);
    expect((await cli(['journal', 'verify', long.dir, '--checkpoints', long.file])).stderr).toBe(`mcpack: ${long.file} line 2: longer than 65536 bytes\n`);
    const { dir } = journalDir(b.bytes());
    expect(await cli(['journal', 'verify', dir, '--checkpoints', join(dir, 'none.jsonl')])).toEqual({
      code: MCPACK_EXIT.io, stdout: '', stderr: `mcpack: there is no checkpoints file at ${join(dir, 'none.jsonl')}\n`,
    });
    // The first batch's header damaged: no batch verifies, so the checkpoint is behind an empty journal.
    const crlfed = withCheckpoints(b, good);
    writeFileSync(join(crlfed.dir, 'journal'), flipByte(b.bytes(), 20));
    const run = await cli(['journal', 'verify', crlfed.dir, '--checkpoints', crlfed.file]);
    expect(run.code).toBe(MCPACK_EXIT.invalid);
    expect(run.stdout).toContain('divergence: line 1, the checkpoint at seq 1: the journal ends at seq 0, before the checkpoint\'s seq 1.\n');
  });

  it('BIN-7: --checkpoints applies to journal verify only, and must not be empty', async () => {
    expect(await cli(['journal', 'restore', 'd', '--from', 'b', '--checkpoints', 'f'])).toMatchObject({ code: MCPACK_EXIT.usage, stderr: 'mcpack: --checkpoints does not apply to journal restore (see mcpack --help)\n' });
    expect(await cli(['journal', 'verify', 'd', '--checkpoints', ''])).toMatchObject({ code: MCPACK_EXIT.usage, stderr: 'mcpack: --checkpoints must not be empty (see mcpack --help)\n' });
    expect(MCPACK_USAGE).toContain('journal verify <dir> [--json] [--checkpoints <file>]');
  });
});

// ── BIN-8: manifest pins (20-12a; 20-CONTRACTS-DRAFT §5.2) ───────────────────

const SDK_UPSTREAM = fileURLToPath(new URL('./support/proxy-sdk-upstream.mjs', import.meta.url));
const UPSTREAM_FIXTURE = fileURLToPath(new URL('./support/proxy-upstream.mjs', import.meta.url));
const UPSTREAM_LOGS = join(ROOT, 'upstream-logs');
mkdirSync(UPSTREAM_LOGS);
let upstreamLogs = 0;

/** Whether a process with this PID exists. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** The PIDs a test upstream logged at its start (`--log=<file>`). */
function startedPids(log: string): number[] {
  if (!existsSync(log)) return [];
  return readFileSync(log, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as { event: string; pid?: number })
    .filter((event) => event.event === 'start')
    .map((event) => event.pid!);
}

/**
 * A test upstream's command line, logging its PID to its own file. Teardown
 * kills by PID whatever is still alive, so a failed test leaves no orphan.
 */
function upstreamArgv(fixture: string, ...args: string[]): { readonly argv: string[]; readonly log: string } {
  const log = join(UPSTREAM_LOGS, `upstream-${++upstreamLogs}.log`);
  cleanups.push(() => {
    for (const pid of startedPids(log)) if (alive(pid)) process.kill(pid, 'SIGKILL');
  });
  return { argv: [process.execPath, fixture, `--log=${log}`, ...args], log };
}

/** Every upstream the run started is gone when the command returns: it stops the command before it exits. */
function expectStopped(log: string, starts = 1): void {
  const pids = startedPids(log);
  expect(pids).toHaveLength(starts);
  for (const pid of pids) expect(alive(pid)).toBe(false);
}

/** A manifest pinning `tools` (no rulebook), and its config.manifest. */
function pinnedManifest(tools: unknown): { readonly file: string; readonly hash: ReturnType<typeof loadManifest>['hash'] } {
  const file = manifestFile(doc({ tools }));
  return { file, hash: loadManifest(file).hash };
}

describe('BIN-8: manifest pins', () => {
  it('BIN-8: the round trip: an SDK upstream\'s pins, pasted into a manifest, start the proxy', CHILD, async () => {
    const pinned = upstreamArgv(SDK_UPSTREAM);
    const run = await cli(['manifest', 'pins', '--upstream', 'greeter', '--', ...pinned.argv]);
    expect(run).toMatchObject({ code: MCPACK_EXIT.ok, stderr: '' });
    expectStopped(pinned.log);
    const tools = JSON.parse(run.stdout) as unknown[];
    expect(tools).toEqual([manifestToolEntry({ name: 'greet', description: 'Greet someone by name', inputSchema: { type: 'object', properties: { who: { type: 'string' } }, required: ['who'] } }, 'greeter')]);

    const served = upstreamArgv(SDK_UPSTREAM);
    const proxy = await createMCPackProxy({
      allowAll: true,
      upstreams: [{ id: 'greeter', transport: 'stdio', command: served.argv[0]!, args: served.argv.slice(1) }],
      manifest: pinnedManifest(tools),
    });
    await proxy.handle.destroy();
    await vi.waitFor(() => expect(startedPids(served.log).every((pid) => !alive(pid))).toBe(true), { timeout: 20_000, interval: 25 });
  });

  // The scriptable upstream (test/support/proxy-upstream.mjs) and its tools as it declares them.
  const object = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object' as const, properties, required });
  const FIXTURE_TOOLS = [
    { name: 'echo', description: 'Echo the request it received', inputSchema: object({ text: { type: 'string' } }) },
    { name: 'env_report', description: 'Report its own environment', inputSchema: object({}) },
    { name: 'die', description: 'Exit without answering', inputSchema: object({}) },
    {
      name: 'issue_refund',
      description: 'Refund an invoice',
      inputSchema: object({ invoice_id: { type: 'string' }, amount: { type: 'integer', minimum: 0 } }, ['invoice_id', 'amount']),
    },
    { name: 'note', description: 'Write a note', inputSchema: object({ text: { type: 'string' } }) },
  ];
  const fixturePins = (upstream: string) => FIXTURE_TOOLS.map((tool) => manifestToolEntry(tool, upstream)).sort((a, b) => (a.name < b.name ? -1 : 1));

  /** `manifest pins` over the scriptable upstream in `mode`, with `options` before `--`; checks the upstream is gone after. */
  async function pinsOf(mode: string | undefined, options: string[] = [], { starts = 1, fixtureArgs = [] as string[] } = {}): Promise<Run> {
    const upstream = upstreamArgv(UPSTREAM_FIXTURE, ...(mode === undefined ? [] : [`--mode=${mode}`]), ...fixtureArgs);
    const run = await cli(['manifest', 'pins', ...options, '--', ...upstream.argv]);
    expectStopped(upstream.log, starts);
    return run;
  }

  /** The proxy starts on a manifest pinning `tools`, for the upstream in `mode`; then it is destroyed and its upstream gone. */
  async function proxyStarts(id: string, mode: string | undefined, tools: unknown): Promise<void> {
    const served = upstreamArgv(UPSTREAM_FIXTURE, ...(mode === undefined ? [] : [`--mode=${mode}`]));
    const proxy = await createMCPackProxy({
      allowAll: true,
      upstreams: [{ id, transport: 'stdio', command: served.argv[0]!, args: served.argv.slice(1) }],
      manifest: pinnedManifest(tools),
    });
    await proxy.handle.destroy();
    await vi.waitFor(() => expect(startedPids(served.log).every((pid) => !alive(pid))).toBe(true), { timeout: 20_000, interval: 25 });
  }

  it('BIN-8: plain output is a JSON array sorted by name, one entry per line; --json is { upstream, tools }', CHILD, async () => {
    const expected = fixturePins('tracker');
    const plain = await pinsOf(undefined, ['--upstream', 'tracker']);
    expect(plain).toEqual({
      code: MCPACK_EXIT.ok,
      stdout: `[\n${expected.map((entry, i) => `  ${JSON.stringify(entry)}${i < expected.length - 1 ? ',' : ''}`).join('\n')}\n]\n`,
      stderr: '',
    });
    expect(expected.map((entry) => entry.name)).toEqual(['die', 'echo', 'env_report', 'issue_refund', 'note']);
    const json = await pinsOf(undefined, ['--upstream', 'tracker', '--json']);
    expect(json.code).toBe(MCPACK_EXIT.ok);
    expect(json.stdout).toBe(`${asciiJson({ upstream: 'tracker', tools: expected })}\n`);
    expect(Object.keys(JSON.parse(json.stdout) as object)).toEqual(['upstream', 'tools']);
  });

  it('BIN-8: a paged upstream gives every tool; its pins start the proxy', CHILD, async () => {
    const run = await pinsOf('paged', ['--upstream', 'tracker']);
    expect(run.code).toBe(MCPACK_EXIT.ok);
    expect(JSON.parse(run.stdout)).toEqual(fixturePins('tracker'));
    await proxyStarts('tracker', 'paged', JSON.parse(run.stdout));
  });

  it('BIN-8: a list of exactly proxy mode\'s 1,000 pages is pinned whole and starts the proxy; a longer one is in the refusals below', CHILD, async () => {
    const run = await pinsOf('thousand-pages', ['--upstream', 'tracker', '--json']);
    expect(run.code).toBe(MCPACK_EXIT.ok);
    const { tools } = JSON.parse(run.stdout) as { tools: { name: string }[] };
    expect(tools).toHaveLength(MAX_TOOL_LIST_PAGES);
    expect(new Set(tools.map((tool) => tool.name))).toEqual(new Set(Array.from({ length: MAX_TOOL_LIST_PAGES }, (_, i) => `tool_${i + 1}`)));
    await proxyStarts('tracker', 'thousand-pages', tools);
  });

  it('BIN-8: the command gets PATH and each --env variable (repeatable, set once), and nothing else of this environment', CHILD, async () => {
    cleanups.push(() => vi.unstubAllEnvs());
    vi.stubEnv('MCPACK_PINS_PASSED', 'a value the upstream may read');
    vi.stubEnv('MCPACK_PINS_NOT_PASSED', 'not for the upstream');
    const run = await pinsOf('env-tools', ['--upstream', 'tracker', '--env', 'MCPACK_PINS_PASSED', '--env', 'MCPACK_PINS_UNSET', '--env', 'MCPACK_PINS_PASSED']);
    expect(run.code).toBe(MCPACK_EXIT.ok);
    expect((JSON.parse(run.stdout) as { name: string }[]).map((tool) => tool.name)).toEqual(['env_MCPACK_PINS_PASSED', 'env_PATH', ...OS_ADDED.map((name) => `env_${name}`)]);
  });

  it.each([
    ['list-error', 'upstream "tracker": tools/list page 1 failed (JSON-RPC error -32603).'],
    ['list-error-page-2', 'upstream "tracker": tools/list page 2 failed (JSON-RPC error -32603).'],
    ['malformed-list', 'the upstream\'s answer to tools/list (page 1) isn\'t a valid tools/list result'],
    [
      'lone-surrogate',
      'the upstream\'s tools can\'t be pinned: tools[5].inputSchema has a key with a lone (unpaired) UTF-16 surrogate, which canonical JSON (RFC 8785) refuses, so the manifest can\'t pin it.',
    ],
    ['duplicate-name', 'upstream "tracker": tools/list gives one tool name two different definitions.'],
    ['twice-across-pages', 'upstream "tracker": tools/list gives one tool name twice.'],
    ['redefined-across-pages', 'upstream "tracker": tools/list gives one tool name two different definitions.'],
    ['endless', 'upstream "tracker": tools/list has more than 1,000 pages.'],
    ['repeat-cursor', 'upstream "tracker": tools/list repeats a page cursor, so its list can\'t be read to the end.'],
    ['star-name', 'the upstream\'s tools can\'t be pinned: tools[5].name has a "*", which no tool name may hold; rename the tool.'],
  ])('BIN-8: an upstream in mode %s can\'t be pinned: exit 3, and it is stopped', CHILD, async (mode, message) => {
    expect(await pinsOf(mode, ['--upstream', 'tracker'])).toEqual({ code: MCPACK_EXIT.invalid, stdout: '', stderr: `mcpack: ${message}\n` });
  });

  /** A secret the upstream might hold, with characters a terminal would act on. */
  const CANARY = 'CANARY-pins-password\u001b[2J\u202e';

  function wordsFile(): string {
    const file = join(UPSTREAM_LOGS, `words-${++upstreamLogs}.txt`);
    writeFileSync(file, CANARY);
    return `--message-file=${file}`;
  }

  it.each([
    ['error-on-initialize', MCPACK_EXIT.io, 'the upstream did not complete the MCP initialize handshake: it exited, closed its output or refused'],
    ['list-error', MCPACK_EXIT.invalid, 'upstream "tracker": tools/list page 1 failed (JSON-RPC error -32603).'],
    ['list-error-page-2', MCPACK_EXIT.invalid, 'upstream "tracker": tools/list page 2 failed (JSON-RPC error -32603).'],
    ['malformed-list', MCPACK_EXIT.invalid, 'the upstream\'s answer to tools/list (page 1) isn\'t a valid tools/list result'],
  ])('BIN-8: the upstream\'s words are printed nowhere: %s', CHILD, async (mode, code, message) => {
    const run = await pinsOf(mode, ['--upstream', 'tracker'], { fixtureArgs: [wordsFile()] });
    expect(run).toEqual({ code, stdout: '', stderr: `mcpack: ${message}\n` });
  });

  it('BIN-8: a tool\'s description and schema are pinned by digest, never printed', CHILD, async () => {
    const run = await pinsOf('worded-tools', ['--upstream', 'tracker'], { fixtureArgs: [wordsFile()] });
    expect(run).toMatchObject({ code: MCPACK_EXIT.ok, stderr: '' });
    expect(run.stdout).not.toContain('CANARY');
    expect((JSON.parse(run.stdout) as { name: string }[]).map((tool) => tool.name)).toEqual(['plain']);
  });

  it.each([
    ['exit-early', [], 'the upstream did not complete the MCP initialize handshake: it exited, closed its output or refused'],
    ['error-on-initialize', [], 'the upstream did not complete the MCP initialize handshake: it exited, closed its output or refused'],
    ['silent', ['--timeout-ms', '500'], 'the upstream didn\'t answer the MCP initialize handshake within 500 ms'],
    // The handshake must be answered within the limit first, so a slow runner's start-up gets 3 s.
    ['silent-list', ['--timeout-ms', '3000'], 'the upstream didn\'t answer tools/list (page 1) within 3,000 ms'],
    ['exit-on-list', [], 'the upstream stopped before it answered tools/list (page 1): it exited or closed its output'],
  ])('BIN-8: an upstream in mode %s didn\'t answer: exit 4, and it is stopped', CHILD, async (mode, options, message) => {
    expect(await pinsOf(mode, ['--upstream', 'tracker', ...options])).toEqual({ code: MCPACK_EXIT.io, stdout: '', stderr: `mcpack: ${message}\n` });
  });

  it('BIN-8: a command that can\'t be started exits 4, naming the error code only', CHILD, async () => {
    const missing = join(ROOT, 'no-such-upstream');
    expect(await cli(['manifest', 'pins', '--upstream', 'tracker', '--', missing, '--token=secret'])).toEqual({
      code: MCPACK_EXIT.io,
      stdout: '',
      stderr: 'mcpack: the upstream\'s command could not be started (ENOENT)\n',
    });
    expect(existsSync(missing)).toBe(false);
  });

  it('BIN-8: an upstream that ignores its stdin\'s end and SIGTERM is killed before the command returns (exit 0)', CHILD, async () => {
    const run = await pinsOf('stubborn', ['--upstream', 'tracker']);
    expect(run.code).toBe(MCPACK_EXIT.ok);
    expect(JSON.parse(run.stdout)).toEqual(fixturePins('tracker'));
  });

  it('BIN-8: --timeout-ms takes 1 to 600,000', CHILD, async () => {
    expect((await pinsOf(undefined, ['--upstream', 'tracker', '--timeout-ms', '600000'])).code).toBe(MCPACK_EXIT.ok);
    // 1 ms is a valid value: the run may time out (exit 4), but it isn't a usage error, and the command is stopped.
    const upstream = upstreamArgv(UPSTREAM_FIXTURE);
    const run = await cli(['manifest', 'pins', '--upstream', 'tracker', '--timeout-ms', '1', '--', ...upstream.argv]);
    expect([MCPACK_EXIT.ok, MCPACK_EXIT.io]).toContain(run.code);
    expect(startedPids(upstream.log).every((pid) => !alive(pid))).toBe(true);
  });

  it('BIN-8: without the client package, the command form exits 4 and starts nothing', async () => {
    const log = join(UPSTREAM_LOGS, 'never-started.log');
    const outcome = await pinsFromUpstream({
      upstream: 'tracker',
      command: process.execPath,
      args: [UPSTREAM_FIXTURE, `--log=${log}`],
      env: [],
      timeoutMs: 1_000,
      importClient: () => Promise.reject(new Error('Cannot find package')),
    });
    expect(outcome).toEqual({
      status: 'io',
      message: 'manifest pins with a command needs the optional peer dependency @modelcontextprotocol/client. Install it with: npm install @modelcontextprotocol/client',
    });
    expect(existsSync(log)).toBe(false);
  });

  const usageCases: [string[], string][] = [
    [['manifest', 'pins', '--', 'node'], '--upstream is required: the upstream the tools are pinned under (local, wrap or the proxy upstream\'s ID)'],
    [['manifest', 'pins', '--upstream', 'a', '--upstream', 'b', '--', 'node'], '--upstream is given more than once'],
    [['manifest', 'pins', '--upstream', 'a'], 'manifest pins needs the upstream\'s command after --, or --tools <file>'],
    [['manifest', 'pins', '--upstream', 'a', 'node', 'server.js'], 'manifest pins takes no operand: the upstream\'s command and its arguments go after --'],
    [['manifest', 'pins', 'x', '--upstream', 'a', '--', 'node'], 'manifest pins takes no operand: the upstream\'s command and its arguments go after --'],
    [['manifest', '--', 'pins', '--upstream', 'a'], 'manifest pins takes no operand: the upstream\'s command and its arguments go after --'],
    [['manifest', 'pins', '--upstream', 'a', '--'], 'the upstream\'s command must follow --'],
    [['manifest', 'pins', '--upstream', 'a', '--', ''], 'the upstream\'s command must not be empty'],
    [['manifest', 'pins', '--upstream', 'a', '--tools', 'f.json', '--', 'node'], '--tools and a command after -- are the two forms of manifest pins; give one of them'],
    [['manifest', 'pins', '--upstream', 'a', '--tools', 'f.json', '--env', 'HOME'], '--env applies to a command after --, not to --tools'],
    [['manifest', 'pins', '--upstream', 'a', '--tools', 'f.json', '--timeout-ms', '5'], '--timeout-ms applies to a command after --, not to --tools'],
    [['manifest', 'pins', '--upstream', 'Local', '--tools', 'f.json'], '--upstream must be local (build mode), wrap (wrap mode) or a proxy upstream\'s ID: a lowercase letter, then up to 63 lowercase letters, digits, - or _'],
    ...['Tracker', '1x', 'a b', `a${'b'.repeat(64)}`].map((id): [string[], string] => [
      ['manifest', 'pins', '--upstream', id, '--', 'node'],
      '--upstream must be the upstream\'s ID, as in config.upstreams[0].id: a lowercase letter, then up to 63 lowercase letters, digits, - or _',
    ]),
    ...['TOKEN=secret-value', 'lower', '1ABC', 'A-B'].map((env): [string[], string] => [
      ['manifest', 'pins', '--upstream', 'a', '--env', 'PATH', '--env', env, '--', 'node'],
      '--env takes the name of a variable to copy from this environment ([A-Z_][A-Z0-9_]*), never its value',
    ]),
    [['manifest', 'pins', '--upstream', 'a', '--env', '', '--', 'node'], '--env must not be empty'],
    ...['0', '600001', '1.5', '01', '-5', 'x', '1e3'].map((ms): [string[], string] => [
      ['manifest', 'pins', '--upstream', 'a', `--timeout-ms=${ms}`, '--', 'node'],
      '--timeout-ms must be a whole number of milliseconds from 1 to 600000',
    ]),
    [['journal', 'verify', 'd', '--env', 'HOME', '--env', 'USER'], '--env does not apply to journal verify'],
    [['manifest', 'hash', 'f', '--upstream', 'a'], '--upstream does not apply to manifest hash'],
    [['manifest', 'check', 'f', '--tools', 't'], '--tools does not apply to manifest check'],
  ];
  it.each(usageCases)('BIN-8: %j is a usage error (exit 2), and nothing is started or read', async (argv, message) => {
    const run = await cli(argv);
    expect(run).toEqual({ code: MCPACK_EXIT.usage, stdout: '', stderr: `mcpack: ${message} (see mcpack --help)\n` });
    expect(run.stderr).not.toContain('secret');
  });

  it('BIN-8: other commands\' parsing is unchanged: -- before an operand, and their options', async () => {
    const file = manifestFile(doc());
    const hash = await cli(['manifest', 'hash', file]);
    expect(hash.code).toBe(MCPACK_EXIT.ok);
    expect(await cli(['manifest', 'hash', '--', file])).toEqual(hash);
    expect(await cli(['manifest', 'check', '--json', '--', file])).toEqual(await cli(['manifest', 'check', file, '--json']));
  });

  it('BIN-8: --help shows both forms', async () => {
    expect(MCPACK_USAGE).toContain('  manifest pins --upstream <id> [--env NAME]... [--timeout-ms N] [--json] -- <command> [args...]\n');
    expect(MCPACK_USAGE).toContain('  manifest pins --tools <file> --upstream <local|wrap|id> [--json]\n');
    expect(MCPACK_USAGE).toContain('(default 30000; 1 to 600000)');
  });

  it('BIN-8: --env names follow proxy mode\'s rule for config.upstreams[0].env', () => {
    for (const name of ['PATH', 'A', '_X', 'TOKEN_2', 'A_B_C', 'lower', '1ABC', 'A-B', 'A B', 'X=1', '']) {
      let proxyAccepts = true;
      try {
        readUpstreams([{ id: 'a', transport: 'stdio', command: 'node', env: [name] }]);
      } catch {
        proxyAccepts = false;
      }
      expect(isEnvName(name)).toBe(proxyAccepts);
    }
  });
});

describe('BIN-8: manifest pins --tools', () => {
  const DEFINITIONS = TOOLS.map(({ handler: _h, ...definition }) => definition);

  /** A tools file: a value as JSON, or bytes or text as given. */
  function toolsFile(content: unknown): string {
    const file = join(MANIFESTS, `tools-${++manifests}.json`);
    writeFileSync(file, typeof content === 'string' || content instanceof Uint8Array ? content : JSON.stringify(content, null, 2));
    return file;
  }

  it('BIN-8: build mode\'s tools under local are manifestToolPins\'s; pasted into a manifest, the server starts', async () => {
    const run = await cli(['manifest', 'pins', '--tools', toolsFile([...DEFINITIONS].reverse()), '--upstream', 'local']);
    expect(run.code).toBe(MCPACK_EXIT.ok);
    const tools = JSON.parse(run.stdout) as unknown[];
    expect(tools).toEqual(manifestToolPins(DEFINITIONS, 'local'));
    const server = await createMCPackServer({ name: 'payments', version: '1.0.0', allowAll: true, tools: TOOLS, manifest: pinnedManifest(tools) });
    await server.handle.destroy();
  });

  it('BIN-8: wrap, --json, other members ignored, an empty list, and names outside ASCII as \\u escapes', async () => {
    const tools = [{ name: 'r\u00e9sum\u00e9', title: 'ignored', annotations: { readOnlyHint: true } }, { name: 'z\u202etool', description: 'bidi' }];
    const run = await cli(['manifest', 'pins', '--json', '--tools', toolsFile(tools), '--upstream', 'wrap']);
    expect(run.code).toBe(MCPACK_EXIT.ok);
    expect(run.stdout).toMatch(/^[\x20-\x7e\n]*$/);
    expect(JSON.parse(run.stdout)).toEqual({ upstream: 'wrap', tools: manifestToolPins(tools, 'wrap') });
    const plain = await cli(['manifest', 'pins', '--tools', toolsFile(tools), '--upstream', 'wrap']);
    expect(plain.stdout).toContain('"name":"r\\u00e9sum\\u00e9"');
    expect(JSON.parse(plain.stdout)).toEqual(manifestToolPins(tools, 'wrap'));
    expect(await cli(['manifest', 'pins', '--tools', toolsFile([]), '--upstream', 'local'])).toEqual({ code: MCPACK_EXIT.ok, stdout: '[]\n', stderr: '' });
  });

  it('BIN-8: a file that can\'t be read exits 4; one that isn\'t UTF-8, JSON or an array, or a tool that can\'t be pinned, exits 3', async () => {
    const missing = join(MANIFESTS, 'no-tools.json');
    expect(await cli(['manifest', 'pins', '--tools', missing, '--upstream', 'local'])).toEqual({
      code: MCPACK_EXIT.io, stdout: '', stderr: `mcpack: the tools file ${JSON.stringify(missing)} can't be read (ENOENT)\n`,
    });
    expect(await cli(['manifest', 'pins', '--tools', MANIFESTS, '--upstream', 'local'])).toEqual({
      code: MCPACK_EXIT.io, stdout: '', stderr: `mcpack: the tools file ${JSON.stringify(MANIFESTS)} can't be read (EISDIR)\n`,
    });
    const refused = async (content: unknown, message: string): Promise<void> => {
      const file = toolsFile(content);
      expect(await cli(['manifest', 'pins', '--tools', file, '--upstream', 'local'])).toEqual({
        code: MCPACK_EXIT.invalid, stdout: '', stderr: `mcpack: the tools file ${JSON.stringify(file)} ${message}\n`,
      });
    };
    await refused(Uint8Array.from([0x5b, 0xff, 0x5d]), 'isn\'t valid UTF-8');
    await refused('[{"name": "a"},', 'isn\'t valid JSON');
    await refused({ tools: DEFINITIONS }, 'must hold a JSON array of tools as tools/list lists them, but it holds an object');
    await refused('"a"', 'must hold a JSON array of tools as tools/list lists them, but it holds a string');
    await refused('null', 'must hold a JSON array of tools as tools/list lists them, but it holds null');
    await refused([...DEFINITIONS, { name: 'call_tool' }], 'can\'t be pinned: tools[2].name is reserved by MCPack\'s standard tool surface (search_tools, declare_intent, call_tool); rename the tool.');
    await refused([{ name: 'a', description: 5 }], 'can\'t be pinned: tools[0].description must be a string when given, but it is a number.');
    await refused('[{"name": "a", "inputSchema": {"type": "object", "title": "\\ud800"}}]', 'can\'t be pinned: tools[0].inputSchema has a string with a lone (unpaired) UTF-16 surrogate, which canonical JSON (RFC 8785) refuses, so the manifest can\'t pin it.');
  });
});

describe('BIN-8: manifest pins --tools, the file\'s content (20-RV-5, #14)', () => {
  const SENTINEL = 'SENTINEL_TOOLS_FILE_7c1d';
  const file = (content: string | Uint8Array): string => {
    const path = join(MANIFESTS, `tools-rv5-${++manifests}.json`);
    writeFileSync(path, content);
    return path;
  };

  it.each([
    ['text that isn\'t JSON', SENTINEL],
    ['a broken member', `[{"name": "${SENTINEL}" x}]`],
    ['a cut array', `[{"name": "${SENTINEL}"},`],
  ])('%s: a fixed refusal naming the file, never its content or the parser\'s message (exit 3)', async (_label, content) => {
    const path = file(content);
    const run = await cli(['manifest', 'pins', '--tools', path, '--upstream', 'local']);
    expect(run).toEqual({ code: MCPACK_EXIT.invalid, stdout: '', stderr: `mcpack: the tools file ${JSON.stringify(path)} isn't valid JSON\n` });
    expect(run.stderr).not.toContain(SENTINEL);
  });

  it('a UTF-8 byte order mark is ignored, as the manifest file\'s is: the pins are those of the same file without it', async () => {
    const tools = JSON.stringify([{ name: 'a', inputSchema: { type: 'object' } }]);
    const withBom = await cli(['manifest', 'pins', '--tools', file(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(tools)])), '--upstream', 'local']);
    expect(withBom).toEqual(await cli(['manifest', 'pins', '--tools', file(tools), '--upstream', 'local']));
    expect(withBom.code).toBe(MCPACK_EXIT.ok);
  });
});

// ── BIN-9: keys init (20-12b; 20-CONTRACTS-DRAFT §5.3) ───────────────────────

describe('BIN-9: keys init', () => {
  const KEYS = join(ROOT, 'keys');
  mkdirSync(KEYS);
  let files = 0;
  const keyPath = (): string => join(KEYS, `keys-${++files}.json`);
  /** The five keys in a key file, as written. */
  const keysIn = (path: string): string[] => {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Record<string, { active: { key: string } }>;
    return ['request', 'requestState', 'content', 'webhook', 'principal'].map((purpose) => parsed[purpose]!.active.key);
  };
  /** Neither stream holds any of the file's keys, each checked on its own. */
  const noKey = (run: Run, path: string): void => {
    for (const key of keysIn(path)) {
      expect(run.stdout).not.toContain(key);
      expect(run.stderr).not.toContain(key);
    }
  };

  it('BIN-9: writes the file and prints its key IDs only (exit 0)', async () => {
    const path = keyPath();
    const run = await cli(['keys', 'init', path]);
    expect(run).toEqual({
      code: MCPACK_EXIT.ok,
      stdout: `wrote ${path} (mode 600): request r1, requestState s1, content c1, webhook w1, principal p1\n`,
      stderr: '',
    });
    noKey(run, path);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(keysIn(path).every((key) => Buffer.from(key, 'base64url').length === 32)).toBe(true);
  });

  it('BIN-9: --json prints { file, keyIds }, never a key', async () => {
    const path = keyPath();
    const run = await cli(['keys', 'init', '--json', path]);
    expect([run.code, run.stderr]).toEqual([MCPACK_EXIT.ok, '']);
    expect(run.stdout).toBe(`${asciiJson({ file: path, keyIds: { request: 'r1', requestState: 's1', content: 'c1', webhook: 'w1', principal: 'p1' } })}\n`);
    expect(Object.keys(JSON.parse(run.stdout) as object)).toEqual(['file', 'keyIds']);
    expect(documentedKeys('#### `keys init --json`')).toEqual(['file', 'keyIds']);
    noKey(run, path);
  });

  it('BIN-9: a file that exists is refused (exit 1) and left byte for byte as it was, keys unprinted; also with --json', async () => {
    const path = keyPath();
    expect((await cli(['keys', 'init', path])).code).toBe(MCPACK_EXIT.ok);
    const bytes = readFileSync(path);
    for (const argv of [['keys', 'init', path], ['keys', 'init', path, '--json']]) {
      const run = await cli(argv);
      expect(run).toEqual({
        code: MCPACK_EXIT.refused,
        stdout: '',
        stderr: `mcpack: ${JSON.stringify(path)} already exists, and keys init never overwrites a file: nothing was changed\n`,
      });
      noKey(run, path);
      expect(readFileSync(path)).toEqual(bytes);
    }
  });

  it('BIN-9: a missing directory is an I/O error (exit 4); nothing is created', async () => {
    const dir = join(KEYS, 'missing');
    const run = await cli(['keys', 'init', join(dir, 'keys.json')]);
    expect(run).toEqual({ code: MCPACK_EXIT.io, stdout: '', stderr: `mcpack: there is no directory ${JSON.stringify(dir)} for the key file: create it first; nothing was written\n` });
    expect(existsSync(dir)).toBe(false);
  });

  it('BIN-9: refused on Windows (exit 1), as mcpack-approve is; nothing is written', async () => {
    const path = keyPath();
    let stdout = '';
    let stderr = '';
    const code = await runMcpackCli(['keys', 'init', path], {
      stdout: { write: (text: string) => (stdout += text) },
      stderr: { write: (text: string) => (stderr += text) },
      platform: 'win32',
    });
    expect({ code, stdout, stderr }).toEqual({
      code: MCPACK_EXIT.refused,
      stdout: '',
      stderr: 'mcpack: keys init is POSIX only, like fileKeyProvider, which reads the file it writes: on Windows supply keys as config fields or through a KeyProvider\n',
    });
    expect(existsSync(path)).toBe(false);
    // Usage is checked first: a usage error on Windows is still exit 2.
    expect(await runMcpackCli(['keys', 'init'], { stdout: { write: () => true }, stderr: { write: () => true }, platform: 'win32' })).toBe(MCPACK_EXIT.usage);
  });
});
