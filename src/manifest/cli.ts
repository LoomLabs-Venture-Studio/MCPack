/**
 * `mcpack manifest hash` and `mcpack manifest check` (19-FORMAT-DRAFT §5.6,
 * §9; D-19-07, D-19-31; plan 19-10).
 *
 * - **`hash <file>`** reads the file as the gate does ({@link parseManifest}:
 *   at most 4 MiB, strict UTF-8, the raw scan, §5.2's structure) and gives
 *   its hash: `sha384:` + hex over the canonical JSON, so formatting and key
 *   order don't change it. It is the value `config.manifest.hash` must hold.
 * - **`check <file>`** does the same, then the rulebook's checks that need no
 *   tool schemas ({@link checkRulebookShape}), and summarises the manifest:
 *   its hash, deployment ID and generation, evidence profile, tool count,
 *   rulebook and hook versions.
 *
 * What `check` can't see offline, startup still checks: the rulebook against
 * the served tools' input schemas and the roles, and the pins against the
 * tools actually served (§5.4).
 *
 * Both return an outcome; the `mcpack` command (`src/journal/tool.ts`) prints
 * it and picks the exit code: `invalid` is 3, `io` is 4. Text is returned as
 * is: the command escapes every line it prints for the terminal, since a
 * manifest may hold any string in its rulebook and a path any character.
 *
 * @since v2.0 (Phase 19)
 */
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { describeValue, isPrototypeMemberName } from '../roles.js';
import { fullNameHint, fullToolName } from '../upstream-names.js';
import { MANIFEST_MAX_BYTES, parseManifest, type Manifest } from './manifest.js';

/**
 * What a manifest command found: the lines to print (and, for `check`, the
 * `--json` object), or why the file was refused: `invalid` for its content,
 * `io` when it couldn't be read. Messages have no `MCPack: ` prefix. Nothing
 * is escaped: the caller escapes what it prints.
 *
 * @since v2.0 (Phase 19)
 */
export type ManifestOutcome =
  | { readonly status: 'ok'; readonly text: readonly string[]; readonly json: ManifestCheckJson | null }
  | { readonly status: 'invalid' | 'io'; readonly message: string };

/**
 * `mcpack manifest check --json` **[PUBLIC, STABLE]** (19-FORMAT-DRAFT §9).
 *
 * @since v2.0 (Phase 19)
 */
export interface ManifestCheckJson {
  /** The manifest hash, for `config.manifest.hash`. */
  readonly hash: string;
  readonly deployment: { readonly id: string; readonly generation: number };
  /** The evidence profile (`'facts'` when the file leaves it out). */
  readonly profile: 'minimal' | 'facts' | 'raw';
  /** Tools pinned. */
  readonly tools: number;
  /** The rulebook's version and number of tool rules; `null` without a rulebook. */
  readonly rulebook: { readonly version: number; readonly rules: number } | null;
  /** The version of each code hook the manifest names. */
  readonly hooks: Readonly<Record<string, string>>;
}

/**
 * The keys of `manifest check --json`, in order.
 *
 * @since v2.0 (Phase 19)
 */
export const MANIFEST_CHECK_JSON_KEYS: readonly string[] = Object.freeze(['hash', 'deployment', 'profile', 'tools', 'rulebook', 'hooks']);

/** The rulebook's top-level keys (the Phase 18 `Rulebook`, as `normaliseRulebook` reads it). */
const RULEBOOK_KEYS: readonly string[] = Object.freeze(['version', 'tools', 'planCaps', 'planApproverRole', 'rollingCaps', 'admission']);

const PREFIX = 'MCPack: ';

const q = (value: string): string => JSON.stringify(value);

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A refusal's text without the library's prefix. */
function messageOf(error: unknown): string {
  const message = (error as Error).message;
  return message.startsWith(PREFIX) ? message.slice(PREFIX.length) : message;
}

/**
 * At most `MANIFEST_MAX_BYTES + 1` bytes of `file` (one more than allowed is
 * enough to refuse), or why it can't be: missing or unreadable (`io`), or not
 * a regular file (`invalid`). A read error after opening is thrown as Node's
 * error, which the command reports as an I/O error.
 */
