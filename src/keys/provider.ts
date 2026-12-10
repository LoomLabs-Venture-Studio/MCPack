/**
 * Deployment keys (D-18-03; ADR-001 §5; ADR-004 decision 9).
 *
 * Five keys, each with a key ID: `request` (AES-256-GCM sealing of held
 * requests and results), `requestState` (HMAC of MRTR request state),
 * `content` (keyed hashes), `webhook` (HMAC signatures on hold-event
 * deliveries) and `principal` (the pseudonyms in evidence, `principalKey`
 * and `approval.approverKey`, and nothing else; board Q6b, 19-FORMAT-DRAFT
 * §4). A purpose has one active key and any number of retired keys, which
 * open or verify only. A deployment without a principal key is refused.
 *
 * Keys come from a pluggable async {@link KeyProvider}. Core ships two: config
 * fields (`configKeyProvider`) and a key file (`fileKeyProvider`). Keys are
 * loaded once at startup by {@link loadDeploymentKeys}; any failure refuses
 * startup. So do two purposes sharing key bytes.
 *
 * **Retired content keys are accepted** since 19-15 (D-18-43 lifted; board
 * Q5 (a); 19-FORMAT-DRAFT §4): after a content-key switch they read the
 * running windows the switch carried and verify old records, and never key
 * anything new. Changing the active key of a purpose is a switch, which the
 * journal records at startup (`src/journal/switch.ts`).
 *
 * Key bytes never appear in an error message, a log or a record. Refusals
 * name the purpose and the key ID only, and a provider's own error text is
 * never repeated (it might carry key material).
 *
 * @since v2.0 (Phase 18)
 */
import { createHmac, randomBytes } from 'node:crypto';

// ─── Public types ───

/**
 * What a deployment key is for.
 *
 * @since v2.0 (Phase 18)
 */
export type KeyPurpose = 'request' | 'requestState' | 'content' | 'webhook' | 'principal';

/** Every key purpose, in load order. */
export const KEY_PURPOSES: readonly KeyPurpose[] = Object.freeze(['request', 'requestState', 'content', 'webhook', 'principal']);

/**
 * The refusal of keys without a principal key (19-FORMAT-DRAFT §11.1), from
 * config fields, a key file or any other provider.
 *
 * @since v2.0 (Phase 19)
 */
export const PRINCIPAL_KEY_REQUIRED =
  'MCPack: config.keys needs a principal key (keys.principal): it keys the pseudonyms in evidence.';

/**
 * One key with its ID.
 *
 * @since v2.0 (Phase 18)
 */
export interface KeyEntry {
  /** Key ID, matching /^[A-Za-z0-9_-]{1,32}$/. */
  readonly id: string;
  /** The key bytes: 32 bytes for every purpose. */
  readonly key: Uint8Array;
}

/**
 * The keys of one purpose: the active key, used for every new seal, hash or
 * signature, and retired keys, which only open or verify.
 *
 * @since v2.0 (Phase 18)
 */
export interface KeyRing {
  active: { id: string; key: Uint8Array };
  retired: readonly { id: string; key: Uint8Array }[];
}

/**
 * A source of deployment keys, such as a secret manager. `load` is called
 * once per purpose at startup; it must resolve within the startup timeout
 * and should stop work when `signal` aborts.
 *
 * @since v2.0 (Phase 18)
 */
export interface KeyProvider {
  /** A short label for refusal messages, for example 'config' or 'vault'. */
  readonly name: string;
  load(purpose: KeyPurpose, signal: AbortSignal): Promise<KeyRing>;
}

/**
 * One key as written in config or a key file: the bytes, or their base64 or
 * base64url text.
 *
 * @since v2.0 (Phase 18)
 */
export interface KeyEntryConfig {
  id: string;
  key: string | Uint8Array;
}

/**
 * The keys of one purpose as written in config or a key file.
 *
 * @since v2.0 (Phase 18)
 */
export interface KeyRingConfig {
  active: KeyEntryConfig;
  retired?: readonly KeyEntryConfig[];
}

