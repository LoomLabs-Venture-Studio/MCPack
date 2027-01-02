import { connectClientBackend, createBuildBackend, listAllTools, loadClientClass, ownKeysOnce, readOnce, stoppedFailure } from './backend.js';
import type { ClientBackend, ToolBackend } from './backend-types.js';
import { readConfiguredTools } from './build.js';
import { hasLoneSurrogate } from './canonical.js';
import { escapeForDisplay } from './display.js';
import { has, isPlain, kindOf, readHttpUpstream, readHttpUpstreamFiles, readUpstreamId, secretValue } from './http-upstream.js';
import type { HttpUpstream, HttpUpstreamFiles } from './http-upstream.js';
import { createHttpBackend } from './http-backend.js';
import { remoteServerLine } from './http-login.js';
import { modeOf, stdioServers } from './enforce/config.js';
import { launchSensitive } from './enforce/names.js';
import { stdioServerLine } from './enforce/report.js';
import { assertNoReservedArguments, assertNoReservedToolNames } from './gate.js';
import { checkedFileReason, readCheckedSecret } from './keys/file-provider.js';
import type { SecretFileInput } from './manifest/fingerprint.js';
import { PROXY_CONFIG_KEYS, assemble, checkAtStartup, readSecretsAtStartup, servingSurface, snapshotForStartup, startAssembled } from './serve.js';
import type { AssembleInternals } from './serve.js';
import { backendOf, readSources, startSources } from './sources.js';
import type { RunningSource, Source } from './sources.js';
import { StdioMonitor } from './stdio-monitor.js';
import { UpstreamStartError, UpstreamStdioTransport } from './transport/upstream-stdio.js';
import type { UpstreamStdioOptions } from './transport/upstream-stdio.js';
import type { MCPackConfig, MCPackProxyConfig, MCPackServer } from './types.js';
import { assertOwnToolNames } from './upstream-names.js';

// ─── Constants ─────────────────────────────────────────────────────────────────

/**
 * The error when the optional client package is missing.
 *
 * @since v2.0 (Phase 18)
 */
export const PROXY_PEER_MISSING =
  'MCPack: proxy mode requires the optional peer dependency @modelcontextprotocol/client. Install it with: npm install @modelcontextprotocol/client';

/**
 * The name and version the proxy's client sends to the upstream, and the
 * server info when the upstream gives none. Sent only, never read back: the
 * IE-2 guard allows this one name in this file (test/guards.test.ts).
 */
const PROXY_CLIENT_INFO = { name: 'mcpack-proxy', version: '0.0.0' } as const;

/** The keys an upstream entry accepts. */
const UPSTREAM_KEYS: readonly string[] = ['id', 'transport', 'command', 'args', 'env', 'cwd', 'secretFiles'];

/** A variable name the upstream may be given (D-18-30). */
const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;

/** Shaped like a variable name in any case: a `secretFiles` key judged against the launch-sensitive list first. */
const ANY_CASE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * At most this many `secretFiles` per upstream (draft §1.3).
 *
 * @since v2.0 (Phase 21)
 */
export const SECRET_FILES_MAX = 16;

/**
 * The largest secret file, in bytes, before its one trailing line break is removed (draft §1.3).
 *
 * @since v2.0 (Phase 21)
 */
export const SECRET_FILE_MAX_BYTES = 4_096;

/** The longest `secretFiles` path, in UTF-8 bytes (the bound of every path in draft §1.2). */
const SECRET_PATH_MAX_BYTES = 4_096;

const NUL = '\u0000';

/** The most tool servers behind one gate (21D). */
const SERVERS_MAX = 64;

/** What `config.upstreams` must hold. */
const WANTED = `1 to ${SERVERS_MAX} upstreams`;

/** The end of a refusal of a proxy without a tool server. */
const USE_BUILD_MODE = 'For your own tools alone, use createMCPackServer.';

const entryLabel = (index: number): string => `config.upstreams[${index}]`;

// ─── The upstream entry ────────────────────────────────────────────────────────

