/**
 * What an operator learns about a remote tool server while the gate runs (Phase 21B contracts §7.5, §7.6): its entry in
 * `handle.metrics().upstreams`, and a line when the server's state changes. One per backend, told by every
 * session's transport. Nothing here holds a URL, a header, a credential, a session ID or any of the server's words.
 *
 * @since v2.0 (Phase 21)
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { MCPackMetrics } from './metrics.js';
import { UpstreamNotSentError, UpstreamUnknownError } from './transport/upstream-http.js';
import type { RequestEnd } from './transport/upstream-http.js';
import type { Repeated } from './transport/upstream-secrets.js';

/** At most one line of each kind in this time, by a steady clock. */
export const UPSTREAM_LINE_MS = 60_000;

/** The line for a withheld message, by what it repeated. */
const WITHHELD_LINES: Readonly<Record<Repeated, string>> = {
  credential: " repeated MCPack's credential in a reply; the reply was withheld. Change the credential, and ask the server's owner to stop printing it.",
  session: " repeated MCPack's session ID in a reply; the reply was withheld. Ask the server's owner to stop printing it; the credential need not change.",
};

const nameOf = (id: string): string => `MCPack: upstream ${JSON.stringify(id)}`;

/** The whole line for a withheld message: the monitor's, and `mcpack manifest pins --url` prints it too. */
export const withheldLine = (id: string, repeated: Repeated): string => `${nameOf(id)}${WITHHELD_LINES[repeated]}`;

/** What the last line about the server said, or what the server does now. */
type State = 'up' | 'unreachable' | 'untrusted' | 'address' | 'refused' | 'no_session';

/** One tool server's entry in `handle.metrics().upstreams`. */
export type UpstreamMetrics = MCPackMetrics['upstreams'][string];

export class UpstreamMonitor {
  readonly #counts = { answered: 0, refused: 0, notSent: 0, unknown: 0, sessions: 0, withheld: 0 };
  /** Set for the length of one call, to tell whether a transport was given it. */
  readonly #call = new AsyncLocalStorage<{ reached: boolean }>();
  /** When a line of each kind was last printed. */
  readonly #printed = new Map<string, number>();
  /** What the operator was last told. */
  #told: State = 'up';
  /** What the server did last, whether or not a line said it. */
  #state: State = 'up';
  #changed = false;
  /** Requests are numbered as they start; `#failedAt` is the last one that had started when a failure was last seen. */
  #started = 0;
  #failedAt = 0;
  /** The newest request to have started among those the server got. */
  #deliveredAt = 0;
  /** No line about the server's state until the start has succeeded: a failed start is a refusal. */
  #armed = false;
  readonly #name: string;
  readonly #log: (line: string) => void;
  readonly #now: () => number;
  /** Whether MCPack sends a credential: without one, a 401 or 403 refuses nothing of MCPack's. */
  readonly #hasSecrets: boolean;

  constructor(id: string, log: (line: string) => void, now: () => number, hasSecrets = true) {
    this.#hasSecrets = hasSecrets;
    this.#name = nameOf(id);
    this.#log = log;
    this.#now = now;
  }

