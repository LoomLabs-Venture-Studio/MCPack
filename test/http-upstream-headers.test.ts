/**
 * `headers` and `secretHeaders` of an HTTP upstream that are no plain object (21B PR 6, carried from QA): a `Map`,
 * `Headers` or class instance keeps what it holds out of its own keys, so it used to count as not given.
 */
import { describe, expect, it } from 'vitest';
import type { HttpUpstream } from '../src/http-upstream.js';
import { readUpstreams, startProxy } from '../src/proxy.js';
import type { MCPackProxyConfig } from '../src/types.js';

const entry = (url: string, extra: Record<string, unknown>): Record<string, unknown> => ({ id: 'remote', transport: 'http', url, ...extra });
const start = (upstream: unknown): Promise<unknown> =>
  startProxy({ allowAll: true, upstreams: [upstream] } as unknown as MCPackProxyConfig, { httpUpstreams: true });
const refusal = (run: Promise<unknown>): Promise<string> =>
  run.then(
    () => 'nothing was refused',
    (error: unknown) => (error as Error).message,
  );

// ─── Carried: headers that are no plain object ─────────────────────────────────

describe('headers and secretHeaders that are no plain object', () => {
  class Given {
    get Authorization() {
      return { file: '/nonexistent' };
    }
  }
  it.each<[string, () => unknown]>([
    ['a Map', () => new Map([['Authorization', { file: '/nonexistent' }]])],
    ['Headers', () => new Headers({ Authorization: 'x' })],
    ['a class instance', () => new Given()],
    ['a class instance with its own keys', () => new (class { Authorization = { file: '/nonexistent' }; })()],
  ])('%s is refused, not dropped', async (_name, value) => {
    for (const member of ['headers', 'secretHeaders']) {
      const upstream = entry('https://127.0.0.1:1/mcp', { [member]: value() });
      expect(await refusal(start(upstream))).toBe(`MCPack: config.upstreams[0].${member} must be an object of header names, but it is a class instance.`);
    }
  });

  it('an object without a prototype, or a plain one from another realm, is taken', async () => {
    const vm = await import('node:vm');
    for (const headers of [Object.assign(Object.create(null) as object, { 'X-Org': 'a' }), vm.runInNewContext("({ 'X-Org': 'a' })") as object]) {
      const [read] = [readUpstreams([entry('https://127.0.0.1:1/mcp', { headers })], { http: true }) as HttpUpstream];
      expect(read.headers).toEqual([{ name: 'X-Org', value: 'a' }]);
    }
  });
});
