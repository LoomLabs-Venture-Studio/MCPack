/**
 * The checkpoint-store checks (contracts draft §2.3, §3.3, §3.4; 20-09b):
 * `checkCheckpointStore` over MCPack's two references (the tests' remote
 * store and the file sink's local store), each broken store failing exactly
 * its checks, the hooks' own failures, and calls that never answer.
 *
 * Calls that never answer are tested through `checkCheckpointStoreWithin`,
 * the same checks with a shorter deadline than core's 10 s (store.ts).
 */
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { canonicalise } from '../src/canonical.js';
import * as conformance from '../src/conformance/index.js';
import { checkCheckpointStore, formatReport } from '../src/conformance/index.js';
import type { CheckpointStoreCheckOptions, ConformanceReport, StoreOpener, StorePlace } from '../src/conformance/index.js';
import { checkCheckpointStoreWithin } from '../src/conformance/store.js';
import { checkpointProblem } from '../src/evidence/checkpoint.js';
import type { Checkpoint, CheckpointStore } from '../src/evidence/sink.js';
import {
  abortIgnoringStores,
  cachingStores,
  chainRuleOnlyStores,
  clampingIncomingAlgStores,
  credentialsNullStores,
  decoratingStores,
  deploymentBlindStores,
  deploymentQuotingStores,
  evidenceSeqStrictStores,
  downNullStores,
  fileStores,
  fiveCaseStores,
  forkAcceptingStores,
  hangingRefusalStores,
  historyAckingStores,
  incomingAlgStores,
  jsonEqualityStores,
  lateCommittingStores,
  leakingStores,
  malformedAcceptingStores,
  malformedConflictStores,
  malformedFirstStores,
  objectStores,
  perInstanceLockStores,
  quotingStores,
  reviewRound2Stores,
  seqDiffersStores,
  stringRefusalStores,
  tornKeepingStores,
  tornVisibleStores,
  tsClampingStores,
  tsStrictStores,
  unlockedStores,
  variantStores,
  writeBackStores,
  wrongCredentialsWritingStores,
} from './support/broken-stores.js';
import { memoryCheckpointStores } from './support/memory-checkpoint-store.js';
import type { StoreHarness } from './support/memory-checkpoint-store.js';

const IDS = ['C1', 'C2', 'C3', 'C4', 'C5', 'C6', 'R1', 'R2', 'R3', 'R4', 'X1', 'X2', 'X3', 'X4', 'V1', 'V2'];
const SENTINEL = 'SENTINEL-4c9e-do-not-echo';

let root: string;
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'mcpack-conformance-store-'));
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});
let dirs = 0;
const freshRoot = (): string => join(root, `r${(dirs += 1)}`);

const failing = (report: ConformanceReport): string[] => report.results.filter((r) => r.status === 'fail').map((r) => r.id);
const statusOf = (report: ConformanceReport, id: string) => report.results.find((r) => r.id === id)!;
const messageOf = (report: ConformanceReport, id: string): string | undefined => statusOf(report, id).message;

/** The harness's hooks, all given. */
const hooks = (h: StoreHarness): CheckpointStoreCheckOptions => ({ fault: h.fault, wrongCredentials: h.wrongCredentials });

describe('checkCheckpointStore: the options (draft §3.3)', () => {
  it('is exported from the package entry', () => {
    expect(conformance.checkCheckpointStore).toBe(checkCheckpointStore);
  });

  it('refuses an opener or options it cannot use, with MCPack: texts', async () => {
    const h = memoryCheckpointStores();
    await expect(checkCheckpointStore(undefined as never)).rejects.toThrow(
      'MCPack: checkCheckpointStore needs an opener: a function from { storage, deployment } to a CheckpointStore.',
    );
    await expect(checkCheckpointStore(h.open, 5 as never)).rejects.toThrow("MCPack: checkCheckpointStore's options must be an object.");
    await expect(checkCheckpointStore(h.open, { timeoutMs: 5 } as never)).rejects.toThrow('MCPack: checkCheckpointStore has no option "timeoutMs".');
    await expect(checkCheckpointStore(h.open, { fault: {} as never })).rejects.toThrow(
      'MCPack: options.fault must be a function from { storage, deployment } to { down, up, tearNextAppend? }.',
    );
    await expect(checkCheckpointStore(h.open, { wrongCredentials: 'no' as never })).rejects.toThrow(
      'MCPack: options.wrongCredentials must be a function from { storage, deployment } to a CheckpointStore, or null.',
    );
    await expect(checkCheckpointStore(h.open, { seed: 1.5 })).rejects.toThrow('MCPack: options.seed must be an integer.');
    await expect(checkCheckpointStore(h.open, { label: 3 as never })).rejects.toThrow('MCPack: options.label must be a string.');
  });
});

