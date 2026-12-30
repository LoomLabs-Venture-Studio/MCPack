/**
 * Ends the process with `code` once stdout and stderr are written.
 * `process.exit()` alone drops what is still queued for a pipe, and a pipe can
 * be non-blocking (in CI, npx and tsx share it): the durable latency report
 * was cut off after 65,536 bytes. An empty write's callback runs after
 * everything queued before it, or with the error of a reader that is gone.
 */
export function flushAndExit(code: number): void {
  let left = 2;
  const done = (): void => {
    if (--left === 0) process.exit(code);
  };
  for (const stream of [process.stdout, process.stderr]) {
    // A closed reader must not turn the exit code into a crash.
    stream.on('error', () => undefined);
    stream.write('', done);
  }
}
