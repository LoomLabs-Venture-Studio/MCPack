/**
 * `mcpack-approve`, the developer command-line approver (ADR-004 decision 10;
 * D-18-21; REQ-v2-dev-approver). It lists, shows and decides holds through
 * the approver API, as {@link createApproverClient} does for any approval
 * connector, over the deployment's local socket by default.
 *
 * **Commands.** `list`, `show <hold>`, `approve <hold>`, `deny <hold>`;
 * `--help` (or `-h`) prints {@link APPROVE_USAGE}.
 *
 * **The token** comes only from `--token-file`: a verified approver token
 * (the CLI is then an ordinary approver), or the developer approver's static
 * token. The file must pass {@link readPrivateTokenFile}'s checks (a regular
 * file, not a symlink, owned by this user, mode 600 or stricter, at most
 * 16 KiB) and hold one bearer token ({@link isBearer}: RFC 6750 characters,
 * at most 8,192). It is never read from the arguments or the environment
 * (both visible to other processes), and no output or error repeats it. On
 * Linux, over the socket or a loopback `--url`, the open file must also be in
 * memory (`tmpfs` or `ramfs`), judged before a byte is read and before
 * anything is connected: that is the gate's own machine, whose disk holds no
 * key (`src/enforce/storage.ts`).
 *
 * **The socket** (`--socket`, default {@link defaultApproverSocketPath}, the
 * listener's own rule; with `--journal <dir>`, a deployment's per-deployment
 * socket by 19-FORMAT-DRAFT §6.4's rule, {@link journalSocketFor}) is checked
 * before the token file is read, and again by
 * the client before each request: a socket of this user, not a symlink, in a
 * directory of this user with mode 700. `--url` takes the client's URL rule
 * instead (`https:`, or `http:` to a loopback host).
 *
 * **Deciding the right thing.** `approve` and `deny` fetch the hold's view in
 * the same run and decide with its statement digest, printing what they
 * decide on. `--digest` pins the statement a person reviewed with `show`:
 * when the hold's differs, nothing is decided.
 *
 * **Terminal safety.** Every string from the API (IDs, tool names, the
 * requester, the facts, reasons, error text) is printed through
 * {@link forTerminal}, so no control character (ESC, so no ANSI sequence),
 * BiDi control or invisible character reaches the terminal. Screens render
 * `requestDisplay` and `requester`, never `request` or `requesterExact`.
 *
 * **Exit codes** ({@link APPROVE_EXIT}): 0 done; 1 refused or failed (by the
 * API or by these checks); 2 usage error. Errors go to stderr, prefixed
 * `mcpack-approve: `.
 *
 * POSIX only in this release, like the listener (D-18-11).
 *
 * @since v2.0 (Phase 18)
 */
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { HOLD_PAGE_MAX, HOLD_STATUSES } from '../approvals/queue.js';
import type { ApprovalDecisionResponse } from '../approvals/queue.js';
import type { ApprovalDecisionRequest, KnownApprovalRefusal } from '../approvals/rule-ar.js';
import { escapeForDisplay } from '../display.js';
import { cannotTell, ON_DISK, storageOf } from '../enforce/storage.js';
import type { FileSystemRead } from '../enforce/storage.js';
import { showPath } from '../enforce/walk.js';
import type { KnownHoldRefusal } from '../holds/hold-store.js';
import { MAX_PLAN_LIMIT } from '../plans/declare.js';
import type { HoldStatus } from '../state/store.js';
import { ApproverClientError, checkSocket, createApproverClient, isBearer, isHoldId, isLoopbackUrl, MAX_TOKEN_CHARS } from './client.js';
import type { ApproverClient } from './client.js';
import { currentEnvironment, defaultApproverSocketPath, POSIX_ONLY_MESSAGE, readPrivateTokenFile } from './listener.js';
import type { ListenerEnvironment } from './listener.js';
import { journalSocketFor } from './socket-lookup.js';

// Its own module since 20-11b (the client uses it too); exported here as before.
export { journalSocketFor };

/**
 * The exit codes: `ok` (0) the command did what was asked; `refused` (1) the
 * API or the command's own checks refused it, or it failed; `usage` (2) the
 * arguments are wrong, and nothing was read or sent.
 *
 * @since v2.0 (Phase 18)
 */
