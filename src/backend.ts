import { isDeepStrictEqual } from 'node:util';
import { INVALID_PARAMS, InMemoryTransport, isCallToolResult, ProtocolError, SdkError, SdkErrorCode, specTypeSchemas } from '@modelcontextprotocol/server';
import type { CallToolResult, Transport } from '@modelcontextprotocol/server';
// Types only: erased at run time. The client package is an optional peer,
// loaded by createWrapBackend's dynamic import and nowhere else.
import type { Client } from '@modelcontextprotocol/client';
import { jsonForDisplay } from './display.js';
import { deepenConfig, isConfigSnapshot, unnamed } from './enforce/snapshot.js';
import { META_PROGRESS_TOKEN } from './meta/classify.js';
import { isAlwaysStrippedMetaKey, isValidMetaKeySyntax } from './meta/keys.js';
import { filterResultMeta } from './meta/result.js';
import { describeValue } from './roles.js';
import { UpstreamNotSentError, UpstreamUnknownError } from './transport/upstream-http.js';
import type { NotSentReason } from './transport/upstream-http.js';
import { WITHHELD_TEXT, withheldBy } from './transport/upstream-secrets.js';
import { UpstreamGoneError } from './transport/upstream-stdio.js';
import { fullToolName, toolNameProblem } from './upstream-names.js';
import type { MCPackHandlerContext, ToolDefinition } from './types.js';

// ─── Contracts ──────────────────────────────────────────────────────────────────

/**
 * What a tool handler receives besides its arguments: the public
 * {@link MCPackHandlerContext}. Four keys, plus `idempotencyKey` on an
 * operation MCPack named, and the run's fields on a held call run on approval
 * (`trigger`, `holdId`, `executionId`, `attempt`, `decisionId`): no token, no
 * `AuthInfo`, no transport session ID and no request `_meta` (D-17-19,
 * threat TM-02). The gate builds and freezes it.
 *
 * @since v2.0 (Phase 17)
 */
export type GateHandlerContext = MCPackHandlerContext;

/**
 * The `_meta` key under which wrap mode sends an operation's idempotency key
 * to the wrapped server (ADR-003 §5.4). Only MCPack sets it: a caller's key
 * in MCPack's family is always stripped, and MCPack's own keys are written
 * last on the outgoing `_meta` (RA-11; contracts draft 3.1, 3.2 rule 3).
 *
 * @since v2.0 (Phase 18)
 */
export const IDEMPOTENCY_META_KEY = 'mcpack/idempotency-key';

/**
 * The `_meta` key under which wrap mode sends a held call's execution ID on a
 * run on approval (ADR-003 §5.4). Only MCPack sets it (RA-11; draft 3.1).
 *
 * @since v2.0 (Phase 18)
 */
export const EXECUTION_META_KEY = 'mcpack/execution-id';

/**
 * Whether a key can never be on the outgoing `_meta` as the caller's, in any mode (contracts draft 3.2 rules 2 to 5):
 * a name that fails the key syntax, one in MCPack's family or MCP-reserved, or `progressToken`. The gate's classifier
 * never forwards one; the client backend checks again as it builds the outgoing `_meta`.
 */
function neverForwarded(key: string): boolean {
  return !isValidMetaKeySyntax(key) || isAlwaysStrippedMetaKey(key) || key === META_PROGRESS_TOKEN;
}

/** An inner client's `onprogress` for the call's relay: the numbers only (draft 3.4). */
function relayProgress(report: (progress: number, total?: number) => void): (progress: { progress: number; total?: number }) => void {
  return (progress) => report(progress.progress, progress.total);
}

/**
 * The outgoing `_meta` of a call (contracts draft 3.1), built fresh as a plain object: the caller's keys the gate
 * forwards, in their order, each value a copy; then MCPack's own, `mcpack/idempotency-key` and `mcpack/execution-id`,
 * written last, so a caller key can never set one. Undefined when there is nothing to send.
 *
 * @since v2.0 (Phase 21)
 */
export function outgoingMeta(
  callerKeys: Readonly<Record<string, unknown>> | undefined,
  ctx: Pick<GateHandlerContext, 'idempotencyKey' | 'executionId'>,
): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = {};
  if (callerKeys !== undefined) {
    for (const key of Object.keys(callerKeys)) {
      if (neverForwarded(key)) continue;
      // A data property even for a name like `__proto__`: an assignment would set the object's prototype instead.
      Object.defineProperty(out, key, { value: structuredClone(callerKeys[key]), enumerable: true, writable: true, configurable: true });
    }
  }
  if (typeof ctx.idempotencyKey === 'string') out[IDEMPOTENCY_META_KEY] = ctx.idempotencyKey;
  if (typeof ctx.executionId === 'string') out[EXECUTION_META_KEY] = ctx.executionId;
  return Object.keys(out).length === 0 ? undefined : out;
}

/**
 * Where the gate sends a call it has allowed. Build mode dispatches to the
 * user's handlers; wrap mode (17-14) forwards to the wrapped server.
 *
 * `call` receives a copy of the arguments, never the caller's object. It
 * resolves to the tool's result, `isError: true` included; a rejection is
 * turned into a `Tool "<name>" failed: …` result by the gate.
 *
 * `callerKeys` (21A-21b; contracts draft 3.1, 3.2): the caller's `_meta` keys
 * the gate judged this call may pass on, never one of MCPack's own or an
 * MCP-reserved one. Given only on a live call that has some; never on a run
 * on approval or a re-dispatch (draft 3.6). Wrap and proxy mode put them on
 * the outgoing `_meta`; build mode hands them to the handler as `ctx.meta`, a deep, frozen copy (21A-22).
 *
 * @since v2.0 (Phase 17)
 */
export interface ToolBackend {
  call(
    name: string,
    args: Record<string, unknown> | undefined,
    ctx: GateHandlerContext,
    callerKeys?: Readonly<Record<string, unknown>>,
  ): Promise<CallToolResult>;
  close?(): Promise<void>;
}

/**
 * A build-mode tool: a tool definition plus the handler that runs it.
 *
 * @since v2.0 (Phase 17)
 */
export type BuildToolDefinition = ToolDefinition & {
  handler(args: Record<string, unknown>, ctx: GateHandlerContext): unknown;
};

