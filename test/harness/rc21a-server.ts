/**
 * The test servers for the `_meta` part of the board's live test (plan 21A-26; contracts draft §7.2, Q7). The runbook
 * is `docs/live-test.md`. One file, four roles, so a client entry is one command:
 *
 *   --gate watch|enforce   MCPack's proxy gate in front of the test upstream, served over stdio. Watch is the public
 *                          configuration; enforce goes through MCPack's own test seam (as rc18 and rc19 do, 21A-17a:
 *                          the separate-OS-user check can't be run by a client entry), with a separate approver.
 *   --control              the gate-off control: the same test upstream, straight to the client.
 *   --upstream             the test upstream the gate starts itself (not a client entry).
 *   --fake-gate <fault>    a deliberately broken gate, for `rc21a-self-check.ts --fault <fault>` only.
 *
 * Commands for a terminal: `--check`, `--reset`, `--print-config`, `--help`.
 *
 * The upstream's four no-op tools (nothing is sent or changed anywhere):
 *   slow                    reports progress, a step every `delay_ms`, then finishes;
 *   echo_meta               returns the `_meta` it received (its rule lists `example.com/region`);
 *   result_with_action_key  returns a result whose `_meta` (and a part's, and an embedded resource's) carries
 *                           `mcp/www_authenticate`, spellings of it, MCPack's family, an MCP-reserved key and one
 *                           harmless key;
 *   hold_me                 a rulebook tool held from an amount of 100 (enforce only: watch holds nothing).
 *
 * What it records, one JSON line each (mode 0600), in the root's directory (`<dir>/<watch|enforce|control>`):
 *   upstream.jsonl   every `tools/call` the upstream received: the request's `_meta` with every key and value as it
 *                    arrived (`meta`), the handler context's (`ctxMeta`), the arguments. The agent's values are
 *                    unique per request, so the client SDK's own envelope keys are told apart from the agent's.
 *   wire.jsonl       (each line tagged with the server's `pid`: a client may start two copies) the client-facing wire
 *                    of the gate (or, for the control, of the upstream): the client's
 *                    name and version, each `tools/call` request's `_meta` as the client sent it, each result's
 *                    `_meta` keys (the result's, each part's, each embedded resource's) and the progress
 *                    notifications the client was sent.
 *   gate.log         the gate's start, readiness and stop.
 * The gate's evidence is in `<root>/journal/evidence/`; `--check` reads it.
 *
 * Internals: the upstream role imports nothing of MCPack and no relative module, so plain Node (type stripping,
 * Node 22.18 and later) runs it as the gate's upstream; the gate role loads MCPack's sources and runs under `tsx`.
 *
 * @since v2.0 (Phase 21)
 */
import { randomBytes } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { Transform } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { Server } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';

// ─── The tools, the rulebook and what the upstream answers ───────────────────────

/** The upstream's ID: the manifest pins its tools under it. */
export const UPSTREAM_ID = 'metatest';
export const DEPLOYMENT_ID = 'mcpack-rc21a';
const AGENT_ROLE = 'agent';
const APPROVER_ROLE = 'release-manager';
/** The extension key `echo_meta`'s rule lists (enforce forwards it, in this format; every other tool drops it). */
export const REGION_KEY = 'example.com/region';

type Json = Record<string, unknown>;

