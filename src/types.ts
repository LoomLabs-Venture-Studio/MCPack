import type { Server as HttpServer } from 'node:http';
import type { Readable, Writable } from 'node:stream';
import type { Principal, RoleMapping } from './contracts.js';
import type { CallerStatusCheck } from './approvals/caller-status.js';
import type { ProofVerifier } from './approvals/dead-letter.js';
import type { ApprovalQueue } from './approvals/queue.js';
import type { IdentityConfig, StaticPrincipalConfig } from './identity/config.js';
import type { DeploymentKeysConfig, KeyProvider } from './keys/provider.js';
import type { HoldEventSubscriber } from './events/delivery.js';
import type { RoleMappingRule } from './identity/role-mapping.js';
import type { Rulebook } from './rulebook/types.js';
import type { RiskEngine } from './engine/risk-engine.js';
import type { Digest } from './crypto/digest.js';
import type { MCPackMetrics } from './metrics.js';
import type { EvidenceSink } from './evidence/sink.js';

// ─── Public Types ───────────────────────────────────────────────────────────

/**
 * EmbeddingProvider — semantic-search hook (v1.1).
 *
 * Batch-in / parallel-array-out contract:
 *   input.length === output.length, and output[i] is the vector for input[i].
 * All vectors in a single call MUST have the same dimensionality.
 * Order is contractual: input order maps directly to output order.
 *
 * Core ships no implementation. See the sibling adapter package for a local
 * MiniLM implementation, or implement against this signature for hosted providers.
 *
 * @since v1.1
 */
export type EmbeddingProvider = (texts: string[]) => Promise<number[][]>;

/**
 * Enforce mode and the separate-OS-user check's configuration (docs/contracts.md §13.4; ADR-001 §4.8). Given: MCPack
 * enforces, and refuses to start when a check fails; it never falls back to watch mode. Not given: watch mode.
 *
 * @since v2.0 (Phase 21)
 */
export interface EnforceConfig {
  /** How the gate is started: a root-controlled chain fixes the working directory, environment and command line before Node runs; the gate compares what it sees with these fields. */
  readonly launcher: {
    /** The launcher: absolute, root-owned; replaces the environment and execs Node (§1.3). A sudo or doas grant names it; a service file starts it. */
    readonly wrapper: string;
    /** The root-owned unit file or property list that starts the launcher, when a system service manager does. */
    readonly serviceFile?: string;
    /** The working directory the launcher sets. */
    readonly cwd: string;
    /** `[process.execPath, ...process.execArgv, ...process.argv.slice(1)]`, element by element. */
    readonly command: readonly string[];
    /** Every environment variable the launcher sets, and no other, with its exact value; `PATH` and `HOME` required. */
    readonly env: Readonly<Record<string, string>>;
  };
  /** More paths the gate's user must own with no group or other access (configuration files, a relay's). At most 64. */
  readonly paths?: readonly string[];
  /**
   * Proxy mode, and required there: the root-owned code the upstreams run (§1.3, §1.4). A directory is walked as a code
   * tree. A file names a program: a Node entry point, a native executable or a Node runtime other than the gate's; naming
   * a native executable or another Node here is what lets the upstream run it, and the file's directory is walked too. 1–64.
   */
  readonly upstreamCode?: readonly string[];
  /**
   * Proxy mode: programs the operator vouches for, at most one entry per upstream and 64 in all (an interpreter such
   * as Perl or Python, or any program that isn't this machine's own native executable). For an upstream named here the
   * `upstream` check skips its refused list, its identification of the program's form and Node's option allow-list,
   * and reports `declared`, not `pass`; the rest still applies (an absolute `command` that is a regular file, the
   * `env` rule, the working directory, each argument's path root's or the gate user's, `upstreamCode` given). MCPack
   * doesn't learn the program's search path or loader variables: the protection is only as good as `code`.
   */
  readonly declaredPrograms?: readonly {
    /** The `id` of a `config.upstreams` entry; another value refuses startup. */
    readonly upstream: string;
    /** Absolute; it must lead, through its links, to the same file as that upstream's `command`, else `upstream` fails. */
    readonly program: string;
    /** 1–16 absolute paths the program loads code from (the script, its module folders, the runtime's own library folders), each judged as an `upstreamCode` entry is. */
    readonly code: readonly string[];
  }[];
  /** What the check can't see, in the operator's words; every statement `true` (docs/enforce-mode.md says what each commits to). */
  readonly declaration: {
    /** No agent with a shell, nor code an agent controls, runs as the gate's user. */
    readonly noAgentRunsAsGateUser: true;
    /** No account an agent runs as can become the gate's user or root: no grant beyond the launcher with no arguments, no administrator or container-runtime group, and on WSL no Windows account an agent uses. */
    readonly agentCannotBecomeGateUser: true;
    /** The gate is started only through `launcher`. */
    readonly startedOnlyThroughLauncher: true;
    /** No tool the gate serves lets an agent read or change the gate's files, or run code, as the gate's user (a proxy upstream and a build-mode handler run as that user). */
    readonly toolsCannotActAsGateUser: true;
    /** Approvals come from another device, or an account no agent uses. */
    readonly approvalsFromElsewhere: true;
    /** No key or credential this gate uses can be read from a disk of this machine, or from an image, a snapshot or a backup of one: not in plain text (a plain file on an encrypted disk counts), and not encrypted beside what decrypts it. That includes the source of a file in memory, what a KeyProvider or your own code reads, and a tool server's own copy of its credential on this machine. */
    readonly noSecretReadableFromDisk: true;
    /**
     * Required when MCPack starts a tool server itself (a stdio upstream): you trust every such server like MCPack
     * itself. It runs as the gate's user: it could read every key and credential, approve calls and change the record.
     * If you don't, give the server's HTTPS address instead, or run it as its own user.
     */
    readonly stdioServersTrustedAsGate?: true;
    /** WSL only, and required there: every Windows account that can start processes in this distribution is trusted. */
    readonly windowsSideTrusted?: true;
  };
}

/**
 * Configuration for MCPack wrap mode.
 */