export const APPROVE_EXIT = Object.freeze({ ok: 0, refused: 1, usage: 2 });

/**
 * What `mcpack-approve --help` prints.
 *
 * @since v2.0 (Phase 18)
 */
export const APPROVE_USAGE = `Usage: mcpack-approve <command> [options]

Lists and decides held MCPack tool calls through a deployment's approver API,
over its local socket by default: as an ordinary approver with a verified
approver token, or, for local development, with the developer approver's
static token (see "mcpack-approve" in the approvals docs, and TM-64).

Commands:
  list               The holds you may decide (every status; see --status)
  show <hold>        One hold: what will run, who asked, the facts, and its
                     statement digest
  approve <hold>     Approve a hold as it is now, or as pinned by --digest
  deny <hold>        Deny a hold as it is now, or as pinned by --digest

Options:
  --token-file <path>  Your approver token (required): one bearer token in a
                       regular file you own, mode 600, not a symlink. On
                       Linux, over the socket or a loopback --url, in memory
                       (a mode 700 directory under /dev/shm, for example).
                       Never read from arguments or the environment.
  --socket <path>      The approver socket (default:
                       <os tmpdir>/mcpack-<uid>/approver.sock)
  --journal <dir>      The approver socket of the deployment whose journal
                       directory this is: <dir>/approver/approver.sock, or
                       the per-deployment socket its listener recorded when
                       that path is over 103 bytes
  --url <url>          The approver API at an https: URL, or http: on a
                       loopback host, instead of the socket
  --status <status>    list: only holds with this status, e.g. pending
  --limit <n>          list: at most n holds (1 to ${HOLD_PAGE_MAX}; default 50)
  --cursor <cursor>    list: the next page, as a previous list printed it
  --digest <digest>    approve, deny: the statement digest you reviewed with
                       show; if the hold's differs, nothing is decided
  -h, --help           Print this help

Exit status: 0 done; 1 refused or failed; 2 usage error.
`;

/**
 * Where the CLI writes, and the process it runs in. The bin passes
 * `process.stdout` and `process.stderr`; tests replace the environment.
 *
 * @since v2.0 (Phase 18)
 */
export interface ApproveCliIo {
  readonly stdout: { write(text: string): unknown };
  readonly stderr: { write(text: string): unknown };
  /** The platform, user ID and OS temp directory (the default socket path). Default: this process's. */
  readonly env?: ListenerEnvironment;
  /** The file system the token file is on, read on Linux. Default: this system's (`/proc/self/fd`). @internal */
  readonly fileSystem?: FileSystemRead;
}

const OPTIONS = {
  'token-file': { type: 'string' },
  socket: { type: 'string' },
  journal: { type: 'string' },
  url: { type: 'string' },
  status: { type: 'string' },
  limit: { type: 'string' },
  cursor: { type: 'string' },
  digest: { type: 'string' },
  help: { type: 'boolean', short: 'h' },
} as const;

/** Options every command takes. */
const COMMON: readonly string[] = ['token-file', 'socket', 'journal', 'url'];

/** Each command: whether it takes a hold ID, and its own options. */
const COMMANDS: ReadonlyMap<string, { readonly hold: boolean; readonly options: readonly string[] }> = new Map([
  ['list', { hold: false, options: ['status', 'limit', 'cursor'] }],
  ['show', { hold: true, options: [] }],
  ['approve', { hold: true, options: ['digest'] }],
  ['deny', { hold: true, options: ['digest'] }],
]);

/**
 * Every reason a decision isn't recorded that this version knows, with what it means for the person at the terminal
 * (undefined where the reason says enough). A reason that isn't here is from a newer gate.
 */
const APPROVAL_REFUSALS: Readonly<Record<KnownApprovalRefusal, string | undefined>> = Object.freeze({
  not_found: 'the hold is unknown, or not yours to decide',
  self_approval: 'you asked for this call, and nobody decides on their own',
  already_decided: 'the hold was already decided',
  stale_statement: "the hold's statement changed; review it again with show",
  expired: 'the hold expired',
  attestation_invalid: undefined,
  attestation_too_large: undefined,
  record_too_large: undefined,
  request_key_unavailable: 'try again later; the hold stays pending',
  caller_check_unavailable: 'try again later; the hold stays pending',
  engine_unavailable: 'try again later; the hold stays pending',
  clock_unavailable: "the server's clock went backwards; try again later; the hold stays pending",
  journal_unavailable: undefined,
  watch_mode: undefined,
});

