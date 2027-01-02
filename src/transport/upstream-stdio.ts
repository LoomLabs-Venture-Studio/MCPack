/**
 * MCPack's own stdio client transport for proxy mode (18-18): it starts the
 * upstream MCP server as a child process and speaks newline-delimited
 * JSON-RPC with it, so MCPack, not the SDK, decides the child's environment
 * and how it is stopped.
 *
 * The SDK's `StdioClientTransport` is deliberately not used (D-18-30): it
 * spawns with `{ ...getDefaultEnvironment(), ...env }`, which always adds
 * `HOME`, `LOGNAME`, `SHELL`, `TERM` and `USER` on POSIX (and a longer list on
 * Windows) whatever `env` says, and on Windows it goes through `cross-spawn`,
 * which runs `.cmd` and `.bat` commands through `cmd.exe`. This transport:
 * - spawns with exactly the environment it is given, nothing added, and
 *   `shell: false`; the child's stderr is inherited;
 * - splits stdout on the newline byte at the `Buffer` level, strips a
 *   trailing `\r`, skips empty lines, and holds at most
 *   {@link UPSTREAM_MAX_MESSAGE_BYTES} (or `maxMessageBytes`) of one message.
 *   A longer message closes the transport (and stops the child): the reply
 *   it carried can't be read, and the request waiting for it fails;
 * - parses each line as strict UTF-8, JSON and a JSON-RPC message (the SDK's
 *   `parseJSONRPCMessage`); a line that is none of these is reported through
 *   `onerror` with a fixed text, never its content, and skipped;
 * - closes by ending the child's stdin, then `SIGTERM` after
 *   {@link UPSTREAM_CLOSE_GRACE_MS}, then `SIGKILL` after
 *   {@link UPSTREAM_TERM_GRACE_MS}, and resolves once the child has exited,
 *   so its PID is gone when `close()` resolves, also when it is called while
 *   the child starts. A child that hasn't exited
 *   {@link UPSTREAM_KILL_GRACE_MS} after `SIGKILL` (one MCPack may not
 *   signal, such as a server that runs as another user) is given up: a line
 *   names its process ID, it may still run, and it no longer keeps this
 *   process alive;
 * - reports the child's own exit through `onclose`, once, after the rest of
 *   its output has been read (bounded by the close grace, in case another
 *   process still holds its stdout);
 * - writes nothing more once the child has gone (21D; {@link UpstreamStdioTransport.gone}):
 *   {@link UpstreamGoneError} says that a message was never written, and
 *   nothing else does.
 *
 * @since v2.0 (Phase 18)
 */
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { parseJSONRPCMessage, serializeMessage } from '@modelcontextprotocol/server';
import type { JSONRPCMessage, Transport } from '@modelcontextprotocol/server';
import { decodeUtf8Strict } from './ingress.js';

// ─── Constants ─────────────────────────────────────────────────────────────────

/**
 * The longest message read from the upstream: 10 MiB, the SDK's own stdio
 * default (`STDIO_DEFAULT_MAX_BUFFER_SIZE`).
 *
 * @since v2.0 (Phase 18)
 */
export const UPSTREAM_MAX_MESSAGE_BYTES = 10 * 1024 * 1024;

/**
 * How long `close()` waits for the child to exit after ending its stdin
 * before sending `SIGTERM`, and how long the transport waits for the child's
 * output to end after it exited.
 *
 * @since v2.0 (Phase 18)
 */
export const UPSTREAM_CLOSE_GRACE_MS = 2_000;

/**
 * How long `close()` waits for the child to exit after `SIGTERM` before
 * sending `SIGKILL`.
 *
 * @since v2.0 (Phase 18)
 */
export const UPSTREAM_TERM_GRACE_MS = 2_000;

/**
 * How long `close()` waits for the child to exit after `SIGKILL`, sent or
 * refused, before it gives the child up.
 *
 * @since v2.0 (Phase 22)
 */
export const UPSTREAM_KILL_GRACE_MS = 2_000;

const NEWLINE = 0x0a;
const CARRIAGE_RETURN = 0x0d;
/** First capacity of the pending-line buffer; a larger one is released once its message ends. */
const INITIAL_LINE_CAPACITY = 16 * 1024;
const NO_BYTES: Buffer = Buffer.alloc(0);