export interface MCPackConfig {
  roles?: RoleConfig;
  /**
   * Let every caller see every tool, with no roles. In enforce mode an omitted
   * or empty `roles` is refused at startup unless this is `true`, and `true`
   * together with roles is refused as ambiguous.
   *
   * @since v2.0 (Phase 17)
   */
  allowAll?: boolean;
  defaultRole?: string;
  /**
   * Enforce mode and the separate-OS-user check's configuration (docs/contracts.md §13.4; ADR-001 §4.8). Given:
   * MCPack enforces, and refuses to start when a check fails; it never falls back to watch mode. Not given: watch
   * mode. `config.mode` is gone (Phase 21): naming it is a startup error.
   *
   * @since v2.0 (Phase 21)
   */
  enforce?: EnforceConfig;
  /**
   * Caller identity: trusted issuers, the token verifier and each endpoint's
   * audience for HTTP, and the static principal for stdio. Without it, stdio
   * serving uses `defaultRole` (or, with `allowAll: true`, a built-in local
   * principal) and HTTP serving is refused.
   *
   * @since v2.0 (Phase 17)
   */
  identity?: IdentityConfig;
  /**
   * Verified principal → role: configured rules (the first match wins) or a
   * function. A caller no rule places gets no tools. Refused with `allowAll`.
   *
   * @since v2.0 (Phase 17)
   */
  roleMapping?: readonly RoleMappingRule[] | RoleMapping;
  /**
   * stdio serving: the per-message byte limit (default 4 MiB) and the
   * implicit per-connection session (on unless `implicitSession: false`).
   *
   * @since v2.0 (Phase 17)
   */
  stdio?: { maxMessageBytes?: number; implicitSession?: boolean };
  /**
   * The deployment keys (request, requestState, content, webhook, principal):
   * written as config fields, or a `KeyProvider` such as
   * `fileKeyProvider(...)`. They are loaded once, during the async startup
   * step, before anything is served; a provider that throws or does not
   * resolve within 10 s refuses startup, and so do keys without `principal`,
   * which keys the pseudonyms in evidence (19-05). Optional until a rulebook
   * is configured.
   *
   * @since v2.0 (Phase 18)
   */
  keys?: DeploymentKeysConfig | KeyProvider;
  /**
   * Per tool: what needs a plan, what is held, who approves and what limits
   * apply (`18-RULEBOOK-DRAFT.md`). Validated at startup against the tools and
   * roles; a refusal names the path. In watch and enforce mode every tool needs
   * an entry (`{ needsPlan: false }` for a harmless one) and `keys` must be set.
   * Since Phase 19, an inline rulebook is refused in both modes: it goes in the
   * manifest (`manifest`), so only a reviewed rulebook runs.
   *
   * @since v2.0 (Phase 18)
   */
  rulebook?: Rulebook;
  /**
   * A pluggable risk engine, consulted after the hard rules and plan checks
   * (ADR-004 decision 3). Core fails closed when it throws or times out, and
   * a `critical` rule never maps to allow. Default: the rule-only reference
   * engine over `rulebook`.
   *
   * @since v2.0 (Phase 18)
   */
  riskEngine?: RiskEngine;
  /**
   * The caller-status hook (ADR-004 `CallerStatusCheck`): asked before an
   * approved hold runs, with the caller's principal as verified when the call
   * was held, the tool and the caller's role. `false` refuses the run for good
   * (`caller_inactive`); a throw or no answer within 5 s refuses that decision
   * (`caller_check_unavailable`) and leaves the hold pending. Without it, a
   * held call runs on approval without asking.
   *
   * @since v2.0 (Phase 18)
   */
  callerStatus?: CallerStatusCheck;
  /**
   * A `ProofVerifier` per tool: confirms an operator's proof that a dead
   * letter's run had no effect upstream. Each named tool must have a rulebook
   * entry with `deadLetter`. Without one for a tool, settling its dead letters
   * as not done is an override (the tool's override role, with a reason). So
   * it is, in proxy mode, for a dead letter made for another tool server,
   * address or credential than this start's: its verifier isn't asked. MCPack can't see a change behind an own tool,
   * a wrapped server, or the same address and credential. Then the verifier is asked, may look at the new account,
   * find nothing and confirm wrongly: check the old account yourself.
   *
   * @since v2.0 (Phase 18)
   */
  proofVerifiers?: Readonly<Record<string, ProofVerifier>>;
  /**
   * The developer approver (local development only): a static approver
   * principal whose bearer token is read from `tokenFile` when the approver
   * listener starts. Accepted only by the approver listener, which is always
   * local (a Unix socket, or opt-in loopback TCP); refused at startup for a
   * deployment that serves HTTP (`identity.resources.mcp` set). Its approvals
   * are recorded with `approverKind: 'static'`. Any process running as the
   * same OS user can read the token file.
   *
   * Inert in 2.0: it approves nothing. With it set, enforce mode refuses to
   * start (the `developer_approver` check fails), and a watch copy makes no
   * holds, so it has nothing to approve. Kept for 2.1's same-user work.
   *
   * @since v2.0 (Phase 18)
   */
  developerApprover?: DeveloperApproverConfig;
  /**
   * Hold-event delivery (ADR-004 decision 11): signed webhooks and in-process
   * `HoldEventSubscriber`s, each scoped to a tenant and the approver or
   * dead-letter roles whose holds it hears about. One delivery duty sends
   * each subscriber the events in its scope, in order, at least once; it
   * starts once the keys load and stops with `handle.destroy()`. Events are
   * notifications only: deciding still takes the approver API. Needs `keys`
   * (webhooks are signed with the `webhook` key).
   *
   * @since v2.0 (Phase 18)
   */
  holdEvents?: HoldEventsConfig;
  /**
   * How a held call is shown to the caller. `'none'` (the default): every
   * client gets the `HeldResult` with its `hold_id`, and checks back by
   * calling the tool again with only `hold_id`. `'mrtr'`: a client on
   * protocol 2026-07-28 that declares form elicitation gets an in-client form
   * instead (MRTR): a fixed message and one optional `continue` checkbox,
   * checked by default, so one Accept is enough. The client's retry is a
   * check-back. Its answer never approves anything; only an approver does.
   * 2025-era clients, and clients without form elicitation, always get the
   * `HeldResult`.
   *
   * @since v2.0 (Phase 18)
   */
  holdPrompt?: 'none' | 'mrtr';
  index?: IndexConfig;
  session?: SessionConfig;
  /**
   * Optional semantic-search configuration (v1.1).
   *
   * When omitted, the search code path is byte-identical to v1.0 keyword-only
   * behavior (per DEC-v11-02 / DEC-BOARD-04). When provided, Phases 7–8 use
   * `provider` to embed tools and queries; default weights (semantic 0.7,
   * keyword 0.3 — per DEC-v11-12) are applied in Phase 8.
   *
   * @since v1.1
   */
  embeddings?: {
    provider: EmbeddingProvider;
    weights?: {
      semanticWeight: number;
      keywordWeight: number;
    };
  };
  /**
   * The deployment manifest (`docs/manifest.md`): the file that holds the
   * rulebook, the deployment ID and generation, the evidence profile, the
   * code-hook versions and a pin for every served tool, and its expected hash.
   * The gate refuses to start on any other bytes, on a served tool that
   * differs from its pin, or on a code hook without a version. Required in
   * enforce mode with a rulebook or a risk engine.
   *
   * @since v2.0 (Phase 19)
   */
  manifest?: ManifestConfig;
  /**
   * The durable journal (`docs/journal.md`; 19-FORMAT-DRAFT §1, §6.1): where
   * quotas, holds, approvals and evidence are kept, so they survive restarts
   * and are shared by every copy of the deployment on one machine. Required in
   * enforce mode with a rulebook or a risk engine (board Q1 (b)); a roles-only
   * deployment may opt in. Needs `keys` and `manifest`. Not on native Windows
   * (run the server inside WSL).
   *
   * @since v2.0 (Phase 19)
   */
  journal?: JournalConfig;
  /**
   * Where evidence goes, and how much the journal keeps for a sink that is
   * down (19-FORMAT-DRAFT §6.1; D9). Needs `journal`. Without it, a
   * deployment with a journal sends its evidence to
   * `fileEvidenceSink({ dir: '<journal.dir>/evidence' })` with the defaults.
   *
   * @since v2.0 (Phase 19)
   */
  evidence?: EvidenceConfig;
}