type Handler = BuildToolDefinition['handler'];

// ─── Startup shape checks ───────────────────────────────────────────────────────

/**
 * Refuse a configuration that is not an object (`null`, an array, a string…)
 * with `MCPack: config must be an object, …`, the text `assemble` gives, but
 * before an entry point reads any key from it (QA W7-L1).
 *
 * @since v2.0 (Phase 17)
 */
export function assertConfigObject(config: unknown): asserts config is object {
  if (typeof config !== 'object' || config === null || Array.isArray(config)) {
    throw new Error(`MCPack: config must be an object, but it is ${describeValue(config)}.`);
  }
}

/** A key that can follow a dot in a label: `config.tools`, else `config["a-b"]`. */
const DOTTED_KEY = /^[A-Za-z_$][\w$]*$/;

export function keyLabel(base: string, key: string): string {
  return DOTTED_KEY.test(key) ? `${base}.${key}` : `${base}[${JSON.stringify(key)}]`;
}

/**
 * Read `source[key]` once. A getter or Proxy trap that throws becomes
 * `MCPack: <label> could not be read.`, never the raw error (QA W8-L5); the
 * raw error is kept as the `cause`.
 */
export function readOnce(source: object, key: PropertyKey, label: string): unknown {
  try {
    return (source as Record<PropertyKey, unknown>)[key];
  } catch (error: unknown) {
    throw new Error(`MCPack: ${label} could not be read.`, { cause: error });
  }
}

/** The own enumerable string keys of `source`; a Proxy trap that throws becomes `MCPack: <label> could not be read.` */
export function ownKeysOnce(source: object, label: string): string[] {
  try {
    return Object.keys(source);
  } catch (error: unknown) {
    throw new Error(`MCPack: ${label} could not be read.`, { cause: error });
  }
}

/**
 * Copy a configuration's own enumerable keys into a null-prototype object,
 * reading each key once (QA W8-L5). Both entry points validate and use only
 * this copy, so:
 * - a getter can't give the checks one value and the setup another;
 * - an inherited key (`Object.create({ tools })`, a polluted
 *   `Object.prototype`) is never read, in either mode;
 * - a getter or Proxy trap that throws is refused with
 *   `MCPack: config.<key> could not be read.`
 *
 * A configuration that is not an object is refused first, as by
 * {@link assertConfigObject}. From Phase 21 the snapshot is deep for the data
 * MCPack reads (`journal`, `keys` given as fields, `manifest`, `enforce`,
 * `upstreams`, `evidence`'s own fields, `developerApprover`, an inline
 * `rulebook`): each is copied here, once, into frozen null-prototype objects,
 * and objects with behaviour are kept by reference (`enforce/snapshot.ts`;
 * draft §1.5 step 1). The role, identity and tool snapshots copy their own
 * parts. A snapshot given again is returned as it is.
 *
 * @since v2.0 (Phase 17)
 */
export function snapshotConfig(config: unknown): Record<string, unknown> {
  assertConfigObject(config);
  if (isConfigSnapshot(config)) return config as Record<string, unknown>;
  const copy = Object.create(null) as Record<string, unknown>;
  for (const key of ownKeysOnce(config, 'config')) {
    // A getter's error under `upstreams` may hold a credential (21B contracts §1.2): no `cause` for that key.
    copy[key] =
      key === 'upstreams'
        ? unnamed('config.upstreams', () => (config as Record<string, unknown>)[key])
        : readOnce(config, key, keyLabel('config', key));
  }
  return deepenConfig(copy);
}

/**
 * Tool keys still read through the prototype chain when a tool has no own
 * key of that name, as before the snapshot: a tool may be a class instance
 * whose `handler` (or `name`) is a prototype member.
 */
const TOOL_KEYS_READ_THROUGH: readonly string[] = ['name', 'description', 'inputSchema', 'handler'];

/**
 * Copy and check a tool list (QA W7-L1, W8-L5). Each tool is copied once,
 * every key read once, so the checks and the setup see the same values, and a
 * getter or Proxy trap that throws is refused with
 * `MCPack: <label>[i].<key> could not be read.` The copy is then refused,
 * with an `MCPack: …` message naming the entry, when:
 * - the list is not an array (an array-like is refused);
 * - a slot is not an own element that is an object;
 * - its `name` is not a string;
 * - `description`, when given, is not a string;
 * - `inputSchema`, when given, is not an object.
 *
 * Only the shape is checked here; empty lists, duplicate and reserved names
 * and build handlers keep their own checks and texts.
 *
 * @returns the copied tools, in order
 * @since v2.0 (Phase 17)
 */
export function snapshotToolDefinitions(tools: unknown, label: string): ToolDefinition[] {
  if (!Array.isArray(tools)) {
    throw new Error(`MCPack: ${label} must be an array of tool definitions, but it is ${describeValue(tools)}.`);
  }
  const length = readOnce(tools, 'length', `${label}.length`) as number;
  const copies: ToolDefinition[] = [];
  for (let index = 0; index < length; index++) {
    const at = `${label}[${index}]`;
    // A hole is not read through Array.prototype.
    let own: boolean;
    try {
      own = Object.hasOwn(tools, index);
    } catch (error: unknown) {
      throw new Error(`MCPack: ${at} could not be read.`, { cause: error });
    }
    const tool: unknown = own ? readOnce(tools, index, at) : undefined;
    if (typeof tool !== 'object' || tool === null || Array.isArray(tool)) {
      throw new Error(`MCPack: ${at} must be a tool definition object, but it is ${describeValue(tool)}.`);
    }
    const copy: Record<string, unknown> = {};
    const define = (key: string, value: unknown): void => {
      // defineProperty, so a key named `__proto__` stays a plain key.
      Object.defineProperty(copy, key, { value, writable: true, enumerable: true, configurable: true });
    };
    for (const key of ownKeysOnce(tool, at)) define(key, readOnce(tool, key, keyLabel(at, key)));
    for (const key of TOOL_KEYS_READ_THROUGH) {
      if (Object.hasOwn(copy, key)) continue;
      const value = readOnce(tool, key, keyLabel(at, key));
      if (value !== undefined) define(key, value);
    }
    const { name, description, inputSchema } = copy;
    if (typeof name !== 'string') {
      throw new Error(`MCPack: ${at}.name must be a string, but it is ${describeValue(name)}.`);
    }
    if (description !== undefined && typeof description !== 'string') {
      throw new Error(`MCPack: ${at}.description must be a string when given, but it is ${describeValue(description)}.`);
    }
    if (inputSchema !== undefined && (typeof inputSchema !== 'object' || inputSchema === null || Array.isArray(inputSchema))) {
      throw new Error(`MCPack: ${at}.inputSchema must be an object when given, but it is ${describeValue(inputSchema)}.`);
    }
    copies.push(copy as unknown as ToolDefinition);
  }
  return copies;
}

