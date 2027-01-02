/**
 * The `mcpack` operator command (19-FORMAT-DRAFT §9, §11.1; D-19-31; ADR-001
 * §4.5, "Phase 19 fixes the command names"; plan 19-10). `src/bin/mcpack.ts`
 * is a thin shim over {@link runMcpackCli}.
 *
 * **Commands** **[PUBLIC, STABLE]** (output text **[DOCUMENTED]**, `--json`
 * output **[PUBLIC, STABLE]**):
 * - `journal verify <dir> [--json]`: the 19-04 verifier, read-only and safe
 *   while copies run (it reads complete batches only). Prints the summary, or
 *   the first damage with its discard list (the IDs the startup refusal points
 *   to) and both recovery options. An incomplete last batch is reported, not
 *   counted as damage: it is a write in progress, or a torn tail the next
 *   start repairs. The journal's file identity (device and inode) is compared
 *   before and after the read, so a file compaction replaced mid-read is read
 *   again. With `--checkpoints <file>` (19-13) it also compares the journal
 *   with a local `checkpoints.jsonl`, read first and line by line, and
 *   reports the first checkpoint it diverges from (exit 3). Evidence of phases
 *   this version doesn't know is counted and named on a line of its own, and in
 *   each discarded batch that holds some; it doesn't change the exit code.
 * - `journal restore <dir> --from <backup dir> [--yes]`: copies the backup's
 *   journal next to the journal, `fsync`s it, verifies the copy, then keeps
 *   the current journal as `journal.damaged-<unix ms>` (a hard link) and
 *   renames the copy over `journal`, `fsync`ing the directory. A `journal`
 *   exists at every step, so a crash never leaves a partial one.
 * - `journal accept-truncation <dir> --after-seq <n> --discard-digest <d>
 *   [--yes]`: recomputes the discard list after seq `n` and refuses unless its
 *   digest is `d` (TM-41); copies the bytes after seq `n` to
 *   `quarantine/accepted-<n>-<unix ms>.bin` and `fsync`s them; writes a batch
 *   holding one `gap` evidence record (`cause: 'accepted_truncation'`, the
 *   discarded seq range) at the cut point, `fsync`s it, then cuts the file
 *   after it. Writing the gap before cutting means a crash in between leaves
 *   a journal the next start refuses again, never one that verifies clean
 *   without its gap. `--after-seq 0` is refused: nothing valid would remain
 *   to keep (the first batch is damaged), so a backup or a new history is
 *   the way out ({@link NOTHING_TO_KEEP}).
 *
 * - `journal clock-reset <dir> [--yes]` (19-14; FU-07; board Q8 (a)): after
 *   a forward clock step left the journal's high-water mark ahead of the
 *   system clock, records a reset request (the state key
 *   `mcpack/clock-reset`) after the journal's last batch. The next copy to
 *   start expires every plan and hold that had expired at the old mark, then
 *   writes the `clock` reset record; from that record on every copy's gate
 *   time is the system clock again. Refused (exit 1) when the system clock
 *   isn't behind the mark ({@link NOTHING_TO_RESET}) or the journal ends in
 *   an incomplete batch; exit 3 for a damaged journal.
 *
 * **Writer 0** ({@link OFFLINE_WRITER}) **[DOCUMENTED]** is reserved for
 * offline operator tools: the batches they write carry it, with no `writer`
 * record. Copies number themselves from 1.
 * - `manifest hash <file>` and `manifest check <file> [--json]`
 *   (`src/manifest/cli.ts`).
 * - `manifest pins` (20-12a; 20-CONTRACTS-DRAFT §5.2; `src/manifest/pins.ts`):
 *   the manifest's `tools` array, from a stdio command started as proxy mode
 *   starts an upstream (`--upstream <id> [--env NAME]... [--timeout-ms N]
 *   [--json] -- <command> [args...]`), or from a JSON array of tools
 *   (`--tools <file> --upstream <local|wrap|id> [--json]`). It is the only
 *   command with no operand, the only one where an option (`--env`) may
 *   repeat, and the only one where `--` ends the options: everything after it
 *   is the command and its arguments. Every other command's parsing is as it
 *   was.
 * - `enforce check [--gate-user <name|uid>] [--policy-root <dir>] ... [--json]`
 *   (21A-15; 21A-CONTRACTS-DRAFT §1.8; `src/enforce/cli.ts`): a dry run of the
 *   account and file checks of enforce mode's startup. Exit 0 no check it ran
 *   failed, 1 one did, 2 usage, 4 I/O; the lines still list every item not
 *   verified.
 * - `keys init <file> [--json]` (20-12b; 20-CONTRACTS-DRAFT §5.3;
 *   `src/keys/init.ts`): a new deployment key file with the five purposes,
 *   key IDs `r1`, `s1`, `c1`, `w1` and `p1`, mode 0600. It prints the key IDs,
 *   never a key; never overwrites (exit 1, as on Windows); a missing
 *   directory is exit 4.
 *
 * **Every copy stopped.** `restore`, `accept-truncation` and `clock-reset` check the journal
 * directory as the gate does (this user's, mode 0700), take the presence lock
 * exclusively, and refuse (exit 1) while any copy holds it. A journal (for
 * `restore`, a backup) that a newer MCPack wrote in is refused before any lock
 * is taken. They need `--yes`,
 * or a "yes" typed on a terminal; without either they refuse before reading
 * anything.
 *
 * **Exit codes** ({@link MCPACK_EXIT}, as `mcpack-approve`'s): 0 done or
 * clean; 1 refused; 2 usage error; 3 damage, mismatch or invalid input; 4 I/O
 * or permission error.
 *
 * **Terminal safety.** Every line printed goes through {@link forTerminal}
 * (as `mcpack-approve` prints), so no control, BiDi or invisible character
 * from a journal, a manifest or an argument reaches the terminal; `--json`
 * output is ASCII, every other character written as a JSON `\u` escape.
 *
 * @since v2.0 (Phase 19)
 */
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import type { Digest } from '../crypto/digest.js';
import { escapeForDisplay } from '../display.js';
import { CheckpointMatcher, CheckpointsFileReader, divergenceDescription, type Divergence, type DivergenceKind } from '../evidence/checkpoint.js';
import type { Checkpoint } from '../evidence/sink.js';
import { manifestCheck, manifestHash, type ManifestOutcome } from '../manifest/cli.js';
import { pinsFromUrl, urlUpstream } from '../manifest/pins-url.js';
import type { HttpUpstream } from '../http-upstream.js';
import { isManifestUpstream } from '../manifest/manifest.js';
import { KEPT_UPSTREAM_IDS_TEXT, isKeptUpstreamId } from '../http-upstream.js';
import { isEnvName, pinsFromFile, pinsFromUpstream, PINS_DEFAULT_TIMEOUT_MS, PINS_MAX_TIMEOUT_MS, type PinsOutcome } from '../manifest/pins.js';
import { runEnforceCheckCommand } from '../enforce/cli.js';
import type { EnforceCheckArgs } from '../enforce/cli.js';
import { initKeyFile } from '../keys/init.js';
import { KEY_PURPOSES } from '../keys/provider.js';
import { buildGateEvidence } from '../state/records.js';
import { JournalChain, prepareRecord, type EvidenceBody, type UnchainedRecord } from './chain.js';
import { journalLostMessage, KEPT_FILE, KeptFileUnreadableError, lastKeptRecord } from './compaction.js';
import { createFileDurably, linkDurably, prepareJournalDir, renameDurably } from './dir.js';
import { createFileOps, type FileOps } from './fileops.js';
import { decodeHeader, decodePayload, encodeBatch, encodeRecord, HEADER_BYTES, isUnknownPhase, MAX_SEQ, parseDigest, type JournalRecord } from './format.js';
import { HANDOVER_COMMAND_REFUSAL, handoverHeld } from './handover.js';
import { openJournalLocks } from './locks.js';
import { discardListAfter, inspectJournal, lookForNewerFormat, unknownPhasesOf, unreadableBecause, type DiscardedBatch, type DiscardList, type JournalDamage, type JournalReport } from './recover.js';
import { CLOCK_RESET_KEY, clockResetIn, type ClockResetRequest } from './file-store.js';

// ── Exit codes and usage ─────────────────────────────────────────────────────

/**
 * The exit codes (19-FORMAT-DRAFT §9, aligned with `mcpack-approve` at
 * sign-off): `ok` (0) done, or verified clean; `refused` (1) another copy is
 * running, the discard digest doesn't match, or there is no confirmation;
 * `usage` (2) the arguments are wrong; `invalid` (3) damage, a mismatch or
 * invalid input was found; `io` (4) an I/O or permission error.
 *
 * @since v2.0 (Phase 19)
 */
export const MCPACK_EXIT = Object.freeze({ ok: 0, refused: 1, usage: 2, invalid: 3, io: 4 });

/**
 * What `mcpack --help` prints.
 *
 * @since v2.0 (Phase 19)
 */
