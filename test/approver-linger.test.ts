/**
 * The approver listener answers some requests before it has read the body
 * (401, 403, 404, 405, 413, 415). A client still sending gets that answer: the
 * connection half-closes and lingers (`src/transport/linger.ts`), on the Unix
 * socket and on loopback TCP. Nothing here depends on a fast machine: the
 * waits only give a broken connection the chance to show.
 */
import { describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { connect } from 'node:net';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { ApprovalQueue } from '../src/approvals/queue.js';
import { startApproverListener } from '../src/approver/listener.js';
import { createStaticPrincipal } from '../src/identity/static.js';
import { createAnswers } from '../src/transport/answers.js';

const PRINCIPAL = createStaticPrincipal({ issuer: 'static', subject: 's', tenant: 'local', userKey: 'k', role: 'finance' });
const KINDS = ['socket', 'tcp'] as const;
type Kind = (typeof KINDS)[number];

const DECISION = '/v0/holds/hold_x/decision';

/** A listener whose identity hook takes `Bearer good` only, counting what it is asked and what is begun. */
async function start(kind: Kind) {
  const dir = await mkdtemp(join(tmpdir(), 'linger-'));
  const seen = { authenticated: 0, begun: 0 };
  const inner = createAnswers();
  const listener = await startApproverListener({
    queue: {} as ApprovalQueue,
    authenticate: (authorization) => {
      seen.authenticated += 1;
      return authorization === 'Bearer good' ? Promise.resolve(PRINCIPAL) : Promise.reject(new Error('no'));
    },
    answers: { ...inner, begin: (made) => ((seen.begun += 1), inner.begin(made)) },
    options: kind === 'tcp' ? { tcp: {}, maxBodyBytes: 100_000 } : { socketPath: join(dir, 'a.sock'), maxBodyBytes: 100_000 },
  });
  const at = listener.address;
  const place = 'socketPath' in at ? { path: at.socketPath } : { host: at.host, port: at.port };
  const stop = async (): Promise<void> => {
    await listener.close();
    await rm(dir, { recursive: true, force: true });
  };
  return { listener, place, seen, stop };
}

interface Early {
  readonly status: number;
  readonly method: string;
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  /** The `Content-Length` sent; default the size of the body below. */
  readonly declared?: number;
}

const json = { 'content-type': 'application/json' };
/** Each status the listener gives before it has read the body, on either kind. */
const EARLY: readonly Early[] = [
  { status: 401, method: 'POST', path: DECISION, headers: { ...json, authorization: 'Bearer bad' } },
  { status: 403, method: 'POST', path: DECISION, headers: { ...json, origin: 'https://evil.example' } },
  { status: 404, method: 'POST', path: '/nowhere', headers: json },
  { status: 405, method: 'PUT', path: DECISION, headers: json },
  { status: 413, method: 'POST', path: DECISION, headers: json, declared: 200_000 },
  { status: 415, method: 'POST', path: DECISION, headers: { 'content-type': 'text/plain' } },
];
const SIZE = 60_000;

const head = (early: Early, length: number, extra = ''): string =>
  `${early.method} ${early.path} HTTP/1.1\r\nHost: localhost\r\n${Object.entries(early.headers)
    .map(([name, value]) => `${name}: ${value}\r\n`)
    .join('')}Content-Length: ${length}\r\n${extra}\r\n`;

/** A client that keeps its own side open after the server's FIN, and notes what goes wrong. */
function client(place: { path: string } | { host: string; port: number }) {
  const socket: Socket = connect({ ...place, allowHalfOpen: true });
  const got = { text: '', errors: [] as string[], closed: false };
  socket.on('data', (chunk) => (got.text += String(chunk)));
  socket.on('error', (error: NodeJS.ErrnoException) => got.errors.push(error.code ?? 'error'));
  socket.on('close', () => (got.closed = true));
  const ended = new Promise<void>((resolve) => {
    socket.once('end', () => resolve());
    socket.once('close', () => resolve());
  });
  const status = (): number => Number(got.text.slice(9, 12));
  return { socket, got, ended, status };
}

/**
 * Resolves once the connection is gone, writing now and then: a half-closed client learns it only by writing.
 * An empty line, which the server's parser skips between requests: anything else would end the connection itself.
 */
async function gone(c: ReturnType<typeof client>): Promise<void> {
  while (!c.got.closed) {
    c.socket.write('\r\n');
    await sleep(100);
  }
}

describe.each(KINDS)('approver listener (%s): a client still sending gets its refusal', (kind) => {
  it.each(EARLY)('answers $status to a body written in two parts, and the connection takes the rest', async (early) => {
    const l = await start(kind);
    try {
      const c = client(l.place);
      const length = early.declared ?? SIZE;
      c.socket.write(head(early, length) + 'x'.repeat(SIZE / 2));
      await c.ended;
      c.socket.write('x'.repeat(SIZE / 2));
      await sleep(100);
      c.socket.write('x');
      await sleep(100);
      expect([c.status(), c.got.errors]).toEqual([early.status, []]);
      c.socket.destroy();
    } finally {
      await l.stop();
    }
  });

  it.each(EARLY)('answers $status to a node:http client sending 60,000 bytes', async (early) => {
    const l = await start(kind);
    try {
      const { declared } = early;
      const outcomes: string[] = [];
      for (let i = 0; i < 20; i += 1) {
        outcomes.push(
          await new Promise<string>((resolve) => {
            const where = 'path' in l.place ? { socketPath: l.place.path } : l.place;
            const req = request(
              { ...where, method: early.method, path: early.path, headers: { ...early.headers, 'content-length': declared ?? SIZE } },
              (res) => {
                res.resume();
                res.on('end', () => resolve(String(res.statusCode)));
                res.on('error', () => resolve('answer lost'));
              },
            );
            req.on('error', (error: NodeJS.ErrnoException) => resolve(`none ${error.code ?? ''}`));
            req.end(Buffer.alloc(SIZE, 'x'));
          }),
        );
      }
      expect(outcomes).toEqual(Array.from({ length: 20 }, () => String(early.status)));
    } finally {
      await l.stop();
    }
  });

  it('answers 413 to a chunked body passing the limit while it is read, and takes the rest', async () => {
    const l = await start(kind);
    try {
      const c = client(l.place);
      const chunk = `${(120_000).toString(16)}\r\n${'x'.repeat(120_000)}\r\n`;
      c.socket.write(`POST ${DECISION} HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nAuthorization: Bearer good\r\nTransfer-Encoding: chunked\r\n\r\n${chunk}`);
      await c.ended;
      c.socket.write(chunk);
      await sleep(100);
      c.socket.write(chunk);
      await sleep(100);
      expect([c.status(), c.got.errors]).toEqual([413, []]);
      c.socket.destroy();
    } finally {
      await l.stop();
    }
  });

  it.each(EARLY.filter((early) => early.status !== 401))(
    'does not serve, authenticate or count a request behind a $status',
    async (early) => {
      const l = await start(kind);
      try {
        const c = client(l.place);
        const second = `GET /v0/holds HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer good\r\n\r\n`;
        const length = early.declared ?? 2;
        // A 413's body is longer than what follows, so there the second request is part of the unread body.
        c.socket.write(head(early, length) + 'xx' + second);
        await c.ended;
        c.socket.write(second);
        await sleep(200);
        expect([c.status(), l.seen]).toEqual([early.status, { authenticated: 0, begun: 1 }]);
        c.socket.destroy();
      } finally {
        await l.stop();
      }
    },
  );

  it('does not serve a request sent after a 401 on the same connection', async () => {
    const l = await start(kind);
    try {
      const c = client(l.place);
      c.socket.write(head(EARLY[0]!, 2) + 'xx');
      await c.ended;
      const later = 'GET /v0/holds HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer good\r\n\r\n';
      // Twice: on TCP the first write to a destroyed connection shows nothing yet.
      c.socket.write(later);
      await sleep(100);
      c.socket.write(later);
      await sleep(100);
      expect([c.status(), c.got.errors, l.seen]).toEqual([401, [], { authenticated: 1, begun: 1 }]);
      c.socket.destroy();
    } finally {
      await l.stop();
    }
  });

  it('ends the connection on a flood of later requests, before the linger does', async () => {
    const l = await start(kind);
    try {
      const c = client(l.place);
      c.socket.write(head(EARLY[0]!, 2) + 'xx');
      await c.ended;
      const from = performance.now();
      c.socket.write('GET /v0/holds HTTP/1.1\r\nHost: localhost\r\n\r\n'.repeat(20));
      await gone(c);
      // The linger alone would take 2 s.
      expect(performance.now() - from).toBeLessThan(1_500);
      expect(l.seen).toEqual({ authenticated: 1, begun: 1 });
    } finally {
      await l.stop();
    }
  });

  it('ends a lingering connection that the client never closes', async () => {
    const l = await start(kind);
    try {
      const c = client(l.place);
      c.socket.write(head(EARLY[0]!, SIZE) + 'x');
      await c.ended;
      expect(c.got.closed).toBe(false);
      await gone(c);
      expect(c.status()).toBe(401);
    } finally {
      await l.stop();
    }
  }, 20_000);

  it('close() does not wait for a lingering client', async () => {
    const l = await start(kind);
    const c = client(l.place);
    try {
      c.socket.write(head(EARLY[0]!, SIZE) + 'x');
      await c.ended;
      // Lingering: the connection still takes what the client sends.
      c.socket.write('x');
      await sleep(100);
      c.socket.write('x');
      await sleep(100);
      expect(c.got.errors).toEqual([]);
      const from = performance.now();
      await l.listener.close();
      // The linger alone would take most of 2 s more.
      expect(performance.now() - from).toBeLessThan(1_500);
      await gone(c);
    } finally {
      c.socket.destroy();
      await l.stop();
    }
  });
});
