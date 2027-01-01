/**
 * The sessions of an HTTP upstream (Phase 21B contracts §3.6, §3.7). One transport and one client serve one session, and
 * at most one session is the current one. When the server ends it, with a 404 or a 400, the call that met that is
 * *unknown* and never repeated; the next call opens a new session, shared by every call that arrives meanwhile, and at
 * most once a second. A call keeps the session it started with, so nothing here sends a call: it chooses the session, once
 * for each call.
 *
 * @since v2.0 (Phase 21)
 */
import type { CallToolResult } from '@modelcontextprotocol/server';
import { httpStatusOf, httpUpstreamFailure } from './backend.js';
import type { ToolBackend } from './backend-types.js';
import type { UpstreamMonitor } from './http-monitor.js';
import { UpstreamNotSentError } from './transport/upstream-http.js';
import type { UpstreamHttpTransport } from './transport/upstream-http.js';

/** A 400 ends no session when another 400 ended one less than this ago (§3.6). */
export const SESSION_BAD_REQUEST_MS = 60_000;
/** No attempt to open a session starts sooner than this after the one before (§3.6). */
export const SESSION_ATTEMPT_MS = 1_000;

/** A new transport, and the backend over it once the session is open: the handshake done, the whole tool list read and compared. */
export interface SessionOpening {
  readonly transport: UpstreamHttpTransport;
  /**
   * Rejects within a fixed time if there will be no session. An {@link UpstreamNotSentError} says why (`tools_changed`
   * only for a list that was read to its end and differs); any other error means that the server answered, and not well.
   */
  readonly backend: Promise<ToolBackend>;
}

export interface HttpSessionsOptions {
  readonly open: () => SessionOpening;
  /** Counts the calls and tells the operator about sessions. */
  readonly monitor: UpstreamMonitor;
  /** A steady clock, in milliseconds. */
  readonly now: () => number;
}

interface Session {
  readonly transport: UpstreamHttpTransport;
  readonly backend: ToolBackend;
  /** The calls that run on it. */
  calls: number;
  /** The status with which the server ended it. It stays the current one until another takes its place. */
  ended: 404 | 400 | undefined;
}

export class HttpSessions implements ToolBackend {
  #current: Session;
  /** The new session that is being opened, or will be once {@link SESSION_ATTEMPT_MS} are over. */
  #attempt: Promise<Session> | undefined;
  /** When the last attempt started. */
  #attemptAt = -Infinity;
  /** Ends the wait for the next one. */
  #wake: (() => void) | undefined;
  /** Every transport that may have a connection open, but for a `DELETE`. */
  readonly #transports = new Set<UpstreamHttpTransport>();
  /** What still goes on for a session that isn't used any more. */
  readonly #endings = new Set<Promise<void>>();
  /** When a 400 last ended a session. */
  #badRequestAt = -Infinity;
  /** The server lists other tools than at startup: no call is sent until a restart. */
  #toolsChanged = false;
  #closed = false;
  #closing: Promise<void> | undefined;
  readonly #options: HttpSessionsOptions;

  constructor(first: { readonly transport: UpstreamHttpTransport; readonly backend: ToolBackend }, options: HttpSessionsOptions) {
    this.#options = options;
    this.#current = { ...first, calls: 0, ended: undefined };
    this.#transports.add(first.transport);
  }

  call(...params: Parameters<ToolBackend['call']>): Promise<CallToolResult> {
    return this.#options.monitor.counted(() => this.#call(...params));
  }

