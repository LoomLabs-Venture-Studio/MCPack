/**
 * What an HTTP upstream mustn't get to repeat (21B contracts §4): the content
 * of each credential file, and the session ID the server gave. One object
 * holds them, adds them to a request, and searches the server's messages for
 * them. They are in `#` fields, so printing it never shows them.
 *
 * It serves one session, as its transport does. So a session's ID is searched
 * for in that session's messages, for as long as a call runs there, and not
 * in those of the session that replaced it.
 *
 * The search finds the exact value inside one string or object key. It doesn't
 * find one that the server encodes, splits or reverses, one printed as a JSON
 * number, or the decoded name and password of a `Basic` credential.
 *
 * @since v2.0 (Phase 21)
 */
import type { ClientRequest } from 'node:http';
import type { JSONRPCMessage, RequestId } from '@modelcontextprotocol/server';

/** The header that carries the session ID, both ways. */
export const SESSION_HEADER = 'Mcp-Session-Id';
const SESSION_SHAPE = /^[\x21-\x7e]{1,1024}$/;
/** A shorter session ID isn't searched for: it would match ordinary text. */
const SEARCHED_SESSION_MIN = 16;
/** How many characters at the end of a value are searched for first. */
const TAIL = 16;

/** The text in place of a tool's answer that repeats one of them. */
export const WITHHELD_TEXT =
  'The tool answered, but its reply contained a credential that belongs to MCPack, so the reply is withheld. Do not call the tool again to see it; tell the operator.';

/** One secret header: `value` is the credential file's content, sent after the scheme and a space if there is one. */
export interface UpstreamSecretHeader {
  readonly name: string;
  readonly scheme?: string;
  readonly value: string;
}

/**
 * A search for one value that takes time linear in the text, whatever both are: the server picks the text and the session
 * ID. `includes` alone doesn't: for a value of more than 250 characters, V8 can take the two lengths multiplied.
 */
function searchFor(value: string): (text: string) => boolean {
  // The end, because credentials of one kind often start alike.
  const tail = value.slice(-TAIL);
  /** For the first 1, 2, … characters of the value: how many of them, but not all, it both starts and ends with. */
  const repeated = new Uint32Array(value.length);
  for (let at = 1, same = 0; at < value.length; at++) {
    while (same > 0 && value[at] !== value[same]) same = repeated[same - 1]!;
    if (value[at] === value[same]) same++;
    repeated[at] = same;
  }
  return (text) => {
    // Ordinary texts end here. For a value this short, `includes` is linear too.
    if (text.length < value.length || !text.includes(tail)) return false;
    // Knuth, Morris and Pratt's search: it never goes back in the text. `same` characters before `at` start the value.
    for (let at = 0, same = 0; at < text.length; at++) {
      const code = text.charCodeAt(at);
      while (same > 0 && code !== value.charCodeAt(same)) same = repeated[same - 1]!;
      if (code === value.charCodeAt(same)) same++;
      if (same === value.length) return true;
    }
    return false;
  };
}

export class UpstreamSecrets {
  readonly #headers: readonly UpstreamSecretHeader[];
  /** One search for each credential. */
  readonly #credentials: ReadonlyArray<(text: string) => boolean>;
  #session: string | undefined;
  /** The search for the session ID, if it is long enough. */
  #findsSession: ((text: string) => boolean) | undefined;

  constructor(headers: readonly UpstreamSecretHeader[]) {
    this.#headers = [...headers];
    this.#credentials = headers.map(({ value }) => searchFor(value));
  }

  /**
   * Keeps the session ID, in place of an earlier one; false, and nothing changes, if it isn't 1 to 1,024 visible ASCII
   * characters or contains a credential. It isn't compared with the earlier one: a server may give the same ID again, or
   * a longer one that contains it.
   */
  keepSession(id: unknown): boolean {
    if (typeof id !== 'string' || !SESSION_SHAPE.test(id) || this.#credentials.some((finds) => finds(id))) return false;
    this.#session = id;
    this.#findsSession = id.length >= SEARCHED_SESSION_MIN ? searchFor(id) : undefined;
    return true;
  }

  /** Whether the server gave a session ID that was kept. */
  get hasSession(): boolean {
    return this.#session !== undefined;
  }

  /** Only for the step that writes the request: Node prints the headers a request has before it under `NODE_DEBUG`. */
  addTo(request: ClientRequest): void {
    for (const { name, scheme, value } of this.#headers) request.setHeader(name, scheme === undefined ? value : `${scheme} ${value}`);
    if (this.#session !== undefined) request.setHeader(SESSION_HEADER, this.#session);
  }

  /** Whether a string or an object key anywhere in a parsed JSON value contains one of them. */
  areIn(json: unknown): boolean {
    const open: unknown[] = [json];
    while (open.length > 0) {
      const value = open.pop();
      if (typeof value === 'string') {
        if (this.#isIn(value)) return true;
      } else if (Array.isArray(value)) {
        for (const item of value) open.push(item);
      } else if (typeof value === 'object' && value !== null) {
        for (const key of Object.keys(value)) {
          if (this.#isIn(key)) return true;
          open.push((value as Record<string, unknown>)[key]);
        }
      }
    }
    return false;
  }

  #isIn(text: string): boolean {
    return this.#credentials.some((finds) => finds(text)) || this.#findsSession?.(text) === true;
  }
}

/** What the caller gets in place of a `tools/call` answer that repeats a secret. An answer that was an error stays one. */
export function withheldAnswer(id: RequestId, answer: Readonly<Record<string, unknown>>): JSONRPCMessage {
  const failed = Object.hasOwn(answer, 'error') || (answer.result as { isError?: unknown } | null)?.isError === true;
  return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: WITHHELD_TEXT }], ...(failed ? { isError: true } : {}) } };
}
