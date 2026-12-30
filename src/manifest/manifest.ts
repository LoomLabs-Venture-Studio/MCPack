/**
 * The deployment manifest (19-FORMAT-DRAFT §5; board Q3 (b), D-19-07): one
 * JSON file, reviewed like code, that says what the deployment is allowed to
 * be. It holds the deployment ID and configuration generation, the rulebook,
 * the evidence profile, a version for each code hook, and every tool the
 * deployment serves, pinned by digests of its input schema and description.
 *
 * `config.manifest` names the file and its expected hash; the gate refuses to
 * start on any other bytes ({@link sealManifest}), on a rulebook the Phase 18
 * validation refuses, on a tool surface that differs from the pins
 * ({@link checkToolSurface}), and on a code hook without a version
 * ({@link checkHookVersions}).
 *
 * The manifest hash is `sha384:` + lowercase hex over the canonical JSON of
 * the parsed file, so formatting and key order don't change it. The policy
 * hash stays the hash of the rulebook alone (§7).
 *
 * @since v2.0 (Phase 19)
 */
import { createHash } from 'node:crypto';
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { canonicalise, fieldPath, findLoneSurrogate } from '../canonical.js';
import type { Digest } from '../crypto/digest.js';
import { escapeForDisplay, jsonForDisplay } from '../display.js';
import { octal, showPath } from '../enforce/walk.js';
import { KEPT_UPSTREAM_IDS_TEXT, isKeptUpstreamId } from '../http-upstream.js';
import { fullToolName, isServerId, toolNameProblem } from '../upstream-names.js';
import { readCheckedFile } from '../keys/file-provider.js';
import type { FileFinding } from '../keys/file-provider.js';
import { describeValue } from '../roles.js';
import { DEFAULT_MAX_DEPTH, scanRawJson } from '../transport/raw-scan.js';
import type { ManifestConfig, ToolDefinition } from '../types.js';

// ─── Constants ──────────────────────────────────────────────────────────────────

/**
 * The manifest format this release reads (`mcpackManifest`).
 *
 * @since v2.0 (Phase 19)
 */
export const MANIFEST_FORMAT = 1;

/**
 * The largest manifest file accepted: 4 MiB (§5.2).
 *
 * @since v2.0 (Phase 19)
 */
export const MANIFEST_MAX_BYTES = 4 * 1024 * 1024;

/**
 * The code hooks a manifest names a version for (§5.2 `hooks`), each required
 * when that hook is configured as code.
 *
 * @since v2.0 (Phase 19)
 */
export const MANIFEST_HOOKS = ['roleMapping', 'identityResolver', 'personResolver', 'callerStatus', 'riskEngine'] as const;

/**
 * A code hook the manifest names a version for.
 *
 * @since v2.0 (Phase 19)
 */
export type ManifestHook = (typeof MANIFEST_HOOKS)[number];

/** The evidence profiles (ADR-004 decision 14); `'facts'` when the manifest leaves it out. */
const PROFILES = ['minimal', 'facts', 'raw'] as const;

/**
 * The refusal of an inline rulebook in enforce mode outside tests (§11.1; board Q3 (b)).
 *
 * @since v2.0 (Phase 19)
 */
export const UNSEALED_RULEBOOK =
  'MCPack: config.rulebook is inline, but enforce mode needs a sealed rulebook: put it in the manifest and set ' +
  'config.manifest = { file, hash }. Run: mcpack manifest hash <file>.';

/**
 * The refusal of a risk engine in enforce mode, outside tests, without a
 * manifest: its version and the policy hash it decides under are sealed
 * there (§5.3).
 *
 * @since v2.0 (Phase 19)
 */
export const UNSEALED_RISK_ENGINE =
  'MCPack: config.riskEngine is set, but enforce mode needs a sealed manifest: name the engine\'s version in ' +
  'hooks.riskEngine (with "rulebook": null when there is no rulebook) and set config.manifest = { file, hash }. ' +
  'Run: mcpack manifest hash <file>.';

/**
 * The refusal of `config.rulebook` beside `config.manifest`: a sealed
 * deployment's rulebook is the manifest's.
 *
 * @since v2.0 (Phase 19)
 */
export const RULEBOOK_BESIDE_MANIFEST =
  'MCPack: config.rulebook and config.manifest are both set, but a sealed deployment\'s rulebook is the ' +
  'manifest\'s (manifest.rulebook). Remove config.rulebook.';

const TOP_KEYS = ['mcpackManifest', 'deployment', 'evidence', 'hooks', 'rulebook', 'tools'] as const;
const DEPLOYMENT_KEYS = ['id', 'generation'] as const;
const EVIDENCE_KEYS = ['profile'] as const;
const TOOL_KEYS = ['name', 'upstream', 'inputSchema', 'description'] as const;