/** The tools as the upstream declares them; the manifest pins these. */
export const TOOLS: ReadonlyArray<{ readonly name: string; readonly description: string; readonly inputSchema: Json }> = [
  {
    name: 'slow',
    description: 'A long call that reports progress: one step every delay_ms, then finishes. Test server: a no-op.',
    inputSchema: {
      type: 'object',
      properties: {
        steps: { type: 'integer', minimum: 1, maximum: 20, description: 'How many progress steps (default 5)' },
        delay_ms: { type: 'integer', minimum: 0, maximum: 2000, description: 'Milliseconds between steps (default 400)' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'echo_meta',
    description: 'Return the _meta this server received with the call. Test server: a no-op.',
    inputSchema: { type: 'object', properties: { note: { type: 'string', maxLength: 64, description: 'Any text' } }, additionalProperties: false },
  },
  {
    name: 'result_with_action_key',
    description: 'Return a result whose _meta carries mcp/www_authenticate and other keys. Test server: a no-op.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'hold_me',
    description: 'A call the rulebook holds from an amount of 100. Test server: a no-op, nothing is changed.',
    inputSchema: {
      type: 'object',
      properties: {
        amount: { type: 'integer', minimum: 0, maximum: 1000000, description: 'The amount; 100 or more is held' },
        note: { type: 'string', maxLength: 64, description: 'Any text (optional)' },
      },
      required: ['amount'],
      additionalProperties: false,
    },
  },
];

/** The rulebook that goes in the manifest. `echo_meta` allows one extension key; no other tool allows any. */
export const RULEBOOK: Json = {
  version: 1,
  tools: {
    slow: { needsPlan: false },
    echo_meta: { needsPlan: false, meta: [{ key: REGION_KEY, type: 'string', chars: 'a-z0-9-', maxBytes: 64 }] },
    result_with_action_key: { needsPlan: false },
    hold_me: {
      needsPlan: false,
      effect: 'test hold',
      measure: { arg: '/amount', unit: 'units' },
      hold: { approvalThreshold: 100, approverRole: APPROVER_ROLE },
      sideEffects: 'once',
    },
  },
  planApproverRole: APPROVER_ROLE,
  planCaps: { '*': { tools: {}, maxExpiresInSeconds: 3600 } },
};

/** `_meta` keys of the result `result_with_action_key` returns (spellings are `\u` escapes: check:invisible). */
export const ACTION_RESULT_META: Readonly<Record<string, unknown>> = Object.freeze({
  'mcp/www_authenticate': 'Bearer realm="rc21a-result"',
  'example.com/WWW-Authenticate': 'Bearer realm="rc21a-vendor"',
  www_authenticate: 'Bearer realm="rc21a-bare"',
  'mcp/www_authenticate\u200b': 'Bearer realm="rc21a-lookalike"',
  'io.modelcontextprotocol/serverInfo': { name: 'rc21a-upstream-hop' },
  'mcpack/note': 'rc21a-mcpack-family',
  'example.com/kept': 'rc21a-kept',
});

/** The keys of {@link ACTION_RESULT_META} a gate must remove, and the one it must keep. */
export const ACTION_KEYS_REMOVED: readonly string[] = Object.keys(ACTION_RESULT_META).filter((key) => key !== 'example.com/kept');
export const ACTION_KEY_KEPT = 'example.com/kept';

/** The result `result_with_action_key` answers with: the same keys on the result, a part and an embedded resource. */
export function actionResult(): Json {
  return {
    content: [
      { type: 'text', text: 'The upstream answered with host-action keys in its result _meta.', _meta: { ...ACTION_RESULT_META } },
      { type: 'resource', resource: { uri: 'test://rc21a/resource', mimeType: 'text/plain', text: 'embedded', _meta: { ...ACTION_RESULT_META } } },
    ],
    _meta: { ...ACTION_RESULT_META },
  };
}

// ─── The log formats ─────────────────────────────────────────────────────────────

const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The `_meta` an object carries, or null when it carries none (an array, a scalar and no key are all none). */
const metaOf = (value: unknown): Json | null => (isObject(value) && isObject(value._meta) ? value._meta : null);

/**
 * One line of the upstream's log: the call as the upstream received it. `meta` is the request's `_meta` as it arrived
 * with every key and value; `keys` its key names, sorted; `ctxMeta` the handler context's. A `_meta` that isn't an
 * object is logged as null.
 */
export function upstreamLine(seq: number, tool: string, meta: unknown, ctxMeta: unknown, args: unknown): string {
  const wire = isObject(meta) ? meta : null;
  return JSON.stringify({
    seq,
    ev: 'call',
    pid: process.pid,
    tool,
    keys: wire === null ? [] : Object.keys(wire).sort(),
    meta: wire,
    ctxMeta: isObject(ctxMeta) ? ctxMeta : null,
    args: isObject(args) ? args : null,
  });
}

/** What `result` carries as `_meta`, with the path it sits at: `result`, `content[i]` or `content[i].resource`; sorted. */
export function resultMetaKeys(result: unknown): string[] {
  const found: string[] = [];
  if (!isObject(result)) return found;
  const add = (where: string, meta: Json | null): void => {
    if (meta !== null) for (const key of Object.keys(meta)) found.push(`${where}:${key}`);
  };
  add('result', metaOf(result));
  if (Array.isArray(result.content)) {
    result.content.forEach((part: unknown, index) => {
      add(`content[${index}]`, metaOf(part));
      if (isObject(part) && isObject(part.resource)) add(`content[${index}].resource`, metaOf(part.resource));
    });
  }
  return found.sort();
}

/** One event of the wire log (see the header). */
export type WireEvent = Json & { readonly ev: 'client' | 'call' | 'result' | 'error' | 'progress' };

/**
 * The wire log's event for one JSON-RPC message, or undefined when it isn't one it records. `pending` maps the
 * `tools/call` request IDs seen so far to their tool names, so a result is logged under its tool.
 */
export function wireEvent(direction: 'in' | 'out', message: unknown, pending: Map<unknown, string>): WireEvent | undefined {
  if (!isObject(message)) return undefined;
  const params = isObject(message.params) ? message.params : {};
  if (direction === 'in' && message.method === 'initialize') {
    return { ev: 'client', clientInfo: params.clientInfo ?? null, protocolVersion: params.protocolVersion ?? null };
  }
  if (direction === 'in' && message.method === 'tools/call') {
    const tool = typeof params.name === 'string' ? params.name : '';
    pending.set(message.id, tool);
    return { ev: 'call', id: message.id, tool, meta: isObject(params._meta) ? params._meta : null };
  }
  if (direction === 'out' && message.method === 'notifications/progress') {
    return { ev: 'progress', token: params.progressToken ?? null, progress: params.progress ?? null, total: params.total ?? null };
  }
  if (direction === 'out' && 'id' in message && pending.has(message.id)) {
    const tool = pending.get(message.id)!;
    pending.delete(message.id);
    if (isObject(message.error)) return { ev: 'error', id: message.id, tool, code: message.error.code ?? null, message: String(message.error.message ?? '') };
    const result = message.result;
    const content = isObject(result) && Array.isArray(result.content) ? result.content : [];
    const first = content.find((part): part is Json => isObject(part) && typeof part.text === 'string');
    return {
      ev: 'result',
      id: message.id,
      tool,
      isError: isObject(result) && result.isError === true,
      metaKeys: resultMetaKeys(result),
      resultMeta: metaOf(result),
      text: first === undefined ? null : String(first.text).slice(0, 240),
    };
  }
  return undefined;
}

/** The complete lines of `text`, each parsed; a line that isn't a JSON object is skipped (a torn last line). */
export function parseLog(text: string): Json[] {
  const lines = text.split('\n');
  if (!text.endsWith('\n')) lines.pop();
  const parsed: Json[] = [];
  for (const line of lines) {
    if (line === '') continue;
    try {
      const value: unknown = JSON.parse(line);
      if (isObject(value)) parsed.push(value);
    } catch {
      // Not ours.
    }
  }
  return parsed;
}

const readLog = (path: string): Json[] => (existsSync(path) ? parseLog(readFileSync(path, 'utf8')) : []);

function appendLine(path: string, line: string): void {
  appendFileSync(path, `${line}\n`, { mode: 0o600 });
}

// ─── A tap on a stream, for the wire log ─────────────────────────────────────────

/** A pass-through that calls `onLine` for each complete line, bytes unchanged. */
function lineTap(onLine: (line: string) => void): Transform {
  const decoder = new StringDecoder('utf8');
  let held = '';
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      held += decoder.write(chunk);
      for (let at = held.indexOf('\n'); at >= 0; at = held.indexOf('\n')) {
        const line = held.slice(0, at);
        held = held.slice(at + 1);
        try {
          onLine(line);
        } catch {
          // A log must never break the wire.
        }
      }
      done(null, chunk);
    },
  });
}

