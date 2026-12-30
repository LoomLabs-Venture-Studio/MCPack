export { mcpack } from './wrap.js';
export { createMCPackServer } from './build.js';
// Phase 18 — proxy mode (18-18; D-18-09, D-18-30); Phase 21D: 1 to 64 tool servers, and your own tools beside them
export { createMCPackProxy } from './proxy.js';

export type {
  MCPackConfig,
  // Phase 21 — enforce mode's configuration (21A-09a; contracts draft §1.2)
  EnforceConfig,
  MCPackServerConfig,
  MCPackToolDefinition,
  MCPackHandlerContext,
  MCPackServer,
  RoleConfig,
  IndexConfig,
  SessionConfig,
  SearchToolResponse,
  SearchResult,
  ToolCallResult,
  MCPackHandle,
  EmbeddingProvider,
  // NEW Phase 9 — additive analytics types (REQ-v11-analytics-api):
  AnalyticsEvent,
  AnalyticsByRoleSummary,
  AnalyticsSnapshot,
  AnalyticsOptions,
  // Phase 17 — build mode on SDK 2.x (17-13)
  ToolDefinition,
  StdioServeOptions,
  HttpListenerOptions,
  MCPackHttpListener,
  // Phase 18 — the approver API and the developer approver (18-13; ADR-004 decision 10)
  ApproverListenerOptions,
  MCPackApproverListener,
  DeveloperApproverConfig,
  // Phase 18 — proxy mode (18-18; D-18-09, D-18-30)
  MCPackProxyConfig,
  UpstreamConfig,
  HttpUpstreamConfig,
  // Phase 19 — the sealed manifest (19-06; 19-FORMAT-DRAFT §5, §6.1)
  ManifestConfig,
  // Phase 19 — the durable journal (19-07; 19-FORMAT-DRAFT §6.1)
  JournalConfig,
  // Phase 19 — evidence sinks and D9 (19-09; 19-FORMAT-DRAFT §6.1)
  EvidenceConfig,
} from './types.js';

// Phase 20 — tool pins for build and wrap mode's manifest (20-12a; 20-CONTRACTS-DRAFT §5.2, D-20-23 (6))
export { manifestToolPins } from './manifest/manifest.js';
export type { ManifestToolEntry } from './manifest/manifest.js';

// Phase 19 — handle.metrics() (19-07; board Q9 (a), 19-FORMAT-DRAFT §8)
export type { MCPackMetrics } from './metrics.js';

// Phase 19 — evidence: sinks, the record union, verifying a sink's records (19-09; 19-FORMAT-DRAFT §3, §6.3, §10)
export { fileEvidenceSink } from './evidence/file-sink.js';
export type { FileEvidenceSinkOptions } from './evidence/file-sink.js';
// Phase 20 — a file sink's records, in order, for verifyEvidenceChain (20-12b; 20-CONTRACTS-DRAFT §5.4)
export { readFileSinkRecords } from './evidence/file-sink-reader.js';
export type { EvidenceSink, CheckpointStore, Checkpoint } from './contracts.js';
export { verifyEvidenceChain } from './evidence/verify.js';
export type { EvidenceChainOptions, EvidenceChainResult, EvidenceChainProblem } from './evidence/verify.js';
// Phase 21 — evidence of a later version's phases (docs/contracts.md §9.1)
export { isKnownEvidenceRecord } from './evidence/verify.js';
export type { EvidenceWireRecord, UnknownPhaseRecord } from './contracts.js';
export type { EvidenceProfile } from './evidence/profile.js';
export type {
  EvidenceRecord,
  CallerEvidenceRecord,
  // Phase 21 — where enforce mode would have refused or held a watch call (docs/contracts.md §9.10)
  WouldBeStage,
  // Phase 21 — what a caller record says about the request's `_meta` (docs/contracts.md §4.5)
  MetaEvidence,
  GateEvidenceRecord,
  EvidencePhase,
  // Phase 20 — the two halves of EvidencePhase, as docs/contracts.md's contract map lists them (20-RV-5)
  CallerEvidencePhase,
  GateEvidencePhase,
  Facts,
  TruncatedFact,
  ApprovalEvidence,
  ClockEvidence,
  // Phase 21 — what a proxy gate's `start` record says (21D)
  StartEvidence,
  HashSetting,
  HashAlg,
  Digest,
  KeyedDigest,
} from './contracts.js';

// Phase 18 — deployment keys (18-03, D-18-03)
export { configKeyProvider, fileKeyProvider } from './keys/index.js';
export type {
  KeyPurpose,
  KeyRing,
  KeyProvider,
  KeyEntryConfig,
  KeyRingConfig,
  DeploymentKeysConfig,
  FileKeyProviderOptions,
} from './keys/index.js';