/**
 * Where evidence goes (19-FORMAT-DRAFT §6.1). Every record is written to the
 * journal first; the drain sends it to the sink and records what the sink
 * acknowledged. The evidence the sink hasn't acknowledged is the **buffer**.
 * When it comes within 1 MiB of `bufferLimitBytes`, when the journal's
 * filesystem has under 64 MiB free, or when the journal has failed, enforce
 * mode refuses gated calls with the generic refusal (D9); refusals are still
 * recorded. Those reserves aren't configurable.
 *
 * @since v2.0 (Phase 19)
 */
export interface EvidenceConfig {
  /** Where evidence goes. Default: `fileEvidenceSink({ dir: '<journal.dir>/evidence' })`. */
  sink?: EvidenceSink;
  /** The D9 buffer: evidence bytes in the journal the sink hasn't acknowledged. Default 268,435,456 (256 MiB); 16 MiB–64 GiB. */
  bufferLimitBytes?: number;
  /** How often the drain appends a checkpoint after acknowledged evidence. Default 5,000 ms; 1,000–600,000. */
  checkpointIntervalMs?: number;
  /** A sink write or checkpoint call taking longer than this counts as a failure and is retried. Default 10,000 ms; 100–600,000. */
  sinkTimeoutMs?: number;
  /**
   * The one-time confirmation that checkpoints are being enabled for an
   * existing journal (19-13): the journal's last seq, as the startup refusal
   * prints it. A sink's checkpoint store that is empty while the journal has
   * records refuses startup without it (the store was reset, or names another
   * deployment). Bound to that seq, so a value left here confirms nothing
   * later; remove it once the gate has started. See docs/evidence.md.
   */
  enableCheckpointsAtSeq?: number;
}

/**
 * The journal's configuration (19-FORMAT-DRAFT §6.1). The rest (the reserved
 * space, duty timings, compaction triggers, the 5 s clock tolerance) isn't
 * configurable.
 *
 * @since v2.0 (Phase 19)
 */
export interface JournalConfig {
  /**
   * Absolute path of the journal directory (§1). Created with mode 0700 when
   * missing; an existing one must belong to the gate's user with mode 0700.
   * On a local filesystem: network and virtual filesystems, tmpfs and ramfs
   * are refused. Required in enforce mode with a rulebook or a risk engine
   * (board Q1 (b)).
   */
  dir: string;
  /**
   * How long a gated call may wait for its records to reach the disk (lock
   * wait, write and `fsync`) before the generic refusal (D9). Default 2,000
   * ms; 100–60,000.
   */
  durableWaitTimeoutMs?: number;
  /** Startup warning when 1 ms + 2 × the measured fsync p99 exceeds this. Default 25 ms; 1–10,000. */
  fsyncBudgetCeilingMs?: number;
  /** The startup fsync probe (at most 64 samples or 500 ms). Default `'startup'`; `'off'` also turns off the warning. */
  fsyncProbe?: 'startup' | 'off';
}

/**
 * Where the deployment manifest is and what it must hash to (19-FORMAT-DRAFT
 * §5, §6.1).
 *
 * @since v2.0 (Phase 19)
 */
export interface ManifestConfig {
  /** Absolute path of the manifest file. */
  file: string;
  /** Its expected hash, as `mcpack manifest hash` prints it: `sha384:` and 96 lowercase hex digits. */
  hash: Digest;
}

/**
 * The developer approver (ADR-004 decision 10; D-18-21).
 *
 * - `principal`: the static approver's identity. Its `role` is the approver
 *   role it decides with and must be one of `roles`; its `tenant` must be the
 *   callers' for it to see their holds.
 * - `tokenFile`: a file holding one bearer token of 43 to 512 base64url
 *   characters (256 bits or more); a regular file, not a symlink, owned by
 *   the process user, mode 600 or stricter.
 *
 * @since v2.0 (Phase 18)
 */
