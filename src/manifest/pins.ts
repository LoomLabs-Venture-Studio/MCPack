/**
 * `mcpack manifest pins` (20-CONTRACTS-DRAFT §5.2; D-20-23 (6); plan 20-12a):
 * the manifest's `tools` array for a deployment's tools, so an operator
 * never copies pins out of a startup refusal.
 *
 * - **From a stdio command** ({@link pinsFromUpstream}), for proxy mode: the
 *   command is started as proxy mode starts an upstream (MCPack's own stdio
 *   transport, `PATH` plus each listed variable, D-18-30), an SDK client
 *   connects to it with the same name and handshake, every page of
 *   `tools/list` is read by proxy mode's rules, and the command is stopped
 *   with the same close sequence (stdin end, then `SIGTERM`, then `SIGKILL`).
 *   Unlike startup, a failed page is never taken for an empty list.
 * - **From a file** ({@link pinsFromFile}), for build and wrap mode: a JSON
 *   array of tools in their `tools/list` wire form.
 *
 * Both pin through {@link manifestToolPins}, the computation startup uses.
 * They return an outcome; the `mcpack` command (`src/journal/tool.ts`)
 * prints it and picks the exit code: `invalid` is 3 (something can't be
 * pinned), `io` is 4 (the command couldn't start or didn't answer, or the
 * file couldn't be read). Messages have no `MCPack: ` prefix and nothing is
 * escaped: the command escapes every line it prints.
 *
 * @since v2.0 (Phase 20)
 */
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { ProtocolError, SdkError, SdkErrorCode } from '@modelcontextprotocol/server';
// Types only: erased at run time. The client package is an optional peer, loaded by loadClientClass.
import type { Client } from '@modelcontextprotocol/client';
import {
  LISTED_TWICE_TEXT,
  MAX_TOOL_LIST_PAGES,
  REPEATED_CURSOR_TEXT,
  TOO_MANY_PAGES_TEXT,
  TWO_DEFINITIONS_TEXT,
  loadClientClass,
} from '../backend.js';
import { escapeForDisplay } from '../display.js';
import { upstreamEnv } from '../proxy.js';
import { UpstreamStartError, UpstreamStdioTransport } from '../transport/upstream-stdio.js';
import { manifestToolPins, type ManifestToolEntry } from './manifest.js';

/**
 * How long `manifest pins` waits for each answer of the command (the
 * handshake and each page of `tools/list`) by default: 30 s.
 *
 * @since v2.0 (Phase 20)
 */
export const PINS_DEFAULT_TIMEOUT_MS = 30_000;

/**
 * The largest `--timeout-ms`: 10 minutes. Not in the signed text; accepted by
 * the CTO (plan check n4), recorded in ADR-004 v1.
 *
 * @since v2.0 (Phase 20)
 */
export const PINS_MAX_TIMEOUT_MS = 600_000;

/**
 * The most of an upstream's own JSON-RPC error message a refusal prints, in
 * UTF-8 bytes after escaping: 256, the "…" that ends a cut message included.
 *
 * @since v2.0 (Phase 20)
 */
export const PINS_UPSTREAM_MESSAGE_MAX_BYTES = 256;

/**
 * What `manifest pins` found: the upstream and its pins, or why there are
 * none (`invalid`: something can't be pinned; `io`: the command couldn't
 * start or didn't answer, or the file couldn't be read).
 *
 * @since v2.0 (Phase 20)
 */
export type PinsOutcome =
  | { readonly status: 'ok'; readonly upstream: string; readonly tools: readonly ManifestToolEntry[] }
  | { readonly status: 'invalid' | 'io'; readonly message: string };

/**
 * The name and version the client sends the command: proxy mode's own
 * (`src/proxy.ts`), so the command is spoken to as proxy mode speaks to it.
 */
const PINS_CLIENT_NAME = { name: 'mcpack-proxy', version: '0.0.0' } as const;

/** Without the optional client package, the command can't be spoken to. */
const PINS_PEER_MISSING =
  'manifest pins with a command needs the optional peer dependency @modelcontextprotocol/client. Install it with: npm install @modelcontextprotocol/client';

const q = (value: string): string => JSON.stringify(value);

/** A refusal's text without the library's prefix (the command prints its own). */
function messageOf(error: unknown): string {
  return (error as Error).message.replace(/^MCPack: /, '');
}

/** A value's kind, never the value. */
function kindOf(value: unknown): string {
  if (value === null) return 'null';
  return typeof value === 'object' ? 'an object' : `a ${typeof value}`;
}

const ms = (value: number): string => `${value.toLocaleString('en-US')} ms`;

/** A variable name an upstream may be given: `config.upstreams[0].env`'s rule (`src/proxy.ts`, D-18-30). */
const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;

