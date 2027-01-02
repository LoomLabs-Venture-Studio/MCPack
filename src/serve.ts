/**
 * The shared assembly behind build mode (and wrap mode, 17-14): every piece
 * is validated and built once at setup (D-17-05), then served over stdio
 * (MCPack's own transport, D-17-35) or HTTP (MCPack's edge, D-17-04).
 *
 * Every startup refusal throws `MCPack: …` before the engine exists, so before
 * an embedding provider is ever called.
 *
 * @since v2.0 (Phase 17)
 */
import type { Readable, Writable } from 'node:stream';
import { serveStdio as sdkServeStdio } from '@modelcontextprotocol/server/stdio';
import { readOnce, snapshotConfig } from './backend.js';
import type { ToolBackend } from './backend-types.js';
import type { CallContext, GateMode, PlanContext, Principal, ResponseContext } from './contracts.js';
import { PERSISTED_LIMITS } from './contracts.js';
import { MCPackEngine } from './core.js';
import { jsonForDisplay } from './display.js';
import { assertNoReservedArguments, assertNoReservedToolNames, createGate, createWorkCount } from './gate.js';
import type { StrictSchema } from './canonical.js';
import { hasLoneSurrogate } from './canonical.js';
import type { Gate, WorkCount } from './gate.js';
import { snapshotIdentityConfig } from './identity/config.js';
import type { IdentitySnapshot, StaticPrincipalConfig } from './identity/config.js';
import { createIdentityRuntime } from './identity/resolver.js';
import type { IdentityRuntime } from './identity/resolver.js';
import { createRoleMapping } from './identity/role-mapping.js';
import {
  assertStaticAllowed,
  createStaticPrincipal,
  staticConfigFromDefaultRole,
  validateStaticConfig,
} from './identity/static.js';
import { describeValue, expandServerEntries, snapshotRoleConfig } from './roles.js';
import type { CommitResult, StateStore } from './state/store.js';
import { assertStoreAllowed } from './state/test-only.js';
import { CONFIG_MODE_REFUSAL, checkDeclaredUpstreams, givenStatements, modeOf, readEnforceConfig, stdioServers } from './enforce/config.js';
import { runEnforceCheck } from './enforce/check.js';
import { memoryLeakWarning } from './enforce/leaks.js';
import { enforceSeamOf, judgeSocketDirectoryOf, rememberEnforceSeam } from './enforce/socket.js';
import { loadInEnforceStart, readInEnforceStart } from './enforce/storage.js';
import { enforceFailText, enforcePassLine, enforcementOf, watchLine } from './enforce/report.js';
import type { EnforcementReport, TamperAlarm } from './enforce/report.js';
import type { EnforceCheckResult } from './enforce/check.js';
import type { EnforceSnapshot } from './enforce/config.js';
import type { EnforceIo } from './enforce/io.js';
import { principalFromAuthInfo } from './transport/auth-info.js';
import { ANSWER_WAIT_MS, createAnswers } from './transport/answers.js';
import type { Answers } from './transport/answers.js';
import { createHttpEdge, createHttpServer } from './transport/http-edge.js';
import { noopScan } from './transport/ingress.js';
import { configKeyProvider } from './keys/config-provider.js';
import { DEFAULT_KEY_LOAD_TIMEOUT_MS, loadDeploymentKeys } from './keys/provider.js';
import type { DeploymentKeys, DeploymentKeysConfig, KeyProvider, LoadedKeyRing } from './keys/provider.js';
import type { Digest } from './crypto/digest.js';
import { normaliseRulebook, policyHash, rulebookUsesSessions } from './rulebook/validate.js';
import type { NormalisedRulebook } from './rulebook/types.js';
import { assertOwnToolNames, fullNameHint, fullNamesOf, fullToolName, isServerId, serverIdOf } from './upstream-names.js';
import { configFingerprint, upstreamBinding } from './manifest/fingerprint.js';
import type { EvidenceFingerprint, FingerprintOptions, SecretFileInput, ServerValues, UpstreamBinding } from './manifest/fingerprint.js';
import {
  RULEBOOK_BESIDE_MANIFEST,
  UNSEALED_RISK_ENGINE,
  UNSEALED_RULEBOOK,
  checkHookVersions,
  checkToolSurface,
  readManifestConfig,
  sealManifest,
} from './manifest/manifest.js';
import type { LoadedManifest, ManifestHook, ToolSource, HttpRoute, StdioRoute } from './manifest/manifest.js';
import type { RiskEngine } from './engine/risk-engine.js';
import { isBuiltInRuleEngine } from './engine/rule-engine.js';
import { MCPackStdioTransport } from './transport/stdio.js';
import type { MCPackStdioTransportOptions } from './transport/stdio.js';
import type { CallerStatusCheck } from './approvals/caller-status.js';
import type { ApprovalQueue } from './approvals/queue.js';
import type { ProofVerifier } from './approvals/dead-letter.js';
import { deadLetterRolesOf } from './approvals/dead-letter.js';
import { deadLetterRetentionMs } from './holds/hold-store.js';
import { holdFitBytes } from './holds/admit.js';
import type { EndedCounts, LegacyReport } from './holds/legacy.js';
import { APPROVER_SOCKET_UNDER_TMPDIR, currentEnvironment, journalApproverSocketPath, journalSocketPath, POSIX_ONLY_MESSAGE, startApproverListener, startApproverListenerDuty, startWatchApproverListener, WATCH_LISTENER_LINE } from './approver/listener.js';
// Single duties across copies (19-12).
import { createDuties, DUTY_HEARTBEAT_MS, heartbeatFile, nodeHeartbeatIo } from './journal/duties.js';
import type { Duties, DutyHandle, DutyWork, HeartbeatIo } from './journal/duties.js';
import type { CheckpointStore } from './evidence/sink.js';
import { checkScope, createHoldEventDelivery } from './events/delivery.js';
import type { HoldEventDelivery, HoldEventSubscriber } from './events/delivery.js';
import { holdWebhookUrl, webhookSubscriber } from './events/webhook.js';
import { createGateClock, createMemoryStateStore } from './state/memory-store.js';
import type { GateClock } from './state/memory-store.js';
import { isAbsolute, resolve } from 'node:path';
import { checkJournalFilesystem } from './journal/fs-check.js';
import { NATIVE_WINDOWS_REFUSAL, prepareJournalDir } from './journal/dir.js';
import { createFileOps } from './journal/fileops.js';
import type { RawFs } from './journal/fileops.js';
import { HANDOVER_START_REFUSAL, handoverDrainLine, handoverHeld, watchHandover } from './journal/handover.js';
import { firstProcessWarning, openJournalLocks } from './journal/locks.js';
import type { JournalLocksOptions, LockProvider } from './journal/locks.js';
import { lookForNewerFormat } from './journal/recover.js';
import { waitForLock } from './journal/wait.js';
import { DEFAULT_FSYNC_BUDGET_CEILING_MS, probeFsync } from './journal/fsync-probe.js';
import type { FsyncProbeResult } from './journal/fsync-probe.js';
import { commitAtReset, createUnreadableSessions, notWritten, olderSessionKey } from './session/over-time.js';
import type { ResetGuard, UnreadableSessions } from './session/over-time.js';
import { CLOCK_RESET_KEY, createFileStateStore, DEFAULT_DURABLE_WAIT_TIMEOUT_MS, isPendingClockReset, JOURNAL_FILE, lowerGenerationRefusal, SwitchNeededError } from './journal/file-store.js';
import type { ClockResetRequest, FileStateStore, WriterIdentity } from './journal/file-store.js';
import { createCompactionDuty } from './journal/compaction.js';
import type { CompactionDuty } from './journal/compaction.js';
import { readJournalSetting, runStartupSwitch, takePresenceForSwitch } from './journal/switch.js';
import type { SwitchReport } from './journal/switch.js';
import { createMetricsRegistry } from './metrics.js';
import type { MetricsRegistry } from './metrics.js';
import { buildClockEvidence, withRecords, withUpstreamEvidence } from './state/records.js';
import { DEFAULT_EVIDENCE_PROFILE, withEvidenceProfile } from './evidence/profile.js';
import type { EvidenceProfile } from './evidence/profile.js';
// Evidence sinks and D9 (19-09).
import { dirname, join } from 'node:path';
import { readEvidenceConfig } from './evidence/sink.js';
import type { EvidenceSink, ResolvedEvidenceConfig } from './evidence/sink.js';
import { fileEvidenceSink, fileSinkDirectory, fileSinkReopen, fileSinkStartupCheck, onCheckpointDoubt } from './evidence/file-sink.js';
import { EvidenceBuffer, RESERVE_FREE_BYTES, guardApprovals, isFencedBatch } from './evidence/buffer.js';
import { createEvidenceDrain, fenceCurrent, readPosition, SINK_POSITION_KEY } from './evidence/drain.js';
import type { EvidenceDrain } from './evidence/drain.js';
// Checkpoints (19-13).
import {
  compareJournalFile,
  createCheckpointer,
  readEnableCheckpointsAtSeq,
  readStartupAnchor,
  recordAnchor,
  splitCheckpointConfirmation,
  writeCheckpointConfirmation,
} from './evidence/checkpoint.js';
import type { CheckpointTimer } from './evidence/checkpoint.js';
import type { Checkpoint } from './evidence/sink.js';
import type { HashSetting, RecoveryReport } from './state/store.js';
import type {
  ApproverListenerOptions,
  HttpListenerOptions,
  MCPackApproverListener,
  MCPackConfig,
  MCPackHandle,
  MCPackHttpListener,
  MCPackServer,
  RoleConfig,
  RoleEntryV2,
  StdioServeOptions,
  ToolDefinition,
} from './types.js';
import { own } from './plain.js';

// ─── Contracts ──────────────────────────────────────────────────────────────────

/**
 * What build and wrap mode hand their users: the public {@link MCPackServer}.
 *
 * @since v2.0 (Phase 17)
 */
export type ServingSurface = MCPackServer;

/**
 * Everything built once at setup.
 *
 * - `roleOf`: a static principal's configured role, else the role mapping.
 * - `stdioPrincipal`: the principal stdio serves, or undefined when stdio
 *   serving is refused (see {@link assemble}).
 *
 * @since v2.0 (Phase 17)
 */
export interface Assembled {
  readonly gate: Gate;
  readonly engine: MCPackEngine;
  readonly runtime: IdentityRuntime;
  roleOf(principal: Principal): string | undefined;
  readonly handle: MCPackHandle;
  readonly config: Readonly<MCPackConfig>;
  /** `'enforce'` when `config.enforce` was given, else `'watch'` (S1). */
  readonly mode: GateMode;
  /** The separate-OS-user check as this start ran it (21A-10; §1.6): the metric's and the writer record's `enforcement`. */
  readonly enforcement: EnforcementReport;
  /** The check's results, for the startup line; undefined when the check didn't apply. */
  readonly enforcementResults: readonly EnforceCheckResult[] | undefined;
  readonly identity: IdentitySnapshot;
  readonly stdioPrincipal: Principal | undefined;
  readonly stdio: { readonly maxMessageBytes: number | undefined; readonly implicitSession: boolean };
  /** The key provider from `config.keys`, or undefined without keys. Loaded by {@link startAssembled}. */
  readonly keyProvider: KeyProvider | undefined;
  /** The deployment keys, set only on the assembly {@link startAssembled} returns. */
  readonly keys?: DeploymentKeys | undefined;
  /** The validated, normalised `config.rulebook`, or undefined without one (18-06). */
  readonly rulebook: NormalisedRulebook | undefined;
  /**
   * {@link policyHash} of {@link rulebook} (lowercase hex since Phase 19); of
   * `null` with a risk engine and no rulebook; undefined with neither.
   */
  readonly policyHash: Digest | undefined;
  /** `config.riskEngine`, shape-checked, or undefined. */
  readonly riskEngine: RiskEngine | undefined;
  /** `config.developerApprover`: its static principal, role and token file, or undefined (18-13). */
  readonly developer: DeveloperApprover | undefined;
  /** `config.holdEvents`, validated, or undefined (18-15). The duty starts in {@link startAssembled}. */
  readonly holdEvents: HoldEventsSetup | undefined;
  /** What evidence records disclose (ADR-004 decision 7; 19-05): the manifest's `evidence.profile`, else `'facts'`. */
  readonly evidenceProfile: EvidenceProfile;
  /**
   * Whether the deployment keeps evidence (board Q1 (b), D-19-04): with a
   * journal (or, in tests, an injected store in its place), a rulebook or a
   * risk engine. A role-only deployment has none of them and runs as v1.1
   * did: no evidence record is built or written, and startup says so once
   * ({@link NO_JOURNAL_NOTICE}).
   */
  readonly recordsEvidence: boolean;
  /** The hold-event delivery duty, set only on the assembly {@link startAssembled} returns, when `holdEvents` is set. */
  readonly holdEventDelivery?: HoldEventDelivery | undefined;
  /** The sealed manifest (19-06): loaded, its hash checked, its tools matched with the served ones; undefined without `config.manifest`. */
  readonly manifest: LoadedManifest | undefined;
  /**
   * The role snapshot as the operator wrote it (19-06: the configuration fingerprint reads it). The engine and the
   * gate share a copy of it with each `'<id>.*'` replaced by that server's tool names (`expandServerEntries`).
   */
  readonly roles: RoleConfig | undefined;
  /** Where the served tools come from (19-06): `'local'`, `'wrap'`, or each proxy upstream with its route. */
  readonly toolSources: readonly ToolSource[];
  /** The names of the served tools, as callers use them. */
  readonly toolNames: ReadonlySet<string>;
  /**
   * The configuration fingerprint (ADR-001 §4.7 item 10; 19-06), for the
   * `writer` record (19-07). Set by {@link assemble} for a deployment without
   * keys, and by {@link startAssembled} once the keys load.
   */
  readonly fingerprint?: Digest | undefined;
  /** `config.journal` as assembled (19-07): opened by {@link startAssembled}; undefined without a journal. */
  readonly journal: JournalSetup | undefined;
  /** The providers of `handle.metrics()` (19-07; §8). Later plans register their sections here. */
  readonly metrics: MetricsRegistry;
}

/**
 * `config.journal` with its defaults (19-FORMAT-DRAFT §6.1).
 *
 * @since v2.0 (Phase 19)
 */
export interface ResolvedJournalConfig {
  readonly dir: string;
  readonly durableWaitTimeoutMs: number;
  readonly fsyncBudgetCeilingMs: number;
  readonly fsyncProbe: 'startup' | 'off';
}

/**
 * Internal (tests): the journal's I/O seams (D-19-35). Never reachable from a
 * public entry point.
 *
 * @since v2.0 (Phase 19)
 */
export interface JournalIo {
  /** A `RawFs` with injected faults. */
  readonly raw?: RawFs;
  /** Accept tmpfs and ramfs (D-19-13): tests only. */
  readonly allowTmpfsForTests?: boolean;
  /** The lock self-check's child process (19-03). */
  readonly probe?: JournalLocksOptions['probe'];
  /** Replaces the OS lock files (in-process tests). */
  readonly locks?: LockProvider & { selfCheck?(): Promise<void> };
  /** How long startup retries the shared presence lock; default 10 s. */
  readonly presenceWaitMs?: number;
  /**
   * A drained copy's exit (19-08; ADR-001 §4.7 item 10), once its runs in
   * flight finished and the journal is closed; default `process.exit`.
   */
  readonly exit?: (code: number) => void;
  /** How often a draining copy looks whether its tool calls in flight finished; default 50 ms. */
  readonly drainPollMs?: number;
  /** Each flush's and each exclusive section's (compaction's) moments (ready to wait, lock taken, lock released) on `performance.now`, and which it was (MC-5). */
  readonly flushStamps?: (waitStart: number, acquired: number, released: number, kind: 'flush' | 'exclusive') => void;
  /** Duties (19-12): the duties' timers and heartbeat seams; `timers: false` lets a test drive `tick()` and `beat()`. */
  readonly duties?: Partial<Pick<Parameters<typeof createDuties>[0], 'heartbeat' | 'wallNow' | 'timers' | 'heartbeatMs' | 'livenessMs' | 'retryMs'>>;
  /** The compaction duty's work (19-12 wires the duty); default 19-15's {@link createCompactionDuty}. */
  readonly compaction?: DutyWork;
  /** 19-15: run the default compaction duty's timer (default true); tests tick it through {@link JournalSetup.compaction}. */
  readonly compactionTimers?: boolean;
  /** The looks for a newer version (22-23): their interval and confirmation. */
  readonly handover?: { readonly everyMs?: number; readonly confirmMs?: number };
  /** 19-15 (T-S3): runs before each closing batch of a startup switch; a throw stops the switch there. */
  readonly beforeClosingBatch?: (index: number) => void | Promise<void>;
  /** 19-15: items per closing batch (tests); default `CLOSE_BATCH_ITEMS`. */
  readonly switchBatchItems?: number;
  /** 19-15: how long a copy needing a switch waits for the other copies to stop; default 10 s. */
  readonly switchWaitMs?: number;
  /** The listener duty's health-request timeout (19-12); default 2 s. */
  readonly approverHealthTimeoutMs?: number;
  /** The system clock the journal's gate clock reads (19-14: clock tests, never a real clock change); default `Date.now`. */
  readonly wall?: () => number;
  /** How long a start waits for a clock reset that is queued to reach the disk (21C); default {@link CLOCK_RESET_WAIT_MS}. */
  readonly clockResetWaitMs?: number;
}

/**
 * Internal (tests; 19-09): the evidence side's seams. Never reachable from a
 * public entry point.
 *
 * @since v2.0 (Phase 19)
 */
export interface EvidenceIo {
  /** Free bytes on the journal's filesystem; default `statfs` through the journal's FileOps (`bavail × bsize`). */
  readonly freeBytes?: (dir: string) => Promise<number>;
  /** The buffer limit without §6.1's 16 MiB floor. */
  readonly bufferLimitBytes?: number;
  /** The reserves (§6.1: 1 MiB and 64 MiB, not configurable). */
  readonly reserveBytes?: number;
  readonly reserveFreeBytes?: number;
  /** The operator log; default `console.error`. */
  readonly log?: (line: string) => void;
  /** The drain's timings and its SK-1 crash point. */
  readonly drainDelayMs?: number;
  readonly drainPollMs?: number;
  readonly drainIntervalMs?: number;
  readonly drainBackoffMs?: { readonly min: number; readonly max: number };
  readonly beforeAck?: (evidenceSeq: number) => Promise<void>;
  /** The checkpoint store's read timeout at startup (19-13; T-C4 (f)): the timer that fires it, default `setTimeout`. */
  readonly checkpointTimer?: CheckpointTimer;
}

/**
 * The journal of one assembly (19-07): its configuration, the store once
 * open, its locks and the startup fsync probe; and its evidence (19-09): the
 * resolved `config.evidence`, the D9 buffer and the drain once running.
 *
 * @since v2.0 (Phase 19)
 */
export interface JournalSetup {
  readonly config: ResolvedJournalConfig;
  readonly io: JournalIo;
  /** The gate clock the file store stamps and the gate reads. */
  readonly clock: GateClock;
  /** The open store; undefined until {@link startAssembled} opens it. */
  readonly store: () => FileStateStore | undefined;
  /** Evidence (19-09): `config.evidence` with its defaults, the D9 buffer, and the drain once the journal is open. */
  readonly evidence: {
    readonly config: ResolvedEvidenceConfig;
    readonly buffer: EvidenceBuffer;
    readonly drain: () => EvidenceDrain | undefined;
    /** `config.evidence.enableCheckpointsAtSeq` (19-13): the one-time confirmation for an empty checkpoint store. */
    readonly enableCheckpointsAtSeq: number | undefined;
  };
  /** Single duties (19-12): this copy's, once started; tests drive their retries and heartbeats through it. */
  readonly duties: () => Duties | undefined;
  /** The default compaction duty (19-15), once started; tests tick it. */
  readonly compaction: () => CompactionDuty | undefined;
  /** What this copy's startup switch did (19-15), or undefined when none ran. */
  readonly switched: () => SwitchReport | undefined;
  /**
   * The copy's shutdown with nothing waited for (20-11a: `handle.destroy({ timeoutMs: 0 })`, whose last step
   * closes the journal); a shutdown already running is the one returned. Idempotent.
   */
  close(): Promise<void>;
}

/**
 * `config.holdEvents` as assembled (18-15): each webhook's checked URL, scope
 * and name, and each in-process subscriber with its name and scope read once.
 * Built into the delivery duty once the keys load ({@link startAssembled}).
 *
 * @since v2.0 (Phase 18)
 */
export interface HoldEventsSetup {
  readonly webhooks: readonly { readonly name: string; readonly url: URL; readonly scope: HoldEventSubscriber['scope'] }[];
  readonly subscribers: readonly HoldEventSubscriber[];
}

/**
 * The developer approver as assembled: the static approver principal (one
 * frozen object, which the role mapping recognises), its role and the token
 * file the approver listener reads.
 *
 * @since v2.0 (Phase 18)
 */
export interface DeveloperApprover {
  readonly principal: Principal;
  readonly role: string;
  readonly tokenFile: string;
}

// ─── Assembly ───────────────────────────────────────────────────────────────────

/**
 * With `allowAll: true` and no identity configuration, stdio serves this
 * built-in local principal: the `defaultRole` shorthand's identity. It has no
 * role (the gate's role for it is `undefined`), and with no roles every
 * caller sees every tool, as a v1.1 server without roles did. The `role`
 * field only satisfies the static configuration's shape check.
 */
const LOCAL_STATIC_CONFIG: StaticPrincipalConfig = Object.freeze({
  issuer: 'static',
  subject: 'stdio',
  tenant: 'local',
  userKey: JSON.stringify(['static', 'stdio']),
  role: 'local',
});

/**
 * The mode admission rules are judged in (draft §2.9, A-7): the same in both modes, so one configuration starts in
 * either and watch can't weaken what enforce admits. A rulebook is complete (every tool has an entry), and needs keys,
 * as `normaliseRulebook` judges it under `'enforce'`; the role rules are the same already.
 */
const ADMISSION_MODE = 'enforce' satisfies GateMode;

/** Every top-level key `MCPackConfig` declares. */
const CONFIG_KEYS = [
  'roles',
  'allowAll',
  'defaultRole',
  'enforce',
  'identity',
  'roleMapping',
  'stdio',
  'keys',
  'rulebook',
  'riskEngine',
  'callerStatus',
  'proofVerifiers',
  'developerApprover',
  'holdEvents',
  'holdPrompt',
  'index',
  'session',
  'embeddings',
  'manifest',
  'journal',
  'evidence',
] as const satisfies readonly (keyof MCPackConfig)[];

// Fails to compile if MCPackConfig gains a key that CONFIG_KEYS lacks.
const CONFIG_KEYS_COMPLETE: Exclude<keyof MCPackConfig, (typeof CONFIG_KEYS)[number]> extends never ? true : never = true;
void CONFIG_KEYS_COMPLETE;

/**
 * The top-level keys build mode accepts: `MCPackConfig`'s, plus the server's
 * name and version and its tools (W6-L1).
 *
 * @since v2.0 (Phase 17)
 */
export const BUILD_CONFIG_KEYS: readonly string[] = Object.freeze([...CONFIG_KEYS, 'name', 'version', 'tools']);

/**
 * The top-level keys wrap mode accepts: `MCPackConfig`'s, plus the fallback
 * `tools`. Name and version come from the wrapped server, so they are refused
 * rather than ignored (W6-L1).
 *
 * @since v2.0 (Phase 17)
 */
