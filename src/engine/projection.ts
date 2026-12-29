/**
 * What a detector gets to see of a tool's answer (docs/contracts.md §3.5; 21C contracts §1.2): {@link copyAnswer}
 * takes the one plain JSON copy that is checked, stored and returned, and {@link projectAnswer} builds the bounded,
 * frozen projection from that copy. Pure functions: no gate, no store.
 *
 * The answer comes from a tool that may be hostile. Every limit is applied before the thing it limits is read: a
 * string is sliced before it is encoded, an array is read by index up to its limit, an object's members one at a time.
 * No object is listed more than once. (V8 collects an object's keys when `for…in` starts, whatever the loop then
 * reads, so one object with a million keys still costs one listing: less than its copy did.)
 *
 * @since v2.0 (Phase 21)
 */
import type { CallToolResult } from '@modelcontextprotocol/server';
import type { ProjectedPart, ResultProjection } from '../contracts.js';

/**
 * The projection's numbers [DOCUMENTED] (docs/contracts.md §3.5): 2.x may raise them, never lower them.
 *
 * @since v2.0 (Phase 21)
 */
export const PROJECTION_LIMITS = Object.freeze({
  /** Parts of `content`. */
  parts: 64,
  /** UTF-8 bytes of a `mimeType`, and of a `uri`; a longer one is left out. */
  mimeTypeBytes: 128,
  uriBytes: 1_024,
  /** The budget of the whole projection. */
  budgetBytes: 65_536,
  /** UTF-8 bytes of one text, or of one string in `structured` and `meta`; a longer one is cut. */
  textBytes: 8_192,
  /** Levels in `structured` and in `meta`: each is level 1 itself, and its members and items are level 2. */
  levels: 8,
  /** Values in `structured` and `meta` together, themselves included. */
  values: 4_096,
  /** UTF-8 bytes of a member's key; a member with a longer one is left out. */
  keyBytes: 1_024,
  /** What a number, boolean, `null`, object or array costs. */
  otherBytes: 8,
} as const);

const LIMITS = PROJECTION_LIMITS;

/** A part's `type` that is kept: 1 to 32 characters. */
const TYPE_WORD = /^[a-z0-9_-]{1,32}$/;

type JsonObject = Readonly<Record<string, unknown>>;

const isObject = (value: unknown): value is JsonObject => typeof value === 'object' && value !== null && !Array.isArray(value);

/** An own member, so a name that isn't in the copy is never read from a prototype. A JSON copy holds no `undefined`. */
const own = (from: JsonObject, name: string): unknown => (Object.hasOwn(from, name) ? from[name] : undefined);

/**
 * The one plain copy of an answer: what `JSON.parse(JSON.stringify(answer))` gives, so no getter, `toJSON`, proxy or
 * later change by the handler reaches what is checked, stored or returned. Undefined for an answer that can't be
 * copied: a cycle, a getter that throws, a `BigInt`, nesting too deep to write, or a JSON form that is no answer (not
 * an object with a `content` array). Never throws. MCPack's own marks on the answer are kept by identity, so the
 * caller moves them to the copy.
 *
 * @since v2.0 (Phase 21)
 */