  metrics(): UpstreamMetrics {
    // A server that refuses the credential was reached: the calls it refuses are counted as such.
    const reached = this.#state === 'up' || this.#state === 'refused';
    return { transport: 'http', state: this.#changed ? 'changed' : reached ? 'serving' : 'unreachable', ...this.#counts };
  }

  /** The first session is open. */
  started(): void {
    this.#counts.sessions++;
    this.#armed = true;
  }

  /** Taken where something starts that may later say the server answers again: see {@link reopened}. */
  mark(): number {
    return ++this.#started;
  }

  /** Runs one `tools/call`. One that no transport was given (no session, cancelled first, closing) was never sent. */
  async counted<T>(call: () => Promise<T>): Promise<T> {
    const mark = { reached: false };
    try {
      return await this.#call.run(mark, call);
    } finally {
      if (!mark.reached) this.#counts.notSent++;
    }
  }

  /** For every transport's `onRequest`. */
  readonly onRequest = (method: string): ((end: RequestEnd) => void) => {
    const isCall = method === 'tools/call';
    const mark = isCall ? this.#call.getStore() : undefined;
    if (mark !== undefined) mark.reached = true;
    const since = this.mark();
    return (end) => this.#ended(isCall, since, end);
  };

  /** For every transport's `onWithheld`: it must not throw. */
  readonly onWithheld = (repeated: Repeated): void => {
    this.#counts.withheld++;
    this.#print(`withheld_${repeated}`, WITHHELD_LINES[repeated]);
  };

  /**
   * A new session is open. `ended` is the status with which the server ended the one before, and `since` the
   * {@link mark} taken when the opening started.
   */
  reopened(ended: number | undefined, since: number): void {
    this.#counts.sessions++;
    if (ended !== undefined) this.#print('ended', ` ended the session (HTTP ${ended}); a new one is open.`);
    this.#recovered(since);
  }

  /** No new session could be opened. A certificate, the address rule and a refused credential have lines of their own. */
  sessionFailed(error: unknown): void {
    if (!this.#armed) return;
    let what = 'no usable answer';
    if (error instanceof UpstreamNotSentError) {
      if (error.reason === 'untrusted' || error.reason === 'tools_changed') return;
      if (error.code !== undefined) what = error.code;
    } else if (error instanceof UpstreamUnknownError && error.status !== undefined) {
      // A 401 to a notification of the opening reaches no `onRequest`, so it is said here; one already said isn't again.
      if (error.status === 401 || error.status === 403) return this.#refused(error.status);
      what = `HTTP ${error.status}`;
    }
    this.#failed('no_session', undefined, ` could not open a new session (${what}); calls are answered as not sent until it can.`);
  }

  /** Said once: the backend calls it once. */
  toolsChanged(): void {
    this.#changed = true;
    this.#failedAt = this.#started;
    this.#say(' now lists other tools than at startup; every call is refused until a restart. Review them with mcpack manifest pins.');
  }

  /** The counts are for `tools/call`; the lines about the connection also come from a session being opened. */
  #ended(isCall: boolean, since: number, { error, connection }: RequestEnd): void {
    const status = error instanceof UpstreamUnknownError ? error.status : undefined;
    if (isCall) {
      if (error === undefined) this.#counts.answered++;
      else if (error instanceof UpstreamNotSentError) this.#counts.notSent++;
      else if (status !== undefined && status >= 400 && status <= 499) this.#counts.refused++;
      else this.#counts.unknown++;
    }
    if (!this.#armed) return;
    // A call that was sent got through, however it ended. The state follows without a line.
    if (isCall && !(error instanceof UpstreamNotSentError)) this.#delivered(since);
    const code = error instanceof UpstreamNotSentError ? (error.code ?? 'error') : 'error';
    if (connection === 'address') {
      this.#failed('address', since, ' now answers from this machine, where its login wasn\'t confirmed; calls are answered as not sent. See docs/enforce-mode.md.');
    } else if (connection === 'untrusted') {
      this.#failed('untrusted', since, ` has a certificate MCPack doesn't trust (${code}); calls are answered as not sent.`);
    } else if (connection === 'unreachable' && isCall) {
      this.#failed('unreachable', since, ` can't be reached (${code}); calls are answered as not sent until it can.`);
    } else if (status === 401 || status === 403) {
      this.#refused(status);
    } else if (error === undefined && isCall) {
      this.#recovered(since);
    }
  }

  /** No `since`: `refused` reads as `serving` whenever it comes. */
  #refused(status: number): void {
    this.#failed(
      'refused',
      undefined,
      this.#hasSecrets
        ? ` refuses MCPack's credential (HTTP ${status}).`
        : ` needs a credential (HTTP ${status}): name it in secretHeaders and restart.`,
    );
  }

  /**
   * Whether its line is printed or held back, nothing that started before now can say that the server answers again.
   * The line is said even for a request older than one that got through; `state` then stays.
   */
  #failed(state: State, since: number | undefined, line: string): void {
    this.#failedAt = this.#started;
    const before = this.#state;
    this.#observe(state, line);
    if (since !== undefined && since < this.#deliveredAt) this.#state = before;
  }

  /** What started before the last failure was seen says nothing about the server now. */
  #delivered(since: number): void {
    this.#deliveredAt = Math.max(this.#deliveredAt, since);
    if (since > this.#failedAt) this.#state = 'up';
  }

  /** An answer to what was sent before the failure was seen says nothing about the server now. */
  #recovered(since: number): void {
    this.#delivered(since);
    if (since > this.#failedAt) this.#observe('up', ' answers again.');
  }

  /** A line when the state is not the one last told, so "answers again" follows only a line that said it doesn't. */
  #observe(state: State, line: string): void {
    this.#state = state;
    if (state !== this.#told && this.#print(state, line)) this.#told = state;
  }

  #print(kind: string, line: string): boolean {
    const now = this.#now();
    const last = this.#printed.get(kind);
    if (last !== undefined && now - last < UPSTREAM_LINE_MS) return false;
    this.#printed.set(kind, now);
    this.#say(line);
    return true;
  }

  #say(line: string): void {
    try {
      this.#log(`${this.#name}${line}`);
    } catch {
      // A log that fails changes no call.
    }
  }
}