/** An error code from Node's spawn (`ENOENT`, `EACCES`…), else none. */
const ERROR_CODE = /^E[A-Z0-9]+$/;

// ─── Options and errors ────────────────────────────────────────────────────────

/**
 * What {@link UpstreamStdioTransport} starts.
 *
 * @since v2.0 (Phase 18)
 */
export interface UpstreamStdioOptions {
  readonly command: string;
  readonly args: readonly string[];
  /** The child's whole environment: nothing is added to it. */
  readonly env: Readonly<Record<string, string>>;
  readonly cwd?: string;
  /** Per-message byte limit; default {@link UPSTREAM_MAX_MESSAGE_BYTES}. */
  readonly maxMessageBytes?: number;
  /** Default {@link UPSTREAM_CLOSE_GRACE_MS}. */
  readonly closeGraceMs?: number;
  /** Default {@link UPSTREAM_TERM_GRACE_MS}. */
  readonly termGraceMs?: number;
  /**
   * Told once, when the child has gone and `close()` wasn't called: true when it exited, false when it no longer takes
   * messages for another reason (a write to it failed, or it sent a message over the limit and is being stopped).
   */
  readonly onGone?: (exited: boolean) => void;
  /** The server's ID, which that line names when given. */
  readonly upstream?: string;
  /** The operator log, for the line about a child that `close()` gave up; default `console.error`. */
  readonly log?: (line: string) => void;
}

/**
 * The upstream could not be started. Carries Node's error code only, never
 * the command, its arguments or its environment (Node's own spawn error
 * lists the arguments).
 *
 * @since v2.0 (Phase 18)
 */
export class UpstreamStartError extends Error {
  readonly code: string | undefined;

  constructor(code: string | undefined) {
    super(`MCPack: the upstream could not be started${code === undefined ? '' : ` (${code})`}.`);
    this.name = 'UpstreamStartError';
    this.code = code;
  }
}

/**
 * The child had gone before the message was written, so it got no byte of it. Its own class, so that nothing else is
 * taken for it: a failed write, the SDK's "Not connected" and a lost answer don't say what the child got.
 *
 * @since v2.0 (Phase 21)
 */
export class UpstreamGoneError extends Error {
  constructor() {
    super('MCPack: the upstream is not connected.');
    this.name = 'UpstreamGoneError';
  }
}

/** Node's error code (spawn errors are plain `Error`s with a string `code`), else none. */
function errorCode(error: unknown): string | undefined {
  const code: unknown = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && ERROR_CODE.test(code) ? code : undefined;
}

// ─── UpstreamStdioTransport ────────────────────────────────────────────────────

/**
 * See the module documentation.
 *
 * @since v2.0 (Phase 18)
 */
export class UpstreamStdioTransport implements Transport {
  onmessage?: Transport['onmessage'];
  onclose?: Transport['onclose'];
  onerror?: Transport['onerror'];

  private readonly maxMessageBytes: number;
  private readonly closeGraceMs: number;
  private readonly termGraceMs: number;
  private child: ChildProcess | undefined;
  private started = false;
  /** The child is running: its process exists and hasn't exited. */
  private running = false;
  private exited: Promise<void> = Promise.resolve();
  private closing: Promise<void> | undefined;
  private finished = false;
  private goneTold = false;
  /** Set once the child exited by itself, until its output ends. */
  private outputTimer: NodeJS.Timeout | undefined;
  /** The current message's bytes are `line[0, size)`. */
  private line: Buffer = NO_BYTES;
  private size = 0;

  constructor(private readonly options: UpstreamStdioOptions) {
    this.maxMessageBytes = options.maxMessageBytes ?? UPSTREAM_MAX_MESSAGE_BYTES;
    this.closeGraceMs = options.closeGraceMs ?? UPSTREAM_CLOSE_GRACE_MS;
    this.termGraceMs = options.termGraceMs ?? UPSTREAM_TERM_GRACE_MS;
  }

  /**
   * The child's process ID while it runs.
   *
   * @internal Exposed for tests.
   */
  get pid(): number | undefined {
    return this.running ? this.child?.pid : undefined;
  }