export interface DeveloperApproverConfig {
  principal: StaticPrincipalConfig;
  tokenFile: string;
}

/**
 * Who hears about holds (ADR-004 decision 11). At least one webhook or
 * subscriber; names are unique across both (a name keys the subscriber's
 * stored delivery position).
 *
 * - `webhooks`: each delivery is POSTed as JSON and signed with the
 *   deployment's `webhook` key (HMAC-SHA-256 of `<timestamp>.<body>`), so a
 *   receiver can reject forgeries and replays with `verifyHoldWebhook`.
 * - `subscribers`: in-process `HoldEventSubscriber`s, called directly.
 *
 * @since v2.0 (Phase 18)
 */
export interface HoldEventsConfig {
  webhooks?: readonly HoldEventWebhookConfig[];
  subscribers?: readonly HoldEventSubscriber[];
}

/**
 * One signed hold-event webhook.
 *
 * - `url`: `https:`, or `http:` to a loopback host only. Never repeated in a
 *   refusal, a name or a metric: it may carry credentials.
 * - `scope`: the canonical tenant, and the approver or dead-letter roles
 *   (each one of `roles`) whose holds it hears about.
 * - `name`: at most 128 characters; default `webhook <origin>` (the URL's
 *   scheme, host and port only), so two webhooks to one origin need names.
 *
 * @since v2.0 (Phase 18)
 */
export interface HoldEventWebhookConfig {
  url: string | URL;
  scope: { tenant: string; roles: readonly string[] };
  name?: string;
}

/**
 * Configuration for MCPack build mode.
 * Extends MCPackConfig with server identity and tool definitions.
 */
export interface MCPackServerConfig extends MCPackConfig {
  name: string;
  version: string;
  tools: MCPackToolDefinition[];
}

/**
 * One upstream MCP server for proxy mode (D-18-09; ADR-002 §2): MCPack
 * starts it as a child process and speaks MCP with it over its stdin and
 * stdout.
 *
 * - `id`: names the upstream in evidence records and refusals, and stands in
 *   front of each of its tools' names: `<id>.<name>`. A lowercase
 *   letter, then up to 63 lowercase letters, digits, `-` or `_`.
 * - `transport`: `'stdio'`. A server reached by URL is an
 *   {@link HttpUpstreamConfig}.
 * - `command` and `args`: run without a shell (`shell: false`), so nothing
 *   in them is expanded or interpreted. `command` is looked up on `PATH`, or
 *   is a path. On Windows, point it at an executable (`node.exe` and a
 *   script, not an `npx` or other `.cmd` shim).
 * - `env`: the names of variables to copy from MCPack's own environment
 *   (D-18-30). The upstream gets `PATH` plus exactly these, and nothing else
 *   is inherited: not `HOME`, `USER`, `SHELL`, `TERM` or `LOGNAME`, unless
 *   listed. Names match `[A-Z_][A-Z0-9_]*`; a listed name that isn't set is
 *   skipped. Name variables here, never values: a refusal never repeats an
 *   entry.
 * - `cwd`: the upstream's working directory; default MCPack's own.
 * - `secretFiles` (Phase 21): variables whose values MCPack reads from files
 *   it checks, given to the upstream only (below).
 *
 * The upstream's stderr is MCPack's stderr (inherited), so its logs appear
 * wherever MCPack's do; its stdout carries only MCP.
 *
 * @since v2.0 (Phase 18)
 */
export interface UpstreamConfig {
  id: string;
  transport: 'stdio';
  command: string;
  args?: readonly string[];
  env?: readonly string[];
  cwd?: string;
  /**
   * Variables the upstream receives whose values MCPack reads from files (docs/proxy.md): name → absolute path. Each
   * file is read once, at startup, after the separate-OS-user check and before the upstream starts, with the key file's
   * checks: not a symbolic link, opened with O_NOFOLLOW, its descriptor a regular file owned by this user with no group
   * or other access; at most 4,096 bytes of UTF-8 without NUL; one trailing "\n" or "\r\n" removed, any other line break
   * refused. The value goes into the upstream's environment only, never MCPack's own. At most 16; names as `env`'s,
   * in neither `env` nor docs/enforce-mode.md's launch-sensitive list (`PATH` and `HOME` among them), in every mode.
   *
   * @since v2.0 (Phase 21)
   */
  readonly secretFiles?: Readonly<Record<string, string>>;
}

/** One remote MCP server for proxy mode, reached over HTTPS (docs/proxy.md). @since v2.0 (Phase 21) */
export interface HttpUpstreamConfig {
  /** As a stdio upstream's: names it in evidence records, pins and refusals. */
  readonly id: string;
  readonly transport: 'http';
  /** The server's MCP endpoint. https only, on this machine too. No user name, password or fragment. Not private: never put a credential in it. */
  readonly url: string;
  /** Request headers that aren't secret, such as an organisation ID: name → value. At most 16. Never put a credential here. */
  readonly headers?: Readonly<Record<string, string>>;
  /**
   * Request headers that are secret: name → the file MCPack reads the value from, and an optional scheme.
   * `{ Authorization: { scheme: 'Bearer', file: '/…/token' } }` sends `Authorization: Bearer <the file's content>`.
   * An `Authorization` file that starts with a scheme itself is refused.
   * Each file is read once at startup with the key file's checks. A reply that repeats a value is withheld. At most 8. POSIX only.
   */
  readonly secretHeaders?: Readonly<Record<string, { readonly file: string; readonly scheme?: string }>>;
  /** Absolute path of a PEM file with 1 to 16 CA certificates. When given, only these are trusted for this server. Default: the public CAs built into Node. */
  readonly caFile?: string;
  /** The longest silence while waiting for an answer, in ms: 1,000 to 3,600,000. Default 300,000 (5 minutes). */
  readonly idleTimeoutMs?: number;
}

/**
 * Configuration for proxy mode (`createMCPackProxy`): the shared settings plus
 * `upstreams`, 1 to 64 tool servers, each with an `id` of its own. Beside them
 * the gate can serve tools you write yourself (docs/proxy.md, "Several tool
 * servers, and your own tools").
 *
 * @since v2.0 (Phase 18)
 */
