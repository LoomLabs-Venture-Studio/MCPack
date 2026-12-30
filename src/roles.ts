import { fieldPath, hasLoneSurrogate } from './canonical.js';
import { PERSISTED_LIMITS } from './contracts.js';
import type { GateMode } from './contracts.js';
import type { RoleConfig, RoleEntryV2, ToolIndexEntry } from './types.js';
import { serverIdOf } from './upstream-names.js';

// ─── Public API ────────────────────────────────────────────────────────────────

/**
 * Options for snapshotRoleConfig, which always applies the v2 role rules
 * (ADR-004 decision 13, D-17-26).
 *
 * @since v2.0 (Phase 17)
 */
export interface RoleSnapshotOptions {
  /**
   * The gate mode. Phase 17 implements only 'enforce' (D-17-20), so every
   * mode gets the enforce-mode rules until Phase 21 defines watch mode.
   */
  readonly mode: GateMode;
  /** Every caller sees every tool, with no roles. Only `true` turns it on. */
  readonly allowAll?: boolean;
  /**
   * Proxy mode: the IDs of the configured tool servers. A `tools` entry `'<id>.*'` is accepted only for one of them;
   * build and wrap mode give none, so they accept no such entry. See {@link expandServerEntries}.
   */
  readonly servers?: readonly string[];
}

/**
 * Every Object.prototype member name, plus `__proto__` and `prototype`.
 * With the v2 rules, startup refuses each of them as a role name, a tools
 * entry, an inherits entry or a tool name (RR-2).
 *
 * @since v2.0 (Phase 17)
 */
export const PROTOTYPE_MEMBER_NAMES: readonly string[] = Object.freeze([
  ...new Set([...Object.getOwnPropertyNames(Object.prototype), '__proto__', 'prototype']),
]);

const PROTOTYPE_MEMBER_NAME_SET: ReadonlySet<string> = new Set(PROTOTYPE_MEMBER_NAMES);

/**
 * True when `name` is in PROTOTYPE_MEMBER_NAMES, such as "constructor",
 * "toString" or "__proto__".
 *
 * @since v2.0 (Phase 17)
 */
export function isPrototypeMemberName(name: string): boolean {
  return PROTOTYPE_MEMBER_NAME_SET.has(name);
}

/**
 * Resolve which tools a role can access from the index.
 *
 * - No roles config (undefined) -> all tools visible (RBAC not in use; with
 *   the v2 rules only `allowAll: true` gets here)
 * - Empty roles config ({}) -> nothing visible (setup refuses it; see snapshotRoleConfig)
 * - null, false, 0, '' or any other non-object -> nothing visible (setup refuses it)
 * - No role on session (undefined) -> nothing visible (secure default)
 * - Wildcard '*' -> all tools visible
 * - Otherwise -> filter index to only allowed tool names
 *
 * Resolves v2 `{ inherits, tools }` entries and v1 lists, with own-property
 * lookups only and cycle protection.
 */
export function resolveRoleAccess(
  role: string | undefined,
  roles: RoleConfig | undefined,
  index: ToolIndexEntry[],
): ToolIndexEntry[] {
  // Only an omitted roles config (undefined) means "all tools visible". An
  // empty {} is not "no roles config", and setup refuses null, false, 0, ''
  // and other non-objects; if one gets here anyway, nothing is visible.
  if (roles === undefined) return index;
  if (!isRoleConfigObject(roles)) return [];

  // No role on session = nothing visible (secure default)
  if (!role) return [];

  const allowed = getAllowedTools(role, roles);
  if (allowed === '*') return index;
  return index.filter((entry) => allowed.has(entry.name));
}

/**
 * Check if a specific tool is accessible to a role.
 * Used for defense-in-depth enforcement at tools/call time (Phase 2).
 */