// ─── Results ────────────────────────────────────────────────────────────────────

/**
 * Turn whatever a build handler returned into a tool result (v1.1.1 rules,
 * unchanged):
 * - `null` or `undefined` → empty text;
 * - a string → that text;
 * - an object with a `content` array → passed through as is;
 * - anything else → its JSON as text.
 */
export function normalizeResult(value: unknown): CallToolResult {
  if (value === null || value === undefined) {
    return { content: [{ type: 'text', text: '' }] };
  }
  if (typeof value === 'string') {
    return { content: [{ type: 'text', text: value }] };
  }
  if (typeof value === 'object' && 'content' in value && Array.isArray(value.content)) {
    return value as CallToolResult;
  }
  return { content: [{ type: 'text', text: JSON.stringify(value) }] };
}

/**
 * The result for a tool that failed: `Tool "<name>" failed: <message>`, with
 * `isError: true` (v1.1.1 text). The message is the thrown value's string
 * `message`, read once; anything else (a thrown string, `null`, a non-string
 * message, or a `message` whose getter or Proxy trap throws) gives
 * `Unknown error`.
 */
export function toolFailure(name: string, error: unknown): CallToolResult {
  let message = 'Unknown error';
  try {
    if (typeof error === 'object' && error !== null && 'message' in error) {
      const value: unknown = error.message;
      if (typeof value === 'string') message = value;
    }
  } catch {
    // The message can't be read (QA W5-L2): keep `Unknown error`, never the secondary error's text.
  }
  return { content: [{ type: 'text', text: `Tool "${name}" failed: ${message}` }], isError: true };
}

/** The failures a backend made from the gate's own abort: no answer from the tool. */
const NO_ANSWER = new WeakSet<CallToolResult>();

/**
 * True for a failure a backend made itself, which is never the tool's answer:
 * - wrap and proxy mode (20-FIX-2): the SDK client cancelled the request
 *   (`notifications/cancelled`) at the gate's abort and rejected at once,
 *   and it ignores whatever the upstream sends after that;
 * - wrap and proxy mode (20-FIX-3): the connection to the tool was lost
 *   mid-call, or wasn't there, or a send failed: no answer came;
 * - build mode: the handler threw the gate's abort reason itself (as
 *   `ctx.signal.throwIfAborted()` or a `fetch` given the signal does), so it
 *   passed MCPack's abort on and gave no answer of its own. Any other error
 *   it throws is its answer.
 *
 * After a handler timeout such a result settles nothing: the call stays
 * uncertain (ADR-003 §5.4; contracts draft §4.3, "a handler timeout or a
 * lost reply after `uncertain` stays dropped"). On time it is a failure
 * without an answer: a run's lost reply, a direct call's
 * `quota.uncertain_error` (or `quota.failed_error` for a tool without side
 * effects). The mark is kept off the result itself, so nothing of it reaches
 * the wire.
 *
 * @since v2.0 (Phase 20)
 */
export function isNoAnswer(result: CallToolResult): boolean {
  return NO_ANSWER.has(result);
}

/** Why a call never left the gate: the HTTP transport's reason, or `stopped`: the stdio server had gone (21D). */
export type NotSentCause = NotSentReason | 'stopped';

/** Which of a proxy upstream's failures were never sent, and the HTTP status others came with. Every one is in {@link NO_ANSWER} too. */
const NOT_SENT = new WeakMap<CallToolResult, NotSentCause>();
const HTTP_STATUS = new WeakMap<CallToolResult, number>();

/**
 * Why this attempt never left the gate, for a failure MCPack's own transport to a proxy upstream made before it wrote a
 * byte (21B contracts draft 3.4; stdio: {@link stoppedFailure}); undefined for any other result. Never set once the
 * gate's own signal has aborted, and never by wrap mode. It says nothing about an earlier attempt of the same operation.
 *
 * @since v2.0 (Phase 21)
 */
export function isNotSent(result: CallToolResult): NotSentCause | undefined {
  return NOT_SENT.get(result);
}

/** The HTTP status the tool server answered with instead of a result, if it did. The call may have run (21B contracts draft 3.3). */
export function httpStatusOf(result: CallToolResult): number | undefined {
  return HTTP_STATUS.get(result);
}

/** The answers an HTTP upstream's transport withheld. */
const WITHHELD = new WeakSet<CallToolResult>();

/**
 * True for MCPack's fixed text in place of an answer that repeated its credential (21B contracts draft 4.3; 21C contracts
 * §1.4). The tool did answer, so it settles as the tool's answer; but nobody gets what it said, so it isn't checked and
 * leaves nothing on the session. Known by identity: a server that sends the same text gets no mark.
 *
 * @since v2.0 (Phase 21)
 */
export function isWithheld(result: CallToolResult): boolean {
  return WITHHELD.has(result);
}

/** The words for each reason (21B contracts draft 3.4), fixed: nothing the server sent is in them. */
export const NOT_SENT_WORDS: Readonly<Record<NotSentReason, string>> = Object.freeze({
  unreachable: 'the tool server could not be reached',
  untrusted: 'MCPack could not verify the tool server',
  session: 'the tool server did not open a new session',
  tools_changed: "the tool server's tools have changed, and its operator must review them",
});

/** What the agent reads for a call after its stdio server had gone (21D). A restart is the only way back. */
export const stoppedText = (name: string): string =>
  `Tool "${name}" failed: its tool server has stopped, so nothing was sent to it. It is unavailable until the gate restarts; tell the operator.`;

/** The same for a run on approval. */
export const STOPPED_RUN_TEXT =
  'This call did not run: its tool server had stopped, so nothing was sent to it. The approval is used up. Ask again once the gate has been restarted.';