export const WRAP_CONFIG_KEYS: readonly string[] = Object.freeze([...CONFIG_KEYS, 'tools']);

/**
 * The top-level keys proxy mode accepts: `MCPackConfig`'s, plus `upstreams`
 * (18-18), the operator's own `tools`, and the gate's `name` and `version`,
 * which a single upstream gives when they are left out (21D).
 *
 * @since v2.0 (Phase 18)
 */
export const PROXY_CONFIG_KEYS: readonly string[] = Object.freeze([...CONFIG_KEYS, 'upstreams', 'name', 'version', 'tools']);

/**
 * Refuse a top-level key outside `keys` with the text `assemble` gives, so an
 * entry point can check its keys before it starts anything (proxy mode,
 * before the upstream is spawned).
 *
 * @since v2.0 (Phase 18)
 */
export function assertConfigKeys(config: object, keys: readonly string[]): void {
  // `config.mode` is gone (A-25): named, whatever its value, it gets its own text, not the unknown-key one.
  if (typeof config === 'object' && config !== null && Object.hasOwn(config, 'mode')) throw new Error(CONFIG_MODE_REFUSAL);
  readOptions(config, keys, 'config');
}

/** What {@link snapshotForStartup} and {@link checkAtStartup} settled about one snapshot. */
interface StartupRecord {
  /** `config.enforce` as read once and normalised, or undefined. */
  readonly enforce: EnforceSnapshot | undefined;
  /** The check's results once it ran (it runs once per snapshot), or undefined when it didn't apply. */
  results?: readonly EnforceCheckResult[];
  checked: boolean;
}

const STARTUPS = new WeakMap<object, StartupRecord>();

/**
 * Step 1 of the startup order (draft §1.5): the configuration's snapshot, deep and made once (`enforce/snapshot.ts`),
 * then its unknown-key check, then `config.enforce` read once into its normalised frozen copy, which replaces the
 * raw value in the snapshot, its `declaredPrograms` checked against `config.upstreams`. A snapshot given again is returned as it is, so an entry point that did this before it
 * started anything and `assemble` agree on one set of values. Throws `MCPack: …`; nothing has started.
 *
 * @since v2.0 (Phase 21)
 */
export function snapshotForStartup(config: unknown, keys: readonly string[]): MCPackConfig {
  const snapshot = snapshotConfig(config);
  if (STARTUPS.has(snapshot)) return snapshot as MCPackConfig;
  assertConfigKeys(snapshot, keys);
  // The mode is a configuration choice (S1; draft §0.3): `config.enforce` given is enforce, else watch.
  const enforce = readEnforceConfig(snapshot.enforce);
  // Declared programs name proxy upstreams (board decision of 2026-12-16): checked here, in every mode of use.
  checkDeclaredUpstreams(enforce, snapshot.upstreams);
  if (enforce !== undefined) snapshot.enforce = enforce;
  STARTUPS.set(snapshot, { enforce, checked: false });
  return snapshot as MCPackConfig;
}

/**
 * Whether the separate-OS-user check applies (draft §1.1): a pure function of the snapshot, so it is known before any
 * backend starts. `config.enforce` given, or a rulebook, a manifest or a risk engine named. Otherwise the deployment
 * runs no check (N11 (a); `checked: false`).
 */
export function startupCheckApplies(snapshot: MCPackConfig): boolean {
  return (
    snapshot.enforce !== undefined ||
    snapshot.rulebook !== undefined ||
    snapshot.manifest !== undefined ||
    snapshot.riskEngine !== undefined
  );
}

/** The tamper alarm's word (§1.6): the sink's checkpoint store, which startup verified or refused; a local one never counts. */
function tamperAlarmOf(sink: EvidenceSink | undefined): TamperAlarm {
  const location = sink?.checkpoints?.location;
  return location === 'remote' ? 'remote' : location === 'local' ? 'local (not off-machine)' : 'none';
}

/**
 * Step 5 of the startup order (draft §1.5, §1.6): the one startup line, to stderr (never stdout: stdio's stdout is the
 * protocol) through the operator log. Enforce: the check passed; watch: what the check as enforce mode would run it
 * found, when it ran (a gated deployment). A deployment the check didn't run for logs no mode line, and there is no
 * hourly line.
 */
function reportStartup(assembled: Assembled, sink: EvidenceSink | undefined): void {
  const results = assembled.enforcementResults;
  if (results === undefined) return;
  const log = EVIDENCE_IO.get(assembled.gate)?.log ?? ((line: string) => console.error(line));
  const alarm = tamperAlarmOf(sink);
  log(assembled.mode === 'enforce' ? enforcePassLine(results, alarm) : watchLine(results, alarm));
  // Keys in memory can still reach a disk: a warning, never a refusal (draft §13.2).
  const leaks = assembled.mode === 'enforce' ? memoryLeakWarning(enforceSeamOf(assembled.gate) ?? {}) : undefined;
  if (leaks !== undefined) log(leaks);
}

/**
 * Step 2 (draft §1.5): the separate-OS-user check, before anything starts or any credential is read. In enforce mode
 * a failed check refuses startup here; in watch mode its results are the report (21A-10's) and nothing else. It runs
 * once per snapshot and judges only the snapshot. Until each check's own plan lands its entry fails closed, so only
 * the internal test seam gets past it.
 *
 * @since v2.0 (Phase 21)
 */
export function checkAtStartup(snapshot: MCPackConfig, internal: AssembleInternals = {}): void {
  const record = STARTUPS.get(snapshot);
  if (record === undefined) throw new Error('MCPack: internal: the check needs a configuration snapshot.');
  if (record.checked) return;
  if (startupCheckApplies(snapshot)) {
    const results = runEnforceCheck(
      { enforce: record.enforce, developerApprover: snapshot.developerApprover, config: snapshot },
      internal.enforceIo,
    );
    record.results = results;
    if (modeOf(snapshot) === 'enforce') {
      const refusal = enforceFailText(results);
      if (refusal !== undefined) throw new Error(refusal);
    }
  }
  record.checked = true;
}

/**
 * Step 3 (draft §1.5): `read` reads the configuration's credential files, after the check. In enforce mode MCPack's
 * readers judge each open file again, and refuse one that isn't in memory (`enforce/storage.ts`).
 *
 * @since v2.0 (Phase 21)
 */
export function readSecretsAtStartup(snapshot: MCPackConfig, internal: AssembleInternals, read: () => void): void {
  if (modeOf(snapshot) === 'enforce') readInEnforceStart(internal, read);
  else read();
}

const STDIO_CONFIG_KEYS: readonly string[] = ['maxMessageBytes', 'implicitSession'];
const STDIO_SERVE_KEYS: readonly string[] = ['input', 'output'];
const HTTP_LISTENER_KEYS: readonly string[] = [
  'allowedHosts',
  'allowedOrigins',
  'maxBodyBytes',
  'requestTimeoutMs',
  'headersTimeoutMs',
];

/** An options object (or undefined) with only `keys`; anything else is refused. */
function readOptions(value: unknown, keys: readonly string[], label: string): Readonly<Record<string, unknown>> {
  if (value === undefined) return {};
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`MCPack: ${label} must be an object, but it is ${describeValue(value)}.`);
  }
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) {
      throw new Error(
        `MCPack: ${label} has the unknown key ${JSON.stringify(key)}; it accepts ` +
          `${keys.map((name) => JSON.stringify(name)).join(', ')}.`,
      );
    }
  }
  return Object.freeze(Object.fromEntries(keys.map((key) => [key, own(value, key)])));
}

/** `config.stdio`, validated at setup so a bad value never waits for serveStdio. */
function readStdioConfig(value: unknown): Assembled['stdio'] {
  const options = readOptions(value, STDIO_CONFIG_KEYS, 'config.stdio');
  const max = options.maxMessageBytes;
  if (max !== undefined && (typeof max !== 'number' || !Number.isSafeInteger(max) || max < 1)) {
    throw new Error(`MCPack: config.stdio.maxMessageBytes must be a positive integer, but it is ${describeValue(max)}.`);
  }
  const implicit = options.implicitSession;
  if (implicit !== undefined && typeof implicit !== 'boolean') {
    throw new Error(`MCPack: config.stdio.implicitSession must be true or false, but it is ${describeValue(implicit)}.`);
  }
  return Object.freeze({ maxMessageBytes: max, implicitSession: implicit !== false });
}

/**
 * Refuse a tool list that names a tool twice: the gate and the engine would
 * disagree on which one runs.
 *
 * @since v2.0 (Phase 17)
 */
export function assertUniqueToolNames(names: readonly string[]): void {
  const seen = new Set<string>();
  for (const name of names) {
    if (seen.has(name)) {
      throw new Error(`MCPack: tool name ${jsonForDisplay(name)} appears more than once. Tool names must be unique.`);
    }
    seen.add(name);
  }
}

/**
 * What only MCPack's own tests give `assemble` (and the internal entry points `startBuild`, `startWrap` and
 * `startProxy`, which pass it on): seams and test stores. No public option, environment variable or flag reaches it.
 *
 * @internal
 * @since v2.0 (Phase 21)
 */
export interface AssembleInternals {
  /**
   * The state store (tests), in the journal's place: its deployment keeps evidence (D-19-04). Default the journal
   * (`config.journal`), else the in-memory store of a roles-only deployment, which keeps none.
   */
  readonly store?: StateStore;
  /** A rulebook for the store guard only (tests); `config.rulebook` is validated and also guarded. */
  readonly rulebook?: unknown;
  /** Internal (tests): the journal's I/O seams (D-19-35). */
  readonly journalIo?: JournalIo;
  /** Internal (tests): the evidence side's seams (19-09). */
  readonly evidenceIo?: EvidenceIo;
  /**
   * Internal (tests; 21A-09a, draft §1.10): the enforce check's seam. Only MCPack's own tests build this input:
   * no public option, environment variable or flag reaches it.
   */
  readonly enforceIo?: EnforceIo;
  /** Internal (tests): the hold sweep's interval (`GateOptions.holdSweepMs`); default 60 s. */
  readonly holdSweepMs?: number;
}

/** One tool server as the proxy started it or connected to it: one snapshot for each ID, of what the server is sent. */
export type ServerInput = { readonly id: string } & Partial<StdioRoute> & {
    /**
     * Proxy mode (21A-03; draft §1.7): the environment the upstream was started with, as `upstreamEnv` built it
     * (`PATH` first, name to value). Held only until the fingerprint is made, then dropped; never stored.
     */
    readonly forwardedEnv?: Readonly<Record<string, string>>;
    /**
     * Proxy mode (21A-13a; draft §1.3): each secret file the gate read, its bytes for the route's keyed digest only.
     * Held until the fingerprint is made, then dropped; the caller zeroes the bytes once startup settles.
     */
    readonly secrets?: readonly SecretFileInput[];
    /** Proxy mode to an HTTP upstream (21B): its route, in place of a command's, and its CA file's bytes. */
    readonly http?: HttpRoute;
    readonly ca?: Uint8Array;
  };

/** `assemble`'s second argument: the backend and what it served, plus {@link AssembleInternals}. */
export interface AssembleInput extends AssembleInternals {
  readonly backend: ToolBackend;
  readonly toolDefinitions: readonly ToolDefinition[];
  /** Proxy mode: the same tools under the names the server gave them, which is what the manifest pins. */
  readonly listed?: readonly ToolDefinition[];
  readonly serverInfo: { readonly name: string; readonly version: string };
  /** The top-level config keys this entry point accepts; default {@link BUILD_CONFIG_KEYS}. */
  readonly configKeys?: readonly string[];
  /**
   * Proxy mode (18-18): where the tools come from. Evidence records about a server's tools name it, and the
   * manifest pins them under its ID; its route (command, arguments, variable names) is in the fingerprint (19-06).
   * Several (21D) are a list, each with its own tools under `listed`. The operator's own tools are an entry of the
   * list too: `local`, without a route.
   */
  readonly upstream?: ServerInput | readonly (ServerInput & Required<Pick<AssembleInput, 'listed'>>)[];
  /** Wrap mode (19-06): `'wrap'`, the upstream the manifest pins the wrapped server's tools under. */
  readonly toolUpstream?: string;
}

/**
 * Validate the configuration and build everything once (D-17-05), in this
 * order, each step refusing with `MCPack: …`:
 *
 * 0. the configuration snapshot (21A-09b; draft §1.5 step 1): every nested data value MCPack reads is copied once,
 *    deep, and everything below reads only that copy ({@link snapshotForStartup}); then the top-level keys:
 *    anything outside `input.configKeys` (default {@link BUILD_CONFIG_KEYS}) is refused, so a misspelled key never
 *    falls back to a default silently (W6-L1);
 *    `config.mode` is refused with its own text (A-25);
 * 1. `config.enforce` (21A-09a; draft §0.3, §1.2): read once in either mode, and the separate-OS-user check
 *    ({@link checkAtStartup}; it runs when `config.enforce`, a rulebook, a manifest or a risk engine is named, and in
 *    enforce mode its failure refuses startup; the mode is derived: given is enforce, else watch). The entry points
 *    do steps 0 and 1 before they start a backend, so here they return at once;
 *    then `config.manifest`
 *    (19-06; 19-FORMAT-DRAFT §5.4 steps 1 and 2): the file is read and
 *    validated and its hash must be `config.manifest.hash`, and
 *    `config.rulebook` beside it is refused; then `config.journal` (19-07,
 *    §6.1): native Windows is refused (board Q7 (a)), and a deployment (in either mode) with a
 *    rulebook (`config.rulebook`, the manifest's, or `input.rulebook`) or a
 *    risk engine needs `journal.dir` unless a store is injected (board Q1
 *    (b)); an injected store is guarded as before (the in-memory store only
 *    from the test factory; D-18-07, D-18-36); then sealing (board Q3 (b)):
 *    outside tests, an inline `config.rulebook` is refused, and a
 *    risk engine without a manifest; then a journal needs the manifest and
 *    `config.keys`;
 * 2. server name and version, a non-empty tool list with unique names, no
 *    reserved names (D-17-08) and no schema declaring a reserved argument,
 *    `plan_handle` or `hold_id` (D-18-17); in proxy mode no dot in the name of
 *    a tool that no server lists (21D);
 * 3. the role snapshot (RR-1 to RR-4), shared by the engine and the gate,
 *    then the rulebook (`config.rulebook` or `manifest.rulebook`) against the
 *    tools and roles (18-06; in watch and enforce mode every tool needs an
 *    entry and `config.keys` must be set); then the manifest's tool pins against the
 *    served tools (§5.4 step 4), under each `input.upstream`'s ID, else
 *    `input.toolUpstream`, else `'local'`;
 * 4. `defaultRole` together with `identity` (ambiguous; refused);
 * 5. the identity snapshot; the static principal configuration
 *    (`identity.static`, else the `defaultRole` shorthand) validated against
 *    the roles; the role mapping; the identity runtime;
 * 6. `config.stdio`; with a manifest, a version in its `hooks` for every
 *    code hook (§5.4 step 5): a role-mapping function, an identity or person
 *    resolver, `config.callerStatus`, `config.riskEngine`;
 * 7. the approvals (18-13): `config.callerStatus` (a function),
 *    `config.proofVerifiers` (a function per tool that has a rulebook
 *    `deadLetter`), `config.developerApprover` (refused with
 *    `identity.resources.mcp`: never for an HTTP deployment in enforce mode);
 *    `config.holdEvents` (18-15: webhooks and subscribers, scopes against
 *    the roles, unique names, `config.keys` required; no refusal repeats a
 *    URL);
 * 8. the engine (which may start the embedding build), then the gate, with
 *    the decision pipeline (18-07) built from the tool schemas, the rulebook
 *    and `config.riskEngine`, and the approval queue: statements name
 *    `identity.resources.approver` when it is set. The queue is the handle's
 *    `approvals`.
 *
 * stdio serves the static principal. With `allowAll: true`, no identity
 * configuration and no `defaultRole`, it serves a built-in local principal
 * without a role. Otherwise, without a static principal, `serveStdio` is
 * refused when called.
 *
 * @since v2.0 (Phase 17)
 */
