/**
 * Which caller `_meta` keys pass (contracts draft §3.2, docs/contracts.md §4.5): one pure function that judges each key
 * the gate sees once, in the draft's order, the first rule that applies deciding. It reads nothing but its inputs and
 * has no effect; the gate (21A-21b) puts the result on the wire and into evidence.
 *
 * @since v2.0 (Phase 21)
 */
import { canonicalise } from '../canonical.js';
import { META_LIMITS } from '../contracts.js';
import type { GateMode } from '../contracts.js';
import type { MetaKeyRule } from '../rulebook/types.js';
import { isAlwaysStrippedMetaKey, isValidMetaKeySyntax } from './keys.js';
import { checkMetaValue } from './rule-format.js';
import { isValidTraceparent, isValidTracestate } from './trace.js';

/** What `classify` reads of a tool's rule: its allow-list, if any. A `NormalisedToolRule` fits. */
export interface MetaRuleView {
  readonly meta?: readonly MetaKeyRule[];
}

/** The keys with a rule of their own (rules 5 to 8). Matched exactly as sent: the Trace Context names are lowercase. */
export const META_PROGRESS_TOKEN = 'progressToken';
export const META_TRACEPARENT = 'traceparent';
export const META_TRACESTATE = 'tracestate';
export const META_BAGGAGE = 'baggage';

/** What `classify` found. */
export interface MetaClassification {
  /** The caller keys to send on, as a null-prototype object in the received key order; empty when none pass. */
  readonly forwarded: Readonly<Record<string, unknown>>;
  /** The names among the first 32 received that pass the key syntax (rule 2), sorted. Not capped: the evidence record caps its own list. */
  readonly received: readonly string[];
  /** How many received keys were not forwarded: past the count, invalid, stripped, not allowed, over the size, or a progress token with no relay. A relayed progress token isn't counted. */
  readonly dropped: number;
  /** Watch only: the names forwarded that enforce mode would have dropped, sorted. Always empty in enforce. */
  readonly wouldDrop: readonly string[];
  /**
   * Watch only: what enforce mode would have forwarded, and its count of dropped keys (21A-23), for the record a watch
   * copy predicts enforce would write (contracts draft 5.3, "Watch's `'record'` prediction"). Absent in enforce.
   */
  readonly enforced?: { readonly forwarded: Readonly<Record<string, unknown>>; readonly dropped: number };
}

/** What `classify` answers: its classification, and whether it counted the progress token as relayed. */
export interface MetaJudgement extends MetaClassification {
  /**
   * Whether the progress token is relayed (rule 5): among the first 32 keys (rule 1), a value MCPack can put in canonical
   * JSON (rule 2a), relayable, and given a slot. Only then may the call keep a relay, so the record and the wire agree.
   */
  readonly relayed: boolean;
}

const EMPTY: readonly string[] = Object.freeze([]);

/** Whether a value can be a relayed progress token: a string of 1–256 UTF-8 bytes, or a safe integer (rule 5). */
export function isRelayableToken(value: unknown): boolean {
  if (typeof value === 'number') return Number.isSafeInteger(value);
  if (typeof value !== 'string' || value.length === 0) return false;
  if (value.length > META_LIMITS.progressTokenBytes) return false;
  return Buffer.byteLength(value, 'utf8') <= META_LIMITS.progressTokenBytes;
}

/** `received` as a plain object (proto `Object.prototype` or null, not an array), or undefined: anything else is no `_meta`. */
function plainMeta(received: unknown): Record<string, unknown> | undefined {
  if (typeof received !== 'object' || received === null || Array.isArray(received)) return undefined;
  const proto: unknown = Object.getPrototypeOf(received);
  return proto === Object.prototype || proto === null ? (received as Record<string, unknown>) : undefined;
}

/**
 * The caller's progress token when {@link classify} would relay it given a slot (rules 1, 2a and 5), else undefined:
 * the gate asks this before it takes a slot, so a token the classification drops never takes one.
 *
 * @since v2.0 (Phase 21)
 */
export function relayableProgressToken(received: unknown): string | number | undefined {
  const source = plainMeta(received);
  // Rule 1: only the first 32 keys, in order, are judged.
  if (source === undefined || !Object.keys(source).slice(0, META_LIMITS.keys).includes(META_PROGRESS_TOKEN)) return undefined;
  const value = source[META_PROGRESS_TOKEN];
  // Rule 2a, then rule 5's value (rules 2 to 4 never apply to the name itself).
  return canonicalValue(value) !== undefined && isRelayableToken(value) ? (value as string | number) : undefined;
}

interface Candidate {
  readonly name: string;
  /** Bytes of this entry in the canonical JSON of the forwarded part: the key, `:` and the value. */
  readonly bytes: number;
  readonly value: unknown;
}

/** The canonical JSON of a value, or undefined when MCPack can't make one (rule 2a). */
function canonicalValue(value: unknown): string | undefined {
  try {
    return canonicalise(value);
  } catch {
    return undefined;
  }
}