describe('checkCheckpointStore: the references pass (SC1)', () => {
  it("the tests' remote store, with every hook: ok, nothing unchecked; X4 doesn't apply", async () => {
    const h = memoryCheckpointStores();
    const report = await checkCheckpointStore(h.open, hooks(h));
    expect(report.results.map((r) => r.id)).toEqual(IDS);
    expect(failing(report)).toEqual([]);
    expect(report.notChecked).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.kind).toBe('checkpoint_store');
    expect(report.subject).toBe('remote checkpoint store');
    expect(statusOf(report, 'X4')).toMatchObject({
      status: 'skip',
      message: "doesn't apply to a remote store: its append is one request, which the service makes atomic or not (docs/contracts.md §14.4)",
    });
    expect(report.results.filter((r) => r.status === 'skip').map((r) => r.id)).toEqual(['X4']);
    expect(report.results.every((r) => r.level === 'required')).toBe(true);
    // Every check on fresh storage: C1 three (sha384, sha512, a switch from one to the other), the rest one each.
    expect(h.storages.size).toBe(18);
    expect(Object.isFrozen(report)).toBe(true);
  });

  it('the file sink\'s local store, with its fault hook: ok, nothing unchecked; C6 and R4 don\'t apply', async () => {
    const files = fileStores(freshRoot());
    const report = await checkCheckpointStore(files.open, { fault: files.fault });
    expect(failing(report)).toEqual([]);
    expect(report.notChecked).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.subject).toBe('local checkpoint store');
    expect(statusOf(report, 'C6')).toMatchObject({ status: 'skip', message: "doesn't apply to a local store, which has one appender (docs/contracts.md §9.5 rule 6)" });
    expect(statusOf(report, 'R4')).toMatchObject({ status: 'skip', message: "doesn't apply to a local store, which has no credentials" });
    expect(files.refused.count).toBeGreaterThanOrEqual(2);
    expect(files.refused.torn).toBe(1);
    expect(formatReport(report).split('\n')[0]).toBe('local checkpoint store: ok (checkpoint_store; conformance suite 1, adr004-v1)');
  });

  it('a local store in memory passes too', async () => {
    const h = memoryCheckpointStores({ location: 'local' });
    const report = await checkCheckpointStore(h.open, { fault: h.fault, label: 'memory (local)' });
    expect(failing(report)).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.subject).toBe('memory (local)');
  });

  it('a remote store that waits on a down storage until the signal aborts passes: no answer by the deadline is a rejection, as core treats it', async () => {
    const h = variantStores({ waitsWhileDown: true });
    const report = await checkCheckpointStoreWithin(300, h.open, hooks(h));
    expect(failing(report)).toEqual([]);
    expect(report.ok).toBe(true);
  });
});

describe('checkCheckpointStore: a hook not given (draft §3.2, open item 2)', () => {
  it('without fault, X1 and X2 are not checked (and a local store\'s X4): ok is false, nothing fails', async () => {
    const files = fileStores(freshRoot());
    const local = await checkCheckpointStore(files.open);
    expect(failing(local)).toEqual([]);
    expect(local.ok).toBe(false);
    const NO_FAULT = 'not run: options.fault was not given (a hook that takes the storage down and up)';
    const NO_TEAR = 'not run: options.fault with tearNextAppend was not given (a hook that makes the next append stop partway, as a crash would)';
    expect(local.notChecked).toEqual([
      { id: 'X1', reason: NO_FAULT },
      { id: 'X2', reason: NO_FAULT },
      { id: 'X4', reason: NO_TEAR },
    ]);
    expect(statusOf(local, 'X1')).toMatchObject({ status: 'skip', message: NO_FAULT });

    const h = memoryCheckpointStores();
    const remote = await checkCheckpointStore(h.open, { wrongCredentials: h.wrongCredentials });
    expect(remote.notChecked.map((n) => n.id)).toEqual(['X1', 'X2']);
  });

  it('a local store whose fault has no tearNextAppend: X4 is not checked', async () => {
    const files = fileStores(freshRoot());
    const report = await checkCheckpointStore(files.open, { fault: (place) => ({ down: files.fault(place).down, up: files.fault(place).up }) });
    expect(report.notChecked.map((n) => n.id)).toEqual(['X4']);
    expect(failing(report)).toEqual([]);
  });

  it('a remote store: R4 needs wrongCredentials (not given: not checked), and null says it has none (skip, ok)', async () => {
    const h = memoryCheckpointStores();
    const missing = await checkCheckpointStore(h.open, { fault: h.fault });
    expect(missing.notChecked).toEqual([
      { id: 'R4', reason: 'not run: options.wrongCredentials was not given (a store opened with wrong credentials, or null when the store has none)' },
    ]);
    expect(missing.ok).toBe(false);
    const none = await checkCheckpointStore(h.open, { fault: h.fault, wrongCredentials: null });
    expect(statusOf(none, 'R4')).toMatchObject({ status: 'skip', message: "doesn't apply: options.wrongCredentials is null (the store has no credentials)" });
    expect(none.notChecked).toEqual([]);
    expect(none.ok).toBe(true);
  });
});