export function assemble(config: MCPackConfig, input: AssembleInput): Assembled {
  // Steps 1 and 2 of the startup order (draft §1.5): the deep snapshot, its unknown-key check and the check. The entry
  // points did them before they started a backend, so these two calls return at once; a caller that didn't (MCPack's
  // own tests) gets them here. From here on everything reads the snapshot, never the caller's object.
  config = snapshotForStartup(config, input.configKeys ?? BUILD_CONFIG_KEYS);
  checkAtStartup(config, input);
  const mode = modeOf(config);
  const enforcementResults = STARTUPS.get(config)?.results;
  const enforcement = enforcementOf(enforcementResults);
  // The manifest (19-06; §5.4 steps 1–2): validated and checked against its pinned hash first.
  const manifestConfig = readManifestConfig(config.manifest);
  if (manifestConfig !== undefined && config.rulebook !== undefined) throw new Error(RULEBOOK_BESIDE_MANIFEST);
  const sealed = manifestConfig === undefined ? undefined : sealManifest(manifestConfig, { enforce: mode === 'enforce' });
  const rulebookSource = config.rulebook ?? sealed?.manifest.rulebook ?? undefined;
  // The journal (19-07; board Q1 (b), Q7 (a)): required with a rulebook or a risk engine, in watch and
  // enforce mode, unless a store is injected (tests); never on native Windows. Then the store guard (D-18-07) for an
  // injected store, then sealing, then what a journal needs.
  const journalConfig = readJournalConfig(config.journal);
  const gated = (input.rulebook ?? rulebookSource ?? config.riskEngine) !== undefined;
  if (input.store !== undefined && journalConfig !== undefined) {
    throw new Error('MCPack: internal: an injected store and config.journal exclude each other.');
  }
  if (process.platform === 'win32' && (journalConfig !== undefined || (gated && input.store === undefined))) {
    throw new Error(NATIVE_WINDOWS_REFUSAL);
  }
  if (gated && input.store === undefined && journalConfig === undefined) throw new Error(JOURNAL_REQUIRED);
  // Evidence (19-09; §6.1): only with a journal, which buffers what the sink hasn't acknowledged. D9 guards the
  // gate's commits through the buffer from assembly on.
  // 19-13: `enableCheckpointsAtSeq`, the one-time confirmation that checkpoints are being enabled for an existing
  // journal (CK-3), is the checkpoint module's to read; readEvidenceConfig reads §6.1's keys.
  const evidenceSplit = splitCheckpointConfirmation(config.evidence);
  const evidenceConfig = readEvidenceConfig(evidenceSplit.rest, journalConfig !== undefined);
  const enableCheckpointsAtSeq = evidenceConfig === undefined ? undefined : readEnableCheckpointsAtSeq(evidenceSplit.enableAtSeq);
  if (enableCheckpointsAtSeq !== undefined && evidenceConfig?.sink !== undefined && evidenceConfig.sink.checkpoints === undefined) {
    throw new Error(ENABLE_CHECKPOINTS_NEEDS_STORE);
  }
  const evidenceIo = input.evidenceIo ?? {};
  const buffer =
    evidenceConfig === undefined
      ? undefined
      : new EvidenceBuffer({
          limitBytes: evidenceIo.bufferLimitBytes ?? evidenceConfig.bufferLimitBytes,
          ...(evidenceIo.reserveBytes === undefined ? {} : { reserveBytes: evidenceIo.reserveBytes }),
          ...(evidenceIo.reserveFreeBytes === undefined ? {} : { reserveFreeBytes: evidenceIo.reserveFreeBytes }),
          ...(evidenceIo.log === undefined ? {} : { log: evidenceIo.log }),
        });
  const wall = input.journalIo?.wall;
  const journalClock = journalConfig === undefined ? undefined : createGateClock(wall === undefined ? {} : { wall });
  const journalSlot: JournalSlot = {
    ...(journalConfig === undefined ? {} : { unreadableSessions: createUnreadableSessions(evidenceIo.log ?? ((line: string) => console.error(line)), (id) => contentKeySlot.principal?.byId(id) !== undefined) }),
  };
  const journalStore =
    journalClock === undefined || buffer === undefined ? undefined : journalSlotStore(journalSlot, journalClock, buffer);
  assertStoreAllowed({ rulebook: input.rulebook ?? rulebookSource, riskEngine: config.riskEngine, store: input.store ?? journalStore });
  assertSealed({ rulebook: config.rulebook, riskEngine: config.riskEngine, manifest: sealed, store: input.store });
  if (journalConfig !== undefined) {
    if (sealed === undefined) throw new Error(JOURNAL_NEEDS_MANIFEST);
    if (config.keys === undefined) throw new Error(JOURNAL_NEEDS_KEYS);
  }
  const serverInfo = { name: input.serverInfo.name, version: input.serverInfo.version };
  if (!serverInfo.name) throw new Error('MCPack: config.name is required');
  if (!serverInfo.version) throw new Error('MCPack: config.version is required');
  if (input.toolDefinitions.length === 0) {
    throw new Error('MCPack: config.tools is empty. Provide at least one tool definition.');
  }
  const names = input.toolDefinitions.map((tool) => tool.name);
  assertUniqueToolNames(names);
  assertNoReservedToolNames(names);
  assertNoReservedArguments(input.toolDefinitions);
  // Proxy mode's sources, one entry for each ID, the operator's own tools under `local`; none in build and wrap mode.
  const servers = serversOf(input);
  // Beside tool servers, a tool that none of them lists is the operator's own, whatever its name looks like (21D).
  if (Array.isArray(input.upstream) && servers.some(({ id }) => isServerId(id))) {
    const ofServers = new Set(servers.flatMap(({ id, listed }) => (isServerId(id) ? listed.map((tool) => fullToolName(id, tool.name)) : [])));
    assertOwnToolNames(names.filter((name) => !ofServers.has(name)));
  }

  // The engine's members are read once, here; everything after uses the copy.
  const riskEngine = readRiskEngine(config.riskEngine);
  // One role snapshot, given to both the engine and the gate, with each '<id>.*' replaced by the names that server
  // listed. The fingerprint reads it as written.
  const serverIds = servers.map(({ id }) => id).filter(isServerId);
  const writtenRoles = snapshotRoleConfig(config.roles, names, { mode: ADMISSION_MODE, allowAll: config.allowAll === true, servers: serverIds });
  const roles = expandServerEntries(writtenRoles, names);
  const rulebook =
    rulebookSource === undefined
      ? undefined
      : normaliseRulebook(rulebookSource, {
          tools: input.toolDefinitions,
          roles,
          mode: ADMISSION_MODE,
          keys: config.keys !== undefined,
          upstreams: servers.map((server) => server.id),
          responseHook: riskEngine?.evaluateResponse !== undefined,
          path: config.rulebook === undefined ? 'manifest.rulebook' : 'config.rulebook',
        });
  // 21A-16a (contracts draft 5.3, "Hold limits" 4): a tool whose largest stored hold can't fit the journal's record limit
  // refuses startup, so admission's own check of it is only a guard.
  if (gated) assertHoldsFit(names, Object.keys(roles ?? {}), rulebook, config.riskEngine !== undefined);
  // In use (21C contracts §2.1) with a label, a session condition or the engine's response hook; else nothing of a session exists.
  const usesSessions = riskEngine?.evaluateResponse !== undefined || rulebookUsesSessions(rulebook);
  // The tool pins (§5.4 step 4): taken from the definitions as served, before the engine adds plan_handle.
  const tools = input.listed ?? input.toolDefinitions;
  const pinned = servers.length > 0 ? servers.map((server) => ({ upstream: server.id, tools: server.listed })) : [{ upstream: input.toolUpstream ?? 'local', tools }];
  const toolSources: readonly ToolSource[] = Object.freeze(pinned.map(({ upstream }, i) => Object.freeze({ upstream, ...(servers[i] === undefined ? {} : upstreamRoute(servers[i])) })));
  if (sealed !== undefined) checkToolSurface(sealed.manifest, pinned);

  if (config.defaultRole !== undefined && config.identity !== undefined) {
    throw new Error('MCPack: use identity.static.role instead of defaultRole when identity is configured.');
  }
  const identity = snapshotIdentityConfig(config.identity);
  const staticConfig = identity.static ?? staticConfigFromDefaultRole(config.defaultRole);
  if (staticConfig !== undefined) validateStaticConfig(staticConfig, roles);
  const allowlistedClaims = new Set<string>();
  for (const issuer of identity.issuers.values()) for (const claim of issuer.claims) allowlistedClaims.add(claim);
  const roleMapping = createRoleMapping(config.roleMapping, { roles, allowlistedClaims });
  const runtime = createIdentityRuntime(identity, { staticConfig });
  const stdio = readStdioConfig(config.stdio);
  const keyProvider = resolveKeyProvider(config.keys);
  const stdioPrincipal =
    runtime.staticPrincipal ??
    (roles === undefined && config.identity === undefined ? createStaticPrincipal(LOCAL_STATIC_CONFIG) : undefined);

  // D-19-05: lowercase hex; a risk engine without a rulebook decides under the hash of null (§7).
  const rulebookHash =
    rulebook !== undefined ? policyHash(rulebook) : riskEngine !== undefined ? policyHash(null) : undefined;
  const callerStatus = readCallerStatus(config.callerStatus);
  // §5.4 step 5: every code hook has a version in the manifest.
  if (sealed !== undefined) checkHookVersions(sealed.manifest, codeHooks(config, identity, callerStatus, riskEngine));
  const proofVerifiers = readProofVerifiers(config.proofVerifiers, names, servers.map((server) => server.id), rulebook);
  const developer = readDeveloperApprover(config.developerApprover, roles, identity);
  const holdEvents = readHoldEvents(config.holdEvents, roles, config.keys !== undefined);
  const holdPrompt = readHoldPrompt(config.holdPrompt);
  // What evidence records disclose (ADR-004 decision 7): the manifest's profile, else the default (19-05).
  const evidenceProfile: EvidenceProfile = sealed?.manifest.evidence.profile ?? DEFAULT_EVIDENCE_PROFILE;
  // Board Q1 (b), D-19-04: a role-only deployment (no journal, no rulebook, no risk engine) keeps no evidence. An
  // injected store (tests) stands in for the journal, so its deployment keeps evidence as with one.
  const recordsEvidence = journalConfig !== undefined || input.store !== undefined || rulebook !== undefined || riskEngine !== undefined;
  // Without keys, the fingerprint is known now; with keys, startAssembled computes it once they load (19-06).
  const fingerprint =
    keyProvider === undefined
      ? configFingerprint(
          { config, roles: writtenRoles, identity, manifest: sealed, policyHash: rulebookHash, developer, rulebook, riskEngine, toolSources },
          undefined,
        )
      : undefined;

  // Every refusal is above this line: the engine may call the embedding provider.
  const engine = new MCPackEngine(input.toolDefinitions, { ...config, roles });
  const staticRole = runtime.staticRole;
  // The developer approver is recognised by identity: only the approver listener hands out that object.
  const roleOf = (principal: Principal): string | undefined =>
    developer !== undefined && principal === developer.principal
      ? developer.role
      : principal.kind === 'static'
        ? staticRole
        : roleMapping(principal);
  // The content and request keys arrive with startAssembled; the gate reads them through this slot (18-08, 18-10).
  const contentKeySlot: KeySlot = {};
  // One store for the gate and the hold-event duty, which reads the outbox the gate writes (18-15).
  const baseStore = input.store ?? journalStore ?? createMemoryStateStore();
  // Proxy and wrap mode (18-18; D-19-39): every evidence record about one of the upstream's tools names the upstream.
  // Proxy mode: the ID in the tool's name, none for an own tool; wrap mode: 'wrap' (D-19-39); build mode: none, though the manifest pins 'local'.
  const toolNames: ReadonlySet<string> = new Set(names);
  const upstreamOf = servers.length > 0 ? serverIdOf : (): string | undefined => input.toolUpstream;
  const store =
    (servers.length === 0 && input.toolUpstream === undefined) || !recordsEvidence
      ? baseStore
      : withUpstreamEvidence(baseStore, (tool) => (toolNames.has(tool) ? upstreamOf(tool) : undefined));
  const eventSlot: HoldEventSlot = { store, destroyed: false };
  // The tool calls in flight are counted (19-08; 20-11a: with or without a journal), so a copy that drains, or
  // shuts down, finishes them first.
  const shutdown: ShutdownState = { listeners: new Set(), dispatched: createWorkCount(), answers: createAnswers() };
  const backend: ToolBackend = Object.freeze({
    // Every argument goes on as given, the caller's forwarded `_meta` keys included (21A-21b).
    call: (...call: Parameters<ToolBackend['call']>) => {
      shutdown.dispatched.enter();
      return input.backend.call(...call).finally(shutdown.dispatched.leave);
    },
    ...(input.backend.close === undefined ? {} : { close: () => input.backend.close!() }),
  });
  const gate = createGate({
    store,
    contentKey: () => contentKeySlot.ring,
    principalKey: () => contentKeySlot.principal,
    evidenceProfile,
    recordsEvidence,
    requestKey: () => contentKeySlot.request,
    // The MRTR hold prompt and its requestState key (18-17).
    holdPrompt,
    requestStateKey: () => contentKeySlot.requestState,
    // What its holds and plans are bound to (21B draft §5.5), made with the fingerprint.
    upstreamBinding: () => contentKeySlot.binding,
    engine,
    roles,
    roleOf,
    backend,
    toolNames,
    serverInfo,
    schemas: new Map(input.toolDefinitions.map((tool) => [tool.name, tool.inputSchema as StrictSchema])),
    rulebook,
    // Every served gate decides under a hex policy hash, null's without a rulebook or a risk engine (D-19-05).
    policyHash: rulebookHash ?? policyHash(null),
    mode,
    riskEngine,
    ...(usesSessions ? { sessions: { log: (line: string) => log(line), olderKeyId: () => contentKeySlot.olderSessionKey } } : {}),
    // Approvals (18-11, 18-12, 18-13): what statements name, the hooks, the developer approver.
    approverResource: identity.resources.approver,
    callerStatus,
    proofVerifiers,
    developerApprover: developer !== undefined,
    // The hold-event duty's status, beside the gate's other operator metrics (18-15).
    holdEventStatus: () => eventSlot.delivery?.status(),
    ...(input.holdSweepMs === undefined ? {} : { holdSweepMs: input.holdSweepMs }),
    // Several copies (19-12): only the sweep duty's holder sweeps, its commits fenced (19-FIX-duties I-2); authority
    // reads catch up, and a superseded copy refuses them.
    ...(journalConfig === undefined
      ? {}
      : {
          sweepFence: () => journalSlot.sweepDuty?.fence() ?? null,
          sweepFenceRefused: (fence: Readonly<Record<string, number>>) => journalSlot.sweepDuty?.fenceRefused(fence),
          authorityRead: () => authorityRead(journalSlot),
          unreadableSessions: journalSlot.unreadableSessions,
        }),
    // D9 (19-09): a call that would run or be held asks the buffer first; a draining copy (19-08) refuses it.
    ...(buffer === undefined
      ? {}
      : { hooks: { journal: () => (journalSlot.draining === undefined ? buffer.verdict() : { rule: SUPERSEDED_RULE }) } }),
  });
  CONTENT_KEY_SLOTS.set(gate, contentKeySlot);
  if (servers.length > 0) SERVER_VALUES.set(gate, new Map(servers.map((server) => [server.id, serverValues(server)])));
  HOLD_EVENT_SLOTS.set(gate, eventSlot);
  SHUTDOWNS.set(gate, shutdown);
  // D9 (19-09; §11.2): approvers get journal_unavailable while the journal can't take a decision, and
  // while this copy drains (19-08: it decides no approval once a higher generation started). A closing copy
  // (20-11a; §5.1 step 1) answers the same, before anything else is looked at: the gate's queue checks first, and
  // over the journal's guards, so does the outermost one.
  const guarded = buffer === undefined ? gate.approvals : guardClosing(guardDraining(guardApprovals(gate.approvals, buffer), journalSlot), gate);
  // 21A-20 (draft 2.6, A-14): a watch copy approves nothing; the outermost guard answers before anything is read or written.
  const approvals = mode === 'watch' ? guardWatch(guarded) : guarded;

  const journal: JournalSetup | undefined =
    journalConfig === undefined || journalClock === undefined || evidenceConfig === undefined || buffer === undefined
      ? undefined
      : Object.freeze({
          config: journalConfig,
          io: input.journalIo ?? {},
          clock: journalClock,
          store: () => journalSlot.store,
          evidence: Object.freeze({ config: evidenceConfig, buffer, drain: () => journalSlot.drain, enableCheckpointsAtSeq }),
          duties: () => journalSlot.duties,
          compaction: () => journalSlot.compaction,
          switched: () => journalSlot.switchReport,
          // 20-11a: the journal closes as the last step of the copy's shutdown; this one waits for nothing first.
          close: () => destroy({ timeoutMs: 0 }),
        });
  rememberEnforceSeam(gate, input);
  if (journal !== undefined) {
    JOURNAL_SLOTS.set(gate, journalSlot);
    EVIDENCE_IO.set(gate, evidenceIo);
    // The store's close deadline is the durable-wait timeout (`closeTimeoutMs` isn't set): the same bound. Once: a
    // shutdown settles them before its final drain (20-11a, step 3), or else as the store closes.
    let clockSettled: Promise<void> | undefined;
    journalSlot.settleClock = () => (clockSettled ??= settleClockRecords(gate, journalSlot, journal.config.durableWaitTimeoutMs, evidenceIo.log));
  }

  // 20-11a (draft §5.1): one shutdown, its promise returned to every call; it never throws or rejects.
  function destroy(options?: { readonly timeoutMs?: number }): Promise<void> {
    shutdown.promise ??= runShutdown(
      {
        gate,
        engine,
        eventSlot,
        shutdown,
        journalSlot: journal === undefined ? undefined : journalSlot,
        journalBoundMs: journal?.config.durableWaitTimeoutMs,
        backend: input.backend,
        log,
      },
      readDestroyTimeout(options, log),
    );
    return shutdown.promise;
  }

  // handle.metrics() (19-07; board Q9 (a); §8): the sections every assembly reports; startAssembled adds the
  // journal and hold-event delivery, later plans theirs.
  const copy = { startedAt: gate.now() };
  COPY_STATES.set(gate, copy);
  const generation = sealed?.manifest.deployment.generation ?? null;
  const metrics = createMetricsRegistry(
    () => gate.now(),
    {
      copy: () => ({
        writer: journalSlot.store?.writerNumber ?? null,
        generation,
        startedAt: copy.startedAt,
        mode,
        enforcement: { checked: enforcement.checked, failed: enforcement.failed },
      }),
      // The gate counts every D9 refusal itself, the evidence buffer's included (carry 12).
      decisions: () => gate.decisionMetrics(),
      plans: () => {
        const p = gate.planMetrics();
        return {
          approved: p.plansApproved, held: p.plansHeld, unusedBursts: p.unusedBursts, refusals: { ...p.refusals },
          wouldDeny: p.plansWouldDeny, wouldHold: p.plansWouldHold,
        };
      },
      holds: () => {
        const h = gate.holdMetrics();
        return {
          sweeps: h.sweeps, sweepErrors: h.errors, expired: h.expired, uncertain: h.uncertain, deadLetters: h.deadLetters,
          results: h.results, tombstones: h.tombstones, operations: h.operations, windows: h.windows,
        };
      },
      clock: () => {
        const c = gate.clockMetrics();
        return {
          alarms: c.alarms, active: c.active, stepMs: c.stepMs, largestStepMs: c.largestStepMs, refusals: c.refusals, sweepsPaused: c.sweepsPaused,
          recordsLost: c.recordsLost,
        };
      },
      // Record sizes are the journal's to measure: nothing is persisted without one (0 with no samples, §8).
      records: () => ({ ...(journalSlot.store?.recordMetrics() ?? { sizeP99Bytes: 0, nearCap: 0 }), ...gate.recordMetrics() }),
    },
  );

  if (gate.responseMetrics !== undefined) metrics.register('responses', gate.responseMetrics);

  const log = (line: string): void => (evidenceIo.log ?? ((text: string) => console.error(text)))(line);
  const handle: MCPackHandle = Object.freeze({
    destroy,
    stats: () => engine.stats(),
    getAnalytics: (options?: Parameters<MCPackHandle['getAnalytics']>[0]) => engine.getAnalytics(options),
    approvals,
    metrics: () => metrics.snapshot(),
  });

  // Once per start, and after every refusal above.
  if (servers.length > 0) for (const line of unknownRoleNameLines(writtenRoles, serverIds, toolNames)) log(line);

  return Object.freeze({
    gate,
    engine,
    runtime,
    roleOf,
    handle,
    config: Object.freeze({ ...config }),
    mode,
    enforcement,
    enforcementResults,
    identity,
    stdioPrincipal,
    stdio,
    keyProvider,
    rulebook,
    policyHash: rulebookHash,
    riskEngine,
    developer,
    holdEvents,
    manifest: sealed,
    roles: writtenRoles,
    toolSources,
    toolNames,
    fingerprint,
    evidenceProfile,
    recordsEvidence,
    journal,
    metrics,
  });
}

/**
 * The approval queue of a closing copy with a journal (20-11a; draft §5.1
 * step 1): `decide` and `act` answer `journal_unavailable` before the
 * journal's guards look at anything (the approver API's 503), as a draining
 * copy does. Without a journal the gate's own queue checks first. Reads are
 * unchanged.
 */
function guardClosing(queue: ApprovalQueue, gate: Gate): ApprovalQueue {
  return Object.freeze({
    list: (approver, filter) => queue.list(approver, filter),
    get: (approver, holdId) => queue.get(approver, holdId),
    decide: (approver, holdId, request) => (gate.isClosing() ? Promise.resolve(DRAINING_APPROVAL) : queue.decide(approver, holdId, request)),
    deadLetters: (operator, filter) => queue.deadLetters(operator, filter),
    deadLetter: (operator, holdId) => queue.deadLetter(operator, holdId),
    act: (operator, holdId, action) => (gate.isClosing() ? Promise.resolve(DRAINING_APPROVAL) : queue.act(operator, holdId, action)),
  } satisfies ApprovalQueue);
}

/**
 * The approval queue of a watch copy (21A-20; contracts draft 2.6, A-14, B-21A-13): `decide` and `act` answer
 * `watch_mode` before anything is read or written (the approver API's 409), for a call hold and a plan hold alike. A
 * hold an earlier enforce generation left is listed, and expires at its deadline; reads are unchanged.
 */
function guardWatch(queue: ApprovalQueue): ApprovalQueue {
  const refusal = Object.freeze({ ok: false as const, reason: 'watch_mode' as const });
  return Object.freeze({
    list: (approver, filter) => queue.list(approver, filter),
    get: (approver, holdId) => queue.get(approver, holdId),
    decide: () => Promise.resolve(refusal),
    deadLetters: (operator, filter) => queue.deadLetters(operator, filter),
    deadLetter: (operator, holdId) => queue.deadLetter(operator, holdId),
    act: () => Promise.resolve(refusal),
  } satisfies ApprovalQueue);
}

/**
 * The approval queue of a copy with a journal (19-08): `decide` and `act`
 * answer `journal_unavailable` while it drains (ADR-001 §4.7 item 10: it
 * stops deciding approvals), before anything is read or written. Reads
 * (19-12) catch up first, and are refused once the copy drains (the approver
 * API's 503).
 */
function guardDraining(queue: ApprovalQueue, slot: JournalSlot): ApprovalQueue {
  // 19-12 (ADR-001 §4.7 items 2 and 10): reads carry authority, so they catch up first; a superseded copy refuses them.
  const fresh = async (): Promise<void> => {
    if (!(await authorityRead(slot))) throw new Error(SUPERSEDED_READ);
  };
  return Object.freeze({
    list: async (approver, filter) => (await fresh(), queue.list(approver, filter)),
    get: async (approver, holdId) => (await fresh(), queue.get(approver, holdId)),
    decide: (approver, holdId, request) => (slot.draining === undefined ? queue.decide(approver, holdId, request) : Promise.resolve(DRAINING_APPROVAL)),
    deadLetters: async (operator, filter) => (await fresh(), queue.deadLetters(operator, filter)),
    deadLetter: async (operator, holdId) => (await fresh(), queue.deadLetter(operator, holdId)),
    act: (operator, holdId, action) => (slot.draining === undefined ? queue.act(operator, holdId, action) : Promise.resolve(DRAINING_APPROVAL)),
  } satisfies ApprovalQueue);
}

/**
 * Sealing (board Q3 (b); 19-FORMAT-DRAFT §5.3): in every mode (§2.9), outside
 * tests, an inline `config.rulebook` is refused (the rulebook goes in the
 * manifest), and so is a risk engine without a manifest.
 *
 * Runs right after the journal requirement and {@link assertStoreAllowed}:
 * with a rulebook or a risk engine, an injected store is
 * either the test store or neither memory nor process-shared, and without an
 * injected store there is a journal (19-07). So a memory or process-shared
 * store here is the test store, where inline rulebooks stay allowed (Phase
 * 18's tests); `store` undefined is the journal or a roles-only deployment.
 */
function assertSealed(input: {
  readonly rulebook: unknown;
  readonly riskEngine: unknown;
  readonly manifest: LoadedManifest | undefined;
  readonly store: StateStore | undefined;
}): void {
  const { store } = input;
  if (store !== undefined && (store.durability === 'memory' || store.sharing === 'process')) return;
  if (input.rulebook !== undefined) throw new Error(UNSEALED_RULEBOOK);
  if (input.riskEngine !== undefined && input.manifest === undefined) throw new Error(UNSEALED_RISK_ENGINE);
}

/** The hooks configured as code, each with the config path that configures it (§5.2 `hooks`). */
function codeHooks(
  config: MCPackConfig,
  identity: IdentitySnapshot,
  callerStatus: CallerStatusCheck | undefined,
  riskEngine: RiskEngine | undefined,
): { readonly hook: ManifestHook; readonly where: string }[] {
  const hooks: { hook: ManifestHook; where: string }[] = [];
  if (typeof config.roleMapping === 'function') hooks.push({ hook: 'roleMapping', where: 'config.roleMapping' });
  if (identity.resolver !== undefined) hooks.push({ hook: 'identityResolver', where: 'config.identity.resolver' });
  const person = [...identity.issuers.values()].findIndex((issuer) => 'resolver' in issuer.person);
  if (person >= 0) hooks.push({ hook: 'personResolver', where: `config.identity.issuers[${person}].person.resolver` });
  if (callerStatus !== undefined) hooks.push({ hook: 'callerStatus', where: 'config.callerStatus' });
  if (riskEngine !== undefined) hooks.push({ hook: 'riskEngine', where: 'config.riskEngine' });
  return hooks;
}

/** A config value's kind for a refusal, never the value itself: a webhook URL may carry credentials. */
function kindOf(value: unknown): string {
  if (value === null || value === undefined) return String(value);
  if (Array.isArray(value)) return 'an array';
  return typeof value === 'object' ? 'an object' : `a ${typeof value}`;
}

/** Subscriber names: what `createHoldEventDelivery` accepts (they key the stored delivery positions). */
const HOLD_EVENT_NAME_MAX = 128;

/**
 * `config.holdEvents` (ADR-004 decision 11; 18-15): `webhooks` and
 * `subscribers`, at least one in all, with `config.keys` (the webhook key
 * signs; the content key finds each event's hold). Each scope is a canonical
 * tenant and roles of `roles`; names are unique across both lists. No refusal
 * repeats a URL or a value, only config paths.
 */
function readHoldEvents(value: unknown, roles: RoleConfig | undefined, keys: boolean): HoldEventsSetup | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`MCPack: config.holdEvents must be an object { webhooks?, subscribers? }, but it is ${kindOf(value)}.`);
  }
  const options = readOptions(value, ['webhooks', 'subscribers'], 'config.holdEvents');
  const list = (raw: unknown, label: string): readonly unknown[] => {
    if (raw === undefined) return [];
    if (!Array.isArray(raw)) throw new Error(`MCPack: ${label} must be an array, but it is ${kindOf(raw)}.`);
    return [...(raw as unknown[])];
  };
  const webhookEntries = list(options.webhooks, 'config.holdEvents.webhooks');
  const subscriberEntries = list(options.subscribers, 'config.holdEvents.subscribers');
  if (webhookEntries.length + subscriberEntries.length === 0) {
    throw new Error('MCPack: config.holdEvents needs at least one webhook or subscriber.');
  }
  if (!keys) {
    throw new Error(
      webhookEntries.length > 0
        ? "MCPack: config.holdEvents.webhooks need the deployment's webhook key, which signs every delivery: set config.keys."
        : "MCPack: config.holdEvents needs config.keys: the delivery duty finds each event's hold under the content key.",
    );
  }
  const names = new Map<string, string>();
  const claim = (name: string, where: string): void => {
    const other = names.get(name);
    if (other !== undefined) {
      throw new Error(
        `MCPack: ${where} has the same name as ${other}; give each a distinct name (it keys the subscriber's delivery position).`,
      );
    }
    names.set(name, where);
  };
  const nameOf = (raw: unknown, where: string): string => {
    if (typeof raw !== 'string' || raw === '' || raw.length > HOLD_EVENT_NAME_MAX) {
      throw new Error(`MCPack: ${where}.name must be a non-empty string of at most ${HOLD_EVENT_NAME_MAX} characters.`);
    }
    return raw;
  };
  const scopeOf = (raw: unknown, where: string): HoldEventSubscriber['scope'] => {
    const scope = checkScope(raw, where);
    for (const role of scope.roles) {
      if (roles !== undefined && !Object.hasOwn(roles, role)) {
        throw new Error(`MCPack: ${where}.scope.roles names ${JSON.stringify(role)}, which is not a role in config.roles.`);
      }
    }
    return scope;
  };

  const webhooks = webhookEntries.map((entry, i) => {
    const where = `config.holdEvents.webhooks[${i}]`;
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new Error(`MCPack: ${where} must be an object { url, scope, name? }, but it is ${kindOf(entry)}.`);
    }
    const fields = readOptions(entry, ['url', 'scope', 'name'], where);
    const url = holdWebhookUrl(fields.url, `${where}.url`);
    const scope = scopeOf(fields.scope, where);
    // The default name is the origin only: a path may carry a secret, and the name is stored and reported.
    const name = fields.name === undefined ? `webhook ${url.origin}` : nameOf(fields.name, where);
    claim(name, where);
    return Object.freeze({ name, url, scope });
  });

  const subscribers = subscriberEntries.map((entry, i): HoldEventSubscriber => {
    const where = `config.holdEvents.subscribers[${i}]`;
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new Error(`MCPack: ${where} must be a HoldEventSubscriber { name, scope, deliver }, but it is ${kindOf(entry)}.`);
    }
    // Each field read once; the duty gets what was checked, whatever the object does later.
    const subscriber = entry as HoldEventSubscriber;
    const name = nameOf(subscriber.name, where);
    const scope = scopeOf(subscriber.scope, where);
    const deliver: unknown = subscriber.deliver;
    if (typeof deliver !== 'function') throw new Error(`MCPack: ${where}.deliver must be a function.`);
    claim(name, where);
    return Object.freeze({
      name,
      scope,
      deliver: (delivery: Parameters<HoldEventSubscriber['deliver']>[0], signal: AbortSignal) =>
        (deliver as HoldEventSubscriber['deliver']).call(subscriber, delivery, signal),
    });
  });

  return Object.freeze({ webhooks: Object.freeze(webhooks), subscribers: Object.freeze(subscribers) });
}

