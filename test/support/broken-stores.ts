/**
 * Checkpoint stores that break one rule each, for the store checks' own
 * tests (contracts draft §3.4), and the reference file store's harness.
 *
 * Each broken store is {@link memoryCheckpointStores} with one variant; the
 * test table says which checks each must fail, and only those.
 *
 * {@link fileStores} is the reference local store's harness (draft §3.5):
 * `fileEvidenceSink({ dir }).checkpoints`, whose `fault` hook goes through
 * the sink's internal I/O seam (`createFileEvidenceSink(options, io)`), the
 * only way to take its storage down, or tear its next append, from outside.
 */
import { createHash } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { canonicalise } from '../../src/canonical.js';
import type { StoreOpener, StorePlace } from '../../src/conformance/index.js';
import { appendVerdict, checkpointDigest, checkpointProblem } from '../../src/evidence/checkpoint.js';
import type { Checkpoint, CheckpointStore } from '../../src/evidence/sink.js';
import { CHECKPOINTS_FILE, createFileEvidenceSink } from '../../src/evidence/file-sink.js';
import type { FileSinkIo } from '../../src/evidence/file-sink.js';
import { memoryCheckpointStores } from './memory-checkpoint-store.js';
import type { StoreHarness, StoreVariant } from './memory-checkpoint-store.js';

/** Accepts a fork: `prev` may name any checkpoint it holds, not only the latest. */
export const forkAcceptingStores = (): StoreHarness =>
  memoryCheckpointStores({
    verdict: (top, cp, held) =>
      top !== null && cp.prev !== null && held.some((h) => checkpointDigest(h) === cp.prev) && cp.seq > top.seq && cp.evidenceSeq >= top.evidenceSeq
        ? 'append'
        : appendVerdict(top, cp),
  });

/** Acknowledges again any checkpoint it holds, not only the latest: the first checkpoint, sent after the second, is `ok`. */
export const historyAckingStores = (): StoreHarness =>
  memoryCheckpointStores({
    verdict: (top, cp, held) => (held.some((h) => canonicalise(h, { undefinedMembers: 'omit' }) === canonicalise(cp, { undefinedMembers: 'omit' })) ? 'equal' : appendVerdict(top, cp)),
  });

/** Checks only that `seq` differs from the latest's, not that it is greater: a successor with a lower `seq` is `ok`. */
export const seqDiffersStores = (): StoreHarness =>
  memoryCheckpointStores({
    verdict: (top, cp) => {
      const answer = appendVerdict(top, cp);
      if (top === null || answer !== 'conflict') return answer;
      return cp.prev === checkpointDigest(top) && cp.seq !== top.seq && cp.evidenceSeq >= top.evidenceSeq ? 'append' : 'conflict';
    },
  });

/** Refuses a checkpoint whose `ts` isn't above the latest's, as though `ts` were part of the rule. */
export const tsStrictStores = (): StoreHarness =>
  memoryCheckpointStores({ verdict: (top, cp) => (top !== null && appendVerdict(top, cp) === 'append' && cp.ts <= top.ts ? 'conflict' : appendVerdict(top, cp)) });

/** A local store that reads the latest and writes without holding anything in between: concurrent appends both succeed. */
export const unlockedStores = (): StoreHarness => memoryCheckpointStores({ location: 'local', serialise: 'none' });

/** A remote store whose instances each serialise their own appends, but not with each other's. */
export const perInstanceLockStores = (): StoreHarness => memoryCheckpointStores({ serialise: 'instance' });

/** `latest` adds a field of its own (metadata). */
export const decoratingStores = (): StoreHarness => memoryCheckpointStores({ answerLatest: (cp) => ({ ...cp, storedAt: 1 }) });

/** A local store whose `latest` answers what the instance itself appended: a fresh instance sees nothing. */
export const cachingStores = (): StoreHarness => memoryCheckpointStores({ location: 'local', latestFromCache: true });

/** A remote store that keeps one chain per storage, whatever the deployment: deployments see each other's. */
export const leakingStores = (): StoreHarness => memoryCheckpointStores({ chainKey: (place) => place.storage });