export function isToolAllowed(
  toolName: string,
  role: string | undefined,
  roles: RoleConfig | undefined,
): boolean {
  if (roles === undefined) return true;
  if (!isRoleConfigObject(roles)) return false;
  // A tool whose name is also a role name is never callable. Setup refuses
  // the overlap, but a wrapped server can serve tools it did not list then.
  if (Object.hasOwn(roles, toolName)) return false;
  if (!role) return false;

  const allowed = getAllowedTools(role, roles);
  if (allowed === '*') return true;
  return allowed.has(toolName);
}

/**
 * Copy the role config once at setup, validate the copy and freeze it, with
 * the v2 role rules (ADR-004 decision 13).
 *
 * mcpack() and createMCPackServer() (both async) use the returned copy for every later
 * check, in the engine and in the tools/call handlers, so changing the
 * caller's config object after setup has no effect. Only own enumerable keys
 * are copied, into an object with no prototype, and every list is copied.
 *
 * Every entry is returned as a frozen `{ inherits, tools }`, v1 lists are
 * converted (one deprecation warning), and startup refuses what RR-1 to RR-4
 * forbid. The result is `undefined` only for `allowAll: true`. `options` is
 * required: there is no path without the v2 rules.
 */
export function snapshotRoleConfig(
  roles: RoleConfig | undefined,
  toolNames: readonly string[],
  options: RoleSnapshotOptions,
): RoleConfig | undefined {
  return snapshotRoleConfigV2(roles, toolNames, options);
}

/**
 * Describe a config value for an error message, without echoing objects.
 *
 * @since v2.0 (Phase 17), exported so other startup validators reuse it
 */
export function describeValue(value: unknown): string {
  if (value === null || value === undefined) return String(value);
  if (Array.isArray(value)) return 'an array';
  if (typeof value === 'object') return 'an object';
  if (typeof value === 'function') return 'a function';
  if (typeof value === 'string') return `the string ${JSON.stringify(value)}`;
  return `${typeof value} ${String(value)}`;
}

// ─── v2 rules (ADR-004 decision 13; RR-1 to RR-4) ──────────────────────────────

const NO_NAMES: readonly string[] = Object.freeze([]);

/** Refusal suffix shared by the RR-3 messages. */
const ALLOW_ALL_HINT =
  "Define at least one role (a role whose tools are '*' sees every tool), " +
  'or set allowAll: true to let every caller see every tool.';

/**
 * snapshotRoleConfig with the v2 rules: copy, convert, validate, freeze.
 * Every refusal throws `MCPack: …` and names each offending name with
 * JSON.stringify.
 */