/**
 * One validated upstream: a frozen copy of its entry in `config.upstreams`.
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
  /**
   * The variables whose values MCPack reads from files (21A-13a; draft §1.3), in the order given: each name and the
   * absolute path of its file. Never the value.
   */
  readonly secretFiles: readonly SecretFileEntry[];
}

/**
 * One `secretFiles` entry: the variable's name and its file's absolute path.
 *
 * @since v2.0 (Phase 21)
 */
export interface SecretFileEntry {
  readonly name: string;
  readonly path: string;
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
 * `secretFiles` of an upstream (21A-13a; draft §1.3), every name judged before any file is read: an object of at most
 * {@link SECRET_FILES_MAX} names; a name on the launch-sensitive list (`PATH` and `HOME` among them) is refused first,
 * with the draft's text, in every mode; then a name must match `env`'s rule and not be in `env` too; each path absolute,
 * at most 4,096 bytes, without NUL or a lone surrogate. A refusal never repeats a key that isn't a variable name, nor a
 * value that isn't an absolute path: either may be a credential written in the wrong place. POSIX only, as the key
 * file is: on Windows a file's mode and owner don't say who can read it.
 */
function readSecretFileNames(value: unknown, id: string, env: readonly string[], label: string): readonly SecretFileEntry[] {
  if (value === undefined) return Object.freeze([]);
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`MCPack: ${label} must be an object of variable names to absolute paths, but it is ${kindOf(value)}.`);
  }
  const names = ownKeysOnce(value, label);
  if (names.length > SECRET_FILES_MAX) {
    throw new Error(`MCPack: ${label} must name at most ${SECRET_FILES_MAX} variables, but it names ${names.length}.`);
  }
  // A `Map` or class instance keeps what it holds out of its own keys: it would count as not given, and a credential
  // would be dropped without a word (as for `secretHeaders`).
  if (!isPlain(value, label)) {
    throw new Error(`MCPack: ${label} must be an object of variable names to absolute paths, but it is a class instance.`);
  }
  const upstream = `upstream ${JSON.stringify(id)}`;
  const entries: SecretFileEntry[] = [];
  for (const name of names) {
    if (ANY_CASE_NAME.test(name) && launchSensitive(name, 'secretFiles')) {
      throw new Error(`MCPack: ${upstream}: secretFiles can't set ${name}, a launch-sensitive variable; see docs/enforce-mode.md.`);
    }
    if (!ENV_NAME.test(name)) {
      throw new Error(
        `MCPack: ${label} has a key that is not a variable name: names match [A-Z_][A-Z0-9_]*. Name the variable; MCPack reads its value from the file.`,
      );
    }
    if (env.includes(name)) throw new Error(`MCPack: ${upstream}: secretFiles and env both name ${name}; give the variable one source.`);
    const path = readOnce(value, name, `${label}.${name}`);
    if (
      typeof path !== 'string' ||
      !path.startsWith('/') ||
      path.includes(NUL) ||
      hasLoneSurrogate(path) ||
      Buffer.byteLength(path, 'utf8') > SECRET_PATH_MAX_BYTES
    ) {
      throw new Error(`MCPack: ${label}.${name} must be an absolute path of at most 4,096 bytes, without NUL or a lone surrogate.`);
    }
    entries.push(Object.freeze({ name, path }));
  }
  if (entries.length > 0 && process.platform === 'win32') {
    throw new Error(`MCPack: ${upstream}: secretFiles is POSIX only; on Windows a file's mode and owner don't say who can read it.`);
  }
  return Object.freeze(entries);
}

/** How many entries `config.upstreams` holds: 1 to {@link SERVERS_MAX}. */
function countUpstreams(value: unknown): number {
  if (value === undefined) {
    throw new Error(`MCPack: proxy mode needs config.upstreams, holding ${WANTED}: [{ id, transport: 'stdio', command }]. ${USE_BUILD_MODE}`);
  }
  if (!Array.isArray(value)) {
    throw new Error(`MCPack: config.upstreams must be an array holding ${WANTED}, but it is ${kindOf(value)}.`);
  }
  const length = readOnce(value, 'length', 'config.upstreams.length') as number;
  if (length < 1) throw new Error(`MCPack: config.upstreams must hold ${WANTED}, but it is empty. ${USE_BUILD_MODE}`);
  if (length > SERVERS_MAX) throw new Error(`MCPack: config.upstreams must hold ${WANTED}, but it holds ${length}.`);
  return length;
}

