import type { ToolDefinition } from './types.js';

/**
 * Extract parameter names from a tool's inputSchema.properties keys.
 *
 * Returns the property names verbatim — original case, declaration order,
 * no splitting and no deduplication. The semantic embedding model owns its
 * own input pipeline; pre-splitting the names here would degrade retrieval
 * recall (per sbert.net "Don't preprocess your text" guidance).
 *
 * Mirrors the guard pattern in `src/index-builder.ts:extractSchemaKeywords`
 * (input-schema property-keys extraction) without the downstream splitting
 * step — that work belongs to the sibling adapter package's model pipeline.
 *
 * @internal Module-private; not re-exported from `src/index.ts`.
 */
export function extractParameterNames(inputSchema: ToolDefinition['inputSchema']): string[] {
  if (!inputSchema || !('properties' in inputSchema) || !inputSchema.properties) {
    return [];
  }
  return Object.keys(inputSchema.properties);
}

/**
 * Compose the per-tool indexing string used by the semantic index build.
 *
 * Format (fixed since v1.1):
 *   `tool.name + " " + (tool.description ?? "") + " " + parameter-names-joined-by-space`
 *
 * Only the name, the description and the top-level parameter names go in;
 * the rest of the input schema (types, enums, nested properties) does not.
 * Every tool vector and every hybrid ranking depends on this string, and the
 * v1.1 recall and latency measurements were taken with it, so changing the
 * format is a ranking change that needs re-measuring, not a refactor.
 *
 * Trimmed to collapse trailing/leading spaces when description is empty or
 * the tool has no parameters. Original case preserved (no case-folding) — the
 * embedding model's input pipeline handles case as needed for its own model.
 *
 * @internal Module-private; not re-exported from `src/index.ts`.
 */
export function buildIndexingString(tool: ToolDefinition): string {
  const name = tool.name;
  const description = tool.description ?? '';
  const paramNames = extractParameterNames(tool.inputSchema);
  return `${name} ${description} ${paramNames.join(' ')}`.trim();
}
