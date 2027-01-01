/**
 * The names of tools (Phase 21D; docs/contracts.md §4.1, §15.2). In proxy mode a server's tool is `<id>.<name>`: its ID
 * from `config.upstreams`, a dot, and the name as the server lists it. An ID has no dot, so the first one always ends it.
 * Everything in MCPack works with that full name. Only the server, and a manifest pin beside its `upstream`, have the
 * server's own. The one place that turns one into the other for a call is `connectClientBackend` (`backend.ts`). The
 * operator's own tools beside the servers have no dot, so a name alone says where its tool comes from.
 *
 * @since v2.0 (Phase 21)
 */
import { hasLoneSurrogate } from './canonical.js';
import { PERSISTED_LIMITS, RESERVED_TOOLS } from './contracts.js';
import { hasInvisible, jsonForDisplay } from './display.js';
import { isPrototypeMemberName } from './prototype-names.js';

const q = (value: string): string => JSON.stringify(value);

/** Whether the pins under `upstream` are a tool server's, not build mode's (`local`) or wrap mode's (`wrap`). */
export const isServerId = (upstream: string): boolean => upstream !== 'local' && upstream !== 'wrap';

/** The name the rulebook, roles, callers and records use for the tool that `upstream` lists as `name`. */
export function fullToolName(upstream: string, name: string): string {
  return isServerId(upstream) ? `${upstream}.${name}` : name;
}

/**
 * The ID of the tool server that the full name `name` belongs to, or undefined for the operator's own tool, whose name has
 * no dot. For proxy mode only: a tool's name in build or wrap mode may have dots.
 */
export function serverIdOf(name: string): string | undefined {
  const dot = name.indexOf('.');
  return dot === -1 ? undefined : name.slice(0, dot);
}

/**
 * Refuses the first of `names`, an operator's own tools beside tool servers, that has a dot: it would read as a tool of
 * the server whose ID stands before the dot, and be bound to it and recorded as its.
 */
export function assertOwnToolNames(names: Iterable<string>): void {
  for (const name of names) {
    if (serverIdOf(name) === undefined) continue;
    throw new Error(
      `MCPack: your own tool ${jsonForDisplay(name)} has a dot in its name. In proxy mode only a tool server's tools have one, after the server's ID; rename the tool.`,
    );
  }
}

/**
 * Why no tool of `upstream` may be called `name`, or undefined. For a tool server this is the one check that startup
 * and `manifestToolPins` share, and what the manifest reader holds each pin to. Fixed words, but for the ID: never the
 * name, which is the server's own text. `most` is the longest full name, in bytes.
 */
export function toolNameProblem(upstream: string, name: string, most: number = PERSISTED_LIMITS.toolNameBytes): string | undefined {
  const server = isServerId(upstream);
  if (name === '') return 'must be a non-empty string, but it is an empty string';
  if (hasLoneSurrogate(name)) return 'has a lone (unpaired) UTF-16 surrogate, which canonical JSON (RFC 8785) refuses';
  if (Buffer.byteLength(fullToolName(upstream, name), 'utf8') > most) {
    return `is longer than ${most} bytes in UTF-8${server ? ` with ${q(`${upstream}.`)} in front` : ''}, the most a tool name may be`;
  }
  if (isPrototypeMemberName(name)) return "is an Object.prototype member name, which a rulebook can't name; rename the tool";
  if (!server && (RESERVED_TOOLS as readonly string[]).includes(name)) {
    return `is reserved by MCPack's standard tool surface (${RESERVED_TOOLS.join(', ')}); rename the tool`;
  }
  if (name.includes('*')) return 'has a "*", which no tool name may hold; rename the tool';
  if (server && hasInvisible(name)) return 'has an invisible, control or BiDi character, which no tool name of a server may hold; rename the tool';
  return undefined;
}

/** The full names, among `tools`, that a server's tool `name` has behind the IDs of `upstreams`. */
export function fullNamesOf(name: string, upstreams: Iterable<string>, tools: { has(name: string): boolean }): string[] {
  return [...new Set(upstreams)].filter(isServerId).map((upstream) => fullToolName(upstream, name)).filter((each) => tools.has(each));
}

/**
 * For the refusal of a `name` that no served tool has: which name to write, when a server's tool has it after the ID.
 * Empty otherwise.
 */
export function fullNameHint(name: string, upstreams: Iterable<string>, tools: { has(name: string): boolean }): string {
  const full = fullNamesOf(name, upstreams, tools);
  return full.length === 0 ? '' : `; write ${full.map(q).join(' or ')}: a tool server's tools carry its ID in front`;
}