export const MCPACK_USAGE = `Usage: mcpack <command> [options]

Offline tools for an MCPack deployment's journal, manifest and key file
(see docs/journal.md and docs/manifest.md). <dir> is the deployment's
journal.dir.

Commands:
  journal verify <dir> [--json] [--checkpoints <file>]
      Check the journal: framing, both hash chains, the hash-setting history
      and header times. Prints a summary, or the first damage with the
      batches a truncation would discard and both recovery options. Safe
      while copies run. With --checkpoints, also compare the journal with a
      checkpoints.jsonl (the file sink's is <dir>/evidence/checkpoints.jsonl)
      and print the first checkpoint it diverges from.
  journal restore <dir> --from <backup dir> [--yes]
      Replace the journal with the backup directory's journal, verified,
      keeping the current one as journal.damaged-<unix ms>. Every copy must
      be stopped.
  journal accept-truncation <dir> --after-seq <n> --discard-digest <digest> [--yes]
      Discard everything after seq <n>, exactly as the damaged-journal
      refusal listed it: refused unless the list's digest is <digest>. The
      bytes are kept in quarantine/ and a gap record names the range. Every
      copy must be stopped.
  journal clock-reset <dir> [--yes]
      After the system clock jumped ahead and back, every copy holds the
      gate's time at the jump. Record a reset: the next copy to start expires
      every plan and hold that had expired by then, and from then on every
      copy's gate time is the system clock again. Every copy must be stopped.
  manifest hash <file>
      Validate the manifest's structure and print its hash, the value for
      config.manifest.hash.
  manifest check <file> [--json]
      As hash, plus the rulebook's checks that need no tool schemas; prints
      the hash, the deployment ID and generation, and the counts.
  manifest pins --upstream <id> [--env NAME]... [--timeout-ms N] [--json] -- <command> [args...]
      Start <command> as proxy mode starts an upstream (PATH plus each --env
      variable), list its tools over every page of tools/list, print the
      manifest's tools array for them, pinned under <id>, and stop the
      command. Everything after -- is the command and its arguments.
  manifest pins --tools <file> --upstream <local|wrap|id> [--json]
      Print the tools array for a JSON array of tools as tools/list lists
      them ({ name, description?, inputSchema? }): build mode's tools under
      local, a wrapped server's under wrap.
  manifest pins --upstream <id> --url <https-url> [--bearer <file>]
                [--secret-header <Name>[:<scheme>]=<file>]... [--header <Name>=<value>]...
                [--ca <file>] [--timeout-ms N] [--json]
      As the first form, for a remote server: open a session, list every
      page, end the session and print the tools array. No tool is called and
      no login test runs. Run it as the gate's user: a credential file must
      belong to the user who reads it.
  keys init <file> [--json]
      Write a new key file for fileKeyProvider: the five purposes, key IDs
      r1, s1, c1, w1 and p1, 32 random bytes each, mode 600. Prints the key
      IDs, never a key. Never overwrites a file; <file>'s directory must
      exist. POSIX only.
  enforce check [--gate-user <name|uid>] [--policy-root <dir>] [--journal <dir>] [--keys <file>]
                [--manifest <file>] [--wrapper <file>] [--service-file <file>] [--script <file>]
                [--upstream-code <p>]... [--path <p>]... [--secret <file>]... [--ca <file>]... [--json]
      A dry run, before the first start, of the checks on accounts and files
      that enforce mode makes at startup: root, privileges, owner, mode,
      secrets (for the files --keys and --secret name, which must be in
      memory), sudo and wsl, for the user running it (which must not be root)
      or, with --gate-user, that account. It prints every check, and a check
      it can't run (ancestor_user, launcher, upstream, developer_approver,
      declaration) as "not run here". A clean exit is not a verification of
      the deployment: the gate runs all twelve at its own startup.

Options:
  --json        verify, manifest check, manifest pins, keys init, enforce check: print JSON
  --checkpoints <file>
                verify: the checkpoints.jsonl to compare the journal with
  --yes         restore, accept-truncation, clock-reset: don't ask for
                confirmation
  --upstream <id>
                pins: the upstream the tools are pinned under
  --env NAME    pins: a variable the command gets from this environment,
                besides PATH; repeat it for each
  --timeout-ms N
                pins: how long to wait for each answer of the command, in
                ms (default ${PINS_DEFAULT_TIMEOUT_MS}; 1 to ${PINS_MAX_TIMEOUT_MS}).
                With --url, the limit for the whole run.
  --url <https-url>
                pins: the remote server's URL, as config.upstreams[0].url
  --bearer <file>
                pins: send Authorization: Bearer <the file's content>
  --secret-header <Name>[:<scheme>]=<file>
                pins: a header whose value is the file's content, after
                <scheme> and a space; repeat it (at most 8, --bearer included)
  --header <Name>=<value>
                pins: a header that isn't a credential; repeat it (at most 16)
  --tools <file>
                pins: the JSON array of tools to pin, instead of a command
  --gate-user <name|uid>
                enforce check: judge this account, whoever runs the command
                (its capability sets are not run here)
  --policy-root <dir>
                enforce check: read sudoers, its includes, doas.conf and
                nsswitch.conf from <dir>/etc/ instead of /etc/
  --journal <dir>, --keys <file>, --manifest <file>, --path <p>
                enforce check: paths that must be this user's and private
  --wrapper <file>, --service-file <file>, --script <file>, --upstream-code <p>
                enforce check: paths that must be root's (the script's code
                tree and each --upstream-code root included); repeat --path
                and --upstream-code for each
  --secret <file>
                enforce check: a credential file (secretFiles, secretHeaders),
                which must be this user's, private and in memory; repeat it
                for each (a file named twice is judged once)
  --ca <file>   enforce check: a remote upstream's CA file (caFile), which
                must be root's, a regular file and not a link; repeat it
                for each (a file named twice is judged once).
                pins: the CA file for --url (caFile's rules), once
  -h, --help    Print this help
  --version     Print the version

Exit status: 0 done or clean; 1 refused (a copy is running, the digest
doesn't match, nothing to reset, no confirmation, the key file exists, or
keys init on Windows) or, for enforce check, a check failed; 2 usage error; 3 damage, mismatch (a checkpoint the
journal diverges from) or invalid input (a tool that can't be pinned, or with
--url an answer that can't be); 4 I/O or permission error (also: the command
couldn't start or didn't answer, --url met a connection, certificate, redirect,
HTTP status or timeout problem, or the key file's directory is missing).
`;

/**
 * Where the command writes and reads. The bin passes the process's streams;
 * tests replace them, and may inject the file operations and the clock.
 *
 * @since v2.0 (Phase 19)
 */
export interface McpackCliIo {
  readonly stdout: { write(text: string): unknown };
  readonly stderr: { write(text: string): unknown };
  /** Where a confirmation is typed. Asked only when it is a terminal (`isTTY`); default: none. */
  readonly stdin?: NodeJS.ReadableStream & { readonly isTTY?: boolean };
  /** @internal The journal's file operations. Default `createFileOps()`. */
  readonly fileOps?: FileOps;
  /** @internal Unix ms, for file names and the gap record's time. Default `Date.now`. */
  readonly now?: () => number;
  /** @internal The platform, for keys init's POSIX check. Default `process.platform`. */
  readonly platform?: NodeJS.Platform;
  /** @internal `enforce check`'s operating-system reads, replaced by MCPack's own tests. Default: the real system. */
  readonly checkReads?: import('../enforce/cli.js').EnforceCheckReads;
}

// ── Output ───────────────────────────────────────────────────────────────────

/**
 * A line made safe for a terminal, as `mcpack-approve` prints
 * (`src/approver/cli.ts`): every control character (ESC included, so no ANSI
 * sequence), BiDi control and invisible character becomes a visible
 * `\u{…}` escape; backslashes are kept, so the commands printed stay
 * pasteable.
 *
 * @internal
 */
export function forTerminal(value: string): string {
  return value.split('\\').map(escapeForDisplay).join('\\');
}

/**
 * JSON for `--json`: indented, ASCII only. Every character outside printable
 * ASCII is a `\u` escape, so the values are exact for a parser and nothing
 * invisible reaches a terminal.
 *
 * @internal
 */
export function asciiJson(value: unknown, indent = 2): string {
  return JSON.stringify(value, null, indent).replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

/** The package's version, from its package.json (two levels up from `src/journal/` and `dist/journal/`). */
function mcpackVersion(): string {
  const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version?: unknown };
  return typeof pkg.version === 'string' ? pkg.version : 'unknown';
}

const LIBRARY_PREFIX = 'MCPack: ';

/** An error's text: MCPack's without its prefix, Node's system errors as they are (they name the call and the path), anything else by its kind. */
function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  if (message.startsWith(LIBRARY_PREFIX)) return message.slice(LIBRARY_PREFIX.length);
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && /^E[A-Z0-9]+$/.test(code)) return message;
  return `unexpected failure (${error instanceof Error ? error.name : typeof error})`;
}

/** The first sentence of a `parseArgs` error, which goes on to explain over several. */
const firstSentence = (error: unknown): string => (error as Error).message.split(/\.(?:\s|$)|\n/)[0]!;

const n = (value: number): string => value.toLocaleString('en-US');
const plural = (count: number, one: string, many: string): string => `${n(count)} ${count === 1 ? one : many}`;
const seqRange = (first: number, last: number): string => (first === last ? `${first}` : `${first}–${last}`);
const andList = (items: readonly number[]): string =>
  items.length === 1 ? `${items[0]}` : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;