export interface MCPackProxyConfig extends MCPackConfig {
  upstreams: readonly (UpstreamConfig | HttpUpstreamConfig)[];
  /**
   * What the gate calls itself towards its clients. Required, with `version`, when there is more than one tool server or
   * `tools` is given. With one server and nothing else they can be left out: the gate then has that server's own.
   *
   * @since v2.0 (Phase 21)
   */
  name?: string;
  /** Goes with `name`. @since v2.0 (Phase 21) */
  version?: string;
  /**
   * Your own tools, as `createMCPackServer` takes them, at least one when given. Every rule of build mode holds for them.
   * Their names have no dot: one that has is refused, since `<id>.<name>` is a server's tool. A manifest pins them under
   * `local`.
   *
   * @since v2.0 (Phase 21)
   */
  tools?: readonly MCPackToolDefinition[];
}

/**
 * What the handler of a tool of your own (build mode, and `tools` in proxy
 * mode) receives besides its arguments, frozen: the
 * caller's verified (or static) principal and its role, the tool's name, the
 * request's abort signal and, on operations MCPack named, the idempotency
 * key. Never a token, never a transport session ID (D-17-19, R-1).
 *
 * **A held call run on approval** (ADR-003 §5.4) has no caller connection and
 * no caller token: `principal` and `role` are the caller's as verified when
 * the call was held, `trigger` is `'approval'`, and `holdId`, `executionId`,
 * `attempt` and `decisionId` name the run; `idempotencyKey` is the hold's own
 * key, the same on every run of the hold. Such a handler can't reach the
 * client (no progress, sampling or elicitation) and gets no `_meta` of the
 * original request. Nothing in a caller's request can set any of these.
 *
 * @since v2.0 (Phase 17); v1.1's `sessionId` is removed
 */
export interface MCPackHandlerContext {
  readonly toolName: string;
  readonly principal: Principal;
  readonly role: string | undefined;
  readonly signal: AbortSignal;
  /**
   * Present only on an operation MCPack named (its own runs and retries, never
   * a call as the agent sent it), and the same on every attempt of that
   * operation, so a tool whose upstream accepts an idempotency key can pass
   * it on and have a re-run deduplicated (ADR-003 §5.4, D-18-44). Nothing in
   * the caller's request can set it. Wrap mode sends it to the wrapped server
   * as `_meta['mcpack/idempotency-key']` instead.
   *
   * @since v2.0 (Phase 18)
   */
  readonly idempotencyKey?: string;
  /**
   * `'approval'` on a held call that MCPack runs because a person approved it
   * (ADR-003 §5.4); absent on a call as the agent sent it.
   *
   * @since v2.0 (Phase 18)
   */
  readonly trigger?: 'approval';
  /**
   * On a run on approval: the hold's ID, as the agent's `HeldResult` named it.
   *
   * @since v2.0 (Phase 18)
   */
  readonly holdId?: string;
  /**
   * On a run on approval: this run's execution ID; wrap mode sends it as
   * `_meta['mcpack/execution-id']`.
   *
   * @since v2.0 (Phase 18)
   */
  readonly executionId?: string;
  /**
   * On a run on approval: 1 for the first run of the hold, more for a run an
   * operator started again (ADR-003 §5.10).
   *
   * @since v2.0 (Phase 18)
   */
  readonly attempt?: number;
  /**
   * On a run on approval: the ID of the decision that started it, as its
   * evidence records name it.
   *
   * @since v2.0 (Phase 18)
   */
  readonly decisionId?: string;
  /**
   * The caller's `_meta` keys this call passes on (docs/contracts.md §4.5): in enforce mode the valid trace keys and
   * the tool's allow-list; in watch mode every key the gate doesn't always strip. A deep, frozen copy; absent when
   * there are none, and on a run on approval.
   *
   * @since v2.0 (Phase 21)
   */
  readonly meta?: Readonly<Record<string, unknown>>;
  /**
   * Present on a live call whose caller asked for progress: tells the caller (docs/contracts.md §4.5). A value that
   * isn't finite, is negative or doesn't increase is dropped, as is a call past the relay's limits, and any call once
   * the request has settled or aborted. Never throws.
   *
   * @since v2.0 (Phase 21)
   */
  readonly reportProgress?: (progress: number, total?: number) => void;
}

/**
 * A build-mode tool: its definition plus the handler that runs it. The
 * handler receives a copy of the call's arguments and the context; its
 * return value becomes the result (a string as text, an object with a
 * `content` array as is, anything else as JSON text). A throw becomes
 * `Tool "<name>" failed: <message>`.
 *
 * @since v2.0 (Phase 17): a structural ToolDefinition, no longer the SDK 1.x `Tool`
 */
export type MCPackToolDefinition = ToolDefinition & {
  handler(args: Record<string, unknown>, ctx: MCPackHandlerContext): unknown;
};

/**
 * Role configuration: role names mapped to role entries.
 *
 * A role entry is `{ inherits, tools }` (v2), `'*'` (every tool: in proxy mode
 * those of every tool server and your own, so it grows with each you add), or a v1
 * list that mixes tool names and the names of roles it inherits. A v1 list is
 * converted to `{ inherits, tools }` at startup, with a deprecation warning.
 *
 * In proxy mode a tool name in an entry may be `'<id>.*'`: every tool that the
 * tool server `<id>` listed at startup.
 */
export type RoleConfig = Record<string, RoleEntry>;

/**
 * One role's definition: a v2 entry, `'*'` for every tool, or a v1 list.
 *
 * @since v2.0 (Phase 17)
 */
export type RoleEntry = readonly string[] | '*' | RoleEntryV2;

/**
 * A v2 role entry. Inheritance and tools are kept apart, so a tool named
 * like a role never grants that role.
 *
 * - `inherits`: names of roles whose tools this role also gets.
 * - `tools`: tool names, or `'*'` for every tool. In proxy mode a name may be
 *   `'<id>.*'`, every tool of the tool server `<id>`.
 *
 * @since v2.0 (Phase 17)
 */
export interface RoleEntryV2 {
  readonly inherits?: readonly string[];
  readonly tools: readonly string[] | '*';
}

/**
 * Index configuration.
 */