/** `config.holdPrompt` (18-17): `'none'` (also when left out) or `'mrtr'`; anything else stops startup. */
function readHoldPrompt(value: unknown): 'none' | 'mrtr' {
  if (value === undefined || value === 'none') return 'none';
  if (value === 'mrtr') return 'mrtr';
  throw new Error(`MCPack: config.holdPrompt must be 'none' or 'mrtr', but it is ${describeValue(value)}.`);
}

/** `config.callerStatus`: a function, or undefined. */
function readCallerStatus(value: unknown): CallerStatusCheck | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'function') {
    throw new Error(
      `MCPack: config.callerStatus must be a function (principal, { tool, role }, signal) => Promise<boolean>, but it is ${describeValue(value)}.`,
    );
  }
  return value as CallerStatusCheck;
}

/**
 * `config.proofVerifiers`: an object with one function per tool, each tool in
 * the tool list with a rulebook `deadLetter` (a proof verifier only settles
 * that tool's dead letters). Copied into a frozen null-prototype object.
 * `upstreams`, proxy mode's server IDs, are for the hint on a name without one.
 */
function readProofVerifiers(
  value: unknown,
  names: readonly string[],
  upstreams: readonly string[],
  rulebook: NormalisedRulebook | undefined,
): Readonly<Record<string, ProofVerifier>> | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`MCPack: config.proofVerifiers must be an object with a ProofVerifier per tool, but it is ${describeValue(value)}.`);
  }
  const verifiers = Object.create(null) as Record<string, ProofVerifier>;
  const served = new Set(names);
  for (const tool of Object.keys(value)) {
    const verifier = (value as Record<string, unknown>)[tool];
    if (!served.has(tool)) {
      throw new Error(`MCPack: config.proofVerifiers names ${JSON.stringify(tool)}, which is not a tool${fullNameHint(tool, upstreams, served)}.`);
    }
    if (rulebook === undefined || !Object.hasOwn(rulebook.tools, tool) || rulebook.tools[tool]!.deadLetter === undefined) {
      throw new Error(
        `MCPack: config.proofVerifiers[${JSON.stringify(tool)}] is set, but config.rulebook.tools[${JSON.stringify(tool)}] ` +
          'has no deadLetter; a proof verifier only settles that tool\'s dead letters.',
      );
    }
    if (typeof verifier !== 'function') {
      throw new Error(`MCPack: config.proofVerifiers[${JSON.stringify(tool)}] must be a function, but it is ${describeValue(verifier)}.`);
    }
    verifiers[tool] = verifier as ProofVerifier;
  }
  return Object.freeze(verifiers);
}

/**
 * `config.developerApprover` (ADR-004 decision 10; D-18-21): `principal`, a
 * static principal configuration whose role is one of `roles`, and
 * `tokenFile`, a non-empty path. Refused for a deployment that serves HTTP
 * (`identity.resources.mcp` set): never for HTTP in enforce mode.
 */
function readDeveloperApprover(value: unknown, roles: RoleConfig | undefined, identity: IdentitySnapshot): DeveloperApprover | undefined {
  if (value === undefined) return undefined;
  const options = readOptions(value, ['principal', 'tokenFile'], 'config.developerApprover');
  if (identity.resources.mcp !== undefined) {
    throw new Error(
      'MCPack: config.developerApprover is never enabled for a deployment that serves HTTP, in watch or enforce mode ' +
        '(identity.resources.mcp is set); approvers there present verified tokens.',
    );
  }
  const raw = options.principal;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error(
      `MCPack: config.developerApprover.principal must be a static principal ({ issuer, subject, tenant, userKey, role }), but it is ${describeValue(raw)}.`,
    );
  }
  // Each field read once, into a copy that is checked and used.
  const config = { ...(raw as StaticPrincipalConfig) };
  try {
    validateStaticConfig(config, roles);
  } catch (error: unknown) {
    throw new Error(`MCPack: config.developerApprover.principal: ${(error as Error).message.replace(/^MCPack: /, '')}`);
  }
  const tokenFile = options.tokenFile;
  if (typeof tokenFile !== 'string' || tokenFile === '') {
    throw new Error(`MCPack: config.developerApprover.tokenFile must name the token file, but it is ${describeValue(tokenFile)}.`);
  }
  return Object.freeze({ principal: createStaticPrincipal(config), role: config.role, tokenFile });
}

/**
 * Contracts draft 5.3, "Hold limits" 4 (vector HS): every tool whose rule can hold (a `hold` in its rule; every tool when a
 * risk engine is configured) must have a largest stored hold, with the longest configured role as caller's and approver's
 * and the rule's alternates, within the journal's record limit. Else startup is refused, so the hold admission checks at
 * its largest is only a guard.
 */
function assertHoldsFit(
  names: readonly string[],
  roles: readonly string[],
  rulebook: NormalisedRulebook | undefined,
  riskEngine: boolean,
): void {
  for (const tool of names) {
    const rule = rulebook !== undefined && Object.hasOwn(rulebook.tools, tool) ? rulebook.tools[tool] : undefined;
    if (rule?.hold === undefined && !riskEngine) continue;
    const bytes = holdFitBytes(tool, roles, rule?.hold?.alsoApprovedBy ?? []);
    if (bytes > PERSISTED_LIMITS.recordBytes) {
      throw new Error(
        `MCPack: config.rulebook.tools[${JSON.stringify(tool)}]: a hold of this tool might not fit the journal's record limit ` +
          `(${bytes} bytes at its largest); shorten its role names or list fewer alsoApprovedBy roles.`,
      );
    }
  }
}

/**
 * `config.riskEngine`: an object with string `name` and `version` (1 to 64 UTF-8 bytes, no lone surrogate) and an
 * `evaluateCall` function, read once into a frozen copy (contracts draft 5.3, "Bounded at their source"). Decisions,
 * records and the fingerprint use the copy, so a getter can't put a name no check saw into any of them. The built-in
 * rule engine is already frozen and is returned as it is, so it keeps its own standing.
 */
function readRiskEngine(value: unknown): RiskEngine | undefined {
  if (value === undefined) return undefined;
  const engine = value as Partial<RiskEngine> | null;
  const shape = (): never => {
    throw new Error(
      'MCPack: config.riskEngine must be an object with string name and version and an evaluateCall function ' +
        'and, when given, an evaluateResponse function.',
    );
  };
  if (typeof engine !== 'object' || engine === null) return shape();
  // Each field is read exactly once; a getter or trap that throws is refused without the engine's own error text.
  const read = <K extends keyof RiskEngine>(field: K) =>
    readOnce(engine, field, `config.riskEngine.${field}`) as RiskEngine[K] | undefined;
  const name = read('name');
  const version = read('version');
  const evaluateCall = read('evaluateCall');
  const evaluatePlan = read('evaluatePlan');
  const evaluateResponse = read('evaluateResponse');
  if (typeof name !== 'string' || typeof version !== 'string' || typeof evaluateCall !== 'function') return shape();
  if (evaluatePlan !== undefined && typeof evaluatePlan !== 'function') return shape();
  if (evaluateResponse !== undefined && typeof evaluateResponse !== 'function') return shape();
  for (const [field, text] of [['name', name], ['version', version]] as const) {
    const bytes = Buffer.byteLength(text, 'utf8');
    if (bytes < 1 || bytes > PERSISTED_LIMITS.ruleIdBytes || hasLoneSurrogate(text)) {
      throw new Error(`MCPack: config.riskEngine.${field} must be 1 to ${PERSISTED_LIMITS.ruleIdBytes} UTF-8 bytes without a lone surrogate.`);
    }
  }
  if (isBuiltInRuleEngine(engine as RiskEngine)) return engine as RiskEngine;
  return Object.freeze({
    name,
    version,
    evaluateCall: (ctx: CallContext, signal: AbortSignal) => evaluateCall.call(engine, ctx, signal),
    ...(evaluatePlan === undefined ? {} : { evaluatePlan: (ctx: PlanContext, signal: AbortSignal) => evaluatePlan.call(engine, ctx, signal) }),
    ...(evaluateResponse === undefined ? {} : { evaluateResponse: (ctx: ResponseContext, signal: AbortSignal) => evaluateResponse.call(engine, ctx, signal) }),
  });
}

/** `config.keys` as a provider: a `KeyProvider` as given, config fields through `configKeyProvider`. */
function resolveKeyProvider(keys: DeploymentKeysConfig | KeyProvider | undefined): KeyProvider | undefined {
  if (keys === undefined) return undefined;
  if (typeof keys === 'object' && keys !== null && typeof (keys as Partial<KeyProvider>).load === 'function') {
    return keys as KeyProvider;
  }
  return configKeyProvider(keys as DeploymentKeysConfig);
}

/** What the gate reads after startup: the key rings (content, request, requestState of 18-17, principal of 19-05) and the upstream binding (21B draft §5.5). */
type KeySlot = {
  binding?: UpstreamBinding;
  ring?: LoadedKeyRing;
  request?: LoadedKeyRing;
  requestState?: LoadedKeyRing;
  principal?: LoadedKeyRing;
  /** The older principal key under which this start found live sessions ({@link olderSessionKey}): the gate reads a person's session under it too. */
  olderSessionKey?: string;
};

/** Each assembled gate's key slot, filled by {@link startAssembled}. */
const CONTENT_KEY_SLOTS = new WeakMap<Gate, KeySlot>();

/**
 * Each proxy upstream's values, by its ID: the environment it was started with (21A-03; draft §1.7), its secret files
 * (21A-13a; draft §1.3) and an HTTP one's CA file's bytes (21B contracts §5.4). Kept from assembly only until the
 * fingerprint and the binding are made (they hold them keyed, never as a value), then dropped.
 */
const SERVER_VALUES = new WeakMap<Gate, ReadonlyMap<string, ServerValues>>();

const serverValues = ({ forwardedEnv, secrets, ca }: ServerInput): ServerValues => ({
  ...(forwardedEnv === undefined ? {} : { forwardedEnv }),
  ...(secrets === undefined ? {} : { secretFiles: secrets }),
  ...(ca === undefined ? {} : { upstreamCa: ca }),
});

/** The most names that one line about a role lists. */
const UNKNOWN_NAMES_SHOWN = 10;

/**
 * Proxy mode: one operator line for each role that names a tool nobody has, once per start. It refuses nothing. For a
 * name that a tool server lists without its ID, the line says the full name to write.
 */
function unknownRoleNameLines(roles: RoleConfig | undefined, serverIds: readonly string[], tools: ReadonlySet<string>): string[] {
  const lines: string[] = [];
  for (const [role, entry] of Object.entries((roles ?? {}) as Readonly<Record<string, RoleEntryV2>>)) {
    if (entry.tools === '*') continue;
    // A '<id>.*' entry is checked by the role snapshot: it names a configured server.
    const unknown = [...new Set(entry.tools)].filter((name) => !tools.has(name) && !name.endsWith('.*'));
    if (unknown.length === 0) continue;
    const shown = unknown.slice(0, UNKNOWN_NAMES_SHOWN).map((name) => {
      const full = fullNamesOf(name, serverIds, tools);
      return `${jsonForDisplay(name)}${full.length === 0 ? '' : ` (write ${full.map((each) => jsonForDisplay(each)).join(' or ')})`}`;
    });
    const more = unknown.length - shown.length;
    lines.push(
      `MCPack: role ${jsonForDisplay(role)} lists names that no tool has: ${shown.join(', ')}${more === 0 ? '' : ` and ${more} more`}.`,
    );
  }
  return lines;
}

/** Proxy mode's servers, each with its tools under its own names. */
function serversOf(input: AssembleInput): readonly (ServerInput & { readonly listed: readonly ToolDefinition[] })[] {
  const { upstream } = input;
  if (upstream === undefined) return [];
  return 'id' in upstream ? [{ ...upstream, listed: input.listed ?? input.toolDefinitions }] : upstream;
}

/** The route of the fingerprint and the binding: an HTTP upstream's own, a stdio upstream's command line, else none. */
function upstreamRoute(upstream: ServerInput): { readonly route?: NonNullable<ToolSource['route']> } {
  // Own members only: nothing inherited gives an upstream a route, a command or a working directory.
  if (Object.hasOwn(upstream, 'http')) return { route: upstream.http! };
  if (!Object.hasOwn(upstream, 'command')) return {};
  return {
    route: Object.freeze({
      command: upstream.command!,
      args: Object.freeze([...(upstream.args ?? [])]),
      env: Object.freeze([...(upstream.env ?? [])]),
      ...(Object.hasOwn(upstream, 'cwd') && upstream.cwd !== undefined ? { cwd: upstream.cwd } : {}),
    }),
  };
}

/**
 * The evidence member of the fingerprint (draft §1.7, A-27, A-32): the sink's name and `destination` (and, for
 * MCPack's own file sink, its directory), the checkpoint store's `destination`, whether `config.evidence.sink` was
 * given and the store's `location`, the effective D9 limits and the effective durable wait. Null without a journal.
 * A default sink is the reference file sink under `<journal.dir>/evidence`, built as {@link openJournal} builds it.
 *
 * @internal
 */
export function evidenceFingerprint(assembled: Pick<Assembled, 'gate' | 'journal'>): EvidenceFingerprint | null {
  const journal = assembled.journal;
  if (journal === undefined) return null;
  const declared = journal.evidence.config.sink;
  const sink = declared ?? fileEvidenceSink({ dir: join(journal.config.dir, 'evidence') });
  return Object.freeze({
    sink: Object.freeze({ name: sink.name, destination: sink.destination, directory: fileSinkDirectory(sink) ?? null }),
    checkpoints: Object.freeze({
      destination: sink.checkpoints?.destination ?? null,
      declared: declared !== undefined,
      location: sink.checkpoints?.location ?? null,
    }),
    d9: Object.freeze({
      bufferLimitBytes: journal.evidence.buffer.limitBytes,
      reserveFreeBytes: EVIDENCE_IO.get(assembled.gate)?.reserveFreeBytes ?? RESERVE_FREE_BYTES,
    }),
    durableWaitTimeoutMs: journal.config.durableWaitTimeoutMs,
  });
}

/** The hold-event duty of one assembly: the gate's store, the duty once started, and whether the handle was destroyed. */
interface HoldEventSlot {
  readonly store: StateStore;
  delivery?: HoldEventDelivery;
  destroyed: boolean;
}

/** Each assembled gate's hold-event slot, filled by {@link startAssembled}. */
const HOLD_EVENT_SLOTS = new WeakMap<Gate, HoldEventSlot>();

// ─── Shutdown (20-11a; 20-CONTRACTS-DRAFT §5.1) ─────────────────────────────────

/**
 * `handle.destroy()`'s bound when none is given (draft §5.1; open item 1).
 *
 * @since v2.0 (Phase 20)
 */
export const DEFAULT_DESTROY_TIMEOUT_MS = 5_000;

/** The largest `timeoutMs` (draft §5.1). @since v2.0 (Phase 20) */
export const MAX_DESTROY_TIMEOUT_MS = 600_000;

/**
 * The operator line when `destroy()` was given an invalid `timeoutMs`
 * (draft §5.1) **[DOCUMENTED]**.
 *
 * @since v2.0 (Phase 20)
 */
export const DESTROY_INVALID_TIMEOUT_LINE = `MCPack: destroy() was given an invalid timeoutMs; it used ${DEFAULT_DESTROY_TIMEOUT_MS} ms.`;

/**
 * Why `createApproverListener()` is refused once `destroy()` was called (20-11a).
 *
 * @since v2.0 (Phase 20)
 */
export const LISTENER_AFTER_DESTROY = 'MCPack: handle.destroy() was called; this copy starts no approver listener.';

/** The operator line when a step of the shutdown failed (draft §5.1: it is logged, and the next step runs). */
export function shutdownStepFailedLine(step: string, error: unknown): string {
  return `MCPack: at shutdown, ${step} failed (${error instanceof Error ? error.message : describeValue(error)}); the shutdown went on.`;
}

/** One assembly's shutdown state. */
interface ShutdownState {
  /** The first `destroy()` call's promise. */
  promise?: Promise<void>;
  /** Every approver listener `createApproverListener()` returned (closing one twice is harmless). */
  readonly listeners: Set<MCPackApproverListener>;
  /** Tool calls dispatched to the backend that haven't answered (19-08's count; 20-11a: with or without a journal). */
  readonly dispatched: WorkCount;
  /** Every caller's answer that hasn't left this process (22-23). */
  readonly answers: Answers;
}

/** Each assembled gate's shutdown state. */
const SHUTDOWNS = new WeakMap<Gate, ShutdownState>();

/** What the shutdown works on: one assembly's parts. */
interface ShutdownContext {
  readonly gate: Gate;
  readonly engine: MCPackEngine;
  readonly eventSlot: HoldEventSlot;
  readonly shutdown: ShutdownState;
  readonly journalSlot: JournalSlot | undefined;
  /** The journal's own close bound (`durableWaitTimeoutMs`), with a journal. */
  readonly journalBoundMs?: number | undefined;
  readonly backend: ToolBackend;
  readonly log: (line: string) => void;
}

/**
 * `destroy()`'s option (draft §5.1): `undefined`, or an object with no key
 * but `timeoutMs`, a whole number from 0 to 600,000 (absent: the default).
 * Anything else, a getter or proxy that throws included, logs
 * {@link DESTROY_INVALID_TIMEOUT_LINE} and uses the default. Never throws.
 */
function readDestroyTimeout(options: unknown, log: (line: string) => void): number {
  if (options === undefined) return DEFAULT_DESTROY_TIMEOUT_MS;
  let value: unknown;
  let valid = false;
  try {
    if (typeof options === 'object' && options !== null && !Array.isArray(options) && Reflect.ownKeys(options).every((key) => key === 'timeoutMs')) {
      value = (options as { readonly timeoutMs?: unknown }).timeoutMs;
      valid = value === undefined || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= MAX_DESTROY_TIMEOUT_MS);
    }
  } catch {
    valid = false;
  }
  if (valid) return value === undefined ? DEFAULT_DESTROY_TIMEOUT_MS : (value as number);
  log(DESTROY_INVALID_TIMEOUT_LINE);
  return DEFAULT_DESTROY_TIMEOUT_MS;
}

/**
 * Waits for `work` until `deadline` (steady clock): true when it succeeded
 * first, false when the deadline came first (a failure after it isn't
 * waited for). When it failed first, rejects with its error, so the
 * {@link step} logs it. The timer is not unref'd: a shutdown in progress
 * keeps the process alive until its bound.
 */
async function within(deadline: number, work: Promise<unknown> | undefined): Promise<boolean> {
  if (work === undefined) return true;
  let failure: { readonly error: unknown } | undefined;
  const settled = work.then(
    () => true,
    (error: unknown) => {
      failure = { error };
      return true;
    },
  );
  const left = deadline - performance.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = left <= 0 ? Promise.resolve(false) : new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(false), left)));
  const done = await Promise.race([settled, expired]).finally(() => clearTimeout(timer));
  if (done && failure !== undefined) throw failure.error;
  return done;
}

/** Run one step; a failure is logged and the shutdown goes on (draft §5.1 "Never rejects, never throws"). */
async function step(c: ShutdownContext, what: string, run: () => unknown): Promise<void> {
  try {
    await run();
  } catch (error: unknown) {
    c.log(shutdownStepFailedLine(what, error));
  }
}

/**
 * Step 1, stop taking work (draft §5.1), at once: the closing flag; hold-event
 * delivery stopped for good; the gate's and the engine's timers; every
 * approver listener closed; the events, sweep and compaction duties given up
 * (the listener's goes with its listener). Nothing is awaited here: the stops
 * are returned, for step 8.
 */
function stopTakingWork(c: ShutdownContext): Promise<void>[] {
  c.gate.startClosing();
  // 22-23: a copy that closes already leaves; a drain would end the process under its caller.
  c.journalSlot?.endHandoverWatch?.();
  c.eventSlot.destroyed = true;
  const stops: Promise<void>[] = [];
  const begin = (what: string, stop: () => Promise<unknown> | undefined): void => {
    try {
      const stopping = stop();
      if (stopping !== undefined) stops.push(stopping.then(() => undefined, (error: unknown) => c.log(shutdownStepFailedLine(what, error))));
    } catch (error: unknown) {
      c.log(shutdownStepFailedLine(what, error));
    }
  };
  begin('stopping hold-event delivery', () => c.eventSlot.delivery?.stop());
  begin("stopping the gate's timers", () => void c.gate.destroy());
  begin("stopping the engine's timers", () => void c.engine.destroy());
  for (const listener of c.shutdown.listeners) begin('closing the approver listener', () => listener.close());
  const duties = c.journalSlot?.duties;
  if (duties !== undefined) for (const name of ['events', 'sweep', 'compaction'] as const) begin(`giving up the ${name} duty`, () => duties.unregister(name));
  return stops;
}

/** Step 2's wait: the gate's work (calls, decisions, runs on approval), then every call dispatched to the backend. */
async function workIdle(c: ShutdownContext): Promise<void> {
  do {
    await c.gate.workIdle();
    await c.shutdown.dispatched.idle();
  } while (c.shutdown.dispatched.count > 0);
}

/**
 * Step 3 (draft §5.1): the clock records are handed to the store, then
 * every batch queued is flushed, `durable: false` ones included, so the
 * final drain, which reads only what is on disk, finds them.
 */
async function flushForDrain(slot: JournalSlot): Promise<void> {
  void slot.settleClock?.();
  await slot.store?.flush();
}

/**
 * How long past the journal's bound its close may still take: by then the store has stopped waiting for its write lock,
 * and only ends a flush and closes its files.
 */
const JOURNAL_CLOSE_GRACE_MS = 500;

/**
 * Why step 8 logs the journal's close as failed when a flush outlasts the journal's bound, as on a disk that doesn't
 * answer: {@link shutdownStepFailedLine}'s message for `closing the journal`.
 */
const JOURNAL_NOT_CLOSED =
  "it didn't finish within the shutdown's bound, as when the disk doesn't answer; this copy keeps the journal's locks until it does, or until the process ends";