/**
 * Whether `name` is a variable name proxy mode accepts in an upstream's
 * `env` (`[A-Z_][A-Z0-9_]*`): `--env` takes names, never values.
 *
 * @since v2.0 (Phase 20)
 */
export function isEnvName(name: string): boolean {
  return ENV_NAME.test(name);
}

// ─── From a stdio command ──────────────────────────────────────────────────────

/**
 * What {@link pinsFromUpstream} starts and how long it waits.
 *
 * @since v2.0 (Phase 20)
 */
export interface UpstreamPinsOptions {
  /** The upstream ID the tools are pinned under (`config.upstreams[0].id`). */
  readonly upstream: string;
  readonly command: string;
  readonly args: readonly string[];
  /** Names of variables to copy from this process's environment, besides `PATH`. */
  readonly env: readonly string[];
  /** How long to wait for each answer: the handshake and each page. */
  readonly timeoutMs: number;
  /** @internal Tests: the client package's loader. */
  readonly importClient?: () => Promise<unknown>;
}

/** Why the handshake failed (exit 4): the command couldn't start, didn't answer, or stopped or refused first. */
function connectFailure(error: unknown, timeoutMs: number): string {
  if (error instanceof UpstreamStartError) {
    return `the upstream's command could not be started${error.code === undefined ? '' : ` (${error.code})`}`;
  }
  if (error instanceof SdkError && error.code === SdkErrorCode.RequestTimeout) {
    return `the upstream didn't answer the MCP initialize handshake within ${ms(timeoutMs)}`;
  }
  return 'the upstream did not complete the MCP initialize handshake: it exited, closed its output or refused';
}

const ELLIPSIS = '\u2026';
const ELLIPSIS_BYTES = Buffer.byteLength(ELLIPSIS);

/**
 * An upstream's own error message as a refusal prints it: escaped as the
 * `mcpack` command escapes every line (`forTerminal`: each invisible
 * character as a `\u{…}` escape, backslashes kept, so escaping the line again
 * changes nothing), then, past {@link PINS_UPSTREAM_MESSAGE_MAX_BYTES}, cut
 * and ended with "…". A cut never falls inside a character or an escape, and
 * the reading stops at the limit, however long the message.
 */
function upstreamText(message: string): string {
  const budget = PINS_UPSTREAM_MESSAGE_MAX_BYTES - ELLIPSIS_BYTES;
  let text = '';
  let kept = '';
  let bytes = 0;
  for (const ch of message) {
    const piece = ch === '\\' ? ch : escapeForDisplay(ch);
    bytes += Buffer.byteLength(piece);
    if (bytes > PINS_UPSTREAM_MESSAGE_MAX_BYTES) return `${kept}${ELLIPSIS}`;
    text += piece;
    if (bytes <= budget) kept = text;
  }
  return text;
}

/** Why a page failed: an answer that can't be pinned is `invalid`; no answer is `io`. */
function pageFailure(error: unknown, page: number, timeoutMs: number): Exclude<PinsOutcome, { status: 'ok' }> {
  if (error instanceof ProtocolError) {
    return { status: 'invalid', message: `the upstream answered tools/list (page ${page}) with JSON-RPC error ${error.code}: ${upstreamText(error.message)}` };
  }
  if (error instanceof SdkError && error.code === SdkErrorCode.InvalidResult) {
    // The SDK's validator output quotes the answer; the operator can list the tools to see it.
    return { status: 'invalid', message: `the upstream's answer to tools/list (page ${page}) isn't a valid tools/list result` };
  }
  if (error instanceof SdkError && error.code === SdkErrorCode.RequestTimeout) {
    return { status: 'io', message: `the upstream didn't answer tools/list (page ${page}) within ${ms(timeoutMs)}` };
  }
  return { status: 'io', message: `the upstream stopped before it answered tools/list (page ${page}): it exited or closed its output` };
}

/**
 * Every page of the upstream's `tools/list`, by proxy mode's rules
 * (`listAllTools` in `src/backend.ts`), so the tools are the ones startup
 * pins: each page with a raw `tools/list` request; stop on a missing or empty
 * cursor. A repeated cursor, a name listed twice or a list past
 * `MAX_TOOL_LIST_PAGES` pages is refused, as at startup. Unlike wrap mode, a failed first
 * page is a failure, never an empty list.
 */
