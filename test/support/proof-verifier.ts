/**
 * Test doubles for dead letters (ADR-003 §5.10; 18-12):
 *
 * - {@link testProofVerifier}: an ADR-004 `ProofVerifier` whose answer the
 *   test sets (confirm, deny, throw, hang, or a non-boolean), recording every
 *   call with its abort signal;
 * - {@link dedupingUpstream}: an upstream that deduplicates by idempotency
 *   key, as payment, messaging and storage APIs do, so a test can count
 *   effects across a hold's runs (RD-11).
 */
import type { ProofVerifier } from '../../src/approvals/dead-letter.js';

/** How the test verifier answers. */
export type ProofMode = 'confirm' | 'deny' | 'throw' | 'hang' | 'odd';

/**
 * A proof verifier the test steers: `state.mode` picks the answer, `calls`
 * records each input and signal.
 */
export function testProofVerifier(initial: ProofMode = 'confirm') {
  const state: { mode: ProofMode } = { mode: initial };
  const calls: { readonly input: Parameters<ProofVerifier>[0]; readonly signal: AbortSignal }[] = [];
  const verifier: ProofVerifier = async (input, signal) => {
    calls.push({ input, signal });
    switch (state.mode) {
      case 'confirm':
        return true;
      case 'deny':
        return false;
      case 'throw':
        throw new Error('upstream lookup failed');
      case 'odd':
        return 'yes' as unknown as boolean;
      default:
        return new Promise<boolean>(() => undefined);
    }
  };
  return { verifier, state, calls };
}

/**
 * An upstream that applies each idempotency key's effect once: a repeat with
 * a key it has seen is answered from its record and changes nothing.
 */
export function dedupingUpstream() {
  const effects: { readonly key: string; readonly args: unknown }[] = [];
  const seen = new Map<string, string>();
  return {
    effects,
    /** Apply `args` under `key`; the answer names the effect it maps to. */
    apply(key: string | undefined, args: unknown): string {
      if (key === undefined) throw new Error('no idempotency key');
      const known = seen.get(key);
      if (known !== undefined) return known;
      effects.push({ key, args });
      const answer = `effect ${effects.length}`;
      seen.set(key, answer);
      return answer;
    },
  };
}