/**
 * The tool servers of `config.upstreams`, in its order, each ID once. No refusal has a getter's own error: only a failed
 * read has a cause, and under the entry its label and that error may hold a credential (21B contracts §1.2).
 *
 * @since v2.0 (Phase 21)
 */
function readToolServers(value: unknown): readonly (ProxyUpstream | HttpUpstream)[] {
  let at = entryLabel(0);
  try {
    const labels = new Map<string, string>();
    return Array.from({ length: countUpstreams(value) }, (_, index) => {
      at = entryLabel(index);
      const upstream = readEntry(value as unknown[], index);
      const earlier = labels.get(upstream.id);
      if (earlier !== undefined) {
        throw new Error(`MCPack: ${at}.id is ${JSON.stringify(upstream.id)}, which ${earlier} has already: each tool server needs an ID of its own.`);
      }
      labels.set(upstream.id, at);
      return upstream;
    });
  } catch (error: unknown) {
    if (error instanceof Error && Object.hasOwn(error, 'cause')) throw new Error(`MCPack: ${at} could not be read.`);
    throw error;
  }
}

/**
 * The first entry of `config.upstreams` by itself, for MCPack's own tests of one tool server: {@link readEntry}.
 *
 * @since v2.0 (Phase 18)
 */
export function readUpstreams(value: unknown): ProxyUpstream | HttpUpstream {
  countUpstreams(value);
  return readEntry(value as unknown[], 0);
}

/**
 * Validate one entry of `config.upstreams` (D-18-09, D-18-30) and return a frozen copy of it. Each key is read once.
 * Refused, with `MCPack: …` and the entry's place in the list:
 * - an entry that is not an object;
 * - a `transport` other than `'stdio'` or `'http'`. An `'http'` entry is judged
 *   by `readHttpUpstream`, and what follows is for a stdio one;
 * - an unknown key;
 * - an `id` that is not a lowercase letter followed by up to 63 lowercase
 *   letters, digits, `-` or `_`;
 * - an empty `command`, or one with a NUL character;
 * - `args` that are not strings without NUL characters;
 * - `env` names that don't match `[A-Z_][A-Z0-9_]*` (duplicates are kept once);
 * - an empty `cwd`, or one with a NUL character;
 * - `secretFiles` (21A-13a) that aren't a plain object (a `Map` or class
 *   instance is refused) of at most 16 variable names, none launch-sensitive or also in `env`, to absolute paths.
 *
 * No refusal repeats a command, an argument, an `env` entry or a directory:
 * they may carry secrets (an `env` entry written as `NAME=value`).
 */
function readEntry(list: readonly unknown[], index: number): ProxyUpstream | HttpUpstream {
  const label = entryLabel(index);
  const entry = ownElement(list, index, label);
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
    throw new Error(`MCPack: ${label} must be an upstream object, but it is ${kindOf(entry)}.`);
  }
  const copy = Object.create(null) as Record<string, unknown>;
  for (const key of ownKeysOnce(entry, label)) copy[key] = readOnce(entry, key, `${label}[${JSON.stringify(key)}]`);

  // The transport first: each has its own keys.
  const transport = copy.transport;
  if (transport === 'http') return readHttpUpstream(copy, label);
  if (transport !== 'stdio') throw new Error(`MCPack: ${label}.transport must be 'stdio' or 'http', but it is ${kindOf(transport)}.`);
  for (const key of Object.keys(copy)) {
    if (!UPSTREAM_KEYS.includes(key)) {
      throw new Error(
        `MCPack: ${label} has the unknown key ${JSON.stringify(key)}; it accepts ` +
          `${UPSTREAM_KEYS.map((name) => JSON.stringify(name)).join(', ')}.`,
      );
    }
  }
  const { command, cwd } = copy;
  const id = readUpstreamId(copy.id, label);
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
  const secretFiles = readSecretFileNames(copy.secretFiles, id, env, `${label}.secretFiles`);
  return Object.freeze({
    id,
    command,
    args: Object.freeze(args),
    env: Object.freeze([...new Set(env)]),
    ...(cwd === undefined ? {} : { cwd: cwd as string }),
    secretFiles,
  });
}