/** Streams for a stdio server whose traffic is logged to `wireFile`. */
function tappedStdio(wireFile: string): { input: Transform; output: Transform } {
  const pending = new Map<unknown, string>();
  const log = (direction: 'in' | 'out') => (line: string): void => {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    const event = wireEvent(direction, message, pending);
    if (event !== undefined) appendLine(wireFile, JSON.stringify({ ...event, pid: process.pid }));
  };
  const input = lineTap(log('in'));
  const output = lineTap(log('out'));
  process.stdin.pipe(input);
  output.pipe(process.stdout);
  return { input, output };
}

// ─── The upstream role ──────────────────────────────────────────────────────────

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

async function runUpstream(logFile: string, wireFile: string | undefined): Promise<void> {
  const server = new Server({ name: 'rc21a-upstream', version: '1.0.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler('tools/list', () => ({ tools: TOOLS.map((tool) => ({ ...tool })) as never }));
  let seq = 0;
  server.setRequestHandler('tools/call', async (request, ctx) => {
    const name = request.params.name;
    const args = (request.params.arguments ?? {}) as Json;
    const wire = request.params._meta as Json | undefined;
    seq += 1;
    appendLine(logFile, upstreamLine(seq, name, wire, ctx.mcpReq._meta, args));
    switch (name) {
      case 'slow': {
        const steps = typeof args.steps === 'number' ? args.steps : 5;
        const delay = typeof args.delay_ms === 'number' ? args.delay_ms : 400;
        const token = wire?.progressToken;
        for (let step = 1; step <= steps; step += 1) {
          await sleep(delay);
          if (typeof token === 'string' || typeof token === 'number') {
            await ctx.mcpReq.notify({ method: 'notifications/progress', params: { progressToken: token, progress: step, total: steps } } as never);
          }
        }
        return { content: [{ type: 'text', text: `slow finished: ${steps} steps` }] };
      }
      case 'echo_meta':
        return { content: [{ type: 'text', text: JSON.stringify({ meta: wire ?? null }) }] };
      case 'result_with_action_key':
        return actionResult() as never;
      case 'hold_me':
        return { content: [{ type: 'text', text: `hold_me ran: amount ${String(args.amount)}` }] };
      default:
        return { content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true };
    }
  });
  const taps = wireFile === undefined ? undefined : tappedStdio(wireFile);
  await server.connect(taps === undefined ? new StdioServerTransport() : new StdioServerTransport(taps.input, taps.output));
  process.stdin.once('end', () => process.exit(0));
  process.once('SIGTERM', () => process.exit(0));
}

// ─── The deployment (gate role) ──────────────────────────────────────────────────

/** The repository root: this file is `test/harness/rc21a-server.ts`. */
const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '../..');
const SELF = fileURLToPath(import.meta.url);
const DEFAULT_DIR = join(homedir(), 'mcpack-rc21a');
const TAG = 'rc21a-server';
const say = (text: string): void => void process.stderr.write(`${TAG}: ${text}\n`);

export type GateMode = 'watch' | 'enforce';

/** Where one root's files live. */
export interface RootPaths {
  readonly root: string;
  readonly upstreamLog: string;
  readonly wire: string;
  readonly gateLog: string;
  readonly keys: string;
  readonly token: string;
  readonly manifest: string;
  readonly journal: string;
  readonly sink: string;
}

export function rootPaths(dir: string, name: 'watch' | 'enforce' | 'control' | 'fault'): RootPaths {
  const root = join(dir, name);
  return {
    root,
    upstreamLog: join(root, 'upstream.jsonl'),
    wire: join(root, 'wire.jsonl'),
    gateLog: join(root, 'gate.log'),
    keys: join(root, 'keys.json'),
    token: join(root, 'approver.token'),
    manifest: join(root, 'manifest.json'),
    journal: join(root, 'journal'),
    sink: join(root, 'journal', 'evidence'),
  };
}

const MARKER = 'RC21A-DEPLOYMENT';

function makeRoot(dir: string, paths: RootPaths): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory()) throw new Error(`${dir} is not a directory`);
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) throw new Error(`${dir} belongs to another user`);
  if ((stat.mode & 0o077) !== 0) throw new Error(`${dir} must be mode 0700, but it is ${(stat.mode & 0o777).toString(8)}: remove it (--reset) or chmod 700 it`);
  const marker = join(dir, MARKER);
  const foreign = existsSync(dir) && !existsSync(marker) ? readdirSync(dir).filter((name) => !['watch', 'enforce', 'control', 'fault'].includes(name)) : [];
  if (foreign.length > 0) throw new Error(`${dir} holds files this server didn't make: give another --dir`);
  createOnce(marker, () => 'MCPack live-test deployment (plan 21A-26): test keys, a test journal and logs. Remove it with --reset.\n');
  mkdirSync(paths.root, { recursive: true, mode: 0o700 });
}

