/**
 * `config.enforce` (21A-09a; contracts draft §0.3 and §1.2): the one switch between watch and enforce mode, read once
 * at startup, in both modes, into a frozen copy. Only its shape and bounds are judged here; what its values mean (the
 * launch-sensitive names, the Node option allow-list) is the checks' business (21A-11 to 14).
 *
 * @since v2.0 (Phase 21)
 */
import { hasLoneSurrogate } from '../canonical.js';
import type { GateMode } from '../contracts.js';
import { describeValue } from '../roles.js';

/**
 * `config.enforce` as read: the statements of `declaration` may be any boolean (a statement that isn't `true` is the
 * `declaration` check's failure, so the report can name it, not a configuration error), and `declaration` itself may be
 * missing for the same reason (draft §1.4, `declaration`: "Not given, or a statement not `true`").
 *
 * @since v2.0 (Phase 21)
 */
export interface EnforceSnapshot {
  readonly launcher: {
    /** Always given by `config.enforce`; only `mcpack enforce check` (21A-15) may leave it out, when `--wrapper` isn't given. */
    readonly wrapper?: string;
    readonly serviceFile?: string;
    readonly cwd: string;
    readonly command: readonly string[];
    readonly env: Readonly<Record<string, string>>;
  };
  readonly paths?: readonly string[];
  readonly upstreamCode?: readonly string[];
  readonly declaration?: Readonly<Partial<Record<DeclarationName, boolean>>>;
}

/** The statements of `config.enforce.declaration`, in the draft's order. */
export const DECLARATION_NAMES = [
  'noAgentRunsAsGateUser',
  'agentCannotBecomeGateUser',
  'startedOnlyThroughLauncher',
  'toolsCannotActAsGateUser',
  'approvalsFromElsewhere',
  'windowsSideTrusted',
] as const;
export type DeclarationName = (typeof DECLARATION_NAMES)[number];

/** The bounds of draft §1.2 ("Bounds"). */
export const ENFORCE_LIMITS = Object.freeze({
  commandElements: 64,
  stringBytes: 4_096,
  envNames: 64,
  envBytes: 64 * 1_024,
  paths: 64,
  upstreamCode: 16,
});

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const ENFORCE_KEYS = ['launcher', 'paths', 'upstreamCode', 'declaration'] as const;
const LAUNCHER_KEYS = ['wrapper', 'serviceFile', 'cwd', 'command', 'env'] as const;

/** The refusal for a configuration that names `config.mode` (A-25), whatever its value. */
export const CONFIG_MODE_REFUSAL =
  'MCPack: config.mode is gone in 2.0: give config.enforce to enforce; without it, MCPack runs in watch mode. See docs/enforce-mode.md.';

/**
 * The mode a configuration chooses (S1): `config.enforce` given is enforce, otherwise watch. There is no third state
 * and no fallback.
 *
 * @since v2.0 (Phase 21)
 */
export function modeOf(config: { readonly enforce?: unknown }): GateMode {
  return config.enforce === undefined ? 'watch' : 'enforce';
}

function fail(path: string, text: string): never {
  throw new Error(`MCPack: ${path} ${text}`);
}

function plainObject(value: unknown, path: string): Readonly<Record<string, unknown>> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    fail(path, `must be an object, but it is ${describeValue(value)}.`);
  }
  return value as Readonly<Record<string, unknown>>;
}

function refuseUnknown(object: object, keys: readonly string[], path: string): void {
  for (const key of Object.keys(object)) {
    if (!keys.includes(key)) {
      fail(path, `has the unknown key ${JSON.stringify(key)}; it accepts ${keys.map((name) => JSON.stringify(name)).join(', ')}.`);
    }
  }
}

/** One own value, read once (no inherited key, no second read of a getter). */
function read(object: object, key: string): unknown {
  return Object.hasOwn(object, key) ? (object as Record<string, unknown>)[key] : undefined;
}

/** A string within `maxBytes` UTF-8 bytes, with no lone surrogate and no NUL. */
function text(value: unknown, path: string, minBytes = 1): string {
  if (typeof value !== 'string') fail(path, `must be a string, but it is ${describeValue(value)}.`);
  if (hasLoneSurrogate(value)) fail(path, 'must not contain a lone surrogate.');
  if (value.includes('\0')) fail(path, 'must not contain a NUL character.');
  const bytes = Buffer.byteLength(value, 'utf8');
  if (bytes < minBytes || bytes > ENFORCE_LIMITS.stringBytes) {
    fail(path, `must be ${minBytes} to ${ENFORCE_LIMITS.stringBytes} bytes, but it is ${bytes}.`);
  }
  return value;
}

function absolutePath(value: unknown, path: string): string {
  const given = text(value, path);
  if (!given.startsWith('/')) fail(path, `must be an absolute path, but it is ${JSON.stringify(given.length > 64 ? `${given.slice(0, 64)}…` : given)}.`);
  return given;
}