/** A path as one shell word: as it is when plain, else single-quoted (as the §11.1 refusal prints it). */
function shellWord(path: string): string {
  return /^[A-Za-z0-9_/.,:@%+=-]+$/.test(path) ? path : `'${path.replace(/'/g, `'\\''`)}'`;
}

// ── The command line ─────────────────────────────────────────────────────────

const OPTIONS = {
  json: { type: 'boolean' },
  yes: { type: 'boolean' },
  from: { type: 'string' },
  'after-seq': { type: 'string' },
  'discard-digest': { type: 'string' },
  checkpoints: { type: 'string' },
  upstream: { type: 'string' },
  env: { type: 'string', multiple: true },
  'timeout-ms': { type: 'string' },
  tools: { type: 'string' },
  url: { type: 'string' },
  bearer: { type: 'string' },
  'secret-header': { type: 'string', multiple: true },
  header: { type: 'string', multiple: true },
  'gate-user': { type: 'string' },
  'policy-root': { type: 'string' },
  journal: { type: 'string' },
  keys: { type: 'string' },
  manifest: { type: 'string' },
  wrapper: { type: 'string' },
  'service-file': { type: 'string' },
  script: { type: 'string' },
  'upstream-code': { type: 'string', multiple: true },
  path: { type: 'string', multiple: true },
  secret: { type: 'string', multiple: true },
  ca: { type: 'string', multiple: true },
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean' },
} as const;

type Values = {
  readonly [K in keyof typeof OPTIONS]?: (typeof OPTIONS)[K] extends { readonly multiple: true }
    ? readonly string[]
    : (typeof OPTIONS)[K]['type'] extends 'string'
      ? string
      : boolean;
};

/** The options that may be given more than once (`--env`, `--secret-header` and `--header` of `manifest pins`; `--upstream-code`, `--path`, `--secret` and `--ca` of `enforce check`; `manifest pins` takes one `--ca`). */
const REPEATABLE: ReadonlySet<keyof typeof OPTIONS> = new Set(['env', 'secret-header', 'header', 'upstream-code', 'path', 'secret', 'ca']);

/** What every command gets: where to print, the file operations, the clock. */
interface Ctx {
  readonly ops: FileOps;
  readonly now: () => number;
  readonly io: McpackCliIo;
  /** Prints one line on stdout, escaped. */
  readonly out: (line: string) => void;
  /** Prints `mcpack: <message>` on stderr, escaped, and returns `code`. */
  readonly fail: (message: string, code: number) => number;
}

interface CommandSpec {
  /** What the one operand is, for the usage error; null for a command with none (`manifest pins`, which reads a command after `--`; `enforce check`). */
  readonly operand: string | null;
  /** `manifest pins` only: `--` ends the options and the upstream's command follows. */
  readonly afterTerminator?: true;
  readonly options: readonly (keyof typeof OPTIONS)[];
  readonly required: ReadonlyMap<keyof typeof OPTIONS, string>;
  /** `command`: what follows `--`, for `manifest pins` only (undefined without `--`). */
  readonly run: (operand: string, values: Values, ctx: Ctx, command: readonly string[] | undefined) => Promise<number>;
}

const COMMANDS: ReadonlyMap<string, CommandSpec> = new Map<string, CommandSpec>([
  [
    'journal verify',
    { operand: 'journal directory', options: ['json', 'checkpoints'], required: new Map(), run: (dir, v, ctx) => journalVerify(dir, v.json === true, v.checkpoints, ctx) },
  ],
  [
    'journal restore',
    {
      operand: 'journal directory',
      options: ['from', 'yes'],
      required: new Map([['from', 'the backup directory whose journal to restore']]),
      run: (dir, v, ctx) => journalRestore(dir, v.from!, v.yes === true, ctx),
    },
  ],
  [
    'journal accept-truncation',
    {
      operand: 'journal directory',
      options: ['after-seq', 'discard-digest', 'yes'],
      required: new Map([
        ['after-seq', 'the seq the refusal printed'],
        ['discard-digest', 'the discard-list digest the refusal printed'],
      ]),
      run: (dir, v, ctx) => journalAcceptTruncation(dir, v['after-seq']!, v['discard-digest']!, v.yes === true, ctx),
    },
  ],
  ['journal clock-reset', { operand: 'journal directory', options: ['yes'], required: new Map(), run: (dir, v, ctx) => journalClockReset(dir, v.yes === true, ctx) }],
  ['manifest hash', { operand: 'manifest file', options: [], required: new Map(), run: async (file, values, ctx) => manifestOutput(manifestHash(file), values.json === true, ctx) }],
  ['manifest check', { operand: 'manifest file', options: ['json'], required: new Map(), run: async (file, v, ctx) => manifestOutput(manifestCheck(file), v.json === true, ctx) }],
  [
    'manifest pins',
    {
      operand: null,
      afterTerminator: true,
      options: ['upstream', 'env', 'timeout-ms', 'tools', 'url', 'bearer', 'secret-header', 'header', 'ca', 'json'],
      required: new Map([['upstream', 'the upstream the tools are pinned under (local, wrap or the proxy upstream\'s ID)']]),
      run: (_operand, v, ctx, command) => manifestPins(v, command, ctx),
    },
  ],
  [
    'enforce check',
    {
      operand: null,
      options: [
        'gate-user',
        'policy-root',
        'journal',
        'keys',
        'manifest',
        'wrapper',
        'service-file',
        'script',
        'upstream-code',
        'path',
        'secret',
        'ca',
        'json',
      ],
      required: new Map(),
      run: async (_operand, v, ctx) => enforceCheck(v, ctx),
    },
  ],
  ['keys init', { operand: 'key file', options: ['json'], required: new Map(), run: (file, v, ctx) => keysInit(file, v.json === true, ctx) }],
]);

const GROUPS: ReadonlyMap<string, string> = new Map([
  ['journal', 'verify, restore, accept-truncation or clock-reset'],
  ['manifest', 'hash, check or pins'],
  ['keys', 'init'],
  ['enforce', 'check'],
]);

/**
 * Run `mcpack` with `argv` (the arguments after the program name). Resolves
 * with the exit code; never rejects. Every failure is reported on stderr,
 * prefixed `mcpack: `; one it can't report (stderr itself failing) still
 * gets its exit code.
 *
 * @since v2.0 (Phase 19)
 */
export async function runMcpackCli(argv: readonly string[], io: McpackCliIo): Promise<number> {
  const fail = (message: string, code: number): number => {
    try {
      io.stderr.write(`mcpack: ${forTerminal(message)}\n`);
    } catch {
      // Nowhere left to report it; the exit code still says so.
    }
    return code;
  };
  const ctx: Ctx = {
    ops: io.fileOps ?? createFileOps(),
    now: io.now ?? Date.now,
    io,
    out: (line) => void io.stdout.write(`${forTerminal(line)}\n`),
    fail,
  };
  try {
    return await run(argv, ctx);
  } catch (error: unknown) {
    return fail(errorText(error), MCPACK_EXIT.io);
  }
}

/** The arguments, strictly, then the command. Nothing is read before the arguments are right. */
async function run(argv: readonly string[], ctx: Ctx): Promise<number> {
  const usage = (message: string): number => ctx.fail(`${message} (see mcpack --help)`, MCPACK_EXIT.usage);
  let parsed;
  try {
    parsed = parseArgs({ args: [...argv], options: OPTIONS, allowPositionals: true, strict: true, tokens: true });
  } catch (error: unknown) {
    // Node quotes an option it doesn't know as typed, and beside --url that may be a mistyped credential.
    const urlForm = argv.some((arg) => arg === '--url' || arg.startsWith('--url='));
    const unknownOption = (error as { code?: unknown }).code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION';
    return usage(urlForm && unknownOption ? 'an option is not known' : firstSentence(error));
  }
  const values = parsed.values as Values;
  if (values.help === true) {
    ctx.io.stdout.write(MCPACK_USAGE);
    return MCPACK_EXIT.ok;
  }
  if (values.version === true) {
    ctx.io.stdout.write(`${mcpackVersion()}\n`);
    return MCPACK_EXIT.ok;
  }
  const given = new Set<keyof typeof OPTIONS>();
  for (const token of parsed.tokens) {
    if (token.kind !== 'option') continue;
    const name = token.name as keyof typeof OPTIONS;
    if (given.has(name) && !REPEATABLE.has(name)) return usage(`--${name} is given more than once`);
    if (token.value === '') return usage(`--${name} must not be empty`);
    given.add(name);
  }
  const [group, command, ...operands] = parsed.positionals;
  if (group === undefined) return usage('a command is needed: journal verify, restore, accept-truncation or clock-reset; manifest hash, check or pins; keys init; enforce check');
  const commands = GROUPS.get(group);
  if (commands === undefined) return usage(`unknown command "${group}"; the commands are journal, manifest, keys and enforce`);
  if (command === undefined) return usage(`${group} needs a command: ${commands}`);
  const name = `${group} ${command}`;
  const spec = COMMANDS.get(name);
  if (spec === undefined) return usage(`unknown command "${name}"; ${group === 'keys' ? "keys' command is" : `${group}'s commands are`} ${commands}`);
  let operand = '';
  let upstreamCommand: readonly string[] | undefined;
  if (spec.operand === null) {
    // manifest pins: nothing between the command's name and `--`; after `--`, the upstream's command line.
    const terminator = parsed.tokens.find((token) => token.kind === 'option-terminator');
    const before = parsed.tokens.filter((token) => token.kind === 'positional' && (terminator === undefined || token.index < terminator.index));
    if (spec.afterTerminator !== true) {
      if (before.length !== 2 || terminator !== undefined) return usage(`${name} takes no operand`);
    } else {
      if (before.length !== 2) return usage(`${name} takes no operand: the upstream's command and its arguments go after --`);
      upstreamCommand = terminator === undefined ? undefined : operands;
    }
  } else {
    if (operands.length !== 1) return usage(`${name} takes one ${spec.operand}`);
    operand = operands[0]!;
    if (operand === '') return usage(`the ${spec.operand} must not be empty`);
  }
  for (const option of given) {
    if (!spec.options.includes(option)) return usage(`--${option} does not apply to ${name}`);
  }
  for (const [option, what] of spec.required) {
    if (!given.has(option)) return usage(`--${option} is required: ${what}`);
  }
  if (values['after-seq'] !== undefined && !(/^(0|[1-9][0-9]*)$/.test(values['after-seq']) && Number(values['after-seq']) <= MAX_SEQ)) {
    return usage('--after-seq must be a whole number from 0, as the refusal printed it');
  }
  const digest = values['discard-digest'];
  if (digest !== undefined && parseDigest(digest)?.alg !== 'sha384') {
    return usage('--discard-digest must be the digest the refusal printed: sha384: and 96 lowercase hex digits');
  }
  if (spec.afterTerminator === true) {
    const problem = pinsUsage(values, upstreamCommand);
    if (problem !== undefined) return usage(problem);
    if (values.url !== undefined) {
      const built = urlUpstream({
        upstream: values.upstream!,
        url: values.url,
        ...(values.bearer === undefined ? {} : { bearer: values.bearer }),
        secretHeaders: values['secret-header'] ?? [],
        headers: values.header ?? [],
        ...(values.ca === undefined ? {} : { caFile: values.ca[0]! }),
      });
      if ('problem' in built) return usage(built.problem.replace(/\.$/, ''));
      return manifestPins(values, undefined, ctx, built.upstream);
    }
  }
  return spec.run(operand, values, ctx, upstreamCommand);
}

/** `manifest pins`'s own usage rules: one form, then each value's (none is repeated in a message). */
function pinsUsage(values: Values, command: readonly string[] | undefined): string | undefined {
  // Never the value: a URL or a header may hold a credential.
  if ((values.ca?.length ?? 0) > 1) return '--ca is given more than once';
  if (values.url !== undefined) {
    if (values.tools !== undefined || values.env !== undefined || command !== undefined) {
      return '--url is its own form of manifest pins: --tools, --env and a command after -- do not go with it';
    }
  } else {
    for (const option of ['bearer', 'secret-header', 'header', 'ca'] as const) {
      if (values[option] !== undefined) return `--${option} needs --url`;
    }
  }
  if (values.url !== undefined) {
    if (!isManifestUpstream(values.upstream)) {
      return '--upstream must be the upstream\'s ID, as in config.upstreams[0].id: a lowercase letter, then up to 63 lowercase letters, digits, - or _';
    }
    if (isKeptUpstreamId(values.upstream)) return `--upstream can't be this ID: ${KEPT_UPSTREAM_IDS_TEXT}`;
    return timeoutUsage(values);
  }
  if (values.tools !== undefined) {
    if (command !== undefined) return '--tools and a command after -- are the two forms of manifest pins; give one of them';
    for (const option of ['env', 'timeout-ms'] as const) {
      if (values[option] !== undefined) return `--${option} applies to a command after --, not to --tools`;
    }
    if (!isManifestUpstream(values.upstream)) {
      return '--upstream must be local (build mode), wrap (wrap mode) or a proxy upstream\'s ID: a lowercase letter, then up to 63 lowercase letters, digits, - or _';
    }
    if (values.upstream !== 'local' && values.upstream !== 'wrap' && isKeptUpstreamId(values.upstream)) {
      return `--upstream can't be this ID: ${KEPT_UPSTREAM_IDS_TEXT}`;
    }
    return undefined;
  }
  if (command === undefined) return 'manifest pins needs the upstream\'s command after --, or --tools <file>';
  if (command.length === 0) return 'the upstream\'s command must follow --';
  if (command[0] === '') return 'the upstream\'s command must not be empty';
  if (!isManifestUpstream(values.upstream)) {
    return '--upstream must be the upstream\'s ID, as in config.upstreams[0].id: a lowercase letter, then up to 63 lowercase letters, digits, - or _';
  }
  if (isKeptUpstreamId(values.upstream)) return `--upstream can't be this ID: ${KEPT_UPSTREAM_IDS_TEXT}`;
  if (!(values.env ?? []).every(isEnvName)) {
    return '--env takes the name of a variable to copy from this environment ([A-Z_][A-Z0-9_]*), never its value';
  }
  return timeoutUsage(values);
}

function timeoutUsage(values: Values): string | undefined {
  const timeout = values['timeout-ms'];
  if (timeout !== undefined && !(/^[1-9][0-9]*$/.test(timeout) && Number(timeout) <= PINS_MAX_TIMEOUT_MS)) {
    return `--timeout-ms must be a whole number of milliseconds from 1 to ${PINS_MAX_TIMEOUT_MS}`;
  }
  return undefined;
}

