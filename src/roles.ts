import type { RoleConfig, ToolIndexEntry } from './types.js';

// ─── Public API ────────────────────────────────────────────────────────────────

/**
 * Resolve which tools a role can access from the index.
 *
 * - No roles config (undefined) -> all tools visible (RBAC not in use)
 * - Empty roles config ({}) -> nothing visible (setup refuses it; see validateRoleConfig)
 * - null, false, 0, '' or any other non-object -> nothing visible (setup refuses it)
 * - No role on session (undefined) -> nothing visible (secure default)
 * - Wildcard '*' -> all tools visible
 * - Otherwise -> filter index to only allowed tool names
 *
 * Supports role inheritance with cycle protection.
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

  const allowed = getAllowedTools(role, roles, new Set());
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

  const allowed = getAllowedTools(role, roles, new Set());
  if (allowed === '*') return true;
  return allowed.has(toolName);
}

/** Setup warnings already printed; capped, so that it cannot grow without limit. */
const printedWarnings = new Set<string>();
const MAX_PRINTED_WARNINGS = 100;

/**
 * Warn at setup when the config probably does not say what was meant: a
 * top-level key MCPack does not read (such as a misspelt `roles`), or a
 * `defaultRole` without `roles`. A warning, not an error, so that no
 * configuration that started before stops starting. Each warning is printed
 * once per process, also when a server is built for every session.
 */
export function warnConfigMistakes(
  config: { roles?: RoleConfig; defaultRole?: string },
  known: readonly string[],
): void {
  const unknown = Object.keys(config).filter((key) => !known.includes(key));
  const open = config.roles === undefined;
  let message: string;
  if (unknown.length > 0) {
    const names = unknown.map((key) => JSON.stringify(key)).join(', ');
    message =
      `MCPack: config has the unknown key${unknown.length === 1 ? '' : 's'} ${names}, which MCPack ignores.` +
      (open ? ' config.roles is not set, so every caller sees every tool.' : '');
  } else if (open && config.defaultRole !== undefined) {
    message = 'MCPack: config.defaultRole is set but config.roles is not, so every caller sees every tool.';
  } else {
    return;
  }
  if (printedWarnings.has(message)) return;
  if (printedWarnings.size < MAX_PRINTED_WARNINGS) printedWarnings.add(message);
  console.warn(message);
}

/** Forget which warnings were printed. For tests. */
export function resetConfigWarnings(): void {
  printedWarnings.clear();
}

/**
 * Copy the role config once at setup, validate the copy and freeze it.
 *
 * mcpack() and createMCPackServer() use the returned copy for every later
 * check, in the engine and in the tools/call handlers, so changing the
 * caller's config object after setup has no effect. Only own enumerable keys
 * are copied, into an object with no prototype, and every list is copied.
 */
export function snapshotRoleConfig(
  roles: RoleConfig | undefined,
  toolNames: readonly string[],
): RoleConfig | undefined {
  if (roles === undefined) return undefined;
  if (!isRoleConfigObject(roles)) {
    const yamlHint =
      roles === null ? ' A YAML "roles:" key whose entries are all commented out loads as null.' : '';
    throw new Error(
      'MCPack: config.roles must be an object of role definitions, or left out entirely to run ' +
        `without RBAC, but it is ${describeValue(roles)}.${yamlHint}`,
    );
  }

  const copy: RoleConfig = Object.create(null);
  for (const name of Object.keys(roles)) {
    const value: unknown = roles[name];
    if (value === '*') {
      copy[name] = '*';
      continue;
    }
    // Anything but '*' must be a list of names. A plain string would
    // otherwise be read one character at a time, as a list of one-letter names.
    if (!Array.isArray(value)) {
      throw roleValueError(name, describeValue(value));
    }
    const list: unknown[] = Array.from(value); // sparse slots become undefined
    const bad = list.findIndex((item) => typeof item !== 'string');
    if (bad !== -1) {
      throw roleValueError(name, `an array whose entry ${bad} is ${describeValue(list[bad])}`);
    }
    copy[name] = Object.freeze(list) as string[];
  }
  Object.freeze(copy);

  validateRoleConfig(copy, toolNames);
  return copy;
}

/**
 * Refuse role configurations that would resolve ambiguously.
 * Called by mcpack() and createMCPackServer() at setup, before anything is
 * wired up. A developer mistake throws; it never warns.
 *
 * - An empty roles object: omitting roles is the way to run without RBAC, so
 *   {} is refused rather than read as "every tool for everyone".
 * - A name that is both a role and a tool: in a role's list that name is read
 *   as inheriting the whole role (possibly '*'), not as granting the one tool.
 *
 * Warns (does not throw) when a role name and a tool name differ only in
 * letter case or Unicode form (equal after NFKC normalization and lowercasing):
 * MCPack treats them as different names, which is easy to get wrong.
 */
export function validateRoleConfig(
  roles: RoleConfig | undefined,
  toolNames: readonly string[],
): void {
  if (!roles) return;

  if (Object.keys(roles).length === 0) {
    throw new Error(
      'MCPack: config.roles is empty, so no session could see any tool. ' +
        "Define at least one role (a role set to '*' sees every tool), or omit roles to run without RBAC.",
    );
  }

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

  warnNearCollisions(Object.keys(roles), toolNames);
}

// ─── Internal ──────────────────────────────────────────────────────────────────

/** A roles config must be a non-null, non-array object. */
function isRoleConfigObject(roles: unknown): roles is RoleConfig {
  return typeof roles === 'object' && roles !== null && !Array.isArray(roles);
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

/** The setup error for a role whose value is neither '*' nor a list of names. */
function roleValueError(name: string, described: string): Error {
  return new Error(
    `MCPack: role ${JSON.stringify(name)} must be '*' or an array of tool and role names, but it is ${described}.`,
  );
}

/** Describe a config value for an error message. */
function describeValue(value: unknown): string {
  if (value === null || value === undefined) return String(value);
  if (Array.isArray(value)) return 'an array';
  if (typeof value === 'object') return 'an object';
  if (typeof value === 'function') return 'a function';
  if (typeof value === 'string') return `the string ${JSON.stringify(value)}`;
  return `${typeof value} ${String(value)}`;
}

/**
 * Recursively resolve the set of allowed tool names for a role.
 *
 * Role definitions can reference other roles (inheritance).
 * A visited set prevents infinite cycles.
 *
 * Returns '*' sentinel if any role in the chain has wildcard access.
 */
function getAllowedTools(
  role: string,
  roles: RoleConfig,
  visited: Set<string>,
): Set<string> | '*' {
  // Cycle protection
  if (visited.has(role)) return new Set();
  visited.add(role);

  // Own properties only: a name such as "constructor", "toString" or
  // "__proto__" must never resolve to an Object.prototype member.
  const definition = Object.hasOwn(roles, role) ? roles[role] : undefined;

  // Unknown role -> no tools (secure default)
  if (!definition) return new Set();

  // Wildcard
  if (definition === '*') return '*';

  // Not a list (setup refuses it) -> no tools, rather than iterating a string
  if (!Array.isArray(definition)) return new Set();

  const result = new Set<string>();
  for (const item of definition) {
    if (Object.hasOwn(roles, item)) {
      // It's a role reference -> recurse
      const inherited = getAllowedTools(item, roles, visited);
      if (inherited === '*') return '*'; // Wildcard propagates
      for (const t of inherited) result.add(t);
    } else {
      // It's a tool name
      result.add(item);
    }
  }

  return result;
}