  /**
   * Nothing more is written to the child: it isn't running, it is being stopped, or a write to it has failed (also when
   * it runs on with its stdin closed). Once started and gone, it stays gone. What was written before may still be answered.
   *
   * @since v2.0 (Phase 21)
   */
  get gone(): boolean {
    // Node's `writable` is false from the first failed write on, before that write's callback runs.
    return !this.running || this.closing !== undefined || this.finished || this.child?.stdin?.writable !== true;
  }

  /**
   * Starts the child. Resolves once it has spawned; rejects with
   * {@link UpstreamStartError} if it can't be. May be called once.
   */
  async start(): Promise<void> {
    if (this.started) throw new Error('MCPack: the upstream transport was already started.');
    this.started = true;
    if (this.closing !== undefined) throw new Error('MCPack: the upstream transport is closed.');
    let child: ChildProcess;
    try {
      child = spawn(this.options.command, [...this.options.args], {
        env: { ...this.options.env },
        // Own, also when there is none: Node would read an inherited one.
        cwd: Object.hasOwn(this.options, 'cwd') ? this.options.cwd : undefined,
        shell: false,
        stdio: ['pipe', 'pipe', 'inherit'],
        windowsHide: true,
      });
    } catch (error: unknown) {
      this.finish();
      throw new UpstreamStartError(errorCode(error));
    }
    this.child = child;
    // Node has the process ID as soon as the process exists, and says `spawn` a turn later. The child is owned from here
    // on: a `close()` that comes before `spawn` stops it like any other.
    const spawned = child.pid !== undefined;
    if (spawned) {
      this.running = true;
      this.exited = new Promise<void>((done) => {
        child.once('exit', () => {
          this.running = false;
          this.tellGone(true);
          done();
        });
      });
      void this.exited.then(() => this.afterExit());
      // An error of a child that runs (a failed kill) is reported, never thrown.
      child.on('error', this.onChildError);
    }
    // Writing to a child that has gone is an EPIPE here: reported, never an uncaught error.
    child.stdin?.on('error', (error: Error) => {
      this.tellGone(false);
      this.onChildError(error);
    });
    child.stdout?.on('data', this.onData);
    child.stdout?.on('error', this.onChildError);
    child.once('close', () => this.finish());
    await new Promise<void>((resolve, reject) => {
      if (spawned) return void child.once('spawn', () => resolve());
      child.once('error', (error: Error) => {
        this.finish();
        reject(new UpstreamStartError(errorCode(error)));
      });
    });
  }

  /**
   * Writes one message as a single line; resolves once it has been handed to the child's stdin. Rejects with
   * {@link UpstreamGoneError} if nothing was written, and only then: from `write` on, the child may have the message.
   */
  async send(message: JSONRPCMessage): Promise<void> {
    if (this.gone) throw new UpstreamGoneError();
    await new Promise<void>((resolve, reject) => {
      this.child!.stdin!.write(serializeMessage(message), (error) => (error ? reject(error) : resolve()));
    });
  }

  /**
   * Stops the child (stdin end, then `SIGTERM`, then `SIGKILL`) and resolves
   * once it has exited, or once it is given up ({@link UPSTREAM_KILL_GRACE_MS}).
   * Calls `onclose` once. Safe to call more than once.
   */
  close(): Promise<void> {
    this.closing ??= this.stop();
    return this.closing;
  }

  // ─── Stopping ──────────────────────────────────────────────────────────────

  private async stop(): Promise<void> {
    const child = this.child;
    if (child !== undefined && this.running) {
      try {
        child.stdin?.end();
      } catch {
        // Already gone: the signals below still apply.
      }
      if (!(await this.exitsWithin(this.closeGraceMs))) {
        child.kill('SIGTERM');
        if (!(await this.exitsWithin(this.termGraceMs))) {
          child.kill('SIGKILL');
          if (!(await this.exitsWithin(UPSTREAM_KILL_GRACE_MS))) this.giveUp(child);
        }
      }
    }
    child?.stdin?.destroy();
    child?.stdout?.destroy();
    this.finish();
  }

