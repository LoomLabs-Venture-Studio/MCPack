/**
 * How the body of a 200 response from an HTTP upstream is read (21B contracts
 * §3.3): one JSON message, or an event stream in the HTML standard's format.
 * Every byte is looked at a fixed number of times, whatever the chunks, the
 * lines and the events are. A throw means that the body can't be used; its
 * text goes nowhere.
 *
 * @since v2.0 (Phase 21)
 */
import { isUtf8 } from 'node:buffer';
import type { IncomingHttpHeaders } from 'node:http';
import { isJSONRPCResultResponse, parseJSONRPCMessage } from '@modelcontextprotocol/server';
import type { JSONRPCMessage, RequestId } from '@modelcontextprotocol/server';
import { decodeUtf8Strict } from './ingress.js';

/** Objects and arrays inside each other in one message, the message included. */
export const UPSTREAM_MAX_NESTING = 256;

const LINE_FEED = 0x0a;
const CARRIAGE_RETURN = 0x0d;
const SPACE = 0x20;
const QUOTE = 0x22;
const COLON = 0x3a;
const BACKSLASH = 0x5c;
const BYTE_ORDER_MARK = Buffer.from('\ufeff');
const NEW_LINE = Buffer.of(LINE_FEED);

// ─── Bodies ────────────────────────────────────────────────────────────────────

/** Gives the bytes of each message as they become complete. They are valid until the next step. */
export interface BodyReader {
  read(chunk: Buffer): Iterable<Buffer>;
  /** The body is complete. */
  end(): Iterable<Buffer>;
}

/** The reader for a response with these headers; none if MCPack doesn't take its body. */
export function bodyReader(headers: IncomingHttpHeaders): BodyReader | undefined {
  const [type, ...parameters] = (headers['content-type'] ?? '').toLowerCase().split(';').map((part) => part.trim());
  const charsets = parameters.map((parameter) => /^charset\s*=\s*"?([^"]*)"?$/.exec(parameter)?.[1]);
  if (headers['content-encoding'] !== undefined || charsets.some((charset) => charset !== undefined && charset !== 'utf-8')) return undefined;
  if (type === 'application/json') return new JsonReader();
  return type === 'text/event-stream' ? new EventStreamReader() : undefined;
}

/** Bytes that are added to. Copied: a body in one-byte chunks must not cost a `Buffer` for each. */
class Bytes {
  private held: Buffer = Buffer.alloc(0);
  size = 0;

  add(from: Buffer, start = 0, end = from.length): void {
    const needed = this.size + end - start;
    if (needed > this.held.length) {
      const grown = Buffer.alloc(Math.max(needed, this.held.length * 2, 1024));
      this.held.copy(grown, 0, 0, this.size);
      this.held = grown;
    }
    from.copy(this.held, this.size, start, end);
    this.size = needed;
  }

  /** Not a copy. */
  first(size: number): Buffer {
    return this.held.subarray(0, size);
  }
}

class JsonReader implements BodyReader {
  private readonly body = new Bytes();

  read(chunk: Buffer): Buffer[] {
    this.body.add(chunk);
    return [];
  }

  end(): Buffer[] {
    return [this.body.first(this.body.size)];
  }
}

class EventStreamReader implements BodyReader {
  private readonly line = new Bytes();
  private atStart = true;
  /** The last line ended with a CR: a LF that follows at once belongs to it. */
  private afterReturn = false;
  /** The event's `data` lines, each with a line feed after it. */
  private readonly data = new Bytes();
  private type = '';

  *read(chunk: Buffer): Iterable<Buffer> {
    let start = 0;
    for (let at = 0; at < chunk.length; at++) {
      const byte = chunk[at];
      if (byte !== LINE_FEED && byte !== CARRIAGE_RETURN) continue;
      const secondHalf = byte === LINE_FEED && this.afterReturn && at === start && this.line.size === 0;
      this.afterReturn = byte === CARRIAGE_RETURN;
      if (!secondHalf) {
        this.line.add(chunk, start, at);
        const event = this.endLine();
        if (event !== undefined) yield event;
      }
      start = at + 1;
    }
    this.line.add(chunk, start);
  }

