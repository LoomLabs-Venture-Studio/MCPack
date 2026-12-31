/**
 * What an HTTP upstream mustn't get to repeat (21B contracts §4): the content
 * of each credential file, and the session ID the server gave. One object
 * holds them, adds them to a request, and searches the server's messages for
 * them. They are in `#` fields, so printing it never shows them.
 *
 * A message that repeats one is withheld whole, with one exception: some
 * servers put the session ID into a message's own `_meta`, and there the keys
 * that hold it are removed instead ({@link UpstreamSecrets.withoutSession}).
 *
 * It serves one session, as its transport does. The IDs of all the sessions in
 * use are in one {@link SessionsInUse}, so that a message on any of them is
 * searched for every one.
 *
 * The search finds the exact value inside one string or object key. It doesn't
 * find one that the server encodes, splits or reverses, one printed as a JSON
 * number, or the decoded name and password of a `Basic` credential.
 *
 * @since v2.0 (Phase 21)
 */
import type { ClientRequest } from 'node:http';
import type { JSONRPCMessage, RequestId } from '@modelcontextprotocol/server';
import type { ServerMessage } from './upstream-messages.js';

/** The header that carries the session ID, both ways. */
export const SESSION_HEADER = 'Mcp-Session-Id';
const SESSION_SHAPE = /^[\x21-\x7e]{1,1024}$/;
/** A shorter session ID isn't searched for: it would match ordinary text. */
const SEARCHED_SESSION_MIN = 16;
/** How many characters at the end of a value are searched for first. */
const TAIL = 16;

/** The text in place of a tool's answer that repeats one of them: the backend's to give ({@link withheldBy}). */
export const WITHHELD_TEXT =
  'The tool answered, but its reply contained a credential that belongs to MCPack, so the reply is withheld. Do not call the tool again to see it; tell the operator.';

/** What a message repeats. A credential decides: `session` means that there is none. */
export type Repeated = 'credential' | 'session';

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

/**
 * The IDs of the sessions that one backend has in use (§4.3): the current one's, that of one being opened, and that of
 * one replaced on which a call still runs. A server may give two of them the same ID.
 */
export class SessionsInUse {
  readonly #used = new Map<string, { sessions: number; readonly finds: ((text: string) => boolean) | undefined }>();

  add(id: string): void {
    const used = this.#used.get(id);
    if (used === undefined) this.#used.set(id, { sessions: 1, finds: id.length >= SEARCHED_SESSION_MIN ? searchFor(id) : undefined });
    else used.sessions++;
  }

  /** Once for each {@link add}: the last one ends the search for it. */
  remove(id: string): void {
    const used = this.#used.get(id);
    if (used !== undefined && --used.sessions === 0) this.#used.delete(id);
  }

  /** How many sessions in use have this ID. */
  count(id: string): number {
    return this.#used.get(id)?.sessions ?? 0;
  }