/**
 * A secret file as the gate read it (21A-13a): its name and path, its bytes (for the fingerprint's keyed digest only,
 * zeroed once that is made) and the value the upstream receives.
 *
 * @since v2.0 (Phase 21)
 */
export interface SecretFileRead extends SecretFileInput {
  readonly value: string;
}

/**
 * Read an upstream's secret files (21A-13a; draft §1.3, §1.5 step 3): each once, in the order given, with the key
 * file's checks (`readCheckedSecret`: `lstat`, an `O_NOFOLLOW` open, the descriptor's `fstat`: a regular file this user
 * owns with no group or other access; in an enforce start, in memory), at most {@link SECRET_FILE_MAX_BYTES} bytes. The gate calls it after the
 * separate-OS-user check and before the upstream starts, in both modes. A failure refuses startup with
 * `MCPack: upstream "<id>": secret file for <NAME> (<path>) <reason>; see docs/proxy.md.`, the reason fixed text (the
 * key file's, `is over 4,096 bytes`, `holds a NUL or a line break`, `isn't UTF-8`, or `can't be read (<code>)`), never
 * the file's content; the bytes of the files read before it are zeroed.
 *
 * @since v2.0 (Phase 21)
 */
export function readSecretFiles(upstream: ProxyUpstream): SecretFileRead[] {
  const reads: SecretFileRead[] = [];
  try {
    for (const { name, path } of upstream.secretFiles) {
      const refuse = (reason: string): Error =>
        new Error(`MCPack: upstream ${JSON.stringify(upstream.id)}: secret file for ${name} (${escapeForDisplay(path)}) ${reason}; see docs/proxy.md.`);
      let read: ReturnType<typeof readCheckedSecret>;
      try {
        read = readCheckedSecret(path, { maxBytes: SECRET_FILE_MAX_BYTES });
      } catch (error: unknown) {
        const code = (error as { code?: unknown } | null)?.code;
        throw refuse(`can't be read (${typeof code === 'string' ? code : 'error'})`);
      }
      if (!has(read, 'bytes')) throw refuse(checkedFileReason(read));
      const bytes = read.bytes;
      if (bytes.length > SECRET_FILE_MAX_BYTES) {
        bytes.fill(0);
        throw refuse('is over 4,096 bytes');
      }
      const secret = secretValue(bytes);
      if (has(secret, 'reason')) {
        bytes.fill(0);
        throw refuse(secret.reason);
      }
      reads.push(Object.freeze({ name, path, bytes, value: secret.value }));
    }
  } catch (error: unknown) {
    for (const read of reads) read.bytes.fill(0);
    throw error;
  }
  return reads;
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
  /** @internal Its counts, and the line when it goes (21D). */
  readonly monitor: StdioMonitor;
}

/**
 * The proxy-mode backend: start `upstream` with MCPack's own stdio transport
 * and its D-18-30 environment, connect an SDK `Client` to it (the plain 2025
 * `initialize`, the client's default), and share wrap mode's client half
 * ({@link connectClientBackend}): the paged tools snapshot, the caller's
 * `_meta` keys the gate let through with MCPack's own last, no timeout of
 * MCPack's own and checked results. `toolDefinitions` and `call` have the full
 * names, `<id>.<name>`.
 *
 * Refused, with the child stopped (`close` resolves once it has exited):
 * - `@modelcontextprotocol/client` missing ({@link PROXY_PEER_MISSING}),
 *   before anything is started;
 * - a child that can't be started: `upstream "<id>" could not be started
 *   (<code>)`;
 * - a child that exits, closes its output or answers with an error before
 *   the handshake completes;
 * - no tools: `no tools found on upstream "<id>"`;
 * - a tool name that no tool of a server may have (`upstream-names.ts`).
 *
 * The backend's `close` closes the client and stops the child. A child that
 * exits later, or no longer takes messages, is not restarted. A call in
 * flight that then gets no answer has an unknown outcome. Every later call is
 * never sent ({@link stoppedFailure}), which is decided for each call before
 * the SDK is asked, from the transport's own state (21D).
 *
 * @since v2.0 (Phase 18)
 */