/** Every reason an approved call didn't run that this version knows. */
const HOLD_REFUSALS: Readonly<Record<KnownHoldRefusal, true>> = Object.freeze({
  request_unreadable: true,
  caller_inactive: true,
  plan_expired: true,
  policy_changed: true,
  tool_not_available: true,
  over_limits: true,
  rules_changed: true,
  upstream_changed: true,
});

/** Whether `value` is one of `known`'s reasons; anything else is a newer gate's, never read as "did not run". */
const isKnown = (known: object, value: unknown): boolean => typeof value === 'string' && Object.hasOwn(known, value);

const LIBRARY_PREFIX = 'MCPack: ';

/**
 * A string made safe for a terminal: every control character (ESC included,
 * so no ANSI sequence), BiDi control and invisible character is written as a
 * visible `\u{…}` escape, with the character set `requestDisplay` uses
 * (`src/display.ts`). Backslashes are kept as they are, so the API's display
 * fields, which are escaped already, read the same, and a second pass changes
 * nothing.
 *
 * @internal
 */
export function forTerminal(value: string): string {
  // escapeForDisplay doubles backslashes; between backslashes there are none.
  return value.split('\\').map(escapeForDisplay).join('\\');
}

/** Anything from the API, as terminal-safe text. */
function text(value: unknown): string {
  if (typeof value === 'string') return forTerminal(value);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return forTerminal(JSON.stringify(value) ?? String(value));
}

type Json = Readonly<Record<string, unknown>>;

/** A JSON object, or an empty one: the API's answers are read, never trusted for shape. */
const record = (value: unknown): Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : {};

/** An own property only, so a key the API sends can't reach `Object.prototype`. */
const own = (object: Json, key: string): unknown => (Object.hasOwn(object, key) ? object[key] : undefined);

const list = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);

/** Milliseconds since the epoch as an ISO time, or the value as text. */
function time(value: unknown): string {
  return typeof value === 'number' && Number.isSafeInteger(value) && Math.abs(value) <= 8.64e15 ? new Date(value).toISOString() : text(value);
}

const field = (label: string, value: string): string => `  ${`${label}:`.padEnd(18)} ${value}`;

/** Who asked: the escaped `requester`, never `requesterExact`. */
function requesterText(value: unknown): string {
  const who = record(value);
  const client = who.clientId === undefined ? 'no client ID' : text(who.clientId);
  return `${text(who.subject)} via ${client} (issuer ${text(who.issuer)}, ${text(who.kind)})`;
}

function factText(value: unknown): string {
  const fact = record(value);
  return fact.truncated === true ? `(shortened: ${text(fact.bytes)} bytes, keyed hash ${text(fact.hash)})` : text(value);
}

