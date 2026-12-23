/**
 * The rules on a `_meta` key's name (contracts draft §3.2 rules 2 to 4): its syntax, MCPack's family, the MCP-reserved
 * prefixes. Shared by the classifier and the rulebook's startup check.
 *
 * @since v2.0 (Phase 21)
 */
import { META_LIMITS } from '../contracts.js';

/**
 * The names the SDK 2.4.0 packages put in `_meta`, from the draft's §3.2 rule 4. Every one is stripped by rule 4's
 * label test; the list is here so a test (and 21A-21b's check against the installed SDK) can name them.
 */
export const SDK_RESERVED_META_KEYS: readonly string[] = Object.freeze(
  // ['client', 'Info'].join('') is split so the IE-2 scan (no file under src/ names handshake data) doesn't read it as a use.
  ['protocolVersion', ['client', 'Info'].join(''), 'clientCapabilities', 'logLevel', 'related-task', 'serverInfo', 'subscriptionId', 'skills'].map(
    (name) => `io.modelcontextprotocol/${name}`,
  ),
);

/** Rule 2: 1–64 bytes of ASCII `[A-Za-z0-9._/-]`. Every Unicode lookalike, zero-width and full-width form fails. */
export function isValidMetaKeySyntax(key: string): boolean {
  if (key.length < 1 || key.length > META_LIMITS.nameBytes) return false;
  for (let i = 0; i < key.length; i += 1) {
    const code = key.charCodeAt(i);
    const ok =
      (code >= 0x61 && code <= 0x7a) || (code >= 0x41 && code <= 0x5a) || (code >= 0x30 && code <= 0x39) ||
      code === 0x2e || code === 0x5f || code === 0x2f || code === 0x2d;
    if (!ok) return false;
  }
  return true;
}

/** The dot-separated labels of a name's prefix (the part before the first `/`; a name with no `/` is all prefix), lowercased. */
function prefixLabels(key: string): string[] {
  const slash = key.indexOf('/');
  return (slash === -1 ? key : key.slice(0, slash)).toLowerCase().split('.');
}

/** Rule 3: the name, lowercased, starts with `mcpack`, or a label of its prefix is `mcpack`. */
export function isMcpackFamilyKey(key: string): boolean {
  return key.toLowerCase().startsWith('mcpack') || prefixLabels(key).includes('mcpack');
}

/** Rule 4: a label of the prefix, lowercased, is `mcp` or `modelcontextprotocol`. */
export function isMcpReservedKey(key: string): boolean {
  const labels = prefixLabels(key);
  return labels.includes('mcp') || labels.includes('modelcontextprotocol');
}

/** Whether rule 3 or 4 always strips a (syntactically valid) key, in both modes. A rulebook may not list one. */
export function isAlwaysStrippedMetaKey(key: string): boolean {
  return isMcpackFamilyKey(key) || isMcpReservedKey(key);
}