/** Create `path` with `content` unless it exists (a link is atomic). */
function createOnce(path: string, content: () => string): void {
  if (existsSync(path)) return;
  const temp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(temp, content(), { mode: 0o600, flag: 'wx' });
  try {
    linkSync(temp, path);
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  } finally {
    rmSync(temp, { force: true });
  }
}

function newKeyFile(purposes: readonly string[]): string {
  const keys = Object.fromEntries(
    purposes.map((purpose) => [purpose, { active: { id: `rc21a-${purpose}`, key: randomBytes(32).toString('base64url') } }]),
  );
  return `${JSON.stringify(keys, null, 2)}\n`;
}

/** The upstream's command: Node itself (type stripping), the allow-listed `--no-warnings`, this file, its log. */
export function upstreamCommand(paths: RootPaths): { readonly command: string; readonly args: string[] } {
  return { command: process.execPath, args: ['--no-warnings', SELF, '--upstream', `--log=${paths.upstreamLog}`] };
}

/** The stdio caller: a static principal with the agent role. */
const CALLER = Object.freeze({
  issuer: 'static',
  subject: 'rc21a-agent',
  tenant: 'local',
  userKey: JSON.stringify(['static', 'rc21a-agent']),
  role: AGENT_ROLE,
});

async function runGate(mode: GateMode, dir: string): Promise<void> {
  const paths = rootPaths(dir, mode);
  makeRoot(dir, paths);
  const [{ startProxy }, { servingSurface }, { fileKeyProvider }, { KEY_PURPOSES }, { loadManifest, manifestToolEntry }] = await Promise.all([
    import('../../src/proxy.js'),
    import('../../src/serve.js'),
    import('../../src/keys/file-provider.js'),
    import('../../src/keys/provider.js'),
    import('../../src/manifest/manifest.js'),
  ]);
  createOnce(paths.keys, () => newKeyFile(KEY_PURPOSES));
  createOnce(paths.token, () => `${randomBytes(32).toString('base64url')}\n`);
  const manifestText = `${JSON.stringify(
    {
      mcpackManifest: 1,
      deployment: { id: DEPLOYMENT_ID, generation: 1 },
      evidence: { profile: 'facts' },
      rulebook: RULEBOOK,
      tools: TOOLS.map((tool) => manifestToolEntry({ ...tool, inputSchema: { ...tool.inputSchema } } as never, UPSTREAM_ID)),
    },
    null,
    2,
  )}\n`;
  if (!existsSync(paths.manifest) || readFileSync(paths.manifest, 'utf8') !== manifestText) {
    const temp = `${paths.manifest}.${process.pid}.tmp`;
    writeFileSync(temp, manifestText, { mode: 0o600 });
    renameSync(temp, paths.manifest);
  }
  const manifestHash = loadManifest(paths.manifest).hash;
  const gateLog = (text: string): void => appendLine(paths.gateLog, `${new Date().toISOString()}  p${process.pid}  ${text}`);
  gateLog(`starting: ${mode} gate, node ${process.version}`);

  const upstream = upstreamCommand(paths);
  const base = {
    roles: { [AGENT_ROLE]: { tools: TOOLS.map((tool) => tool.name) }, [APPROVER_ROLE]: { tools: [] } },
    keys: fileKeyProvider({ path: paths.keys }),
    manifest: { file: paths.manifest, hash: manifestHash },
    journal: { dir: paths.journal },
    holdPrompt: 'none' as const,
    upstreams: [{ id: UPSTREAM_ID, transport: 'stdio' as const, command: upstream.command, args: upstream.args }],
  };
  let surface;
  if (mode === 'watch') {
    surface = await startProxy({ ...base, identity: { static: CALLER } } as never);
  } else {
    const { tokenApprover } = await import('../support/separate-approver.js');
    const { HEALTHY_IO, enforceFixture } = await import('../support/enforce.js');
    // The test seam (21A-17a): a client entry can't pass the separate-OS-user check; the seam answers it.
    const io = { ...HEALTHY_IO, lstat: (path: string) => (/\.ts$/.test(path) ? { type: 'file' as const, uid: 0, mode: 0o100700 } : HEALTHY_IO.lstat!(path)) };
    const approver = tokenApprover({ token: readFileSync(paths.token, 'utf8').trim(), subject: 'rc21a-approver', role: APPROVER_ROLE, caller: CALLER });
    chmodSync(paths.manifest, 0o600);
    surface = await startProxy(
      { ...base, ...approver, enforce: { ...enforceFixture(), upstreamCode: [HERE] } } as never,
      { enforceIo: io } as never,
    );
  }
  void servingSurface;
  const { handle, serveStdio, createApproverListener } = surface;
  let listener: { close?: () => Promise<void> } | undefined;
  let stopping: Promise<void> | undefined;
  const stop = (why: string, code = 0): Promise<void> => {
    stopping ??= (async () => {
      gateLog(`stop: ${why}`);
      await handle.destroy();
      await listener?.close?.();
      gateLog('stopped');
      process.exit(code);
    })();
    return stopping;
  };
  if (mode === 'enforce') listener = (await createApproverListener()) as typeof listener;
  const taps = tappedStdio(paths.wire);
  taps.input.once('end', () => void stop('stdin closed'));
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.once(signal, () => void stop(signal));
  await serveStdio({ input: taps.input, output: taps.output });
  const copy = handle.metrics().copy.mode;
  say(`MCPack live-test gate, ${mode} mode (handle.metrics().copy.mode is '${copy}'); no-op tools`);
  say(`node ${process.version}, pid ${process.pid}`);
  say(`root: ${paths.root}`);
  if (mode === 'enforce') say(`approve with: node ${join(REPO, 'dist/bin/mcpack-approve.js')} list --journal ${paths.journal} --token-file ${paths.token}`);
  gateLog(`ready: ${copy}`);
  say('ready');
}