/** A hold's view as lines: display fields only. */
function renderView(value: unknown): string[] {
  const view = record(value);
  const statement = record(view.statement);
  const lines = [`Hold ${text(view.holdId)}`, field('tool', `${text(view.tool)} (${text(view.kind)} hold)`), field('status', text(view.status))];
  if (view.requester !== undefined) {
    lines.push(field('requested by', requesterText(view.requester)));
    const hops = list(record(view.requester).delegation).map((hop) => {
      const { subject, issuer } = record(hop);
      return issuer === undefined ? text(subject) : `${text(subject)} (issuer ${text(issuer)})`;
    });
    if (hops.length > 0) lines.push(field('delegation', hops.join(' -> ')));
  }
  if (view.statement !== undefined) {
    const roles = statement.approverRoles === undefined ? text(statement.approverRole) : list(statement.approverRoles).map(text).join(', ');
    lines.push(field('approver role', roles), field('tenant', text(statement.tenant)), field('expires', time(statement.expiresAt)));
    lines.push('  facts (computed by MCPack):');
    for (const [name, fact] of Object.entries(record(statement.facts))) lines.push(`    ${text(name)}: ${factText(fact)}`);
  }
  if (view.requestDisplay !== undefined) lines.push('  request (exactly what will run):', `    ${text(view.requestDisplay)}`);
  if (view.plan !== undefined && view.plan !== null) {
    const plan = record(view.plan);
    const [limits, used, targets] = [record(plan.limits), record(plan.used), record(plan.targets)];
    lines.push(field('plan', `expires ${time(plan.expiresAt)}`));
    for (const tool of list(plan.tools)) {
      const name = typeof tool === 'string' ? tool : '';
      const [limit, use] = [record(own(limits, name)), record(own(used, name))];
      lines.push(`    ${text(tool)}: calls ${text(use.calls)} of ${limitText(limit.calls)}, measure ${text(use.measure)} of ${limitText(limit.measure)}`);
      const planned = list(own(targets, name));
      if (planned.length > 0) lines.push(`    ${text(tool)} targets: ${planned.map(text).join(', ')}`);
    }
  }
  if (view.agentStatement !== undefined) lines.push(field("agent's words", `${text(view.agentStatement)} (the agent's own, unchecked)`));
  if (view.selfApproval === true) lines.push(field('self-approval', 'you asked for this call, so deciding it will be refused'));
  if (view.decided !== undefined) {
    const decided = record(view.decided);
    lines.push(field('decided', `${text(decided.decision)} by ${text(decided.approverRole)} at ${time(decided.at)}`));
  }
  if (view.refusal !== undefined) {
    lines.push(
      isKnown(HOLD_REFUSALS, view.refusal)
        ? field('run refused', text(view.refusal))
        : field('refusal', `${text(view.refusal)} (unknown to this mcpack-approve; read the hold again before deciding)`),
    );
  }
  lines.push(field('statement digest', text(view.statementDigest)));
  return lines;
}

/** A plan's limit; {@link MAX_PLAN_LIMIT} is what a plan holds when none was set. */
const limitText = (value: unknown): string => (value === MAX_PLAN_LIMIT ? 'no limit' : text(value));

/** One line per hold in a list. */
function holdRow(value: unknown): string {
  const hold = record(value);
  const who = hold.requester === undefined ? '' : `  by ${text(record(hold.requester).subject)}`;
  return `${text(hold.holdId)}  ${text(hold.status)}  ${text(hold.tool)} (${text(hold.kind)} hold)${who}`;
}

/** An error's text without the library's prefix: MCPack's messages are fixed and never hold a token; anything else is named by its kind. */
function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  if (message.startsWith(LIBRARY_PREFIX)) return forTerminal(message.slice(LIBRARY_PREFIX.length));
  return `unexpected failure (${forTerminal(error instanceof Error ? error.name : typeof error)})`;
}

/** The first sentence of a `parseArgs` error, which goes on to explain over several. */
const firstSentence = (error: unknown): string => forTerminal((error as Error).message.split(/\.(?:\s|$)|\n/)[0]!);

type Fail = (message: string, code?: number) => number;

/**
 * Run `mcpack-approve` with `argv` (the arguments after the program name).
 * Resolves with the exit code; never rejects. Every failure is reported on
 * stderr, and one it can't report (stderr itself failing) still gets its exit
 * code.
 *
 * @since v2.0 (Phase 18)
 */
export async function runApproveCli(argv: readonly string[], io: ApproveCliIo): Promise<number> {
  const fail: Fail = (message, code = APPROVE_EXIT.refused) => {
    try {
      io.stderr.write(`mcpack-approve: ${message}\n`);
    } catch {
      // Nowhere left to report it; the exit code still says so.
    }
    return code;
  };
  try {
    return await run(argv, io, fail);
  } catch (error: unknown) {
    // The gate can't show or decide anything now, as when what it holds can't be flushed to the disk: nothing was decided.
    const passing = error instanceof ApproverClientError && error.status === 503;
    return fail(`${errorText(error)}${passing ? ' Try again later.' : ''}`);
  }
}

