/** A raw HTTP/1.1 client for the fuzzers (22-4): writes bytes as given and reads until the server ends the connection. */
import { connect } from 'node:net';
import type { NetConnectOpts } from 'node:net';
import { setTimeout as sleep, setImmediate as turn } from 'node:timers/promises';
import type { Answers } from '../../src/transport/answers.js';
import { split } from './generate.js';
import { Finding, check } from './model.js';

export interface Answer {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

const STALL_MS = 1_000;

/**
 * Sends `bytes`, split at `cuts`, on a connection of its own; gives all that came back. `half` ends the client's side
 * after the last byte. With `held`, the bytes from there on leave only once the server has ended its side; `reset` says
 * that the server didn't take them. The server waits for them 2 s only, so past {@link STALL_MS} between the last write
 * before and the last one after, as on a stalled runner, `reset` says nothing.
 */
export async function exchange(place: NetConnectOpts, bytes: Buffer, cuts: readonly number[], half = false, held?: number): Promise<{ received: string; reset: string | undefined }> {
  const socket = connect({ ...place, allowHalfOpen: held !== undefined });
  // Node resets a connection whose head it can't read, so an error here is an end like any other.
  let failed: Error | undefined;
  const closed = new Promise((resolve) => socket.on('error', (error) => (failed = error)).on('close', resolve));
  const ended = new Promise((resolve) => socket.on('end', resolve).on('close', resolve));
  let received = '';
  socket.setEncoding('latin1').on('data', (text: string) => (received += text));
  for (const part of split(bytes.subarray(0, held ?? bytes.length), cuts)) {
    if (!socket.destroyed) socket.write(part);
    // The server reads this part before the next one leaves.
    for (let n = 0; n < 3; n += 1) await turn();
  }
  // Taken before the answer is waited for, so what is measured is never less than the server's own wait.
  const sentAt = performance.now();
  let stalled = false;
  if (held !== undefined) {
    await ended;
    const rest = bytes.subarray(held);
    // Two writes with a pause: a server that has let go of the connection answers the first with a reset.
    for (const part of [rest.subarray(0, 1), rest.subarray(1)]) {
      if (!socket.destroyed) socket.write(part);
      await sleep(2);
    }
    stalled = performance.now() - sentAt > STALL_MS;
    socket.end();
  } else if (half) socket.end();
  await closed;
  return { received, reset: held === undefined || stalled ? undefined : failed?.message };
}

/** How long a server may take to let go of a connection that is gone. Wide, for a stalled runner. */
const LEFT_MS = 10_000;

/** Nothing is kept for a connection that is gone: every request entered in `answers` has left. Call it with every client closed. */
export async function allLeft(answers: Answers): Promise<void> {
  const bound = new AbortController();
  const left = await Promise.race([answers.left().then(() => true), sleep(LEFT_MS, false, { signal: bound.signal })]);
  bound.abort();
  check(left, 'nothing is kept for a connection that is gone');
}

/** The answers in what a server sent, in order; `100 Continue` is counted apart. Anything that isn't a whole answer is a finding. */
export function answersIn(received: string): { answers: Answer[]; continues: number } {
  const answers: Answer[] = [];
  let continues = 0;
  let rest = received;
  const take = (size: number): string => {
    check(size <= rest.length, 'an answer is cut short', received);
    const text = rest.slice(0, size);
    rest = rest.slice(size);
    return text;
  };
  while (rest !== '') {
    const head = /^HTTP\/1\.1 (\d{3}) [^\r\n]*\r\n((?:[^\r\n]+\r\n)*)\r\n/.exec(rest);
    if (head === null) throw new Finding('bytes that are no HTTP answer', rest.slice(0, 500));
    take(head[0].length);
    if (head[1] === '100') {
      continues += 1;
      continue;
    }
    const headers = Object.fromEntries([...head[2]!.matchAll(/([^:\r\n]+): *(.*)\r\n/g)].map(([, name, value]) => [name!.toLowerCase(), value!]));
    const chunked = headers['transfer-encoding'] === 'chunked';
    // An HTTP/1.0 client's answer may have neither header: the end of the connection ends it.
    let body = chunked ? '' : take(head[1] === '204' ? 0 : Number(headers['content-length'] ?? rest.length));
    for (let size = chunked ? -1 : 0; size !== 0; body += take(size + 2).slice(0, -2)) {
      size = Number.parseInt(take(rest.indexOf('\r\n') + 2), 16);
      check(Number.isInteger(size), 'an answer has no chunk where one is due', received);
    }
    answers.push({ status: Number(head[1]), headers, body });
  }
  return { answers, continues };
}