describe('checkCheckpointStore: each broken store fails exactly its checks (draft §3.4)', () => {
  const table: [string, () => StoreHarness, string[]][] = [
    ['accepts a fork', forkAcceptingStores, ['C3']],
    ['acknowledges again any checkpoint it holds, not only the latest', historyAckingStores, ['C1']],
    ['takes a successor whose seq differs from the latest\'s, even a lower one', seqDiffersStores, ['C1']],
    ['refuses a lower ts', tsStrictStores, ['C4']],
    // #6: the second review's holes.
    ['stores a lower ts as the latest\'s (clamps it)', tsClampingStores, ['C4']],
    // 20-RV-11: rule 2 takes a successor whose evidenceSeq is equal (no evidence since the latest, only state).
    ['takes a successor only when its evidenceSeq is greater', evidenceSeqStrictStores, ['C1']],
    ['acknowledges a duplicate by JSON.stringify and needs a greater evidenceSeq (the review\'s, round 2)', reviewRound2Stores, ['C1']],
    ['acknowledges a duplicate only by JSON.stringify, its keys in the same order, not canonically', jsonEqualityStores, ['C1']],
    ['digests the latest with the incoming checkpoint\'s method', incomingAlgStores, ['C1']],
    ['clamps a lower ts and digests with the incoming method (the review\'s)', clampingIncomingAlgStores, ['C1', 'C4']],
    ['returns a torn append to a fresh instance (local)', tornVisibleStores, ['X4']],
    ['refuses another deployment\'s checkpoint naming it', deploymentQuotingStores, ['V2']],
    ['takes a malformed first checkpoint on an empty store', malformedFirstStores, ['V1']],
    ['rejects with a string, not an Error', stringRefusalStores, ['R4', 'X3', 'V1', 'V2']],
    ['two oks in a concurrent round on one instance (local)', unlockedStores, ['C5']],
    ['two oks in a concurrent round across instances (remote)', perInstanceLockStores, ['C6']],
    // C4 also compares latest exactly; X4 also asks a fresh instance after a torn append.
    ['latest adds a field', decoratingStores, ['C4', 'R1']],
    ['a fresh instance sees nothing (local)', cachingStores, ['R2', 'X4']],
    ['deployments see each other (remote)', leakingStores, ['R3']],
    ['wrong credentials answer null', credentialsNullStores, ['R4']],
    ['writes a checkpoint sent with wrong credentials, then rejects it', wrongCredentialsWritingStores, ['R4']],
    ['null when it can\'t read', downNullStores, ['X1']],
    ['ok while down (write-back)', writeBackStores, ['X2']],
    ['acts on an aborted signal', abortIgnoringStores, ['X3']],
    ['keeps a torn append (local)', tornKeepingStores, ['X4']],
    ['accepts a malformed checkpoint', malformedAcceptingStores, ['V1']],
    ['refuses only the five malformations V1 used to send', fiveCaseStores, ['V1']],
    ['answers conflict for a malformed checkpoint', malformedConflictStores, ['V1']],
    ['quotes the checkpoint it refuses', quotingStores, ['V1']],
    ["accepts another deployment's checkpoint (remote)", deploymentBlindStores, ['V2']],
    ['judges by the chain rule alone, as the file store did before B-20-7 (local)', chainRuleOnlyStores, ['R3', 'V1', 'V2']],
  ];
  for (const [name, make, expected] of table) {
    it(`${name}: fails ${expected.join(', ')}`, async () => {
      const h = make();
      const report = await checkCheckpointStore(h.open, hooks(h));
      expect(failing(report)).toEqual(expected);
      expect(report.notChecked).toEqual([]);
      expect(report.ok).toBe(false);
    });
  }

  it('says what failed, in fixed texts', async () => {
    const run = async (h: StoreHarness, id: string) => messageOf(await checkCheckpointStore(h.open, hooks(h)), id);
    expect(await run(forkAcceptingStores(), 'C3')).toBe('a fork extending checkpoint 1 of 3 answered ok, not conflict');
    expect(await run(historyAckingStores(), 'C1')).toBe('case 13 of 14 (the first checkpoint again, after the second) answered ok, not conflict');
    expect(await run(seqDiffersStores(), 'C1')).toBe('case 5 of 14 (a successor whose seq is lower) answered ok, not conflict');
    expect(await run(evidenceSeqStrictStores(), 'C1')).toBe('case 14 of 14 (a successor whose evidenceSeq is equal) answered conflict, not ok');
    // The review's store conflicts on the reordered duplicate first: it isn't JSON-equal, and its evidenceSeq is the latest's.
    expect(await run(reviewRound2Stores(), 'C1')).toBe('case 12 of 14 (the second checkpoint again, its keys in another order) answered conflict, not ok');
    expect(await run(jsonEqualityStores(), 'C1')).toBe('case 12 of 14 (the second checkpoint again, its keys in another order) answered conflict, not ok');
    expect(await run(tsStrictStores(), 'C4')).toBe('a checkpoint extending the latest with a lower ts answered conflict, not ok: ts is not part of the rule');
    expect(await run(unlockedStores(), 'C5')).toBe('round 1 of 32: both appends answered ok');
    expect(await run(perInstanceLockStores(), 'C6')).toBe('round 1 of 32: both appends answered ok');
    expect(await run(decoratingStores(), 'R1')).toBe('latest fails checkpointProblem: its fields are not exactly the ten Checkpoint fields');
    expect(await run(cachingStores(), 'R2')).toBe("a fresh instance's latest answered null, not what the first instance's did");
    expect(await run(leakingStores(), 'R3')).toBe("deployment B's latest answered A's first checkpoint while only A had appended, not null");
    expect(await run(credentialsNullStores(), 'R4')).toBe('with wrong credentials, latest answered null: it must reject, never answer null');
    expect(await run(wrongCredentialsWritingStores(), 'R4')).toBe(
      'after an append with wrong credentials was refused, latest answered the checkpoint sent with wrong credentials, not null: the history changed',
    );
    expect(await run(downNullStores(), 'X1')).toBe("latest answered null while the storage was down: a store that can't read must reject, never answer null");
    expect(await run(writeBackStores(), 'X2')).toBe('an append answered ok while the storage was down: it must reject');
    expect(await run(abortIgnoringStores(), 'X3')).toBe('under an already-aborted signal, latest answered the first checkpoint: it must reject with an Error');
    expect(await run(tornKeepingStores(), 'X4')).toBe('after the torn append, latest returned the torn checkpoint');
    const malformed = ': a malformed checkpoint must be rejected with an Error, never ok or conflict';
    expect(await run(malformedAcceptingStores(), 'V1')).toBe(`on an empty store, a first checkpoint with an extra field answered ok${malformed}`);
    expect(await run(malformedConflictStores(), 'V1')).toBe(`on an empty store, a first checkpoint with an extra field answered conflict${malformed}`);
    expect(await run(fiveCaseStores(), 'V1')).toBe(`case 6 of 13 (a seq that is not a whole number) answered ok${malformed}`);
    expect(await run(malformedFirstStores(), 'V1')).toBe(`on an empty store, a first checkpoint with an extra field answered ok${malformed}`);
    expect(await run(quotingStores(), 'V1')).toBe('the rejection of the first checkpoint with an extra field, on an empty store, quotes the checkpoint');
    expect(await run(deploymentBlindStores(), 'V2')).toBe(
      "a well-formed checkpoint for deployment B (B's first checkpoint), sent to the instance serving A, answered conflict: it must be rejected with an Error",
    );
    expect(await run(deploymentQuotingStores(), 'V2')).toBe("the rejection of a checkpoint for deployment B (B's first checkpoint) quotes the checkpoint");
    expect(await run(tsClampingStores(), 'C4')).toBe(
      'latest is the checkpoint with the lower ts, but not canonically what was appended: a store returns exactly what it acknowledged',
    );
    expect(await run(incomingAlgStores(), 'C1')).toBe('with a switch from sha384 to sha512, case 10 of 14 (the second checkpoint) answered conflict, not ok');
    expect(await run(tornVisibleStores(), 'X4')).toBe("after the torn append, a fresh instance's latest returned the torn checkpoint");
    expect(await run(stringRefusalStores(), 'R4')).toBe('with wrong credentials, latest answered a rejection that is not an Error: it must reject with an Error');
    const old = chainRuleOnlyStores();
    const report = await checkCheckpointStore(old.open, hooks(old));
    expect(messageOf(report, 'R3')).toBe("an append for deployment B on A's storage answered conflict: a local store holds one deployment and must reject it with an Error");
  });

  it('C1 runs the case table with a sha512 setting too, and names the case', async () => {
    // A store that hashes every predecessor with sha384, a fixed method, not the latest's own setting.alg.
    const fixed = (cp: Checkpoint) => `sha384:${createHash('sha384').update(canonicalise(cp, { undefinedMembers: 'omit' }), 'utf8').digest('hex')}`;
    const h = variantStores({
      verdict: (top, cp) => {
        if (top === null) return cp.prev === null ? 'append' : 'conflict';
        if (canonicalise(top, { undefinedMembers: 'omit' }) === canonicalise(cp, { undefinedMembers: 'omit' })) return 'equal';
        return cp.prev === fixed(top) && cp.seq > top.seq && cp.evidenceSeq >= top.evidenceSeq ? 'append' : 'conflict';
      },
    });
    const report = await checkCheckpointStore(h.open, hooks(h));
    expect(failing(report)).toContain('C1');
    expect(messageOf(report, 'C1')).toBe('with a sha512 setting, case 10 of 14 (the second checkpoint) answered conflict, not ok');
  });
});