/** `deployment.id` (§5.2). */
const DEPLOYMENT_ID = /^[A-Za-z0-9._-]{1,64}$/;
/** A tool's upstream: `local`, `wrap`, or a proxy upstream ID (the same rule as `config.upstreams[0].id`). */
const UPSTREAM = /^[a-z][a-z0-9_-]{0,63}$/;
/** A hook version: 1 to 64 printable ASCII characters. */
const HOOK_VERSION = /^[\x20-\x7e]{1,64}$/;
/** A pinned digest: SHA-384 in lowercase hex. */
const SHA384_DIGEST = /^sha384:[0-9a-f]{96}$/;
/** Names refused anywhere in a manifest, as in ingress (ADR-003 §5a). */
const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

// ─── Types ──────────────────────────────────────────────────────────────────────

/**
 * One tool pin (docs/contracts.md §15.2): the tool's name as its server lists it, where it comes from (`'local'` in
 * build mode, `'wrap'` in wrap mode, the upstream's ID in proxy mode), and
 * `sha384` digests of its input schema and description. The rulebook and the roles name a server's tool
 * `<upstream>.<name>` (`fullToolName`).
 *
 * @since v2.0 (Phase 19)
 */
export interface ManifestToolEntry {
  readonly name: string;
  readonly upstream: string;
  readonly inputSchema: Digest;
  readonly description: Digest;
}

/**
 * A validated manifest, frozen, with its defaults filled: `evidence.profile`
 * is `'facts'` and `hooks` is empty when the file leaves them out. `rulebook`
 * is the file's rulebook as written (or `null`); the assembly validates it
 * against the served tools and roles.
 *
 * @since v2.0 (Phase 19)
 */
export interface Manifest {
  readonly mcpackManifest: typeof MANIFEST_FORMAT;
  readonly deployment: { readonly id: string; readonly generation: number };
  readonly evidence: { readonly profile: 'minimal' | 'facts' | 'raw' };
  readonly hooks: Readonly<Partial<Record<ManifestHook, string>>>;
  readonly rulebook: Readonly<Record<string, unknown>> | null;
  readonly tools: readonly ManifestToolEntry[];
}

/**
 * Where a deployment's tools come from (19-FORMAT-DRAFT §5.2): `upstream` is
 * what the manifest pins every served tool under (`'local'` in build mode,
 * `'wrap'` in wrap mode, the upstream's ID in proxy mode); `route`, in proxy
 * mode, is how the upstream is started and the names of the variables it is
 * given.
 *
 * @since v2.0 (Phase 19)
 */
export interface ToolSource {
  readonly upstream: string;
  readonly route?: StdioRoute | HttpRoute;
}

/** Where a stdio upstream's calls go. */
export interface StdioRoute {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: readonly string[];
  readonly cwd?: string;
}

/**
 * Where an HTTP upstream's calls go (21B contracts §5.4): the validated entry without its ID. Only `http` routes have
 * a `transport` member.
 */
export interface HttpRoute {
  readonly transport: 'http';
  readonly url: string;
  readonly headers: readonly { readonly name: string; readonly value: string }[];
  readonly secretHeaders: readonly { readonly name: string; readonly path: string; readonly scheme?: string }[];
  readonly caFile?: string;
  readonly idleTimeoutMs: number;
}

/**
 * A manifest as loaded: the file it came from, its hash and its content.
 *
 * @since v2.0 (Phase 19)
 */
export interface LoadedManifest {
  readonly file: string;
  readonly hash: Digest;
  readonly manifest: Manifest;
}

// ─── Helpers ────────────────────────────────────────────────────────────────────

const q = (value: string): string => JSON.stringify(value);

/**
 * `sha384:` + lowercase hex of SHA-384 over `text` (UTF-8).
 *
 * @since v2.0 (Phase 19)
 */
export function sha384Hex(text: string): Digest {
  return `sha384:${createHash('sha384').update(text, 'utf8').digest('hex')}`;
}

/** `path` plus `key`: `.key` for a plain name, `["key"]` otherwise. */
function childPath(path: string, key: string): string {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? `${path}.${key}` : `${path}[${q(key)}]`;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    for (const key of Object.keys(value)) deepFreeze((value as Record<string, unknown>)[key]);
    Object.freeze(value);
  }
  return value;
}

/** Refusals while reading one file: each names the JSON path and the file. */
class Reader {
  constructor(private readonly where: string) {}

  fail(path: string, message: string): never {
    throw new Error(`MCPack: ${path} ${message} (in the manifest file ${this.where}).`);
  }

  object(value: unknown, path: string, keys: readonly string[], required: readonly string[]): Record<string, unknown> {
    if (!isObject(value)) this.fail(path, `must be an object, but it is ${describeValue(value)}`);
    for (const key of Object.keys(value)) {
      if (!keys.includes(key)) {
        this.fail(path, `has the unknown key ${q(key)}; it accepts ${keys.map(q).join(', ')}`);
      }
    }
    for (const key of required) {
      if (!Object.hasOwn(value, key)) this.fail(path, `is missing ${q(key)}`);
    }
    return value;
  }
}

