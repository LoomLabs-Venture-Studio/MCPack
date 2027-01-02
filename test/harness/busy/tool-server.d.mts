import type { Server } from '@modelcontextprotocol/server';

export interface ServedTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: { readonly type: 'object'; readonly properties: Readonly<Record<string, object>>; readonly required: readonly string[]; readonly additionalProperties: false };
}
export const TOOLS: readonly ServedTool[];
export function watchStalls(say: (stall: { readonly from: number; readonly to: number }) => void): NodeJS.Timeout;
export function writeStalls(folder: string): NodeJS.Timeout;
export function digestOf(name: string, args: Readonly<Record<string, unknown>>): string;
export function createToolServer(folder: string, plant?: string, drop?: () => void): Server;
