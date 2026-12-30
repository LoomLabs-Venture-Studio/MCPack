import type { Json } from './rc21a-upstream.mjs';

export interface UpstreamTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Json;
}

/** The tools as the upstream declares them; the manifest pins these. */
export const TOOLS: readonly UpstreamTool[];
export const SPARE_TOOL: UpstreamTool;
export function runUpstream(logFile: string, wireFile: string | undefined, spare?: boolean): Promise<void>;