describe('checkCheckpointStore: what a store answers, beyond a check', () => {
  /** A store whose calls are replaced. */
  const replaced = (over: Partial<Record<'latest' | 'append', (...a: never[]) => unknown>>, location: unknown = 'remote'): StoreOpener => {
    const h = memoryCheckpointStores();
    return (place: StorePlace) => {
      const inner = h.open(place) as CheckpointStore;
      return { location, latest: over.latest ?? inner.latest, append: over.append ?? inner.append } as CheckpointStore;
    };
  };

  it('an answer neither ok nor conflict, a getter that throws, and a value that is no checkpoint, in fixed texts', async () => {
    const odd = await checkCheckpointStore(replaced({ append: async () => ({ ok: 'yes' }) }), { wrongCredentials: null });
    expect(messageOf(odd, 'C1')).toBe('case 1 of 14 (a first checkpoint that names a predecessor) answered something that is neither ok nor conflict, not conflict');
    const getter = {
      get ok(): boolean {
        throw new Error(SENTINEL);
      },
    };
    const throwing = await checkCheckpointStore(replaced({ append: async () => getter }), { wrongCredentials: null });
    expect(messageOf(throwing, 'C1')).toBe('case 1 of 14 (a first checkpoint that names a predecessor) answered something that is neither ok nor conflict, not conflict');
    const text = await checkCheckpointStore(replaced({ latest: async () => SENTINEL }), { wrongCredentials: null });
    expect(messageOf(text, 'C1')).toBe('latest on fresh storage answered a value that is not a checkpoint, not null');
    expect(messageOf(text, 'R1')).toBe('latest fails checkpointProblem: it is not an object');
    const nothing = await checkCheckpointStore(replaced({ latest: async () => null }), { wrongCredentials: null });
    expect(messageOf(nothing, 'R1')).toBe('latest answered null after two appends were acknowledged');
  });

  it('a store that keeps checkpoints as the objects it was given, judged by core\'s rule, passes: the harness of the review\'s store is sound', async () => {
    const h = objectStores();
    const report = await checkCheckpointStore(h.open, hooks(h));
    expect(failing(report)).toEqual([]);
    expect(report.ok).toBe(true);
  });

  it("V1 sends a malformed checkpoint for each of checkpointProblem's refusals, each otherwise extending the latest where it can", async () => {
    const h = memoryCheckpointStores();
    const problems: string[] = [];
    const open: StoreOpener = async (place) => {
      const store = await h.open(place);
      if (!place.storage.startsWith('v1-')) return store;
      return {
        location: store.location,
        destination: store.destination,
        latest: (signal: AbortSignal) => store.latest(signal),
        append: (cp: Checkpoint, signal: AbortSignal) => {
          const problem = checkpointProblem(cp);
          if (problem !== null) problems.push(problem);
          return store.append(cp, signal);
        },
      };
    };
    const report = await checkCheckpointStore(open, hooks(h));
    expect(report.ok).toBe(true);
    // Every fixed text checkpointProblem has, once each, but the ten fields' (a missing one and an extra one).
    // First, on the empty store, a first checkpoint with an extra field; then the thirteen cases.
    expect(problems).toEqual([
      'its fields are not exactly the ten Checkpoint fields',
      'it is not an object',
      'its fields are not exactly the ten Checkpoint fields',
      'its fields are not exactly the ten Checkpoint fields',
      'v is not 0',
      'deployment is not a deployment ID',
      'seq is not a whole number from 1',
      'evidenceSeq is not a whole number from 1 to seq',
      'head is not a digest',
      'evidenceHead is not a digest',
      'policyHash is not a sha384 digest',
      'setting is not a hash setting',
      'ts is not a whole number of milliseconds',
      'prev is neither null nor a digest',
    ]);
    // A local store that skips the check and judges by the chain rule alone accepts the others.
    const blind = memoryCheckpointStores({ malformed: 'accept', checksDeployment: false, location: 'local' });
    const accepted: string[] = [];
    const counting: StoreOpener = async (place) => {
      const store = await blind.open(place);
      if (!place.storage.startsWith('v1-')) return store;
      return {
        location: store.location,
        destination: store.destination,
        latest: (signal: AbortSignal) => store.latest(signal),
        append: async (cp: Checkpoint, signal: AbortSignal) => {
          const answer = await store.append(cp, signal);
          const problem = checkpointProblem(cp);
          if (problem === null) return answer;
          if (answer.ok) {
            accepted.push(problem);
            // Take it back out, so the next case extends the first checkpoint again.
            blind.storages.get(place.storage)!.chains.get(place.storage)!.pop();
          }
          // Reject it anyway, so V1 goes on to the next case.
          throw new Error('MCPack test store: refused.');
        },
      };
    };
    await checkCheckpointStore(counting, { fault: blind.fault });
    // The array has no deployment or prev, and a prev that isn't a digest can't name the latest: those conflict.
    expect(accepted).toEqual([
      'its fields are not exactly the ten Checkpoint fields',
      'its fields are not exactly the ten Checkpoint fields',
      'its fields are not exactly the ten Checkpoint fields',
      'v is not 0',
      'deployment is not a deployment ID',
      'seq is not a whole number from 1',
      'evidenceSeq is not a whole number from 1 to seq',
      'head is not a digest',
      'evidenceHead is not a digest',
      'policyHash is not a sha384 digest',
      'setting is not a hash setting',
      'ts is not a whole number of milliseconds',
    ]);
  });

  it('an opener that throws, rejects or returns no store; a location that is neither local nor remote', async () => {
    const noop = { fault: () => ({ down: () => undefined, up: () => undefined }) };
    const thrown = await checkCheckpointStore(() => {
      throw new Error(SENTINEL);
    }, noop);
    expect(failing(thrown)).toEqual(IDS);
    expect(thrown.results.every((r) => r.message === 'the opener threw or rejected')).toBe(true);
    expect(thrown.subject).toBe('a checkpoint store that could not be opened');
    const rejected = await checkCheckpointStore(async () => Promise.reject(new Error(SENTINEL)));
    expect(messageOf(rejected, 'R2')).toBe('the opener threw or rejected');
    const NOT_A_STORE = "the opener returned something that is not a CheckpointStore (with location 'local' or 'remote')";
    expect(messageOf(await checkCheckpointStore(() => ({}) as never), 'C1')).toBe(NOT_A_STORE);
    expect(messageOf(await checkCheckpointStore(replaced({}, 'cloud')), 'V2')).toBe(NOT_A_STORE);
    const getter = Object.defineProperty({ latest: () => null, append: () => null }, 'location', {
      get() {
        throw new Error(SENTINEL);
      },
    });
    expect(messageOf(await checkCheckpointStore(() => getter as never), 'C1')).toBe(NOT_A_STORE);
  });

  it('fault hooks that throw, give no { down, up }, or whose down(), up() or tearNextAppend() rejects', async () => {
    const h = memoryCheckpointStores({ location: 'local' });
    const threw = await checkCheckpointStore(h.open, {
      fault: () => {
        throw new Error(SENTINEL);
      },
    });
    expect(failing(threw)).toEqual(['X1', 'X2', 'X4']);
    expect(messageOf(threw, 'X1')).toBe('the fault hook threw');
    const empty = await checkCheckpointStore(h.open, { fault: () => ({}) as never });
    expect(messageOf(empty, 'X2')).toBe('the fault hook returned no { down, up }');
    expect(messageOf(empty, 'X4')).toBe('the fault hook returned no { down, up }');
    const bad = (part: 'down' | 'up' | 'tearNextAppend') =>
      checkCheckpointStore(h.open, {
        fault: (place) => ({
          ...h.fault(place),
          [part]: async () => {
            throw new Error(SENTINEL);
          },
        }),
      });
    const down = await bad('down');
    expect(failing(down)).toEqual(['X1', 'X2']);
    expect(messageOf(down, 'X1')).toBe("fault's down() threw or rejected");
    const up = await bad('up');
    expect(failing(up)).toEqual(['X1', 'X2']);
    expect(messageOf(up, 'X2')).toBe("fault's up() threw or rejected");
    const tear = await bad('tearNextAppend');
    expect(failing(tear)).toEqual(['X4']);
    expect(messageOf(tear, 'X4')).toBe("fault's tearNextAppend() threw or rejected");
  });

  it('a wrongCredentials hook that throws or returns no store', async () => {
    const h = memoryCheckpointStores();
    const threw = await checkCheckpointStore(h.open, {
      fault: h.fault,
      wrongCredentials: () => {
        throw new Error(SENTINEL);
      },
    });
    expect(failing(threw)).toEqual(['R4']);
    expect(messageOf(threw, 'R4')).toBe('options.wrongCredentials threw or rejected');
    const none = await checkCheckpointStore(h.open, { fault: h.fault, wrongCredentials: () => 5 as never });
    expect(messageOf(none, 'R4')).toBe('options.wrongCredentials returned something that is not a CheckpointStore');
    // A wrong-credentials store that answers its append: never ok, never conflict.
    const answering = await checkCheckpointStore(h.open, {
      fault: h.fault,
      wrongCredentials: (place) => ({ ...h.wrongCredentials(place), append: async () => ({ ok: true }) }) as CheckpointStore,
    });
    expect(messageOf(answering, 'R4')).toBe('with wrong credentials, append answered ok: it must reject with an Error');
  });

  it('no message quotes what a store, a hook or an error carried', async () => {
    const reports: ConformanceReport[] = [];
    for (const make of [quotingStores, malformedAcceptingStores, decoratingStores, leakingStores]) {
      const h = make();
      reports.push(await checkCheckpointStore(h.open, hooks(h)));
    }
    const h = variantStores({
      before: () => {
        throw new Error(SENTINEL);
      },
    });
    reports.push(await checkCheckpointStore(h.open, hooks(h)));
    for (const report of reports) {
      for (const result of report.results) expect(result.message ?? '').not.toContain(SENTINEL);
      expect(formatReport(report)).not.toContain(SENTINEL);
    }
  });
});