function snapshotRoleConfigV2(
  roles: RoleConfig | undefined,
  toolNames: readonly string[],
  options: RoleSnapshotOptions,
): RoleConfig | undefined {
  const allowAll = options.allowAll === true;

  // RR-3: no roles is refused unless allowAll says so explicitly; allowAll
  // together with roles is refused as ambiguous. Phase 17 implements only
  // enforce mode (D-17-20), so this holds for every options.mode for now.
  if (roles === undefined) {
    if (allowAll) return allowEveryTool(toolNames);
    throw new Error(`MCPack: config.roles is missing, so no caller could see any tool. ${ALLOW_ALL_HINT}`);
  }
  if (!isRoleConfigObject(roles)) {
    const yamlHint =
      roles === null ? ' A YAML "roles:" key whose entries are all commented out loads as null.' : '';
    throw new Error(
      `MCPack: config.roles must be an object of role definitions, but it is ${describeValue(roles)}.${yamlHint}`,
    );
  }
  const names = Object.keys(roles);
  if (names.length === 0) {
    if (allowAll) return allowEveryTool(toolNames);
    throw new Error(`MCPack: config.roles is empty, so no caller could see any tool. ${ALLOW_ALL_HINT}`);
  }
  if (allowAll) {
    throw new Error(
      'MCPack: config.allowAll is true, but config.roles also defines roles, so which one applies is ambiguous. ' +
        'Remove allowAll to use the roles, or remove roles to let every caller see every tool.',
    );
  }

  // Role names (RR-2 and the byte limit), then copy each entry as a frozen
  // { inherits, tools }. A v1 list entry that names a role becomes inherits.
  for (const name of names) refuseBadRoleName(name);
  const roleNames: ReadonlySet<string> = new Set(names);
  const copy: Record<string, RoleEntryV2> = Object.create(null);
  let v1Lists = 0;
  for (const name of names) {
    const value: unknown = roles[name];
    if (Array.isArray(value)) v1Lists += 1;
    copy[name] = toV2Entry(name, value, roleNames);
  }
  Object.freeze(copy);

  // Tool names (RR-2, no "*"), role/tool overlap (RR-1), what each entry names
  // (RR-1, RR-2, RR-4 unknown parent), then cycles (RR-4).
  refusePrototypeToolNames(toolNames);
  refuseOverlap(copy, toolNames);
  const servers: ReadonlySet<string> = new Set(options.servers ?? []);
  for (const name of names) refuseBadReferences(name, copy[name]!, copy, servers);
  refuseCycles(copy);

  warnNearCollisions(names, toolNames);
  if (v1Lists > 0) {
    console.warn(
      `MCPack: ${v1Lists} role(s) use the v1 list format; write { inherits, tools } instead. ` +
        'v1 lists are converted at startup.',
    );
  }
  return copy;
}

/**
 * allowAll: true with no roles. RR-2 still refuses a tool named like an
 * Object.prototype member, so the result is `undefined` (every tool visible)
 * only for a tool list that the rules accept.
 */
function allowEveryTool(toolNames: readonly string[]): undefined {
  refusePrototypeToolNames(toolNames);
  return undefined;
}

/** RR-2 and no `*`, for the tool names the server serves. */
function refusePrototypeToolNames(toolNames: readonly string[]): void {
  for (const tool of new Set(toolNames)) {
    if (typeof tool === 'string' && isPrototypeMemberName(tool)) {
      throw prototypeNameError(tool, 'a tool name', 'tool');
    }
    if (hasStar(tool)) {
      throw new Error(
        `MCPack: tool name ${JSON.stringify(tool)} contains "*", which no name can. ` +
          "In a role, '*' alone means all tools. Rename the tool.",
      );
    }
  }
}

/**
 * No name holds `*`: the value `'*'` (a whole role, or its `tools`) is the only one, and it means all tools. A name such
 * as `mail.*` would grant nothing today, and must not come to grant something later.
 */
const hasStar = (name: unknown): boolean => typeof name === 'string' && name.includes('*');

/**
 * The server ID of a `'<id>.*'` entry: the text before a final `.*`, if it has no other `*` and no dot. Else undefined.
 * An ID has neither, so `a.b.*` and `*.x` are not the form.
 */
function starEntryId(entry: string): string | undefined {
  if (!entry.endsWith('.*')) return undefined;
  const id = entry.slice(0, -2);
  return id === '' || id.includes('.') || id.includes('*') ? undefined : id;
}

/**
 * The refusal of a role entry that holds `*`, naming the role and the entry. For a `'<id>.*'` entry it says why this one
 * is not accepted: in `inherits` it belongs in `tools`; in `tools` there is no such server, or (without any) not proxy mode.
 */
function starEntryError(role: string, field: 'tools' | 'inherits', entry: string, servers: ReadonlySet<string>): Error {
  const id = starEntryId(entry);
  const why =
    id === undefined
      ? ''
      : field === 'inherits'
        ? " '<id>.*' belongs in tools, not in inherits: in proxy mode it means every tool of one tool server there."
        : servers.size === 0
        ? " '<id>.*' means every tool of one tool server, which only proxy mode has."
        : ` '<id>.*' means every tool of one tool server, and ${JSON.stringify(id)} is not the ID of one in config.upstreams.`;
  return new Error(
    `MCPack: role ${JSON.stringify(role)} lists ${JSON.stringify(entry)} in ${field}, but a name can't contain "*". ` +
      `Only '*' alone, as a whole role or as its tools, means all tools.${why}`,
  );
}