export async function createProxyBackend(
  upstream: ProxyUpstream,
  opts: {
    readonly importClient?: () => Promise<unknown>;
    /** Tests: the transport's message limit and grace periods. */
    readonly transport?: Pick<UpstreamStdioOptions, 'maxMessageBytes' | 'closeGraceMs' | 'termGraceMs'>;
    /**
     * The values of the upstream's secret files ({@link readSecretFiles}; 21A-13a): added to the child's environment
     * after `upstreamEnv`'s names, so none replaces `PATH` (no secret can name it), and kept by nothing once the child
     * has spawned. Never in `forwardedEnv`: the fingerprint holds each file's keyed digest instead.
     */
    readonly secrets?: readonly { readonly name: string; readonly value: string }[];
    /** The operator log, for the lines about what the server also offers and when the child goes; default `console.error`. */
    readonly log?: (line: string) => void;
  } = {},
): Promise<ProxyBackend> {
  const ClientClass = await loadClientClass(opts.importClient, PROXY_PEER_MISSING);
  const forwardedEnv = upstreamEnv(upstream.env);
  // The child's whole environment: what upstreamEnv built, then the secrets (draft §1.3, G21A-R2-1).
  const childEnv: Record<string, string> = { ...forwardedEnv };
  for (const secret of opts.secrets ?? []) childEnv[secret.name] = secret.value;
  const monitor = new StdioMonitor(upstream.id, opts.log ?? ((line) => console.error(line)));
  const transport = new UpstreamStdioTransport({
    command: upstream.command,
    args: upstream.args,
    env: childEnv,
    // Own, also when there is none: an inherited `cwd` is never the directory.
    cwd: Object.hasOwn(upstream, 'cwd') ? upstream.cwd : undefined,
    ...opts.transport,
    onGone: monitor.onGone,
    upstream: upstream.id,
    ...(opts.log === undefined ? {} : { log: opts.log }),
  });
  // The client's default, said here because "never sent" rests on it: it sends each call once. In 2026-07-28 mode it sends
  // a call again after `input_required`, and a refusal of that second write would hide that the first one arrived.
  const inner = new ClientClass({ ...PROXY_CLIENT_INFO }, { versionNegotiation: { mode: 'legacy' } });
  let built: ClientBackend;
  try {
    built = await connectClientBackend(inner, transport, {
      upstream: upstream.id,
      listTools: (client) => listAllTools(client, upstream.id),
      subject: `upstream ${JSON.stringify(upstream.id)}`,
      noTools: `MCPack: no tools found on upstream ${JSON.stringify(upstream.id)}.`,
      defaultServerInfo: PROXY_CLIENT_INFO,
      connectError: (error) => connectFailure(upstream.id, error),
      ...(opts.log === undefined ? {} : { log: opts.log }),
    });
  } catch (error: unknown) {
    // The client is closed; stop the child too, whatever state the client left it in.
    await transport.close();
    throw error;
  } finally {
    // The child has its environment (spawn copied it): the transport keeps none of the secret values (§1.3).
    for (const secret of opts.secrets ?? []) delete childEnv[secret.name];
  }
  const call: ToolBackend['call'] = async (...given) => {
    const [name, , ctx] = given;
    // A call the gate has given up is settled as one without an answer, sent or not: the SDK refuses it.
    if (transport.gone && !ctx.signal.aborted) return monitor.counted(stoppedFailure(name));
    return monitor.counted(await built.backend.call(...given));
  };
  const close = async (): Promise<void> => {
    try {
      await built.backend.close?.();
    } catch {
      // The child is stopped below either way.
    }
    await transport.close();
  };
  return Object.freeze({
    backend: Object.freeze({ call, close }),
    toolDefinitions: built.toolDefinitions,
    listed: built.listed,
    serverInfo: built.serverInfo,
    upstream: Object.freeze({ id: upstream.id }),
    forwardedEnv: Object.freeze({ ...forwardedEnv }),
    transport,
    monitor,
  });
}

