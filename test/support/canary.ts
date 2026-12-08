/**
 * Canary helpers for test IE-8 (D-17-19, threat TM-02: the caller's token
 * never reaches a handler, the wrapped server or an upstream). Put a canary
 * from `newCanary()` into a token claim (or scan for the whole raw token),
 * capture what a receiver got, and assert with `expectNoCanary`.
 *
 * `deepContains` walks the object graph breadth-first, so the reported path is
 * a shortest one. It reads:
 * - strings, symbol descriptions and property names;
 * - own properties (enumerable or not, string or symbol keys), calling own
 *   getters (Node's `Error.stack` is one);
 * - getters on the prototype chain (for example `Request#headers`), stopping
 *   at `Object.prototype` and `Function.prototype`; a getter that throws is skipped;
 * - Map keys and values, Set members, `Headers`, `URL`, `URLSearchParams`,
 *   `RegExp` sources, and the bytes of Buffers, typed arrays, DataViews and
 *   ArrayBuffers (only the bytes inside the view, never a shared pool).
 * It cannot see closures, `#private` fields, WeakMap/WeakSet/WeakRef contents
 * or Promise results. A graph with more than 250,000 objects throws, so a scan
 * that is too broad fails loudly instead of passing.
 *
 * Test-only; never imported from `src/`.
 * @since v2.0 (Phase 17)
 */
import { randomBytes } from 'node:crypto';

// ─── Constants ───

const MAX_OBJECTS = 250_000;
const STOP_PROTOTYPES: ReadonlySet<object> = new Set<object>([Object.prototype, Function.prototype]);
const FUNCTION_SKIP_KEYS: ReadonlySet<PropertyKey> = new Set<PropertyKey>(['prototype', 'caller', 'arguments']);
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;
const INDEX = /^(?:0|[1-9]\d*)$/;

// ─── Types ───

/** One queued value and how it was reached; the path is built only on a hit. */
interface Step {
  readonly value: object;
  readonly parent: Step | undefined;
  readonly label: string;
}

// ─── Helpers ───

function formatKey(key: string | symbol): string {
  if (typeof key === 'symbol') return `[${String(key)}]`;
  if (INDEX.test(key)) return `[${key}]`;
  return IDENTIFIER.test(key) ? `.${key}` : `[${JSON.stringify(key)}]`;
}

function pathOf(step: Step | undefined, suffix: string): string {
  const labels: string[] = [suffix];
  for (let s = step; s; s = s.parent) labels.push(s.label);
  return labels.reverse().join('');
}

function keyText(key: string | symbol): string {
  return typeof key === 'string' ? key : (key.description ?? '');
}

function callGetter(getter: () => unknown, receiver: object): unknown {
  try {
    return Reflect.apply(getter, receiver, []);
  } catch {
    return undefined;
  }
}

function bytesOf(value: object): Buffer | undefined {
  if (ArrayBuffer.isView(value)) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  if (value instanceof ArrayBuffer || value instanceof SharedArrayBuffer) return Buffer.from(value);
  return undefined;
}

function isOpaque(value: object): boolean {
  return (
    value instanceof Promise ||
    value instanceof WeakMap ||
    value instanceof WeakSet ||
    value instanceof WeakRef ||
    value instanceof Date
  );
}

// ─── Public API ───

/** A unique random string (letters, digits, `_`) that survives URLs, headers and JSON unchanged. */
export function newCanary(): string {
  return `canary_${randomBytes(16).toString('hex')}`;
}

/**
 * Search `value`'s object graph for `needle`. Returns the path of a shortest
 * occurrence (for example `$.ctx.http.req.headers.get("authorization")`), or
 * `undefined` when it is absent. Cycles are fine.
 */