/**
 * The five deployment keys as config fields (D-18-03; `principal` since 19-05).
 *
 * @since v2.0 (Phase 18)
 */
export type DeploymentKeysConfig = { [P in KeyPurpose]: KeyRingConfig };

/**
 * A loaded key: its ID, its bytes and its key check value.
 *
 * @since v2.0 (Phase 18)
 */
export interface LoadedKey {
  readonly id: string;
  readonly key: Uint8Array;
  /**
   * Key check value (ADR-001 §4.7 item 10): a one-way value computed from the
   * key under a fixed label, never the key. Two keys with the same ID but
   * different bytes get different check values.
   */
  readonly checkValue: string;
}

/**
 * A loaded, validated, frozen key ring.
 *
 * @since v2.0 (Phase 18)
 */
export interface LoadedKeyRing {
  readonly active: LoadedKey;
  readonly retired: readonly LoadedKey[];
  /** Look up the active or a retired key by ID. */
  byId(id: string): LoadedKey | undefined;
}

/**
 * All five deployment keys, loaded once at startup.
 *
 * @since v2.0 (Phase 18)
 */
export type DeploymentKeys = { readonly [P in KeyPurpose]: LoadedKeyRing } & {
  /** The provider's name. */
  readonly provider: string;
};

// ─── Constants ───

/** Every deployment key is 32 bytes (AES-256 and HMAC keys alike). */
export const KEY_BYTES = 32;

/** Default startup timeout for a provider, in milliseconds. */
export const DEFAULT_KEY_LOAD_TIMEOUT_MS = 10_000;

const KEY_ID = /^[A-Za-z0-9_-]{1,32}$/;
const BASE64 = /^(?:[A-Za-z0-9+/]+={0,2}|[A-Za-z0-9_-]+)$/;
const CHECK_VALUE_LABEL = 'mcpack-key-check-value-v1';

// ─── Helpers ───

/**
 * The key check value: HMAC-SHA-384 of a fixed label under the key, first
 * 16 bytes, base64url.
 *
 * @since v2.0 (Phase 18)
 */
export function keyCheckValue(key: Uint8Array): string {
  return createHmac('sha384', key).update(CHECK_VALUE_LABEL).digest().subarray(0, 16).toString('base64url');
}

/**
 * A random per-process key ring with the key ID `ephemeral`, for a gate or
 * store built without deployment keys (the in-memory store, tests). Its
 * hashes and pseudonyms mean nothing outside this process.
 *
 * @internal
 */
export function ephemeralKeyRing(): LoadedKeyRing {
  const key = new Uint8Array(randomBytes(KEY_BYTES));
  const active: LoadedKey = Object.freeze({ id: 'ephemeral', key, checkValue: keyCheckValue(key) });
  return Object.freeze({ active, retired: Object.freeze([]), byId: (id: string) => (id === active.id ? active : undefined) });
}

/**
 * Decode a key given as text (base64 or base64url) or bytes. Refusals never
 * quote the value.
 *
 * @internal
 */
export function decodeKey(value: unknown, where: string): Uint8Array {
  if (value instanceof Uint8Array) return Uint8Array.from(value);
  if (typeof value === 'string') {
    if (!BASE64.test(value)) {
      throw new Error(`MCPack: ${where} must be base64 or base64url text, but it has other characters.`);
    }
    return Uint8Array.from(Buffer.from(value, value.includes('-') || value.includes('_') ? 'base64url' : 'base64'));
  }
  throw new Error(`MCPack: ${where} must be a base64 string or a Uint8Array, but it is ${kindOf(value)}.`);
}

/**
 * Turn a config-shaped ring into a `KeyRing`, decoding text keys. A missing
 * principal ring (`where` ends with the purpose, as both providers name it)
 * gets the {@link PRINCIPAL_KEY_REQUIRED} refusal.
 *
 * @internal
 */