// ─── Entry Point ────────────────────────────────────────────────────────────────

/**
 * Put MCPack in front of 1 to 64 MCP servers: ones that it starts itself,
 * remote ones that it reaches over HTTPS, and beside them tools you write
 * yourself. Proxy mode (D-18-09; ADR-002 §2).
 * Async, like `createMCPackServer` (D-18-28).
 *
 * `config` is the shared configuration (roles, identity, rulebook, keys…)
 * plus `upstreams`, the list of servers. A stdio one:
 *
 * ```ts
 * const proxy = await createMCPackProxy({
 *   roles: { agent: ['tracker.create_issue'] },
 *   defaultRole: 'agent',
 *   upstreams: [{ id: 'tracker', transport: 'stdio', command: 'node', args: ['server.js'], env: ['TRACKER_TOKEN'] }],
 * });
 * await proxy.serveStdio();
 * ```
 *
 * A remote one is `{ id, transport: 'http', url, headers?, secretHeaders?, caFile?, idleTimeoutMs? }`
 * (docs/proxy.md): MCPack connects in place of starting it, and steps 2 and the stopping below are a stdio upstream's.
 *
 * `tools` are your own tools, as `createMCPackServer` takes them: your handlers run in the gate, under every rule of
 * build mode. Their names have no dot, so a name alone says where a tool comes from. `name` and `version` are what
 * the gate calls itself: required with more than one server or with `tools`; one server alone gives its own.
 *
 * 1. The configuration's own keys are read once, and the top-level keys and
 *    the upstream entries are checked before anything is started, and so are
 *    your own tools: an unknown key, no upstream or more than 64, an ID given
 *    twice, a bad entry or a bad tool is refused with `MCPack: …`.
 * 2. All upstreams are started at the same time, each without a shell, with `PATH` plus only the
 *    variables named in its `env` (D-18-30) and those its `secretFiles`
 *    give, read by MCPack after the separate-OS-user check (21A-13a), its
 *    stderr inherited. MCPack
 *    connects to it with the SDK `Client`, reads its tools page by page and
 *    freezes them, as wrap mode does with a wrapped server. Each tool's name
 *    is then `<id>.<name>` everywhere but at the upstream itself and in a
 *    manifest pin (docs/contracts.md §4.1).
 * 3. The configuration is validated against those tools exactly as in build
 *    and wrap mode (roles, rulebook, identity, reserved and duplicate tool
 *    names, and no tool schema declaring `plan_handle` or `hold_id`), and
 *    the deployment keys are loaded.
 *
 * Any refusal after the upstream started stops it before the promise
 * rejects. `handle.destroy()` stops it too: its stdin is closed, then
 * `SIGTERM` after 2 s, then `SIGKILL` after 2 s more. A server that has not
 * exited 2 s after that (one MCPack may not signal) is left running, with a
 * line that names its process ID.
 *
 * Calls reach the upstream with the gate's copy of the arguments (the
 * canonical form for a tool with a rulebook entry in enforce mode) and no
 * token of the caller. Of the request's `_meta`, the upstream receives only
 * the keys the gate lets through (docs/contracts.md §4.5: in enforce mode a
 * valid `traceparent` and `tracestate` and the tool's `meta` allow-list; in
 * watch mode every key it doesn't always strip), then MCPack's own
 * idempotency key and execution ID; a run on approval carries only MCPack's
 * two. Evidence records about the upstream's tools carry its `id` as
 * `upstream`; those about your own tools have none. An upstream that exits after startup is not restarted:
 * every later call then fails as never sent, until MCPack itself restarts.
 *
 * @param config - The shared settings plus `upstreams`: 1 to 64 `UpstreamConfig` or `HttpUpstreamConfig` entries
 * @returns `{ handle, serveStdio, createHttpListener, createApproverListener }`
 * @since v2.0 (Phase 18)
 */