/**
 * The refusal of a name with a lone (unpaired) UTF-16 surrogate, which canonical
 * JSON refuses in the configuration fingerprint: it names the place, never the
 * name (D-20-16).
 */
function loneSurrogateError(where: string, advice = ''): Error {
  return new Error(`MCPack: ${where} has a lone (unpaired) UTF-16 surrogate, which canonical JSON (RFC 8785) refuses.${advice}`);
}

/** RR-2, no lone surrogate and PERSISTED_LIMITS.roleBytes for one role name. */
function refuseBadRoleName(name: string): void {
  if (hasLoneSurrogate(name)) throw loneSurrogateError('a role name in config.roles', ' Rename the role.');
  if (isPrototypeMemberName(name)) throw prototypeNameError(name, 'a role name', 'role');
  if (hasStar(name)) {
    throw new Error(
      `MCPack: role name ${JSON.stringify(name)} contains "*", which no name can. ` +
        "'*' alone, as a whole role or as its tools, means all tools. Rename the role.",
    );
  }
  const bytes = Buffer.byteLength(name, 'utf8');
  if (bytes > PERSISTED_LIMITS.roleBytes) {
    throw new Error(
      `MCPack: role name ${JSON.stringify(name)} is ${bytes} bytes long; ` +
        `role names are at most ${PERSISTED_LIMITS.roleBytes} bytes (UTF-8).`,
    );
  }
}

/** Copy one role value into a frozen v2 entry, converting '*' and v1 lists. */
function toV2Entry(name: string, value: unknown, roleNames: ReadonlySet<string>): RoleEntryV2 {
  if (value === '*') return Object.freeze({ inherits: NO_NAMES, tools: '*' });

  if (Array.isArray(value)) {
    const list = nameList(name, undefined, "'*', an array of tool and role names, or { inherits, tools }", value);
    return Object.freeze({
      inherits: Object.freeze(list.filter((item) => roleNames.has(item))),
      tools: Object.freeze(list.filter((item) => !roleNames.has(item))),
    });
  }

  if (typeof value !== 'object' || value === null) {
    throw entryError(name, undefined, "'*', an array of tool and role names, or { inherits, tools }", describeValue(value));
  }

  const entry = value as Record<string, unknown>;
  for (const key of Object.keys(entry)) {
    if (key !== 'inherits' && key !== 'tools') {
      throw new Error(
        `MCPack: role ${JSON.stringify(name)} has the unknown key ${JSON.stringify(key)}; ` +
          'a role entry has only "inherits" and "tools".',
      );
    }
  }

  const rawTools = Object.hasOwn(entry, 'tools') ? entry.tools : undefined;
  let tools: readonly string[] | '*';
  if (rawTools === '*') {
    tools = '*';
  } else if (Array.isArray(rawTools)) {
    tools = Object.freeze(nameList(name, 'tools', "'*' or an array of tool names", rawTools));
  } else if (rawTools === undefined) {
    throw new Error(
      `MCPack: role ${JSON.stringify(name)} has no tools. ` +
        "Set tools to '*', to an array of tool names, or to [] for a role that only inherits.",
    );
  } else {
    throw entryError(name, 'tools', "'*' or an array of tool names", describeValue(rawTools));
  }

  const rawInherits = Object.hasOwn(entry, 'inherits') ? entry.inherits : undefined;
  let inherits = NO_NAMES;
  if (Array.isArray(rawInherits)) {
    inherits = Object.freeze(nameList(name, 'inherits', 'an array of role names', rawInherits));
  } else if (rawInherits !== undefined) {
    throw entryError(name, 'inherits', 'an array of role names', describeValue(rawInherits));
  }

  return Object.freeze({ inherits, tools });
}

