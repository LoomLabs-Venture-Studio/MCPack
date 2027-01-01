// Small helpers that several modules had a copy of. No imports: any module may import this one.

/** Freeze `value` and every object under its own keys, symbol and non-enumerable ones included, even below an object that is already frozen. */
export function deepFreezeOwnKeys<T extends object>(value: T): T {
  for (const key of Reflect.ownKeys(value)) {
    const child: unknown = (value as Record<PropertyKey, unknown>)[key];
    if (typeof child === 'object' && child !== null) deepFreezeOwnKeys(child);
  }
  return Object.freeze(value);
}

/** Freeze `value` and what its enumerable string keys reach; an object that is already frozen is left as it is, with all below it. */
export function deepFreezeUnfrozen<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const inner of Object.values(value)) deepFreezeUnfrozen(inner);
  }
  return value;
}

/** Whether `value` is an object and not an array. */
export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** {@link isObject}, narrowing only to `object`: the caller reads keys through {@link own}. */
export function isNonArrayObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The `code` of a thrown value, whatever its type; `undefined` when it has none. */
export function errorCode(err: unknown): unknown {
  return (err as { code?: unknown } | null)?.code;
}

/** An own property of `source`, never one from its prototype. */
export function own(source: object, key: string): unknown {
  return Object.hasOwn(source, key) ? (source as Record<string, unknown>)[key] : undefined;
}