export interface IndexConfig {
  maxResults?: number;
}

/**
 * Session configuration.
 */
export interface SessionConfig {
  ttl?: number;
}

/**
 * Response shape returned by the search_tools tool.
 *
 * - `session_handle` (v2): the `ses_` handle in use, present only when the
 *   caller opted into `{loaded: true}` elision (a `session_handle` argument
 *   or the stdio implicit session).
 *
 * Breaking type change in v2.0: v1.1's `session_id` is gone; sessions are
 * `ses_` handles.
 */
export interface SearchToolResponse {
  tools: SearchResult[];
  total_available: number;
  showing: number;
  /** @since v2.0 (Phase 17) */
  session_handle?: string;
}

/**
 * A single search result entry. Its fields depend on the detail level:
 *
 * - `names`: `{ name }`
 * - `descriptions`: `{ name, description }`
 * - `full` (default): `{ name, loaded: false, schema }`, or `{ name, loaded: true }`
 *   when the schema was already delivered under the caller's session handle
 *
 * Breaking type change in v2.0: `loaded` is optional and `description` is new.
 */
export interface SearchResult {
  name: string;
  description?: string;
  loaded?: boolean;
  schema?: object;
}

/**
 * Result of calling a tool handler.
 */
export interface ToolCallResult {
  content: Array<{ type: string; text: string }>;
  isError?: boolean;
}

/**
 * Control handle for lifecycle management: the `handle` of what mcpack() and
 * createMCPackServer() return.
 */
export interface MCPackHandle {
  /**
   * Stop this copy, in a fixed order within one bound (docs/contracts.md
   * §15.1). Await it before the process exits.
   *
   * - **At once:** every new tool call, `search_tools` and `declare_intent`
   *   included, gets the generic refusal (rule `gate.closing`, recorded when
   *   evidence is on); `approvals.decide` and `approvals.act` answer
   *   `journal_unavailable`; the approver listener stops listening and
   *   answers what it has begun; hold-event delivery and the timers stop; with a journal, the listener, events,
   *   sweep and compaction duties start stopping.
   * - **Then, in order:** runs on approval and dispatched calls are awaited
   *   until ⌊D/2⌋; with a journal, queued records are flushed and the final
   *   drain sends the evidence up to the journal's head until ⌊7D/8⌋ (when
   *   this copy holds the drain duty and a sink is configured); at most one
   *   checkpoint append, then the drain duty is released and the sink closed,
   *   until D; the duty stops are awaited until D (a compaction already
   *   running to its end); then the journal and the backend close together,
   *   each within its own bound; then, until D and for at most 5 s, the
   *   answers already made leave the process.
   *
   * D is `options.timeoutMs`: a whole number of milliseconds from 0 to
   * 600,000, 5,000 by default; 0 means no final drain and no waiting for runs.
   * An invalid value logs `MCPack: destroy() was given an invalid timeoutMs;
   * it used 5000 ms.` and uses 5,000. Every call returns the first call's
   * promise (later options are ignored). It never rejects: a step that fails
   * is logged and the next one runs. `metrics()` stays readable afterwards.
   *
   * @since v1.0; returns a promise and takes `options` since v2.0 (Phase 20)
   */
  destroy(options?: { readonly timeoutMs?: number }): Promise<void>;
  stats(): { sessions: number; tools: number };
  /**
   * Operator-only analytics snapshot (Phase 9 — REQ-v11-analytics-api).
   *
   * Architectural boundary (REQ-v11-analytics-rbac-integrity): this method is
   * callable only from host-process Node.js code that holds a reference to the
   * handle. There is no MCP wire surface exposing analytics — `getAnalytics`
   * is never wire-protocol exposed, never appears in `tools/list`, never
   * reachable via JSON-RPC. An agent calling `tools/call` with name
   * `getAnalytics` receives the standard `"Unknown tool: getAnalytics"` error.
   *
   * - No `options` (or `options.role` undefined): operator-unscoped — full event
   *   data including tool names from all roles' denials. Use this for diagnostic
   *   sweeps ("which tools is role X being denied?").
   * - `options.role` provided: role-scoped — events EXCLUDED if they involve a
   *   tool outside that role's allowed set (no string redaction; entire events
   *   are dropped per DEC-v11-09-02). Filter uses CURRENT role-config state,
   *   not historical: a denial recorded BEFORE the role gained tool Y will
   *   still be filtered out if Y is currently in the role's allowed set
   *   (DEC-v11-09-02 edge case 5).
   *
   * @since v1.1 (Phase 9)
   */
  getAnalytics(options?: AnalyticsOptions): AnalyticsSnapshot;
  /**
   * The in-process approval contract (ADR-004 `ApprovalQueue`, decision 6):
   * list, read and decide holds, and list, read and act on dead letters, as a
   * verified approver or operator. Like `getAnalytics`, it is reachable only
   * from host-process code holding the handle, never over MCP; the approver
   * API (`createApproverListener`) is a thin HTTP adapter over it.
   *
   * @since v2.0 (Phase 18)
   */
  readonly approvals: ApprovalQueue;
  /**
   * One frozen snapshot of this copy's operating numbers (board Q9 (a);
   * 19-FORMAT-DRAFT §8): decisions, plans, holds, the clock, the journal,
   * record sizes and hold-event delivery. Counts and timings only: no
   * tokens, request contents, arguments, identities, pseudonyms or hold IDs.
   * Sections are `null` when their feature isn't configured; `upstreams` is
   * `{}` without a tool server. Like `getAnalytics`, reachable only from
   * host-process code holding the handle.
   *
   * @since v2.0 (Phase 19)
   */
  metrics(): MCPackMetrics;
}

/**
 * What createMCPackServer() and mcpack() return: the lifecycle handle and the
 * ways to serve. There is no single SDK server any more; each stdio
 * connection and each HTTP request gets its own, built from the same engine.
 *
 * - `serveStdio(opts?)`: serve one stdio connection (default: the process's
 *   stdin and stdout) as the static principal.
 * - `createHttpListener(opts?)`: an HTTP listener whose callers present
 *   verified bearer tokens; created, not listening.
 * - `createApproverListener(opts?)`: the approver API's own listener (v2.0,
 *   Phase 18), listening once it resolves.
 *
 * @since v2.0 (Phase 17); v1.1's `server` is removed
 */
