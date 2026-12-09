/**
 * T-M9 (plan 19-01): variant II, thin relays to one gate process
 * (ADR-001 §4.7 option (ii); 19-TM9-lock-handoff.md §3).
 *
 * - The gate holds the write lock for its lifetime and owns the one writer.
 * - The copies are relays: they connect to a Unix socket in a 0700 directory
 *   and exchange frames, each a 4-byte big-endian length followed by UTF-8
 *   JSON.
 * - At L1 a relay's SDK client sends its JSON-RPC messages through the
 *   socket (`SocketTransport`) to an SDK server in the gate, one per
 *   connection.
 * - At the commit-loop layer a relay sends `{ id, args }` call requests
 *   (`RelayClient`), and the gate answers `{ id }` once the call's durable
 *   records are on disk, or `{ id, error }`.
 *
 * TM9-5: a round trip preserves every frame and its order.
 *
 * @since v2.0 (Phase 19, plan 19-01)
 */

import { chmodSync, lstatSync, mkdirSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import type { Server as NetServer, Socket } from 'node:net';
import type { JSONRPCMessage, Transport } from '@modelcontextprotocol/server';
import type { W1Args } from './writer.js';

/** No frame may be longer than this. */
export const MAX_FRAME_BYTES = 16 * 1024 * 1024;

/** One frame: a 4-byte big-endian length, then the value as UTF-8 JSON. */
export function encodeFrame(value: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(value), 'utf8');
  if (body.length > MAX_FRAME_BYTES) throw new Error(`relay: a frame of ${body.length} bytes is over the limit`);
  const out = Buffer.allocUnsafe(4 + body.length);
  out.writeUInt32BE(body.length, 0);
  body.copy(out, 4);
  return out;
}

/** Reassembles frames from arbitrary chunks, in order. */
export class FrameDecoder {
  private buf: Buffer = Buffer.alloc(0);

  /** Adds a chunk and returns every frame it completed, in order. */
  push(chunk: Buffer): unknown[] {
    this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);
    const out: unknown[] = [];
    let at = 0;
    while (this.buf.length - at >= 4) {
      const len = this.buf.readUInt32BE(at);
      if (len > MAX_FRAME_BYTES) throw new Error(`relay: a frame header announces ${len} bytes, over the limit`);
      if (this.buf.length - at - 4 < len) break;
      out.push(JSON.parse(this.buf.toString('utf8', at + 4, at + 4 + len)));
      at += 4 + len;
    }
    this.buf = at === this.buf.length ? Buffer.alloc(0) : this.buf.subarray(at);
    return out;
  }

  /** Bytes held back waiting for the rest of a frame. */
  get pending(): number {
    return this.buf.length;
  }
}

/** An SDK 2.x transport over a framed Unix-socket connection (either end). */
export class SocketTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: <T extends JSONRPCMessage>(message: T) => void;
  private readonly decoder = new FrameDecoder();
  private closed = false;

  constructor(private readonly socket: Socket) {}

  start(): Promise<void> {
    this.socket.on('data', (chunk: Buffer) => {
      let frames: unknown[];
      try {
        frames = this.decoder.push(chunk);
      } catch (err) {
        this.onerror?.(err as Error);
        return;
      }
      for (const f of frames) this.onmessage?.(f as JSONRPCMessage);
    });
    this.socket.on('error', (err) => this.onerror?.(err));
    this.socket.on('close', () => {
      if (this.closed) return;
      this.closed = true;
      this.onclose?.();
    });
    return Promise.resolve();
  }

  send(message: JSONRPCMessage): Promise<void> {
    this.socket.write(encodeFrame(message));
    return Promise.resolve();
  }

  close(): Promise<void> {
    if (!this.closed) {
      this.closed = true;
      this.socket.end();
      this.onclose?.();
    }
    return Promise.resolve();
  }
}

/** Creates the relay socket's directory with mode 0700 and returns the socket path inside it. */
export function socketDirectory(dir: string): string {
  mkdirSync(dir, { mode: 0o700 });
  chmodSync(dir, 0o700);
  const mode = lstatSync(dir).mode & 0o777;
  if (mode !== 0o700) throw new Error(`relay: the socket directory has mode ${mode.toString(8)}, not 700`);
  const path = `${dir}/gate.sock`;
  // sun_path is 104 bytes on macOS and 108 on Linux, including the NUL.
  if (Buffer.byteLength(path) > 100) throw new Error('relay: the socket path is too long for a Unix socket');
  return path;
}

/** Listens on the gate's socket; `onSocket` gets every relay connection. */
export function listenGate(socketPath: string, onSocket: (socket: Socket) => void): Promise<NetServer> {
  return new Promise((resolve, reject) => {
    const server = createServer(onSocket);
    server.once('error', reject);
    server.listen(socketPath, () => {
      server.off('error', reject);
      resolve(server);
    });
  });
}

/** Connects to the gate's socket. */
export function connectSocket(socketPath: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath, () => {
      socket.off('error', reject);
      resolve(socket);
    });
    socket.once('error', reject);
  });
}

/** A commit-loop call request and its answer. */
export interface RelayRequest {
  readonly id: number;
  readonly args: W1Args;
}
export interface RelayAnswer {
  readonly id: number;
  readonly error?: string;
}

/** The gate's side of the commit-loop protocol: runs `call` for each request and answers in completion order. */
export function serveCommitLoop(socket: Socket, call: (args: W1Args) => Promise<unknown>): void {
  const decoder = new FrameDecoder();
  socket.on('data', (chunk: Buffer) => {
    for (const frame of decoder.push(chunk)) {
      const req = frame as RelayRequest;
      call(req.args).then(
        () => socket.write(encodeFrame({ id: req.id } satisfies RelayAnswer)),
        (err: unknown) => socket.write(encodeFrame({ id: req.id, error: String(err) } satisfies RelayAnswer)),
      );
    }
  });
  socket.on('error', () => undefined);
}

/** A relay's side of the commit-loop protocol. */
export class RelayClient {
  private readonly decoder = new FrameDecoder();
  private readonly waiting = new Map<number, { resolve: () => void; reject: (err: Error) => void }>();
  private nextId = 1;

  constructor(private readonly socket: Socket) {
    socket.on('data', (chunk: Buffer) => {
      for (const frame of this.decoder.push(chunk)) {
        const ans = frame as RelayAnswer;
        const w = this.waiting.get(ans.id);
        if (!w) continue;
        this.waiting.delete(ans.id);
        if (ans.error === undefined) w.resolve();
        else w.reject(new Error(`gate: ${ans.error}`));
      }
    });
    socket.on('close', () => {
      for (const w of this.waiting.values()) w.reject(new Error('relay: the gate closed the connection'));
      this.waiting.clear();
    });
  }

  /** One W1 call through the gate; resolves once its durable records are on disk. */
  call(args: W1Args): Promise<void> {
    const id = this.nextId++;
    return new Promise<void>((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      this.socket.write(encodeFrame({ id, args } satisfies RelayRequest));
    });
  }

  close(): void {
    this.socket.end();
  }
}