/** With wrong credentials, `latest` answers null (an empty chain) instead of rejecting. */
export const credentialsNullStores = (): StoreHarness => memoryCheckpointStores({ latestWrongCredentials: 'null' });

/** `latest` answers null when it can't read. */
export const downNullStores = (): StoreHarness => memoryCheckpointStores({ latestWhileDown: 'null' });

/** A write-back store: while down, `append` answers ok and writes when the storage is back. */
export const writeBackStores = (): StoreHarness => memoryCheckpointStores({ appendWhileDown: 'write-back' });

/** Acts on an already-aborted signal. */
export const abortIgnoringStores = (): StoreHarness => memoryCheckpointStores({ checksSignal: false });

/** A local store that keeps a torn append as its latest (its index written before its data). */
export const tornKeepingStores = (): StoreHarness => memoryCheckpointStores({ location: 'local', keepsTorn: true });

/** Malformed checkpoints: accepted by the chain rule alone, answered `conflict`, or refused with a message that quotes them. */
export const malformedAcceptingStores = (): StoreHarness => memoryCheckpointStores({ malformed: 'accept' });
export const malformedConflictStores = (): StoreHarness => memoryCheckpointStores({ malformed: 'conflict' });
export const quotingStores = (): StoreHarness => memoryCheckpointStores({ malformed: 'quote' });

/**
 * Checks only what V1's five cases broke before 20-RV-3 (exactly the ten keys, `v` 0, a `head` of the digest form,
 * `evidenceSeq` at most `seq`) and judges the rest by the chain rule: a fractional `seq`, a sha512 `policyHash` or a
 * negative `ts` is `ok`, and the next startup refuses its latest.
 */
export const fiveCaseStores = (): StoreHarness => {
  const inner = memoryCheckpointStores({ malformed: 'accept' });
  const KEYS = ['deployment', 'evidenceHead', 'evidenceSeq', 'head', 'policyHash', 'prev', 'seq', 'setting', 'ts', 'v'].join();
  const refused = (cp: Checkpoint): boolean => {
    const o = cp as unknown as Record<string, unknown>;
    return (
      Object.keys(o).sort().join() !== KEYS ||
      o['v'] !== 0 ||
      !/^sha(256|384|512):[0-9a-f]+$/.test(String(o['head'])) ||
      (o['evidenceSeq'] as number) > (o['seq'] as number)
    );
  };
  const open: StoreOpener = async (place) => {
    const store = await inner.open(place);
    return Object.freeze({
      location: store.location,
      destination: store.destination,
      latest: (signal: AbortSignal) => store.latest(signal),
      append: (cp: Checkpoint, signal: AbortSignal) =>
        refused(cp) ? Promise.reject(new Error('MCPack test store: refused a checkpoint that is not valid.')) : store.append(cp, signal),
    });
  };
  return { ...inner, open };
};

/** A remote store that doesn't check a checkpoint's deployment against the one it is configured with. */
export const deploymentBlindStores = (): StoreHarness => memoryCheckpointStores({ checksDeployment: false });

/**
 * The file store as it was before B-20-7: local, judging by the chain rule alone, with no shape or deployment
 * check (its tests show it fails V1, V2 and R3).
 */
export const chainRuleOnlyStores = (): StoreHarness => memoryCheckpointStores({ location: 'local', malformed: 'accept', checksDeployment: false });

/**
 * A remote store that, whenever it refuses an append, answers only after `delayMs` (past the suite's deadline in the
 * test), and commits the checkpoint just before it does: an append core gave up on still lands.
 */
export const lateCommittingStores = (delayMs: number): StoreHarness => {
  const inner = memoryCheckpointStores();
  const open: StoreOpener = async (place) => {
    const store = await inner.open(place);
    return Object.freeze({
      location: store.location,
      destination: store.destination,
      latest: (signal: AbortSignal) => store.latest(signal),
      append: (cp: Checkpoint, signal: AbortSignal) =>
        store.append(cp, signal).catch(async (error: unknown) => {
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          const chains = inner.storages.get(place.storage)!.chains;
          const key = `${place.storage}\u0000${place.deployment}`;
          chains.set(key, [...(chains.get(key) ?? []), canonicalise(cp, { undefinedMembers: 'omit' })]);
          throw error;
        }),
    });
  };
  return { ...inner, open };
};