/**
 * Copy a list whose entries must all be strings. Slots are read as own
 * properties by index: a hole counts as undefined (and is refused) even when
 * Object.prototype has a property of that index, and a polluted array
 * iterator is never called (QA W4-L1).
 */
function nameList(role: string, field: string | undefined, expected: string, value: readonly unknown[]): string[] {
  const list: unknown[] = Array.from({ length: value.length }, (_, i) => (Object.hasOwn(value, i) ? value[i] : undefined));
  const bad = list.findIndex((item) => typeof item !== 'string');
  if (bad !== -1) {
    throw entryError(role, field, expected, `an array whose entry ${bad} is ${describeValue(list[bad])}`);
  }
  const lone = list.findIndex((item) => hasLoneSurrogate(item as string));
  if (lone !== -1) {
    throw loneSurrogateError(fieldPath('config.roles', field === undefined ? [role, lone] : [role, field, lone]));
  }
  return list as string[];
}

/** The setup error for a role value, or one of its fields, of the wrong shape. */
function entryError(role: string, field: string | undefined, expected: string, described: string): Error {
  const subject = field === undefined ? '' : ` ${field}`;
  return new Error(`MCPack: role ${JSON.stringify(role)}${subject} must be ${expected}, but it is ${described}.`);
}

/** RR-2: the setup error for a name that is an Object.prototype member. */
function prototypeNameError(name: string, usedAs: string, rename: 'role' | 'tool'): Error {
  return new Error(
    `MCPack: ${JSON.stringify(name)} is used as ${usedAs}, but it is the name of an Object.prototype member, ` +
      `which MCPack refuses. Rename the ${rename}.`,
  );
}

/**
 * What one entry names: inherits entries must be roles (RR-4) and tools
 * entries must not be (RR-1); neither may be an Object.prototype member (RR-2).
 */
function refuseBadReferences(
  name: string,
  entry: RoleEntryV2,
  roles: Readonly<Record<string, RoleEntryV2>>,
  servers: ReadonlySet<string>,
): void {
  for (const parent of entry.inherits ?? NO_NAMES) {
    if (isPrototypeMemberName(parent)) {
      throw prototypeNameError(parent, `an inherits entry of role ${JSON.stringify(name)}`, 'role');
    }
    if (hasStar(parent)) throw starEntryError(name, 'inherits', parent, servers);
    if (!Object.hasOwn(roles, parent)) {
      throw new Error(
        `MCPack: role ${JSON.stringify(name)} inherits ${JSON.stringify(parent)}, which is not a role. ` +
          `Define role ${JSON.stringify(parent)}, or remove it from inherits.`,
      );
    }
  }
  if (entry.tools === '*') return;
  for (const tool of entry.tools) {
    if (isPrototypeMemberName(tool)) {
      throw prototypeNameError(tool, `a tools entry of role ${JSON.stringify(name)}`, 'tool');
    }
    if (hasStar(tool) && !servers.has(starEntryId(tool) ?? '')) throw starEntryError(name, 'tools', tool, servers);
    if (Object.hasOwn(roles, tool)) {
      throw new Error(
        `MCPack: role ${JSON.stringify(name)} lists ${JSON.stringify(tool)} in tools, but ${JSON.stringify(tool)} is a role. ` +
          'Put role names in inherits; a name must not be both a role and a tool.',
      );
    }
  }
}

/**
 * RR-4: refuse an inheritance cycle, naming the roles on it in order.
 *
 * A depth-first walk with an explicit stack, so a chain of any depth is checked
 * without recursion. It visits roles in the same order a recursive walk would,
 * so it reports the same cycle. refuseBadReferences runs first, so every
 * inherits entry is a role.
 */