export function ringFromConfig(input: unknown, where: string): KeyRing {
  if (input === undefined && /[. ]principal$/.test(where)) throw new Error(PRINCIPAL_KEY_REQUIRED);
  if (!isPlainObject(input)) {
    throw new Error(`MCPack: ${where} must be an object with an active key, but it is ${kindOf(input)}.`);
  }
  const entry = (raw: unknown, at: string): { id: string; key: Uint8Array } => {
    if (!isPlainObject(raw)) throw new Error(`MCPack: ${at} must be an object { id, key }, but it is ${kindOf(raw)}.`);
    return { id: checkId(raw['id'], `${at}.id`), key: decodeKey(raw['key'], `${at}.key`) };
  };
  const retiredRaw = input['retired'] ?? [];
  if (!Array.isArray(retiredRaw)) {
    throw new Error(`MCPack: ${where}.retired must be an array, but it is ${kindOf(retiredRaw)}.`);
  }
  return {
    active: entry(input['active'], `${where}.active`),
    retired: retiredRaw.map((r, i) => entry(r, `${where}.retired[${i}]`)),
  };
}

function checkId(id: unknown, where: string): string {
  if (typeof id !== 'string' || !KEY_ID.test(id)) {
    throw new Error(`MCPack: ${where} must match /^[A-Za-z0-9_-]{1,32}$/, but it does not.`);
  }
  return id;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Uint8Array);
}

/** Describe a value's kind without quoting it (it might be key material). */
function kindOf(value: unknown): string {
  if (value === null || value === undefined) return String(value);
  if (Array.isArray(value)) return 'an array';
  if (value instanceof Uint8Array) return 'a byte array';
  return `a ${typeof value}`;
}

function loadKey(raw: unknown, where: string, seen: Set<string>): LoadedKey {
  if (!isPlainObject(raw)) throw new Error(`MCPack: ${where} must be an object { id, key }, but it is ${kindOf(raw)}.`);
  const id = checkId(raw['id'], `${where}.id`);
  if (seen.has(id)) throw new Error(`MCPack: ${where}.id ${JSON.stringify(id)} is used twice in one key ring.`);
  seen.add(id);
  const value = raw['key'];
  if (!(value instanceof Uint8Array)) {
    throw new Error(`MCPack: ${where}.key must be a Uint8Array, but it is ${kindOf(value)}.`);
  }
  if (value.length !== KEY_BYTES) {
    throw new Error(
      `MCPack: ${where} (key ID ${JSON.stringify(id)}) must be ${KEY_BYTES} bytes, but it is ${value.length} bytes.`,
    );
  }
  const key = Uint8Array.from(value);
  return Object.freeze({ id, key, checkValue: keyCheckValue(key) });
}

/**
 * Validate a provider's ring and copy it into a frozen `LoadedKeyRing`. The
 * key bytes are copied, so later changes by the provider have no effect.
 *
 * @internal
 */
export function validateRing(ring: unknown, purpose: KeyPurpose, provider: string): LoadedKeyRing {
  if (purpose === 'principal' && (ring === undefined || ring === null)) throw new Error(PRINCIPAL_KEY_REQUIRED);
  const where = `key provider ${JSON.stringify(provider)} ${purpose} keys`;
  if (!isPlainObject(ring)) throw new Error(`MCPack: ${where} must be a key ring, but it is ${kindOf(ring)}.`);
  const seen = new Set<string>();
  const active = loadKey(ring['active'], `${where}: active`, seen);
  const retiredRaw = ring['retired'];
  if (!Array.isArray(retiredRaw)) {
    throw new Error(`MCPack: ${where}: retired must be an array, but it is ${kindOf(retiredRaw)}.`);
  }
  const retired = Object.freeze(retiredRaw.map((r, i) => loadKey(r, `${where}: retired[${i}]`, seen)));
  const all = [active, ...retired];
  return Object.freeze({ active, retired, byId: (id: string) => all.find((k) => k.id === id) });
}

// ─── Startup checks across rings ───

/**
 * A ring whose active key is one of `ring`'s retired keys: what keyed lookups
 * of a carried item (a window, a dead letter) made before a content-key
 * switch use (19-15; board Q5 (a)). Verify and read only; nothing new is
 * keyed under it.
 *
 * @since v2.0 (Phase 19)
 */