/**
 * The marked failure for a call that a stdio upstream never got, because it had gone. Made only from the transport's own
 * word: its state asked before the SDK is (`UpstreamStdioTransport.gone`), or its {@link UpstreamGoneError}. A
 * failed write, the SDK's "Not connected" and an exit without an answer are never this: the server may have acted.
 *
 * @since v2.0 (Phase 21)
 */
export function stoppedFailure(name: string): CallToolResult {
  const failure: CallToolResult = { content: [{ type: 'text', text: stoppedText(name) }], isError: true };
  NO_ANSWER.add(failure);
  NOT_SENT.set(failure, 'stopped');
  return failure;
}

/** The words for a call the server answered with an HTTP status. */
export const httpStatusWords = (status: number): string => `the tool server answered HTTP ${status} instead of a result`;

/**
 * The marked failure for a rejection of the HTTP upstream's transport, or undefined for any other error. After the gate's
 * own abort a call that wasn't sent is an ordinary one without an answer: the gate settles it without the transport.
 * Also for a call that got no session to be sent on (`http-sessions.ts`).
 */
export function httpUpstreamFailure(name: string, error: unknown, aborted: boolean): CallToolResult | undefined {
  let reason: NotSentReason | undefined;
  let status: number | undefined;
  try {
    if (error instanceof UpstreamNotSentError) reason = aborted ? undefined : error.reason;
    else if (error instanceof UpstreamUnknownError) status = error.status;
    else return undefined;
  } catch {
    // Not the transport's: a value that can't be read.
    return undefined;
  }
  const what = status === undefined ? 'no answer from the tool server' : httpStatusWords(status);
  const failure = toolFailure(name, { message: reason === undefined ? `${what}; the call may have run.` : `${NOT_SENT_WORDS[reason]}; nothing was sent.` });
  NO_ANSWER.add(failure);
  if (reason !== undefined) NOT_SENT.set(failure, reason);
  if (status !== undefined) HTTP_STATUS.set(failure, status);
  return failure;
}

/** The invalid-result failures made for an answer that had no plain copy. */
const UNCOPIED = new WeakSet<CallToolResult>();

/**
 * True for the invalid-result failure a build-mode backend made for an answer that couldn't be copied (contracts
 * §3.5): the response hook isn't run on the fixed text, and the answer is marked `response_error`. An invalid result
 * the schema itself refuses is not one of these.
 */
export function isUncopied(result: CallToolResult): boolean {
  return UNCOPIED.has(result);
}

function uncopied(name: string): CallToolResult {
  const failure = invalidResult(name);
  UNCOPIED.add(failure);
  return failure;
}

/**
 * A backend's result as it goes back (contracts draft 3.7, A-15): its `_meta` filtered ({@link filterResultMeta}), the
 * same object when nothing is removed. Provenance first: whether it is a failure a backend made itself
 * ({@link isNoAnswer}) is read from the original before it is filtered, since the mark is kept by object identity, and
 * a filtered copy of one keeps the mark, with {@link isNotSent}, {@link httpStatusOf} and {@link isWithheld}. Nothing here marks any other result: a tool's text that looks like a gate
 * failure is still the tool's answer.
 *
 * @since v2.0 (Phase 21)
 */
export function filteredResult(result: CallToolResult): CallToolResult {
  const noAnswer = NO_ANSWER.has(result);
  const reason = NOT_SENT.get(result);
  const status = HTTP_STATUS.get(result);
  const withheld = WITHHELD.has(result);
  const noCopy = UNCOPIED.has(result);
  const filtered = filterResultMeta(result);
  if (noAnswer) NO_ANSWER.add(filtered);
  if (reason !== undefined) NOT_SENT.set(filtered, reason);
  if (status !== undefined) HTTP_STATUS.set(filtered, status);
  if (withheld) WITHHELD.add(filtered);
  if (noCopy) UNCOPIED.add(filtered);
  return filtered;
}

/**
 * The fixed reason for a result that is not a valid tool result (QA O1). It
 * names no value from the result.
 *
 * @since v2.0 (Phase 17)
 */
export const INVALID_RESULT_REASON = 'the tool returned an invalid result';

/** `Tool "<name>" failed: the tool returned an invalid result`, with `isError: true`. */
function invalidResult(name: string): CallToolResult {
  return { content: [{ type: 'text', text: `Tool "${name}" failed: ${INVALID_RESULT_REASON}` }], isError: true };
}

/**
 * The result itself when it is a valid tool result (the SDK's own
 * `isCallToolResult`, the same schema the SDK validates with), so it passes
 * byte for byte; otherwise the fixed invalid-result failure. Without this the
 * SDK answers an invalid result with a `-32602` error carrying its validator
 * output, instead of a tool result.
 */
function checkedResult(name: string, result: unknown): CallToolResult {
  return isCallToolResult(result) ? result : invalidResult(name);
}

/**
 * A build-mode handler's result, when it has a `content` array, as one plain copy that was checked. The schema's parse
 * reads the handler's result, and the copy is the JSON of what that parse gives, not of the handler's own object: that
 * is what the SDK would send. So a class's getters are read at every depth the schema knows, and members it doesn't
 * know inside a content part are left out. It is the copy that goes back, so no getter or `toJSON` of the handler's is
 * read after this.
 *
 * A result the schema refuses is the invalid-result failure. So is one with no valid copy (a cycle, a `BigInt`, a
 * getter or `toJSON` that throws), which the transport couldn't write, so the caller would get no answer; that one
 * is marked ({@link isUncopied}).
 */
function checkedCopy(name: string, result: CallToolResult): CallToolResult {
  const parsed = specTypeSchemas.CallToolResult['~standard'].validate(result);
  if (parsed instanceof Promise || parsed.issues !== undefined) return invalidResult(name);
  const copy: unknown = JSON.parse(JSON.stringify(parsed.value));
  return isCallToolResult(copy) ? copy : uncopied(name);
}

/** {@link checkedCopy}, never throwing: what can't be read at all has no copy. For a result that is not JSON yet. */
function copiedResult(name: string, result: unknown): CallToolResult {
  try {
    return checkedCopy(name, result as CallToolResult);
  } catch {
    // A cycle, a `BigInt`, a getter or `toJSON` that throws.
    return uncopied(name);
  }
}