describe("checkCheckpointStore: every check's other failures, in fixed texts", () => {
  /** `h`'s stores with some calls replaced; `inner` is the instance underneath. */
  const wrapping =
    (h: StoreHarness, wrap: (inner: CheckpointStore, place: StorePlace) => Partial<Record<'latest' | 'append', unknown>>): StoreOpener =>
    async (place) => {
      const inner = await h.open(place);
      return { location: inner.location, latest: (s: AbortSignal) => inner.latest(s), append: (cp: Checkpoint, s: AbortSignal) => inner.append(cp, s), ...wrap(inner, place) } as CheckpointStore;
    };
  const run = async (open: StoreOpener, h: StoreHarness) => checkCheckpointStore(open, hooks(h));

  it('a store that writes a checkpoint even when it rejects the append (R3 local, X2, X3, V2)', async () => {
    // It writes into the chain of the checkpoint's own deployment, then rejects as it should.
    const writesAnyway = (h: StoreHarness, location: 'local' | 'remote') =>
      wrapping(h, (inner, place) => ({
        append: async (cp: Checkpoint, signal: AbortSignal) => {
          try {
            return await inner.append(cp, signal);
          } catch (error) {
            const key = location === 'local' ? place.storage : `${place.storage}\u0000${cp.deployment}`;
            const chains = h.storages.get(place.storage)!.chains;
            chains.set(key, [...(chains.get(key) ?? []), canonicalise(cp, { undefinedMembers: 'omit' })]);
            throw error;
          }
        },
      }));
    const local = memoryCheckpointStores({ location: 'local' });
    expect(messageOf(await run(writesAnyway(local, 'local'), local), 'R3')).toBe("latest answered B's first checkpoint, not A's first checkpoint");
    const remote = memoryCheckpointStores();
    const report = await run(writesAnyway(remote, 'remote'), remote);
    expect(messageOf(report, 'X2')).toBe('after up(), latest answered the second checkpoint, not the checkpoint held before: the history changed');
    expect(messageOf(report, 'X3')).toBe('afterwards latest answered the second checkpoint, not the checkpoint held before: the history changed');
    expect(messageOf(report, 'V2')).toBe("B's latest changed: it answered null before the refused appends, and one extending A's latest after");
  });

  it("a store whose latest for B forgets B's chain (R3 remote); one that answers ok under an aborted signal without writing (X3)", async () => {
    const h = memoryCheckpointStores();
    const forgetsB = wrapping(h, (_inner, place) => (place.deployment === 'conformance-b' ? { latest: async () => null } : {}));
    expect(messageOf(await run(forgetsB, h), 'R3')).toBe("B's latest answered null, not B's first checkpoint");
    const answersAborted = wrapping(h, (inner) => ({
      append: async (cp: Checkpoint, signal: AbortSignal) => (signal.aborted ? { ok: true } : inner.append(cp, signal)),
    }));
    expect(messageOf(await run(answersAborted, h), 'X3')).toBe('under an already-aborted signal, append answered ok: it must reject with an Error');
  });

  it('local stores that mishandle a torn append: answer ok, then lose the chain, or drop the next append (X4)', async () => {
    const answersOk = memoryCheckpointStores({ location: 'local' });
    const okTorn = wrapping(answersOk, (inner) => ({
      append: async (cp: Checkpoint, signal: AbortSignal) => inner.append(cp, signal).catch(() => ({ ok: true })),
    }));
    expect(messageOf(await run(okTorn, answersOk), 'X4')).toBe('the torn append answered ok: an append that stopped partway must reject (docs/contracts.md §9.5 rule 4)');
    const loses = memoryCheckpointStores({ location: 'local' });
    const losing = wrapping(loses, (inner) => {
      let failed = false;
      return {
        append: (cp: Checkpoint, signal: AbortSignal) =>
          inner.append(cp, signal).catch((error: unknown) => {
            failed = true;
            throw error;
          }),
        latest: (signal: AbortSignal) => (failed ? Promise.reject(new Error(SENTINEL)) : inner.latest(signal)),
      };
    });
    expect(messageOf(await run(losing, loses), 'X4')).toBe('after the torn append, latest answered a rejection, not the last whole checkpoint');
    const drops = memoryCheckpointStores({ location: 'local' });
    const dropping = wrapping(drops, (inner) => {
      let failed = false;
      return {
        append: (cp: Checkpoint, signal: AbortSignal) =>
          failed
            ? Promise.resolve({ ok: true })
            : inner.append(cp, signal).catch((error: unknown) => {
                failed = true;
                throw error;
              }),
      };
    });
    expect(messageOf(await run(dropping, drops), 'X4')).toBe('latest answered the first checkpoint, not the next checkpoint');
  });

  it('C2: latest changes after a conflict; C5: an append rejected in a round; R1: another ts; R2 and R1: values that cannot be read', async () => {
    const h = memoryCheckpointStores();
    const toggling = wrapping(h, (inner) => {
      let conflicts = 0;
      return {
        append: async (cp: Checkpoint, signal: AbortSignal) => {
          const answer = await inner.append(cp, signal);
          if (!answer.ok) conflicts += 1;
          return answer;
        },
        latest: (signal: AbortSignal) => (conflicts % 2 === 1 ? Promise.resolve(null) : inner.latest(signal)),
      };
    });
    expect(messageOf(await run(toggling, h), 'C2')).toBe(
      "after case 4 of 14 (a successor whose seq isn't greater) answered conflict, latest answered the first checkpoint, not null",
    );
    const busy = wrapping(h, (inner) => {
      let inFlight = 0;
      return {
        append: async (cp: Checkpoint, signal: AbortSignal) => {
          if (inFlight > 0) throw new Error(SENTINEL);
          inFlight += 1;
          try {
            return await inner.append(cp, signal);
          } finally {
            inFlight -= 1;
          }
        },
      };
    });
    expect(messageOf(await run(busy, h), 'C5')).toBe('round 1 of 32: an append answered a rejection');
    const shifted = wrapping(h, (inner) => ({
      latest: async (signal: AbortSignal) => {
        const cp = await inner.latest(signal);
        return cp === null ? null : { ...cp, ts: cp.ts + 1 };
      },
    }));
    expect(messageOf(await run(shifted, h), 'R1')).toBe('latest is not canonically equal to the last checkpoint appended');
    const big = wrapping(h, (inner) => ({
      latest: async (signal: AbortSignal) => {
        const cp = await inner.latest(signal);
        return cp === null ? null : { ...cp, ts: BigInt(cp.ts) };
      },
    }));
    expect(messageOf(await run(big, h), 'R2')).toBe("a fresh instance's latest is not canonically equal to the first instance's");
    const unreadable = wrapping(h, () => ({
      latest: async () =>
        new Proxy(
          {},
          {
            ownKeys() {
              throw new Error(SENTINEL);
            },
          },
        ),
    }));
    expect(messageOf(await run(unreadable, h), 'R1')).toBe('latest fails checkpointProblem: it could not be read');
    const getter = wrapping(h, () => ({
      latest: async () =>
        Object.defineProperty({}, 'deployment', {
          enumerable: true,
          get() {
            throw new Error(SENTINEL);
          },
        }),
    }));
    expect(messageOf(await run(getter, h), 'C1')).toBe('latest on fresh storage answered a value that is not a checkpoint, not null');
  });

  it('V1: a rejection that quotes any field value of the checkpoint fails; a fixed text with short numbers and a method name passes (n4)', async () => {
    const h = memoryCheckpointStores();
    /** Its refusals of a malformed checkpoint say `text(the checkpoint)`, read from the array's element for the array case. */
    const refusing = (text: (cp: Record<string, unknown>) => string): StoreOpener =>
      wrapping(h, (inner) => ({
        append: (cp: Checkpoint, signal: AbortSignal) =>
          inner.append(cp, signal).catch(() => {
            const c = (Array.isArray(cp) ? cp[0] : cp) as Record<string, unknown>;
            throw new Error(`MCPack test store: refused a checkpoint (${text(c)}).`);
          }),
      }));
    // V2 judges quoting too (#6); its seqs are too small to tell from a fixed text's, so it lets the seq by.
    const quotes: [string, (cp: Record<string, unknown>) => string, string[]][] = [
      ['the end of a digest', (cp) => String(cp['evidenceHead']).slice(-12), ['V1', 'V2']],
      ['the seq', (cp) => String(cp['seq']), ['V1']],
      ['the deployment', (cp) => String(cp['deployment']), ['V1', 'V2']],
      ["the setting's key ID", (cp) => String((cp['setting'] as { contentKeyId: unknown }).contentKeyId), ['V1', 'V2']],
      ['the ts', (cp) => String(cp['ts']), ['V1', 'V2']],
    ];
    for (const [what, text, expected] of quotes) {
      const report = await run(refusing(text), h);
      expect([what, failing(report)]).toEqual([what, expected]);
      expect(messageOf(report, 'V1')).toBe('the rejection of the first checkpoint with an extra field, on an empty store, quotes the checkpoint');
    }
    const fixed = await run(refusing(() => 'v is not 0; a sha384 digest is 96 hex digits; a deployment ID is at most 64 characters'), h);
    expect(failing(fixed)).toEqual([]);
  });

  it("V1: a rejection that is a string, or whose message can't be read; X4: a hook that can't be read stops the check", async () => {
    const h = memoryCheckpointStores();
    const stringly = wrapping(h, (inner) => ({
      append: (cp: Checkpoint, signal: AbortSignal) => inner.append(cp, signal).catch(() => Promise.reject(`refused ${JSON.stringify(cp)}`)),
    }));
    // A rejection must be an Error (#6): one that is a string fails before its text is read.
    const strings = await run(stringly, h);
    expect(failing(strings)).toEqual(['X3', 'V1', 'V2']);
    expect(messageOf(strings, 'V1')).toBe(
      'on an empty store, a first checkpoint with an extra field answered a rejection that is not an Error: a malformed checkpoint must be rejected with an Error, never ok or conflict',
    );
    const unreadable = wrapping(h, (inner) => ({
      append: (cp: Checkpoint, signal: AbortSignal) =>
        inner.append(cp, signal).catch(() =>
          Promise.reject({
            get message(): string {
              throw new Error(SENTINEL);
            },
          }),
        ),
    }));
    expect(failing(await run(unreadable, h))).toEqual(['X3', 'V1', 'V2']);
    // An Error whose message can't be read is a refusal that quotes nothing.
    const unreadableError = wrapping(h, (inner) => ({
      append: (cp: Checkpoint, signal: AbortSignal) =>
        inner.append(cp, signal).catch(() =>
          Promise.reject(
            Object.defineProperty(new Error('refused'), 'message', {
              get(): string {
                throw new Error(SENTINEL);
              },
            }),
          ),
        ),
    }));
    expect(failing(await run(unreadableError, h))).toEqual([]);
    const local = memoryCheckpointStores({ location: 'local' });
    const report = await checkCheckpointStore(local.open, {
      fault: (place) => {
        const hooks = local.fault(place);
        return {
          down: hooks.down,
          up: hooks.up,
          get tearNextAppend(): () => void {
            throw new Error(SENTINEL);
          },
        };
      },
    });
    expect(statusOf(report, 'X4')).toMatchObject({ status: 'fail', message: 'the check stopped on an error it did not expect' });
    const downGetter = await checkCheckpointStore(local.open, {
      fault: () =>
        ({
          get down(): () => void {
            throw new Error(SENTINEL);
          },
          up: () => undefined,
        }) as never,
    });
    expect(messageOf(downGetter, 'X1')).toBe('the fault hook returned no { down, up }');
  });
});