export function retiredRing(ring: LoadedKeyRing, id: string): LoadedKeyRing | undefined {
  const key = ring.retired.find((k) => k.id === id);
  if (key === undefined) return undefined;
  return Object.freeze({ active: key, retired: Object.freeze([]), byId: (other: string) => (other === key.id ? key : undefined) });
}

/**
 * Refuse two purposes that share key bytes, active or retired: the webhook
 * key is shared with receivers, so reusing it as another purpose's key would
 * hand them that key. Compared by key check value; the refusal names the
 * purposes and key IDs only. The same bytes twice within one purpose are not
 * refused here.
 */
function assertDistinctPurposes(rings: { readonly [P in KeyPurpose]: LoadedKeyRing }, provider: string): void {
  const seen = new Map<string, { readonly purpose: KeyPurpose; readonly id: string }>();
  for (const purpose of KEY_PURPOSES) {
    const ring = rings[purpose];
    for (const key of [ring.active, ...ring.retired]) {
      const other = seen.get(key.checkValue);
      if (other === undefined) {
        seen.set(key.checkValue, { purpose, id: key.id });
      } else if (other.purpose !== purpose) {
        throw new Error(
          `MCPack: key provider ${JSON.stringify(provider)}: the ${other.purpose} and ${purpose} keys must use ` +
            `different key bytes, but keys ${JSON.stringify(other.id)} and ${JSON.stringify(key.id)} are the same. ` +
            'Give each purpose its own key.',
        );
      }
    }
  }
}

// ─── Startup load ───

/**
 * Load all five deployment keys once, at startup (D-18-03). Each purpose's
 * ring is validated (key IDs, 32-byte keys, no duplicate IDs), given key
 * check values and frozen. Key bytes shared by two purposes refuse startup;
 * retired keys of every purpose are accepted (19-15). A provider that throws, returns a bad ring or
 * does not resolve within `timeoutMs` refuses startup; the refusal names the
 * provider and purpose and never repeats the provider's own error text.
 *
 * @since v2.0 (Phase 18)
 */
export async function loadDeploymentKeys(
  provider: KeyProvider,
  timeoutMs: number = DEFAULT_KEY_LOAD_TIMEOUT_MS,
): Promise<DeploymentKeys> {
  if (typeof provider !== 'object' || provider === null || typeof provider.load !== 'function') {
    throw new Error('MCPack: keys must be a KeyProvider with a load(purpose, signal) method.');
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`MCPack: the key load timeout must be a positive number of milliseconds, but it is ${timeoutMs}.`);
  }
  const name = typeof provider.name === 'string' && provider.name !== '' ? provider.name : 'unnamed';
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`MCPack: key provider ${JSON.stringify(name)} did not load the keys within ${timeoutMs} ms.`));
    }, timeoutMs);
  });
  const loadAll = Promise.all(
    KEY_PURPOSES.map(async (purpose) => {
      let ring: unknown;
      try {
        ring = await provider.load(purpose, controller.signal);
      } catch (error: unknown) {
        // MCPack's own fixed refusal of a key file without a principal key passes (19-FORMAT-DRAFT §11.1).
        if (error instanceof Error && error.message === PRINCIPAL_KEY_REQUIRED) throw new Error(PRINCIPAL_KEY_REQUIRED);
        // Any other message of the provider's is never repeated: it might carry key material.
        throw new Error(`MCPack: key provider ${JSON.stringify(name)} failed to load the ${purpose} keys.`);
      }
      return [purpose, validateRing(ring, purpose, name)] as const;
    }),
  );
  try {
    const rings = await Promise.race([loadAll, timeout]);
    const out = { provider: name } as { -readonly [P in KeyPurpose]: LoadedKeyRing } & { provider: string };
    for (const [purpose, ring] of rings) out[purpose] = ring;
    assertDistinctPurposes(out, name);
    return Object.freeze(out);
  } catch (error) {
    controller.abort();
    loadAll.catch(() => {});
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