/**
 * `manifest pins`: the pins, printed. Plain, a JSON array sorted by name with
 * one entry per line, ready to paste into the manifest's `tools`; `--json`,
 * `{ "upstream", "tools" }`. Both are ASCII: a name's other characters are
 * JSON `\u` escapes, exact for the manifest's parser. `invalid` is 3 and `io`
 * is 4.
 */
async function manifestPins(values: Values, command: readonly string[] | undefined, ctx: Ctx, remote?: HttpUpstream): Promise<number> {
  const upstream = values.upstream!;
  const timeoutMs = values['timeout-ms'] === undefined ? PINS_DEFAULT_TIMEOUT_MS : Number(values['timeout-ms']);
  const outcome: PinsOutcome = remote
    ? await pinsFromUrl(remote, timeoutMs, (line) => ctx.io.stderr.write(`${forTerminal(line)}\n`))
    : command === undefined
      ? pinsFromFile(values.tools!, upstream)
      : await pinsFromUpstream({
          upstream,
          command: command[0]!,
          args: command.slice(1),
          env: [...new Set(values.env ?? [])],
          timeoutMs,
        });
  if (outcome.status !== 'ok') return ctx.fail(outcome.message, outcome.status === 'invalid' ? MCPACK_EXIT.invalid : MCPACK_EXIT.io);
  if (values.json === true) {
    ctx.io.stdout.write(`${asciiJson({ upstream: outcome.upstream, tools: outcome.tools })}\n`);
  } else if (outcome.tools.length === 0) {
    ctx.out('[]');
  } else {
    ctx.out('[');
    outcome.tools.forEach((entry, i) => ctx.out(`  ${asciiJson(entry, 0)}${i < outcome.tools.length - 1 ? ',' : ''}`));
    ctx.out(']');
  }
  return MCPACK_EXIT.ok;
}

/** A manifest command's outcome, printed; `invalid` is 3 and `io` is 4. */
function manifestOutput(outcome: ManifestOutcome, json: boolean, ctx: Ctx): number {
  if (outcome.status !== 'ok') return ctx.fail(outcome.message, outcome.status === 'invalid' ? MCPACK_EXIT.invalid : MCPACK_EXIT.io);
  if (json) ctx.io.stdout.write(`${asciiJson(outcome.json)}\n`);
  else for (const line of outcome.text) ctx.out(line);
  return MCPACK_EXIT.ok;
}

/**
 * `enforce check` (21A-15; draft §1.8): the file and account checks, as a dry run. It prints one line for each of the
 * 12 checks (`not run here` for the ones it can't run) and a last line; `--json`, `{ "checks": [...] }`. Exit 0 when
 * no check it ran failed, 1 when one did, 2 usage, 4 I/O; the lines of an exit 0 still list every item that wasn't
 * verified.
 */
async function enforceCheck(values: Values, ctx: Ctx): Promise<number> {
  const args: EnforceCheckArgs = {
    ...(values['gate-user'] === undefined ? {} : { gateUser: values['gate-user'] }),
    ...(values['policy-root'] === undefined ? {} : { policyRoot: values['policy-root'] }),
    ...(values.journal === undefined ? {} : { journal: values.journal }),
    ...(values.keys === undefined ? {} : { keys: values.keys }),
    ...(values.manifest === undefined ? {} : { manifest: values.manifest }),
    ...(values.wrapper === undefined ? {} : { wrapper: values.wrapper }),
    ...(values['service-file'] === undefined ? {} : { serviceFile: values['service-file'] }),
    ...(values.script === undefined ? {} : { script: values.script }),
    ...(values['upstream-code'] === undefined ? {} : { upstreamCode: values['upstream-code'] }),
    ...(values.path === undefined ? {} : { path: values.path }),
    ...(values.secret === undefined ? {} : { secret: values.secret }),
    ...(values.ca === undefined ? {} : { ca: values.ca }),
  };
  const outcome = runEnforceCheckCommand(args, ctx.io.checkReads);
  if (outcome.kind === 'refused') return ctx.fail(outcome.message, outcome.code);
  if (values.json === true) ctx.io.stdout.write(`${asciiJson(outcome.json)}\n`);
  else for (const line of outcome.lines) ctx.out(line);
  return outcome.code;
}

/**
 * `keys init` (§5.3): the file and its key IDs, never a key. Plain, `wrote
 * <file> (mode 600): request r1, …`; `--json`, `{ "file", "keyIds" }`.
 * Refused (the file exists, or Windows) is 1 and `io` is 4.
 */
async function keysInit(file: string, json: boolean, ctx: Ctx): Promise<number> {
  const outcome = await initKeyFile(file, ctx.io.platform === undefined ? {} : { platform: ctx.io.platform });
  if (outcome.status !== 'ok') return ctx.fail(outcome.message, outcome.status === 'refused' ? MCPACK_EXIT.refused : MCPACK_EXIT.io);
  if (json) {
    ctx.io.stdout.write(`${asciiJson({ file: outcome.file, keyIds: outcome.keyIds })}\n`);
  } else {
    ctx.out(`wrote ${outcome.file} (mode 600): ${KEY_PURPOSES.map((purpose) => `${purpose} ${outcome.keyIds[purpose]}`).join(', ')}`);
  }
  return MCPACK_EXIT.ok;
}

// ── Offline access (shared with 19-14's clock-reset) ─────────────────────────

/** The journal file's name in its directory (§1). */
export const JOURNAL_FILE = 'journal';

/**
 * The refusal while a copy runs (exit 1).
 *
 * @since v2.0 (Phase 19)
 */
export const COPY_RUNNING =
  'another copy of the gate is running on this journal (it holds the presence lock): stop every copy (for a desktop client, quit it) and run this again; nothing was changed';

/**
 * The refusal without `--yes` and no terminal to confirm on (exit 1).
 *
 * @since v2.0 (Phase 19)
 */
export function noConfirmation(command: string): string {
  return `${command} changes the journal, so it needs a "yes": run it on a terminal to confirm, or give --yes; nothing was changed`;
}

/** Whether a confirmation can be asked. */
function canAsk(ctx: Ctx): boolean {
  return ctx.io.stdin?.isTTY === true;
}

/**
 * Asks on stderr and reads one line from stdin; true only for "yes". Asked
 * only on a terminal ({@link canAsk}).
 */
async function confirm(ctx: Ctx, question: string): Promise<boolean> {
  ctx.io.stderr.write(`${question} Type "yes" to go ahead: `);
  const lines = createInterface({ input: ctx.io.stdin!, terminal: false });
  try {
    const answer = await new Promise<string | null>((done) => {
      lines.once('line', done);
      lines.once('close', () => done(null));
    });
    return answer?.trim() === 'yes';
  } finally {
    lines.close();
  }
}

/** The journal directory must exist (these commands never create one). */
async function requireDir(root: string, ctx: Ctx): Promise<number | null> {
  try {
    await ctx.ops.lstat(root);
    return null;
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return ctx.fail(`there is no journal directory at ${root}`, MCPACK_EXIT.io);
  }
}