  /** Whether the text contains one that is long enough to search for. */
  areIn(text: string): boolean {
    for (const { finds } of this.#used.values()) if (finds?.(text) === true) return true;
    return false;
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

export class UpstreamSecrets {
  readonly #headers: readonly UpstreamSecretHeader[];
  /** One search for each credential. */
  readonly #credentials: ReadonlyArray<(text: string) => boolean>;
  /** This session's own ID and those of the others in use. */
  readonly #sessions: SessionsInUse;
  #session: string | undefined;

  constructor(headers: readonly UpstreamSecretHeader[], sessions = new SessionsInUse()) {
    this.#headers = [...headers];
    this.#credentials = headers.map(({ value }) => searchFor(value));
    this.#sessions = sessions;
  }

  /**
   * Keeps this session's ID, in place of an earlier one; false, and nothing changes, if it isn't 1 to 1,024 visible ASCII
   * characters or contains a credential. It isn't compared with the IDs in use: a server may give the same one again, or
   * a longer one that contains it.
   */
  keepSession(id: unknown): boolean {
    if (typeof id !== 'string' || !SESSION_SHAPE.test(id) || this.repeatsCredential(id)) return false;
    this.forgetSession();
    this.#session = id;
    this.#sessions.add(id);
    return true;
  }

  /** The session is over, here and at the server as far as MCPack can tell it: its ID isn't searched for any more. */
  forgetSession(): void {
    if (this.#session !== undefined) this.#sessions.remove(this.#session);
    this.#session = undefined;
  }

  /** Whether the server gave a session ID that was kept. */
  get hasSession(): boolean {
    return this.#session !== undefined;
  }

  /** Whether the server gave another session in use the same ID. */
  get sharesSession(): boolean {
    return this.#session !== undefined && this.#sessions.count(this.#session) > 1;
  }

  /** Only for the step that writes the request: Node prints the headers a request has before it under `NODE_DEBUG`. */
  addTo(request: ClientRequest): void {
    for (const { name, scheme, value } of this.#headers) request.setHeader(name, scheme === undefined ? value : `${scheme} ${value}`);
    if (this.#session !== undefined) request.setHeader(SESSION_HEADER, this.#session);
  }

  /** What a string or an object key anywhere in a parsed JSON value contains: a credential, else the ID of a session in use. */
  foundIn(json: unknown): Repeated | undefined {
    const open: unknown[] = [json];
    let session = false;
    while (open.length > 0) {
      const value = open.pop();
      if (typeof value === 'string') {
        if (this.repeatsCredential(value)) return 'credential';
        // A credential may still follow, so the search goes on, for that alone.
        session ||= this.#sessions.areIn(value);
      } else if (Array.isArray(value)) {
        for (const item of value) open.push(item);
      } else if (isRecord(value)) {
        for (const key of Object.keys(value)) open.push(key, value[key]);
      }
    }
    return session ? 'session' : undefined;
  }

  /**
   * The message without the keys of its own `_meta` whose name or value contains the ID of a session in use, but no
   * credential. Its own is `result._meta` of an answer and `params._meta` of what the server sends by itself; no other
   * `_meta` is touched, and none that isn't an object. The caller searches what is left. The one given isn't changed.
   */
  withoutSession(message: ServerMessage): ServerMessage {
    const part = message.kind === 'answer' ? 'result' : 'params';
    const holder = message.raw[part];
    if (!isRecord(holder) || !isRecord(holder._meta)) return message;
    // `fromEntries` and the spreads define each key, so one named `__proto__` stays a key.
    const _meta = Object.fromEntries(Object.entries(holder._meta).filter((entry) => this.foundIn(entry) !== 'session'));
    return { ...message, raw: { ...message.raw, [part]: { ...holder, _meta } } };
  }

  /** Whether the text contains a credential; a session ID doesn't count. */
  repeatsCredential(text: string): boolean {
    return this.#credentials.some((finds) => finds(text));
  }
}

/** What a withheld answer was; an answer that was an error stays one. */
export interface Withheld {
  readonly isError: boolean;
}
/** The two marks. Only this module holds them, and what a server sends is parsed anew, so nothing from the wire is one of them. */
const WITHHELD: Withheld = Object.freeze({ isError: false });
const WITHHELD_ERROR: Withheld = Object.freeze({ isError: true });

/**
 * What the SDK's client gets in place of a `tools/call` answer that repeats a secret (21C contracts §1.4): an error whose
 * `data` is one of MCPack's marks. The client rejects the call with an error that carries the same object.
 */
export function withheldAnswer(id: RequestId, answer: Readonly<Record<string, unknown>>): JSONRPCMessage {
  const failed = Object.hasOwn(answer, 'error') || (answer.result as { isError?: unknown } | null)?.isError === true;
  return { jsonrpc: '2.0', id, error: { code: -32_603, message: WITHHELD_TEXT, data: failed ? WITHHELD_ERROR : WITHHELD } };
}

/** The mark a rejection of the SDK's client carries, compared by identity; undefined for any other. Read without trusting the value. */
export function withheldBy(error: unknown): Withheld | undefined {
  try {
    const data: unknown = (error as { data?: unknown } | null | undefined)?.data;
    return data === WITHHELD ? WITHHELD : data === WITHHELD_ERROR ? WITHHELD_ERROR : undefined;
  } catch {
    return undefined;
  }
}
