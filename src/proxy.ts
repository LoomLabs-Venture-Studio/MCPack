import { connectClientBackend, loadClientClass, ownKeysOnce, readOnce } from './backend.js';
import type { ClientBackend } from './backend.js';
import { describeValue } from './roles.js';
import { PROXY_CONFIG_KEYS, assemble, checkAtStartup, servingSurface, snapshotForStartup, startAssembled } from './serve.js';
import type { AssembleInternals } from './serve.js';
import { UpstreamStartError, UpstreamStdioTransport } from './transport/upstream-stdio.js';
import type { UpstreamStdioOptions } from './transport/upstream-stdio.js';
import type { MCPackProxyConfig, MCPackServer } from './types.js';

// ─── Constants ─────────────────────────────────────────────────────────────────

/**
 * The error when the optional client package is missing.
 *
 * @since v2.0 (Phase 18)
 */
export const PROXY_PEER_MISSING =
  'MCPack: proxy mode requires the optional peer dependency @modelcontextprotocol/client. Install it with: npm install @modelcontextprotocol/client';

/**
 * The refusal of an HTTP upstream (D-18-09): stdio upstreams only in this
 * release.
 *
 * @since v2.0 (Phase 18)
 */
export const HTTP_UPSTREAM_REFUSED = 'MCPack: HTTP upstreams arrive in a later release; use a stdio upstream.';

/**
 * The name and version the proxy's client sends to the upstream, and the
 * server info when the upstream gives none. Sent only, never read back: the
 * IE-2 guard allows this one name in this file (test/guards.test.ts).
 */
const PROXY_CLIENT_INFO = { name: 'mcpack-proxy', version: '0.0.0' } as const;

/** The keys an upstream entry accepts. */
const UPSTREAM_KEYS: readonly string[] = ['id', 'transport', 'command', 'args', 'env', 'cwd'];

/** An upstream ID: a lowercase letter, then up to 63 lowercase letters, digits, `-` or `_`. */
const UPSTREAM_ID = /^[a-z][a-z0-9_-]{0,63}$/;

/** A variable name the upstream may be given (D-18-30). */
const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;

const NUL = '\u0000';

// ─── The upstream entry ────────────────────────────────────────────────────────

/**
 * One validated upstream: a frozen copy of `config.upstreams[0]`.
 *
 * @since v2.0 (Phase 18)
 */
export interface ProxyUpstream {
  readonly id: string;
  readonly command: string;
  readonly args: readonly string[];
  /** Variable names to copy from MCPack's environment, each once. */
  readonly env: readonly string[];
  readonly cwd?: string;
}

/** A value's kind for a refusal, never the value itself: arguments and names may carry secrets. */
function kindOf(value: unknown): string {
  if (value === null || value === undefined) return String(value);
  if (Array.isArray(value)) return 'an array';
  return typeof value === 'object' ? 'an object' : `a ${typeof value}`;
}

/** `list[index]` when it is an own element, read once; a hole is `undefined`. */
function ownElement(list: readonly unknown[], index: number, label: string): unknown {
  let own: boolean;
  try {
    own = Object.hasOwn(list, index);
  } catch (error: unknown) {
    throw new Error(`MCPack: ${label} could not be read.`, { cause: error });
  }
  return own ? readOnce(list, index, label) : undefined;
}

/** An optional list of strings, each read once and checked by `valid`; a refusal names the slot, never its value. */
function stringList(value: unknown, label: string, what: string, valid: (item: string) => boolean, rule: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error(`MCPack: ${label} must be an array of ${what}, but it is ${kindOf(value)}.`);
  const length = readOnce(value, 'length', `${label}.length`) as number;
  const items: string[] = [];
  for (let index = 0; index < length; index++) {
    const at = `${label}[${index}]`;
    const item = ownElement(value, index, at);
    if (typeof item !== 'string' || !valid(item)) throw new Error(`MCPack: ${at} ${rule}`);
    items.push(item);
  }
  return items;
}