export interface MCPackServer {
  readonly handle: MCPackHandle;
  serveStdio(opts?: StdioServeOptions): Promise<{ close(): Promise<void> }>;
  createHttpListener(opts?: HttpListenerOptions): Promise<MCPackHttpListener>;
  /**
   * Start the approver API (ADR-004 decision 10): a Unix socket by default,
   * or loopback TCP; POSIX only. Approvers present bearer tokens for
   * `identity.resources.approver`, verified by `identity.verifier`, or the
   * developer approver's token. Refused without either.
   *
   * With a journal (Phase 19; D-19-22) the listener is a single duty across
   * the deployment's copies: it resolves at once in every copy, and only one
   * copy listens at a time (`active`); the others stand by and take over. One
   * listener per copy.
   *
   * @since v2.0 (Phase 18)
   */
  createApproverListener(opts?: ApproverListenerOptions): Promise<MCPackApproverListener>;
}

// ─── Public Analytics Types (Phase 9 — additive) ──────────────────────────

/**
 * A single captured analytics event. Discriminated union by `type`.
 * Kept in memory only, never persisted; a copy's events start empty when it
 * starts (REQ-v11-analytics-storage).
 *
 * Since v2.0 (Phase 19), `call` and `denial` events are read from evidence
 * records: those this copy commits, and those other copies wrote as this copy
 * reads them from the journal, not the journal's history
 * (`src/evidence/analytics-view.ts`). A deployment without evidence (roles
 * only, no journal) takes them at the decision, with the same mapping.
 * Searches and misses are not decisions and have no record.
 *
 * - `search`: a `search_tools` invocation (carries query, role, returned tool names, ts).
 * - `call`: a call that ran: a `completed` record with outcome `allow`, whatever
 *   the tool answered (carries tool, role, ts).
 * - `denial`: a refused call: a `denied` record, whatever refused it. A check-back
 *   on a held call, a malformed `call_tool` and a raw-scan refusal are not denials
 *   (carries tool, role, ts). `tool` is the name as recorded: a name outside the
 *   gate's snapshot, or over 128 bytes, is its keyed hash.
 * - `miss`: a `search_tools` call whose ranked-and-filtered results were empty
 *   (carries query, role, ts). Coexists with a `search` event for the same call.
 *
 * `role` is always a string — empty string `''` represents "undefined role"
 * (the record's role, `?? ''`).
 *
 * @since v1.1 (Phase 9)
 */
export type AnalyticsEvent =
  | { type: 'search'; query: string; role: string; tools: string[]; ts: number }
  | { type: 'call';   tool: string;  role: string; ts: number }
  | { type: 'denial'; tool: string;  role: string; ts: number }
  | { type: 'miss';   query: string; role: string; ts: number };

/**
 * Per-role aggregated summary for a snapshot.
 *
 * - `searchCount`/`callCount`/`denialCount`/`missCount` — number of role-scoped
 *   events of each type (after the privacy filter has been applied).
 * - `topTools` — top-5 tools by call count for this role, name strings only,
 *   descending; empty when zero call events for the role.
 * - `deadTools` — tools the role can SEE but has NEVER called (process-lifetime
 *   aggregate per DEC-v11-09-03). Computed as
 *   `resolveRoleAccess(role, rolesConfig, index).map(e => e.name) ∖ tools-with-≥1-call-event-by-role`.
 *   Search-emitted tools without a `call` event REMAIN in deadTools (Pitfall 5).
 *
 * @since v1.1 (Phase 9)
 */
export interface AnalyticsByRoleSummary {
  searchCount: number;
  callCount: number;
  denialCount: number;
  missCount: number;
  topTools: string[];   // up to 5 tool names, ordered by call count descending
  deadTools: string[];  // tools-visible-to-role minus tools-with-≥1-call-by-role
}

/**
 * Snapshot returned by `MCPackHandle.getAnalytics(options?)`.
 *
 * Operator-unscoped (`options?.role === undefined`): full event data; every
 * recorded event appears in its respective array; `summary.byRole` is computed
 * for every role appearing in any event PLUS every role in `rolesConfig`.
 *
 * Role-scoped (`options.role: string`): only events involving tools that role
 * can see (call/denial via `isToolAllowed`) OR events authored by that role
 * (search/miss via `event.role === options.role`). Out-of-role events are
 * EXCLUDED — entire event dropped, no string redaction (DEC-v11-09-02).
 *
 * @since v1.1 (Phase 9)
 */
export interface AnalyticsSnapshot {
  searches: Array<{ query: string; role: string; tools: string[]; ts: number }>;
  calls:    Array<{ tool: string;  role: string; ts: number }>;
  denials:  Array<{ tool: string;  role: string; ts: number }>;
  misses:   Array<{ query: string; role: string; ts: number }>;
  summary: {
    byRole: Record<string, AnalyticsByRoleSummary>;
  };
}

/**
 * Options accepted by `MCPackHandle.getAnalytics()`.
 *
 * - `role`: when provided, scopes the snapshot to that role's view. Non-string
 *   inputs are coerced to undefined (operator-unscoped) at runtime — no silent
 *   NaN-style failures (WR-02 carry-forward).
 *
 * @since v1.1 (Phase 9)
 */
export interface AnalyticsOptions {
  role?: string;
}

/**
 * Options for `serveStdio`: the streams to serve (default: the process's
 * stdin and stdout). Only an omitted or `undefined` stream means the
 * default; `null` or any other non-stream is refused.
 *
 * @since v2.0 (Phase 17)
 */
export interface StdioServeOptions {
  input?: Readable;
  output?: Writable;
}

/**
 * Options for `createHttpListener`.
 *
 * - `allowedHosts`, `allowedOrigins`: hostnames accepted in `Host` and
 *   `Origin` (default: the `identity.resources.mcp` hostname, plus the
 *   loopback names when it is a loopback host). Write every entry in lower
 *   case: an entry with a capital letter is refused at startup.
 * - `maxBodyBytes`: per-request body limit (default 4 MiB).
 * - `requestTimeoutMs`, `headersTimeoutMs`: default 30,000 and 15,000 ms.
 *
 * @since v2.0 (Phase 17)
 */