export async function createMCPackProxy(config: MCPackProxyConfig): Promise<MCPackServer> {
  return startProxy(config);
}

/** What the fingerprint and the binding read of a credential file: never its value. */
const fileInputs = (reads: readonly SecretFileInput[]): readonly SecretFileInput[] => reads.map(({ name, path, bytes }) => Object.freeze({ name, path, bytes }));

/** A tool server that MCPack starts itself, as a {@link Source}. */
function stdioSource(upstream: ProxyUpstream): Source {
  let secrets: SecretFileRead[] = [];
  return {
    id: upstream.id,
    read: () => void (secrets = readSecretFiles(upstream)),
    start: async (log) => {
      const { forwardedEnv, transport, monitor, ...built } = await createProxyBackend(upstream, { secrets, log });
      return {
        ...built,
        // The validated entry, with the environment the server got and each secret file's bytes, digested keyed (21A-03, 21A-13a).
        server: { ...upstream, forwardedEnv, secrets: fileInputs(secrets) },
        metrics: () => monitor.metrics(),
        gone: () => transport.gone,
        serving: (stopping) => monitor.serving(built.toolDefinitions.length, stopping),
      };
    },
    clear: () => {
      for (const { bytes } of secrets) bytes.fill(0);
      secrets = [];
    },
  };
}

/** A tool server that MCPack reaches by URL, as a {@link Source}. `entry` is where the configuration has it. */
function httpSource(upstream: HttpUpstream, entry: string, enforce: boolean): Source {
  let files: HttpUpstreamFiles | undefined;
  return {
    id: upstream.id,
    read: () => void (files = readHttpUpstreamFiles(upstream)),
    start: async (log) => {
      const { secretHeaders, caBytes } = files!;
      const { route, metrics, ...built } = await createHttpBackend(upstream, files!, {
        identity: PROXY_CLIENT_INFO,
        peerMissing: PROXY_PEER_MISSING,
        entry,
        log,
        ...(enforce ? { enforce: { log } } : {}),
      });
      return {
        ...built,
        server: { id: upstream.id, http: route, secrets: fileInputs(secretHeaders), ...(caBytes === undefined ? {} : { ca: caBytes }) },
        metrics,
        // It has no process to lose: whether it can be reached is found out by each call.
        gone: () => false,
        serving: () => undefined,
      };
    },
    clear: () => {
      for (const { bytes } of files?.secretHeaders ?? []) bytes.fill(0);
      files?.caBytes?.fill(0);
      files = undefined;
    },
  };
}

/**
 * The operator's own tools, checked as build mode checks its tools, and for a name that could be a server's: a source
 * that is there from the outset. It has nothing to read, to start or to stop.
 */
function ownTools(listed: unknown, serverInfo: GateInfo): RunningSource {
  const tools = readConfiguredTools(listed);
  const names = tools.map((tool) => tool.name);
  assertOwnToolNames(names);
  assertNoReservedToolNames(names);
  assertNoReservedArguments(tools);
  const { backend, toolDefinitions } = createBuildBackend(tools);
  return { backend, toolDefinitions, listed: toolDefinitions, serverInfo, server: { id: 'local' }, gone: () => false, serving: () => undefined };
}

interface GateInfo {
  readonly name: string;
  readonly version: string;
}

/** The gate's own name and version, or undefined for a gate with one source that gives none: then they are that server's. */
function readGateInfo({ name, version }: Readonly<Record<string, unknown>>, sources: number): GateInfo | undefined {
  if (sources === 1 && name === undefined && version === undefined) return undefined;
  for (const [key, value] of Object.entries({ name, version })) {
    if (typeof value === 'string' && value !== '') continue;
    throw new Error(
      `MCPack: config.${key} is required, a non-empty string: ` +
        (sources === 1 ? 'config.name and config.version go together.' : 'with several tool servers, or tools of your own, the gate needs a name and a version.'),
    );
  }
  return { name: name as string, version: version as string };
}

