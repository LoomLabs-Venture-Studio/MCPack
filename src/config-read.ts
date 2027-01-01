// Reading a caller's configuration once per key. Apart from backend.ts so that enforce/snapshot.ts needs no import of it.

/** A key that can follow a dot in a label: `config.tools`, else `config["a-b"]`. */
const DOTTED_KEY = /^[A-Za-z_$][\w$]*$/;

export function keyLabel(base: string, key: string): string {
  return DOTTED_KEY.test(key) ? `${base}.${key}` : `${base}[${JSON.stringify(key)}]`;
}

/**
 * Read `source[key]` once. A getter or Proxy trap that throws becomes
 * `MCPack: <label> could not be read.`, never the raw error (QA W8-L5); the
 * raw error is kept as the `cause`.
 */
export function readOnce(source: object, key: PropertyKey, label: string): unknown {
  try {
    return (source as Record<PropertyKey, unknown>)[key];
  } catch (error: unknown) {
    throw new Error(`MCPack: ${label} could not be read.`, { cause: error });
  }
}

/** The own enumerable string keys of `source`; a Proxy trap that throws becomes `MCPack: <label> could not be read.` */
export function ownKeysOnce(source: object, label: string): string[] {
  try {
    return Object.keys(source);
  } catch (error: unknown) {
    throw new Error(`MCPack: ${label} could not be read.`, { cause: error });
  }
}