function readBounded(file: string): Uint8Array | Exclude<ManifestOutcome, { status: 'ok' }> {
  const where = q(file);
  let fd: number;
  try {
    fd = openSync(file, 'r');
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException).code ?? 'error';
    return { status: 'io', message: `the manifest file ${where} can't be read (${code})` };
  }
  try {
    if (!fstatSync(fd).isFile()) return { status: 'invalid', message: `the manifest file ${where} isn't a regular file` };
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
 * The rulebook checks that need no tool schemas and no roles (§9 `manifest
 * check`), in `normaliseRulebook`'s words and paths: only its known keys;
 * `version` 1; `tools` an object whose every key is the full name of a tool the
 * manifest pins ({@link fullToolName}) and every value an object;
 * `planApproverRole` a non-empty string; and
 * `planCaps`, `rollingCaps` and `admission`, when present, an object, an
 * array and an object. A `null` rulebook passes. Throws `MCPack: <path> …
 * (in the manifest file <where>).` at the first problem.
 *
 * Each rule's own fields (measures, targets, holds, conditions) are checked
 * against its tool's input schema, and every role name against the roles, at
 * startup (§5.4 step 3).
 *
 * @since v2.0 (Phase 19)
 */
export function checkRulebookShape(manifest: Manifest, where: string): void {
  const rulebook = manifest.rulebook;
  if (rulebook === null) return;
  const fail = (path: string, message: string): never => {
    throw new Error(`${PREFIX}${path} ${message} (in the manifest file ${where}).`);
  };
  const path = 'manifest.rulebook';
  for (const key of Object.keys(rulebook)) {
    if (!RULEBOOK_KEYS.includes(key)) fail(path, `has the unknown key ${q(key)}; it accepts ${RULEBOOK_KEYS.map(q).join(', ')}`);
  }
  if (rulebook.version !== 1) fail(`${path}.version`, `must be 1, but it is ${describeValue(rulebook.version)}`);
  const tools = rulebook.tools;
  if (!isObject(tools)) fail(`${path}.tools`, `must be an object, but it is ${describeValue(tools)}`);
  const pinned = new Set(manifest.tools.map((tool) => fullToolName(tool.upstream, tool.name)));
  for (const name of Object.keys(tools as Record<string, unknown>)) {
    const tpath = `${path}.tools[${q(name)}]`;
    if (isPrototypeMemberName(name)) fail(tpath, `is not allowed: ${q(name)} is an Object.prototype member name and cannot be a tool name`);
    if (!pinned.has(name)) {
      fail(tpath, `is a rule for ${q(name)}, which is not a tool the manifest pins${fullNameHint(name, manifest.tools.map((tool) => tool.upstream), pinned)}`);
    }
    const rule = (tools as Record<string, unknown>)[name];
    if (!isObject(rule)) fail(tpath, `must be an object, but it is ${describeValue(rule)}`);
  }
  const approver = rulebook.planApproverRole;
  if (approver === undefined) {
    fail(`${path}.planApproverRole`, 'is missing; a plan hold for a tool without its own hold would have no approver');
  }
  if (typeof approver !== 'string' || approver === '') {
    fail(`${path}.planApproverRole`, `must be a non-empty string, but it is ${describeValue(approver)}`);
  }
  if (rulebook.planCaps !== undefined && !isObject(rulebook.planCaps)) {
    fail(`${path}.planCaps`, `must be an object, but it is ${describeValue(rulebook.planCaps)}`);
  }
  if (rulebook.rollingCaps !== undefined && !Array.isArray(rulebook.rollingCaps)) {
    fail(`${path}.rollingCaps`, `must be an array, but it is ${describeValue(rulebook.rollingCaps)}`);
  }
  if (rulebook.admission !== undefined && !isObject(rulebook.admission)) {
    fail(`${path}.admission`, `must be an object, but it is ${describeValue(rulebook.admission)}`);
  }
}

/** Reads and validates `file`; with `shape`, the rulebook's shape too. */
function load(file: string, shape: boolean): { readonly manifest: Manifest; readonly hash: string } | Exclude<ManifestOutcome, { status: 'ok' }> {
  const bytes = readBounded(file);
  if (!(bytes instanceof Uint8Array)) return bytes;
  try {
    const parsed = parseManifest(bytes, q(file));
    if (shape) checkRulebookShape(parsed.manifest, q(file));
    return parsed;
  } catch (error: unknown) {
    return { status: 'invalid', message: messageOf(error) };
  }
}

/**
 * `mcpack manifest hash <file>`: the file's structure validated as the gate
 * reads it, and its hash, one line.
 *
 * @since v2.0 (Phase 19)
 */
export function manifestHash(file: string): ManifestOutcome {
  const loaded = load(file, false);
  if ('status' in loaded) return loaded;
  return { status: 'ok', text: [loaded.hash], json: null };
}

/**
 * `mcpack manifest check <file>`: as {@link manifestHash}, plus
 * {@link checkRulebookShape}, with a summary (text) and
 * {@link ManifestCheckJson} (`--json`).
 *
 * @since v2.0 (Phase 19)
 */
export function manifestCheck(file: string): ManifestOutcome {
  const loaded = load(file, true);
  if ('status' in loaded) return loaded;
  const { manifest, hash } = loaded;
  const rulebook = manifest.rulebook;
  const rules = rulebook === null ? 0 : Object.keys(rulebook.tools as Record<string, unknown>).length;
  const json: ManifestCheckJson = {
    hash,
    deployment: { id: manifest.deployment.id, generation: manifest.deployment.generation },
    profile: manifest.evidence.profile,
    tools: manifest.tools.length,
    rulebook: rulebook === null ? null : { version: 1, rules },
    hooks: { ...manifest.hooks },
  };
  const upstreams = new Map<string, number>();
  for (const tool of manifest.tools) upstreams.set(tool.upstream, (upstreams.get(tool.upstream) ?? 0) + 1);
  const byUpstream = [...upstreams].map(([upstream, n]) => `${upstream}: ${n}`).join(', ');
  const hooks = Object.entries(manifest.hooks).map(([hook, version]) => `${hook} ${version}`);
  const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;
  const text = [
    `manifest: ${hash}`,
    `deployment: ${manifest.deployment.id}, generation ${manifest.deployment.generation}`,
    `evidence profile: ${manifest.evidence.profile}`,
    `tools: ${manifest.tools.length}${manifest.tools.length === 0 ? '' : ` (${byUpstream})`}`,
    rulebook === null
      ? 'rulebook: none'
      : `rulebook: version 1, ${plural(rules, 'tool rule', 'tool rules')}, plan approver role ${q(rulebook.planApproverRole as string)}`,
    `hooks: ${hooks.length === 0 ? 'none' : hooks.join(', ')}`,
    'Startup also checks the rulebook against the served tools and the roles, and the pins against the tools served.',
  ];
  return { status: 'ok', text, json };
}