function refuseCycles(roles: Readonly<Record<string, RoleEntryV2>>): void {
  const done = new Set<string>();
  // path[i] is a role being walked; frames[i] is how far through its inherits.
  const path: string[] = [];
  const onPath = new Set<string>();
  const frames: Array<{ parents: readonly string[]; next: number }> = [];
  const enter = (role: string): void => {
    path.push(role);
    onPath.add(role);
    frames.push({ parents: roles[role]!.inherits ?? NO_NAMES, next: 0 });
  };

  for (const start of Object.keys(roles)) {
    if (done.has(start)) continue;
    enter(start);
    while (frames.length > 0) {
      const frame = frames[frames.length - 1]!;
      if (frame.next === frame.parents.length) {
        frames.pop();
        const role = path.pop()!;
        onPath.delete(role);
        done.add(role);
        continue;
      }
      const parent = frame.parents[frame.next++]!;
      if (done.has(parent)) continue;
      if (onPath.has(parent)) {
        const cycle = [...path.slice(path.indexOf(parent)), parent].map((name) => JSON.stringify(name)).join(' -> ');
        throw new Error(`MCPack: roles ${cycle} form an inheritance cycle. Remove one of these inherits entries.`);
      }
      enter(parent);
    }
  }
}

/**
 * Replaces each `'<id>.*'` entry in the `tools` of the snapshot's roles with the full names of that server's tools
 * among `toolNames`, those it listed at startup. So no later check knows a star, and the entry grants exactly what
 * that list of names would. `roles` is what {@link snapshotRoleConfig} returned, which has checked the entries; it is
 * returned as it is when it has none. The snapshot itself is not changed: the configuration fingerprint reads it, as
 * the operator wrote it.
 *
 * @since v2.0 (Phase 21)
 */
export function expandServerEntries(roles: RoleConfig | undefined, toolNames: readonly string[]): RoleConfig | undefined {
  if (roles === undefined) return undefined;
  const written = roles as Readonly<Record<string, RoleEntryV2>>;
  let expanded: Record<string, RoleEntryV2> | undefined;
  for (const name of Object.keys(written)) {
    const { inherits, tools } = written[name]!;
    if (tools === '*' || !tools.some(hasStar)) continue;
    const full = new Set<string>();
    for (const tool of tools) {
      const id = starEntryId(tool);
      if (id === undefined) full.add(tool);
      else for (const each of toolNames) if (serverIdOf(each) === id) full.add(each);
    }
    expanded ??= Object.assign(Object.create(null) as Record<string, RoleEntryV2>, written);
    expanded[name] = Object.freeze({ inherits: inherits ?? NO_NAMES, tools: Object.freeze([...full]) });
  }
  return expanded === undefined ? roles : Object.freeze(expanded);
}

// ─── Internal ──────────────────────────────────────────────────────────────────

/** A roles config must be a non-null, non-array object. */
function isRoleConfigObject(roles: unknown): roles is RoleConfig {
  return typeof roles === 'object' && roles !== null && !Array.isArray(roles);
}

/** RR-1: refuse a name that is both a role and a tool. */
function refuseOverlap(roles: RoleConfig, toolNames: readonly string[]): void {
  const overlap = [...new Set(toolNames)].filter((name) => Object.hasOwn(roles, name));
  if (overlap.length > 0) {
    const quoted = overlap.map((name) => JSON.stringify(name)).join(', ');
    const verb = overlap.length === 1 ? 'is' : 'are each';
    throw new Error(
      `MCPack: ${quoted} ${verb} used as both a role name and a tool name. ` +
        'A role list entry that names a role inherits that whole role, so role and tool names must not overlap. ' +
        'Rename the role or the tool.',
    );
  }
}

/**
 * Warn once about role and tool names that differ only in letter case or
 * Unicode form. Exact matches are refused earlier, so every pair here differs.
 */
