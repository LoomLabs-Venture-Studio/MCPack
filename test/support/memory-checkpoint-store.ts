/**
 * The tests' checkpoint stores, in memory (contracts draft §2.3): MCPack's own
 * reference for a `'remote'` store, and the base {@link brokenStores} changes
 * one rule at a time.
 *
 * - **Remote** (the default): an instance is configured with its deployment
 *   (`place.deployment`); chains are kept per storage and deployment in one
 *   shared map, so every instance over one storage sees the same chains, as a
 *   service's clients do. Appends to one chain are serialised across
 *   instances (C6). It refuses calls made with wrong credentials (R4).
 * - **Local**: one chain per storage, whose deployment it learns from its
 *   first append (rule 1); one appender, so it serialises per instance only.
 *   `tearNextAppend` makes the next append stop partway, as a crash
 *   mid-write: half a line is left, which `latest` ignores and the next
 *   append cuts (X4).
 *
 * Chains are kept as canonical JSON lines, and `latest` parses the last one,
 * as a service returns what it stored. Every read and write waits a
 * macrotask in between, as I/O does, so a store that doesn't serialise
 * shows its race. Its refusals are fixed texts and quote nothing.
 */
import { appendVerdict, checkpointProblem } from '../../src/evidence/checkpoint.js';
import type { Checkpoint, CheckpointStore } from '../../src/evidence/sink.js';
import { canonicalise } from '../../src/canonical.js';
import type { StoreOpener, StorePlace } from '../../src/conformance/index.js';

export type AppendAnswer = { readonly ok: true } | { readonly ok: false; readonly reason: 'conflict' };

/** One storage: each chain's lines (by chain key), the torn tail an append left, and whether it is down. */
export interface MemoryStorage {
  readonly chains: Map<string, string[]>;
  readonly torn: Map<string, string>;
  down: boolean;
  tearNext: boolean;
  /** Writes held while down by a write-back store, flushed by `up()`. */
  readonly pending: { readonly key: string; readonly line: string }[];
  /** Calls refused while down. */
  refusedWhileDown: number;
}

export interface StoreHarness {
  readonly open: StoreOpener;
  readonly fault: (place: StorePlace) => { down(): void; up(): void; tearNextAppend(): void };
  readonly wrongCredentials: StoreOpener;
  readonly storages: Map<string, MemoryStorage>;
  readonly counts: { opened: number; calls: number };
}

/** What a variant changes about the correct store. */
export interface StoreVariant {
  readonly location?: 'local' | 'remote';
  /** Who appends one at a time: every instance of a chain (remote default), each instance (local default), or nobody. */
  readonly serialise?: 'chain' | 'instance' | 'none';
  /** Which chain an instance serves (default: the storage, and for a remote store its deployment too). */
  readonly chainKey?: (place: StorePlace, location: 'local' | 'remote') => string;
  /** The compare-and-append verdict (default: core's `appendVerdict`); `held` is the chain, oldest first. */
  readonly verdict?: (top: Checkpoint | null, cp: Checkpoint, held: readonly Checkpoint[]) => 'append' | 'equal' | 'conflict';
  /** What a malformed checkpoint gets (default: a fixed-text rejection); `acceptFirst` takes it, by the chain rule, on an empty chain only. */
  readonly malformed?: 'reject' | 'accept' | 'conflict' | 'quote' | 'acceptFirst';
  /** Whether a checkpoint for another deployment than the instance's (remote) or the chain's (local) is refused (default true). */
  readonly checksDeployment?: boolean;
  /** Check the signal before acting (default true). */
  readonly checksSignal?: boolean;
  /** While down: `latest` rejects (default) or answers null; `append` rejects (default) or holds the write and answers ok. */
  readonly latestWhileDown?: 'reject' | 'null';
  readonly appendWhileDown?: 'reject' | 'write-back';
  /** While down, wait until the call's signal aborts, then reject (a network store retrying). */
  readonly waitsWhileDown?: boolean;
  /** With wrong credentials: `latest` rejects (default) or answers null. */
  readonly latestWrongCredentials?: 'reject' | 'null';
  /** What `latest` returns for the checkpoint it read (default: it as read). */
  readonly answerLatest?: (cp: Checkpoint) => unknown;
  /** `latest` answers from what this instance appended, not from storage (a fresh instance sees nothing). */
  readonly latestFromCache?: boolean;
  /** A torn append is kept as the latest anyway (its index written before its data). */
  readonly keepsTorn?: boolean;
  /** A torn append is written whole, and only the instance that tore it skips it: a fresh instance returns it. */
  readonly tornVisibleToFresh?: boolean;
  /** What is stored for an appended checkpoint (default: it, as given). */
  readonly storeAs?: (top: Checkpoint | null, cp: Checkpoint) => Checkpoint;
  /** Runs before every call (after the signal check). */
  readonly before?: (what: 'latest' | 'append', storage: MemoryStorage) => Promise<void> | void;
}

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const down = (): Error => Object.assign(new Error('MCPack test store: the storage is down.'), { code: 'EIO' });