export interface HttpListenerOptions {
  allowedHosts?: readonly string[];
  allowedOrigins?: readonly string[];
  maxBodyBytes?: number;
  requestTimeoutMs?: number;
  headersTimeoutMs?: number;
}

/**
 * An HTTP listener for the MCP endpoint at `identity.resources.mcp`, created
 * but not listening: call `server.listen(...)`. Every request needs a verified
 * bearer token; the token never reaches a tool handler.
 *
 * @since v2.0 (Phase 17)
 */
export interface MCPackHttpListener {
  /** The `node:http` server; not yet listening. */
  readonly server: HttpServer;
  /** The same endpoint for an in-process `Request`. */
  fetch(request: Request): Promise<Response>;
  /** The OAuth Protected Resource Metadata URL (RFC 9728) named in the 401 challenge. */
  readonly resourceMetadataUrl: string;
  /** Stop listening, drop open connections and close the endpoint. */
  close(): Promise<void>;
}

/**
 * Options for `createApproverListener`.
 *
 * - `socketPath`: an absolute path for the Unix socket (default
 *   `<os tmpdir>/mcpack-<uid>/approver.sock`; with a journal,
 *   `<journal.dir>/approver/approver.sock`, or
 *   `<os tmpdir>/mcpack-<uid>/<deployment.id>.sock` when that is over 103
 *   bytes: 19-FORMAT-DRAFT §6.4). Its directory is created with mode 0700
 *   when missing; an existing one must be this user's with mode 0700. A
 *   leftover socket there is removed only when a connection to it fails.
 * - `tcp`: listen on loopback TCP instead (`host` 127.0.0.1 by default, `::1`
 *   or `localhost`; `port` 0 by default, any free port). Any other host is
 *   refused: put a TLS-terminating proxy in front of a loopback listener.
 * - `allowedHosts`, `allowedOrigins` (TCP only): hostnames accepted in `Host`
 *   and `Origin` (default: the loopback names). Write every entry in lower
 *   case: an entry with a capital letter is refused at startup.
 * - `maxBodyBytes`: per-request body limit (default 64 KiB).
 * - `requestTimeoutMs`, `headersTimeoutMs`: default 30,000 and 15,000 ms.
 *
 * @since v2.0 (Phase 18)
 */
export interface ApproverListenerOptions {
  socketPath?: string;
  tcp?: { host?: string; port?: number };
  allowedHosts?: readonly string[];
  allowedOrigins?: readonly string[];
  maxBodyBytes?: number;
  requestTimeoutMs?: number;
  headersTimeoutMs?: number;
}

/**
 * The approver API's listener, listening: where, and how to stop it.
 *
 * @since v2.0 (Phase 18)
 */
export interface MCPackApproverListener {
  /** The socket path, or the loopback address and port it is bound to. */
  readonly address: { readonly socketPath: string } | { readonly host: string; readonly port: number };
  /**
   * Whether this copy listens now (19-FORMAT-DRAFT §6.4; D-19-22). With a
   * journal the listener is a single duty across the deployment's copies: the
   * copy that holds it is active, the others stand by and take over within
   * the duty's retry interval (5 s) when it exits, or its liveness timeout
   * (15 s) when it is paused. Without a journal, true until `close()`.
   *
   * @since v2.0 (Phase 19)
   */
  readonly active: boolean;
  /**
   * Resolves once `active` is true. Rejects when the listener closes first, or when `signal` aborts first.
   *
   * - With a journal, `active` means this copy holds the listener duty and its socket is bound; a standby copy may
   *   never get there. Without a journal, the listener is active until closed.
   * - Already active: it resolves at once. A resolved promise stays resolved; a new call after this copy lost the
   *   duty waits again.
   * - `close()` (including through `destroy()`) rejects pending and later calls with
   *   `Error('MCPack: the approver listener closed before this copy listened.')`. An aborted `signal` rejects with
   *   the signal's `reason`.
   * - At the call, the listener's state comes first: a closed listener rejects with the close error, and an active
   *   one resolves, before an already-aborted signal is looked at. After the call, whichever happens first decides.
   *   The abort listener is removed when the promise settles.
   *
   * @since v2.0 (Phase 20)
   */
  whenActive(signal?: AbortSignal): Promise<void>;
  /**
   * Stop listening and drop open connections; the socket file is removed. With a journal, the listener duty is given
   * up. Pending and later `whenActive()` calls reject.
   */
  close(): Promise<void>;
}

// ─── Internal Types ─────────────────────────────────────────────────────────

/**
 * The engine's structural tool type. Both SDK 1.x and SDK 2.x `Tool` objects
 * are assignable to it, so the engine and the index builders import neither
 * SDK while build and wrap mode are ported. Where an SDK API needs its own
 * `Tool` type, one helper converts at that boundary.
 *
 * A type alias, not an interface, so SDK tool objects satisfy its index
 * signature.
 *
 * @since v2.0 (Phase 17)
 */
export type ToolDefinition = {
  readonly name: string;
  readonly title?: string;
  readonly description?: string;
  readonly inputSchema: { readonly type: 'object'; readonly [key: string]: unknown };
  readonly [key: string]: unknown;
};

/**
 * What the gate tells the engine about one `search_tools` call. Nothing here
 * comes from the transport (R-1).
 *
 * - `role`: the caller's role from the role mapping; `undefined` sees no tools
 *   when roles are configured.
 * - `owner`: the principal's quota key; session handles are bound to it.
 * - `implicitHandle`: stdio's per-connection session handle, used when the
 *   caller passes no `session_handle`.
 *
 * @since v2.0 (Phase 17)
 */
export interface SearchContext {
  readonly role: string | undefined;
  readonly owner: string;
  readonly implicitHandle?: string;
}

/**
 * An indexed tool entry used internally for search scoring.
 * NOT exported from the package entry point.
 */
export interface ToolIndexEntry {
  name: string;
  description: string;
  keywords: string[];
  schemaKeywords: string[];
  schema: ToolDefinition;
}