function warnNearCollisions(roleNames: readonly string[], toolNames: readonly string[]): void {
  const fold = (name: string) => name.normalize('NFKC').toLowerCase();
  const toolsByFolded = new Map<string, string[]>();
  for (const tool of new Set(toolNames)) {
    if (typeof tool !== 'string') continue; // a wrapped server may list a tool without a name
    const key = fold(tool);
    toolsByFolded.set(key, [...(toolsByFolded.get(key) ?? []), tool]);
  }

  const pairs: string[] = [];
  for (const role of roleNames) {
    for (const tool of toolsByFolded.get(fold(role)) ?? []) {
      pairs.push(`role ${JSON.stringify(role)} and tool ${JSON.stringify(tool)}`);
    }
  }
  if (pairs.length > 0) {
    console.warn(
      `MCPack: ${pairs.join('; ')} differ only in letter case or Unicode form. ` +
        'MCPack treats them as different names, so a role list entry matches only the exact spelling. ' +
        'Consider renaming one of them.',
    );
  }
}

/**
 * Resolve the set of allowed tool names for a role and every role it inherits.
 *
 * A v2 entry's `tools` are tool names only, and its `inherits` name roles.
 * In a v1 list (from a config that skipped the v2 snapshot) an entry that is
 * an own role key is inheritance and anything else is a tool name, as in
 * v1.1.1. Lookups are own-property only. A visited set prevents infinite
 * cycles (setup refuses cycles; this is the run-time backstop).
 *
 * A depth-first walk with an explicit stack, so an inheritance chain of any
 * depth resolves without recursion. It visits roles in the same order a
 * recursive walk would. The result is the union of the tools of every role
 * reached.
 *
 * Returns '*' sentinel if any role in the chain has wildcard access.
 */
function getAllowedTools(role: string, roles: RoleConfig): Set<string> | '*' {
  const result = new Set<string>();
  const visited = new Set<unknown>();
  // One frame per role being walked: the names it lists, and how far through
  // them. `list` frames hold a v1 list, where only role keys are followed.
  const frames: Array<{ names: readonly unknown[]; next: number; list: boolean }> = [];

  /** Visits one role: adds its tools and queues what it inherits. '*' ends the walk. */
  const enter = (name: unknown): '*' | undefined => {
    // Cycle protection
    if (visited.has(name)) return undefined;
    visited.add(name);

    // Own properties only: a name such as "constructor", "toString" or
    // "__proto__" must never resolve to an Object.prototype member.
    const definition: unknown = Object.hasOwn(roles, name as PropertyKey) ? roles[name as string] : undefined;

    // Wildcard
    if (definition === '*') return '*';

    if (Array.isArray(definition)) {
      // v1 list: its items are walked in order below
      frames.push({ names: definition, next: 0, list: true });
      return undefined;
    }

    // Unknown role, or a value that is neither '*', a list nor an entry (setup
    // refuses it) -> no tools, rather than iterating a string
    if (typeof definition !== 'object' || definition === null) return undefined;

    // v2 entry
    const entry = definition as Partial<Record<'inherits' | 'tools', unknown>>;
    const tools = Object.hasOwn(entry, 'tools') ? entry.tools : undefined;
    if (tools === '*') return '*';
    if (Array.isArray(tools)) for (const tool of tools as readonly string[]) result.add(tool);
    const inherits = Object.hasOwn(entry, 'inherits') ? entry.inherits : undefined;
    if (Array.isArray(inherits)) frames.push({ names: inherits, next: 0, list: false });
    return undefined;
  };

  if (enter(role) === '*') return '*';
  while (frames.length > 0) {
    const frame = frames[frames.length - 1]!;
    if (frame.next >= frame.names.length) {
      frames.pop();
      continue;
    }
    const item = frame.names[frame.next++];
    if (frame.list && !Object.hasOwn(roles, item as PropertyKey)) {
      // A v1 list item that is not a role is a tool name
      result.add(item as string);
    } else if (enter(item) === '*') {
      return '*'; // Wildcard propagates
    }
  }
  return result;
}
