/**
 * The enforce-mode store guard (D-18-07, D-18-36; ADR-001 §4.2 and §8
 * decision 6) and the only way past it: a memory store made by this module's
 * factory, for tests.
 *
 * This module is internal. The package exports map exposes only `.`, and
 * `src/index.ts` does not re-export it, so a deployment can't reach the
 * factory; there is no env var or config switch either.
 *
 * @since v2.0 (Phase 18)
 */
import { createMemoryStateStore } from './memory-store.js';
import type { GateClock, MemoryStateStore } from './memory-store.js';
import type { StateStore } from './store.js';

const TEST_STORES = new WeakSet<StateStore>();

/**
 * A memory store that enforce mode accepts. Tests only.
 *
 * @internal
 * @since v2.0 (Phase 18)
 */
export function createTestMemoryStateStore(options: { readonly clock?: GateClock } = {}): MemoryStateStore {
  const store = createMemoryStateStore(options);
  TEST_STORES.add(store);
  return store;
}

/**
 * Refuse the in-memory store in enforce mode with a rulebook or a risk
 * engine: either can gate calls (a risk engine alone can hold them), and one
 * copy's budgets and holds would not be shared with other copies, nor survive
 * a restart. A missing store means the default, which is the memory store
 * until Phase 19's durable journal. Any store with `durability: 'memory'` or
 * `sharing: 'process'` counts, unless it came from
 * {@link createTestMemoryStateStore}. A rulebook or risk engine counts as
 * present whenever it isn't `undefined`, before its shape is checked.
 *
 * @since v2.0 (Phase 18); the risk engine since D-18-52 (18-21)
 */
export function assertStoreAllowed(input: {
  readonly mode: 'enforce' | 'watch';
  readonly rulebook: unknown;
  readonly riskEngine?: unknown;
  readonly store: StateStore | undefined;
}): void {
  if (input.mode !== 'enforce' || (input.rulebook === undefined && input.riskEngine === undefined)) return;
  const { store } = input;
  if (store !== undefined && TEST_STORES.has(store)) return;
  if (store === undefined || store.durability === 'memory' || store.sharing === 'process') {
    throw new Error(
      'MCPack: the in-memory state store is for tests only; enforce mode needs the durable journal (Phase 19).',
    );
  }
}
