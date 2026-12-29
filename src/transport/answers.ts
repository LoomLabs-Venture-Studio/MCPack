/**
 * The answers on their way to their callers (22-23): one register per
 * assembly, which stdio, the HTTP edge and the approver API enter their
 * requests in, so a copy that leaves can wait until they are out of the
 * process. A tool has run by then; a caller that hears nothing may call again.
 *
 * An answer has left once the operating system has all of it: what is in a
 * pipe or a socket is still delivered when the process is gone, what is in
 * this process's own buffers is not.
 *
 * @since v2.0 (Phase 22)
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Socket } from 'node:net';

/** How long a copy that leaves waits for callers that don't read their answers. @since v2.0 (Phase 22) */
export const ANSWER_WAIT_MS = 5_000;

/** @since v2.0 (Phase 22) */
export interface Answers {
  /**
   * A request came in, or something is written. `made` tells whether its
   * answer is being written by now. The result is called once the answer has
   * left, or none will come; a second call does nothing.
   */
  begin(made: () => boolean): () => void;
  /** Resolves once what is open now has left; with `madeOnly`, only the answers being written now. */
  left(madeOnly?: boolean): Promise<void>;
  /** Aborts when nothing is waited for any longer: connections still open are cut. */
  readonly over: AbortSignal;
  end(): void;
}

/** @since v2.0 (Phase 22) */
export function createAnswers(): Answers {
  const open = new Set<{ readonly made: () => boolean; waiting?: (() => void)[] }>();
  const ending = new AbortController();
  return {
    begin(made) {
      const one: { readonly made: () => boolean; waiting?: (() => void)[] } = { made };
      open.add(one);
      return () => {
        if (open.delete(one)) for (const wake of one.waiting ?? []) wake();
      };
    },
    async left(madeOnly = false) {
      const now = [...open].filter((one) => !madeOnly || one.made());
      await Promise.all(now.map((one) => new Promise<void>((wake) => (one.waiting ??= []).push(wake))));
    },
    over: ending.signal,
    end: () => ending.abort(),
  };
}

/** The responses not closed yet, by connection. */
const unclosed = new WeakMap<Socket, Set<ServerResponse>>();

/**
 * Makes `res` close once its connection can carry no more answers, whether or
 * not its turn has come: when our side has ended (an answer that ends the
 * connection is out; the socket may stay open for what the client still sends),
 * and at the latest when the connection closes. Node closes the response being
 * written then, and none that waits behind it; whatever is kept until a response
 * closes (an entry of the register, a call of the SDK's that is cancelled when
 * its caller leaves) would be kept for good. Call it for every request that is
 * served, as it arrives.
 *
 * A connection carries one pair of listeners for all its open responses, and
 * none once they have closed.
 *
 * @since v2.0 (Phase 22)
 */
export function closeWithConnection({ socket }: IncomingMessage, res: ServerResponse): void {
  const open = unclosed.get(socket) ?? new Set();
  if (open.size === 0) {
    unclosed.set(socket, open);
    socket.once('finish', closeWaiting).once('close', closeWaiting);
  }
  open.add(res);
  res.once('close', () => {
    open.delete(res);
    if (open.size > 0) return;
    unclosed.delete(socket);
    socket.off('finish', closeWaiting).off('close', closeWaiting);
  });
}

function closeWaiting(this: Socket): void {
  for (const res of unclosed.get(this) ?? []) {
    // The one whose turn it is has the connection, and Node closes it.
    if (res.socket !== null) continue;
    res.destroy();
    res.emit('close');
  }
}