/**
 * The journal's close (19-07; 19-14 CL-1): the clock records the gate logged
 * but hasn't written go to the store while it is still open (unless step 3
 * handed them over), so its close drain writes them; the store closes within
 * its own bound (`durableWaitTimeoutMs`), the wait for the clock records'
 * outcome ends with it, and every batch the store took is written first;
 * then the locks are released.
 *
 * 20-RV-4: before the locks are released, `released` is waited for (the
 * drain duty's release, which waits for the drain's last sink write and
 * checkpoint append, past the shutdown's deadline too): the duty's lock is
 * what keeps a second copy from writing to the same sink meanwhile. Within
 * the journal's own bound, `boundMs` from the start of the close, as §15.1
 * signs; past it the locks are released all the same.
 *
 * 20-RV-10: that wait comes before the store closes, and covers step 1's
 * duty stops (`stops`: the sweep's and events' too) as well: the release
 * reads the epoch record to zero the heartbeat, which a closed store refuses,
 * and a stop must not run under released locks. The store's close follows with
 * only the time left until `closeBy` (one deadline: §15.1's worst case, D plus
 * the journal's bound, holds under a double fault); when that is spent it stops
 * waiting for its write lock, fails what is queued and returns, as its own
 * bound does.
 *
 * `checked` (21C contracts §6.5) is waited for in the same way: the settlements of the answers the response hook was
 * asked about. Those of one person take turns, so at the end of step 2 most of them aren't queued yet, and a closed store
 * takes no more. With D = 0 nothing else waits for them. What isn't settled when the bound is over is withheld.
 *
 * A flush can't be given up: until the disk answers, its bytes may still land in the journal. So the close isn't cut
 * short: {@link JOURNAL_CLOSE_GRACE_MS} past the bound it is only waited for no longer, which the step logs, and the
 * locks go when the flush has ended, after the store's close as always. Another copy that took them sooner could write
 * where the flush still does.
 */
async function closeStore(slot: JournalSlot, released?: Promise<unknown>, boundMs = 0, stops: readonly Promise<void>[] = [], checked?: Promise<void>): Promise<void> {
  const closeBy = performance.now() + boundMs;
  const clockRecords = slot.settleClock?.();
  // 20-RV-10: the drain duty's release and step 1's duty stops are waited for first, so the release can still read the
  // epoch and zero the heartbeat (a surviving copy takes the duty at once), and no stop runs under the released locks.
  await within(closeBy, Promise.all([released, checked, ...stops]));
  // One deadline for step 8: the store closes in the time left, then stops waiting, as its own bound does.
  const closing = (async (): Promise<void> => {
    await slot.store?.close({ timeoutMs: Math.max(0, Math.floor(closeBy - performance.now())) }).catch(() => undefined);
    await clockRecords;
    slot.locks?.close();
  })();
  if (!(await within(closeBy + JOURNAL_CLOSE_GRACE_MS, closing))) throw new Error(JOURNAL_NOT_CLOSED);
}

/** Step 7's sink close (20-RV-10): called once nothing writes to the sink, unless `cancelled` first. */
interface SinkClose {
  cancelled: boolean;
  started: boolean;
  done: Promise<unknown>;
}

/**
 * Step 7's close, when step 7's wait ended before it did (20-RV-10): waited for until `by`, a failure thrown for
 * the step to log. Past `by` it is cancelled: a close not yet called is never called, and one running is reported,
 * since `destroy()` resolves without it.
 */
async function finishSinkClose(closing: SinkClose, by: number): Promise<void> {
  if (await within(by, closing.done)) return;
  closing.cancelled = true;
  throw new Error(closing.started ? "it didn't finish within the shutdown's bound" : "it was not called, as a sink write or the drain duty's release was still running");
}

/**
 * `handle.destroy()` (draft §5.1): the steps in order, the deadlines measured
 * from the call on the steady clock (D = `timeoutMs`). Never rejects.
 */
async function runShutdown(c: ShutdownContext, timeoutMs: number): Promise<void> {
  const start = performance.now();
  const runsBy = start + Math.floor(timeoutMs / 2);
  const drainBy = start + Math.floor((7 * timeoutMs) / 8);
  const endBy = start + timeoutMs;
  const slot = c.journalSlot;
  // Step 1: at once.
  const stops = stopTakingWork(c);
  // Step 2: runs on approval and dispatched calls, until the runs deadline.
  let idle = false;
  if (timeoutMs > 0) await step(c, 'waiting for the work in flight', async () => void (idle = await within(runsBy, workIdle(c))));
  // A response hook that still runs ends here, and its answer is settled as unchecked (21C contracts §6.5). Step 8 waits
  // for those settlements, inside the journal's bound.
  c.gate.endChecks();
  // Steps 3 to 5: the flush, the target and the final drain, when this copy holds the drain duty and has a sink. The
  // final drain owns its deadline (20-RV-4): it sends until then, and commits the position of a write the sink
  // acknowledged before it, even a moment after; the shutdown waits for it until start + D at most.
  const drain = slot?.drain;
  if (timeoutMs > 0 && drain !== undefined && slot?.sink !== undefined && slot.drainDuty?.held === true) {
    await step(c, 'the final drain', () => within(endBy, drain.finish({ deadline: drainBy, flush: () => flushForDrain(slot) })));
  }
  // 20-RV-4: steps 6 to 8 keep their order when the bound is spent. A step past start + D is no longer waited for,
  // but the next doesn't run under it: the drain duty's release waits for the drain's last sink write and checkpoint
  // append however long they take; the sink closes only after it, and the journal's locks wait for it within the
  // journal's own bound (the store's close writes every batch it took first).
  let released: Promise<unknown> | undefined;
  let late: SinkClose | undefined;
  if (slot !== undefined) {
    // Step 6: the drain stops (at most one checkpoint attempt, by start + D), then the drain duty is released.
    await step(c, 'stopping the evidence drain', () => within(endBy, drain?.stop({ deadline: endBy })));
    const releasing = slot.duties?.stop();
    await step(c, 'releasing the drain duty', () => within(endBy, releasing));
    // 20-RV-13: a checkpoint append still running (a lost or resigned duty's wait gave up on it) is waited for too.
    const quiet = Promise.allSettled([releasing, drain?.quiet(), ...(slot.checkpointAppends ?? [])]);
    released = quiet;
    // Step 7: the sink's close, once nothing writes to it, waited for until start + D. 20-RV-10: a close not finished
    // by then, called or waiting for a write, is waited for in step 8 within the journal's bound, its failure logged
    // as this step's; one not called by the end of that bound never is.
    const sink = slot.sink;
    if (sink !== undefined) {
      const closing: SinkClose = { cancelled: false, started: false, done: quiet.then(() => (closing.cancelled ? undefined : ((closing.started = true), sink.close()))) };
      await step(c, 'closing the evidence sink', async () => {
        if (!(await within(endBy, closing.done))) late = closing;
      });
    }
  }
  // Step 8: nothing is recorded from here on; step 1's duty stops, and settlements the disk or another copy still holds
  // up (once the store closes, one that lost can't be made again), until start + D, but a compaction in progress to its
  // end; then the journal and the backend close together, each within its own bound.
  c.gate.stopRecording();
  await within(endBy, Promise.all([...stops, c.gate.settlementsIdle()]));
  await step(c, 'waiting for the compaction in progress', () => slot?.compaction?.inProgress());
  const closeBy = performance.now() + (c.journalBoundMs ?? 0);
  await Promise.all([
    slot === undefined ? undefined : step(c, 'closing the journal', () => closeStore(slot, released, c.journalBoundMs, stops, c.gate.checksSettled())),
    late === undefined ? undefined : step(c, 'closing the evidence sink', () => finishSinkClose(late!, closeBy)),
    step(c, 'closing the backend', () => c.backend.close?.()),
  ]);
  // Step 9 (22-23): the answers made leave the process, until start + D, and no longer than a caller that doesn't read is
  // waited for. Last, so that no reader keeps the journal's locks from the next copy. A tool still running past step 2's
  // deadline has no answer to wait for; what the closes settled (a decision's batch) is being written one turn later.
  if (timeoutMs > 0) {
    if (!idle) await new Promise<void>((resolve) => setImmediate(resolve));
    await within(Math.min(endBy, performance.now() + ANSWER_WAIT_MS), c.shutdown.answers.left(!idle));
  }
  // A drain waits for them itself (startDrain).
  if (slot?.draining === undefined) c.shutdown.answers.end();
}

// ─── The journal (19-07) ────────────────────────────────────────────────────────

/** §11.1 "Journal missing" (board Q1 (b)). @since v2.0 (Phase 19) */
export const JOURNAL_REQUIRED =
  'MCPack: config.journal.dir is required when a rulebook or a risk engine is configured, in watch and enforce mode: quotas, holds and evidence are kept on disk.';

/** `config.evidence.enableCheckpointsAtSeq` with a sink that keeps no checkpoints (19-13). @since v2.0 (Phase 19) */
export const ENABLE_CHECKPOINTS_NEEDS_STORE =
  'MCPack: config.evidence.enableCheckpointsAtSeq confirms a checkpoint store, but config.evidence.sink keeps no checkpoints (it has no checkpoints store).';

/** A journal records the deployment's generation and manifest hash (§5.3: with a journal, the manifest is required). @since v2.0 (Phase 19) */
export const JOURNAL_NEEDS_MANIFEST =
  "MCPack: config.journal needs config.manifest: the journal records the deployment's configuration generation and manifest hash. See docs/manifest.md.";

/** The journal's chains and evidence pseudonyms are keyed. @since v2.0 (Phase 19) */
export const JOURNAL_NEEDS_KEYS =
  "MCPack: config.journal needs config.keys: the journal's hash setting names the content and principal keys, and its evidence is keyed with them.";

/** An offline command or a switching copy holds the presence lock exclusively. @since v2.0 (Phase 19) */
export const PRESENCE_BUSY =
  'MCPack: the journal is in use by an offline command (mcpack journal …) or a copy switching keys; start again when it has finished.';

/** The role-only startup notice (board Q1 (b)): logged once per process. @since v2.0 (Phase 19) */
export const NO_JOURNAL_NOTICE = 'MCPack: no journal configured: decisions are not recorded.';

/** How long startup waits for the shared presence lock, and how often it tries (19-08: `waitForLock`). */
const PRESENCE_WAIT_MS = 10_000;
const PRESENCE_RETRY_MS = 50;

/**
 * §11.2 "Copy draining" **[DOCUMENTED]** (19-08; ADR-001 §4.7 item 10):
 * logged once when a copy reads a higher configuration generation.
 *
 * @since v2.0 (Phase 19)
 */
export function drainingLine(newer: number, mine: number, runs: number): string {
  return (
    `MCPack: generation ${newer} started; this copy (generation ${mine}) stops taking new calls, ` +
    `finishes ${runs} ${runs === 1 ? 'run' : 'runs'} in flight, and exits.`
  );
}

/** The rule a draining copy's refusals record (19-08): a higher generation, or a newer version (22-23), decides now. @since v2.0 (Phase 19) */
export const SUPERSEDED_RULE = 'journal.superseded';

/**
 * A drained copy's exit code (19-08): EX_TEMPFAIL, so a client or supervisor
 * that restarts failed servers starts it again with the current configuration.
 *
 * @since v2.0 (Phase 19)
 */
export const SUPERSEDED_EXIT_CODE = 75;

/** A decision or dead-letter action on a draining copy (§10 `journal_unavailable`; the approver API's 503). */
const DRAINING_APPROVAL = Object.freeze({ ok: false as const, reason: 'journal_unavailable' as const });

let noJournalNoticed = false;

/** `config.journal` (§6.1): an object with an absolute `dir` and the optional keys in range; anything else is refused. */
function readJournalConfig(value: unknown): ResolvedJournalConfig | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(
      `MCPack: config.journal must be an object { dir, durableWaitTimeoutMs?, fsyncBudgetCeilingMs?, fsyncProbe? }, but it is ${describeValue(value)}.`,
    );
  }
  const options = readOptions(value, ['dir', 'durableWaitTimeoutMs', 'fsyncBudgetCeilingMs', 'fsyncProbe'], 'config.journal');
  const dir = options.dir;
  if (typeof dir !== 'string' || !isAbsolute(dir)) {
    throw new Error(`MCPack: config.journal.dir must be an absolute path, but it is ${typeof dir === 'string' ? JSON.stringify(dir) : describeValue(dir)}.`);
  }
  const wait = options.durableWaitTimeoutMs ?? DEFAULT_DURABLE_WAIT_TIMEOUT_MS;
  if (typeof wait !== 'number' || !Number.isSafeInteger(wait) || wait < 100 || wait > 60_000) {
    throw new Error(`MCPack: config.journal.durableWaitTimeoutMs must be a whole number of milliseconds from 100 to 60000, but it is ${describeValue(wait)}.`);
  }
  const ceiling = options.fsyncBudgetCeilingMs ?? DEFAULT_FSYNC_BUDGET_CEILING_MS;
  if (typeof ceiling !== 'number' || !Number.isFinite(ceiling) || ceiling < 1 || ceiling > 10_000) {
    throw new Error(`MCPack: config.journal.fsyncBudgetCeilingMs must be a number of milliseconds from 1 to 10000, but it is ${describeValue(ceiling)}.`);
  }
  const probe = options.fsyncProbe ?? 'startup';
  if (probe !== 'startup' && probe !== 'off') {
    throw new Error(`MCPack: config.journal.fsyncProbe must be 'startup' or 'off', but it is ${describeValue(probe)}.`);
  }
  return Object.freeze({ dir, durableWaitTimeoutMs: wait, fsyncBudgetCeilingMs: ceiling, fsyncProbe: probe });
}

/** What startAssembled fills in for one journal. @since v2.0 (Phase 19) */
export interface JournalSlot {
  store?: FileStateStore;
  locks?: LockProvider;
  probe?: FsyncProbeResult | null;
  /**
   * 19-14 (CL-1): hands the clock records the gate logged but hasn't written
   * to the store before it closes; resolves within the close deadline. Set by
   * `assemble`.
   */
  settleClock?: () => Promise<void>;
  /** Evidence (19-09): the store's FileOps (statfs), whether startup wrote a gap, the drain and the sink. */
  fileOps?: ReturnType<typeof createFileOps>;
  startupGap?: boolean;
  drain?: EvidenceDrain;
  sink?: EvidenceSink;
  /** Checkpoints (19-13): the hash setting this copy writes under, and the store's latest once startup extended it. */
  setting?: HashSetting;
  anchored?: Checkpoint | null;
  anchorAppended?: { readonly count: number; readonly lastSeq: number | null };
  /** 20-04 (carry 11): the one-time confirmation this copy verified but didn't write (it skipped the extend), until it does. */
  confirmation?: { readonly seq: number; readonly evidenceSeq: number } | null;
  /** 20-04: whether a failed attempt at {@link JournalSlot.confirmation} was logged since this copy last claimed the drain duty. */
  confirmationLogged?: boolean;
  /** 20-04: the attempt at {@link JournalSlot.confirmation} in flight: the duty's start and a send cycle share it. */
  confirmationWrite?: Promise<void>;
  /** Set once a higher configuration generation was read (19-08), or a newer version takes the journal over (22-23): the copy drains, then exits. */
  draining?: { readonly done: Promise<void> };
  /** Ends this copy's looks for a newer version (22-23). */
  endHandoverWatch?: () => void;
  /** Single duties (19-12): this copy's duties, the drain duty as the drain and its checkpoints see it, and the listener's. */
  duties?: Duties;
  drainDuty?: DutyHandle;
  eventsDuty?: DutyHandle;
  /** The sweep duty's work, and the fence the gate's sweep commits carry (19-FIX-duties I-2, N-3). */
  sweepDuty?: SweepDuty;
  /** What this copy remembers of session records that nobody can read (21C): the startup check's line, and the sweep's. */
  unreadableSessions?: UnreadableSessions;
  /** Checkpoint appends in flight (19-12): the drain duty is released only once they settled. */
  checkpointAppends?: Set<Promise<unknown>>;
  /** Whether this copy has an approver listener (one per copy with duties). */
  approverListener?: boolean;
  /** The default compaction duty (19-15) and this copy's startup switch, if one ran. */
  compaction?: CompactionDuty;
  switchReport?: SwitchReport;
}

/** Each assembled gate's journal slot. */
const JOURNAL_SLOTS = new WeakMap<Gate, JournalSlot>();

export { APPROVER_SOCKET_UNDER_TMPDIR };

/** `socketPath` as the caller gave it to `createApproverListener`, when it is a string; any other shape is the listener's to refuse. */
function givenSocketPath(opts: unknown): string | undefined {
  const value = typeof opts === 'object' && opts !== null && Object.hasOwn(opts, 'socketPath') ? (opts as { socketPath?: unknown }).socketPath : undefined;
  return typeof value === 'string' && value !== '' && isAbsolute(value) ? value : undefined;
}

/** Each assembled gate's evidence seams (19-09; tests). */
const EVIDENCE_IO = new WeakMap<Gate, EvidenceIo>();

/** Each assembly's `copy` metrics. */
const COPY_STATES = new WeakMap<Gate, { startedAt: number }>();

/**
 * The store the gate holds from assembly on: it forwards to the file store
 * once {@link startAssembled} opens it, and refuses before. Its `clock` is the
 * file store's, so the gate reads the time recovery restored (D-19-18). Every
 * commit goes through D9 (19-09: {@link EvidenceBuffer.commit}).
 *
 * Exported for tests only (19-09: the forwarders are covered there); never
 * part of the public API.
 *
 * @since v2.0 (Phase 19)
 */
export function journalSlotStore(slot: JournalSlot, clock: GateClock, buffer: EvidenceBuffer): StateStore & { readonly clock: GateClock } {
  const real = (): FileStateStore => {
    if (slot.store === undefined) throw new Error("MCPack: internal: the journal isn't open yet.");
    return slot.store;
  };
  return Object.freeze({
    durability: 'durable' as const,
    sharing: 'host' as const,
    clock,
    open: async () => real().open(),
    get: async <T>(key: string, opts?: { readonly fresh?: boolean }) => real().get<T>(key, opts),
    getMany: async (keys: readonly string[], opts?: { readonly fresh?: boolean }) => real().getMany(keys, opts),
    commit: async (batch: Parameters<StateStore['commit']>[0], opts?: Parameters<StateStore['commit']>[1]) => {
      // A draining copy (19-08) starts nothing new: what lets a call run or holds it, and every approver decision,
      // dead-letter action and token-taking plan refusal that writes state, is refused `superseded` (21A-04's fence).
      if (slot.draining !== undefined && isFencedBatch(batch)) return Object.freeze({ ok: false as const, conflict: 'superseded' as const });
      return buffer.commit(real(), batch, opts);
    },
    scan: async function* (prefix: string, opts?: Parameters<StateStore['scan']>[1]) {
      yield* real().scan(prefix, opts);
    },
    close: async () => slot.store?.close(),
  });
}

/**
 * The operator line when clock records couldn't be written at a clean
 * shutdown (19-14; CL-1) **[DOCUMENTED]**: how many, and why.
 *
 * @since v2.0 (Phase 19)
 */
export function clockRecordsLostLine(lost: number, cause: 'failed' | 'timeout' | 'refused', timeoutMs: number): string {
  const them = lost === 1 ? 'it' : 'them';
  const why =
    cause === 'failed' ? 'the journal is in the failed state' : cause === 'timeout' ? `the journal didn't confirm ${them} within ${timeoutMs} ms` : `the journal refused ${them}`;
  return `MCPack: at shutdown, ${lost} clock alarm ${lost === 1 ? 'record' : 'records'} couldn't be written to the journal (${why}).`;
}

/**
 * At a clean shutdown, before the store closes (19-14; CL-1): the gate hands
 * its unwritten clock records to the store at once (synchronously, while it
 * is open), unless the store has failed; a loss is logged once.
 */
function settleClockRecords(gate: Gate, slot: JournalSlot, timeoutMs: number, log: ((line: string) => void) | undefined): Promise<void> {
  const failed = slot.store?.journalMetrics().state === 'failed';
  return gate.settleClockRecords({ timeoutMs, failed }).then((settled) => {
    if (settled.cause !== null) (log ?? ((line: string) => console.error(line)))(clockRecordsLostLine(settled.lost, settled.cause, timeoutMs));
  });
}

/** The shared presence lock, for the copy's lifetime (ADR-001 §4.7), waited for through `wait.ts` (19-08). */
/**
 * The startup warning when a switch can't be anchored outside the journal
 * (ADR-004 decision 9 "A sink without checkpoints can still switch") **[DOCUMENTED]**.
 *
 * @since v2.0 (Phase 19)
 */
export function unanchoredSwitchWarning(report: SwitchReport): string {
  return (
    `MCPack: warning: the journal switched from ${report.from.alg} with content key "${report.from.contentKeyId}" and principal key ` +
    `"${report.from.principalKeyId}" to ${report.to.alg} with "${report.to.contentKeyId}" and "${report.to.principalKeyId}", but the ` +
    "evidence sink keeps no checkpoints, so the switch isn't anchored outside the journal."
  );
}

/**
 * The startup warning when a switch closed running holds without their `uncertain` record (20-FIX-1;
 * {@link SwitchReport.unrecorded}): the old content key isn't loaded (neither active nor retired), or the record
 * couldn't be built (a hold ID that doesn't open, an execution that isn't running, a record that wouldn't fit the
 * old setting). The old principal key is named when the switch changed it too: a hold that an earlier change of that key
 * left under a still older one needs it. The holds are dead letters all the same **[DOCUMENTED]**.
 *
 * @since v2.0 (Phase 20)
 */
export function unrecordedSwitchWarning(report: SwitchReport): string {
  const n = report.unrecorded ?? 0;
  const changedPrincipal = report.from.principalKeyId === report.to.principalKeyId ? '' : `or the old principal key "${report.from.principalKeyId}" `;
  return (
    `MCPack: warning: the hash or key switch closed ${n} running ${n === 1 ? 'hold' : 'holds'} without an evidence record ` +
    `(the old content key "${report.from.contentKeyId}" ${changedPrincipal}isn't loaded, or the record couldn't be built).`
  );
}

/**
 * The startup warning when a switch ended holds or plans written before 21A without their `hold.legacy` or
 * `plan.legacy` record (21A-16b; {@link SwitchReport.legacyUnrecorded}): the old content key isn't loaded, the item names
 * its person under an older principal key than the journal's (a change of that key gives plans no new pseudonym), or the
 * record couldn't be built. They are ended all the same **[DOCUMENTED]**.
 *
 * @since v2.0 (Phase 21)
 */
export function legacyUnrecordedSwitchWarning(report: SwitchReport): string {
  const n = report.legacyUnrecorded ?? 0;
  return (
    `MCPack: warning: the hash or key switch ended ${n} ${n === 1 ? 'hold or plan' : 'holds and plans'} written before this version ` +
    `without an evidence record (the old content key "${report.from.contentKeyId}" isn't loaded, they were made under a principal key ` +
    `older than "${report.from.principalKeyId}", or the record couldn't be built).`
  );
}

async function takePresence(locks: LockProvider, waitMs = PRESENCE_WAIT_MS): Promise<void> {
  if (!(await waitForLock(() => locks.tryShared('presence'), { timeoutMs: waitMs, stepMs: PRESENCE_RETRY_MS }))) {
    // 22-23: a newer version may have begun, and be alone by now, since this start looked.
    throw new Error((await handoverHeld(locks)) ? HANDOVER_START_REFUSAL : PRESENCE_BUSY);
  }
}

/**
 * The drain (19-08; ADR-001 §4.7 item 10, T-M5): this copy read a `writer`
 * record with a higher configuration generation, or a newer version takes the
 * journal over (22-23, `journal/handover.ts`). It never goes back, also when
 * the newer version gives up. From now on it
 * takes no new gated call (generic refusal, rule {@link SUPERSEDED_RULE}),
 * writes nothing that lets a call run or holds it, and decides no approval or
 * dead-letter action (`journal_unavailable`). It logs `line`, given the runs in flight, finishes
 * the tool calls it already dispatched and every run on approval's outcome,
 * flushes and closes the journal, lets the callers read their answers (22-23), and exits ({@link SUPERSEDED_EXIT_CODE}):
 * two rulebooks must not decide side by side. A tool past its handler timeout
 * has its outcome (`uncertain`), so it holds the exit back only for the bound
 * its late answer gets (22-15).
 */