/**
 * Where the first duplicate or refused key is, in JSON text that parses: the
 * path of the object holding it, the key, and whether it is a duplicate. Keys
 * are compared after unescaping, as the raw scan compares them.
 */
function locateKey(text: string): { readonly path: string; readonly key: string; readonly duplicate: boolean } | undefined {
  interface Frame {
    readonly path: string;
    /** An object's keys so far; undefined for an array. */
    readonly keys: Set<string> | undefined;
    index: number;
    key: string;
  }
  const stack: Frame[] = [];
  let expectKey = false;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      if (expectKey) {
        const frame = stack[stack.length - 1]!;
        const key = JSON.parse(text.slice(i, j + 1)) as string;
        if (FORBIDDEN_KEYS.has(key)) return { path: frame.path, key, duplicate: false };
        if (frame.keys!.has(key)) return { path: frame.path, key, duplicate: true };
        frame.keys!.add(key);
        frame.key = key;
        expectKey = false;
      }
      i = j;
    } else if (c === '{' || c === '[') {
      const parent = stack[stack.length - 1];
      const path =
        parent === undefined
          ? 'manifest'
          : parent.keys !== undefined
            ? childPath(parent.path, parent.key)
            : `${parent.path}[${parent.index}]`;
      stack.push({ path, keys: c === '{' ? new Set() : undefined, index: 0, key: '' });
      expectKey = c === '{';
    } else if (c === '}' || c === ']') {
      stack.pop();
    } else if (c === ',') {
      const frame = stack[stack.length - 1]!;
      if (frame.keys !== undefined) expectKey = true;
      else frame.index += 1;
    }
  }
  /* v8 ignore next -- the raw scan found such a key, and this walk compares keys after unescaping as it does */
  return undefined;
}

// ─── Parsing ────────────────────────────────────────────────────────────────────

/**
 * Parse and validate manifest bytes (§5.2) and compute the manifest hash.
 * `where` names the source in refusals (the quoted file path).
 *
 * Refused, each with `MCPack: …` naming the JSON path and the source:
 * - more than {@link MANIFEST_MAX_BYTES} bytes, bytes that aren't UTF-8, or
 *   text that isn't JSON;
 * - a duplicate key at any depth (compared after unescaping, as ingress does),
 *   a key named `__proto__`, `constructor` or `prototype`, or nesting deeper
 *   than 64 levels;
 * - an unknown key, a missing required key (`mcpackManifest`, `deployment`,
 *   `rulebook`, `tools`), or a value outside its rule: format 1; a deployment
 *   ID of 1 to 64 letters, digits, `.`, `_` or `-`; a positive safe-integer
 *   generation; a known evidence profile; a version of 1 to 64 printable
 *   ASCII characters per known hook; a rulebook object or `null`; and tool
 *   entries with a name, an upstream ID and two `sha384:<hex>` digests, each
 *   (upstream, name) once;
 * - a tool entry that no gate can serve: an upstream ID MCPack keeps, or a name
 *   that `toolNameProblem` refuses.
 *
 * The rulebook's own rules are checked later, against the served tools and
 * roles (`normaliseRulebook`).
 *
 * @since v2.0 (Phase 19)
 */