  /** The child outlived `SIGKILL`, or could not be sent it: say so, and stop holding this process for it. */
  private giveUp(child: ChildProcess): void {
    child.unref();
    const log = this.options.log ?? ((line: string) => console.error(line));
    const { upstream } = this.options;
    const whose = upstream === undefined ? '' : `upstream ${JSON.stringify(upstream)}: `;
    log(
      `MCPack: ${whose}a tool server it started (process ${child.pid}) did not exit after SIGKILL, or MCPack may not signal it. ` +
        'It may still be running: stop it yourself.',
    );
  }

  /** True once the child has exited, false if `ms` passed first. */
  private async exitsWithin(ms: number): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), ms);
    });
    try {
      return await Promise.race([this.exited.then(() => true), timedOut]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** The child exited by itself: its output normally ends now; if another process holds it, stop waiting after the grace. */
  private afterExit(): void {
    if (this.finished || this.closing !== undefined) return;
    this.outputTimer = setTimeout(() => {
      this.child?.stdout?.destroy();
      this.finish();
    }, this.closeGraceMs);
    this.outputTimer.unref();
  }

  /** The child has gone and nobody asked it to: said once ({@link UpstreamStdioOptions.onGone}). */
  private tellGone(exited: boolean): void {
    if (this.goneTold || this.closing !== undefined) return;
    this.goneTold = true;
    this.options.onGone?.(exited);
  }

  /** The transport is over: drop any partial message and call `onclose` once. */
  private finish(): void {
    if (this.finished) return;
    this.finished = true;
    clearTimeout(this.outputTimer);
    this.child?.stdout?.off('data', this.onData);
    this.discard();
    this.onclose?.();
  }

  // ─── Reading ───────────────────────────────────────────────────────────────

  private readonly onData = (chunk: Buffer): void => {
    let from = 0;
    let newline = chunk.indexOf(NEWLINE);
    while (newline !== -1) {
      // False once the transport is closing (an over-long message, or onmessage closed it): stop reading.
      if (!this.append(chunk.subarray(from, newline))) return;
      this.endMessage();
      from = newline + 1;
      newline = chunk.indexOf(NEWLINE, from);
    }
    this.append(chunk.subarray(from));
  };

  /** Adds part of the current message; false (and the transport closes) when the message is too long. */
  private append(part: Buffer): boolean {
    if (this.finished || this.closing !== undefined) return false;
    if (part.length === 0) return true;
    const needed = this.size + part.length;
    if (needed > this.maxMessageBytes) {
      this.discard();
      this.reportError(new Error(`MCPack: the upstream sent a message over ${this.maxMessageBytes} bytes; closing it.`));
      this.tellGone(false);
      void this.close();
      return false;
    }
    if (needed > this.line.length) {
      const capacity = Math.min(this.maxMessageBytes, Math.max(needed, this.line.length * 2, INITIAL_LINE_CAPACITY));
      const grown = Buffer.alloc(capacity);
      this.line.copy(grown, 0, 0, this.size);
      this.line = grown;
    }
    part.copy(this.line, this.size);
    this.size = needed;
    return true;
  }

  /** A newline arrived: the current message is complete. */
  private endMessage(): void {
    let raw = this.line.subarray(0, this.size);
    if (raw[raw.length - 1] === CARRIAGE_RETURN) raw = raw.subarray(0, raw.length - 1);
    const text = raw.length === 0 ? '' : decodeUtf8Strict(raw);
    this.discard();
    if (text === '') return;
    if (text === undefined) return this.reportError(new Error('MCPack: the upstream sent a line that is not UTF-8; it was skipped.'));
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      return this.reportError(new Error('MCPack: the upstream sent a line that is not JSON; it was skipped.'));
    }
    let message: JSONRPCMessage;
    try {
      message = parseJSONRPCMessage(value);
    } catch {
      return this.reportError(new Error('MCPack: the upstream sent a line that is not a JSON-RPC message; it was skipped.'));
    }
    try {
      this.onmessage?.(message);
    } catch (error: unknown) {
      this.reportError(error);
    }
  }

  private discard(): void {
    this.size = 0;
    if (this.line.length > INITIAL_LINE_CAPACITY) this.line = NO_BYTES;
  }

  /** The child's, its stdin's or its stdout's `error` event: reported, never thrown. */
  private readonly onChildError = (error: Error): void => {
    this.reportError(error);
  };

  private reportError(error: unknown): void {
    this.onerror?.(error instanceof Error ? error : new Error(String(error)));
  }
}
