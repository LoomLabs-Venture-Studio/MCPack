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