/** Stores a lower `ts` that extends the latest as the latest's `ts` (it clamps it): C4. */
export const tsClampingStores = (): StoreHarness =>
  memoryCheckpointStores({ storeAs: (top, cp) => (top !== null && cp.ts < top.ts ? { ...cp, ts: top.ts } : cp) });

/** The digest of `cp` with `alg`, as `checkpointDigest` makes it with the checkpoint's own. */
const digestWith = (cp: Checkpoint, alg: string): string => `${alg}:${createHash(alg).update(canonicalise(cp, { undefinedMembers: 'omit' }), 'utf8').digest('hex')}`;

/** Judges `prev` against the latest digested with the incoming checkpoint's method, not the latest's own: C1, on a switch. */
const incomingAlgVerdict = (top: Checkpoint | null, cp: Checkpoint): 'append' | 'equal' | 'conflict' => {
  if (top === null) return cp.prev === null ? 'append' : 'conflict';
  if (canonicalise(top, { undefinedMembers: 'omit' }) === canonicalise(cp, { undefinedMembers: 'omit' })) return 'equal';
  return cp.prev === digestWith(top, cp.setting.alg) && cp.seq > top.seq && cp.evidenceSeq >= top.evidenceSeq ? 'append' : 'conflict';
};
export const incomingAlgStores = (): StoreHarness => memoryCheckpointStores({ verdict: incomingAlgVerdict });

/** The second review's store: it clamps a lower `ts`, and digests the latest with the incoming checkpoint's method. */
export const clampingIncomingAlgStores = (): StoreHarness =>
  memoryCheckpointStores({ verdict: incomingAlgVerdict, storeAs: (top, cp) => (top !== null && cp.ts < top.ts ? { ...cp, ts: top.ts } : cp) });

/** `inner`'s stores, each refusal (a rejection) turned into `refuse(the error, the checkpoint, the place)`; wrong credentials too. */
function refusing(inner: StoreHarness, refuse: (error: unknown, cp: Checkpoint | undefined, place: StorePlace) => Promise<never>): StoreHarness {
  const wrap = (open: StoreOpener): StoreOpener => async (place) => {
    const store = await open(place);
    return Object.freeze({
      location: store.location,
      destination: store.destination,
      latest: (signal: AbortSignal) => store.latest(signal).catch((error: unknown) => refuse(error, undefined, place)),
      append: (cp: Checkpoint, signal: AbortSignal) => store.append(cp, signal).catch((error: unknown) => refuse(error, cp, place)),
    });
  };
  return { ...inner, open: wrap(inner.open), wrongCredentials: wrap(inner.wrongCredentials) };
}

/** Never answers where it would reject: an aborted signal, a malformed or another deployment's checkpoint, wrong credentials, a down storage. */
export const hangingRefusalStores = (location: 'local' | 'remote' = 'remote'): StoreHarness =>
  refusing(memoryCheckpointStores({ location }), () => new Promise<never>(() => undefined));

/** Rejects with a string, not an Error. */
export const stringRefusalStores = (): StoreHarness => refusing(memoryCheckpointStores(), () => Promise.reject('MCPack test store: refused.'));

/** Refuses another deployment's well-formed checkpoint with a message that names that deployment: V2. */
export const deploymentQuotingStores = (): StoreHarness =>
  refusing(memoryCheckpointStores(), (error, cp, place) =>
    Promise.reject(
      cp !== undefined && checkpointProblem(cp) === null && cp.deployment !== place.deployment ? new Error(`MCPack test store: refused a checkpoint for ${cp.deployment}.`) : error,
    ),
  );

/** A local store that writes a torn append whole, and skips it only in the instance that tore it: a fresh instance returns it (X4). */
export const tornVisibleStores = (): StoreHarness => memoryCheckpointStores({ location: 'local', tornVisibleToFresh: true });

