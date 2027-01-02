import type { Server } from '@modelcontextprotocol/server';

export interface ServedTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: { readonly type: 'object'; readonly properties: Readonly<Record<string, object>>; readonly required: readonly string[]; readonly additionalProperties: false };
}
export const TOOLS: readonly ServedTool[];
export function createToolServer(folder: string, plant?: string, drop?: () => void): Server;