  /** An event that the end of the stream cuts off isn't given. */
  end(): Buffer[] {
    return [];
  }

  /** Takes the line in; an empty one ends the event, whose data this gives if MCPack uses it. */
  private endLine(): Buffer | undefined {
    let line = this.line.first(this.line.size);
    this.line.size = 0;
    if (this.atStart && line.subarray(0, 3).equals(BYTE_ORDER_MARK)) line = line.subarray(3);
    this.atStart = false;
    if (line.length === 0) {
      const { size } = this.data;
      const used = size > 1 && (this.type === '' || this.type === 'message');
      this.data.size = 0;
      this.type = '';
      return used ? this.data.first(size - 1) : undefined;
    }
    // No character of UTF-8 has a line ending inside, so each line can be checked by itself.
    if (!isUtf8(line)) throw new Error('not UTF-8');
    const colon = line.indexOf(COLON);
    const end = colon === -1 ? line.length : colon;
    const value = colon === -1 ? end : line[colon + 1] === SPACE ? colon + 2 : colon + 1;
    // A longer name is no field that MCPack knows, and needn't be read whole. A comment has an empty one.
    const field = line.toString('latin1', 0, Math.min(end, 6));
    if (field === 'data') {
      this.data.add(line, value);
      this.data.add(NEW_LINE);
    } else if (field === 'event') this.type = line.toString('utf8', value);
    return undefined;
  }
}

// ─── Messages ──────────────────────────────────────────────────────────────────

/** A message as the server sent it, and what it is to the request it came for. */
export interface ServerMessage {
  readonly kind: 'answer' | 'request' | 'notification';
  readonly raw: Readonly<Record<string, unknown>>;
}

/** Whether a JSON text is nested at most this deep. Exact as far as `JSON.parse` would read, and far cheaper than it. */
function nestedWithin(json: Uint8Array, levels: number): boolean {
  let depth = 0;
  let quoted = false;
  for (let at = 0; at < json.length; at++) {
    const byte = json[at]!;
    if (byte === QUOTE) quoted = !quoted;
    else if (quoted) at += byte === BACKSLASH ? 1 : 0;
    // `[` and `{`, `]` and `}`: they differ in one bit.
    else if ((byte | 0x20) === 0x7b) {
      if (++depth > levels) return false;
    } else if ((byte | 0x20) === 0x7d) depth--;
  }
  return true;
}

/** Reads one message that came for the request `id`. Throws unless it is the answer to it, a request or a notification. */
export function readMessage(bytes: Buffer, id: RequestId): ServerMessage {
  if (!nestedWithin(bytes, UPSTREAM_MAX_NESTING)) throw new Error('nested too deeply');
  const raw = JSON.parse(decodeUtf8Strict(bytes) ?? '') as Record<string, unknown> | null;
  const has = (name: string): boolean => Object.hasOwn(raw as object, name);
  if (raw === null || raw.jsonrpc !== '2.0') throw new Error('not a JSON-RPC message');
  if (has('method')) return { kind: has('id') ? 'request' : 'notification', raw };
  // The SDK would take `"1"` for 1.
  if (has('result') === has('error') || raw.id !== id) throw new Error("not this request's answer");
  return { kind: 'answer', raw };
}

/** The message for the SDK's client, which leaves a request waiting if it is given an answer it doesn't take. Throws if there is none. */
export function forClient({ kind, raw }: ServerMessage): JSONRPCMessage {
  if (kind !== 'answer') return parseJSONRPCMessage(raw);
  const { id, result, error } = raw;
  if (Object.hasOwn(raw, 'error')) return parseJSONRPCMessage({ jsonrpc: '2.0', id, error });
  const answer = { jsonrpc: '2.0', id, result };
  // An answer without a usable result is still the answer. The client refuses `content: null` as an invalid result.
  return parseJSONRPCMessage(isJSONRPCResultResponse(answer) ? answer : { ...answer, result: { content: null } });
}
