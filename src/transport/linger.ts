/**
 * Closing a connection after an answer sent before the request body was read,
 * so a client still sending its body receives the answer. The MCP edge
 * (`http-edge.ts`) and the approver listener (`../approver/listener.ts`) use
 * it; both `node:http`, over TCP or a Unix socket.
 *
 * @since v2.0 (Phase 17)
 */
import type { Socket } from 'node:net';

/**
 * How long a connection stays open, discarding input, after an answer sent before
 * its body was read.
 */
const LINGER_MS = 2_000;

/**
 * Sockets closing after an answer sent before the body was read, each with the
 * number of later requests that arrived on it.
 */
const closing = new WeakMap<Socket, number>();

/**
 * Later requests ignored on a closing socket before it is destroyed. A well-behaved
 * client sends none after `Connection: close`, and a pipelining client a few at most;
 * past this, the connection is destroyed, so a flood can't make Node parse and hold
 * requests for the whole linger.
 */
const MAX_REQUESTS_WHILE_CLOSING = 8;

/**
 * Makes this socket close gracefully after its `Connection: close` answer. Call it
 * before the answer is written.
 *
 * Node calls `socket.destroySoon()` once such an answer is written. Destroying a
 * socket while the client is still sending its body makes the TCP stack send a
 * reset, and the client can lose the answer it was about to read (measured: most
 * clients sending 1 to 4 MiB lost an early 401). Here the socket half-closes instead
 * (FIN after the answer) while Node keeps reading and discarding the unread body,
 * and it is destroyed when the client closes or after {@link LINGER_MS}. Nothing is
 * buffered. Node keeps parsing what arrives meanwhile, so the socket is also marked
 * as closing: a request that arrives after the answer isn't served
 * ({@link ignoredAsClosing}).
 */
export function lingerOnClose(socket: Socket): void {
  closing.set(socket, 0);
  socket.destroySoon = (): void => {
    socket.end();
    const timer = setTimeout(() => socket.destroy(), LINGER_MS);
    timer.unref();
    socket.once('close', () => clearTimeout(timer));
  };
}

/**
 * Whether this request arrived on a closing socket (QA W3-M1): if so, the caller
 * does nothing with it: it is never checked, authenticated, built or answered, and
 * no state is kept for it. It is left unread rather than destroyed at once, because
 * destroying the socket while the client is still sending would reset the connection
 * and the client could lose the first answer; past MAX_REQUESTS_WHILE_CLOSING the
 * socket is destroyed anyway.
 */
export function ignoredAsClosing(socket: Socket): boolean {
  const later = closing.get(socket);
  if (later === undefined) return false;
  if (later >= MAX_REQUESTS_WHILE_CLOSING) socket.destroy();
  else closing.set(socket, later + 1);
  return true;
}