export function parseManifest(bytes: Uint8Array, where: string): { readonly manifest: Manifest; readonly hash: Digest } {
  const read: Reader = new Reader(where);
  if (bytes.length > MANIFEST_MAX_BYTES) {
    throw new Error(`MCPack: the manifest file ${where} is larger than 4 MiB (${MANIFEST_MAX_BYTES} bytes), the most a manifest may be.`);
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error(`MCPack: the manifest file ${where} isn't valid UTF-8.`);
  }
  const scan = scanRawJson(bytes);
  if (!scan.ok && scan.reason === 'too_deep') {
    throw new Error(`MCPack: the manifest file ${where} nests objects and arrays deeper than ${DEFAULT_MAX_DEPTH} levels.`);
  }
  let parsed: unknown;
  let parseError: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error: unknown) {
    parseError = error;
  }
  if (!scan.ok && scan.reason === 'lone_surrogate') {
    // The field's path when the text parses (D-20-16); never the string itself.
    const lone = parseError === undefined ? findLoneSurrogate(parsed) : undefined;
    if (lone !== undefined) {
      read.fail(
        fieldPath('manifest', lone.path),
        `has ${lone.inName ? 'a key' : 'a string'} with a lone (unpaired) UTF-16 surrogate escape, which canonical JSON (RFC 8785) refuses`,
      );
    }
    throw new Error(
      `MCPack: the manifest file ${where} has a string with a lone (unpaired) UTF-16 surrogate escape, which canonical JSON (RFC 8785) refuses.`,
    );
  }
  if (parseError !== undefined) {
    throw new Error(`MCPack: the manifest file ${where} isn't valid JSON (${(parseError as Error).message}).`);
  }
  if (!scan.ok) {
    const found = locateKey(text) ?? { path: 'manifest', key: '', duplicate: scan.reason === 'duplicate_key' };
    read.fail(
      found.path,
      found.duplicate
        ? `has the key ${q(found.key)} twice; a manifest names each key once`
        : `has the key ${q(found.key)}, a name refused anywhere in a manifest`,
    );
  }

  const top = read.object(parsed, 'manifest', TOP_KEYS, ['mcpackManifest', 'deployment', 'rulebook', 'tools']);
  if (top.mcpackManifest !== MANIFEST_FORMAT) {
    read.fail('manifest.mcpackManifest', `must be ${MANIFEST_FORMAT}, but it is ${describeValue(top.mcpackManifest)}`);
  }

  const deployment = read.object(top.deployment, 'manifest.deployment', DEPLOYMENT_KEYS, DEPLOYMENT_KEYS);
  if (typeof deployment.id !== 'string' || !DEPLOYMENT_ID.test(deployment.id)) {
    read.fail('manifest.deployment.id', `must be 1 to 64 letters, digits, ".", "_" or "-", but it is ${describeValue(deployment.id)}`);
  }
  const generation = deployment.generation;
  if (typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 1) {
    read.fail(
      'manifest.deployment.generation',
      `must be a positive integer, raised with every configuration change, but it is ${describeValue(generation)}`,
    );
  }

  let profile: Manifest['evidence']['profile'] = 'facts';
  if (top.evidence !== undefined) {
    const evidence = read.object(top.evidence, 'manifest.evidence', EVIDENCE_KEYS, []);
    if (evidence.profile !== undefined) {
      if (!PROFILES.includes(evidence.profile as Manifest['evidence']['profile'])) {
        read.fail('manifest.evidence.profile', `must be "minimal", "facts" or "raw", but it is ${describeValue(evidence.profile)}`);
      }
      profile = evidence.profile as Manifest['evidence']['profile'];
    }
  }

  const hooks: Partial<Record<ManifestHook, string>> = {};
  if (top.hooks !== undefined) {
    const raw = read.object(top.hooks, 'manifest.hooks', MANIFEST_HOOKS, []);
    for (const hook of MANIFEST_HOOKS) {
      const version = raw[hook];
      if (version === undefined) continue;
      if (typeof version !== 'string' || !HOOK_VERSION.test(version)) {
        read.fail(`manifest.hooks.${hook}`, `must be a version of 1 to 64 printable ASCII characters, but it is ${describeValue(version)}`);
      }
      hooks[hook] = version;
    }
  }

  if (top.rulebook !== null && !isObject(top.rulebook)) {
    read.fail('manifest.rulebook', `must be a rulebook object, or null without a rulebook, but it is ${describeValue(top.rulebook)}`);
  }

  if (!Array.isArray(top.tools)) read.fail('manifest.tools', `must be an array of tool entries, but it is ${describeValue(top.tools)}`);
  const seen = new Map<string, string>();
  const tools = (top.tools as unknown[]).map((raw, i): ManifestToolEntry => {
    const path = `manifest.tools[${i}]`;
    const entry = read.object(raw, path, TOOL_KEYS, TOOL_KEYS);
    if (typeof entry.name !== 'string' || entry.name === '') {
      read.fail(`${path}.name`, `must be a tool name, but it is ${describeValue(entry.name)}`);
    }
    if (typeof entry.upstream !== 'string' || !UPSTREAM.test(entry.upstream)) {
      read.fail(
        `${path}.upstream`,
        `must be "local" (build mode), "wrap" (wrap mode) or the proxy upstream's ID, but it is ${describeValue(entry.upstream)}`,
      );
    }
    // A pin that no gate can serve. Under `local` and `wrap` a name over 128 bytes isn't one: build and wrap mode serve it.
    if (isServerId(entry.upstream) && isKeptUpstreamId(entry.upstream)) {
      read.fail(`${path}.upstream`, `can't be ${q(entry.upstream)}: ${KEPT_UPSTREAM_IDS_TEXT}`);
    }
    const problem = toolNameProblem(entry.upstream, entry.name, isServerId(entry.upstream) ? undefined : Infinity);
    if (problem !== undefined) read.fail(`${path}.name`, problem);
    for (const field of ['inputSchema', 'description'] as const) {
      if (typeof entry[field] !== 'string' || !SHA384_DIGEST.test(entry[field])) {
        read.fail(`${path}.${field}`, `must be a sha384 digest (sha384: and 96 lowercase hex digits), but it is ${describeValue(entry[field])}`);
      }
    }
    const key = q(`${entry.upstream}\u0000${entry.name}`);
    const first = seen.get(key);
    if (first !== undefined) {
      read.fail(path, `pins tool ${q(entry.name)} from upstream ${q(entry.upstream)} again (first at ${first})`);
    }
    seen.set(key, path);
    return {
      name: entry.name,
      upstream: entry.upstream,
      inputSchema: entry.inputSchema as Digest,
      description: entry.description as Digest,
    };
  });

  const manifest: Manifest = deepFreeze({
    mcpackManifest: MANIFEST_FORMAT,
    deployment: { id: deployment.id as string, generation: generation as number },
    evidence: { profile },
    hooks,
    rulebook: top.rulebook as Manifest['rulebook'],
    tools,
  });
  return Object.freeze({ manifest, hash: sha384Hex(canonicalise(parsed)) });
}

