/**
 * The HTTPS form of the end-to-end example (21B contracts §8.1, §8.4; HU-X1).
 *
 * CI runs the whole example. This checks what a passing run can't show: the
 * example's HTTPS server really requires its token, and it lists the tools the
 * checked-in manifest pins.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { manifestToolPins } from '../src/index.js';
import { loadManifest } from '../src/manifest/manifest.js';
import { makeHttpsFiles } from '../examples/e2e/certificates.js';

const EXAMPLE = (name: string): string => fileURLToPath(new URL(`../examples/e2e/${name}`, import.meta.url));

const dir = mkdtempSync(join(tmpdir(), 'mcpack-e2e-https-test-'));
const stops: (() => void)[] = [];
afterAll(() => {
  for (const stop of stops) stop();
  rmSync(dir, { recursive: true, force: true });
});

interface Answer {
  readonly status: number;
  readonly body: string;
}

describe("the HTTPS example's upstream", () => {
  it('answers 401 without its token or with another, and lists the pinned tools with it', { timeout: 60_000 }, async () => {
    const files = makeHttpsFiles(dir);
    const child = spawn(process.execPath, [EXAMPLE('https-upstream.mjs'), `--cert=${files.cert}`, `--key=${files.key}`, `--token-file=${files.serverToken}`], {
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    stops.push(() => child.kill('SIGKILL'));
    const line = await new Promise<string>((resolve) => createInterface({ input: child.stdout }).once('line', resolve));
    const url = line.replace('https-upstream: listening ', '');

    const ca = readFileSync(files.ca);
    const post = (message: unknown, authorization?: string): Promise<Answer> =>
      new Promise((resolve, reject) => {
        const headers = {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          ...(authorization === undefined ? {} : { Authorization: authorization }),
        };
        request(url, { method: 'POST', ca, headers, agent: false }, (response) => {
          let body = '';
          response.setEncoding('utf8').on('data', (chunk: string) => (body += chunk));
          response.on('end', () => resolve({ status: response.statusCode ?? 0, body }));
        })
          .on('error', reject)
          .end(JSON.stringify(message));
      });

    const list = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} };
    for (const authorization of [undefined, 'Bearer wrong', `Bearer ${'0'.repeat(files.token.length)}`, files.token]) {
      expect((await post(list, authorization)).status).toBe(401);
    }

    const listed = await post(list, `Bearer ${files.token}`);
    expect(listed.status).toBe(200);
    // One event of a stream: its `data` line holds the answer.
    const answer = JSON.parse(/^data: (.*)$/m.exec(listed.body)![1]!) as { result: { tools: Parameters<typeof manifestToolPins>[0] } };
    const { manifest } = loadManifest(EXAMPLE('manifest.json'));
    expect(manifest.tools).toEqual(manifestToolPins(answer.result.tools, 'counting'));

    // It stops when its stdin ends, as when run.ts is gone.
    const exited = new Promise<number | null>((resolve) => child.on('close', resolve));
    child.stdin.end();
    expect(await exited).toBe(0);
  });

  it('is a service with --port: an empty stdin leaves it listening, and SIGTERM stops it', { timeout: 60_000 }, async () => {
    const files = { cert: join(dir, 'https/server.pem'), key: join(dir, 'https/server.key'), token: join(dir, 'https/server-token') };
    // A service manager's stdin is /dev/null, which ends at once. Port 0: the system picks one, as without the option.
    const child = spawn(process.execPath, [EXAMPLE('https-upstream.mjs'), '--port=0', `--cert=${files.cert}`, `--key=${files.key}`, `--token-file=${files.token}`], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    stops.push(() => child.kill('SIGKILL'));
    const exited = new Promise<number | null>((resolve) => child.on('close', resolve));
    const line = await new Promise<string>((resolve) => createInterface({ input: child.stdout }).once('line', resolve));
    const status = await new Promise<number | undefined>((resolve, reject) => {
      request(line.replace('https-upstream: listening ', ''), { method: 'POST', ca: readFileSync(join(dir, 'https/ca.pem')), agent: false }, (response) => {
        response.resume();
        resolve(response.statusCode);
      })
        .on('error', reject)
        .end();
    });
    expect(status).toBe(401);
    child.kill('SIGTERM');
    expect(await exited).toBe(0);
  });
});
