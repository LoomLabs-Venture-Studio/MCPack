/** A raw HTTP/1.1 client for the fuzzers (22-4): writes bytes as given and reads until the server ends the connection. */
import { connect } from 'node:net';
import type { NetConnectOpts } from 'node:net';
import { setImmediate as turn } from 'node:timers/promises';
import { split } from './generate.js';
import { Finding, check } from './model.js';

export interface Answer {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

/** Sends `bytes`, split at `cuts`, on a connection of its own; gives all that came back. `half` ends the client's side after the last byte. */
export async function exchange(place: NetConnectOpts, bytes: Buffer, cuts: readonly number[], half = false): Promise<string> {
  const socket = connect(place);
  // Node resets a connection whose head it can't read, so an error here is an end like any other.
  const closed = new Promise((resolve) => socket.on('error', () => undefined).on('close', resolve));
  let received = '';
  socket.setEncoding('latin1').on('data', (text: string) => (received += text));
  for (const part of split(bytes, cuts)) {
    if (!socket.destroyed) socket.write(part);
    // The server reads this part before the next one leaves.
    for (let n = 0; n < 3; n += 1) await turn();
  }
  if (half) socket.end();
  await closed;
  return received;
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
    if (head === null) throw new Finding(`bytes that are no HTTP answer: ${JSON.stringify(rest.slice(0, 500))}`);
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
