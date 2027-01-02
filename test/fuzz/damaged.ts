/**
 * Target G (22-6): damaged journals. Each case is a journal of a few batches, now and then one that opens with a
 * compaction snapshot, which is then cut, flipped, repeated, reordered or forged. `mcpack journal verify` reads it, a store
 * starts on it, and at times the operator takes the way out that the refusal prints.
 *
 * The judge is docs/journal.md ("What startup does", "Recovering a damaged journal"), with a reader of its own. A start
 * either refuses with a documented text and leaves the file as it was, or comes up with exactly what the undamaged
 * batches hold. Bytes it cuts are kept in `quarantine/` and named in a `gap` record: nothing is accepted in silence.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { crc32 } from 'node:zlib';
import { createFileOps, nodeRawFs } from '../../src/journal/fileops.js';
import { createFileStateStore } from '../../src/journal/file-store.js';
import { runMcpackCli } from '../../src/journal/tool.js';
import { createGateClock } from '../../src/state/memory-store.js';
import { JournalBuilder, POLICY_HASH, SETTING, T0, callRecord, eventRecord, smallSnapshot, stateRecord, firstCheckpoint, switchCheckpoint, writerRecord } from '../support/journal-builder.js';
import { memoryLocks } from '../support/journal-gate.js';
import type { JournalHome } from '../support/journal-gate.js';
import type { Random } from './generate.js';
import { check } from './model.js';

// ─── The file, read apart from `src/` ──────────────────────────────────────────

const HEADER = 44;
const MAGIC = Buffer.from('MCJ1');
/** One batch's payload and its header: a longer tail is no torn batch. */
const LONGEST_TAIL = 4 * 1024 * 1024 + HEADER;
type Json = Readonly<Record<string, unknown>>;

/** The length of the whole batch that starts at `at`, by its two checksums; 0 for none. `format`: a header with a right checksum names it. */
function wholeAt(file: Buffer, at: number): { length: number; format?: number } {
  const head = file.subarray(at, at + HEADER);
  // A caller's text can spell a marker, but not the zero byte after it: text has no control characters.
  if (head.length < HEADER || !head.subarray(0, 4).equals(MAGIC) || head[5]! >= 0x20 || head.readUInt32LE(40) !== crc32(head.subarray(0, 40))) return { length: 0 };
  const payload = file.subarray(at + HEADER, at + HEADER + head.readUInt32LE(24));
  const whole = payload.length === head.readUInt32LE(24) && crc32(payload) === head.readUInt32LE(36);
  return { length: whole ? HEADER + payload.length : 0, format: head.readUInt16LE(4) };
}

/** The records of the whole batches from `at` on. */
function recordsFrom(file: Buffer, at = 0): Json[] {
  const records: Json[] = [];
  for (let length = 0; at < file.length; at += length) {
    ({ length } = wholeAt(file, at));
    check(length > 0, 'a journal that was started on holds whole batches only', { at });
    for (let from = at + HEADER; from < at + length; ) {
      const end = from + 4 + file.readUInt32LE(from);
      records.push(JSON.parse(file.toString('utf8', from + 4, end)) as Json);
      from = end;
    }
  }
  return records;
}

/** The live state that records leave, without MCPack's own keys (each start writes some). */
function stateOf(records: readonly Json[]): Map<string, unknown> {
  const state = new Map<string, unknown>();
  for (const { kind, key, value } of records) {
    if (kind !== 'state' || String(key).startsWith('mcpack/')) continue;
    if (value === null) state.delete(String(key));
    else state.set(String(key), value);
  }
  return state;
}

// ─── Making a case ─────────────────────────────────────────────────────────────

interface DamagedCase {
  /** The whole journal and where each batch ends, as the writer left it. `snapshot`: how many batches the snapshot it opens with has. */
  readonly journal: string;
  readonly ends: readonly number[];
  readonly snapshot: number;
  /** What is on the disk now. */
  readonly file: string;
  /** Whether the operator then takes the way out that the refusal prints. */
  readonly accept: boolean;
}

const TEXTS = ['tidy up', 'MCJ1', 'MCJ1\u0003', 'MCJ1"}]', '\r\n', '\u0000\u0000', '{"kind":"gap"}', '\u00fc\ud83d\ude00', 'x'.repeat(300)];
const bytesOf = (text: string): Buffer => Buffer.from(text, 'base64');

/** `bytes` with the checksums of the batch at `at` made right again, as somebody with the format at hand would. */
function signed(bytes: Buffer, at: number, length: number): Buffer {
  // What an earlier change left of a batch may be shorter than a header.
  if (length < HEADER) return bytes;
  const batch = bytes.subarray(at, at + length);
  batch.writeUInt32LE(crc32(batch.subarray(HEADER)), 36);
  batch.writeUInt32LE(crc32(batch.subarray(0, 40)), 40);
  return bytes;
}