/**
 * The refusal for a manifest the gate can't trust in enforce mode (21A-12b; draft §1.4 "Each path"): it names the
 * check that judges the same thing, `owner` or `mode`, with that check's own detail (§1.6).
 */
function untrustedManifest(file: string, finding: FileFinding): string {
  const shown = showPath(file);
  const [id, detail] =
    finding.kind === 'mode'
      ? (['mode', `${shown} has mode ${octal(finding.mode)}; it must have no group or other access`] as const)
      : finding.kind === 'owner'
        ? (['owner', `${shown} belongs to user ${finding.uid}, not user ${process.getuid?.() ?? 'unknown'}`] as const)
        : (['owner', `${shown} is a symbolic link`] as const);
  return `MCPack: the manifest file fails the enforce check ${id}: ${detail}.`;
}

/**
 * At most `MANIFEST_MAX_BYTES + 1` bytes of `file`: one more than allowed is enough to refuse. In enforce mode
 * (`strict`) the file is opened `O_NOFOLLOW` and its descriptor checked by `fstat` before it is read, as the key
 * file is: a regular file, this user's, with no group or other access.
 */
function readBounded(file: string, strict: boolean): Uint8Array {
  const where = q(file);
  if (strict) {
    let read: ReturnType<typeof readCheckedFile>;
    try {
      read = readCheckedFile(file, { maxBytes: MANIFEST_MAX_BYTES });
    } catch (error: unknown) {
      throw new Error(`MCPack: the manifest file ${where} can't be read (${(error as NodeJS.ErrnoException).code ?? 'error'}).`);
    }
    if ('bytes' in read) return read.bytes;
    if (read.kind === 'type') throw new Error(`MCPack: the manifest file ${where} isn't a regular file.`);
    throw new Error(untrustedManifest(file, read));
  }
  let fd: number;
  try {
    fd = openSync(file, 'r');
  } catch (error: unknown) {
    throw new Error(`MCPack: the manifest file ${where} can't be read (${(error as NodeJS.ErrnoException).code ?? 'error'}).`);
  }
  try {
    if (!fstatSync(fd).isFile()) throw new Error(`MCPack: the manifest file ${where} isn't a regular file.`);
    const buffer = Buffer.alloc(MANIFEST_MAX_BYTES + 1);
    let length = 0;
    for (;;) {
      const n = readSync(fd, buffer, length, buffer.length - length, null);
      length += n;
      if (n === 0 || length === buffer.length) break;
    }
    return buffer.subarray(0, length);
  } finally {
    closeSync(fd);
  }
}

/**
 * Read and validate a manifest file ({@link parseManifest}). Reads at most
 * 4 MiB and one byte. With `enforce` (21A-12b) the file is also held to the key file's checks: opened without
 * following a link, and its descriptor a regular file of this user's with no group or other access.
 *
 * @since v2.0 (Phase 19)
 */
export function loadManifest(file: string, options: { readonly enforce?: boolean } = {}): LoadedManifest {
  const { manifest, hash } = parseManifest(readBounded(file, options.enforce === true), q(file));
  return Object.freeze({ file, hash, manifest });
}

// ─── Sealing ────────────────────────────────────────────────────────────────────

/**
 * `config.manifest` (§6.1), validated: an object with only `file`, an
 * absolute path, and `hash`, a `sha384:<hex>` digest. Undefined when left out.
 *
 * @since v2.0 (Phase 19)
 */