function startDrain(assembled: Assembled, journal: JournalSetup, slot: JournalSlot, line: (runs: number) => string): void {
  if (slot.draining !== undefined) return;
  slot.endHandoverWatch?.();
  // 19-12: a superseded copy gives up its duties at once (the listener among them); it takes none again.
  const resigning = slot.duties?.resign();
  const io = journal.io;
  const log = EVIDENCE_IO.get(assembled.gate)?.log ?? ((line: string) => console.error(line));
  // The tool calls the gate dispatched that haven't answered (19-08; counted with or without a journal since 20-11a).
  const { dispatched, answers } = SHUTDOWNS.get(assembled.gate)!;
  log(line(dispatched.count));
  const taken = assembled.gate.takenIdle();
  const done = (async (): Promise<void> => {
    try {
      // 22-23: what the gate took before this moment is refused, or dispatched and answered.
      await taken;
      // Every call and run has an outcome first: its tool's answer, or its handler timeout.
      while (assembled.gate.undecided() > 0) await new Promise((resolve) => setTimeout(resolve, io.drainPollMs ?? 50));
      // Every outcome is on disk before the exit, a late answer's too, within a bound: a settlement the journal's lock
      // holds back for good (21B, PR 5c) or a tool that never answers (22-15) must not keep this copy running. What is
      // left then is as after a crash; a call past its handler timeout is `uncertain`.
      await within(performance.now() + DEFAULT_DESTROY_TIMEOUT_MS + journal.config.durableWaitTimeoutMs, Promise.all([assembled.gate.runsIdle(), assembled.gate.outcomesIdle()]));
      // 20-11a (draft §5.1 "Other callers"): it has given up every duty, the drain's included, so there is no final
      // drain to send and no duty stop to wait for. 20-RV-4: the resignation is awaited first, within the journal's
      // bound (a duty stop still running then, such as a sink write that ignores its abort, isn't waited for longer).
      await within(performance.now() + journal.config.durableWaitTimeoutMs, resigning).catch(() => undefined);
      await assembled.handle.destroy({ timeoutMs: 0 });
      // 22-23: the locks are free now, so the next copy goes on while the callers read. What was asked before this moment
      // is answered or refused, and the answer has left this process, or its caller doesn't read.
      await within(performance.now() + ANSWER_WAIT_MS, answers.left());
    } finally {
      answers.end();
      (io.exit ?? ((code: number) => process.exit(code)))(SUPERSEDED_EXIT_CODE);
    }
  })();
  slot.draining = { done: done.catch(() => undefined) };
}

/** Proxy mode: what this copy's `start` evidence record says of the configuration (21D). Build and wrap mode write none. */
function startOf(config: Readonly<MCPackConfig>): Pick<WriterIdentity, 'start'> {
  const servers = stdioServers(config);
  return servers === undefined ? {} : { start: { stdioServers: servers, declaration: givenStatements(config.enforce) } };
}

/**
 * Open the journal (19-03's startup order, then 19-07's): the filesystem
 * check (nothing is created on a refused one), the directory, the look for a
 * newer version's batches ({@link lookForNewerFormat}), the lock files,
 * the look for a newer version that takes the journal over (22-23), the shared presence lock, the lock self-check, the fsync probe on the
 * store's own FileOps (an fsync error there fails the journal before
 * serving), then the store: recovery, the generation and fingerprint check,
 * and the `writer` record, in proxy mode with the `start` evidence record (21D).
 *
 * Checkpoints (19-13; ADR-001 §4.5), when the sink keeps them: the sink is
 * built here, the store's latest checkpoint is read before the store opens
 * (1, within 10 s), compared with the journal inside `open` before this
 * copy writes (2), and extended once the journal is open (3), all before the
 * drain sends anything.
 */
async function openJournal(assembled: Assembled, journal: JournalSetup, slot: JournalSlot, keys: DeploymentKeys, fingerprint: Digest): Promise<void> {
  const { config, io } = journal;
  const fileOps = createFileOps(io.raw);
  slot.fileOps = fileOps;
  await checkJournalFilesystem(config.dir, { fileOps, allowTmpfsForTests: io.allowTmpfsForTests === true });
  const dir = await prepareJournalDir(config.dir, { fileOps });
  // Before any lock: an older copy that a supervisor restarts for ever must take none from the newer one that writes here.
  const newer = await lookForNewerFormat(join(dir, JOURNAL_FILE), fileOps);
  if (newer !== null) throw newer;
  const locks = io.locks ?? (await openJournalLocks(dir, io.probe === undefined ? {} : { probe: io.probe }));
  slot.locks = locks;
  // 22-23: before the presence lock, so that starts that are repeated for ever never keep the newer version waiting.
  if (await handoverHeld(locks, io.handover?.confirmMs)) throw new Error(HANDOVER_START_REFUSAL);
  await takePresence(locks, io.presenceWaitMs);
  await (locks as { selfCheck?(): Promise<void> }).selfCheck?.();
  slot.probe = await probeFsync(dir, { fileOps, mode: config.fsyncProbe, ceilingMs: config.fsyncBudgetCeilingMs });
  const manifest = assembled.manifest!;
  const setting: HashSetting = { alg: 'sha384', contentKeyId: keys.content.active.id, principalKeyId: keys.principal.active.id };
  slot.setting = setting;
  // The sink (19-09: configured, else the reference file sink), built now: its checkpoint store is read before the journal opens.
  const sink = journal.evidence.config.sink ?? fileEvidenceSink({ dir: join(config.dir, 'evidence') });
  slot.sink = sink;
  // 21A-12b (draft §1.4, A-33): a reference file sink the deployment gave is checked, in both modes, before its checkpoint
  // store is read and before the drain starts: its directory, then the files it would read or append to first. (The
  // default sink is under the journal directory, which `owner` and `mode` judge in enforce mode.)
  if (journal.evidence.config.sink !== undefined) await fileSinkStartupCheck(sink)?.();
  const checkpointTimer = EVIDENCE_IO.get(assembled.gate)?.checkpointTimer;
  const readAnchor = async () =>
    sink.checkpoints === undefined
      ? undefined
      : await readStartupAnchor({
          store: sink.checkpoints,
          deployment: manifest.manifest.deployment.id,
          declared: journal.evidence.config.sink !== undefined,
          ...(checkpointTimer === undefined ? {} : { timer: checkpointTimer }),
          ...(journal.evidence.enableCheckpointsAtSeq === undefined ? {} : { enableAtSeq: journal.evidence.enableCheckpointsAtSeq }),
        });
  const log = EVIDENCE_IO.get(assembled.gate)?.log;
  let older: string | undefined;
  const makeStore = (startupCheck: Awaited<ReturnType<typeof readAnchor>>): FileStateStore =>
    createFileStateStore({
      dir,
      fileOps,
      locks,
      clock: journal.clock,
      setting,
      identity: { generation: manifest.manifest.deployment.generation, fingerprint, manifest: manifest.hash, mode: assembled.mode, enforcement: assembled.enforcement, ...startOf(assembled.config) },
      policyHash: assembled.policyHash ?? policyHash(null),
      durableWaitTimeoutMs: config.durableWaitTimeoutMs,
      ...(startupCheck === undefined ? {} : { startupCheck }),
      // 21C contracts §6.3: before this copy's writer record, so that a start it refuses stops no copy that serves, and
      // before a key switch is written.
      checkState: async (state, journalSetting) => {
        const unreadable: string[] = [];
        try {
          older = await checkSessionKeys(state, journal.clock, keys.principal, journalSetting.principalKeyId, (key) => unreadable.push(key));
        } finally {
          slot.unreadableSessions?.tell(unreadable);
        }
      },
      // Several copies (19-08): other copies' calls and denials reach this copy's analytics (19-11, D-19-33);
      // a higher generation drains this copy; a tail catch-up repaired counts as a gap record (§8).
      onCaughtUp: (records) => assembled.engine.analyticsView.applyJournal(records),
      onSuperseded: (generation) =>
        startDrain(assembled, journal, slot, (runs) => drainingLine(generation, manifest.manifest.deployment.generation, runs)),
      onGap: () => journal.evidence.buffer.countStartupGap(),
      ...(journal.io.flushStamps === undefined ? {} : { flushStamps: journal.io.flushStamps }),
      ...(log === undefined ? {} : { log }),
    });
  let anchor = await readAnchor();
  let store = makeStore(anchor);
  let report: RecoveryReport;
  let switching = false;
  try {
    report = await store.open();
  } catch (error: unknown) {
    if (!(error instanceof SwitchNeededError)) throw error;
    // 19-15 (ADR-001 §4.7 item 10, QA L12, RT-17): a switch runs alone. Never upgrade the shared presence lock: let
    // it go, ask for it exclusively, and read the journal's setting again on every busy retry.
    locks.release('presence');
    const got = await takePresenceForSwitch(locks, {
      setting,
      readSetting: () => readJournalSetting(join(dir, JOURNAL_FILE), fileOps),
      ...(io.switchWaitMs === undefined ? {} : { waitMs: io.switchWaitMs }),
    });
    if (got === 'switched') await takePresence(locks, io.presenceWaitMs);
    switching = got === 'exclusive';
    // A fresh read of the checkpoint store and a fresh store: the first open's observations are dropped with it.
    anchor = await readAnchor();
    store = makeStore(anchor);
    report = await store.open({ switching });
  }
  slot.store = store;
  const keySlot = CONTENT_KEY_SLOTS.get(assembled.gate);
  if (keySlot !== undefined && older !== undefined) keySlot.olderSessionKey = older;
  if (switching) {
    // ADR-004 decision 9 steps 1–2: closing records in bounded batches, then the carried list and the announcement.
    const rulebook = assembled.rulebook;
    slot.switchReport = await runStartupSwitch(store, {
      now: () => journal.clock.now(),
      keys: { content: keys.content, principal: keys.principal, request: keys.request },
      // 20-FIX-1: a run still going is closed with its record, through the gate's store (the upstream stamp, D9) and
      // the evidence profile, as the sweep's copy_died records are, and kept for its tool's dead-letter retention.
      records: withEvidenceProfile(HOLD_EVENT_SLOTS.get(assembled.gate)!.store, assembled.evidenceProfile),
      deadLetterMs: (tool) => deadLetterRetentionMs(rulebook !== undefined && Object.hasOwn(rulebook.tools, tool) ? rulebook.tools[tool] : undefined),
      binding: CONTENT_KEY_SLOTS.get(assembled.gate)?.binding,
      ...(io.beforeClosingBatch === undefined ? {} : { beforeClosingBatch: io.beforeClosingBatch }),
      ...(io.switchBatchItems === undefined ? {} : { batchItems: io.switchBatchItems }),
    });
    const say = log ?? ((line: string) => console.error(line));
    // 20-FIX-1: evidence that couldn't be written is visible to an operator.
    if ((slot.switchReport.unrecorded ?? 0) > 0) say(unrecordedSwitchWarning(slot.switchReport));
    if ((slot.switchReport.legacyUnrecorded ?? 0) > 0) say(legacyUnrecordedSwitchWarning(slot.switchReport));
    // 21B draft §5.5: what it ended for another tool server or credential; the pass after it then finds nothing.
    sayChanged(say, slot.switchReport.changed, slot.switchReport.changedUnrecorded);
    if (anchor === undefined) say(unanchoredSwitchWarning(slot.switchReport));
  }
  const opened = store;
  const anchoring = anchor;
  // Step 3: the announcement appended and acknowledged before this copy's writer record and before serving.
  slot.anchored = await extendAsDrainHolder(
    locks,
    anchoring,
    () =>
      anchoring!.extend({
        commit: (put) => opened.commit({ put }),
        journalPath: join(dir, JOURNAL_FILE),
        fileOps,
        gateNow: () => assembled.gate.now(),
      }),
    // The drain duty's heartbeat, as the duties write it (their seams: tests never touch the disk).
    {
      path: heartbeatFile(config.dir, 'drain'),
      io: journal.io.duties?.heartbeat ?? nodeHeartbeatIo,
      wallNow: journal.io.duties?.wallNow ?? Date.now,
      everyMs: journal.io.duties?.heartbeatMs ?? DUTY_HEARTBEAT_MS,
    },
  );
  if (switching) {
    await store.writeWriterRecord();
    // Alone no more: the exclusive presence lock becomes this copy's shared one. 22-23: a newer version may have waited for
    // it since this start looked; it has `handover` first, so this look sees it, and the journal is left to it.
    locks.release('presence');
    if (await handoverHeld(locks, io.handover?.confirmMs)) throw new Error(HANDOVER_START_REFUSAL);
    await takePresence(locks, io.presenceWaitMs);
  }
  slot.anchorAppended = anchor?.appended;
  // 20-04 (carry 11): written once this copy holds the drain duty (startDuties).
  slot.confirmation = anchor?.unwrittenConfirmation ?? null;
  // A repaired torn tail's gap record (19-09: metrics().evidence.gapRecords).
  slot.startupGap = report.tornTailBytes > 0;
}

// ─── Holds and plans written before 21A (21A-16b) ────────────────────────────────

/**
 * The operator line when the first 21A start ended holds or plans written before 21A (21A-16b; contracts draft 4)
 * **[DOCUMENTED]**: counts only, never what a hold or plan contains.
 *
 * @since v2.0 (Phase 21)
 */
export function legacyPassLine(report: LegacyReport): string {
  return `MCPack: ended ${endedCounts(report)} written before this version (hold.legacy, plan.legacy): none can be approved or used now; the agent asks again.`;
}

/**
 * The operator line when a start ended holds or plans made for another tool server or credential, or for an own tool that is gone (21B draft §5.5, §7.6)
 * **[DOCUMENTED]**: counts only, never what changed.
 *
 * @since v2.0 (Phase 21)
 */
export function upstreamChangedLine(ended: EndedCounts): string {
  return `MCPack: ended ${endedCounts(ended)}: a tool server's ID, address or credential changed, or a tool of your own is gone (hold.upstream_changed, plan.upstream_changed). None can be approved or used now; the agent asks again.`;
}

/**
 * The operator line when a start ended holds or plans whose own record couldn't be made (21B draft §5.5, §7.6)
 * **[DOCUMENTED]**: how many, in no other line's counts, and never which key.
 *
 * @since v2.0 (Phase 21)
 */
export function endedUnrecordedLine(count: number): string {
  return `MCPack: ${count} holds and plans were ended without a record of their own, because a deployment key has changed since they were made.`;
}

/**
 * The operator line when holds or plans that wait or are open were made under another rulebook (21D) **[DOCUMENTED]**:
 * counts only. Nothing of theirs was changed: with that rulebook back they can be used again, until they expire or their limits are used up.
 *
 * @since v2.0 (Phase 21)
 */
export function blockedByRulebookLine(blocked: EndedCounts): string {
  const { holds, planHolds, plans } = blocked;
  const kinds = countsByKind(blocked);
  const listed = kinds.length === 1 ? kinds[0] : `${kinds.slice(0, -1).join(', ')} and ${kinds.at(-1)}`;
  return `MCPack: ${listed} ${holds + planHolds + plans === 1 ? 'was' : 'were'} made under another rulebook and can't be used while this one is in force.`;
}

/**
 * The operator line when no role may settle some dead letters (21D) **[DOCUMENTED]**: how many, never of which tool.
 *
 * @since v2.0 (Phase 21)
 */
export function unsettleableLine(count: number): string {
  return count === 1
    ? "MCPack: 1 dead letter can't be settled: no rule in force names a role for it (its tool isn't served any more, or its rule has no deadLetter). Put the tool and its deadLetter rule back and start again, or wait until its retention ends."
    : `MCPack: ${count} dead letters can't be settled: no rule in force names a role for them (their tools aren't served any more, or their rules have no deadLetter). Put the tools and their deadLetter rules back and start again, or wait until their retention ends.`;
}

/** {@link upstreamChangedLine} and {@link endedUnrecordedLine}, each only when it applies. */
function sayChanged(say: (line: string) => void, changed: EndedCounts | undefined, unrecorded = 0): void {
  if (changed !== undefined) say(upstreamChangedLine(changed));
  if (unrecorded > 0) say(endedUnrecordedLine(unrecorded));
}

/** A pass's counts for an operator line: a kind with none is left out, and one of a kind is singular. */
function countsByKind({ holds, planHolds, plans }: EndedCounts): readonly string[] {
  const count = (n: number, one: string): string => (n === 0 ? '' : `${n} ${one}${n === 1 ? '' : 's'}`);
  return [count(holds, 'call hold'), count(planHolds, 'plan hold'), count(plans, 'plan')].filter(Boolean);
}
const endedCounts = (ended: EndedCounts): string => countsByKind(ended).join(', ');

/** The pass (Gate.legacyPass) with its operator lines; a refusal fails startup (the copy never serves a hold it couldn't end). */
async function endLegacy(assembled: Assembled, slot: JournalSlot): Promise<void> {
  // The refusal a start over the newer journal gets: this copy may no longer end anything.
  const stopIfSuperseded = (): void => {
    const newer = slot.store?.supersededBy ?? null;
    if (newer !== null) throw new Error(lowerGenerationRefusal(assembled.manifest!.manifest.deployment.generation, newer));
  };
  const report = await assembled.gate.legacyPass(stopIfSuperseded).catch((error: unknown) => {
    // The drain a newer generation starts closes the journal under the pass: the refusal names the generation all the same.
    stopIfSuperseded();
    throw error;
  });
  const say = EVIDENCE_IO.get(assembled.gate)?.log ?? ((line: string) => console.warn(line));
  if (report.holds + report.planHolds + report.plans > 0) say(legacyPassLine(report));
  sayChanged(say, report.changed, report.unrecorded);
  if (report.blocked !== undefined) say(blockedByRulebookLine(report.blocked));
  if (report.unsettleable !== undefined) say(unsettleableLine(report.unsettleable));
}

// ─── A clock reset (19-14) ──────────────────────────────────────────────────────

/**
 * The operator line when this copy performed a clock reset (19-14; FU-07)
 * **[DOCUMENTED]**: the old gate time, how far ahead of the system clock it
 * was, and how many plans and holds that had expired by then stay expired.
 *
 * @since v2.0 (Phase 19)
 */
export function clockResetLine(highWater: number, wall: number, expired: number): string {
  return (
    `MCPack: clock reset: the gate's time was ${new Date(highWater).toISOString()}, ${Math.max(0, highWater - wall)} ms ahead of the time it resets to ` +
    `(${new Date(wall).toISOString()}). ${expired} ${expired === 1 ? 'plan or hold' : 'plans and holds'} that had expired by then ` +
    "stay expired; the gate's time is the system clock again."
  );
}

/** The IDs a warning lists, at most this many of each kind; the rest are counted. */
const LISTED_IDS = 20;

/**
 * The warning after a reset (19-14; CTO decision 2) **[DOCUMENTED]**: the
 * open plans and pending holds created during the jump (after `wall`, the
 * reset's time) keep their later expiry, by up to `stepMs`. Counts and IDs
 * only (at most 20 of each kind listed), never what a plan or hold contains.
 * Undefined when there are none.
 *
 * @since v2.0 (Phase 19)
 */
export function clockJumpWarning(wall: number, stepMs: number, open: { readonly plans: readonly string[]; readonly holds: readonly string[] }): string | undefined {
  const { plans, holds } = open;
  if (plans.length === 0 && holds.length === 0) return undefined;
  const count = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;
  const ids = (list: readonly string[]): string =>
    list.length <= LISTED_IDS ? list.join(', ') : `${list.slice(0, LISTED_IDS).join(', ')} and ${list.length - LISTED_IDS} more`;
  const what = [plans.length > 0 ? count(plans.length, 'plan', 'plans') : '', holds.length > 0 ? count(holds.length, 'hold', 'holds') : ''].filter(Boolean).join(' and ');
  const lists = [plans.length > 0 ? `plans ${ids(plans)}` : '', holds.length > 0 ? `holds ${ids(holds)}` : ''].filter(Boolean).join('; ');
  const next = [
    holds.length > 0 ? `An approver can deny a hold that shouldn't stay open (mcpack-approve deny <hold>).` : '',
    plans.length > 0 ? 'Approved plans stay usable until they expire.' : '',
  ].filter(Boolean);
  return (
    `MCPack: warning: ${what} still open ${plans.length + holds.length === 1 ? 'was' : 'were'} created during the clock jump ` +
    `(after ${new Date(wall).toISOString()}), so ${plans.length + holds.length === 1 ? 'it expires' : 'they expire'} later than ` +
    `${plans.length + holds.length === 1 ? 'its' : 'their'} lifetime allowed, by up to ${stepMs} ms: ${lists}. ${next.join(' ')}`
  );
}

/**
 * The startup refusal when a clock reset couldn't be completed (19-14; CTO
 * decision 4) **[DOCUMENTED]**: what asked for it, what failed, and the next
 * step. `failed` is the middle of the sentence: what couldn't be done and why.
 *
 * @since v2.0 (Phase 19)
 */
export function clockResetRefusal(dir: string, failed: string): string {
  const word = /^[A-Za-z0-9_/.,:@%+=-]+$/.test(dir) ? dir : `'${dir.replace(/'/g, `'\\''`)}'`;
  return (
    `MCPack: the clock reset requested with mcpack journal clock-reset ${failed}, so the gate won't start. ` +
    `Check the journal with mcpack journal verify ${word}, then start again.`
  );
}

/**
 * The check of the live sessions' principal keys at startup ({@link olderSessionKey}). A clock reset that waits is
 * performed only later in the start, so the sessions are judged as it will leave them, at the time it will give.
 * Otherwise one that ends before the old mark would keep a start waiting until the mark, not until the time it names.
 */
async function checkSessionKeys(store: Pick<StateStore, 'get' | 'scan'>, clock: JournalSetup['clock'], ring: LoadedKeyRing, journalKeyId: string, unreadable: (key: string) => void): Promise<string | undefined> {
  const request = (await store.get(CLOCK_RESET_KEY))?.value;
  const mark = clock.now();
  if (!isPendingClockReset(request)) return olderSessionKey(store, { ring, journalKeyId, now: mark, unreadable });
  const to = request.requestedAt;
  return olderSessionKey(store, { ring, journalKeyId, now: Math.max(to, mark - (clock.alarm()?.stepMs ?? 0)), reset: { mark, to }, unreadable });
}

/** How long a start waits, on the steady clock, for the batches of its clock reset to reach the disk once the durable wait is over: all of them together. */
const CLOCK_RESET_WAIT_MS = 60_000;

/** {@link ResetGuard.wait}: one time for all that a clock reset waits for, not one for each batch. */
function waitInAll(journal: JournalSetup): NonNullable<ResetGuard['wait']> {
  let left: number | undefined;
  return async (ended) => {
    left ??= journal.io.clockResetWaitMs ?? CLOCK_RESET_WAIT_MS;
    const began = performance.now();
    const known = await within(began + left, ended);
    left -= performance.now() - began;
    return known ? ended : { ok: false, conflict: 'durable_timeout' };
  };
}

/** An error's text for a refusal: MCPack's without its prefix and final period. */
const failureText = (error: unknown): string => (error instanceof Error ? error.message : String(error)).replace(/^MCPack: /, '').replace(/\.$/, '');

