/**
 * `@llvs/mcpack/conformance`: the conformance suite for adapters (ADR-004 v1;
 * contracts draft §3). It checks an adapter against the contracts with core's
 * own code, from a test runner or a plain `node` script, with no runtime
 * dependency.
 *
 * What it can't prove (draft §3.6): engine determinism is checked on the
 * corpus given, not proven; everything runs in the caller's process, so a race
 * between processes is out of its reach.
 *
 * @since v2.0 (Phase 20)
 */
export { SUITE_VERSION, CONTRACTS, formatReport } from './report.js';
export type { ConformanceProperty, CheckResult, ConformanceReport } from './report.js';
export { callContext, planContext, responseContext } from './contexts.js';
export type { RiskEngineCheckOptions } from './contexts.js';
export { checkRiskEngine } from './engine.js';
export { sampleEvidenceRecords } from './records.js';
export type { SampleRecordOptions } from './records.js';
export { checkEvidenceSink } from './sink.js';
export type { EvidenceSinkCheckOptions, SinkOpener, SinkPlace } from './sink.js';
export { checkCheckpointStore } from './store.js';
export type { CheckpointStoreCheckOptions, StoreOpener, StorePlace } from './store.js';