export function deepContains(value: unknown, needle: string): string | undefined {
  if (typeof needle !== 'string' || needle.length === 0) {
    throw new TypeError('deepContains: needle must be a non-empty string');
  }
  const needleBytes = Buffer.from(needle, 'utf8');
  const seen = new WeakSet<object>();
  const queue: Step[] = [];
  let head = 0;
  let objects = 0;

  /** Check a child now if it is a primitive; queue it if it is an object. Returns a hit's path. */
  const visit = (child: unknown, parent: Step | undefined, label: string): string | undefined => {
    if (typeof child === 'string') return child.includes(needle) ? pathOf(parent, label) : undefined;
    if (typeof child === 'symbol') return keyText(child).includes(needle) ? pathOf(parent, label) : undefined;
    if (child === null || (typeof child !== 'object' && typeof child !== 'function')) return undefined;
    if (seen.has(child)) return undefined;
    seen.add(child);
    if (++objects > MAX_OBJECTS) {
      throw new Error(`deepContains: more than ${MAX_OBJECTS} objects are reachable; scan a narrower value`);
    }
    queue.push({ value: child, parent, label });
    return undefined;
  };

  const root = visit(value, undefined, '$');
  if (root !== undefined) return root;

  while (head < queue.length) {
    const step = queue[head++]!;
    const hit = scan(step, needle, needleBytes, visit);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

/** Throw (naming the path) if `canary` appears anywhere in `value`. */
export function expectNoCanary(value: unknown, canary: string): void {
  const where = deepContains(value, canary);
  if (where !== undefined) throw new Error(`expectNoCanary: the canary was found at ${where}`);
}

// ─── Object scan ───

type Visit = (child: unknown, parent: Step | undefined, label: string) => string | undefined;

function scan(step: Step, needle: string, needleBytes: Buffer, visit: Visit): string | undefined {
  const obj = step.value;

  // Leaves whose whole content is read here.
  const bytes = bytesOf(obj);
  if (bytes) return bytes.includes(needleBytes) ? pathOf(step, '<bytes>') : undefined;
  if (obj instanceof URL) return obj.href.includes(needle) ? pathOf(step, '.href') : undefined;
  if (obj instanceof RegExp) return obj.source.includes(needle) ? pathOf(step, '.source') : undefined;
  if (obj instanceof Headers || obj instanceof URLSearchParams) {
    const kind = obj instanceof Headers ? 'header' : 'param';
    for (const [name, text] of obj) {
      if (name.includes(needle)) return pathOf(step, `<${kind} name>`);
      if (text.includes(needle)) return pathOf(step, `.get(${JSON.stringify(name)})`);
    }
    return undefined;
  }
  if (isOpaque(obj)) return undefined;

  // Containers.
  if (obj instanceof Map) {
    let i = 0;
    for (const [key, entry] of obj) {
      const hit = visit(key, step, `<Map key #${i}>`) ?? visit(entry, step, `<Map value #${i}>`);
      if (hit !== undefined) return hit;
      i++;
    }
  } else if (obj instanceof Set) {
    let i = 0;
    for (const member of obj) {
      const hit = visit(member, step, `<Set #${i}>`);
      if (hit !== undefined) return hit;
      i++;
    }
  }

  // Own properties, then prototype getters; public (string) keys before symbol keys.
  let ownKeys: (string | symbol)[];
  try {
    ownKeys = Reflect.ownKeys(obj);
  } catch {
    return undefined;
  }
  const getterHosts: object[] = [];
  for (let proto = Object.getPrototypeOf(obj) as object | null; proto && !STOP_PROTOTYPES.has(proto); ) {
    getterHosts.push(proto);
    proto = Object.getPrototypeOf(proto) as object | null;
  }

  for (const wantSymbols of [false, true]) {
    for (const key of ownKeys) {
      if ((typeof key === 'symbol') !== wantSymbols) continue;
      if (keyText(key).includes(needle)) return pathOf(step, `${formatKey(key)}<key>`);
      if (typeof obj === 'function' && FUNCTION_SKIP_KEYS.has(key)) continue;
      const desc = Reflect.getOwnPropertyDescriptor(obj, key);
      if (!desc) continue;
      const child = 'value' in desc ? desc.value : desc.get ? callGetter(desc.get, obj) : undefined;
      const hit = visit(child, step, formatKey(key));
      if (hit !== undefined) return hit;
    }
    for (const host of getterHosts) {
      for (const key of Reflect.ownKeys(host)) {
        if ((typeof key === 'symbol') !== wantSymbols || key === 'constructor') continue;
        const desc = Reflect.getOwnPropertyDescriptor(host, key);
        if (!desc?.get) continue;
        const hit = visit(callGetter(desc.get, obj), step, formatKey(key));
        if (hit !== undefined) return hit;
      }
    }
  }
  return undefined;
}