/**
 * Process an operator's clock reset request (19-14; FU-07; board Q8 (a);
 * 19-FORMAT-DRAFT §9), once the journal is open and before anything is
 * served. With every copy stopped, `mcpack journal clock-reset` wrote the
 * request ({@link CLOCK_RESET_KEY}); the first copy to start then:
 * 1. expires, at the old high-water mark, every plan and hold that had
 *    expired by then (`Gate.expireAtMark`: the hold sweep's normal records
 *    and events, and plans moved to the request's time, `requestedAt`), and
 *    then lowers the stored answers and the sessions, if there are any (21C);
 * 2. writes the `clock` reset record `{ event: 'reset', wall, highWater,
 *    stepMs, expiredAtReset }`, where `wall` is the system clock but never
 *    earlier than the request's time (CL-4: two copies may each do step 1,
 *    and their clocks may differ or step back; one shared time keeps every
 *    copy's clock at or after every expiry move), and marks the request processed, in one batch
 *    that expects the request's version, so two copies starting at once
 *    process it exactly once (CL-4);
 * 3. lowers its gate clock to the system clock: the file store does that as
 *    the batch lands (`GateClock.reset`), and every other copy does the same
 *    when it reads the record.
 *
 * A copy that loses the race writes nothing more: its expiry's batches and
 * its record expect the request's version, and it applied the winner's reset
 * when it caught up.
 *
 * On a slow disk a batch can outlast the durable wait. The start then waits
 * until it has landed or ended without, at most {@link CLOCK_RESET_WAIT_MS}
 * for all of them together, so every batch of step 1 has ended before step
 * 2's is committed. It refuses when one failed or isn't known by then: the
 * next start goes on where this one stopped.
 *
 * Exported for tests only (CL-4's race, the refusals); never part of the
 * public API.
 *
 * @since v2.0 (Phase 19)
 */
export async function applyClockReset(assembled: Assembled, journal: JournalSetup, slot: JournalSlot): Promise<void> {
  const store = slot.store!;
  const found = await store.get<ClockResetRequest>(CLOCK_RESET_KEY, { fresh: true });
  if (found === undefined || !isPendingClockReset(found.value)) return;
  const clock = journal.clock;
  // The system clock, read through the gate clock: the old mark, and how far the system clock is behind it.
  const systemNow = (): number => clock.now() - (clock.alarm()?.stepMs ?? 0);
  const mark = clock.now();
  // CL-4: expiries move to the request's time, the one time every copy shares (it is in the journal), never a
  // copy's own reading; and the reset's time below is never earlier. So whichever copy moves an expiry and
  // whichever writes the reset, and however the copies' system clocks differ or step back in between, every
  // copy's clock drops to a time no earlier than any expiry move.
  const to = found.value.requestedAt;
  const guard: ResetGuard = { key: CLOCK_RESET_KEY, version: found.version, wait: waitInAll(journal) };
  const dir = journal.config.dir;
  const log = EVIDENCE_IO.get(assembled.gate)?.log ?? ((line: string) => console.warn(line));
  let expired: number;
  try {
    expired = await assembled.gate.expireAtMark({ mark, to, guard, log });
  } catch (error: unknown) {
    throw new Error(clockResetRefusal(dir, `couldn't be completed (the journal failed while plans and holds, stored answers or sessions were lowered: ${failureText(error)})`), {
      cause: error,
    });
  }
  // The reset's time: the system clock, never earlier than the request's time (CL-4).
  const wall = Math.max(to, systemNow());
  const record = buildClockEvidence({
    clock: { event: 'reset', wall, highWater: mark, stepMs: Math.max(0, mark - wall), expiredAtReset: expired },
    policyHash: assembled.policyHash ?? policyHash(null),
  });
  const processed: ClockResetRequest = { ...found.value, processed: { at: wall, decisionId: record.decisionId } };
  let committed: CommitResult;
  try {
    // While it is only queued the gate's time is the old mark. A session just lowered looks ended there, so its person's
    // next call would start an empty one over it (21C): nothing is served before this batch has ended.
    committed = await commitAtReset(store, withRecords({ put: { [CLOCK_RESET_KEY]: processed } }, { evidence: [record] }), guard);
  } catch (error: unknown) {
    throw new Error(clockResetRefusal(dir, `couldn't be recorded (the journal failed: ${failureText(error)})`), { cause: error });
  }
  if (committed.ok) {
    log(clockResetLine(mark, wall, expired));
    // CTO decision 2: what was created during the jump keeps its later expiry; the operator gets the list.
    const warning = clockJumpWarning(wall, Math.max(0, mark - wall), await assembled.gate.openCreatedAfter(wall));
    if (warning !== undefined) log(warning);
    return;
  }
  // Another copy processed it first: its reset applied as this copy caught up.
  if (committed.conflict.startsWith('version:')) return;
  throw new Error(clockResetRefusal(dir, `couldn't be recorded (${notWritten('it', committed.conflict)})`));
}

// ─── Evidence: the sink, the drain and D9's buffer (19-09) ─────────────────────

/**
 * Start the evidence side once the journal is open (19-09; D-19-24): the
 * sink {@link openJournal} built (`config.evidence.sink`, else the reference
 * file sink under `<journal.dir>/evidence`), the drain's checkpoints when the
 * sink keeps them (19-13), the buffer's first free-space reading and the
 * drain's stored position, every evidence record after it measured, then the
 * drain. Registers §8's `evidence` section.
 */
async function startEvidence(assembled: Assembled, journal: JournalSetup, slot: JournalSlot): Promise<void> {
  const io = EVIDENCE_IO.get(assembled.gate) ?? {};
  const store = slot.store!;
  const fileOps = slot.fileOps!;
  const { buffer, config } = journal.evidence;
  const sink = slot.sink!;
  // 19-13: the drain's checkpoints, from the store's latest as startup left it.
  const journalPath = join(journal.config.dir, JOURNAL_FILE);
  const checkpoints =
    sink.checkpoints === undefined
      ? undefined
      : createCheckpointer({
          // 19-12 (19-13 carry): only the drain duty's holder, with its lock, appends checkpoints.
          store: fencedCheckpoints(sink.checkpoints, slot),
          deployment: assembled.manifest!.manifest.deployment.id,
          setting: slot.setting!,
          intervalMs: config.checkpointIntervalMs,
          timeoutMs: config.sinkTimeoutMs,
          latest: slot.anchored ?? null,
          ...(slot.anchorAppended === undefined ? {} : { appended: slot.anchorAppended }),
          gateNow: () => assembled.gate.now(),
          verify: (cp) => compareJournalFile(journalPath, fileOps, [cp]),
          // 20-04: every checkpoint the store holds becomes the deployment's last known anchor.
          onAnchored: (cp) => recordAnchor(store, cp.seq),
          ...(io.log === undefined ? {} : { log: io.log }),
        });
  // 20-04: so does the latest startup read or appended (a compaction made while the store is away carries it).
  if (checkpoints !== undefined && slot.anchored != null) await recordAnchor(store, slot.anchored.seq);
  const freeBytes =
    io.freeBytes === undefined
      ? async (): Promise<number> => {
          const fs = await fileOps.statfs(resolve(journal.config.dir));
          return Number(fs.bavail) * Number(fs.bsize);
        }
      : () => io.freeBytes!(resolve(journal.config.dir));
  // 19-12 (review I-5): any reference file sink, the default or a configured one, is reopened before this copy sends.
  // A configured one is the sink itself (readEvidenceConfig returns it as it is; carry 22), so its reopen is on it.
  const reopen = fileSinkReopen(sink);
  onCheckpointDoubt(sink, io.log ?? ((line: string) => console.error(line)));
  const drain = createEvidenceDrain({
    store,
    sink,
    buffer,
    sinkTimeoutMs: config.sinkTimeoutMs,
    gateNow: () => assembled.gate.now(),
    ...(io.drainDelayMs === undefined ? {} : { delayMs: io.drainDelayMs }),
    ...(io.drainPollMs === undefined ? {} : { pollMs: io.drainPollMs }),
    ...(io.drainIntervalMs === undefined ? {} : { sendIntervalMs: io.drainIntervalMs }),
    ...(io.drainBackoffMs === undefined ? {} : { backoffMs: io.drainBackoffMs }),
    ...(io.beforeAck === undefined ? {} : { beforeAck: io.beforeAck }),
    ...(checkpoints === undefined ? {} : { checkpoints }),
    // 19-12: one sender per deployment, the drain duty's holder; every copy keeps its meter. A reference file sink's
    // files take one appender at a time: its holder also needs the duty's lock, and reads the files again first.
    duty: {
      get held() {
        return slot.drainDuty?.held === true;
      },
      get lockHeld() {
        return slot.drainDuty?.lockHeld === true;
      },
      fence: () => slot.drainDuty?.fence() ?? null,
      // Carry 27: a refused fence is re-read at once.
      fenceRefused: (fence: Readonly<Record<string, number>>) => slot.drainDuty?.fenceRefused(fence),
    },
    ...(reopen === undefined ? {} : { writeNeedsLock: true, beforeSending: reopen }),
    // 20-04: a confirmation the duty's holder still owes (its first attempt refused, e.g. on a fence another copy's
    // compaction made stale) is tried again before each batch, with the duty's current fence.
    beforeEachSend: () => writeUnwrittenConfirmation(slot, store, () => assembled.gate.now(), io.log ?? ((line: string) => console.error(line))),
  });
  // One read of the position, for the buffer and the drain alike (the timing audit): read twice, another copy's
  // drain could acknowledge in between, and the drain would measure from past what the buffer thinks acknowledged.
  const position = readPosition(await store.get(SINK_POSITION_KEY));
  await buffer.start({ freeBytes, ackedEvidenceSeq: position.evidenceSeq });
  if (slot.startupGap === true) buffer.countStartupGap();
  buffer.onCommitted = () => drain.notify();
  slot.drain = drain;
  await drain.start(position);
  // §8's checkpoint fields are the checkpointer's (19-13), in their places.
  assembled.metrics.register('evidence', () => {
    const section = buffer.metrics(assembled.evidenceProfile, drain.status());
    return checkpoints === undefined ? section : { ...section, ...checkpoints.metrics() };
  });
}

/**
 * Build and start the hold-event delivery duty (ADR-004 decision 11; 18-15):
 * each webhook signs with the deployment's `webhook` key ring (D-18-43: no
 * other purpose's key) and stamps the gate clock; the duty reads the gate's
 * store under the content key, with the gate clock, and adds each tool's
 * dead-letter and override roles to a dead letter's audience.
 */
async function startHoldEvents(assembled: Assembled, keys: DeploymentKeys, slot: HoldEventSlot, journalSlot?: JournalSlot): Promise<HoldEventDelivery> {
  const setup = assembled.holdEvents!;
  // 19-12: with a journal, delivery tails it and is a single duty, started by startDuties when this copy holds it.
  const fileStore = journalSlot?.store;
  const now = (): number => assembled.gate.now();
  const subscribers: HoldEventSubscriber[] = [
    ...setup.webhooks.map(({ name, url, scope }) => webhookSubscriber({ name, url, scope, keyRing: keys.webhook, now })),
    ...setup.subscribers,
  ];
  const rulebook = assembled.rulebook;
  const delivery = createHoldEventDelivery(slot.store, subscribers, {
    contentKey: () => keys.content,
    now,
    deadLetterRoles: (tool) => deadLetterRolesOf(rulebook, tool),
    ruleOf: (tool) => (rulebook !== undefined && Object.hasOwn(rulebook.tools, tool) ? rulebook.tools[tool] : undefined),
    ...(fileStore === undefined
      ? {}
      : {
          tail: {
            catchUp: () => fileStore.catchUp(),
            readAfter: (seq: number, o?: { readonly limit?: number }) => fileStore.readAfter(seq, o),
            untilOnDisk: (seq: number) => fileStore.untilOnDisk(seq),
          },
          fence: () => journalSlot?.duties === undefined ? null : eventsFence(journalSlot),
          // Carry 27: a refused fence is re-read at once.
          fenceRefused: (fence: Readonly<Record<string, number>>) => journalSlot?.eventsDuty?.fenceRefused(fence),
        }),
  });
  slot.delivery = delivery;
  if (fileStore === undefined) await delivery.start();
  return delivery;
}

/** The events duty's fence (19-12), or null when this copy doesn't hold it. */
function eventsFence(slot: JournalSlot): Readonly<Record<string, number>> | null {
  return slot.eventsDuty?.fence() ?? null;
}

/**
 * The async startup step (D-18-28): load the deployment keys once, before
 * anything is served, open the journal (19-07: the filesystem check, the
 * directory, the locks and their self-check, the fsync probe, recovery, the
 * generation check and the `writer` record), and return the assembly with
 * them frozen on it. A roles-only deployment without a journal logs
 * {@link NO_JOURNAL_NOTICE} once per process. A
 * provider that throws, returns a bad ring or does not resolve within
 * `timeoutMs` (default 10 s) rejects startup; the gate (its hold-sweep timer)
 * and the engine are destroyed so no background work outlives the refusal. The caller closes its backend.
 *
 * With `config.holdEvents`, the hold-event delivery duty starts once the keys
 * are in place (its first outbox read done) and stops with the handle's
 * `destroy()`; its status is `gate.holdEventMetrics()` (18-15).
 *
 * @since v2.0 (Phase 18)
 */
export async function startAssembled(
  assembled: Assembled,
  options: { readonly keyLoadTimeoutMs?: number } = {},
): Promise<Assembled> {
  // Board Q1 (b), D-19-04: a roles-only deployment without a journal runs as v1.1 did, without evidence, and says
  // so once. Not stdout: a stdio server's stdout is the protocol.
  if (!assembled.recordsEvidence && !noJournalNoticed) {
    noJournalNoticed = true;
    console.warn(NO_JOURNAL_NOTICE);
  }
  // A journal needs keys (assemble refuses one without), so a keyless deployment has nothing more to start.
  if (assembled.keyProvider === undefined) {
    SERVER_VALUES.delete(assembled.gate);
    reportStartup(assembled, undefined);
    return assembled;
  }
  const provider = assembled.keyProvider;
  const load = (): Promise<DeploymentKeys> => loadDeploymentKeys(provider, options.keyLoadTimeoutMs ?? DEFAULT_KEY_LOAD_TIMEOUT_MS);
  let keys: DeploymentKeys;
  try {
    // In enforce mode MCPack's key-file reader judges the open file again, whichever provider called it.
    keys = await (assembled.mode === 'enforce' ? loadInEnforceStart(enforceSeamOf(assembled.gate), load) : load());
  } catch (error: unknown) {
    // 20-11a (draft §5.1 "Other callers"): the copy's shutdown, waiting for nothing, so a retried startup
    // accumulates nothing (the gate's and the engine's timers stop).
    await assembled.handle.destroy({ timeoutMs: 0 });
    throw error;
  }
  // The fingerprint with the key IDs and check values (19-06), before any duty starts.
  const servers = SERVER_VALUES.get(assembled.gate);
  const fingerprintOptions: FingerprintOptions = { evidence: evidenceFingerprint(assembled), ...(servers === undefined ? {} : { servers }) };
  const fingerprint = configFingerprint(assembled, keys, fingerprintOptions);
  // 21B draft §5.5: from the same values, before they are dropped and the secret files' bytes zeroed.
  const binding = upstreamBinding(assembled.toolSources, assembled.toolNames, keys, fingerprintOptions);
  SERVER_VALUES.delete(assembled.gate);
  const slot = CONTENT_KEY_SLOTS.get(assembled.gate);
  if (slot !== undefined) {
    slot.binding = binding;
    slot.ring = keys.content;
    slot.request = keys.request;
    slot.requestState = keys.requestState;
    slot.principal = keys.principal;
  }
  // The journal (19-07), before anything that reads the store: hold-event delivery reads the outbox.
  const journal = assembled.journal;
  const journalSlot = JOURNAL_SLOTS.get(assembled.gate);
  if (journal !== undefined && journalSlot !== undefined) {
    try {
      await openJournal(assembled, journal, journalSlot, keys, fingerprint);
      // 19-14 (FU-07): an operator's clock reset request, processed before anything reads the time or serves.
      await applyClockReset(assembled, journal, journalSlot);
      // 21A-16b (contracts draft 4, A-26) and 21B draft §5.5: what an older version wrote, and what was made for another tool
      // server or credential, is ended, with its records, before anything is served.
      await endLegacy(assembled, journalSlot);
    } catch (error: unknown) {
      // The journal can't close, or give up its locks, while the disk doesn't answer a write. The refusal is told all the same.
      await within(performance.now() + DEFAULT_DESTROY_TIMEOUT_MS + journal.config.durableWaitTimeoutMs, assembled.handle.destroy({ timeoutMs: 0 }));
      throw error;
    }
    const store = journalSlot.store!;
    // §8's journal section, in its order; the startup probe is the assembly's.
    assembled.metrics.register('journal', () => {
      const j = store.journalMetrics();
      return {
        state: j.state, headSeq: j.headSeq, bytes: j.bytes, fsyncProbe: journalSlot.probe ?? null,
        flushes: j.flushes, flushP99Ms: j.flushP99Ms, lockWaitP99Ms: j.lockWaitP99Ms, durableWaitP99Ms: j.durableWaitP99Ms,
        durableTimeouts: j.durableTimeouts, conflicts: j.conflicts,
        compactions: j.compactions, lastCompactionAt: j.lastCompactionAt, keptFile: j.keptFile,
      };
    });
    // The copy started when its journal opened, at the gate time recovery restored.
    const copy = COPY_STATES.get(assembled.gate);
    if (copy !== undefined) copy.startedAt = assembled.gate.now();
    // Evidence (19-09): the sink, the buffer and the drain, before anything is served.
    try {
      await startEvidence(assembled, journal, journalSlot);
    } catch (error: unknown) {
      await assembled.handle.destroy({ timeoutMs: 0 });
      throw error;
    }
    const first = firstProcessWarning();
    if (first !== undefined) (EVIDENCE_IO.get(assembled.gate)?.log ?? ((line: string) => console.error(line)))(first);
  }
  reportStartup(assembled, journalSlot?.sink);
  // Hold events start only now: webhooks sign with the webhook key and the duty reads under the content key.
  const events = HOLD_EVENT_SLOTS.get(assembled.gate);
  const holdEventDelivery =
    assembled.holdEvents !== undefined && events !== undefined && !events.destroyed
      ? await startHoldEvents(assembled, keys, events, journalSlot)
      : undefined;
  if (holdEventDelivery !== undefined) {
    // §8 holdEvents: the delivery duty's status, field by field (Phase 18's holdEventMetrics feeds it unchanged).
    assembled.metrics.register('holdEvents', () => {
      const status = holdEventDelivery.status();
      return {
        readThroughSeq: status.readThroughSeq,
        unscoped: status.unscoped,
        malformed: status.malformed,
        readFailures: status.readFailures,
        cursorFailures: status.cursorFailures,
        subscribers: status.subscribers.map((sub) => ({
          name: sub.name, queued: sub.queued, missed: sub.missed, ackedThroughSeq: sub.ackedThroughSeq,
          delivering: sub.delivering, delivered: sub.delivered, failures: sub.failures,
        })),
      };
    });
  }
  // Single duties (19-12), once everything they run exists: a lone copy holds them all when this resolves.
  if (journal !== undefined && journalSlot?.store !== undefined) {
    await startDuties(assembled, journal, journalSlot, holdEventDelivery);
    lookForNewerVersion(assembled, journal, journalSlot);
  }
  return Object.freeze({ ...assembled, keys, holdEventDelivery, fingerprint });
}

/**
 * From here on this copy looks for a newer version that wants the journal (22-23; ADR-001 §4.7), whatever duties it
 * holds and whatever state its journal is in: one that stopped writing keeps its locks until it exits, so it has to
 * leave too. A copy that drains or closes already doesn't look.
 */
function lookForNewerVersion(assembled: Assembled, journal: JournalSetup, slot: JournalSlot): void {
  if (slot.draining !== undefined || SHUTDOWNS.get(assembled.gate)?.promise !== undefined) return;
  slot.endHandoverWatch = watchHandover({
    locks: slot.locks!,
    onHeld: () => startDrain(assembled, journal, slot, (runs) => handoverDrainLine(slot.store!.writerNumber, runs)),
    log: EVIDENCE_IO.get(assembled.gate)?.log ?? ((line: string) => console.error(line)),
    ...journal.io.handover,
  });
}

// ─── Single duties (19-12) ──────────────────────────────────────────────────────

/**
 * A read on a superseded copy (19-12; ADR-001 §4.7 item 10): refused; the
 * approver API answers 503.
 *
 * @since v2.0 (Phase 19)
 */
export const SUPERSEDED_READ = 'MCPack: this copy is draining because a higher configuration generation or a newer version of MCPack started; it answers no more reads.';

/**
 * One listener per copy with a journal (19-12): the listener is a single duty.
 *
 * @since v2.0 (Phase 19)
 */
export const ONE_APPROVER_LISTENER =
  'MCPack: this copy already has an approver listener; with a journal the listener is a single duty of the deployment, one per copy. Close it first.';

/**
 * A read that carries authority (19-12; ADR-001 §4.7 items 2 and 10): catch
 * up on other copies first, then answer only if this copy isn't superseded.
 * A journal in the failed state still answers from what it read.
 */
async function authorityRead(slot: JournalSlot): Promise<boolean> {
  try {
    await slot.store?.catchUp();
  } catch {
    // The failed state refuses gated calls (D9); what it read stays readable.
  }
  return slot.draining === undefined;
}

/**
 * Exported for tests only (review I-9); never part of the public API.
 *
 * Startup's extend of the checkpoint store (19-13), under the drain duty's
 * lock (19-12; 19-13 carry): two copies starting at once never append to a
 * local `checkpoints.jsonl` side by side. When another copy holds the drain
 * duty, its holder keeps the store, and this copy only notes the latest it
 * read.
 *
 * While it holds the lock, this copy writes the drain duty's heartbeat as a
 * holder does (review I-9): in the step that takes the lock, then every
 * heartbeat until the extend settles. A standby that finds the lock busy
 * then sees a live holder, not a paused one, however long a remote store or
 * a slow disk keeps the extend. A failed write is ignored (a missed beat
 * costs at most a takeover, which the epoch makes safe). The timer stops
 * before the lock is released, and the heartbeat isn't set back: this
 * copy's duties claim the drain duty next.
 */
export async function extendAsDrainHolder(
  locks: Pick<LockProvider, 'tryExclusive' | 'release'>,
  anchor: { readonly latest: Checkpoint | null } | undefined,
  extend: () => Promise<Checkpoint | null>,
  heartbeat: { readonly path: string; readonly io: Pick<HeartbeatIo, 'touch'>; readonly wallNow: () => number; readonly everyMs: number },
): Promise<Checkpoint | null | undefined> {
  if (anchor === undefined) return undefined;
  // One try: a copy holding the drain duty keeps it for its lifetime, and then keeps the store too.
  if (!locks.tryExclusive('duty-drain')) return anchor.latest;
  const beat = (): void => {
    try {
      // Never waited on (the real write is synchronous); a rejection is dropped like a throw.
      void Promise.resolve(heartbeat.io.touch(heartbeat.path, heartbeat.wallNow())).catch(() => undefined);
    } catch {
      // Ignored: see above.
    }
  };
  beat();
  const timer = setInterval(beat, heartbeat.everyMs);
  timer.unref();
  try {
    return await extend();
  } finally {
    clearInterval(timer);
    locks.release('duty-drain');
  }
}