/** A handler's return value as the result that goes back. Never throws. */
function handlerResult(name: string, value: unknown): CallToolResult {
  try {
    const result = normalizeResult(value);
    // From a string or nothing, normalizeResult builds a single text block: a valid tool result by construction.
    if (typeof value === 'string' || value === null || value === undefined) return result;
    // Any other object than the value itself is one it built from the value's JSON text.
    return result === value ? copiedResult(name, result) : checkedResult(name, result);
  } catch {
    // Reading the value or writing its text threw.
    return uncopied(name);
  }
}

/**
 * True for the SDK's rejection of an invalid tools/call result, in either of
 * its two forms:
 * - the server SDK's: a protocol error with code `-32602` whose message
 *   starts `Invalid tools/call result` (the wrapped server's own SDK refused
 *   to send it). Other `-32602` errors (an unknown tool, invalid arguments)
 *   are the wrapped server's own and keep their message;
 * - the client SDK's: an `SdkError` with code `INVALID_RESULT`, for a result
 *   that reached MCPack's client invalid (a proxy upstream's, 20-RV-5). Its
 *   message is the validator's output, which can quote the result.
 *
 * Either is the upstream's answer, given the fixed reason. Read without
 * trusting the value.
 */
function isInvalidResultRejection(error: unknown): boolean {
  try {
    if (typeof error !== 'object' || error === null) return false;
    if (SdkError.isInstance(error)) return error.code === SdkErrorCode.InvalidResult;
    const { code, message } = error as { code?: unknown; message?: unknown };
    return code === INVALID_PARAMS && typeof message === 'string' && message.startsWith('Invalid tools/call result');
  } catch {
    return false;
  }
}

/**
 * True for a rejection that carries the upstream's own answer (20-FIX-3): a
 * JSON-RPC error response it sent (the SDK's `ProtocolError`), or a result
 * it sent that the client found invalid (`SdkError` `INVALID_RESULT`). The
 * SDK brands its errors with a registered symbol, so `isInstance` knows the
 * client package's copies too. Any other rejection the client made itself:
 * the connection closed or wasn't there, a send failed, its own timeout.
 * Read without trusting the value.
 */
function isUpstreamAnswer(error: unknown): boolean {
  try {
    return ProtocolError.isInstance(error) || (SdkError.isInstance(error) && error.code === SdkErrorCode.InvalidResult);
  } catch {
    return false;
  }
}

/** True for the stdio transport's refusal to write a message, by its class only. Read without trusting the value. */
function isNeverWritten(error: unknown): boolean {
  try {
    return error instanceof UpstreamGoneError;
  } catch {
    return false;
  }
}

// ─── Build backend ──────────────────────────────────────────────────────────────

/**
 * The build-mode backend: a dispatch map from tool name to handler.
 *
 * - A duplicate tool name warns once per duplicate and the last definition
 *   wins, for the handler and for the definition the engine indexes (v1.1.1
 *   warning text). The definitions keep the order of each name's first use.
 * - A tool whose `handler` is not a function is refused at startup.
 * - `toolDefinitions` are the definitions without their handlers, for the
 *   engine's index and the gate's name snapshot.
 *
 * A handler is called with `this` undefined, the arguments copy and the
 * gate's frozen context. Its return value goes through `normalizeResult`,
 * and anything that is then not a valid tool result, or that JSON can't hold,
 * becomes the fixed invalid-result failure (QA O1); a throw of the handler
 * becomes `toolFailure`, marked as no answer ({@link isNoAnswer}) when it
 * threw the gate's own abort reason. A string, `null` or `undefined` becomes a
 * single text block, valid by construction. A result with a `content` array
 * goes back as the plain copy that was checked ({@link checkedCopy}).
 *
 * @since v2.0 (Phase 17)
 */
export function createBuildBackend(tools: readonly BuildToolDefinition[]): {
  backend: ToolBackend;
  toolDefinitions: readonly ToolDefinition[];
} {
  const handlers = new Map<string, Handler>();
  const definitions = new Map<string, ToolDefinition>();
  for (const tool of tools) {
    if (handlers.has(tool.name)) {
      console.warn(`MCPack: duplicate tool name ${jsonForDisplay(tool.name)} in config.tools. Last definition wins.`);
    }
    const { handler, ...definition } = tool;
    if (typeof handler !== 'function') {
      throw new Error(`MCPack: tool ${jsonForDisplay(tool.name)} has no handler function.`);
    }
    handlers.set(tool.name, handler);
    definitions.set(tool.name, definition);
  }

  const backend: ToolBackend = {
    async call(name, args, gateCtx, callerKeys) {
      // The handler's `meta`: a deep, frozen copy of the keys this live call passes on; none on a run (21A-22; draft 3.8).
      const ctx: GateHandlerContext =
        callerKeys === undefined || Object.keys(callerKeys).length === 0
          ? gateCtx
          : Object.freeze({ ...gateCtx, meta: deepFreeze(structuredClone(callerKeys)) });
      const handler = handlers.get(name);
      // The gate only forwards names in its snapshot, which comes from these
      // same definitions; reaching this means the two were wired apart.
      if (handler === undefined) throw new Error(`MCPack: no handler for tool ${jsonForDisplay(name)}.`);
      let value: unknown;
      try {
        // A request that omitted `arguments` (watch mode forwards it so, 21A-17a) still gives a handler `{}`.
        value = await handler(args ?? {}, ctx);
      } catch (error: unknown) {
        const failure = toolFailure(name, error);
        // The handler threw the gate's own abort reason, that very value: it passed MCPack's abort on and gave no
        // answer of its own (20-FIX-2). Any other error is its answer.
        if (ctx.signal.aborted && error === ctx.signal.reason) NO_ANSWER.add(failure);
        return failure;
      }
      // Past here the tool has run: whatever is wrong with its result is an invalid result, never a throw of its own.
      return handlerResult(name, value);
    },
  };
  return { backend, toolDefinitions: Object.freeze([...definitions.values()]) };
}

// ─── Wrap backend ───────────────────────────────────────────────────────────────

/**
 * A server wrap mode can proxy: an SDK 2.x `Server` or `McpServer`. MCPack
 * connects it to its own in-memory transport.
 *
 * @since v2.0 (Phase 17)
 */
