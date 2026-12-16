import type { Transform } from 'node:stream';

export type Json = Record<string, unknown>;

/** One event of the wire log (see the header of `rc21a-server.ts`). */
export type WireEvent = Json & { readonly ev: 'client' | 'call' | 'result' | 'error' | 'progress' };

/** The tools as the upstream declares them; the manifest pins these. */
export const TOOLS: ReadonlyArray<{ readonly name: string; readonly description: string; readonly inputSchema: Json }>;
export const ACTION_RESULT_META: Readonly<Record<string, unknown>>;
export const ACTION_KEYS_REMOVED: readonly string[];
export const ACTION_KEY_KEPT: string;
export function actionResult(): Json;
export function isObject(value: unknown): value is Json;
export function upstreamLine(seq: number, tool: string, meta: unknown, ctxMeta: unknown, args: unknown): string;
export function resultMetaKeys(result: unknown): string[];
export function wireEvent(direction: 'in' | 'out', message: unknown, pending: Map<unknown, string>): WireEvent | undefined;
export function parseLog(text: string): Json[];
export function appendLine(path: string, line: string): void;
export function tappedStdio(wireFile: string): { input: Transform; output: Transform };
export function runUpstream(logFile: string, wireFile: string | undefined): Promise<void>;