/**
 * Exported for tests only (19-12); never part of the public API.
 *
 * The sink's checkpoint store as the drain's checkpointer uses it (19-12;
 * 19-13 carry): appends only while this copy holds the drain duty, and for
 * a `local` store (the file sink's `checkpoints.jsonl`, whose
 * check-then-append isn't atomic across processes) its lock too. A copy that
 * took the duty over from a paused holder appends nothing there until that
 * holder's lock frees, so no two processes append to one local store at
 * once. A `remote` store takes appends from a takeover holder too, so before
 * each one the duty's fence is read fresh from the journal (review I-10): a
 * paused holder that resumes appends nothing once another copy's newer epoch
 * is there, even before its own retry notices it lost the duty, and the
 * duty is told (carry 27: it re-reads its epoch record at once). (A slot
 * without a store, in tests, skips that read.) Appends in flight are
 * tracked: the duty is released only once they settled.
 */
export function fencedCheckpoints(
  store: CheckpointStore,
  slot: Pick<JournalSlot, 'drainDuty' | 'checkpointAppends'> & Partial<Pick<JournalSlot, 'store'>>,
): CheckpointStore {
  const appends = (slot.checkpointAppends ??= new Set());
  const currentHolder = async (fence: Readonly<Record<string, number>> | null): Promise<void> => {
    if (fence !== null && (await fenceCurrent(slot.store!, fence))) return;
    if (fence !== null) slot.drainDuty?.fenceRefused?.(fence);
    throw new Error('the drain duty has moved to another copy (a newer epoch)');
  };
  return Object.freeze({
    location: store.location,
    destination: store.destination,
    latest: (signal: AbortSignal) => store.latest(signal),
    append: (cp: Parameters<CheckpointStore['append']>[0], signal: AbortSignal) => {
      const duty = slot.drainDuty;
      if (duty?.held !== true || (store.location === 'local' && !duty.lockHeld)) {
        return Promise.reject(new Error("this copy doesn't hold the drain duty (or, for a local store, its lock)"));
      }
      const appending =
        store.location === 'local' || slot.store === undefined
          ? store.append(cp, signal)
          : currentHolder(duty.fence?.() ?? null).then(() => store.append(cp, signal));
      appends.add(appending);
      void appending.catch(() => undefined).finally(() => appends.delete(appending));
      return appending;
    },
  });
}

/**
 * The sweep duty as the gate and the duties see it ({@link createSweepDuty}).
 *
 * @since v2.0 (Phase 19)
 */
export interface SweepDuty {
  /** The duty's work, to register. */
  readonly work: DutyWork;
  /** The fence every sweep commit carries: the duty's, or null while this copy doesn't hold it or its work stops. */
  fence(): Readonly<Record<string, number>> | null;
  /** A sweep commit was refused on that fence (carry 27): passed on to the duty ({@link DutyHandle.fenceRefused}). */
  fenceRefused(fence: Readonly<Record<string, number>>): void;
}

/**
 * Exported for tests only (19-FIX-duties); never part of the public API.
 *
 * The sweep duty's work (19-12). The gate's timer sweeps only in the duty's
 * holder, every commit carrying {@link SweepDuty.fence} (I-2). `stop` makes
 * the fence null, so a sweep in flight stops before its next commit, and
 * waits for that sweep (`sweepIdle`), so the duty's lock is released only
 * after its last commit (N-3). The wait ends after `waitMs` all the same
 * (the journal's durable-wait timeout, which bounds a commit), so shutdown
 * never hangs on it: a commit still in flight then carries a fence that the
 * next holder's epoch makes stale. That bound's timer keeps the process
 * alive (carry 29, R-1): unref'd, a sweep stalled on a promise no handle
 * holds let the process exit with the stop unsettled.
 *
 * @since v2.0 (Phase 19)
 */
export function createSweepDuty(sweepIdle: () => Promise<void>, waitMs: number): SweepDuty {
  let duty: DutyHandle | undefined;
  let stopping = false;
  return Object.freeze({
    work: Object.freeze({
      start: (handle: DutyHandle) => {
        duty = handle;
        stopping = false;
      },
      stop: async () => {
        stopping = true;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const bound = new Promise<void>((resolve) => (timer = setTimeout(resolve, waitMs)));
        await Promise.race([sweepIdle(), bound]);
        clearTimeout(timer);
      },
    }),
    fence: () => (stopping || duty === undefined ? null : duty.fence()),
    fenceRefused: (fence: Readonly<Record<string, number>>) => duty?.fenceRefused(fence),
  });
}

/**
 * The operator line when a drain duty lost or resigned outside the shutdown was released with a sink write still
 * running (20-RV-10) **[DOCUMENTED]**. Another copy's drain is safe meanwhile: a sink is idempotent against what its
 * storage holds now (docs/contracts.md §9.4 rule 3).
 *
 * @since v2.0 (Phase 20)
 */
export const DRAIN_WRITE_UNSETTLED_LINE =
  "MCPack: an evidence sink write didn't settle within the sink timeout and the journal's wait; this copy released the drain duty all the same.";

/**
 * The same when a checkpoint append was still running (20-RV-10) **[DOCUMENTED]**.
 *
 * @since v2.0 (Phase 20)
 */
export const DRAIN_CHECKPOINT_UNSETTLED_LINE =
  "MCPack: a checkpoint append didn't settle within the sink timeout and the journal's wait; this copy released the drain duty all the same.";

/**
 * The operator line when a copy holding the drain duty couldn't write the
 * one-time confirmation it verified at startup (20-04) **[DOCUMENTED]**.
 *
 * @since v2.0 (Phase 20)
 */
export function confirmationNotWrittenLine(seq: number, error?: unknown): string {
  const why = error === undefined ? 'another write kept conflicting' : error instanceof Error ? error.message : String(error);
  return (
    `MCPack: the record of config.evidence.enableCheckpointsAtSeq = ${seq} (mcpack/checkpoints-enabled) couldn't be written yet (${why}); ` +
    "this copy tries again before its drain's next send, and whenever it takes the drain duty. Checkpoints are anchored meanwhile."
  );
}

/**
 * Exported for tests only (20-04); never part of the public API.
 *
 * The one-time confirmation this copy verified at startup but couldn't
 * write there (another copy held the drain duty, so it skipped the extend;
 * carry 11), written while this copy holds that duty, fenced by it: at the
 * duty's start, then before each batch its drain sends until the record
 * names the seq (an attempt refused on a fence another copy's compaction
 * made stale is tried again with the renewed one, without a takeover).
 * Exactly once across copies ({@link writeCheckpointConfirmation}); the
 * slot forgets the confirmation once the record names it, whichever copy
 * wrote it. A commit refused on the fence is reported to the duty (carry
 * 27). A failure is logged once per claim (the duty's start resets
 * {@link JournalSlot.confirmationLogged}). Attempts made at once share one.
 *
 * @since v2.0 (Phase 20)
 */
export function writeUnwrittenConfirmation(
  slot: Pick<JournalSlot, 'confirmation' | 'drainDuty' | 'confirmationLogged' | 'confirmationWrite'>,
  store: Parameters<typeof writeCheckpointConfirmation>[0],
  gateNow: () => number,
  log: (line: string) => void,
): Promise<void> {
  const enable = slot.confirmation;
  if (enable == null) return Promise.resolve();
  if (slot.confirmationWrite !== undefined) return slot.confirmationWrite;
  const fence = slot.drainDuty?.fence();
  if (fence == null) return Promise.resolve();
  const failed = (error?: unknown): void => {
    if (slot.confirmationLogged === true) return;
    slot.confirmationLogged = true;
    log(confirmationNotWrittenLine(enable.seq, error));
  };
  const run = async (): Promise<void> => {
    try {
      const refused = (stale: Readonly<Record<string, number>>): void => slot.drainDuty?.fenceRefused?.(stale);
      if (await writeCheckpointConfirmation(store, enable, gateNow(), fence, refused)) slot.confirmation = null;
      else failed();
    } catch (error: unknown) {
      failed(error);
    }
  };
  // Cleared in a reaction, so always after it is set below.
  const attempt: Promise<void> = run().finally(() => {
    if (slot.confirmationWrite === attempt) slot.confirmationWrite = undefined;
  });
  slot.confirmationWrite = attempt;
  return attempt;
}

/**
 * Start this copy's duties (19-12; ADR-001 §4.7 item 8; D-19-21): the drain
 * (its checkpoints with it), the sweep (the gate's timer runs only in its
 * holder, its commits fenced), hold-event delivery when configured, and
 * compaction (the hook; the work is 19-15's). The listener duty registers
 * when `createApproverListener()` is called. Registers §8's `duties`.
 */
async function startDuties(assembled: Assembled, journal: JournalSetup, slot: JournalSlot, delivery: HoldEventDelivery | undefined): Promise<void> {
  const store = slot.store!;
  const log = EVIDENCE_IO.get(assembled.gate)?.log;
  const duties = createDuties({
    journalDir: journal.config.dir,
    locks: slot.locks!,
    store,
    writer: () => store.writerNumber,
    gateNow: () => assembled.gate.now(),
    ...(log === undefined ? {} : { log }),
    ...journal.io.duties,
  });
  slot.duties = duties;
  const drain = slot.drain;
  slot.drainDuty = duties.register('drain', {
    start: async () => {
      // A new claim: a failed attempt at the confirmation is logged again (once).
      slot.confirmationLogged = false;
      await writeUnwrittenConfirmation(slot, store, () => assembled.gate.now(), log ?? ((line: string) => console.error(line)));
      await drain?.dutyStarted();
    },
    stop: async (reason) => {
      // A clean stop is the drain's own (its shutdown checkpoint, as holder); otherwise it stands by.
      // 20-RV-10: a duty lost or resigned outside the shutdown waits for a sink write that never settles for the sink
      // timeout plus the journal's bound only, then goes (rule 3, §9.4); the shutdown's wait is the journal's close's.
      const by = performance.now() + journal.evidence.config.sinkTimeoutMs + journal.config.durableWaitTimeoutMs;
      let unsettled = false;
      if (reason === 'stopped') await drain?.stop();
      else unsettled = (await drain?.dutyStopped({ deadline: by })) === false;
      // The lock is released after this: no sink write may still run then, even one past its abort or the shutdown's
      // deadline (20-RV-4), and no checkpoint append may still be writing.
      if (reason === 'stopped') await drain?.quiet();
      else unsettled = (await drain?.quiet({ deadline: by })) === false || unsettled;
      const say = log ?? ((line: string) => console.error(line));
      if (unsettled) say(DRAIN_WRITE_UNSETTLED_LINE);
      // 20-RV-10: a checkpoint append that never settles is waited for until the same deadline on the lost path.
      const appends = Promise.allSettled([...(slot.checkpointAppends ?? [])]);
      if (reason === 'stopped') await appends;
      else if ((slot.checkpointAppends?.size ?? 0) > 0 && !(await within(by, appends))) say(DRAIN_CHECKPOINT_UNSETTLED_LINE);
      // 22: once the lock is released, the file sink's files are another copy's to write to, so it forgets what it has
      // still to undo there. Behind a call that didn't settle, it does so once that has.
      const forgotten = fileSinkReopen(slot.sink)?.();
      await (reason === 'stopped' ? forgotten : within(by, forgotten));
    },
  });
  // The gate's sweep: fenced; its stop waits for a sweep in flight, at most the durable-wait timeout (19-FIX-duties).
  slot.sweepDuty = createSweepDuty(() => assembled.gate.sweepIdle(), journal.config.durableWaitTimeoutMs);
  duties.register('sweep', slot.sweepDuty.work);
  if (delivery !== undefined) {
    slot.eventsDuty = duties.register('events', { start: () => delivery.start(), stop: () => delivery.suspend() });
  }
  // 19-15: compaction, kept file, alarm_gap (src/journal/compaction.ts).
  let compaction = journal.io.compaction;
  if (compaction === undefined) {
    const names = [...(assembled.holdEvents?.webhooks.map((w) => w.name) ?? []), ...(assembled.holdEvents?.subscribers.map((sub) => sub.name) ?? [])];
    slot.compaction = createCompactionDuty({
      store,
      ...(slot.sink?.checkpoints === undefined ? {} : { checkpoints: slot.sink.checkpoints }),
      deployment: assembled.manifest!.manifest.deployment.id,
      subscribers: () => names,
      gateNow: () => assembled.gate.now(),
      policyHash: assembled.policyHash ?? policyHash(null),
      ...(journal.io.compactionTimers === undefined ? {} : { timers: journal.io.compactionTimers }),
      ...(log === undefined ? {} : { log }),
    });
    compaction = slot.compaction;
  }
  duties.register('compaction', compaction);
  assembled.metrics.register('duties', () => duties.metrics());
  // A copy that already drains (a higher generation read while starting) takes no duty.
  await (slot.draining === undefined ? duties.start() : duties.resign());
}

/**
 * The approver listener as a single duty (19-12; D-19-22; §6.4): the
 * per-deployment default socket, standby in every copy that doesn't hold
 * the duty, one listener per copy.
 */
async function startApproverDuty(
  assembled: Assembled,
  journal: JournalSetup,
  slot: JournalSlot,
  input: Parameters<typeof startApproverListener>[0],
): Promise<MCPackApproverListener> {
  if (slot.approverListener === true) throw new Error(ONE_APPROVER_LISTENER);
  const duties = slot.duties!;
  const env = currentEnvironment();
  slot.approverListener = true;
  try {
    return await startApproverListenerDuty(
      { ...input, defaultSocketPath: journalApproverSocketPath(journal.config.dir, assembled.manifest!.manifest.deployment.id, env) },
      {
        register: (work, socket) => duties.register('listener', work, socket === undefined ? {} : { socket }),
        unregister: async () => {
          await duties.unregister('listener');
          slot.approverListener = false;
        },
      },
      env,
      {
        ...(journal.io.approverHealthTimeoutMs === undefined ? {} : { healthTimeoutMs: journal.io.approverHealthTimeoutMs }),
        ...(EVIDENCE_IO.get(assembled.gate)?.log === undefined ? {} : { log: EVIDENCE_IO.get(assembled.gate)!.log! }),
      },
    );
  } catch (error: unknown) {
    slot.approverListener = false;
    throw error;
  }
}

// ─── Serving ────────────────────────────────────────────────────────────────────

/** MCPack's stdio transport, reporting its close once (input end, an output error, or close()). */
class ConnectionStdioTransport extends MCPackStdioTransport {
  constructor(
    input: Readable,
    output: Writable,
    opts: MCPackStdioTransportOptions,
    private readonly onClosed: () => void,
  ) {
    super(input, output, opts);
  }

  override async close(): Promise<void> {
    try {
      await super.close();
    } finally {
      this.onClosed();
    }
  }
}

/**
 * Serve an assembly.
 *
 * - `serveStdio`: one connection over MCPack's stdio transport with the stdio
 *   principal. Unless `stdio.implicitSession` is false, the connection gets
 *   one pinned session handle (exempt from idle expiry), released when the
 *   connection closes (D-17-39 item 5).
 * - `createHttpListener`: MCPack's HTTP edge with the identity hook. Refused
 *   without `identity.verifier` and `identity.resources.mcp`; a configured
 *   static principal is never served over HTTP in enforce mode (SR-2, SR-3).
 *   The listener is created, not listening.
 *
 * @since v2.0 (Phase 17)
 */
export function servingSurface(assembled: Assembled): ServingSurface {
  const { gate, engine, runtime, identity, mode, stdio } = assembled;
  const answers = SHUTDOWNS.get(gate)?.answers;

  const serveStdio = async (opts?: StdioServeOptions): Promise<{ close(): Promise<void> }> => {
    const streams = readOptions(opts, STDIO_SERVE_KEYS, 'serveStdio options');
    assertStaticAllowed({ transport: 'stdio', endpoint: 'mcp' });
    const principal = assembled.stdioPrincipal;
    if (principal === undefined) {
      throw new Error(
        'MCPack: stdio serving needs identity.static or defaultRole. Without a static principal, every stdio call ' +
          'would be refused.',
      );
    }
    // Only undefined means "use the process's stream"; null is refused below.
    const input = (streams.input === undefined ? process.stdin : streams.input) as Readable;
    const output = (streams.output === undefined ? process.stdout : streams.output) as Writable;
    if (typeof (input as Partial<Readable> | null)?.on !== 'function') {
      throw new Error(`MCPack: serveStdio options.input must be a readable stream, but it is ${describeValue(input)}.`);
    }
    if (typeof (output as Partial<Writable> | null)?.write !== 'function') {
      throw new Error(`MCPack: serveStdio options.output must be a writable stream, but it is ${describeValue(output)}.`);
    }
    let implicitHandle: string | undefined;
    const release = (): void => {
      if (implicitHandle !== undefined) engine.releaseSessionHandle(implicitHandle);
    };
    const transport = new ConnectionStdioTransport(
      input,
      output,
      // A message the scan refuses is recorded as the stdio principal's tool-less denial (19-05; carry C6).
      { maxMessageBytes: stdio.maxMessageBytes, scan: noopScan, onScanRefused: (reason) => gate.scanRefused(principal, reason), ...(answers === undefined ? {} : { answers }) },
      release,
    );
    if (stdio.implicitSession) implicitHandle = engine.mintSessionHandle(principal.quotaKey, { pinned: true });
    // The MRTR guard reads the era the SDK serves and, on a 2025-era connection,
    // the revision its initialize negotiated, as this transport recorded it (20-06).
    const served = sdkServeStdio(
      (ctx) =>
        gate.newServer(principal, {
          implicitHandle,
          protocol: { era: ctx.era, negotiated: () => transport.negotiatedProtocolVersion },
        }),
      { transport },
    );
    return Object.freeze({
      close: async () => {
        try {
          await served.close();
        } finally {
          release();
        }
      },
    });
  };

  const createHttpListener = async (opts?: HttpListenerOptions): Promise<MCPackHttpListener> => {
    const options = readOptions(opts, HTTP_LISTENER_KEYS, 'createHttpListener options');
    const resource = identity.resources.mcp;
    if (identity.verifier === undefined || resource === undefined) {
      if (runtime.staticPrincipal !== undefined) {
        assertStaticAllowed({ transport: 'http', endpoint: 'mcp' });
      }
      throw new Error('MCPack: HTTP serving needs identity.verifier and identity.resources.mcp.');
    }
    const edge = await createHttpEdge({
      // Each request gets its own instance; a 2025-era one has no handshake (20-06).
      factory: (ctx) => gate.newServer(principalFromAuthInfo(ctx.authInfo), { protocol: { era: ctx.era } }),
      authenticate: runtime.authenticate,
      resourceUrl: resource,
      authorizationServers: identity.authorizationServers,
      scan: noopScan,
      // A body the scan refuses is recorded as the verified caller's tool-less denial (19-05; carry C6).
      onScanRefused: (principal, reason) => gate.scanRefused(principal, reason),
      answers,
      allowedHosts: options.allowedHosts as readonly string[] | undefined,
      allowedOrigins: options.allowedOrigins as readonly string[] | undefined,
      maxBodyBytes: options.maxBodyBytes as number | undefined,
    });
    let server: MCPackHttpListener['server'];
    try {
      server = createHttpServer(edge, {
        requestTimeoutMs: options.requestTimeoutMs as number | undefined,
        headersTimeoutMs: options.headersTimeoutMs as number | undefined,
      });
    } catch (error: unknown) {
      await edge.close();
      throw error;
    }
    return Object.freeze({
      server,
      fetch: (request: Request) => edge.fetch(request),
      resourceMetadataUrl: edge.resourceMetadataUrl,
      close: async () => {
        if (server.listening) {
          server.closeAllConnections();
          await new Promise<void>((resolve) => server.close(() => resolve()));
        }
        await edge.close();
      },
    });
  };

  // 21A-20: the watch copy's one operator line, the first time a listener is asked for.
  let watchLineLogged = false;
  const createApproverListener = async (opts?: ApproverListenerOptions): Promise<MCPackApproverListener> => {
    if (process.platform === 'win32') throw new Error(POSIX_ONLY_MESSAGE);
    const developer = assembled.developer;
    const verifying = identity.verifier !== undefined && identity.resources.approver !== undefined;
    if (!verifying && developer === undefined) {
      throw new Error(
        'MCPack: the approver API needs identity.verifier and identity.resources.approver (its own audience).',
      );
    }
    const input = {
      // The handle's queue: through D9 when there is a journal (19-09; journal_unavailable).
      queue: assembled.handle.approvals,
      // Endpoint 'approver': the approver API's own audience, so an MCP token is refused (AP-6).
      authenticate: verifying
        ? (authorization: string | undefined) => runtime.authenticate('approver', authorization)
        : () => Promise.reject(new Error('MCPack: no approver token verifier.')),
      developer: developer === undefined ? undefined : { principal: developer.principal, tokenFile: developer.tokenFile },
      options: opts,
      // CTO 2026-12-16: an enforce copy refuses a default socket under the temporary directory (the journal's own when it
      // is over 103 bytes, or the one without a journal); the listener says so once the options are read.
      refuseDefaultSocket:
        mode === 'enforce' && (assembled.journal === undefined || journalSocketPath(assembled.journal.config.dir) === undefined)
          ? APPROVER_SOCKET_UNDER_TMPDIR
          : undefined,
      // 22-23: as long as a drain gives what is in flight.
      answers,
      answerBoundMs: ANSWER_WAIT_MS + (assembled.journal?.config.durableWaitTimeoutMs ?? 0),
    };
    // 20-11a (draft §5.1 step 1): a closing copy starts no listener; one that started meanwhile is closed.
    if (gate.isClosing()) throw new Error(LISTENER_AFTER_DESTROY);
    const slot = JOURNAL_SLOTS.get(gate);
    // 21A-20 (draft 2.6, A-14, B-21A-13): a watch copy takes no listener duty and binds nothing; one script serves a
    // deployment in either mode. The options are checked as enforce's are, and the operator hears of it once.
    if (mode === 'watch') {
      const listener = startWatchApproverListener(
        {
          ...input,
          ...(assembled.journal === undefined
            ? {}
            : { defaultSocketPath: journalApproverSocketPath(assembled.journal.config.dir, assembled.manifest!.manifest.deployment.id, currentEnvironment()) }),
        },
        currentEnvironment(),
      );
      if (!watchLineLogged) {
        watchLineLogged = true;
        (EVIDENCE_IO.get(gate)?.log ?? ((line: string) => console.error(line)))(WATCH_LISTENER_LINE);
      }
      assembled.metrics.register('approverListener', () => ({ active: false }));
      return listener;
    }
    // 21A-12b (draft §1.9, A-14): an enforce copy listens only where `owner` and `mode` accept the socket's directory.
    if (mode === 'enforce') {
      const given = givenSocketPath(opts);
      const refusal = given === undefined ? undefined : judgeSocketDirectoryOf(gate, dirname(given));
      if (refusal !== undefined) throw new Error(refusal);
    }
    const listener =
      assembled.journal === undefined || slot?.duties === undefined
        ? await startApproverListener(input)
        : await startApproverDuty(assembled, assembled.journal, slot, input);
    if (gate.isClosing()) {
      await listener.close().catch(() => undefined);
      throw new Error(LISTENER_AFTER_DESTROY);
    }
    // destroy() closes every listener it finds here (§5.1 step 1).
    SHUTDOWNS.get(gate)?.listeners.add(listener);
    // §8 approverListener (19-12): whether this copy listens now.
    assembled.metrics.register('approverListener', () => ({ active: listener.active }));
    return listener;
  };

  return Object.freeze({ handle: assembled.handle, serveStdio, createHttpListener, createApproverListener });
}