export interface WrappableServer {
  connect(transport: Transport): Promise<void>;
}

/** Upper bound on tools/list pages read at setup, so a server that never stops paginating can't hang mcpack(). */
export const MAX_TOOL_LIST_PAGES = 1000;

/** The error when the optional client package is missing. */
export const WRAP_PEER_MISSING =
  'MCPack: wrap mode requires the optional peer dependency @modelcontextprotocol/client. Install it with: npm install @modelcontextprotocol/client';

const WRAP_CLIENT_INFO = { name: 'mcpack-wrap', version: '0.0.0' } as const;

/**
 * The request timeout wrap mode gives each forwarded call: the largest delay
 * `setTimeout` accepts (2^31 − 1 ms, about 24.8 days). MCPack sets no limit
 * of its own; the caller's timeout governs, as in v1.1 and build mode, and
 * the caller's cancellation reaches the wrapped handler through the gate's
 * signal. The SDK client has no "no timeout" option, and without one it
 * would cut every call off at its 60 s default (QA W7-M1).
 *
 * @since v2.0 (Phase 17)
 */
export const WRAP_CALL_TIMEOUT_MS = 2_147_483_647;

/** Freeze `value` and every object inside it. */
function deepFreeze<T extends object>(value: T): T {
  for (const key of Reflect.ownKeys(value)) {
    const child: unknown = (value as Record<PropertyKey, unknown>)[key];
    if (typeof child === 'object' && child !== null) deepFreeze(child);
  }
  return Object.freeze(value);
}

/** A frozen copy of a tool definition. */
function frozenCopy(tool: ToolDefinition): ToolDefinition {
  return deepFreeze(structuredClone(tool));
}

/** The end of the refusal of a tool list whose pages repeat a cursor (stdio and HTTP upstreams). */
export const REPEATED_CURSOR_TEXT = ": tools/list repeats a page cursor, so its list can't be read to the end.";

/** The end of the refusal of a tool list that names one tool with two different definitions. */
export const TWO_DEFINITIONS_TEXT = ': tools/list gives one tool name two different definitions.';

/** The end of the refusal of a stdio upstream that lists one tool twice, the same both times. */
export const LISTED_TWICE_TEXT = ': tools/list gives one tool name twice.';

/** The end of the refusal of a stdio upstream whose tool list goes on past {@link MAX_TOOL_LIST_PAGES} pages. */
export const TOO_MANY_PAGES_TEXT = `: tools/list has more than ${MAX_TOOL_LIST_PAGES.toLocaleString('en-US')} pages.`;

/**
 * A page of a server's `tools/list` that failed, as the gate's start and `mcpack manifest pins` tell the operator: the
 * server, the page and the JSON-RPC error's code. Never the server's words, which can hold anything.
 */
export function toolListPageText(upstream: string, page: number, error: unknown): string {
  const what = ProtocolError.isInstance(error) ? `JSON-RPC error ${Number((error as { code?: unknown }).code)}` : 'no usable answer';
  return `upstream ${JSON.stringify(upstream)}: tools/list page ${page} failed (${what}).`;
}

/**
 * A page of `tools/list` after the first that failed. The message repeats the server's words, which wrap mode shows;
 * `page` and `cause` are for a refusal that doesn't (proxy mode's).
 */