export function readManifestConfig(value: unknown): ManifestConfig | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value)) {
    throw new Error(`MCPack: config.manifest must be an object { file, hash }, but it is ${describeValue(value)}.`);
  }
  for (const key of Object.keys(value)) {
    if (key !== 'file' && key !== 'hash') {
      throw new Error(`MCPack: config.manifest has the unknown key ${q(key)}; it accepts "file", "hash".`);
    }
  }
  const file = Object.hasOwn(value, 'file') ? value.file : undefined;
  const hash = Object.hasOwn(value, 'hash') ? value.hash : undefined;
  if (typeof file !== 'string' || file === '' || file.includes('\u0000')) {
    throw new Error(`MCPack: config.manifest.file must name the manifest file, but it is ${describeValue(file)}.`);
  }
  if (!isAbsolute(file)) throw new Error(`MCPack: config.manifest.file must be an absolute path, but it is ${q(file)}.`);
  if (typeof hash !== 'string' || !SHA384_DIGEST.test(hash)) {
    throw new Error(
      'MCPack: config.manifest.hash must be the manifest\'s hash as mcpack manifest hash prints it ' +
        `(sha384: and 96 lowercase hex digits), but it is ${describeValue(hash)}.`,
    );
  }
  return Object.freeze({ file, hash: hash as Digest });
}

/**
 * Load the manifest `config` names and refuse it unless its hash is
 * `config.hash` (§5.4 steps 1 and 2; SC3 "a mismatched policy hash stops
 * startup").
 *
 * @since v2.0 (Phase 19)
 */
export function sealManifest(config: ManifestConfig, options: { readonly enforce?: boolean } = {}): LoadedManifest {
  const loaded = loadManifest(config.file, options);
  if (loaded.hash !== config.hash) {
    throw new Error(
      `MCPack: the manifest's hash is ${loaded.hash} but config.manifest.hash is ${config.hash}. ` +
        'If the change was reviewed, update config.manifest.hash.',
    );
  }
  return loaded;
}

/**
 * The pin for one served tool (§5.2): `inputSchema` is the `sha384` of the
 * canonical JSON of the schema as the server declares it (its JSON form, so
 * `undefined` members are left out; a tool without a schema pins `null`),
 * `description` the `sha384` of the description's UTF-8 bytes (`""` when
 * absent). Taken from the tool definitions MCPack read, before it adds
 * `plan_handle` to any advertised schema. {@link manifestToolPins} is the
 * same computation for a list, validated first.
 *
 * @since v2.0 (Phase 19)
 */
export function manifestToolEntry(
  tool: Pick<ToolDefinition, 'name' | 'description'> & { readonly inputSchema?: unknown },
  upstream: string,
): ManifestToolEntry {
  let wire: unknown;
  try {
    wire = JSON.parse(JSON.stringify(tool.inputSchema ?? null));
  } catch {
    throw new Error(`MCPack: tool ${jsonForDisplay(tool.name)} has an inputSchema that isn't JSON, so the manifest can't pin it.`);
  }
  const lone = findLoneSurrogate(wire);
  if (lone !== undefined) {
    throw new Error(
      `MCPack: tool ${jsonForDisplay(tool.name)} has ${lone.inName ? 'a key' : 'a string'} with a lone (unpaired) UTF-16 surrogate at ` +
        `${fieldPath('inputSchema', lone.path)}, which canonical JSON (RFC 8785) refuses, so the manifest can't pin it.`,
    );
  }
  return Object.freeze({
    name: tool.name,
    upstream,
    inputSchema: sha384Hex(canonicalise(wire)),
    description: sha384Hex(tool.description ?? ''),
  });
}

/**
 * Whether `value` is an upstream a manifest pins tools under: `local`,
 * `wrap`, or a proxy upstream ID (a lowercase letter, then up to 63 lowercase
 * letters, digits, `-` or `_`; `config.upstreams[0].id`'s rule).
 *
 * @since v2.0 (Phase 20)
 */
export function isManifestUpstream(value: unknown): value is string {
  return typeof value === 'string' && UPSTREAM.test(value);
}

/** A value's kind for a refusal, never the value itself. */
function kindOf(value: unknown): string {
  if (value === null || value === undefined) return String(value);
  if (Array.isArray(value)) return 'an array';
  if (value === '') return 'an empty string';
  return typeof value === 'object' ? 'an object' : `a ${typeof value}`;
}

/** A refusal of {@link manifestToolPins}. */
function pinRefusal(message: string): Error {
  return new Error(`MCPack: ${message}.`);
}