/**
 * Validate `config.upstreams` (D-18-09, D-18-30) and return a frozen copy of
 * its one entry. Each key is read once. Refused, with `MCPack: …`:
 * - a missing or non-array `upstreams`;
 * - any number of entries but one: several upstreams arrive in v2.x;
 * - an entry that is not an object;
 * - `transport: 'http'`, with {@link HTTP_UPSTREAM_REFUSED}, before anything
 *   else about the entry; any other transport but `'stdio'`;
 * - an unknown key;
 * - an `id` that is not a lowercase letter followed by up to 63 lowercase
 *   letters, digits, `-` or `_`;
 * - an empty `command`, or one with a NUL character;
 * - `args` that are not strings without NUL characters;
 * - `env` names that don't match `[A-Z_][A-Z0-9_]*` (duplicates are kept once);
 * - an empty `cwd`, or one with a NUL character.
 *
 * No refusal repeats a command, an argument, an `env` entry or a directory:
 * they may carry secrets (an `env` entry written as `NAME=value`).
 *
 * @since v2.0 (Phase 18)
 */
export function readUpstreams(value: unknown): ProxyUpstream {
  if (value === undefined) {
    throw new Error("MCPack: proxy mode needs config.upstreams, holding exactly one upstream: [{ id, transport: 'stdio', command }].");
  }
  if (!Array.isArray(value)) {
    throw new Error(`MCPack: config.upstreams must be an array holding exactly one upstream, but it is ${kindOf(value)}.`);
  }
  const length = readOnce(value, 'length', 'config.upstreams.length') as number;
  if (length !== 1) {
    throw new Error(
      `MCPack: config.upstreams must hold exactly one upstream, but it ${length === 0 ? 'is empty' : `holds ${length}`}; ` +
        'several upstreams arrive in v2.x.',
    );
  }
  const label = 'config.upstreams[0]';
  const entry = ownElement(value, 0, label);
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
    throw new Error(`MCPack: ${label} must be an upstream object, but it is ${kindOf(entry)}.`);
  }
  const copy = Object.create(null) as Record<string, unknown>;
  for (const key of ownKeysOnce(entry, label)) copy[key] = readOnce(entry, key, `${label}[${JSON.stringify(key)}]`);

  // The transport first: an HTTP upstream gets its own answer, whatever else its entry holds.
  const transport = copy.transport;
  if (transport === 'http') throw new Error(HTTP_UPSTREAM_REFUSED);
  if (transport !== 'stdio') throw new Error(`MCPack: ${label}.transport must be 'stdio', but it is ${describeValue(transport)}.`);
  for (const key of Object.keys(copy)) {
    if (!UPSTREAM_KEYS.includes(key)) {
      throw new Error(
        `MCPack: ${label} has the unknown key ${JSON.stringify(key)}; it accepts ` +
          `${UPSTREAM_KEYS.map((name) => JSON.stringify(name)).join(', ')}.`,
      );
    }
  }
  const { id, command, cwd } = copy;
  if (typeof id !== 'string' || !UPSTREAM_ID.test(id)) {
    throw new Error(`MCPack: ${label}.id must be a lowercase letter followed by up to 63 lowercase letters, digits, "-" or "_".`);
  }
  if (typeof command !== 'string' || command === '' || command.includes(NUL)) {
    throw new Error(`MCPack: ${label}.command must be a non-empty string without NUL characters.`);
  }
  const args = stringList(copy.args, `${label}.args`, 'strings', (arg) => !arg.includes(NUL), 'must be a string without NUL characters.');
  const env = stringList(
    copy.env,
    `${label}.env`,
    'variable names',
    (name) => ENV_NAME.test(name),
    "is not a variable name: names match [A-Z_][A-Z0-9_]*. List the names of variables to copy from MCPack's environment, never their values.",
  );
  if (cwd !== undefined && (typeof cwd !== 'string' || cwd === '' || cwd.includes(NUL))) {
    throw new Error(`MCPack: ${label}.cwd must be a non-empty string without NUL characters when given.`);
  }
  return Object.freeze({
    id,
    command,
    args: Object.freeze(args),
    env: Object.freeze([...new Set(env)]),
    ...(cwd === undefined ? {} : { cwd: cwd as string }),
  });
}

/**
 * The upstream's whole environment (D-18-30, board decision): `PATH`, then
 * each listed name, copied from `parent`. A name that `parent` doesn't set is
 * skipped, and so is `PATH` when it isn't set. Nothing else is inherited.
 *
 * @since v2.0 (Phase 18)
 */