/** Checks a checkpoint's shape only once it holds one: on an empty store, a malformed first checkpoint is ok (V1). */
export const malformedFirstStores = (): StoreHarness => memoryCheckpointStores({ malformed: 'acceptFirst' });

/** Takes a successor only when its `evidenceSeq` is greater, though rule 2 allows an equal one (a checkpoint after state records only): C1. */
export const evidenceSeqStrictStores = (): StoreHarness =>
  memoryCheckpointStores({
    verdict: (top, cp) => (top !== null && appendVerdict(top, cp) === 'append' && cp.evidenceSeq === top.evidenceSeq ? 'conflict' : appendVerdict(top, cp)),
  });

type Verdict = (top: Checkpoint | null, cp: Checkpoint) => 'append' | 'equal' | 'conflict';

/**
 * A remote store that keeps each checkpoint as the object it was given (its keys in the order they came) and returns
 * it as it is, judging an append by `verdict`. A call with an aborted signal, wrong credentials or a down storage
 * rejects; so does a malformed checkpoint or another deployment's. Each call completes in one turn of the event loop,
 * so concurrent appends are judged one at a time. With core's `appendVerdict` it is a correct store.
 */
export function objectStores(verdict: Verdict = appendVerdict): StoreHarness {
  const chains = new Map<string, Checkpoint[]>();
  const down = new Set<string>();
  const counts = { opened: 0, calls: 0 };
  const make = (place: StorePlace, credentials: boolean) => {
    counts.opened += 1;
    const key = `${place.storage}\u0000${place.deployment}`;
    const chain = (): Checkpoint[] => {
      let held = chains.get(key);
      if (held === undefined) chains.set(key, (held = []));
      return held;
    };
    const begin = (signal: AbortSignal): void => {
      counts.calls += 1;
      signal.throwIfAborted();
      if (!credentials) throw new Error('MCPack test store: the credentials were refused.');
      if (down.has(place.storage)) throw new Error('MCPack test store: the storage is down.');
    };
    return Object.freeze({
      location: 'remote' as const,
      destination: 'test:broken-store',
      latest: async (signal: AbortSignal): Promise<Checkpoint | null> => {
        begin(signal);
        const held = chain();
        return held[held.length - 1] ?? null;
      },
      append: async (cp: Checkpoint, signal: AbortSignal): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: 'conflict' }> => {
        begin(signal);
        if (checkpointProblem(cp) !== null) throw new Error('MCPack test store: refused a checkpoint that is not valid.');
        if (cp.deployment !== place.deployment) throw new Error("MCPack test store: this store serves another deployment's chain.");
        const held = chain();
        const answer = verdict(held[held.length - 1] ?? null, cp);
        if (answer === 'conflict') return { ok: false, reason: 'conflict' };
        if (answer === 'append') held.push(cp);
        return { ok: true };
      },
    });
  };
  return {
    open: (place) => make(place, true),
    wrongCredentials: (place) => make(place, false),
    fault: (place) => ({
      down: () => void down.add(place.storage),
      up: () => void down.delete(place.storage),
      tearNextAppend: () => undefined,
    }),
    storages: new Map(),
    counts,
  };
}

/**
 * Acknowledges again a checkpoint equal to the latest only by JSON.stringify, its keys in the same order, not
 * canonically (RFC 8785); otherwise the chain rule. The same checkpoint with its keys in another order conflicts: C1.
 */
export const jsonEqualityStores = (): StoreHarness =>
  objectStores((top, cp) => {
    if (top !== null && JSON.stringify(top) === JSON.stringify(cp)) return 'equal';
    if (top === null) return cp.prev === null ? 'append' : 'conflict';
    return cp.prev === checkpointDigest(top) && cp.seq > top.seq && cp.evidenceSeq >= top.evidenceSeq ? 'append' : 'conflict';
  });

/**
 * The second review's store (round 2): it acknowledges again a checkpoint equal to the latest by JSON.stringify, not
 * canonically, and takes a successor only when its `evidenceSeq` is greater.
 */