/** The steps, in order: the arguments, the platform, the socket, the token, the command. */
async function run(argv: readonly string[], io: ApproveCliIo, fail: Fail): Promise<number> {
  const out = (line: string): void => void io.stdout.write(`${line}\n`);
  const usage = (message: string): number => fail(`${message} (see mcpack-approve --help)`, APPROVE_EXIT.usage);

  // 1. The arguments: strict, and nothing read or sent before they are right.
  let parsed;
  try {
    parsed = parseArgs({ args: [...argv], options: OPTIONS, allowPositionals: true, strict: true, tokens: true });
  } catch (error: unknown) {
    return usage(firstSentence(error));
  }
  const { values } = parsed;
  if (values.help === true) {
    io.stdout.write(APPROVE_USAGE);
    return APPROVE_EXIT.ok;
  }
  const given = new Set<string>();
  for (const token of parsed.tokens) {
    if (token.kind !== 'option') continue;
    if (given.has(token.name)) return usage(`--${token.name} is given more than once`);
    if (token.value === '') return usage(`--${token.name} must not be empty`);
    given.add(token.name);
  }
  const [command, ...rest] = parsed.positionals;
  if (command === undefined) return usage('a command is needed: list, show, approve or deny');
  const spec = COMMANDS.get(command);
  if (spec === undefined) return usage(`unknown command "${forTerminal(command)}"; the commands are list, show, approve and deny`);
  if (rest.length !== (spec.hold ? 1 : 0)) return usage(spec.hold ? `${command} takes one hold ID` : `${command} takes no arguments`);
  const holdId = rest[0];
  if (holdId !== undefined && !isHoldId(holdId)) return usage('a hold ID is 1 to 128 characters of [A-Za-z0-9_-]');
  for (const name of given) {
    if (!COMMON.includes(name) && !spec.options.includes(name)) return usage(`--${name} does not apply to ${command}`);
  }
  if (values.socket !== undefined && values.url !== undefined) return usage('give --socket or --url, not both');
  if (values.journal !== undefined && (values.socket !== undefined || values.url !== undefined)) {
    return usage('give --journal, --socket or --url, not more than one');
  }
  const tokenFile = values['token-file'];
  if (tokenFile === undefined) return usage('--token-file is required: the file holding your approver token, mode 600');
  if (values.status !== undefined && !HOLD_STATUSES.has(values.status)) {
    return usage(`--status must be one of ${[...HOLD_STATUSES].join(', ')}`);
  }
  if (values.limit !== undefined && !(/^[1-9][0-9]{0,2}$/.test(values.limit) && Number(values.limit) <= HOLD_PAGE_MAX)) {
    return usage(`--limit must be an integer from 1 to ${HOLD_PAGE_MAX}`);
  }

  // 2. POSIX only, like the listener (D-18-11).
  const env = io.env ?? currentEnvironment();
  if (env.platform === 'win32') return fail(POSIX_ONLY_MESSAGE.slice(LIBRARY_PREFIX.length));

  // 3. The socket, before the token file is even read; the client checks it again before each request.
  let socketPath: string | undefined;
  if (values.journal !== undefined) {
    socketPath = await journalSocketFor(resolve(values.journal));
    if (socketPath === undefined) {
      return fail(
        "no approver listener has run on this journal yet, and its socket path would be over 103 bytes, so the socket is named after the deployment's ID: give --socket",
      );
    }
  } else if (values.url === undefined) {
    socketPath = resolve(values.socket ?? defaultApproverSocketPath(env));
  }
  if (socketPath !== undefined) await checkSocket(socketPath, env.uid);
  // 4. The token, from its file only: a private file holding one bearer token, verified or the developer approver's.
  // The gate's own machine (its socket, or a loopback address): on Linux the token is read only from memory.
  const fromMemory = env.platform === 'linux' && (socketPath !== undefined || isLoopbackUrl(values.url!));
  const token = await readPrivateTokenFile(tokenFile, env.uid, fromMemory ? (fd) => refuseDisk(fd, tokenFile, { platform: env.platform, ...(io.fileSystem === undefined ? {} : { fileSystem: io.fileSystem }) }) : undefined);
  if (!isBearer(token)) return fail(`the approver token file must hold one bearer token: RFC 6750 characters, at most ${MAX_TOKEN_CHARS}`);
  let client: ApproverClient;
  try {
    client = createApproverClient(socketPath === undefined ? { url: values.url!, token } : { socketPath, token }, env);
  } catch (error: unknown) {
    // Only --url can be refused here; the client's rule applies unchanged.
    return usage(errorText(error));
  }
  // 5. The command.
  if (command === 'list') {
    const filter = {
      ...(values.status === undefined ? {} : { status: values.status as HoldStatus }),
      ...(values.limit === undefined ? {} : { limit: Number(values.limit) }),
      ...(values.cursor === undefined ? {} : { cursor: values.cursor }),
    };
    const page = await client.listHolds(filter);
    if (page.holds.length === 0) out('No holds.');
    for (const hold of page.holds) out(holdRow(hold));
    if (page.next !== undefined) {
      const filters = `${values.status === undefined ? '' : ` --status ${values.status}`}${values.limit === undefined ? '' : ` --limit ${values.limit}`}`;
      out(`More: mcpack-approve list${filters} --cursor ${text(page.next)}`);
    }
    return APPROVE_EXIT.ok;
  }
  const view = await client.getHold(holdId!);
  if (view === undefined) return fail(`no hold ${holdId} that you may decide (unknown, or not yours)`);
  if (command === 'show') {
    for (const line of renderView(view)) out(line);
    return APPROVE_EXIT.ok;
  }
  return decide(client, holdId!, command === 'approve' ? 'approve' : 'deny', view, values.digest, out, fail);
}