// Phase 18 — the rulebook (18-06, D-18-04, D-18-29)
export type {
  ArgPath,
  CanonicaliseStep,
  ConditionOp,
  Condition,
  SessionCondition,
  Rulebook,
  ToolRule,
  TargetRule,
  HoldRule,
  PlanCaps,
  RollingCap,
  AdmissionLimits,
} from './rulebook/types.js';

/** @since v2.0 (Phase 21) */
export type { MetaKeyRule } from './rulebook/types.js';

// Phase 18 — the pluggable risk engine (18-06, ADR-004 decision 3)
export type {
  RiskEngine,
  Decision,
  Outcome,
  Severity,
  RuleHit,
  Limits,
  CallContext,
  PlanContext,
  PlanRequest,
  PlanView,
} from './contracts.js';

// Phase 21C — the response hook's and the session's types and constants (docs/contracts.md §3.5, §3.6)
export { RESPONSE_TIMEOUT_MS, SESSION_IDLE_MS } from './contracts.js';
export type {
  ProjectedPart,
  ResultProjection,
  ResponseContext,
  ResponseOutput,
  UnscreenedReason,
  UnscreenedMark,
  SessionView,
} from './contracts.js';

// Phase 18 — approvals and the run on approval (18-11; ADR-004 ApprovalQueue, HoldStatement, SignedAction, CallerStatusCheck)
export type { ApprovalQueue, ApprovalDecisionResponse } from './approvals/queue.js';
export type { ApprovalDecisionRequest, ApprovalRefusal } from './approvals/rule-ar.js';
export type { HoldStatement, PlanScope, SignedAction } from './approvals/statement.js';
export type { CallerStatusCheck } from './approvals/caller-status.js';
export type { HoldRefusal } from './holds/hold-store.js';
export type { HoldStatus } from './state/store.js';

// Phase 18 — dead letters (18-12; ADR-004 DeadLetterView, DeadLetterAction, ProofVerifier, ExecutionRecord, Requester)
export type {
  DeadLetterView,
  DeadLetterAction,
  DeadLetterActionResponse,
  DeadLetterRefusal,
  ExecutionRecord,
  ExecutionErrorClass,
  ProofVerifier,
} from './approvals/dead-letter.js';
export type { Requester } from './approvals/statement.js';

// Phase 18 — what an approver sees (18-13; ADR-004 HoldView)
export type { HoldView } from './approver/hold-view.js';

// Phase 18 — hold events and signed webhooks (18-14; ADR-004 decision 11, HoldEvent, HoldEventSubscriber)
export { verifyHoldWebhook } from './events/verify.js';
export type { HoldWebhookHeaders, HoldWebhookRejection, VerifyHoldWebhookOptions, VerifyHoldWebhookResult } from './events/verify.js';
export type { HoldEventSubscriber } from './events/delivery.js';
export type { HoldEvent, HoldEventType } from './state/store.js';
// Phase 18 — hold-event delivery in a served deployment (18-15; ADR-004 decision 11)
export type { HoldEventsConfig, HoldEventWebhookConfig } from './types.js';

// Phase 18 — approval connectors and the approver API client (18-15; D-18-05, ADR-004 decision 10)
export { createApproverClient, ApproverClientError } from './approver/client.js';
export type { ApproverClient, ApproverClientOptions, ApproverClientErrorCode } from './approver/client.js';
export { runApprovalConnector } from './approver/connector.js';
export type {
  ApprovalConnector,
  ApprovalConnectorContext,
  ApprovalConnectorDecision,
  ApprovalConnectorReceiver,
  ApprovalConnectorReceiverOptions,
  RunApprovalConnectorOptions,
} from './approver/connector.js';

// Phase 17 — identity configuration (17-05, 17-12)
export type { IdentityConfig, TrustedIssuerConfig, StaticPrincipalConfig } from './identity/config.js';
export type { RoleMappingRule } from './identity/role-mapping.js';

// Phase 20 — MCPack's own rule IDs, which engines and rulebooks may not use (20-05a; contracts draft §2.1 rule 8)
export { RESERVED_RULE_PREFIXES, RESERVED_RULE_IDS } from './contracts.js';

// Phase 17 — ADR-004 identity contracts (D-17-12)
export type {
  Principal,
  VerifiedToken,
  IdentityResolver,
  PersonResolver,
  RoleMapping,
  DelegationHop,
  CallToolArguments,
  GateMode,
} from './contracts.js';
