/**
 * The result's `_meta` on its way back to the client (contracts draft §3.7, A-15; B-21A-9), in both modes. What passes
 * back is the upstream's (or handler's) `_meta` minus:
 * - a key that fails §3.2's syntax (rule 2), so a lookalike of a removed key can't pass;
 * - MCPack's family (rule 3);
 * - MCP-reserved keys (rule 4; A-15): the upstream hop's own `io.modelcontextprotocol/serverInfo`, `related-task` and
 *   the rest (the SDK sets the outer hop's own);
 * - host-action keys ({@link HOST_ACTION_META_NAMES}), judged on the last non-empty `/`-separated segment (21A-29a).
 *
 * Where in the result: its own `_meta`, each content part's `_meta`, and each embedded resource's `_meta`
 * (`part.resource._meta`). `structuredContent` is the tool's data and is untouched. MCPack adds nothing to a result's
 * `_meta` and records nothing about it. Not a screen: a tool can still put any value in its text; removing a key stops
 * only a host's action on it.
 *
 * @since v2.0 (Phase 21)
 */
import type { CallToolResult } from '@modelcontextprotocol/server';
import { isAlwaysStrippedMetaKey, isValidMetaKeySyntax } from './keys.js';

/**
 * The host-action names (contracts draft §3.7) [DOCUMENTED]: a result `_meta` key whose last non-empty `/`-separated
 * segment, lowercased, is one of these is removed, a bare one included. Some hosts start an authorization flow on
 * `mcp/www_authenticate` (which rule 4 also removes). The list only grows.
 *
 * @since v2.0 (Phase 21)
 */
export const HOST_ACTION_META_NAMES: readonly string[] = Object.freeze(['www_authenticate', 'www-authenticate']);

/**
 * Whether a result `_meta` key is a host-action key: its last non-empty `/`-separated segment (the whole name when it
 * has no `/`), lowercased, is one of {@link HOST_ACTION_META_NAMES}. Trailing slashes are skipped, so
 * `x/www_authenticate/` is one (21A-29a, board-approved and stricter than the draft's "last segment", which is empty
 * there: it only removes more). Only this rule reads segments; the caller's keys never meet it (§3.7 is for results).
 *
 * @since v2.0 (Phase 21)
 */
export function isHostActionMetaKey(key: string): boolean {
  let end = key.length;
  while (end > 0 && key.charCodeAt(end - 1) === 0x2f) end -= 1;
  const segment = key.slice(key.lastIndexOf('/', end - 1) + 1, end);
  return HOST_ACTION_META_NAMES.includes(segment.toLowerCase());
}

/**
 * Whether §3.7 removes a key from a result's `_meta`: the syntax rule first (ASCII only, so no lookalike reaches the
 * name tests), then MCPack's family and the MCP-reserved prefixes, then the host-action names.
 *
 * @since v2.0 (Phase 21)
 */
export function isRemovedResultMetaKey(key: string): boolean {
  return !isValidMetaKeySyntax(key) || isAlwaysStrippedMetaKey(key) || isHostActionMetaKey(key);
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * A `_meta` object without the keys §3.7 removes, or undefined when it has none to remove (or isn't an object: an
 * array or a scalar names no key a host reads). Its own enumerable keys, as JSON sends them, in their order; each
 * value read once.
 */
function filteredMeta(meta: unknown): Record<string, unknown> | undefined {
  if (!isRecord(meta)) return undefined;
  const keys = Object.keys(meta);
  if (!keys.some(isRemovedResultMetaKey)) return undefined;
  const kept: Record<string, unknown> = {};
  for (const key of keys) {
    if (isRemovedResultMetaKey(key)) continue;
    // defineProperty, so a `__proto__` key (an own key, as JSON.parse makes it) stays a key and sets no prototype.
    Object.defineProperty(kept, key, { value: meta[key], enumerable: true, writable: true, configurable: true });
  }
  return kept;
}

/** A content part with its own and its embedded resource's `_meta` filtered, or undefined when neither changes. */
function filteredPart(part: unknown): Record<string, unknown> | undefined {
  if (!isRecord(part)) return undefined;
  const meta = filteredMeta(part._meta);
  const resource = isRecord(part.resource) ? part.resource : undefined;
  const resourceMeta = resource === undefined ? undefined : filteredMeta(resource._meta);
  if (meta === undefined && resourceMeta === undefined) return undefined;
  return {
    ...part,
    ...(meta === undefined ? {} : { _meta: meta }),
    ...(resourceMeta === undefined ? {} : { resource: { ...resource, _meta: resourceMeta } }),
  };
}

/**
 * The result with its `_meta` filtered (contracts draft §3.7). A result with nothing to remove is returned as the same
 * object. Otherwise a shallow copy in which only the affected `_meta` objects (and the content parts and resources
 * holding them) are new; everything else, `structuredContent` included, is the original's. The input is never
 * changed: it may be a kept, sealed result. Provenance is the caller's to keep: `filteredResult` in `src/backend.ts`
 * reads whether a backend's result is MCPack's own no-answer failure from the original, before this runs.
 *
 * @since v2.0 (Phase 21)
 */
export function filterResultMeta(result: CallToolResult): CallToolResult {
  const meta = filteredMeta(result._meta);
  const content: unknown = result.content;
  let parts: unknown[] | undefined;
  if (Array.isArray(content)) {
    for (let i = 0; i < content.length; i += 1) {
      const filtered = filteredPart(content[i]);
      if (filtered === undefined) continue;
      parts ??= [...(content as unknown[])];
      parts[i] = filtered;
    }
  }
  if (meta === undefined && parts === undefined) return result;
  return {
    ...result,
    ...(meta === undefined ? {} : { _meta: meta }),
    ...(parts === undefined ? {} : { content: parts as CallToolResult['content'] }),
  };
}