export function upstreamEnv(
  names: readonly string[],
  parent: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of ['PATH', ...names]) {
    const value = parent[name];
    if (typeof value === 'string') env[name] = value;
  }
  return env;
}

// ─── The proxy backend ─────────────────────────────────────────────────────────

/** A connect failure, naming the upstream and nothing it was started with. */
function connectFailure(id: string, error: unknown): Error {
  if (error instanceof UpstreamStartError) {
    return new Error(`MCPack: upstream ${JSON.stringify(id)} could not be started${error.code === undefined ? '' : ` (${error.code})`}.`);
  }
  return new Error(
    `MCPack: upstream ${JSON.stringify(id)} did not complete the MCP initialize handshake: it exited, closed its output or refused.`,
  );
}

/**
 * What {@link createProxyBackend} gives `assemble`, plus the upstream's ID
 * (evidence) and its transport.
 *
 * @since v2.0 (Phase 18)
 */
export interface ProxyBackend extends ClientBackend {
  readonly upstream: { readonly id: string };
  /**
   * @internal The environment the child was started with, as {@link upstreamEnv} built it (`PATH` first, name to
   * value). It reaches only the fingerprint's route, which is hashed keyed (draft §1.7), and is dropped after.
   */
  readonly forwardedEnv: Readonly<Record<string, string>>;
  /** @internal The child's transport, for tests (its `pid`). */
  readonly transport: UpstreamStdioTransport;
}

/**
 * The proxy-mode backend: start `upstream` with MCPack's own stdio transport
 * and its D-18-30 environment, connect an SDK `Client` to it (the plain 2025
 * `initialize`, the client's default), and share wrap mode's client half
 * ({@link connectClientBackend}): the paged tools snapshot, only MCPack's
 * own `_meta`, no timeout of MCPack's own and checked results.
 *
 * Refused, with the child stopped (`close` resolves once it has exited):
 * - `@modelcontextprotocol/client` missing ({@link PROXY_PEER_MISSING}),
 *   before anything is started;
 * - a child that can't be started: `upstream "<id>" could not be started
 *   (<code>)`;
 * - a child that exits, closes its output or answers with an error before
 *   the handshake completes;
 * - no tools: `no tools found on upstream "<id>"`.
 *
 * The backend's `close` closes the client and stops the child. A child that
 * exits later is not restarted: the calls in flight and every later call fail
 * as `Tool "<name>" failed: …`.
 *
 * @since v2.0 (Phase 18)
 */
export async function createProxyBackend(
  upstream: ProxyUpstream,
  opts: {
    readonly importClient?: () => Promise<unknown>;
    /** Tests: the transport's message limit and grace periods. */
    readonly transport?: Pick<UpstreamStdioOptions, 'maxMessageBytes' | 'closeGraceMs' | 'termGraceMs'>;
  } = {},
): Promise<ProxyBackend> {
  const ClientClass = await loadClientClass(opts.importClient, PROXY_PEER_MISSING);
  const forwardedEnv = upstreamEnv(upstream.env);
  const transport = new UpstreamStdioTransport({
    command: upstream.command,
    args: upstream.args,
    env: forwardedEnv,
    ...(upstream.cwd === undefined ? {} : { cwd: upstream.cwd }),
    ...opts.transport,
  });
  const inner = new ClientClass({ ...PROXY_CLIENT_INFO });
  let built: ClientBackend;
  try {
    built = await connectClientBackend(inner, transport, {
      noTools: `MCPack: no tools found on upstream ${JSON.stringify(upstream.id)}.`,
      defaultServerInfo: PROXY_CLIENT_INFO,
      connectError: (error) => connectFailure(upstream.id, error),
    });
  } catch (error: unknown) {
    // The client is closed; stop the child too, whatever state the client left it in.
    await transport.close();
    throw error;
  }
  const close = async (): Promise<void> => {
    try {
      await built.backend.close?.();
    } catch {
      // The child is stopped below either way.
    }
    await transport.close();
  };
  return Object.freeze({
    backend: Object.freeze({ call: built.backend.call, close }),
    toolDefinitions: built.toolDefinitions,
    serverInfo: built.serverInfo,
    upstream: Object.freeze({ id: upstream.id }),
    forwardedEnv: Object.freeze({ ...forwardedEnv }),
    transport,
  });
}

