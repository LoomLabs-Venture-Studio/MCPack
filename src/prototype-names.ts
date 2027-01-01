// Names no role, tool or entry may take. Apart from roles.ts so that upstream-names.ts needs no import of it.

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
