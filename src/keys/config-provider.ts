/**
 * Config-field key provider (D-18-03).
 *
 * @since v2.0 (Phase 18)
 */
import { KEY_PURPOSES, ringFromConfig, type DeploymentKeysConfig, type KeyProvider, type KeyRing } from './provider.js';

/**
 * A `KeyProvider` over keys written as config fields. Keys may be bytes or
 * base64/base64url text. The shape is checked here; lengths are checked by
 * `loadDeploymentKeys`.
 *
 * @since v2.0 (Phase 18)
 */
export function configKeyProvider(keys: DeploymentKeysConfig): KeyProvider {
  if (typeof keys !== 'object' || keys === null || Array.isArray(keys)) {
    throw new Error('MCPack: config.keys must be an object with request, requestState, content, webhook and principal keys.');
  }
  const rings = new Map<string, KeyRing>();
  for (const purpose of KEY_PURPOSES) {
    rings.set(purpose, ringFromConfig((keys as Record<string, unknown>)[purpose], `config.keys.${purpose}`));
  }
  const extra = Object.keys(keys).filter((k) => !rings.has(k));
  if (extra.length > 0) {
    throw new Error(`MCPack: config.keys has unknown purpose ${JSON.stringify(extra[0])}.`);
  }
  return Object.freeze({
    name: 'config',
    load: async (purpose: string) => rings.get(purpose) as KeyRing,
  });
}
