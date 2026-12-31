/**
 * A `KeyProvider` of the tests' own, over rings held in memory. The suites and harness servers that start an enforcing
 * gate give their keys through it, not as fields of `config.keys`.
 */
import { readFileSync } from 'node:fs';
import { KEY_PURPOSES, ringFromConfig } from '../../src/keys/provider.js';
import type { KeyProvider, KeyPurpose, KeyRing } from '../../src/keys/provider.js';

/**
 * Key fields (the shape of `config.keys`) as a provider. It is named `config`, so a refusal that names the provider
 * reads as it did with the fields. A missing or malformed ring throws here, with the text the fields get.
 */
export function memoryKeys(fields: object): KeyProvider {
  const rings = new Map<KeyPurpose, KeyRing>();
  for (const purpose of KEY_PURPOSES) {
    rings.set(purpose, ringFromConfig((fields as Record<string, unknown>)[purpose], `config.keys.${purpose}`));
  }
  return Object.freeze({ name: 'config', load: async (purpose: KeyPurpose) => rings.get(purpose)! });
}

/**
 * `keys` as {@link memoryKeys} when it is well-formed key fields. Anything else (no keys, a provider of the test's own,
 * fields MCPack refuses) is returned as it is, so MCPack's own refusal is what the test sees.
 */
export function inMemory<K>(keys: K): K | KeyProvider {
  if (typeof keys !== 'object' || keys === null || typeof (keys as { load?: unknown }).load === 'function') return keys;
  if (Object.keys(keys).some((name) => !(KEY_PURPOSES as readonly string[]).includes(name))) return keys;
  try {
    return memoryKeys(keys);
  } catch {
    return keys;
  }
}

/**
 * A harness server's provider over its key file (the shape of `config.keys`): it reads the file itself, once, and gives
 * the rings from memory. It doesn't use MCPack's key-file reader, and so does none of that reader's checks.
 */
export function keyFileKeys(path: string): KeyProvider {
  let rings: KeyProvider | undefined;
  return Object.freeze({
    name: 'file',
    load: async (purpose: KeyPurpose, signal: AbortSignal) => {
      rings ??= memoryKeys(JSON.parse(readFileSync(path, 'utf8')) as object);
      return rings.load(purpose, signal);
    },
  });
}

/**
 * {@link memoryKeys} as JavaScript source, for the multi-process children (plain Node over `dist/`): a function of key
 * fields whose keys are bytes. `retired` may be left out.
 */
export const MEMORY_KEYS_SOURCE = String.raw`((fields) => Object.freeze({
  name: 'config',
  load: async (purpose) => ({ active: fields[purpose].active, retired: fields[purpose].retired ?? [] }),
}))`;