/** One pass of rules 5 to 11 for one mode, over the keys that got past rules 1 to 4. */
function forwardFor(
  mode: GateMode,
  entries: readonly { name: string; value: unknown; text: string }[],
  allow: ReadonlyMap<string, MetaKeyRule>,
): Candidate[] {
  const watch = mode === 'watch';
  const kept: Candidate[] = [];
  let traceparentKept = false;
  const make = (name: string, value: unknown, text: string): Candidate => ({
    name,
    value,
    bytes: Buffer.byteLength(JSON.stringify(name), 'utf8') + 1 + Buffer.byteLength(text, 'utf8'),
  });
  // Rules 6 to 9, each key judged by its own rule; rule 10 (the trace dependency) after the traceparent is known.
  const candidates: Candidate[] = [];
  let traceparentIn = false;
  for (const { name, value, text } of entries) {
    if (name === META_PROGRESS_TOKEN) continue; // rule 5: never forwarded as sent
    if (name === META_TRACEPARENT) {
      if (watch || isValidTraceparent(value)) {
        candidates.push(make(name, value, text));
        traceparentIn = true;
      }
    } else if (name === META_TRACESTATE) {
      if (watch || isValidTracestate(value)) candidates.push(make(name, value, text));
    } else if (name === META_BAGGAGE) {
      if (watch) candidates.push(make(name, value, text));
    } else {
      const rule = allow.get(name);
      if (watch || (rule !== undefined && checkMetaValue(rule, value))) candidates.push(make(name, value, text));
    }
  }
  // Rule 10: `tracestate` goes only with a forwarded `traceparent`.
  const afterTrace = candidates.filter((c) => c.name !== META_TRACESTATE || traceparentIn);
  // Rule 11: add in order while the canonical JSON of the forwarded part (`{` `}`, entries, commas) stays within the limit.
  let total = 2;
  for (const candidate of afterTrace) {
    const next = total + candidate.bytes + (kept.length > 0 ? 1 : 0);
    if (next > META_LIMITS.forwardedBytes) continue;
    total = next;
    kept.push(candidate);
    if (candidate.name === META_TRACEPARENT) traceparentKept = true;
  }
  // Rule 10 again, after the size fit may have dropped the `traceparent`.
  return traceparentKept ? kept : kept.filter((c) => c.name !== META_TRACESTATE);
}

/**
 * Judges a caller's `_meta` for one call (contracts draft §3.2).
 *
 * @param received the `_meta` the gate sees, after the SDK lifted its own envelope keys; anything but a plain object is none
 * @param rule the resolved tool's rule: its `meta` allow-list (enforce only), if any
 * @param mode the gate's mode: watch forwards what enforce would drop from rules 6 to 9 and marks it `wouldDrop`
 * @param progressSlot whether the progress relay took a slot for this call's token (21A-22); `false` until it is wired
 */
export function classify(
  received: unknown,
  rule: MetaRuleView | undefined,
  mode: GateMode,
  progressSlot: boolean,
): MetaJudgement {
  const none: MetaJudgement = { forwarded: Object.create(null) as Record<string, unknown>, received: EMPTY, dropped: 0, wouldDrop: EMPTY, relayed: false };
  const source = plainMeta(received);
  if (source === undefined) return none;

  const names = Object.keys(source);
  if (names.length === 0) return none;
  const seen: string[] = [];
  const entries: { name: string; value: unknown; text: string }[] = [];
  let relayedToken = 0;
  // Rule 1: the first 32 keys in order are judged; the rest are dropped unseen (and not listed as received).
  for (const name of names.slice(0, META_LIMITS.keys)) {
    if (!isValidMetaKeySyntax(name)) continue; // rule 2
    seen.push(name);
    const value = source[name];
    const text = canonicalValue(value);
    if (text === undefined) continue; // rule 2a
    if (isAlwaysStrippedMetaKey(name)) continue; // rules 3 and 4
    if (name === META_PROGRESS_TOKEN) {
      if (progressSlot && isRelayableToken(value)) relayedToken = 1;
      continue;
    }
    entries.push({ name, value, text });
  }

  const allow = new Map<string, MetaKeyRule>((rule?.meta ?? []).map((r) => [r.key, r]));
  const enforced = forwardFor('enforce', entries, allow);
  const chosen = mode === 'watch' ? forwardFor('watch', entries, allow) : enforced;
  const forwarded = Object.create(null) as Record<string, unknown>;
  for (const candidate of chosen) forwarded[candidate.name] = candidate.value;

  let wouldDrop: string[] = [];
  if (mode === 'watch') {
    const enforcedNames = new Set(enforced.map((c) => c.name));
    wouldDrop = chosen.filter((c) => !enforcedNames.has(c.name)).map((c) => c.name).sort();
    const enforcedForwarded = Object.create(null) as Record<string, unknown>;
    for (const candidate of enforced) enforcedForwarded[candidate.name] = candidate.value;
    return {
      forwarded,
      received: seen.sort(),
      dropped: names.length - chosen.length - relayedToken,
      wouldDrop,
      enforced: { forwarded: enforcedForwarded, dropped: names.length - enforced.length - relayedToken },
      relayed: relayedToken === 1,
    };
  }
  return {
    forwarded,
    received: seen.sort(),
    dropped: names.length - chosen.length - relayedToken,
    wouldDrop,
    relayed: relayedToken === 1,
  };
}