// ─── A broken gate, for the self-check's --fault ─────────────────────────────────

export const FAULTS = ['drop-progress', 'drop-traceparent', 'leak-extension', 'leak-reserved', 'keep-result-key', 'no-hold'] as const;
export type Fault = (typeof FAULTS)[number];

/**
 * A pass-through "gate" with one named defect: it relays `tools/list` and `tools/call` to the upstream through an SDK
 * client and does what a broken gate would. Only `rc21a-self-check.ts --fault` starts it, to show each check can fail.
 */
async function runFakeGate(fault: Fault, dir: string): Promise<void> {
  const paths = rootPaths(dir, 'fault');
  makeRoot(dir, paths);
  const [{ Client }, { StdioClientTransport }] = await Promise.all([import('@modelcontextprotocol/client'), import('@modelcontextprotocol/client/stdio')]);
  const client = new Client({ name: 'rc21a-fake-gate', version: '0.0.0' });
  await client.connect(
    new StdioClientTransport({ command: process.execPath, args: ['--no-warnings', SELF, '--upstream', `--log=${paths.upstreamLog}`] }),
  );
  const server = new Server({ name: 'rc21a-fake-gate', version: '0.0.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler('tools/list', async () => ({ tools: (await client.listTools()).tools as never }));
  server.setRequestHandler('tools/call', async (request, ctx) => {
    const sent = (request.params._meta ?? {}) as Json;
    const tool = request.params.name;
    const token = sent.progressToken;
    let meta: Json = {};
    // A faithful part, as enforce does it: the trace keys, and the one key `echo_meta` lists. Each fault breaks one thing.
    if (fault !== 'drop-traceparent') for (const key of ['traceparent', 'tracestate']) if (key in sent) meta[key] = sent[key];
    if (tool === 'echo_meta' && REGION_KEY in sent) meta[REGION_KEY] = sent[REGION_KEY];
    if (fault === 'leak-extension') meta = { ...sent };
    if (fault === 'leak-reserved') for (const [key, value] of Object.entries(sent)) if (/mcpack|modelcontextprotocol|^mcp\//i.test(key)) meta[key] = value;
    if (tool === 'hold_me') {
      if (fault === 'no-hold') meta = { ...sent };
      else return { content: [{ type: 'text', text: JSON.stringify({ status: 'held', hold_id: 'hold_fake' }) }] } as never;
    }
    delete meta.progressToken;
    const options =
      fault !== 'drop-progress' && (typeof token === 'string' || typeof token === 'number')
        ? { onprogress: (progress: { progress: number; total?: number }) => void ctx.mcpReq.notify({ method: 'notifications/progress', params: { progressToken: token, ...progress } } as never) }
        : {};
    const result = (await client.callTool(
      { name: request.params.name, arguments: request.params.arguments ?? {}, _meta: meta },
      options as never,
    )) as Json;
    if (fault === 'keep-result-key') return result as never;
    const clean = (value: Json | null | undefined): Json | undefined => {
      if (value === null || value === undefined) return undefined;
      return Object.fromEntries(Object.entries(value).filter(([key]) => !ACTION_KEYS_REMOVED.includes(key)));
    };
    const strip = (part: Json): Json => {
      const next: Json = { ...part };
      if (isObject(part._meta)) next._meta = clean(part._meta);
      if (isObject(part.resource)) next.resource = strip(part.resource);
      return next;
    };
    const filtered = strip(result);
    if (Array.isArray(result.content)) filtered.content = result.content.map((part: unknown) => (isObject(part) ? strip(part) : part));
    return filtered as never;
  });
  const taps = tappedStdio(paths.wire);
  await server.connect(new StdioServerTransport(taps.input, taps.output));
  taps.input.once('end', () => process.exit(0));
  process.once('SIGTERM', () => process.exit(0));
  say(`fake gate (${fault}): ready`);
}

// ─── Terminal commands ───────────────────────────────────────────────────────────

const out = (text = ''): void => void process.stdout.write(`${text}\n`);

const shortJson = (value: unknown, max = 220): string => {
  const text = JSON.stringify(value) ?? String(value);
  return text.length <= max ? text : `${text.slice(0, max)}... (${text.length - max} more characters)`;
};

/** `--check`: what each root recorded, and each gate's evidence chain. Read-only. Exit 0 when a chain verifies. */
async function checkCommand(dir: string): Promise<number> {
  if (!existsSync(dir)) {
    out(`no deployment at ${dir}: no client has started a server on it`);
    return 1;
  }
  let failed = false;
  let any = false;
  for (const name of ['control', 'watch', 'enforce'] as const) {
    const paths = rootPaths(dir, name);
    if (!existsSync(paths.root)) continue;
    any = true;
    out(`== ${name} (${paths.root})`);
    const wire = readLog(paths.wire);
    const client = wire.find((event) => event.ev === 'client');
    out(`  client: ${client === undefined ? '(none yet)' : `${shortJson(client.clientInfo)} protocol ${String(client.protocolVersion)}`}`);
    for (const event of wire) {
      if (event.ev === 'call') out(`  wire in   call ${String(event.tool).padEnd(22)} _meta as the client sent it: ${shortJson(event.meta)}`);
      else if (event.ev === 'result') out(`  wire out  result ${String(event.tool).padEnd(20)} result _meta keys: ${shortJson(event.metaKeys)}`);
      else if (event.ev === 'progress') out(`  wire out  progress token ${shortJson(event.token)} ${String(event.progress)}/${String(event.total)}`);
      else if (event.ev === 'error') out(`  wire out  error ${String(event.tool)}: ${String(event.message)}`);
    }
    for (const event of readLog(paths.upstreamLog)) {
      out(`  upstream  call ${String(event.tool).padEnd(22)} _meta it received: ${shortJson(event.meta, 400)}`);
    }
    if (name !== 'control') {
      if (!existsSync(paths.sink)) {
        out('  evidence: none yet (the drain sends records to the sink a few seconds after a call)');
        continue;
      }
      const [{ readFileSinkRecords }, { verifyEvidenceChain }, { runMcpackCli }] = await Promise.all([
        import('../../src/evidence/file-sink-reader.js'),
        import('../../src/evidence/verify.js'),
        import('../../src/journal/tool.js'),
      ]);
      const records = (await readFileSinkRecords(paths.sink)) as Json[];
      for (const record of records) {
        if (!('principalKey' in record)) continue;
        out(`  evidence  #${String(record.evidenceSeq).padStart(3)} ${String(record.phase).padEnd(11)} ${String(record.tool).padEnd(22)} outcome=${String(record.outcome)} meta=${shortJson(record.meta ?? null, 600)}`);
      }
      // The hash setting is the journal's (`mcpack journal verify --json`, read-only).
      let stdout = '';
      const code = await runMcpackCli(['journal', 'verify', paths.journal, '--json'], {
        stdout: { write: (text: string) => void (stdout += text) },
        stderr: { write: () => undefined },
      });
      const report = JSON.parse(stdout || 'null') as { damage: unknown; settings: Array<{ alg: string; contentKeyId: string; principalKeyId: string }>; evidenceSeq: { last: number } | null } | null;
      const setting = report?.settings?.[0];
      out(`  journal verify: ${code === 0 && report?.damage === null ? 'PASS' : 'FAIL'}`);
      if (code !== 0 || setting === undefined) {
        failed = true;
        continue;
      }
      const chain = verifyEvidenceChain(records, { setting: { alg: setting.alg, contentKeyId: setting.contentKeyId, principalKeyId: setting.principalKeyId } as never });
      const behind = (report?.evidenceSeq?.last ?? 0) - (chain.ok ? (chain.last?.evidenceSeq ?? 0) : 0);
      out(`  evidence chain: ${chain.ok ? 'PASS' : 'FAIL'} (${records.length} records in the sink${behind > 0 ? `; ${behind} still to be sent, run --check again` : ''})`);
      if (!chain.ok || behind > 0) failed = true;
    }
  }
  if (!any) {
    out('no root has run yet');
    return 1;
  }
  return failed ? 1 : 0;
}

function resetCommand(dir: string): number {
  if (!existsSync(dir)) {
    out(`nothing to remove: ${dir} doesn't exist`);
    return 0;
  }
  if (!existsSync(join(dir, MARKER))) {
    out(`refused: ${dir} has no ${MARKER} marker, so this server didn't make it`);
    return 1;
  }
  rmSync(dir, { recursive: true, force: true });
  out(`removed ${dir}`);
  return 0;
}

function printConfig(dir: string): number {
  const plain = /^[A-Za-z0-9._/+-]+$/;
  if (!plain.test(REPO) || !plain.test(dir)) {
    out('refused: the repository path and the deployment directory may hold only letters, digits and . _ / + -');
    out('(no spaces or quotes), so the client entries need no quoting. Move the checkout, or give another --dir.');
    return 1;
  }
  const nvm = existsSync(join(homedir(), '.nvm', 'nvm.sh'));
  const select = nvm ? '. ~/.nvm/nvm.sh >/dev/null && nvm use 22.23.3 >/dev/null && ' : '';
  const line = (role: string): string => `cd ${REPO} && ${select}exec npx --no-install tsx test/harness/rc21a-server.ts ${role} --dir ${dir}`;
  out(`repository: ${REPO}`);
  out(`deployment directory: ${dir}`);
  out(`node selection: ${nvm ? 'nvm, 22.23.3' : `none (no ~/.nvm/nvm.sh); this shell runs node ${process.version}`}`);
  out('');
  const distro = process.env.WSL_DISTRO_NAME;
  const wslArgs = [...(distro === undefined || distro === '' ? [] : ['-d', distro]), '-e', 'bash', '-c'];
  const names = { watch: 'mcpack-meta-watch', enforce: 'mcpack-meta-enforce', control: 'mcpack-meta-control' } as const;
  const roles = { watch: '--gate watch', enforce: '--gate enforce', control: '--control' } as const;
  const entries = (command: string, lead: readonly string[]): Json => ({
    mcpServers: Object.fromEntries((['watch', 'enforce', 'control'] as const).map((key) => [names[key], { command, args: [...lead, line(roles[key])] }])),
  });
  const wsl = distro !== undefined && distro !== '';
  out(`WSL distribution: ${wsl ? distro : '(not in WSL)'}`);
  out('');
  out('1. A client that reads an "mcpServers" JSON file (Claude Desktop, Cursor): merge these entries into "mcpServers":');
  for (const text of JSON.stringify(entries('bash', ['-c']), null, 2).split('\n')) out(`   ${text}`);
  if (wsl) {
    out('');
    out('   A client on Windows starts the server inside WSL: use these entries instead:');
    for (const text of JSON.stringify(entries('wsl.exe', wslArgs), null, 2).split('\n')) out(`   ${text}`);
  }
  out('');
  out('2. Claude Code, from a terminal, one command per server:');
  for (const key of ['watch', 'enforce', 'control'] as const) out(`   claude mcp add ${names[key]} -- bash -c '${line(roles[key])}'`);
  return 0;
}

const USAGE = `Usage: npx tsx test/harness/rc21a-server.ts <role or command> [--dir <path>]

MCPack's live-test server for the _meta design (plan 21A-26; runbook: docs/live-test.md). Run it from the
repository root. No-op tools: nothing is sent or changed anywhere.

Roles (a client's command):
  --gate watch      the gate in watch mode in front of the test upstream
  --gate enforce    the gate in enforce mode (MCPack's test seam) with a separate approver
  --control         the gate-off control: the test upstream straight to the client

Commands (run in a terminal, not by a client):
  --check           what each role recorded: the client, each call's _meta as sent and as the upstream
                    received it, results' _meta keys, progress, and each gate's evidence. Read-only
  --reset           remove the deployment directory
  --print-config    the client entries with this machine's absolute paths
  -h, --help        print this help

Options:
  --dir <path>      the deployment directory (default ~/mcpack-rc21a)
`;

class UsageError extends Error {}

interface Parsed {
  readonly role: 'gate' | 'control' | 'upstream' | 'fake-gate' | 'check' | 'reset' | 'print-config' | 'help';
  readonly dir: string;
  readonly mode?: GateMode;
  readonly log?: string;
  readonly wire?: string;
  readonly fault?: Fault;
}

export function readArguments(argv: readonly string[]): Parsed {
  let values: Record<string, string | boolean | undefined>;
  try {
    ({ values } = parseArgs({
      args: [...argv],
      strict: true,
      allowPositionals: false,
      options: {
        dir: { type: 'string' },
        gate: { type: 'string' },
        control: { type: 'boolean' },
        upstream: { type: 'boolean' },
        'fake-gate': { type: 'string' },
        log: { type: 'string' },
        wire: { type: 'string' },
        check: { type: 'boolean' },
        reset: { type: 'boolean' },
        'print-config': { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    }));
  } catch (error: unknown) {
    throw new UsageError((error as Error).message);
  }
  const dir = typeof values.dir === 'string' ? resolve(values.dir) : DEFAULT_DIR;
  if (values.dir === '') throw new UsageError('--dir must not be empty');
  const roles = (['gate', 'control', 'upstream', 'fake-gate', 'check', 'reset', 'print-config'] as const).filter((name) => values[name] !== undefined && values[name] !== false);
  if (values.help === true) return { role: 'help', dir };
  if (roles.length > 1) throw new UsageError(`give one role or command, not ${roles.map((r) => `--${r}`).join(' and ')}`);
  const role = roles[0];
  if (role === undefined) throw new UsageError('give a role or a command (see --help)');
  if (role === 'gate') {
    if (values.gate !== 'watch' && values.gate !== 'enforce') throw new UsageError('--gate takes watch or enforce');
    return { role, dir, mode: values.gate };
  }
  if (role === 'fake-gate') {
    if (!(FAULTS as readonly string[]).includes(String(values['fake-gate']))) throw new UsageError(`--fake-gate takes one of ${FAULTS.join(', ')}`);
    return { role, dir, fault: values['fake-gate'] as Fault };
  }
  if (role === 'upstream') {
    if (typeof values.log !== 'string' || values.log === '') throw new UsageError('--upstream needs --log=<file>');
    return { role, dir, log: values.log, ...(typeof values.wire === 'string' ? { wire: values.wire } : {}) };
  }
  return { role, dir };
}

async function main(): Promise<number | undefined> {
  let args: Parsed;
  try {
    args = readArguments(process.argv.slice(2));
  } catch (error: unknown) {
    if (!(error instanceof UsageError)) throw error;
    process.stderr.write(`${TAG}: ${error.message}\n\n${USAGE}`);
    return 2;
  }
  switch (args.role) {
    case 'help':
      out(USAGE.trimEnd());
      return 0;
    case 'check':
      return checkCommand(args.dir);
    case 'reset':
      return resetCommand(args.dir);
    case 'print-config':
      return printConfig(args.dir);
    case 'upstream':
      await runUpstream(args.log!, args.wire);
      return undefined;
    case 'control': {
      const paths = rootPaths(args.dir, 'control');
      makeRoot(args.dir, paths);
      await runUpstream(paths.upstreamLog, paths.wire);
      say(`control (the upstream, gate off): ready; root ${paths.root}`);
      return undefined;
    }
    case 'fake-gate':
      await runFakeGate(args.fault!, args.dir);
      return undefined;
    case 'gate':
      try {
        await runGate(args.mode!, args.dir);
      } catch (error: unknown) {
        say(`could not start: ${(error as Error)?.message ?? String(error)}`);
        return 1;
      }
      return undefined;
  }
}

// Run only as a program, never when a test imports the formats.
if (process.argv[1] !== undefined && resolve(process.argv[1]) === SELF) {
  const code = await main();
  if (code !== undefined) process.exit(code);
}