/**
 * The manifest's `tools` entries for a list of tools **[PUBLIC, STABLE]**
 * (docs/contracts.md §15.2): the pins startup computes for them,
 * for build mode (`'local'`: each configured tool) and wrap mode (`'wrap'`:
 * the wrapped server's `tools/list`, gathered over every page). Proxy mode's
 * pins come from `mcpack manifest pins`, which starts the upstream.
 *
 * `tools` is the `tools/list` wire form, `{ name, description?, inputSchema?
 * }`: `(await client.listTools()).tools` as it comes (the SDK's `Tool` type
 * fits), or build mode's definitions. Other members are ignored, and each
 * member is read once. The schema is the JSON Schema the server declares, not
 * a zod definition.
 *
 * Each entry has the name as the server lists it, never with its ID in front,
 * and is {@link manifestToolEntry}'s, with the schema before MCPack
 * adds `plan_handle`; the result is sorted by name in UTF-16 code-unit order
 * (as canonical JSON sorts keys) and frozen. Every entry is one a deployment
 * can start with: `loadManifest` accepts it, and startup doesn't refuse its
 * name.
 *
 * Refused with `MCPack: …`, naming the tool by its index (`tools[3]`) and
 * never repeating a value:
 * - `upstream` isn't `local`, `wrap` or a valid upstream ID (`prototype`,
 *   `constructor` and every ID that starts with `mcpack` are kept);
 * - `tools` isn't an array, or one of them isn't an object or can't be read;
 * - a name that isn't a non-empty string of at most 128 bytes in UTF-8
 *   (`toolNameBytes`; a server's with its ID and a dot in front) without a
 *   lone surrogate;
 * - a name that is an `Object.prototype` member name (a rulebook can't name
 *   it) or, under `local` and `wrap`, one of the standard surface's
 *   (`search_tools`, `declare_intent`, `call_tool`);
 * - a name with a `*` or, under a server's ID, an invisible, control or BiDi
 *   character;
 * - a name listed twice;
 * - a description that isn't a string, when given;
 * - a schema that isn't an object, when given (startup refuses one);
 * - a schema that isn't JSON (NaN or an infinity included), or has a lone
 *   surrogate (canonical JSON, RFC 8785, refuses one).
 *
 * @param tools - The tools, as `tools/list` lists them
 * @param upstream - `'local'` (build mode), `'wrap'` (wrap mode) or the proxy upstream's ID
 * @returns The manifest's `tools` entries, sorted by name
 * @since v2.0 (Phase 20)
 */