  async #call(...[name, args, ctx, callerKeys]: Parameters<ToolBackend['call']>): Promise<CallToolResult> {
    let session: Session;
    try {
      // With a session open there is no `await` here: nothing comes between choosing it and counting the call.
      session = this.#closed || this.#current.ended !== undefined ? await this.#next(ctx.signal) : this.#current;
    } catch (error: unknown) {
      // Whatever went wrong while a session was opened, this call was never sent.
      const unsent = error instanceof UpstreamNotSentError ? error : new UpstreamNotSentError('session');
      return httpUpstreamFailure(name, unsent, ctx.signal.aborted)!;
    }
    session.calls++;
    try {
      const result = await session.backend.call(name, args, ctx, callerKeys);
      this.#answered(session, httpStatusOf(result));
      return result;
    } finally {
      session.calls--;
      this.#retire(session);
    }
  }

  /**
   * In one step: nothing new is opened, an attempt in progress is abandoned, and every connection of every session is
   * destroyed. Then the current session gets one `DELETE`, also when the server ended it and none has taken its place
   * (a 400 doesn't say for sure that it did). Within the 2 s of that `DELETE`. Safe to call more than once.
   */
  close(): Promise<void> {
    this.#closing ??= this.#stop();
    return this.#closing;
  }

  async #stop(): Promise<void> {
    this.#closed = true;
    this.#wake?.();
    const closed = [...this.#transports].map((transport) => transport.close());
    // A `DELETE` for another session began before this, so its 2 s are over sooner.
    await Promise.all([...closed, this.#current.transport.endSession(), ...this.#endings]);
  }

  /** The session after the one the server ended. Rejects if there is none, or `signal` aborts first. */
  #next(signal: AbortSignal): Promise<Session> {
    if (this.#closed || signal.aborted) return Promise.reject(new UpstreamNotSentError('unreachable'));
    if (this.#toolsChanged) return Promise.reject(new UpstreamNotSentError('tools_changed'));
    // Cleared before any call that waits for it goes on, so the call after a failure tries again.
    this.#attempt ??= this.#start().finally(() => (this.#attempt = undefined));
    const attempt = this.#attempt;
    return new Promise((resolve, reject) => {
      // A caller that gives up leaves the attempt to the others.
      const gaveUp = (): void => reject(new UpstreamNotSentError('unreachable'));
      const done = (): void => signal.removeEventListener('abort', gaveUp);
      signal.addEventListener('abort', gaveUp, { once: true });
      attempt.finally(done).then(resolve, reject);
    });
  }

  /** Waits until an attempt may start, if the last one started less than a second ago, and makes it. */
  async #start(): Promise<Session> {
    const wait = this.#attemptAt + SESSION_ATTEMPT_MS - this.#options.now();
    if (wait > 0) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.ceil(wait));
        this.#wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      if (this.#closed) throw new UpstreamNotSentError('unreachable');
    }
    this.#attemptAt = this.#options.now();
    return this.#open();
  }

  async #open(): Promise<Session> {
    const since = this.#options.monitor.mark();
    const { transport, backend } = this.#options.open();
    this.#transports.add(transport);
    try {
      const session: Session = { transport, backend: await backend, calls: 0, ended: undefined };
      // It can have finished in the moment the backend closed. Its client then has no connection, and a call through it
      // would count as one that may have run.
      if (this.#closed) throw new UpstreamNotSentError('unreachable');
      const old = this.#current;
      this.#current = session;
      this.#options.monitor.reopened(old.ended, since);
      this.#retire(old);
      return session;
    } catch (error: unknown) {
      // Abandoned: `close` has closed its transport too, and only the current session gets a `DELETE`.
      if (this.#closed) throw new UpstreamNotSentError('unreachable');
      this.#finish(transport, transport.endSession());
      if (error instanceof UpstreamNotSentError && error.reason === 'tools_changed') {
        this.#toolsChanged = true;
        this.#options.monitor.toolsChanged();
      }
      this.#options.monitor.sessionFailed(error);
      throw error;
    }
  }

  /**
   * A 404 or a 400 to a call ends the session that call was sent on, if that one had an ID. Only that one: a session that
   * was replaced had ended before, so a late answer from it changes nothing.
   */
  #answered(session: Session, status: number | undefined): void {
    if ((status !== 404 && status !== 400) || session.ended !== undefined || !session.transport.hasSession) return;
    if (status === 400) {
      const now = this.#options.now();
      if (now - this.#badRequestAt < SESSION_BAD_REQUEST_MS) return;
      this.#badRequestAt = now;
    }
    session.ended = status;
  }

  /**
   * Closes a session that another has replaced, once no call runs on it and its last cancel notice is out. One that a 400
   * ended may still be open at the server, so it gets a `DELETE`; not when that would end another session in use, which
   * the server gave the same ID, and not once the backend closes (§3.7).
   */
  #retire(session: Session): void {
    if (session === this.#current || session.calls > 0 || this.#closed) return;
    const { transport } = session;
    const close = (): Promise<void> => (session.ended === 400 && !this.#closed && !transport.sharesSession ? transport.endSession() : transport.close());
    this.#finish(transport, transport.idle().then(close));
  }

  /** The ID of a session is searched for until its `ending` is done. */
  #finish(transport: UpstreamHttpTransport, ending: Promise<void>): void {
    const done = ending.then(() => {
      transport.forgetSession();
      this.#transports.delete(transport);
      this.#endings.delete(done);
    });
    this.#endings.add(done);
  }
}