describe('checkCheckpointStore: calls that never answer (core gives up at its deadline)', () => {
  it('a store that never answers where it must reject: X3, V1, V2, R4 (remote) and R3 (local) fail; down, it may wait (#6)', async () => {
    const remote = hangingRefusalStores('remote');
    expect(failing(await checkCheckpointStoreWithin(300, remote.open, hooks(remote)))).toEqual(['R4', 'X3', 'V1', 'V2']);
    const local = hangingRefusalStores('local');
    expect(failing(await checkCheckpointStoreWithin(300, local.open, { fault: local.fault }))).toEqual(['R3', 'X3', 'V1', 'V2']);
  }, 60_000);

  it('a store that never answers: each check fails at its first call, in about one deadline', async () => {
    const h = variantStores({ before: () => new Promise<never>(() => undefined) });
    const started = performance.now();
    const report = await checkCheckpointStoreWithin(50, h.open, hooks(h));
    expect(performance.now() - started).toBeLessThan(20_000);
    // R4's wrong-credentials store refuses before waiting; X4 doesn't apply to a remote store.
    expect(failing(report)).toEqual(IDS.filter((id) => !['R4', 'X4'].includes(id)));
    expect(messageOf(report, 'C1')).toBe('latest on fresh storage answered nothing within 50 ms, not null');
    expect(messageOf(report, 'V1')).toBe(
      'on an empty store, a first checkpoint with an extra field answered nothing within 50 ms: a malformed checkpoint must be rejected with an Error, never ok or conflict',
    );
    expect(messageOf(report, 'V2')).toBe("A's first checkpoint answered nothing within 50 ms, not ok");
  }, 60_000);

  it('a store whose refused append lands just after the deadline: the checks wait for it before they read the history (n3)', async () => {
    // Its refusals answer 100 ms past the 300 ms deadline, having written the checkpoint first.
    const h = lateCommittingStores(400);
    const report = await checkCheckpointStoreWithin(300, h.open, hooks(h));
    expect(failing(report)).toEqual(['X2', 'X3', 'V1', 'V2']);
    expect(messageOf(report, 'X2')).toBe('after up(), latest answered the second checkpoint, not the checkpoint held before: the history changed');
    // X3 now refuses the late append itself: under an aborted signal, a store must reject within the deadline.
    expect(messageOf(report, 'X3')).toBe('under an already-aborted signal, append answered nothing within 300 ms: it must reject with an Error');
  }, 60_000);

  it('an opener and hooks that never answer', async () => {
    const never = () => new Promise<never>(() => undefined);
    const report = await checkCheckpointStoreWithin(50, never as never);
    expect(messageOf(report, 'C1')).toBe("the opener didn't answer within 50 ms");
    const h = memoryCheckpointStores({ location: 'local' });
    const hung = await checkCheckpointStoreWithin(50, h.open, { fault: (place) => ({ ...h.fault(place), down: never, tearNextAppend: never }) });
    expect(messageOf(hung, 'X1')).toBe("fault's down() didn't answer within 50 ms");
    expect(messageOf(hung, 'X4')).toBe("fault's tearNextAppend() didn't answer within 50 ms");
    const hr = memoryCheckpointStores();
    const creds = await checkCheckpointStoreWithin(50, hr.open, { fault: hr.fault, wrongCredentials: never as never });
    expect(messageOf(creds, 'R4')).toBe("options.wrongCredentials didn't answer within 50 ms");
  }, 60_000);
});