function list(value: unknown, path: string, min: number, max: number): readonly unknown[] {
  if (!Array.isArray(value)) fail(path, `must be an array, but it is ${describeValue(value)}.`);
  const items: unknown[] = [];
  for (let index = 0; index < value.length; index++) items.push(value[index]);
  if (items.length < min || items.length > max) fail(path, `must have ${min} to ${max} elements, but it has ${items.length}.`);
  return items;
}

function readLauncher(value: unknown): EnforceSnapshot['launcher'] {
  const path = 'config.enforce.launcher';
  if (value === undefined) fail(path, 'is required.');
  const launcher = plainObject(value, path);
  refuseUnknown(launcher, LAUNCHER_KEYS, path);
  const wrapper = absolutePath(read(launcher, 'wrapper'), `${path}.wrapper`);
  const serviceFileValue = read(launcher, 'serviceFile');
  const serviceFile = serviceFileValue === undefined ? undefined : absolutePath(serviceFileValue, `${path}.serviceFile`);
  const cwd = absolutePath(read(launcher, 'cwd'), `${path}.cwd`);
  const command = list(read(launcher, 'command'), `${path}.command`, 1, ENFORCE_LIMITS.commandElements).map((element, index) =>
    text(element, `${path}.command[${index}]`),
  );
  const envValue = read(launcher, 'env');
  const envObject = plainObject(envValue, `${path}.env`);
  const names = Object.keys(envObject);
  if (names.length > ENFORCE_LIMITS.envNames) {
    fail(`${path}.env`, `must have at most ${ENFORCE_LIMITS.envNames} names, but it has ${names.length}.`);
  }
  const env: Record<string, string> = {};
  let total = 0;
  for (const name of names) {
    if (!ENV_NAME.test(name)) fail(`${path}.env`, `has the name ${JSON.stringify(name.slice(0, 64))}, which is not [A-Za-z_][A-Za-z0-9_]{0,127}.`);
    const entry = text(read(envObject, name), `${path}.env.${name}`, 0);
    total += name.length + Buffer.byteLength(entry, 'utf8');
    env[name] = entry;
  }
  if (total > ENFORCE_LIMITS.envBytes) {
    fail(`${path}.env`, `must hold at most ${ENFORCE_LIMITS.envBytes} bytes of names and values in all, but it holds ${total}.`);
  }
  return Object.freeze({
    wrapper,
    ...(serviceFile === undefined ? {} : { serviceFile }),
    cwd,
    command: Object.freeze(command),
    env: Object.freeze(env),
  });
}

function readDeclaration(value: unknown): EnforceSnapshot['declaration'] {
  const path = 'config.enforce.declaration';
  const declaration = plainObject(value, path);
  refuseUnknown(declaration, DECLARATION_NAMES, path);
  const out: Partial<Record<DeclarationName, boolean>> = {};
  for (const name of DECLARATION_NAMES) {
    const statement = read(declaration, name);
    if (statement === undefined) continue;
    if (typeof statement !== 'boolean') fail(`${path}.${name}`, `must be true, but it is ${describeValue(statement)}.`);
    // Only `true` commits to anything; the declaration check reports a `false`, so it can name it (plan check M8).
    if (name === 'windowsSideTrusted' && statement !== true) fail(`${path}.${name}`, 'is only ever true; leave it out when no Windows side exists.');
    out[name] = statement;
  }
  return Object.freeze(out);
}

function readPaths(value: unknown, path: string, min: number, max: number): readonly string[] {
  return Object.freeze(list(value, path, min, max).map((entry, index) => absolutePath(entry, `${path}[${index}]`)));
}

/**
 * Read `config.enforce` once, in both modes: unknown keys, the bounds of draft §1.2 and the shape of each member are
 * refused (`MCPack: config.enforce…`). Returns a frozen copy, or undefined when `config.enforce` isn't given (watch
 * mode).
 *
 * @since v2.0 (Phase 21)
 */
export function readEnforceConfig(value: unknown): EnforceSnapshot | undefined {
  if (value === undefined) return undefined;
  const path = 'config.enforce';
  const options = plainObject(value, path);
  refuseUnknown(options, ENFORCE_KEYS, path);
  const launcher = readLauncher(read(options, 'launcher'));
  const paths = read(options, 'paths');
  const upstreamCode = read(options, 'upstreamCode');
  const declaration = read(options, 'declaration');
  return Object.freeze({
    launcher,
    ...(paths === undefined ? {} : { paths: readPaths(paths, `${path}.paths`, 0, ENFORCE_LIMITS.paths) }),
    ...(upstreamCode === undefined ? {} : { upstreamCode: readPaths(upstreamCode, `${path}.upstreamCode`, 1, ENFORCE_LIMITS.upstreamCode) }),
    ...(declaration === undefined ? {} : { declaration: readDeclaration(declaration) }),
  });
}
