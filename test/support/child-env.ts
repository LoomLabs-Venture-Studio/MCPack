import { expect } from 'vitest';
/**
 * What the operating system itself adds to every child's environment, by exact name. macOS puts
 * `__CF_USER_TEXT_ENCODING` into a Node process even under `env -i`; Linux adds nothing. An exact list, never a
 * pattern: any other extra name must still fail the tests that use it.
 */
export const OS_ADDED: readonly string[] = process.platform === 'darwin' ? ['__CF_USER_TEXT_ENCODING'] : [];

/** The names a child has when it was given exactly `given`, sorted as the upstream fixtures report them. */
export function childNames(given: readonly string[]): string[] {
  return [...given, ...OS_ADDED].sort();
}

/** The environment a child has when it was given exactly `given`; the added names may hold any string. */
export function childEnv(given: Readonly<Record<string, unknown>>): Record<string, unknown> {
  return { ...given, ...Object.fromEntries(OS_ADDED.map((name) => [name, expect.any(String) as unknown])) };
}