export function copyAnswer(answer: CallToolResult): CallToolResult | undefined {
  try {
    const copy: unknown = JSON.parse(JSON.stringify(answer));
    return isObject(copy) && Array.isArray(own(copy, 'content')) ? (copy as CallToolResult) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The start of `text` that fits in `most` UTF-8 bytes, cut between code points; a lone surrogate is U+FFFD. Only the
 * first `most` UTF-16 units are read: each is at least one byte, so nothing after them can fit. (A pair the slice
 * splits never fits either, so its half is always cut off.)
 */
function cutText(text: string, most: number): { readonly kept: string; readonly bytes: number; readonly cut: boolean } {
  const head = Buffer.from(text.slice(0, most), 'utf8');
  let end = Math.min(head.length, most);
  while (end < head.length && (head[end]! & 0xc0) === 0x80) end -= 1;
  return { kept: head.toString('utf8', 0, end), bytes: end, cut: text.length > most || end < head.length };
}

/** The size of base64 data from its length alone: exact when it is well formed and has no white space. */
function base64Bytes(data: string): number {
  const padding = [...data.slice(-2)].filter((c) => c === '=').length;
  return Math.max(0, Math.floor((data.length * 3) / 4) - padding);
}

/**
 * The projection of an answer, deep-frozen. `copy` is what {@link copyAnswer} returned, never a tool's own object.
 *
 * In order: the first parts of `content`, `structuredContent`, `_meta`; in a part: text, `mimeType`, `uri`. The first
 * thing that doesn't fit the budget spends it, so what was added is always a prefix. A part's `type` and size cost
 * nothing: there are at most 64 of each.
 *
 * `truncated` is false only when the projection shows everything the answer holds: the agent gets all of it, so
 * anything a detector didn't see has to say so. Two examples. An image (or audio, or a resource's `blob`) with data
 * sets it: its size is shown, its bytes are not. A link sets it: it has a `name`, and the projection has no field for
 * that (the same for `annotations` or a part's `_meta`). A lone surrogate shown as U+FFFD doesn't set it.
 *
 * @since v2.0 (Phase 21)
 */
export function projectAnswer(copy: CallToolResult): ResultProjection {
  let left: number = LIMITS.budgetBytes;
  let values: number = LIMITS.values;
  let truncated = false;

  /** Something didn't fit: it is left out, and so is everything after it. */
  const spent = (): undefined => {
    left = 0;
    truncated = true;
    return undefined;
  };

  /** A text or a string, cut to its own limit or to what is left. */
  const keepText = (text: string): string => {
    const most = Math.min(LIMITS.textBytes, left);
    const { kept, bytes, cut } = cutText(text, most);
    left -= bytes;
    if (cut) {
      truncated = true;
      if (most < LIMITS.textBytes) left = 0;
    }
    return kept;
  };

  /** A `mimeType` or a `uri`: whole, or left out. */
  const keepWhole = (value: unknown, most: number): string | undefined => {
    if (value === undefined) return undefined;
    const { kept, bytes, cut } = typeof value === 'string' ? cutText(value, most) : { kept: '', bytes: 0, cut: true };
    if (cut) {
      truncated = true;
      return undefined;
    }
    if (left === 0 || bytes > left) return spent();
    left -= bytes;
    return kept;
  };

  /** Sets `truncated` when `from` has a member that isn't among `shown`; stops at the first. */
  const noteOthers = (from: JsonObject, shown: readonly string[]): void => {
    if (truncated) return;
    for (const key in from) {
      if (shown.includes(key) || !Object.hasOwn(from, key)) continue;
      truncated = true;
      return;
    }
  };

  const keepPart = (given: unknown): ProjectedPart => {
    const part = isObject(given) ? given : {};
    const word = own(part, 'type');
    const type = typeof word === 'string' && TYPE_WORD.test(word) ? word : 'unknown';
    if (type !== word) truncated = true;
    let body = part;
    if (type === 'resource') {
      const resource = own(part, 'resource');
      noteOthers(part, ['type', 'resource']);
      if (!isObject(resource)) truncated = true;
      body = isObject(resource) ? resource : {};
    }
    const shown = type === 'resource' ? [] : ['type'];
    const text = type === 'text' || type === 'resource' ? own(body, 'text') : undefined;
    const dataName = type === 'image' || type === 'audio' ? 'data' : type === 'resource' && text === undefined ? 'blob' : undefined;
    const data = dataName === undefined ? undefined : own(body, dataName);
    let bytes = 0;
    let kept: string | undefined;
    if (typeof text === 'string') {
      shown.push('text');
      bytes = Buffer.byteLength(text, 'utf8');
      kept = keepText(text);
    } else if (typeof data === 'string') {
      shown.push(dataName!);
      bytes = base64Bytes(data);
      // Only its size is shown, so any data at all is left out (also one too short to make a byte).
      if (data !== '') truncated = true;
    }
    const hasMimeType = dataName !== undefined || type === 'resource' || type === 'resource_link';
    const hasUri = type === 'resource' || type === 'resource_link';
    if (hasMimeType) shown.push('mimeType');
    if (hasUri) shown.push('uri');
    const mimeType = hasMimeType ? keepWhole(own(body, 'mimeType'), LIMITS.mimeTypeBytes) : undefined;
    const uri = hasUri ? keepWhole(own(body, 'uri'), LIMITS.uriBytes) : undefined;
    noteOthers(body, shown);
    return Object.freeze({
      type,
      bytes,
      ...(kept === undefined ? {} : { text: kept }),
      ...(mimeType === undefined ? {} : { mimeType }),
      ...(uri === undefined ? {} : { uri }),
    });
  };

  /** A value of `structured` or `meta`, frozen; undefined when it is left out, and then nothing after it is added. */
  const keepValue = (value: unknown, level: number): unknown => {
    if (left === 0 || values === 0) {
      truncated = true;
      return undefined;
    }
    if (typeof value !== 'string' && left < LIMITS.otherBytes) return spent();
    values -= 1;
    if (typeof value === 'string') return keepText(value);
    left -= LIMITS.otherBytes;
    if (Array.isArray(value)) {
      const items: unknown[] = [];
      // The length is known before an item is read; a level too deep reads none.
      const count = level === LIMITS.levels ? 0 : value.length;
      while (items.length < count && left > 0 && values > 0) {
        const item = keepValue(value[items.length], level + 1);
        if (item === undefined) break;
        items.push(item);
      }
      if (items.length < value.length) truncated = true;
      return Object.freeze(items);
    }
    if (!isObject(value)) return value;
    const members = Object.create(null) as Record<string, unknown>;
    for (const key in value) {
      if (!Object.hasOwn(value, key)) continue;
      if (level === LIMITS.levels || left === 0 || values === 0) {
        truncated = true;
        break;
      }
      const name = cutText(key, LIMITS.keyBytes);
      // Two keys that differ only in lone surrogates have one name here: the first keeps it.
      // A skipped member counts as a value, so the loop ends after 4,096 members whatever they are.
      if (name.cut || name.kept in members) {
        truncated = true;
        values -= 1;
        continue;
      }
      if (name.bytes > left) {
        spent();
        break;
      }
      left -= name.bytes;
      const member = keepValue(value[key], level + 1);
      if (member === undefined) break;
      members[name.kept] = member;
    }
    return Object.freeze(members);
  };

  const answer = copy as JsonObject;
  const content = own(answer, 'content');
  const list: readonly unknown[] = Array.isArray(content) ? content : [];
  const parts: ProjectedPart[] = [];
  while (parts.length < Math.min(list.length, LIMITS.parts) && left > 0) parts.push(keepPart(list[parts.length]));
  if (parts.length < list.length) truncated = true;

  const structuredContent = own(answer, 'structuredContent');
  const structured = structuredContent === undefined ? undefined : keepValue(structuredContent, 1);
  const givenMeta = own(answer, '_meta');
  const meta = isObject(givenMeta) ? (keepValue(givenMeta, 1) as Readonly<Record<string, unknown>> | undefined) : undefined;
  noteOthers(answer, ['content', 'structuredContent', 'isError', ...(isObject(givenMeta) ? ['_meta'] : [])]);
  const isError = own(answer, 'isError');
  if (isError !== undefined && typeof isError !== 'boolean') truncated = true;

  return Object.freeze({
    isError: isError === true,
    parts: Object.freeze(parts),
    partCount: list.length,
    ...(structured === undefined ? {} : { structured }),
    ...(meta === undefined ? {} : { meta }),
    truncated,
  });
}