/**
 * Proxy mode with MCPack's own seams (`internal`: test stores and I/O, and the check's seam). The public
 * entry point is {@link createMCPackProxy}, which gives none. Not exported from the package.
 *
 * The startup order (draft §1.5; 21D): the configuration's deep snapshot and its unknown-key check; the shape of every
 * upstream entry, and the gate's name and version; the separate-OS-user check; the operator's own tools, as build mode
 * checks them after it; every credential file, once; and only then every server at the same time
 * ({@link startSources}), each HTTP one's login test before its real credential. When all have started: the pins, roles,
 * rulebook, keys and journal. A refusal at any step before the start starts nothing; one after it stops every server and
 * waits until all have ended. The files' bytes are kept until the fingerprint and the binding are made, then zeroed,
 * whatever happened.
 *
 * @internal
 * @since v2.0 (Phase 21)
 */
export async function startProxy(config: MCPackProxyConfig, internal: AssembleInternals = {}): Promise<MCPackServer> {
  const snapshot = snapshotForStartup(config, PROXY_CONFIG_KEYS) as MCPackConfig & Record<string, unknown>;
  const upstreams = readToolServers(snapshot.upstreams);
  const { tools } = snapshot;
  const info = readGateInfo(snapshot, upstreams.length + (tools === undefined ? 0 : 1));
  // Before anything starts or any credential is read: a server MCPack starts runs as the gate's user, with its credentials.
  // In enforce mode the check also refuses a stdio upstream the operator didn't confirm; in watch mode a line says it.
  checkAtStartup(snapshot, internal);
  // Own tools come first: they are the gate's own code, and whatever is wrong with them is known before anything starts.
  const own = tools === undefined ? [] : [ownTools(tools, info!)];
  // stderr by default: stdout is the protocol's.
  const log = internal.evidenceIo?.log ?? ((line: string) => console.error(line));
  const enforce = modeOf(snapshot) === 'enforce';
  if (!enforce) {
    const started = new Set(stdioServers(snapshot));
    for (const { id } of upstreams) if (started.has(id)) log(stdioServerLine(id));
  }
  // An own key only: nothing inherited turns a stdio upstream into an HTTP one.
  const sources = upstreams.map((upstream, index) => (has(upstream, 'transport') ? httpSource(upstream, entryLabel(index), enforce) : stdioSource(upstream)));
  try {
    // §1.5 step 3: every credential file, read by the gate itself, once, after the check and before the upstream starts.
    readSecretsAtStartup(snapshot, internal, () => readSources(sources));
    // 21B contracts §5.1: before anything is sent to a remote server.
    if (enforce) for (const upstream of upstreams) if (has(upstream, 'transport')) log(remoteServerLine(upstream.id));
    // Once for all, so that a missing package is one refusal and nothing has started.
    await loadClientClass(undefined, PROXY_PEER_MISSING);
    const running = [...own, ...(await startSources(sources, log))];
    const backend = backendOf(running);
    try {
      const assembled = assemble(snapshot, {
        ...internal,
        backend,
        toolDefinitions: running.flatMap(({ toolDefinitions }) => toolDefinitions),
        // One server gives the gate its own name and version, unless the configuration has them.
        serverInfo: info ?? running[0]!.serverInfo,
        configKeys: PROXY_CONFIG_KEYS,
        // Each ID names evidence and the manifest's pins; each route is in the fingerprint and the binding (19-06, 21D).
        upstream: running.map(({ server, listed }) => ({ ...server, listed })),
      });
      const metrics = running.flatMap(({ server, metrics: read }) => (read === undefined ? [] : [[server.id, read] as const]));
      assembled.metrics.register('upstreams', () => Object.fromEntries(metrics.map(([id, read]) => [id, read()])));
      const surface = servingSurface(await startAssembled(assembled));
      for (const source of running) source.serving(() => assembled.gate.isClosing());
      return surface;
    } catch (error: unknown) {
      // The refusal is what the operator needs, also if a server could not be stopped cleanly.
      await backend.close().catch(() => undefined);
      throw error;
    }
  } finally {
    for (const source of sources) source.clear();
  }
}