function damage(r: Random, file: Buffer, ends: readonly number[]): Buffer {
  const n = r.int(ends.length);
  const [from, to] = [ends[n - 1] ?? 0, ends[n]!];
  const last = ends.at(-2) ?? 0;
  /** Any place, or one near the start, the end or the last batch. */
  const at = Math.max(0, Math.min(file.length - 1, r.pick([r.int(file.length), from + r.int(HEADER + 8), last + r.int(HEADER + 8), file.length - 1 - r.int(8)])));
  const span = r.pick([1, 2, 8, 44, 512, r.int(file.length)]);
  const copy = Buffer.from(file);
  const join = (...parts: Buffer[]): Buffer => Buffer.concat(parts);
  switch (r.int(12)) {
    case 0:
    case 1:
      return copy.subarray(0, r.chance(0.3) ? r.pick([0, ...ends]) : at);
    case 2:
    case 3:
      copy[at]! ^= r.pick([1, 2, 0x20, 0x80, 0xff]);
      return copy;
    case 4:
      return copy.fill(0, at, Math.min(copy.length, at + span));
    case 5:
      return join(copy.subarray(0, at), copy.subarray(at, at + span), copy.subarray(at));
    case 6:
      return join(copy.subarray(0, at), copy.subarray(at + span));
    case 7:
      // A whole batch twice, in its place or at the end.
      return join(copy.subarray(0, r.chance(0.5) ? to : copy.length), copy.subarray(from, to), r.chance(0.5) ? copy.subarray(to) : Buffer.alloc(0));
    case 8:
      // A whole batch missing, or its place taken by the next.
      return r.chance(0.5) ? join(copy.subarray(0, from), copy.subarray(to)) : join(copy.subarray(0, from), copy.subarray(to, ends[n + 1] ?? to), copy.subarray(from, to), copy.subarray(ends[n + 1] ?? to));
    case 9: {
      // One digit of a record changed, and the checksums made right: only the hashes can tell.
      const digits = [...copy.subarray(from + HEADER, to).toString('latin1').matchAll(/[0-7](?=[,}\]"])/g)].map((m) => from + HEADER + m.index);
      if (digits.length === 0) return copy;
      copy[r.pick(digits)]! ^= 1;
      return signed(copy, from, to - from);
    }
    case 10: {
      // A header that names a newer format, other flags or another sequence number. (An older format's number changes nothing.)
      const [field, bit] = r.pick([[4, 4], [4, 8], [6, 1], [6, 8], [12, 1], [12, 4]] as const);
      copy[from + field]! ^= bit;
      return signed(copy, from, to - from);
    }
    default:
      // A text-mode copy, and what a full disk or another program leaves at the end.
      if (r.chance(0.2)) return Buffer.from(copy.toString('latin1').replaceAll('\n', '\r\n'), 'latin1');
      return join(copy, r.pick([Buffer.alloc(span), Buffer.from('\n'), copy.subarray(from, at > from ? at : to), Buffer.from(r.list(1, 60, () => r.int(256)))]));
  }
}

function generate(r: Random): DamagedCase {
  const snapshot = r.chance(0.25) ? 4 : 0;
  const b = snapshot > 0 ? smallSnapshot(r.int(4)) : new JournalBuilder();
  if (snapshot === 0) b.add([firstCheckpoint(), writerRecord(1)]);
  const setting = (): typeof SETTING => b.setting as typeof SETTING;
  for (let n = r.pick([0, 1, 2, 3, 5]); n > 0; n -= 1) {
    const time = (b.time += r.pick([0, 1, 1_000]));
    b.add(r.list(1, 4, () => {
      const id = `${r.int(1_000)}`;
      return r.pick([
        () => stateRecord(`usage/${r.int(4)}`, r.chance(0.2) ? null : { used: r.int(9_000), note: r.pick(TEXTS) }), () => stateRecord(`plan/${r.int(4)}`, { goal: r.pick(TEXTS), at: r.int(99) }),
        () => callRecord(setting(), `dec_${id}`), () => callRecord(setting(), `dec_${id}`, { phase: 'held', holdId: `hold_${id}` }), () => eventRecord(`hold_${id}`, time),
      ])();
    }), { time, writer: r.pick([1, 1, 2]) });
    if (r.chance(0.05)) b.add([switchCheckpoint({ ...setting(), alg: 'sha512' }, time)], { time });
  }
  const ends = b.batches.map(({ offset, length }) => offset + length);
  const journal = Buffer.concat(b.batches.map(({ bytes }) => bytes));
  let file: Buffer = Buffer.from(journal);
  for (let n = r.pick([0, 1, 1, 1, 1, 2]); n > 0 && file.length > 0; n -= 1) {
    // A second change meets batches that may have moved.
    const still = ends.filter((end) => end <= file.length);
    file = damage(r, file, still.length > 0 ? still : [file.length]);
  }
  return { journal: journal.toString('base64'), ends, snapshot, file: file.toString('base64'), accept: r.chance(0.3) };
}

// ─── What must happen ──────────────────────────────────────────────────────────

interface Expected {
  /** The batches that are as the writer left them, up to the first that isn't, and where they end. */
  readonly kept: number;
  readonly end: number;
  /** `refuse`, `come up`, or `either`: a tail without a whole batch in it that no plain crash explains. */
  readonly start: 'refuse' | 'come up' | 'either';
  readonly newer: boolean;
}

function expected({ journal, ends, snapshot }: { journal: Buffer; ends: readonly number[]; snapshot: number }, file: Buffer): Expected {
  let kept = 0;
  while (kept < ends.length && file.length >= ends[kept]! && file.subarray(ends[kept - 1] ?? 0, ends[kept]).equals(journal.subarray(ends[kept - 1] ?? 0, ends[kept]))) kept += 1;
  const end = ends[kept - 1] ?? 0;
  const rest = file.subarray(end);
  const found = { kept, end };
  // Without a kept file, an empty journal can't be told from a first start.
  if (file.length === 0) return { ...found, start: 'come up', newer: false };
  let whole = false;
  let newer = false;
  for (let at = rest.indexOf(MAGIC); at >= 0; at = rest.indexOf(MAGIC, at + 1)) {
    const { length, format = 0 } = wholeAt(rest, at);
    whole ||= length > 0;
    newer ||= format > 3 && format < 8_192;
  }
  if (newer || whole || kept === 0 || kept < snapshot || rest.length > LONGEST_TAIL) return { ...found, start: 'refuse', newer };
  const torn = journal.subarray(end, ends[kept] ?? end).subarray(0, rest.length).equals(rest);
  return { ...found, start: torn ? 'come up' : 'either', newer };
}

// ─── Running it ────────────────────────────────────────────────────────────────

/** The real files, but for the flushes: what is on the disk when is the guarantees' part. */
const ops = (): ReturnType<typeof createFileOps> => createFileOps({ ...nodeRawFs, fsync: async () => undefined });
const DAMAGED = /^MCPack: the journal is damaged and the gate won't start\.\n {2}Damage: journal, byte offset \d+: /;
const NEWER = /^MCPack: the journal was written by a newer version of MCPack \(format \d+\); this version reads formats 1, 2 and 3\. Upgrade this copy or stop it\.$/;
const seen = { clean: 0, repaired: 0, refused: 0, 'of a newer format': 0, 'accepted by the operator': 0 };

async function cli(...argv: string[]): Promise<{ code: number; out: string }> {
  let out = '';
  const io = { write: (text: string): boolean => ((out += text), true) };
  return { code: await runMcpackCli(argv, { stdout: io, stderr: io, fileOps: ops() }), out };
}

/** Starts a store: its refusal, or the state it came up with. */
async function start(home: JournalHome, setting: typeof SETTING): Promise<string | Map<string, unknown>> {
  const store = createFileStateStore({
    dir: home.dir, fileOps: ops(), locks: memoryLocks(), clock: createGateClock({ wall: () => home.clock.t }), setting, policyHash: POLICY_HASH, idleFlushMs: 1, durableWaitTimeoutMs: 30_000,
    identity: { generation: 9, fingerprint: `sha384:${'f'.repeat(96)}`, manifest: null, mode: 'enforce' }, log: (line) => void home.logs.push(line),
  });
  try {
    await store.open();
  } catch (error) {
    await store.close().catch(() => undefined);
    return (error as Error).message;
  }
  const state = new Map<string, unknown>();
  for await (const [key, { value }] of store.scan('')) if (/^(usage|plan)\//.test(key)) state.set(key, value);
  await store.close();
  return state;
}

/** After a start that came up: the undamaged batches, byte for byte, what they hold, and a `gap` for whatever was cut. */
function cameUp(home: JournalHome, state: Map<string, unknown>, before: Buffer, { end }: Expected, cause: 'torn_tail' | 'accepted_truncation'): void {
  const now = readFileSync(join(home.dir, 'journal'));
  check(now.subarray(0, end).equals(before.subarray(0, end)), 'a start leaves the undamaged batches as they are');
  const held = stateOf(recordsFrom(before.subarray(0, end)));
  check(isDeepStrictEqual(new Map([...state].sort()), new Map([...held].sort())), 'a start comes up with what the undamaged batches hold', { got: [...state], held: [...held] });
  const gaps = recordsFrom(now, end).flatMap(({ kind, record }) => (kind === 'evidence' && (record as Json)['phase'] === 'gap' ? [record as Json] : []));
  const rest = before.subarray(end);
  // A snapshot may end early where a batch ends: then the operator accepts the loss of records, and no byte is cut.
  check(gaps.length === (rest.length > 0 || cause === 'accepted_truncation' ? 1 : 0), 'what a start cuts has one gap record, and a whole journal none', gaps);
  for (const gap of gaps) {
    check(gap['cause'] === cause && gap['discardedBytes'] === rest.length, 'the gap record names what was cut', gap);
    check(readFileSync(join(home.dir, String(gap['quarantineFile']))).equals(rest), 'the bytes cut are kept', gap);
  }
}

async function runCase(c: DamagedCase): Promise<void> {
  const [journal, file] = [bytesOf(c.journal), bytesOf(c.file)];
  const want = expected({ ...c, journal }, file);
  const root = mkdtempSync(join(tmpdir(), 'mcpack-fuzz-journal-'));
  const home: JournalHome = { root, dir: join(root, 'journal'), clock: { t: T0 + 60_000 }, logs: [] };
  // Every directory that a start would make, without its flushes.
  for (const name of ['', 'quarantine', 'locks', 'duties']) mkdirSync(join(home.dir, name), { mode: 0o700 });
  const path = join(home.dir, 'journal');
  const unchanged = (who: string): void => check(readFileSync(path).equals(file), `${who} leaves the file as it is`);
  try {
    writeFileSync(path, file, { mode: 0o600 });
    const { code, out } = await cli('journal', 'verify', home.dir, '--json');
    unchanged('journal verify');
    if (file.length > 0 && !want.newer) {
      const { damage: broken, seq } = JSON.parse(out) as { damage: Json | null; seq: { last: number } | null };
      check((code === 0 && broken === null) || (code === 3 && broken !== null), 'journal verify says by its exit code whether it found damage', { code, out });
      check(want.start === 'either' || (code === 3) === (want.start === 'refuse'), 'journal verify finds the damage there is', { want, out });
      const last = recordsFrom(journal.subarray(0, want.end)).at(-1);
      check((seq?.last ?? 0) === Number((last?.['record'] as Json | undefined)?.['seq'] ?? last?.['seq'] ?? 0), 'journal verify counts the undamaged batches', { want, seq });
    } else check(!want.newer || (code === 3 && /newer version of MCPack/.test(out)), 'journal verify names a newer format', { code, out });
    // The hash method of the last undamaged batch, so that no start has keys to switch.
    const alg = /^sha\d+/.exec(String(recordsFrom(journal.subarray(0, want.end)).map((one) => (one['record'] as Json | undefined)?.['nextHash'] as Json | undefined).filter(Boolean).at(-1)?.['alg'] ?? 'sha384'))![0] as typeof SETTING.alg;
    const came = await start(home, { ...SETTING, alg });
    if (typeof came !== 'string') {
      check(want.start !== 'refuse', 'a damaged journal is not accepted', want);
      check(code === 0 || file.length === 0, 'a start and journal verify say the same', { code, out });
      seen[file.length > want.end ? 'repaired' : 'clean'] += 1;
      return cameUp(home, came, file, want, 'torn_tail');
    }
    check(want.start !== 'come up', 'a journal that is whole, or that a crash cut short, starts', { came, want });
    check((want.newer ? NEWER : DAMAGED).test(came), 'a refusal has its documented text', came);
    check(code === 3, 'a start and journal verify say the same', { code, out });
    unchanged('a refused start');
    seen[want.newer ? 'of a newer format' : 'refused'] += 1;
    const way = /^ {4}mcpack (journal accept-truncation .*)$/m.exec(came)?.[1]?.split(' ');
    check(want.newer || (way !== undefined) === want.kept > 0, 'a refusal offers a truncation when something would be left', { came, want });
    if (!c.accept || way === undefined) return;
    const cut = await cli(...way.map((word) => (word === path.slice(0, -8) ? home.dir : word)), '--yes');
    check(cut.code === 0, 'the truncation that the refusal prints is taken', cut);
    const then = await start(home, { ...SETTING, alg });
    check(typeof then !== 'string', 'a start after an accepted truncation comes up', then);
    seen['accepted by the operator'] += 1;
    cameUp(home, then, file, want, 'accepted_truncation');
  } finally {
    rmSync(home.root, { recursive: true, force: true });
  }
}

export const journal = {
  summary: (): string => `journals started on: ${Object.entries(seen).map(([what, times]) => `${times} ${what}`).join(', ')}`,
  /** What a caller sent is never in a line of the log. */
  secrets: ['tidy up', 'MCJ1'],
  generate,
  run: runCase,
  close: async (): Promise<void> => undefined,
};