/** The correct store, changed by `variant`. */
export function memoryCheckpointStores(variant: StoreVariant = {}): StoreHarness {
  const location = variant.location ?? 'remote';
  const serialise = variant.serialise ?? (location === 'remote' ? 'chain' : 'instance');
  const storages = new Map<string, MemoryStorage>();
  const counts = { opened: 0, calls: 0 };
  const queues = new Map<string, Promise<unknown>>();
  const storageOf = (place: StorePlace): MemoryStorage => {
    let storage = storages.get(place.storage);
    if (storage === undefined) {
      storage = { chains: new Map(), torn: new Map(), down: false, tearNext: false, pending: [], refusedWhileDown: 0 };
      storages.set(place.storage, storage);
    }
    return storage;
  };
  const keyOf = variant.chainKey ?? ((place: StorePlace, at: 'local' | 'remote') => (at === 'local' ? place.storage : `${place.storage}\u0000${place.deployment}`));

  const make = (place: StorePlace, credentials: boolean): CheckpointStore => {
    counts.opened += 1;
    const storage = storageOf(place);
    const key = keyOf(place, location);
    /** A line this instance tore and skips (tornVisibleToFresh). */
    let hidden: string | undefined;
    const lines = (): string[] => {
      let chain = storage.chains.get(key);
      if (chain === undefined) {
        chain = [];
        storage.chains.set(key, chain);
      }
      return hidden === undefined ? chain : chain.filter((line) => line !== hidden);
    };
    let cache: Checkpoint | null = null;
    let own: Promise<unknown> = Promise.resolve();
    const serial = <T>(run: () => Promise<T>): Promise<T> => {
      if (serialise === 'none') return run();
      const previous = serialise === 'chain' ? (queues.get(key) ?? Promise.resolve()) : own;
      const next = previous.then(run, run);
      const settled = next.catch(() => undefined);
      if (serialise === 'chain') queues.set(key, settled);
      else own = settled;
      return next;
    };
    const whileDown = async (signal: AbortSignal): Promise<never> => {
      storage.refusedWhileDown += 1;
      if (variant.waitsWhileDown === true && !signal.aborted) {
        await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
      }
      throw down();
    };
    const begin = async (what: 'latest' | 'append', signal: AbortSignal): Promise<void> => {
      counts.calls += 1;
      if (variant.checksSignal !== false) signal.throwIfAborted();
      if (!credentials) throw new Error('MCPack test store: the credentials were refused.');
      await variant.before?.(what, storage);
    };

    const latest = async (signal: AbortSignal): Promise<Checkpoint | null> => {
      if (!credentials && variant.latestWrongCredentials === 'null') return null;
      await begin('latest', signal);
      return serial(async () => {
        await tick();
        if (storage.down) {
          if (variant.latestWhileDown === 'null') return null;
          return whileDown(signal);
        }
        if (variant.latestFromCache === true) return cache;
        const chain = lines();
        if (chain.length === 0) return null;
        const cp = JSON.parse(chain[chain.length - 1]!) as Checkpoint;
        return (variant.answerLatest?.(cp) ?? cp) as Checkpoint;
      });
    };

    const append = async (cp: Checkpoint, signal: AbortSignal): Promise<AppendAnswer> => {
      await begin('append', signal);
      const problem = checkpointProblem(cp);
      if (problem !== null) {
        switch (variant.malformed ?? 'reject') {
          case 'reject':
            throw new Error(`MCPack test store: refused a checkpoint that isn't valid (${problem}).`);
          case 'quote':
            throw new Error(`MCPack test store: refused ${JSON.stringify(cp)}.`);
          case 'conflict':
            return { ok: false, reason: 'conflict' };
          case 'accept':
            break;
          case 'acceptFirst':
            if (lines().length > 0) throw new Error(`MCPack test store: refused a checkpoint that isn't valid (${problem}).`);
            break;
        }
      }
      const checksDeployment = variant.checksDeployment !== false;
      if (checksDeployment && location === 'remote' && cp.deployment !== place.deployment) {
        throw new Error("MCPack test store: this store serves another deployment's chain.");
      }
      return serial(async () => {
        const chain = lines();
        const held = chain.map((line) => JSON.parse(line) as Checkpoint);
        const top = held[held.length - 1] ?? null;
        await tick();
        if (storage.down) {
          if (variant.appendWhileDown === 'write-back') {
            storage.pending.push({ key, line: canonicalise(cp, { undefinedMembers: 'omit' }) });
            return { ok: true };
          }
          return whileDown(signal);
        }
        if (checksDeployment && location === 'local' && top !== null && cp.deployment !== top.deployment) {
          throw new Error("MCPack test store: this store holds another deployment's chain.");
        }
        const verdict = (variant.verdict ?? appendVerdict)(top, cp, held);
        if (verdict === 'conflict') return { ok: false, reason: 'conflict' };
        if (verdict === 'equal') {
          cache = cp;
          return { ok: true };
        }
        storage.torn.delete(key);
        const line = canonicalise(variant.storeAs?.(top, cp) ?? cp, { undefinedMembers: 'omit' });
        const whole = storage.chains.get(key)!;
        if (storage.tearNext) {
          storage.tearNext = false;
          if (variant.keepsTorn === true) whole.push(line);
          else if (variant.tornVisibleToFresh === true) {
            whole.push(line);
            hidden = line;
          } else storage.torn.set(key, line.slice(0, line.length >> 1));
          throw Object.assign(new Error('MCPack test store: the write stopped partway.'), { code: 'EIO' });
        }
        whole.push(line);
        cache = cp;
        return { ok: true };
      });
    };

    return Object.freeze({ location, destination: `memory:${place.storage}`, latest, append });
  };

  return {
    open: (place) => make(place, true),
    wrongCredentials: (place) => make(place, false),
    fault: (place) => {
      const storage = storageOf(place);
      return {
        down: () => {
          storage.down = true;
        },
        up: () => {
          storage.down = false;
          for (const { key, line } of storage.pending.splice(0)) storage.chains.get(key)?.push(line);
        },
        tearNextAppend: () => {
          storage.tearNext = true;
        },
      };
    },
    storages,
    counts,
  };
}