export class ToolListPageError extends Error {
  constructor(
    readonly page: number,
    cause: unknown,
  ) {
    super(`MCPack: tools/list page ${page} failed: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
  }
}

/**
 * Read every page of the wrapped server's tools/list (v1.1.1 rules):
 * - each page with the client's raw `tools/list` request, so the client's
 *   aggregating `listTools()` cache is never filled;
 * - names already seen are skipped on later pages (a server that ignores
 *   the cursor sends the same page again);
 * - stop on a missing, empty or repeated cursor, or after
 *   {@link MAX_TOOL_LIST_PAGES} pages;
 * - a page-1 failure returns `[]` (the caller falls back); a later failure
 *   throws `MCPack: tools/list page N failed: <cause>` with the cause (N1).
 *
 * With `strictFor`, a stdio upstream's ID, the list is read as an HTTP
 * upstream's is: a repeated cursor, a name listed twice or a list past
 * {@link MAX_TOOL_LIST_PAGES} pages refuses the start
 * (`MCPack: upstream "<id>": …`), instead of being dropped without a word.
 */
export async function listAllTools(inner: Client, strictFor?: string): Promise<ToolDefinition[]> {
  const tools: ToolDefinition[] = [];
  const names = new Map<string, ToolDefinition>();
  const seenCursors = new Set<string>();
  const refuse = (text: string): Error => new Error(`MCPack: upstream ${JSON.stringify(strictFor)}${text}`);
  let cursor: string | undefined;
  for (let page = 0; page < MAX_TOOL_LIST_PAGES; page++) {
    let next: unknown;
    let twice: ToolDefinition[] | undefined;
    try {
      const result = await inner.request({ method: 'tools/list', params: cursor === undefined ? {} : { cursor } });
      for (const tool of result.tools) {
        const earlier = names.get(tool.name);
        if (strictFor !== undefined && earlier !== undefined) twice ??= [earlier, tool];
        if (page > 0 && earlier !== undefined) continue;
        names.set(tool.name, tool);
        tools.push(tool);
      }
      next = result.nextCursor;
    } catch (error: unknown) {
      if (page === 0) return [];
      throw new ToolListPageError(page + 1, error);
    }
    // Outside the `try`: a refusal of page 1 must not become an empty list.
    if (twice !== undefined) throw refuse(isDeepStrictEqual(twice[0], twice[1]) ? LISTED_TWICE_TEXT : TWO_DEFINITIONS_TEXT);
    if (typeof next !== 'string' || next === '') break;
    if (seenCursors.has(next)) {
      if (strictFor !== undefined) throw refuse(REPEATED_CURSOR_TEXT);
      break;
    }
    if (strictFor !== undefined && page === MAX_TOOL_LIST_PAGES - 1) throw refuse(TOO_MANY_PAGES_TEXT);
    seenCursors.add(next);
    cursor = next;
  }
  return tools;
}

/**
 * What a client-side backend gives `assemble`: the backend, the frozen tool
 * snapshot, and the server's name and version (wrap and proxy mode). In proxy
 * mode `toolDefinitions` and `backend.call` have the tools' full names,
 * `<id>.<name>`; `listed` has the names the server gave them, which is what a
 * manifest pins and a later list is compared with.
 *
 * @since v2.0 (Phase 18)
 */
export interface ClientBackend {
  backend: ToolBackend;
  toolDefinitions: readonly ToolDefinition[];
  listed: readonly ToolDefinition[];
  serverInfo: { name: string; version: string };
}

/**
 * Load `@modelcontextprotocol/client` (an optional peer) with a dynamic
 * import and return its `Client` class; if the package is missing or has no
 * `Client`, throw `missing` (wrap and proxy mode each name themselves).
 *
 * @since v2.0 (Phase 18)
 */
export async function loadClientClass(importClient: (() => Promise<unknown>) | undefined, missing: string): Promise<typeof Client> {
  const load = importClient ?? ((): Promise<unknown> => import('@modelcontextprotocol/client'));
  let loaded: unknown;
  try {
    loaded = await load();
  } catch {
    throw new Error(missing);
  }
  const ClientClass = (loaded as { Client?: unknown } | null | undefined)?.Client;
  if (typeof ClientClass !== 'function') throw new Error(missing);
  return ClientClass as typeof Client;
}

/**
 * What the server offers besides tools and MCPack doesn't pass on, by its declared capabilities and whether it sent
 * instructions. Fixed words only: nothing the server wrote is repeated.
 */
function unservedOffers(inner: Client): string[] {
  // Optional calls: a client stand-in may lack them.
  const offered = inner.getServerCapabilities?.() ?? {};
  const words: string[] = (['resources', 'prompts', 'completions', 'logging'] as const).filter((key) => offered[key] !== undefined);
  if (inner.getInstructions?.()) words.push('instructions');
  return words;
}

/** `a`, `a and b`, `a, b and c`. */
function joinWords(words: readonly string[]): string {
  return words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`;
}

/**
 * Each of a server's tools by its full name, with the server's own: the only way back from one to the other, so nothing
 * takes a full name apart. The first name that no tool may have refuses the server (`tools[i]` is the i-th tool listed,
 * from 0, over all pages).
 */
function ownNames(upstream: string, listed: readonly ToolDefinition[]): ReadonlyMap<string, string> {
  return new Map(
    listed.map(({ name }, index) => {
      const problem = toolNameProblem(upstream, name);
      if (problem !== undefined) throw new Error(`MCPack: upstream ${JSON.stringify(upstream)}: tools[${index}].name ${problem}.`);
      return [fullToolName(upstream, name), name];
    }),
  );
}

/**
 * The client half that wrap mode and proxy mode (18-18) share: connect
 * `inner` over `transport`, snapshot the server's tools and forward allowed
 * calls through it.
 *
 * 1. Connect. A rejection goes through `opts.connectError` when given (proxy
 *    mode names its upstream), else it is thrown as is.
 * 2. Read the tools page by page and freeze them as the startup snapshot.
 *    `fallbackTools` stand in when page 1 fails or lists nothing (v1.1.1);
 *    with neither, throw `opts.noTools`. `notifications/tools/list_changed`
 *    is ignored: the snapshot never changes, and the gate refuses any name
 *    outside it (D-17-36). With `opts.upstream` (proxy mode) each name is
 *    checked and gets the server's ID in front; a call by that full name
 *    reaches the server under its own, and every text here has the full one.
 * 3. The server's name and version, else `opts.defaultServerInfo`.
 * 4. Forward an allowed call as `callTool({ name, arguments, _meta })` with a
 *    structured clone of the arguments, no auth info and no token (D-17-19);
 *    the inner client carries no authorization. The `_meta` is built fresh
 *    ({@link outgoingMeta}; contracts draft 3.1): the caller's keys the gate
 *    let through (`callerKeys`), then MCPack's own last: the context's
 *    `idempotencyKey`, on an operation MCPack named, as
 *    {@link IDEMPOTENCY_META_KEY}, and on a run on approval its
 *    `executionId` as {@link EXECUTION_META_KEY} (ADR-003 §5.4). A call with
 *    neither has no `_meta`.
 *    The request carries the gate's abort signal, so a caller's cancellation
 *    reaches the server's handler, and {@link WRAP_CALL_TIMEOUT_MS}, so
 *    MCPack adds no timeout of its own (QA W7-M1).
 *    A valid result is returned unchanged (`isError` and `structuredContent`
 *    included). An invalid one, whether the server's SDK refused it or the
 *    client returned it, becomes the fixed invalid-result failure (QA O1);
 *    any other rejection becomes `Tool "<name>" failed: <message>`. That
 *    failure is marked as no answer ({@link isNoAnswer}) unless the rejection
 *    carries the upstream's own answer, a JSON-RPC error or a result it sent
 *    that isn't valid, and the gate's signal hadn't aborted. An HTTP
 *    upstream's failure has MCPack's own words, and is also marked with why
 *    it wasn't sent ({@link isNotSent}) or its status ({@link httpStatusOf}).
 *    So has a call that MCPack's stdio transport refused to write
 *    ({@link stoppedFailure}).
 *    An answer its transport withheld becomes the fixed text, marked
 *    {@link isWithheld}.
 *
 * A server that offers more than tools (resources, prompts, completions, logging, instructions) is named once on
 * stderr, after setup, if it has a `subject`: MCPack serves only the tools.
 *
 * Any failure during setup closes `inner` (and so its transport). The
 * backend's `close` closes `inner`.
 *
 * @since v2.0 (Phase 18)
 */
export async function connectClientBackend(
  inner: Client,
  transport: Transport,
  opts: {
    /** Proxy mode: the server's ID, which its tools' names carry in front. */
    readonly upstream?: string;
    readonly fallbackTools?: readonly ToolDefinition[] | undefined;
    /**
     * What the startup line calls the server: `the wrapped server`, or `upstream "<id>"`. None, and no line, for a later
     * session of an HTTP upstream: the line is for startup only.
     */
    readonly subject?: string;
    readonly noTools: string;
    readonly defaultServerInfo: { readonly name: string; readonly version: string };
    readonly connectError?: (error: unknown) => Error;
    /**
     * How the tools are read; default {@link listAllTools}. Proxy mode reads them strictly: a stdio upstream's with its
     * ID, an HTTP upstream's by its own reader (21B contracts 2.7).
     */
    readonly listTools?: (inner: Client) => Promise<ToolDefinition[]>;
    /** The operator log for the line about what the server also offers; default `console.error`. */
    readonly log?: (line: string) => void;
    /** Wrap mode: results arrive as the server's own objects, not as JSON read off a wire. */
    readonly byReference?: boolean;
  },
): Promise<ClientBackend> {
  try {
    try {
      await inner.connect(transport);
    } catch (error: unknown) {
      throw opts.connectError === undefined ? error : opts.connectError(error);
    }
    // The snapshot never changes; a list_changed notification does nothing.
    inner.setNotificationHandler('notifications/tools/list_changed', () => undefined);

    const read = await (opts.listTools ?? listAllTools)(inner);
    const tools = read.length > 0 ? read : [...(opts.fallbackTools ?? [])];
    if (tools.length === 0) throw new Error(opts.noTools);
    const listed = Object.freeze(tools.map(frozenCopy));
    const { upstream } = opts;
    const own = upstream === undefined ? undefined : ownNames(upstream, listed);
    const toolDefinitions =
      upstream === undefined ? listed : Object.freeze(listed.map((tool) => Object.freeze({ ...tool, name: fullToolName(upstream, tool.name) })));

    const version = inner.getServerVersion();
    const serverInfo =
      typeof version?.name === 'string' && typeof version.version === 'string' && version.name !== '' && version.version !== ''
        ? { name: version.name, version: version.version }
        : { name: opts.defaultServerInfo.name, version: opts.defaultServerInfo.version };

    const backend: ToolBackend = {
      async call(name, args, ctx, callerKeys) {
        const ownName = own === undefined ? name : own.get(name);
        // The gate only forwards names of its snapshot, which comes from this same list.
        if (ownName === undefined) throw new Error(`MCPack: no tool ${jsonForDisplay(name)} on this upstream.`);
        let result: unknown;
        try {
          const meta = outgoingMeta(callerKeys, ctx);
          result = await inner.callTool(
            {
              name: ownName,
              ...(args === undefined ? {} : { arguments: structuredClone(args) }),
              ...(meta === undefined ? {} : { _meta: meta }),
            },
            {
              signal: ctx.signal,
              timeout: WRAP_CALL_TIMEOUT_MS,
              // The relay (21A-22; draft 3.4): the SDK sends its own token for the request, never the caller's, and
              // only the numbers go on; the notification's `message` is not relayed in 2.0.
              ...(ctx.reportProgress === undefined ? {} : { onprogress: relayProgress(ctx.reportProgress) }),
            },
          );
        } catch (error: unknown) {
          const withheld = withheldBy(error);
          if (withheld !== undefined) {
            const text: CallToolResult = { content: [{ type: 'text', text: WITHHELD_TEXT }], ...(withheld.isError ? { isError: true } : {}) };
            WITHHELD.add(text);
            return text;
          }
          if (isInvalidResultRejection(error)) return invalidResult(name);
          if (isNeverWritten(error) && !ctx.signal.aborted) return stoppedFailure(name);
          const unanswered = httpUpstreamFailure(name, error, ctx.signal.aborted);
          if (unanswered !== undefined) return unanswered;
          const failure = toolFailure(name, error);
          // A failure the client made itself is no answer from the tool: the gate aborted the call (its handler timeout,
          // or the caller's cancellation; 20-FIX-2), or the connection was lost, wasn't there or failed to send
          // (20-FIX-3). The upstream's own error answer is its answer.
          if (ctx.signal.aborted || !isUpstreamAnswer(error)) NO_ANSWER.add(failure);
          return failure;
        }
        return opts.byReference === true ? copiedResult(name, result) : checkedResult(name, result);
      },
      close: () => inner.close(),
    };
    const unserved = opts.subject === undefined ? [] : unservedOffers(inner);
    if (unserved.length > 0) {
      (opts.log ?? ((line: string) => console.error(line)))(`MCPack: ${opts.subject} also offers ${joinWords(unserved)}; MCPack serves only its tools.`);
    }
    return { backend, toolDefinitions, listed, serverInfo };
  } catch (error: unknown) {
    await inner.close().catch(() => undefined);
    throw error;
  }
}

/** Wrap mode's refusal when the wrapped server lists no tools and there is no fallback (v1.1.1 text). */
const WRAP_NO_TOOLS = 'MCPack: no tools found on server. Ensure tools are registered before calling mcpack()';

/**
 * The wrap-mode backend: an in-process proxy to the user's server (D-17-06).
 *
 * 1. Load `@modelcontextprotocol/client` (an optional peer) with a dynamic
 *    import; if it is missing, throw {@link WRAP_PEER_MISSING}.
 * 2. Connect `server` to one end of an in-memory transport pair and an
 *    inner SDK client to the other.
 * 3. The rest is {@link connectClientBackend}, shared with proxy mode: the
 *    paged tools snapshot (`fallbackTools` stand in when page 1 fails or
 *    lists nothing; with neither, throw "no tools found"), the server's name
 *    and version (default `mcpack-wrap` `0.0.0`), and forwarding with the
 *    caller's `_meta` keys the gate let through and MCPack's own last, no
 *    timeout of MCPack's own and checked results.
 *
 * Any failure during setup closes the inner client, which disconnects the
 * user's server again.
 *
 * @since v2.0 (Phase 17)
 */
export async function createWrapBackend(
  server: WrappableServer,
  opts: { fallbackTools?: readonly ToolDefinition[]; importClient?: () => Promise<unknown> } = {},
): Promise<ClientBackend> {
  const ClientClass = await loadClientClass(opts.importClient, WRAP_PEER_MISSING);
  const [toUser, toGate] = InMemoryTransport.createLinkedPair();
  await server.connect(toUser);
  const inner = new ClientClass({ ...WRAP_CLIENT_INFO });
  return connectClientBackend(inner, toGate, {
    fallbackTools: opts.fallbackTools,
    subject: 'the wrapped server',
    noTools: WRAP_NO_TOOLS,
    defaultServerInfo: WRAP_CLIENT_INFO,
    byReference: true,
  });
}