export function manifestToolPins(
  tools: readonly { readonly name: string; readonly description?: string; readonly inputSchema?: unknown }[],
  upstream: string,
): readonly ManifestToolEntry[] {
  if (!isManifestUpstream(upstream)) {
    throw pinRefusal(
      'upstream must be "local" (build mode), "wrap" (wrap mode) or a proxy upstream\'s ID: a lowercase letter, ' +
        'then up to 63 lowercase letters, digits, "-" or "_"',
    );
  }
  // `local` and `wrap` are build and wrap mode's own pin sources; every other kept ID is no upstream's.
  if (isServerId(upstream) && isKeptUpstreamId(upstream)) {
    throw pinRefusal(`upstream can't be ${q(upstream)}: ${KEPT_UPSTREAM_IDS_TEXT}`);
  }
  if (!Array.isArray(tools)) throw pinRefusal(`tools must be an array of tools as tools/list lists them, but it is ${kindOf(tools)}`);
  const first = new Map<string, number>();
  const entries: ManifestToolEntry[] = [];
  for (let index = 0; index < tools.length; index += 1) {
    const at = `tools[${index}]`;
    let tool: unknown;
    let name: unknown;
    let description: unknown;
    let schema: unknown;
    try {
      // A hole is not read through Array.prototype; a getter or Proxy trap that throws is not repeated.
      tool = Object.hasOwn(tools, index) ? tools[index] : undefined;
      if (isObject(tool)) ({ name, description, inputSchema: schema } = tool);
    } catch {
      throw pinRefusal(`${at} could not be read`);
    }
    if (!isObject(tool)) throw pinRefusal(`${at} must be a tool object { name, description?, inputSchema? }, but it is ${kindOf(tool)}`);
    if (typeof name !== 'string' || name === '') throw pinRefusal(`${at}.name must be a non-empty string, but it is ${kindOf(name)}`);
    const problem = toolNameProblem(upstream, name);
    if (problem !== undefined) throw pinRefusal(`${at}.name ${problem}`);
    const earlier = first.get(name);
    if (earlier !== undefined) throw pinRefusal(`${at}.name is also the name of tools[${earlier}]; each tool is listed once`);
    first.set(name, index);
    if (description !== undefined && typeof description !== 'string') {
      throw pinRefusal(`${at}.description must be a string when given, but it is ${kindOf(description)}`);
    }
    // Startup's tool snapshot refuses a schema that isn't an object (`snapshotToolDefinitions`), so no pin is made for one.
    if (schema !== undefined && (typeof schema !== 'object' || schema === null || Array.isArray(schema))) {
      throw pinRefusal(`${at}.inputSchema must be an object when given, but it is ${kindOf(schema)}`);
    }
    // The schema's JSON form, taken once; manifestToolEntry takes the same form of it again, unchanged. JSON.stringify
    // writes NaN and the infinities as null: the replacer sees each value as written (after any toJSON), so one is
    // refused, never pinned as null.
    let wire: unknown;
    let nonFinite = false;
    try {
      const text = JSON.stringify(schema ?? null, (_key, value: unknown) => {
        const number = typeof value === 'number' ? value : value instanceof Number ? value.valueOf() : undefined;
        if (number !== undefined && !Number.isFinite(number)) nonFinite = true;
        return value;
      });
      wire = JSON.parse(text);
    } catch {
      throw pinRefusal(`${at}.inputSchema isn't JSON, so the manifest can't pin it`);
    }
    if (nonFinite) {
      throw pinRefusal(`${at}.inputSchema isn't JSON: it holds a number that isn't finite (NaN or an infinity), so the manifest can't pin it`);
    }
    const lone = findLoneSurrogate(wire);
    if (lone !== undefined) {
      throw pinRefusal(
        `${at}.inputSchema has ${lone.inName ? 'a key' : 'a string'} with a lone (unpaired) UTF-16 surrogate, which canonical JSON ` +
          '(RFC 8785) refuses, so the manifest can\'t pin it',
      );
    }
    entries.push(manifestToolEntry({ name, ...(description === undefined ? {} : { description }), inputSchema: wire }, upstream));
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return Object.freeze(entries);
}

/** A tool name, quoted, with every invisible character visible. */
function shownName(name: string): string {
  // Between JSON's own backslashes, so that none is doubled.
  return q(name).split('\\').map(escapeForDisplay).join('\\');
}

/** What one source serves, under the names it gave its tools. */
export interface PinnedTools {
  readonly upstream: string;
  readonly tools: readonly ToolDefinition[];
}

/**
 * Compare the manifest's `tools` with the tools actually served (§5.4 step
 * 4): `config.tools` in build mode (upstream `'local'`), the wrapped server's
 * startup list in wrap mode (`'wrap'`), each upstream's in proxy mode (its
 * ID), each with the name its server gave it, as a pin has it; the words name
 * a tool as the rulebook does. A served tool missing from the manifest, a pinned tool not served, and
 * a changed input schema or description each refuse startup; the message
 * lists every drifted entry, each with the entry to paste (or remove) after
 * review. A name is the server's own text (a remote server's, in proxy mode):
 * it is shown escaped, and the entry keeps it as JSON escapes.
 *
 * @since v2.0 (Phase 19)
 */
export function checkToolSurface(manifest: Manifest, sources: readonly PinnedTools[]): void {
  const pins = new Map(manifest.tools.map((pin) => [`${pin.upstream}\u0000${pin.name}`, pin]));
  const served = new Set<string>();
  const drift: string[] = [];
  for (const { upstream, tool } of sources.flatMap(({ upstream, tools }) => tools.map((tool) => ({ upstream, tool })))) {
    const entry = manifestToolEntry(tool, upstream);
    const id = `${upstream}\u0000${tool.name}`;
    served.add(id);
    const pin = pins.get(id);
    const named = `tool ${shownName(fullToolName(upstream, tool.name))} from upstream ${q(upstream)}`;
    if (pin === undefined) {
      drift.push(`${named} isn't in the manifest. After review, add this manifest entry: ${jsonForDisplay(entry)}`);
      continue;
    }
    const changes: string[] = [];
    if (pin.inputSchema !== entry.inputSchema) {
      changes.push(`an input schema digest ${entry.inputSchema} but the manifest pins ${pin.inputSchema}`);
    }
    if (pin.description !== entry.description) {
      changes.push(`a description digest ${entry.description} but the manifest pins ${pin.description}`);
    }
    if (changes.length > 0) {
      drift.push(`${named} has ${changes.join(', and ')}. After review, use this manifest entry: ${jsonForDisplay(entry)}`);
    }
  }
  for (const pin of manifest.tools) {
    if (served.has(`${pin.upstream}\u0000${pin.name}`)) continue;
    drift.push(
      `the manifest pins tool ${shownName(fullToolName(pin.upstream, pin.name))} from upstream ${q(pin.upstream)}, which this deployment doesn't serve. ` +
        `After review, remove this manifest entry: ${jsonForDisplay(pin)}`,
    );
  }
  if (drift.length === 1) throw new Error(`MCPack: tool surface drift: ${drift[0]}`);
  if (drift.length > 1) throw new Error(`MCPack: tool surface drift in ${drift.length} entries:\n  ${drift.join('\n  ')}`);
}

/**
 * Refuse a code hook the manifest names no version for (§5.4 step 5): each
 * `{ hook, where }` is a hook configured as code and the config path that
 * configures it.
 *
 * @since v2.0 (Phase 19)
 */
export function checkHookVersions(
  manifest: Manifest,
  code: readonly { readonly hook: ManifestHook; readonly where: string }[],
): void {
  for (const { hook, where } of code) {
    if (manifest.hooks[hook] === undefined) {
      throw new Error(`MCPack: ${where} is code, so the manifest must name its version in hooks.${hook}.`);
    }
  }
}