// ─── Entry Point ────────────────────────────────────────────────────────────────

/**
 * Put MCPack in front of one MCP server that it starts itself: proxy mode
 * (D-18-09; ADR-002 §2). Async, like `createMCPackServer` (D-18-28).
 *
 * `config` is the shared configuration (roles, identity, rulebook, keys…)
 * plus `upstreams`, holding exactly one stdio upstream:
 *
 * ```ts
 * const proxy = await createMCPackProxy({
 *   roles: { agent: ['create_issue'] },
 *   defaultRole: 'agent',
 *   upstreams: [{ id: 'tracker', transport: 'stdio', command: 'node', args: ['server.js'], env: ['TRACKER_TOKEN'] }],
 * });
 * await proxy.serveStdio();
 * ```
 *
 * 1. The configuration's own keys are read once, and the top-level keys and
 *    the upstream entry are checked before anything is started: an unknown
 *    key (`name`, `version` and `tools` included: they come from the
 *    upstream), any number of upstreams but one ("several upstreams arrive
 *    in v2.x"), an HTTP upstream, or a bad entry is refused with `MCPack: …`.
 * 2. The upstream is started without a shell, with `PATH` plus only the
 *    variables named in its `env` (D-18-30), its stderr inherited. MCPack
 *    connects to it with the SDK `Client`, reads its tools page by page and
 *    freezes them, as wrap mode does with a wrapped server.
 * 3. The configuration is validated against those tools exactly as in build
 *    and wrap mode (roles, rulebook, identity, reserved and duplicate tool
 *    names, and no tool schema declaring `plan_handle` or `hold_id`), and
 *    the deployment keys are loaded.
 *
 * Any refusal after the upstream started stops it before the promise
 * rejects. `handle.destroy()` stops it too: its stdin is closed, then
 * `SIGTERM` after 2 s, then `SIGKILL` after 2 s more.
 *
 * Calls reach the upstream with the gate's copy of the arguments (the
 * canonical form for a tool with a rulebook entry) and nothing of the
 * caller: no token, no `_meta` but MCPack's own idempotency key and
 * execution ID. Evidence records about the upstream's tools carry its `id`
 * as `upstream`. An upstream that exits after startup is not restarted:
 * every call then fails as `Tool "<name>" failed: …`.
 *
 * @param config - The shared settings plus `upstreams: [{ id, transport: 'stdio', command, args?, env?, cwd? }]`
 * @returns `{ handle, serveStdio, createHttpListener, createApproverListener }`
 * @since v2.0 (Phase 18)
 */
export async function createMCPackProxy(config: MCPackProxyConfig): Promise<MCPackServer> {
  return startProxy(config);
}

/**
 * Proxy mode with MCPack's own seams (`internal`: test stores and I/O, and the check's seam). The public entry point
 * is {@link createMCPackProxy}, which gives none. Not exported from the package.
 *
 * The startup order (draft §1.5): the configuration's deep snapshot and its unknown-key check; the upstream entry's
 * shape; the separate-OS-user check; and only then the upstream starts. A refusal at any step before the start starts
 * nothing; one after it stops the upstream.
 *
 * @internal
 * @since v2.0 (Phase 21)
 */
export async function startProxy(config: MCPackProxyConfig, internal: AssembleInternals = {}): Promise<MCPackServer> {
  const snapshot = snapshotForStartup(config, PROXY_CONFIG_KEYS);
  const upstream = readUpstreams((snapshot as { readonly upstreams?: unknown }).upstreams);
  // Before anything starts or any credential is read: the upstream runs as the gate's user, with its credentials.
  checkAtStartup(snapshot, internal);
  const proxied = await createProxyBackend(upstream);
  try {
    const assembled = assemble(snapshot, {
      ...internal,
      backend: proxied.backend,
      toolDefinitions: proxied.toolDefinitions,
      serverInfo: proxied.serverInfo,
      configKeys: PROXY_CONFIG_KEYS,
      // The validated entry: its ID names evidence and the manifest's pins; its route is in the fingerprint (19-06).
      upstream: { ...upstream, forwardedEnv: proxied.forwardedEnv },
    });
    return servingSurface(await startAssembled(assembled));
  } catch (error: unknown) {
    await proxied.backend.close?.();
    throw error;
  }
}