async function listEveryPage(
  client: Client,
  upstream: string,
  timeoutMs: number,
): Promise<{ readonly name: string; readonly description?: string; readonly inputSchema?: unknown }[] | Exclude<PinsOutcome, { status: 'ok' }>> {
  const tools = new Map<string, { readonly name: string; readonly description?: string; readonly inputSchema?: unknown }>();
  const seenCursors = new Set<string>();
  const refuse = (text: string): Exclude<PinsOutcome, { status: 'ok' }> => ({ status: 'invalid', message: `upstream ${q(upstream)}${text}` });
  let cursor: string | undefined;
  for (let page = 0; page < MAX_TOOL_LIST_PAGES; page += 1) {
    let next: unknown;
    try {
      const result = await client.request({ method: 'tools/list', params: cursor === undefined ? {} : { cursor } }, { timeout: timeoutMs });
      for (const tool of result.tools) {
        const earlier = tools.get(tool.name);
        if (earlier !== undefined) return refuse(isDeepStrictEqual(earlier, tool) ? LISTED_TWICE_TEXT : TWO_DEFINITIONS_TEXT);
        tools.set(tool.name, tool);
      }
      next = result.nextCursor;
    } catch (error: unknown) {
      return pageFailure(error, page + 1, timeoutMs);
    }
    if (typeof next !== 'string' || next === '') break;
    if (seenCursors.has(next)) return refuse(REPEATED_CURSOR_TEXT);
    if (page === MAX_TOOL_LIST_PAGES - 1) return refuse(TOO_MANY_PAGES_TEXT);
    seenCursors.add(next);
    cursor = next;
  }
  return [...tools.values()];
}

/**
 * `mcpack manifest pins --upstream <id> [--env NAME]... [--timeout-ms N] --
 * <command> [args...]`: start the command as proxy mode starts an upstream,
 * list its tools over every page, pin them under `upstream`, and stop the
 * command. The command is stopped whatever happens, and this resolves only
 * once it has exited.
 *
 * - `io`: the client package is missing; the command couldn't be started;
 *   it didn't answer the handshake or a page within `timeoutMs`; it exited,
 *   closed its output or refused the handshake.
 * - `invalid`: it answered a page with a JSON-RPC error or a malformed list,
 *   its list repeated a cursor or a name, or {@link manifestToolPins}
 *   refused its tools (`tools[i]` is the i-th tool listed, from 0, across
 *   the pages).
 *
 * @since v2.0 (Phase 20)
 */
export async function pinsFromUpstream(options: UpstreamPinsOptions): Promise<PinsOutcome> {
  let ClientClass: typeof Client;
  try {
    ClientClass = await loadClientClass(options.importClient, PINS_PEER_MISSING);
  } catch {
    return { status: 'io', message: PINS_PEER_MISSING };
  }
  const transport = new UpstreamStdioTransport({
    command: options.command,
    args: options.args,
    env: upstreamEnv(options.env),
  });
  const client = new ClientClass({ ...PINS_CLIENT_NAME });
  try {
    try {
      await client.connect(transport, { timeout: options.timeoutMs });
    } catch (error: unknown) {
      return { status: 'io', message: connectFailure(error, options.timeoutMs) };
    }
    const listed = await listEveryPage(client, options.upstream, options.timeoutMs);
    if (!Array.isArray(listed)) return listed;
    try {
      return { status: 'ok', upstream: options.upstream, tools: manifestToolPins(listed, options.upstream) };
    } catch (error: unknown) {
      return { status: 'invalid', message: `the upstream's tools can't be pinned: ${messageOf(error)}` };
    }
  } finally {
    // As proxy mode closes: the client, then the child, which is gone once this resolves.
    await client.close().catch(() => undefined);
    await transport.close();
  }
}

// ─── From a file ───────────────────────────────────────────────────────────────

/**
 * `mcpack manifest pins --tools <file> --upstream <local|wrap|id>`: pin a
 * JSON array of tools in their `tools/list` wire form (`{ name,
 * description?, inputSchema? }`, other members ignored), for build mode
 * (`local`) and wrap mode (`wrap`).
 *
 * - `io`: the file can't be read.
 * - `invalid`: it isn't UTF-8, isn't JSON, isn't an array, or
 *   {@link manifestToolPins} refused a tool. Each refusal names the file,
 *   never its content.
 *
 * A UTF-8 byte order mark is ignored, as the manifest file's is.
 *
 * @since v2.0 (Phase 20)
 */
export function pinsFromFile(file: string, upstream: string): PinsOutcome {
  const where = `the tools file ${q(file)}`;
  let bytes: Uint8Array;
  try {
    bytes = readFileSync(file);
  } catch (error: unknown) {
    return { status: 'io', message: `${where} can't be read (${(error as NodeJS.ErrnoException).code ?? 'error'})` };
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return { status: 'invalid', message: `${where} isn't valid UTF-8` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // A fixed text: the parser's own message can quote the file's content (20-RV-5).
    return { status: 'invalid', message: `${where} isn't valid JSON` };
  }
  if (!Array.isArray(parsed)) {
    return { status: 'invalid', message: `${where} must hold a JSON array of tools as tools/list lists them, but it holds ${kindOf(parsed)}` };
  }
  try {
    return { status: 'ok', upstream, tools: manifestToolPins(parsed as Parameters<typeof manifestToolPins>[0], upstream) };
  } catch (error: unknown) {
    return { status: 'invalid', message: `${where} can't be pinned: ${messageOf(error)}` };
  }
}