/** Refuse an open token file that isn't in memory, in the words of the key file's refusal. */
function refuseDisk(fd: number, path: string, io: Parameters<typeof storageOf>[1]): void {
  const storage = storageOf(fd, io);
  if (storage === 'memory') return;
  const why = storage === 'disk' ? `the approver token file ${showPath(path)} ${ON_DISK}` : cannotTell(path);
  throw new Error(`MCPack: ${why}. See docs/approvals.md.`);
}

/** Decide with the digest of the view fetched in this run, or refuse when it isn't the one pinned. */
async function decide(
  client: ApproverClient,
  holdId: string,
  decision: 'approve' | 'deny',
  view: unknown,
  pinned: string | undefined,
  out: (line: string) => void,
  fail: Fail,
): Promise<number> {
  const digest = own(record(view), 'statementDigest');
  if (typeof digest !== 'string') return fail(`the approver API sent hold ${holdId} without a statement digest; nothing was decided`);
  if (pinned !== undefined && pinned !== digest) {
    return fail(
      `hold ${holdId}'s statement digest is ${text(digest)}, not the ${forTerminal(pinned)} you gave; nothing was decided ` +
        `(review it again with: mcpack-approve show ${holdId})`,
    );
  }
  out(`${decision === 'approve' ? 'Approving' : 'Denying'}:`);
  for (const line of renderView(view)) out(line);
  const answer: ApprovalDecisionResponse = await client.decide(holdId, {
    decision,
    statementDigest: digest as ApprovalDecisionRequest['statementDigest'],
  });
  if (!answer.ok) {
    const reason = text(answer.reason);
    const what = decision === 'approve' ? 'approval' : 'denial';
    if (!isKnown(APPROVAL_REFUSALS, answer.reason)) {
      return fail(`the ${what} wasn't accepted, for a reason this mcpack-approve doesn't know (${reason}); read the hold again before deciding: mcpack-approve show ${holdId}`);
    }
    const hint = APPROVAL_REFUSALS[answer.reason as KnownApprovalRefusal];
    return fail(`the ${what} was refused: ${reason}${hint === undefined ? '' : ` (${hint})`}; nothing was decided`);
  }
  if (answer.refusal !== undefined && !isKnown(HOLD_REFUSALS, answer.refusal)) {
    return fail(`the answer names a reason this mcpack-approve doesn't know (${text(answer.refusal)}); read the hold again before deciding: mcpack-approve show ${holdId}`);
  }
  if (answer.status === 'refused') {
    return fail(`approved, but the run was refused at its checks (${text(answer.refusal)}); the call will not run`);
  }
  out(`${decision === 'approve' ? 'Approved' : 'Denied'} hold ${holdId}; its status is now ${text(answer.status)}.`);
  return APPROVE_EXIT.ok;
}