/** Whether a file exists (`lstat`). */
async function exists(ops: FileOps, path: string): Promise<boolean> {
  try {
    await ops.lstat(path);
    return true;
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/**
 * Runs `body` with every copy of the deployment stopped: checks the journal
 * directory as the gate does (`prepareJournalDir`: this user's, mode 0700;
 * missing subdirectories are made), opens its locks and takes the presence
 * lock exclusively. Resolves `'busy'`, without running `body`, while a copy
 * holds it, and `'handover'` while a newer version takes the journal over
 * (22-23). The locks are closed after, whatever happens.
 *
 * @since v2.0 (Phase 19)
 */
export async function withCopiesStopped<T>(root: string, ops: FileOps, body: () => Promise<T>): Promise<T | 'busy' | 'handover'> {
  await prepareJournalDir(root, { fileOps: ops });
  const locks = await openJournalLocks(root);
  try {
    if (await handoverHeld(locks)) return 'handover';
    if (!locks.tryExclusive('presence')) return 'busy';
    return await body();
  } finally {
    locks.close();
  }
}

/** Why {@link withCopiesStopped} ran nothing. */
const NOT_RUN = Object.freeze({ busy: COPY_RUNNING, handover: HANDOVER_COMMAND_REFUSAL });

/** Runs `body` on an open descriptor and closes it; a close error never hides the body's. */
async function withFd<T>(ops: FileOps, fd: number, body: () => Promise<T>): Promise<T> {
  let result: T;
  try {
    result = await body();
  } catch (error: unknown) {
    await ops.close(fd).catch(() => undefined);
    throw error;
  }
  await ops.close(fd);
  return result;
}

const COPY_CHUNK = 1024 * 1024;

/** Copies `[start, end)` of `fd` to a new file `to` (mode 0600, its directory fsynced), then `fsync`s it. Stops early if the source is shorter. */
async function copyRange(ops: FileOps, fd: number, start: number, end: number, to: string): Promise<void> {
  const out = await createFileDurably(ops, to);
  await withFd(ops, out, async () => {
    const buffer = Buffer.allocUnsafe(COPY_CHUNK);
    for (let at = start; at < end; ) {
      const read = await ops.readAt(fd, buffer.subarray(0, Math.min(COPY_CHUNK, end - at)), at);
      await ops.appendAt(out, buffer.subarray(0, read), at - start);
      at = read === 0 ? end : at + read;
    }
    await ops.fsync(out);
  });
}

/**
 * Reads and verifies the journal's batches in `[0, end)`, which must be
 * whole batches already verified under the presence lock, into a chain.
 * Also returns the last `policyHash` an evidence record carries (the rulebook
 * in force at the end; §3.1), or null when none does, and the gate's
 * high-water mark a copy restores from these batches (`mark`, null when there
 * are none): the highest header time, except that a `clock` reset record
 * lowers it to the reset's time (19-14; D-19-18).
 *
 * @since v2.0 (Phase 19)
 */
export async function readChain(
  ops: FileOps,
  fd: number,
  end: number,
): Promise<{ readonly chain: JournalChain; readonly policyHash: Digest | null; readonly mark: number | null }> {
  const chain = JournalChain.empty();
  const header = Buffer.alloc(HEADER_BYTES);
  let payload = Buffer.alloc(0);
  let policyHash: Digest | null = null;
  let mark: number | null = null;
  for (let at = 0; at < end; ) {
    await ops.readAt(fd, header, at);
    const decoded = decodeHeader(header);
    if (decoded.ok) {
      const length = decoded.header.payloadBytes;
      if (payload.length < length) payload = Buffer.allocUnsafe(length);
      const view = payload.subarray(0, length);
      await ops.readAt(fd, view, at + HEADER_BYTES);
      const frames = decodePayload(decoded.header, view);
      const check = frames.ok ? chain.acceptBatch(decoded.header, frames.frames) : null;
      if (check?.ok === true) {
        for (const record of check.records) {
          const found = record.kind === 'evidence' ? (record.record as unknown as { readonly policyHash?: unknown }).policyHash : undefined;
          if (typeof found === 'string') policyHash = found as Digest;
        }
        // As a copy's gate clock reads the journal: observe the header time, then apply a reset.
        mark = clockResetIn(check.records) ?? Math.max(mark ?? decoded.header.time, decoded.header.time);
        at += HEADER_BYTES + length;
        continue;
      }
    }
    /* v8 ignore next -- the caller verified this prefix under the same exclusive presence lock */
    throw new Error('MCPack: internal: the journal changed while it was read; nothing was changed.');
  }
  return { chain, policyHash, mark };
}

/**
 * The writer number reserved for offline operator tools **[DOCUMENTED]**
 * (`mcpack journal accept-truncation` and `clock-reset`): their batches carry
 * it in the header, with no `writer` record. Copies number themselves from 1,
 * so no copy ever writes under it.
 *
 * @since v2.0 (Phase 19)
 */
export const OFFLINE_WRITER = 0;

/**
 * The gate time an offline batch carries (D-18-51, D-19-18): the system clock
 * `now`, never below `mark`, the journal's high-water mark ({@link readChain}),
 * which a clock reset lowers.
 *
 * @since v2.0 (Phase 19)
 */
export function offlineTime(now: number, mark: number | null): number {
  return Math.max(Math.floor(now), mark ?? 0);
}

/**
 * Writes `records` as one batch at byte `at` of the open journal, chained
 * after `chain` (whose prefix ends at `at`), then `fsync`s it, cuts the file
 * after it, `fsync`s again and `fsync`s the directory. Everything after `at`
 * is replaced. The batch's header carries `time`, the gate time
 * ({@link offlineTime}), and {@link OFFLINE_WRITER}.
 *
 * @since v2.0 (Phase 19)
 */
export async function appendOfflineBatch(
  ops: FileOps,
  journalPath: string,
  fd: number,
  chain: JournalChain,
  records: readonly UnchainedRecord[],
  at: number,
  time: number,
): Promise<{ readonly records: readonly JournalRecord[]; readonly next: JournalChain; readonly bytes: number; readonly time: number; readonly writer: number }> {
  const writer = OFFLINE_WRITER;
  const alg = chain.setting!.alg;
  const sealed = chain.seal(
    records.map((record) => prepareRecord(record, alg)),
    { time, writer },
  );
  const bytes = encodeBatch({ writer, firstSeq: chain.headSeq + 1, time, frames: sealed.records.map(encodeRecord) });
  await ops.appendAt(fd, bytes, at);
  await ops.fsync(fd);
  await ops.ftruncate(fd, at + bytes.length);
  await ops.fsync(fd);
  await ops.fsyncDir(dirname(journalPath));
  return { records: sealed.records, next: sealed.next, bytes: bytes.length, time, writer };
}

// ── journal verify ───────────────────────────────────────────────────────────

/**
 * `mcpack journal verify --json` **[PUBLIC, STABLE]** (19-FORMAT-DRAFT §9;
 * documented in docs/journal.md).
 *
 * @since v2.0 (Phase 19)
 */
export interface JournalVerifyJson {
  /** Records and batches in the valid batches read. */
  readonly records: number;
  readonly batches: number;
  /** The first and last seq read; null when no batch is valid. */
  readonly seq: { readonly first: number; readonly last: number } | null;
  /** The first and last evidenceSeq read; null when no batch is valid. */
  readonly evidenceSeq: { readonly first: number; readonly last: number } | null;
  /** The hash-setting history: the file's first setting, then each switch from the seq it applies. */
  readonly settings: readonly {
    readonly fromSeq: number;
    readonly alg: string;
    readonly contentKeyId: string;
    readonly principalKeyId: string;
    readonly reason: string;
  }[];
  /** An incomplete last batch (a write in progress, or a torn tail the next start repairs); not damage. */
  readonly tail: { readonly offset: number; readonly bytes: number; readonly afterSeq: number } | null;
  /**
   * The first damage, the discard list of a truncation after its `afterSeq`, and the list's digest; null when there is none.
   * For a batch of a newer format (`kind` `newer_format`, 21A §4) it is the newer-version text in `description` and nothing
   * else to act on: no `discard` and no `discardDigest`. The same for an empty journal beside a `journal.kept`
   * (`journal_lost`), with startup's refusal in `description`.
   */
  readonly damage: (JournalDamage & { readonly discardDigest: Digest; readonly discard: DiscardList }) | JournalDamage | null;
  /** Every writer record in the valid batches read, in order (21A-10; §1.8). */
  readonly writers: readonly JournalVerifyWriter[];
  /**
   * The evidence records in the valid batches read whose phase this version
   * doesn't know, and at most 8 of their phases, sorted; an additive key.
   */
  readonly unknownPhases: { readonly records: number; readonly phases: readonly string[] };
  /** Only with `--checkpoints` (19-13): the comparison with the checkpoints file. */
  readonly checkpoints?: JournalVerifyCheckpointsJson;
}

/**
 * One writer record in the file, for `journal verify`'s `writers` (21A-10; contracts draft §1.6, §1.8): an additive key.
 * `enforcement` is `null` for a record written before Phase 21 (`report not recorded`).
 *
 * @since v2.0 (Phase 21)
 */
export interface JournalVerifyWriter {
  readonly seq: number;
  readonly writer: number;
  readonly generation: number | null;
  readonly mode: 'enforce' | 'watch';
  readonly enforcement: { readonly checked: boolean; readonly failed: readonly string[] } | null;
}

/**
 * `journal verify --checkpoints <file> --json`'s `checkpoints` **[PUBLIC,
 * STABLE]** (19-13; an additive key, present only with the flag).
 *
 * @since v2.0 (Phase 19)
 */
export interface JournalVerifyCheckpointsJson {
  /** The file, as an absolute path. */
  readonly file: string;
  /** Checkpoints in the file (complete lines). */
  readonly count: number;
  /** The first and last checkpoint's seq; null when there is none. */
  readonly seq: { readonly first: number; readonly last: number } | null;
  /** Checkpoints before the journal's first record (after compaction), not compared. */
  readonly notCompared: number;
  /** Whether the last line was incomplete: an append that never completed, ignored. */
  readonly tornLine: boolean;
  /** The first checkpoint the journal diverges from, or null. */
  readonly divergence: null | {
    /** Its 1-based line in the file. */
    readonly line: number;
    readonly kind: Exclude<DivergenceKind, 'before_journal'>;
    readonly seq: number;
    readonly evidenceSeq: number;
    /** What the checkpoint names: a seq (`behind`), an evidenceSeq (`evidence_behind`), a hash, or a setting. */
    readonly expected: number | string | { readonly alg: string; readonly contentKeyId: string; readonly principalKeyId: string };
    /** What the journal has there: a seq, an evidenceSeq, a hash, a setting, or null (no setting). */
    readonly found: number | string | { readonly alg: string; readonly contentKeyId: string; readonly principalKeyId: string } | null;
    readonly description: string;
  };
}

/**
 * The keys of `journal verify --checkpoints <file> --json`'s `checkpoints`, in order.
 *
 * @since v2.0 (Phase 19)
 */
export const JOURNAL_VERIFY_CHECKPOINTS_JSON_KEYS: readonly string[] = Object.freeze(['file', 'count', 'seq', 'notCompared', 'tornLine', 'divergence']);

/**
 * The keys of `journal verify --json`, in order.
 *
 * @since v2.0 (Phase 19)
 */
export const JOURNAL_VERIFY_JSON_KEYS: readonly string[] = Object.freeze(['records', 'batches', 'seq', 'evidenceSeq', 'settings', 'tail', 'damage', 'writers', 'unknownPhases']);

/** How often verify reads again when the journal was replaced (compaction) during a read. */
const VERIFY_ATTEMPTS = 3;

/** A report and where its valid batches start. */
interface Verified {
  readonly report: JournalReport;
  readonly start: { readonly seq: number; readonly evidenceSeq: number } | null;
  /** The writer records read, in order (21A-10). */
  readonly writers: readonly JournalVerifyWriter[];
  /** Evidence records of phases this version doesn't know: how many, and which. */
  readonly later: LaterEvidence;
}

interface LaterEvidence {
  readonly records: number;
  readonly phases: ReadonlySet<string>;
}

/** How many phase names a line, and `--json`, give: a file can hold any number of them. */
const PHASE_NAMES_SHOWN = 8;
const shownPhases = (phases: ReadonlySet<string>): string[] => [...phases].sort().slice(0, PHASE_NAMES_SHOWN);

/** "evidence of phases this version doesn't know: 4 records (response)". Such a phase is `[a-z_]` only, 32 at most. */
function laterText({ records, phases }: LaterEvidence): string {
  const more = phases.size - PHASE_NAMES_SHOWN;
  return (
    `evidence of phases this version doesn't know: ${plural(records, 'record', 'records')} ` +
    `(${shownPhases(phases).join(', ')}${more > 0 ? ` and ${n(more)} more` : ''})`
  );
}

/** One read of the journal, or `null` when the file at `path` was replaced during it. `matcher` sees every record read. */
async function verifyOnce(path: string, ops: FileOps, matcher?: CheckpointMatcher): Promise<Verified | null> {
  const before = await ops.stat(path);
  let start: Verified['start'] = null;
  const writers: JournalVerifyWriter[] = [];
  let laterRecords = 0;
  const phases = new Set<string>();
  const report = await inspectJournal(path, ops, {
    onBatch: ({ header, records }) => {
      // The file's first record is a checkpoint, an evidence record (§2.4).
      const head = records[0];
      start ??= { seq: header.firstSeq, evidenceSeq: head?.kind === 'evidence' ? head.record.evidenceSeq : 0 };
      for (const record of records) {
        matcher?.observe(record);
        if (record.kind === 'evidence' && isUnknownPhase(record.record.phase)) {
          laterRecords += 1;
          phases.add(record.record.phase);
        }
        if (record.kind === 'writer') {
          writers.push({
            seq: record.seq,
            writer: record.writer,
            generation: record.generation,
            mode: record.mode,
            enforcement: record.enforcement === undefined ? null : { checked: record.enforcement.checked, failed: [...record.enforcement.failed] },
          });
        }
      }
    },
  });
  const after = await ops.stat(path);
  return before.dev === after.dev && before.ino === after.ino ? { report, start, writers, later: { records: laterRecords, phases } } : null;
}

function verifyJson({ report, start, writers, later }: Verified): JournalVerifyJson {
  return {
    records: report.records,
    batches: report.batches,
    seq: start === null ? null : { first: start.seq, last: report.headSeq },
    evidenceSeq: start === null ? null : { first: start.evidenceSeq, last: report.evidenceSeq },
    settings: report.history.map((change) => ({ fromSeq: change.fromSeq, ...change.setting, reason: change.reason })),
    tail: report.tornTail === null ? null : { ...report.tornTail, afterSeq: report.headSeq },
    damage:
      report.damage === null
        ? null
        : report.discard === null
          ? report.damage
          : { ...report.damage, discardDigest: report.discardDigest!, discard: report.discard },
    writers,
    unknownPhases: { records: later.records, phases: shownPhases(later.phases) },
  };
}

/** Prints a newer format's refusal on stderr exactly as startup words it (no `mcpack:` prefix) and returns `code`. */
function refuseNewer(ctx: Ctx, report: JournalReport, code: number): number {
  return refuseAsStartup(ctx, report.message!, code);
}

/** Prints a startup refusal on stderr, word for word, and returns `code`. */
function refuseAsStartup(ctx: Ctx, message: string, code: number): number {
  ctx.io.stderr.write(`${forTerminal(message)}\n`);
  return code;
}

/** Before any lock: the refusal of a journal a newer version wrote in, printed, or null ({@link lookForNewerFormat}). */
async function refuseNewerUnlocked(ctx: Ctx, path: string): Promise<number | null> {
  const newer = await lookForNewerFormat(path, ctx.ops);
  return newer === null ? null : refuseAsStartup(ctx, newer.message, MCPACK_EXIT.refused);
}

/** An empty journal beside a kept file, which startup refuses: `verified` with that as its damage. */
function lostJournal(verified: Verified): Verified {
  const description = journalLostMessage(false);
  return { ...verified, report: { ...verified.report, damage: { offset: 0, kind: 'journal_lost', batch: null, afterSeq: 0, description }, message: description } };
}

/** Whether the report stopped at a batch of a newer format (21A, §4): not damage, nothing to truncate or restore around. */
function isNewerFormat(report: JournalReport): boolean {
  return report.damage?.kind === 'newer_format';
}

/** "journal: 18,224 records in 2,113 batches, seq 1–18224, evidence 1–6031; setting sha384 c3/p1 since seq 1" (§9). */
function summaryLine({ report, start }: Verified): string {
  if (start === null) return report.bytes === 0 ? 'journal: empty' : `journal: no valid batch in ${plural(report.bytes, 'byte', 'bytes')}`;
  const settings = report.history
    .map((c, i) => `${i === 0 ? 'setting' : 'then'} ${c.setting.alg} ${c.setting.contentKeyId}/${c.setting.principalKeyId} since seq ${c.fromSeq}`)
    .join(', ');
  return (
    `journal: ${plural(report.records, 'record', 'records')} in ${plural(report.batches, 'batch', 'batches')}, ` +
    `seq ${seqRange(start.seq, report.headSeq)}, evidence ${seqRange(start.evidenceSeq, report.evidenceSeq)}; ${settings}`
  );
}

/**
 * "writer 3, generation 7, mode watch, failed ancestor_user launcher declaration" (§1.8); `failed none` when the check
 * ran and nothing failed, `check not run` when it didn't, `report not recorded` for a record from before Phase 21.
 */
function writerLine(w: JournalVerifyWriter): string {
  const report =
    w.enforcement === null
      ? 'report not recorded'
      : !w.enforcement.checked
        ? 'check not run'
        : `failed ${w.enforcement.failed.length === 0 ? 'none' : w.enforcement.failed.join(' ')}`;
  return `writer: writer ${w.writer}, generation ${w.generation ?? 'none'}, mode ${w.mode}, ${report}`;
}

/** Distinct IDs across batches. */
function distinct(batches: readonly DiscardedBatch[], pick: (b: DiscardedBatch) => readonly string[]): number {
  const all = new Set<string>();
  for (const b of batches) for (const id of pick(b)) all.add(id);
  return all.size;
}

/** "Accepting a truncation discards 3 acknowledged batches, seq 2048–2101 (writers 3 and 4):" and the counts (§11.1's words). */
function discardLines(list: DiscardList): string[] {
  const batches = list.batches;
  let discards = 'discards no acknowledged batches:';
  if (batches.length > 0) {
    const first = Math.min(...batches.map((b) => b.firstSeq));
    const last = Math.max(...batches.map((b) => b.lastSeq));
    const writers = [...new Set(batches.map((b) => b.writer))].sort((a, b) => a - b);
    discards =
      `discards ${plural(batches.length, 'acknowledged batch', 'acknowledged batches')}, seq ${seqRange(first, last)} ` +
      `(${writers.length === 1 ? 'writer' : 'writers'} ${andList(writers)}):`;
  }
  const counts = [
    plural(distinct(batches, (b) => b.calls), 'call', 'calls'),
    plural(distinct(batches, (b) => b.holds), 'hold', 'holds'),
    plural(distinct(batches, (b) => b.approvals), 'approval', 'approvals'),
    plural(distinct(batches, (b) => b.quotaChanges), 'quota change', 'quota changes'),
  ].join(', ');
  const later = batches.flatMap((b) => unknownPhasesOf(b));
  return [
    `Accepting a truncation ${discards}`,
    `  ${counts}.`,
    ...(later.length === 0 ? [] : [`  ${laterText({ records: later.length, phases: new Set(later) })}.`]),
  ];
}

/** Each discarded batch, with the IDs it recorded. */
function batchLines(list: DiscardList): string[] {
  const lines: string[] = [];
  for (const b of list.batches) {
    // A batch the chain hasn't checked can hold a time no date has.
    const date = new Date(b.time);
    const time = Number.isNaN(date.valueOf()) ? `time ${b.time}` : date.toISOString();
    lines.push(`  seq ${seqRange(b.firstSeq, b.lastSeq)}, writer ${b.writer}, byte offset ${b.offset}, ${time}:`);
    const groups: [string, readonly string[]][] = [
      ['calls', b.calls],
      ['holds', b.holds],
      ['approvals', b.approvals],
      ['quota changes', b.quotaChanges],
    ];
    const listed = groups.filter(([, ids]) => ids.length > 0);
    const later = unknownPhasesOf(b);
    const unreadable = unreadableBecause(b);
    if (listed.length === 0 && later.length === 0 && unreadable === null) lines.push('    no calls, holds, approvals or quota changes');
    for (const [label, ids] of listed) lines.push(`    ${label}: ${ids.join(', ')}`);
    if (later.length > 0) lines.push(`    ${laterText({ records: later.length, phases: new Set(later) })}`);
    if (unreadable !== null) lines.push(`    it ${unreadable}, so it may have recorded more than is named here`);
  }
  return lines;
}

/**
 * Both recovery options, with real values (§11.1). When the first batch is
 * damaged (`afterSeq` 0) a truncation would keep nothing, so the second
 * option is a new history instead.
 */
function optionLines(root: string, afterSeq: number, digest: Digest): string[] {
  const dir = shellWord(root);
  const restore = ['Option 1, restore from a backup, then start again:', `  mcpack journal restore ${dir} --from BACKUP_DIR`];
  if (afterSeq === 0) {
    return [
      ...restore,
      "Option 2, accepting a truncation, isn't available: the first batch is damaged, so nothing valid remains to keep.",
      '  To start a new history instead, stop every copy and move the journal directory away.',
    ];
  }
  return [
    ...restore,
    'Option 2, accept exactly the listed truncation, then start again:',
    `  mcpack journal accept-truncation ${dir} --after-seq ${afterSeq} --discard-digest ${digest}`,
  ];
}

/**
 * The text report. With damage in the first batch (`afterSeq` 0) a
 * truncation would keep nothing, so, as the startup refusal does, it gives
 * the damage and the options without the truncation's list.
 */
function verifyText(root: string, verified: Verified): string[] {
  const { report } = verified;
  const lines = [summaryLine(verified), ...verified.writers.map(writerLine)];
  if (verified.later.records > 0) lines.push(`${laterText(verified.later)}; only their common fields, hashes and links were checked`);
  // A newer format, or a lost journal, goes to stderr in journalVerify, in place of the damage and option lines.
  if (report.damage !== null && report.discard === null) return lines;
  if (report.damage === null) {
    lines.push('damage: none');
    if (report.tornTail !== null) {
      lines.push(
        `tail: the last ${plural(report.tornTail.bytes, 'byte', 'bytes')}, from byte offset ${report.tornTail.offset}, are an incomplete ` +
          `batch after seq ${report.headSeq}: a write in progress, or a torn tail the next start quarantines and records with a gap record.`,
      );
    }
    return lines;
  }
  const damage = report.damage;
  const list = report.discard!;
  lines.push(`damage: ${list.journal}, byte offset ${damage.offset}: ${damage.description}.`);
  if (damage.afterSeq > 0) lines.push(...discardLines(list), ...batchLines(list), `  Discard-list digest: ${report.discardDigest!}`);
  lines.push(...optionLines(root, damage.afterSeq, report.discardDigest!));
  return lines;
}

async function journalVerify(dir: string, json: boolean, checkpointsFile: string | undefined, ctx: Ctx): Promise<number> {
  const root = resolve(dir);
  const path = join(root, JOURNAL_FILE);
  const kept = await exists(ctx.ops, join(root, KEPT_FILE));
  if (!(await exists(ctx.ops, path))) {
    return kept ? refuseAsStartup(ctx, journalLostMessage(true), MCPACK_EXIT.invalid) : ctx.fail(`there is no journal at ${path}`, MCPACK_EXIT.io);
  }
  // The checkpoints first: each covers records already on disk, so the journal read after them holds all they name.
  let checkpoints: CheckpointsRead | undefined;
  if (checkpointsFile !== undefined) {
    const file = resolve(checkpointsFile);
    if (!(await exists(ctx.ops, file))) return ctx.fail(`there is no checkpoints file at ${file}`, MCPACK_EXIT.io);
    const read = await readCheckpointsFile(ctx.ops, file, await firstSeqOf(ctx.ops, path));
    if ('problem' in read) return ctx.fail(`${file} line ${read.line}: ${read.problem}`, MCPACK_EXIT.invalid);
    checkpoints = read;
  }
  let verified: Verified | null = null;
  let matcher: CheckpointMatcher | undefined;
  for (let attempt = 0; verified === null; attempt += 1) {
    if (attempt === VERIFY_ATTEMPTS) {
      return ctx.fail(`the journal was replaced (by compaction) during each of ${VERIFY_ATTEMPTS} reads; run verify again`, MCPACK_EXIT.io);
    }
    matcher = checkpoints === undefined ? undefined : new CheckpointMatcher(checkpoints.kept);
    verified = await verifyOnce(path, ctx.ops, matcher);
  }
  if (kept && verified.report.bytes === 0) verified = lostJournal(verified);
  const compared = checkpoints === undefined ? undefined : compareCheckpoints(checkpoints, matcher!);
  if (json) ctx.io.stdout.write(`${asciiJson(compared === undefined ? verifyJson(verified) : { ...verifyJson(verified), checkpoints: compared })}\n`);
  else {
    for (const line of verifyText(root, verified)) ctx.out(line);
    if (verified.report.damage !== null && verified.report.discard === null) refuseNewer(ctx, verified.report, MCPACK_EXIT.invalid);
    if (compared !== undefined) for (const line of checkpointsText(compared)) ctx.out(line);
  }
  const code = verified.report.damage === null && (compared?.divergence ?? null) === null ? MCPACK_EXIT.ok : MCPACK_EXIT.invalid;
  const unreadable = kept && verified.report.bytes > 0 ? await keptUnreadable(ctx.ops, join(root, KEPT_FILE)) : null;
  return unreadable === null ? code : refuseAsStartup(ctx, unreadable, code === MCPACK_EXIT.ok ? MCPACK_EXIT.io : code);
}

/** Startup's refusal when the kept file at `path` can't be read, else null (one a compaction deleted meanwhile included). */
async function keptUnreadable(ops: FileOps, path: string): Promise<string | null> {
  try {
    await lastKeptRecord(path, ops);
    return null;
  } catch (error: unknown) {
    if (!(error instanceof KeptFileUnreadableError)) throw error;
    return error.code === 'ENOENT' ? null : error.message;
  }
}

// ── journal verify --checkpoints (19-13) ─────────────────────────────────────

/** The longest `checkpoints.jsonl` line read (a checkpoint is well under 1 KiB). */
const CHECKPOINT_LINE_MAX = 65_536;

/** `--checkpoints <file>` read: the checkpoints from the journal's first seq on, with their lines, and the file's counts. */
interface CheckpointsRead {
  readonly file: string;
  readonly kept: readonly Checkpoint[];
  readonly lines: readonly number[];
  readonly count: number;
  readonly first: number | null;
  readonly last: number | null;
  readonly before: number;
  readonly tornLine: boolean;
}

/** The journal's first seq, from its first batch header (1 when it doesn't decode: nothing is left out). */
async function firstSeqOf(ops: FileOps, path: string): Promise<number> {
  const fd = await ops.open(path, 'r');
  return withFd(ops, fd, async () => {
    const header = Buffer.alloc(HEADER_BYTES);
    const read = await ops.readAt(fd, header, 0);
    const decoded = read === HEADER_BYTES ? decodeHeader(header) : null;
    return decoded?.ok === true ? decoded.header.firstSeq : 1;
  });
}

/**
 * Reads the checkpoints file line by line ({@link CheckpointsFileReader}: its
 * own chain checked as it goes), keeping the checkpoints from `firstSeq` on;
 * those before it (compaction removed their records) are counted, not kept.
 */
async function readCheckpointsFile(ops: FileOps, file: string, firstSeq: number): Promise<CheckpointsRead | { readonly line: number; readonly problem: string }> {
  const fd = await ops.open(file, 'r');
  return withFd(ops, fd, async () => {
    const reader = new CheckpointsFileReader();
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    const kept: Checkpoint[] = [];
    const lines: number[] = [];
    let count = 0;
    let before = 0;
    let first: number | null = null;
    let last: number | null = null;
    let carry = Buffer.alloc(0);
    const buffer = Buffer.allocUnsafe(COPY_CHUNK);
    for (let at = 0; ; ) {
      const read = await ops.readAt(fd, buffer, at);
      if (read === 0) break;
      at += read;
      const chunk = carry.length === 0 ? buffer.subarray(0, read) : Buffer.concat([carry, buffer.subarray(0, read)]);
      let from = 0;
      for (let end = chunk.indexOf(0x0a); end >= 0; end = chunk.indexOf(0x0a, from)) {
        let text: string;
        try {
          text = decoder.decode(chunk.subarray(from, end));
        } catch {
          return { line: reader.lines + 1, problem: 'not UTF-8' };
        }
        from = end + 1;
        const cp = reader.line(text);
        if (cp === null) continue;
        if ('problem' in cp) return cp;
        count += 1;
        first ??= cp.seq;
        last = cp.seq;
        if (cp.seq < firstSeq) before += 1;
        else {
          kept.push(cp);
          lines.push(reader.lines);
        }
      }
      carry = Buffer.from(chunk.subarray(from));
      if (carry.length > CHECKPOINT_LINE_MAX) return { line: reader.lines + 1, problem: `longer than ${CHECKPOINT_LINE_MAX} bytes` };
    }
    return { file, kept, lines, count, first, last, before, tornLine: carry.length > 0 };
  });
}

/** The journal read through `matcher` compared with every kept checkpoint, in file order: the counts and the first divergence. */
function compareCheckpoints(read: CheckpointsRead, matcher: CheckpointMatcher): JournalVerifyCheckpointsJson {
  let notCompared = read.before;
  let first: { readonly divergence: Divergence; readonly line: number } | null = null;
  for (let i = 0; i < read.kept.length && first === null; i += 1) {
    const divergence = matcher.divergenceOf(i);
    /* v8 ignore next -- kept checkpoints start at the journal's first seq (readCheckpointsFile), so none is before it; a guard */
    if (divergence?.kind === 'before_journal') notCompared += 1;
    else if (divergence !== null) first = { divergence, line: read.lines[i]! };
  }
  return {
    file: read.file,
    count: read.count,
    seq: read.first === null ? null : { first: read.first, last: read.last! },
    notCompared,
    tornLine: read.tornLine,
    divergence: first === null ? null : divergenceJson(first.divergence, first.line),
  };
}

function divergenceJson(d: Divergence, line: number): NonNullable<JournalVerifyCheckpointsJson['divergence']> {
  const cp = d.checkpoint;
  const kind = d.kind as Exclude<DivergenceKind, 'before_journal'>;
  const expected = { behind: cp.seq, evidence_behind: cp.evidenceSeq, head: cp.head, evidence_head: cp.evidenceHead, setting: cp.setting }[kind];
  return { line, kind, seq: cp.seq, evidenceSeq: cp.evidenceSeq, expected, found: d.found, description: divergenceDescription(d) };
}

/** "checkpoints: 1,204 in <file>, seq 1–18224; the journal matches every one" and its variants. */
function checkpointsText(c: JournalVerifyCheckpointsJson): string[] {
  if (c.count === 0) return [`checkpoints: none in ${c.file}${c.tornLine ? ' (an incomplete last line, an append that never completed, is ignored)' : ''}`];
  const parts = [`checkpoints: ${plural(c.count, 'checkpoint', 'checkpoints')} in ${c.file}, seq ${seqRange(c.seq!.first, c.seq!.last)}`];
  if (c.tornLine) parts.push('an incomplete last line (an append that never completed) is ignored');
  if (c.notCompared > 0) parts.push(`${plural(c.notCompared, 'checkpoint is', 'checkpoints are')} before the journal's first record, not compared`);
  if (c.divergence === null) {
    parts.push(c.notCompared === 0 ? 'the journal matches every one' : 'the journal matches every other one');
    return [parts.join('; ')];
  }
  const d = c.divergence;
  return [parts.join('; '), `divergence: line ${d.line}, the checkpoint at seq ${d.seq}: ${d.description}.`];
}

// ── journal restore ──────────────────────────────────────────────────────────

/** The temporary name of the copy, beside the journal, while a restore runs. */
export const RESTORE_TEMP_FILE = 'journal.restore.tmp';

/** One line about a journal's state, for the restore's plan. */
function stateText(report: JournalReport, verified: Verified): string {
  if (report.bytes === 0) return 'empty';
  if (isNewerFormat(report)) return report.message!.replace(/^MCPack: /, '');
  if (report.damage !== null) return `damaged at byte offset ${report.damage.offset} (${report.damage.description})`;
  const summary = summaryLine(verified).replace(/^journal: /, '');
  return report.tornTail === null ? `${summary}; verifies clean` : `${summary}; verifies, with an incomplete last batch`;
}

async function journalRestore(dir: string, from: string, yes: boolean, ctx: Ctx): Promise<number> {
  if (!yes && !canAsk(ctx)) return ctx.fail(noConfirmation('restore'), MCPACK_EXIT.refused);
  const root = resolve(dir);
  const backupDir = resolve(from);
  const missing = await requireDir(root, ctx);
  if (missing !== null) return missing;
  const backup = join(backupDir, JOURNAL_FILE);
  if (!(await exists(ctx.ops, backup))) return ctx.fail(`there is no journal to restore at ${backup}`, MCPACK_EXIT.io);
  const [here, there] = [await ctx.ops.stat(root), await ctx.ops.stat(backupDir)];
  if (here.dev === there.dev && here.ino === there.ino) return ctx.fail('--from must be a backup directory, not the journal directory itself (see mcpack --help)', MCPACK_EXIT.usage);
  // The backup's format only: restoring an older backup over a newer version's journal is the way back.
  const newer = await refuseNewerUnlocked(ctx, backup);
  if (newer !== null) return newer;

  const result = await withCopiesStopped(root, ctx.ops, () => restoreLocked(root, backup, yes, ctx));
  return typeof result === 'string' ? ctx.fail(NOT_RUN[result], MCPACK_EXIT.refused) : result;
}

/** The restore itself, with every copy stopped. */
async function restoreLocked(root: string, backup: string, yes: boolean, ctx: Ctx): Promise<number> {
  const { ops } = ctx;
  const path = join(root, JOURNAL_FILE);
  const temp = join(root, RESTORE_TEMP_FILE);
  const stamp = ctx.now();
  const kept = `journal.damaged-${stamp}`;
  // A stale copy from an interrupted restore is replaced.
  if (await exists(ops, temp)) await ops.unlink(temp);
  let placed = false;
  try {
    // 1. Copy the backup's journal, then verify the copy: what is checked is what is restored.
    const source = await ops.open(backup, 'r');
    await withFd(ops, source, async () => copyRange(ops, source, 0, (await ops.stat(backup)).size, temp));
    const copied: Verified = (await verifyOnce(temp, ops))!;
    const report = copied.report;
    if (isNewerFormat(report)) return refuseNewer(ctx, report, MCPACK_EXIT.refused);
    if (report.damage !== null) {
      return ctx.fail(
        `the backup's journal is damaged, so nothing was restored: byte offset ${report.damage.offset}: ${report.damage.description}`,
        MCPACK_EXIT.invalid,
      );
    }
    if (report.batches === 0) return ctx.fail("the backup's journal is empty, so nothing was restored", MCPACK_EXIT.invalid);

    // 2. The plan.
    // Every copy is stopped, so no compaction replaces the journal while it is read.
    const current = (await exists(ops, path)) ? (await verifyOnce(path, ops))! : null;
    ctx.out(`Backup: ${stateText(report, copied)}.`);
    ctx.out(current === null ? 'The journal now: none.' : `The journal now: ${stateText(current.report, current)}.`);
    ctx.out(
      current === null
        ? "Restoring puts the backup's journal in place."
        : `Restoring keeps the journal as ${kept} and puts the backup's journal in its place.`,
    );
    ctx.out(
      `Warning: if a checkpoint store holds a checkpoint after seq ${report.headSeq}, the gate will still refuse to start, by design: ` +
        'the backup is older than evidence already anchored.',
    );
    if (!yes && !(await confirm(ctx, 'Restore the backup?'))) return ctx.fail('not confirmed; nothing was changed', MCPACK_EXIT.refused);

    // 3. Keep the journal under its new name (a hard link: "journal" still exists), then rename the copy over it.
    if (current !== null) await linkDurably(ops, path, join(root, kept));
    await renameDurably(ops, temp, path);
    placed = true;
    ctx.out(
      `Restored: the journal is the backup's, seq ${seqRange(copied.start!.seq, report.headSeq)}` +
        `${current === null ? '' : `; the replaced journal is kept as ${kept}`}. Start the gate again.`,
    );
    if (await exists(ops, join(root, KEPT_FILE))) {
      ctx.out(`${KEPT_FILE} was left as it is: the next start deletes it only if nothing in it is lost with it, and says so if it stays for that reason.`);
    }
    return MCPACK_EXIT.ok;
  } finally {
    if (!placed) await ops.unlink(temp).catch(() => undefined);
  }
}

// ── journal accept-truncation ────────────────────────────────────────────────

/**
 * The refusal of `accept-truncation --after-seq 0` (exit 1): the refusal
 * prints 0 when the journal's first batch is damaged, and a truncation there
 * would keep nothing.
 *
 * @since v2.0 (Phase 19)
 */
export const NOTHING_TO_KEEP =
  '--after-seq 0 keeps nothing: when the journal\'s first batch is damaged, nothing valid remains to keep. Restore a backup with ' +
  'mcpack journal restore, or stop every copy and move the journal directory away to start a new history; nothing was changed';

async function journalAcceptTruncation(dir: string, afterSeqText: string, given: string, yes: boolean, ctx: Ctx): Promise<number> {
  if (Number(afterSeqText) === 0) return ctx.fail(NOTHING_TO_KEEP, MCPACK_EXIT.refused);
  if (!yes && !canAsk(ctx)) return ctx.fail(noConfirmation('accept-truncation'), MCPACK_EXIT.refused);
  const root = resolve(dir);
  const missing = await requireDir(root, ctx);
  if (missing !== null) return missing;
  const path = join(root, JOURNAL_FILE);
  if (!(await exists(ctx.ops, path))) return ctx.fail(`there is no journal at ${path}`, MCPACK_EXIT.io);
  const newer = await refuseNewerUnlocked(ctx, path);
  if (newer !== null) return newer;
  const result = await withCopiesStopped(root, ctx.ops, () => acceptLocked(root, Number(afterSeqText), given, yes, ctx));
  return typeof result === 'string' ? ctx.fail(NOT_RUN[result], MCPACK_EXIT.refused) : result;
}

/** The accepted truncation itself, with every copy stopped. */
async function acceptLocked(root: string, afterSeq: number, given: string, yes: boolean, ctx: Ctx): Promise<number> {
  const { ops } = ctx;
  const path = join(root, JOURNAL_FILE);

  // 0. A batch of a newer format is a newer MCPack's work, not damage: never a truncation (21A, §4). The whole file is
  // read first, because the discard list below can't see a batch it can't decode and would offer to cut it.
  const report = await inspectJournal(path, ops);
  if (isNewerFormat(report)) return refuseNewer(ctx, report, MCPACK_EXIT.refused);

  // 1. The discard list, recomputed now, must be the one the operator was shown (TM-41).
  let computed: Awaited<ReturnType<typeof discardListAfter>>;
  try {
    computed = await discardListAfter(path, afterSeq, ops);
  } catch (error: unknown) {
    if ((error as { code?: unknown }).code !== 'MCPACK_TRUNCATION_POINT') throw error;
    return ctx.fail(`${errorText(error).replace(/\.$/, '')}; nothing was changed`, MCPACK_EXIT.refused);
  }
  const { list, digest, truncateAt } = computed;
  if (digest !== given) {
    return ctx.fail(
      `the discard list after seq ${afterSeq} has the digest ${digest}, not the ${given} you gave: the journal isn't the one that list ` +
        `was made from, so nothing was changed. Review it again with: mcpack journal verify ${shellWord(root)}`,
      MCPACK_EXIT.refused,
    );
  }
  // A journal damaged at its very end lost the rest of its snapshot: there is nothing to cut, but a loss to accept.
  if (truncateAt === list.fileBytes && report.damage === null) {
    return ctx.fail(`nothing follows seq ${afterSeq}, so there is no truncation to accept; nothing was changed`, MCPACK_EXIT.refused);
  }

  const fd = await ops.open(path, 'r+');
  return withFd(ops, fd, async () => {
    // afterSeq is at least 1, so the kept prefix holds the file's first checkpoint, and every evidence record
    // carries the policy hash in force (§3.1, required by the shape check): policyHash isn't null.
    const { chain, policyHash, mark } = await readChain(ops, fd, truncateAt);
    const stamp = ctx.now();
    // The gate time: never below the kept prefix's high-water mark, which a clock reset lowers (19-14).
    const time = offlineTime(stamp, mark);
    const quarantineFile = `quarantine/accepted-${afterSeq}-${stamp}.bin`;
    const discardedBytes = list.fileBytes - truncateAt;
    const throughSeq = list.batches.length === 0 ? null : Math.max(...list.batches.map((b) => b.lastSeq));

    // 2. The plan.
    for (const line of discardLines(list)) ctx.out(line);
    if (chain.snapshotProblem !== null) ctx.out(`  Also given up: ${chain.snapshotProblem}.`);
    ctx.out(`  ${plural(discardedBytes, 'byte', 'bytes')} after seq ${afterSeq}, from byte offset ${truncateAt}. IDs: mcpack journal verify ${shellWord(root)}`);
    ctx.out(
      `The bytes are kept in ${quarantineFile}, and a gap record at seq ${afterSeq + 1} names ` +
        `${throughSeq === null ? 'the discarded bytes' : `seq ${seqRange(afterSeq + 1, throughSeq)}`}.`,
    );
    if (!yes && !(await confirm(ctx, 'Accept the truncation?'))) return ctx.fail('not confirmed; nothing was changed', MCPACK_EXIT.refused);

    // 3. Quarantine first, so the bytes are safe before anything is cut.
    await copyRange(ops, fd, truncateAt, list.fileBytes, join(root, quarantineFile));
    // 4. The gap record at the cut point, then the cut (appendOfflineBatch writes, fsyncs, cuts, fsyncs).
    const gap = buildGateEvidence({
      ts: time,
      phase: 'gap',
      decisionId: `gap_${randomBytes(16).toString('base64url')}`,
      policyHash: policyHash!,
      cause: 'accepted_truncation',
      lastGoodSeq: afterSeq,
      discardedBytes,
      ...(throughSeq === null ? {} : { discarded: { fromSeq: afterSeq + 1, throughSeq } }),
      quarantineFile,
    });
    const written = await appendOfflineBatch(ops, path, fd, chain, [{ kind: 'evidence', record: gap as EvidenceBody }], truncateAt, time);
    ctx.out(
      `Accepted: the journal ends at seq ${written.next.headSeq} (the gap record, under the offline tools' writer ${written.writer}); ` +
        `the discarded bytes are in ${quarantineFile}. Start the gate again.`,
    );
    return MCPACK_EXIT.ok;
  });
}

// ── journal clock-reset ──────────────────────────────────────────────────────

/**
 * The refusal when the system clock isn't behind the journal's high-water
 * mark (exit 1): the gate's time is already the system clock.
 *
 * @since v2.0 (Phase 19)
 */
export const NOTHING_TO_RESET = "the system clock isn't behind the gate's time, so there is nothing to reset; nothing was changed";

/** A gate time as the operator reads it: ISO 8601 and the milliseconds. */
const timeText = (ms: number): string => `${new Date(ms).toISOString()} (${ms})`;

async function journalClockReset(dir: string, yes: boolean, ctx: Ctx): Promise<number> {
  if (!yes && !canAsk(ctx)) return ctx.fail(noConfirmation('clock-reset'), MCPACK_EXIT.refused);
  const root = resolve(dir);
  const missing = await requireDir(root, ctx);
  if (missing !== null) return missing;
  const path = join(root, JOURNAL_FILE);
  if (!(await exists(ctx.ops, path))) return ctx.fail(`there is no journal at ${path}`, MCPACK_EXIT.io);
  const newer = await refuseNewerUnlocked(ctx, path);
  if (newer !== null) return newer;
  const result = await withCopiesStopped(root, ctx.ops, () => clockResetLocked(root, yes, ctx));
  return typeof result === 'string' ? ctx.fail(NOT_RUN[result], MCPACK_EXIT.refused) : result;
}

/**
 * The reset request itself, with every copy stopped (19-14; FU-07; board Q8
 * (a)). Only the request is written here: the next copy to start, which holds
 * the keys, expires what had expired at the old mark and writes the `clock`
 * reset record (19-FORMAT-DRAFT §9).
 */
async function clockResetLocked(root: string, yes: boolean, ctx: Ctx): Promise<number> {
  const { ops } = ctx;
  const path = join(root, JOURNAL_FILE);

  // 1. The request goes after the journal's last batch, so the journal must verify to its end.
  const report = await inspectJournal(path, ops);
  if (isNewerFormat(report)) return refuseNewer(ctx, report, MCPACK_EXIT.refused);
  if (report.damage !== null) {
    return ctx.fail(
      `the journal is damaged at byte offset ${report.damage.offset}: ${report.damage.description}. Recover it first ` +
        `(mcpack journal verify ${shellWord(root)} prints the options); nothing was changed`,
      MCPACK_EXIT.invalid,
    );
  }
  if (report.tornTail !== null) {
    return ctx.fail(
      `the journal ends in an incomplete batch (${plural(report.tornTail.bytes, 'byte', 'bytes')} at byte offset ${report.tornTail.offset}), ` +
        'which the next start repairs: start one copy and stop it, then run this again; nothing was changed',
      MCPACK_EXIT.refused,
    );
  }
  if (report.batches === 0) return ctx.fail('the journal is empty, so there is no gate time to reset; nothing was changed', MCPACK_EXIT.refused);

  const fd = await ops.open(path, 'r+');
  return withFd(ops, fd, async () => {
    const { chain, mark } = await readChain(ops, fd, report.bytes);
    const highWater = mark!;
    const wall = Math.floor(ctx.now());
    const step = highWater - wall;

    // 2. The plan: the gate's time every copy restores, and the system clock.
    ctx.out(`The gate's time (the journal's high-water mark): ${timeText(highWater)}.`);
    ctx.out(`The system clock: ${timeText(wall)}${step > 0 ? `, ${n(step)} ms behind` : ''}.`);
    if (step <= 0) return ctx.fail(NOTHING_TO_RESET, MCPACK_EXIT.refused);
    ctx.out(
      `The next copy to start expires every plan and hold that had expired by ${new Date(highWater).toISOString()}, records the reset, ` +
        "and from then on every copy's gate time is the system clock again.",
    );
    if (!yes && !(await confirm(ctx, 'Record the clock reset?'))) return ctx.fail('not confirmed; nothing was changed', MCPACK_EXIT.refused);

    // 3. The request, one state record under the offline tools' writer 0, at the gate time (the old mark).
    const request: ClockResetRequest = { v: 1, requestedAt: wall, highWater, processed: null };
    const written = await appendOfflineBatch(
      ops,
      path,
      fd,
      chain,
      [{ kind: 'state', key: CLOCK_RESET_KEY, value: request }],
      report.bytes,
      offlineTime(wall, mark),
    );
    ctx.out(
      `Recorded: a clock reset request at seq ${written.next.headSeq} (under the offline tools' writer ${written.writer}). ` +
        'Start the gate again: the first copy to start performs the reset.',
    );
    return MCPACK_EXIT.ok;
  });
}