export const reviewRound2Stores = (): StoreHarness =>
  objectStores((top, cp) => {
    if (top !== null && JSON.stringify(top) === JSON.stringify(cp)) return 'equal';
    if (top !== null && cp.evidenceSeq === top.evidenceSeq) return 'conflict';
    return appendVerdict(top, cp);
  });

/** With wrong credentials, `append` writes the checkpoint, then rejects: the refusal leaves the history changed (R4). */
export const wrongCredentialsWritingStores = (): StoreHarness => {
  const inner = memoryCheckpointStores();
  return {
    ...inner,
    wrongCredentials: (place) => {
      const refused = inner.wrongCredentials(place) as CheckpointStore;
      return Object.freeze({
        location: refused.location,
        destination: refused.destination,
        latest: (signal: AbortSignal) => refused.latest(signal),
        append: async (cp: Checkpoint, signal: AbortSignal) => {
          await (inner.open(place) as CheckpointStore).append(cp, signal);
          throw new Error('MCPack test store: the credentials were refused.');
        },
      });
    },
  };
};

/** A store changed by `variant` (for the tests' own cases). */
export const variantStores = (variant: StoreVariant): StoreHarness => memoryCheckpointStores(variant);

// ─── The reference local store ───────────────────────────────────────────────

export interface FileStoreHarness {
  readonly open: StoreOpener;
  readonly fault: (place: StorePlace) => { down(): void; up(): void; tearNextAppend(): void };
  /** Filesystem calls refused while down, and appends torn. */
  readonly refused: { count: number; torn: number };
}

const eio = (): Error => Object.assign(new Error('EIO: i/o error (the conformance fault hook)'), { code: 'EIO' });

/**
 * `fileEvidenceSink({ dir: <root>/<storage> }).checkpoints` (it takes no deployment: it learns it from its first
 * append). While a storage is down, every filesystem call under its directory fails with EIO. `tearNextAppend()`
 * makes the next write to `checkpoints.jsonl` write half its line and fail, as a crash mid-write leaves it.
 */
export function fileStores(root: string): FileStoreHarness {
  const down = new Set<string>();
  const tear = new Set<string>();
  const refused = { count: 0, torn: 0 };
  const dirOf = (place: StorePlace): string => join(root, place.storage);
  const under = (set: Set<string>, path: string): string | undefined => [...set].find((dir) => path === dir || path.startsWith(dir + sep));
  const refuse = (): Promise<never> => {
    refused.count += 1;
    return Promise.reject(eio());
  };
  const FAILING = new Set<string | symbol>(['write', 'sync', 'truncate', 'read', 'stat']);
  const io: FileSinkIo = {
    mkdir: (path, options) => (under(down, path) !== undefined ? refuse() : fsp.mkdir(path, options)),
    readdir: (path) => (under(down, path) !== undefined ? refuse() : fsp.readdir(path)),
    open: async (path, flags, mode) => {
      if (under(down, path) !== undefined) return refuse();
      const handle = await fsp.open(path, flags, mode);
      return new Proxy(handle, {
        get(target, prop) {
          const value = Reflect.get(target, prop) as unknown;
          if (typeof value !== 'function') return value;
          const method = (value as (...a: unknown[]) => Promise<unknown>).bind(target);
          if (!FAILING.has(prop)) return method;
          return async (...args: unknown[]) => {
            if (under(down, path) !== undefined) return refuse();
            const torn = under(tear, path);
            if (prop === 'write' && torn !== undefined && path.endsWith(CHECKPOINTS_FILE) && typeof args[0] === 'string') {
              tear.delete(torn);
              refused.torn += 1;
              await method(args[0].slice(0, args[0].length >> 1));
              throw eio();
            }
            return method(...args);
          };
        },
      }) as FileHandle;
    },
  };
  return {
    open: (place) => createFileEvidenceSink({ dir: dirOf(place) }, io).checkpoints!,
    fault: (place) => ({
      down: () => {
        down.add(dirOf(place));
      },
      up: () => {
        down.delete(dirOf(place));
      },
      tearNextAppend: () => {
        tear.add(dirOf(place));
      },
    }),
    refused,
  };
}

