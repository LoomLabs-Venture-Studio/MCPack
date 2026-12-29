/**
 * A stdio upstream's directory and secret files are read from own members only, and an entry's `id` that can't be read
 * is no `id` (carried from QA of 21B). Each needs a changed `Object.prototype` or a deliberately odd object.
 */
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { checkDeclaredUpstreams } from '../src/enforce/config.js';
import { createProxyBackend, readSecretFiles, readUpstreams } from '../src/proxy.js';
import type { ProxyUpstream } from '../src/proxy.js';

const FIXTURE = fileURLToPath(new URL('./support/proxy-upstream.mjs', import.meta.url));
let dir = '';
const inherited: string[] = [];

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'mcpack-own-reads-'));
});
afterAll(() => rm(dir, { recursive: true, force: true }));
afterEach(() => {
  for (const key of inherited.splice(0)) Reflect.deleteProperty(Object.prototype, key);
});

function inherit(key: string, value: unknown): void {
  inherited.push(key);
  Object.defineProperty(Object.prototype, key, { value, configurable: true });
}

const entry = (extra: Record<string, unknown> = {}) => ({
  id: 'local',
  transport: 'stdio',
  command: process.execPath,
  args: [FIXTURE, `--log=${join(dir, 'up.log')}`],
  ...extra,
});

async function secret(mode: number): Promise<string> {
  const path = join(dir, `secret-${mode}`);
  await writeFile(path, 'a-real-value\n');
  await chmod(path, mode);
  return path;
}

describe('nothing on Object.prototype reaches a stdio upstream', () => {
  it('an inherited cwd is not the directory it starts in', async () => {
    const upstream = readUpstreams([entry()]) as ProxyUpstream;
    inherit('cwd', join(dir, 'no-such-directory'));
    const proxied = await createProxyBackend(upstream);
    await proxied.backend.close?.();
    expect(proxied.toolDefinitions.length).toBeGreaterThan(0);
  }, 30_000);

  it.skipIf(process.platform === 'win32')('inherited bytes do not stand in for a file that was refused', async () => {
    const path = await secret(0o644);
    const upstream = readUpstreams([entry({ secretFiles: { TOKEN: path } })]) as ProxyUpstream;
    inherit('bytes', Buffer.from('inherited-value'));
    expect(() => readSecretFiles(upstream)).toThrow(`(${path}) is readable or writable by group or others (mode 644)`);
  });

  it.skipIf(process.platform === 'win32')('an inherited reason does not refuse a good file', async () => {
    const upstream = readUpstreams([entry({ secretFiles: { TOKEN: await secret(0o600) } })]) as ProxyUpstream;
    inherit('reason', 'is inherited');
    expect(readSecretFiles(upstream).map((read) => read.value)).toEqual(['a-real-value']);
  });
});

describe("an upstream entry's id that can't be read", () => {
  const enforce = { declaredPrograms: [{ upstream: 'local', program: '/usr/bin/x', code: ['/usr/bin/x'] }] } as unknown as Parameters<
    typeof checkDeclaredUpstreams
  >[0];
  const throwing = (): never => {
    throw new Error('MARKER-written-by-the-operator');
  };

  it.each<[string, object]>([
    ['a getter that throws', Object.defineProperty({}, 'id', { enumerable: true, get: throwing })],
    ['a Proxy trap that throws', new Proxy({}, { getOwnPropertyDescriptor: throwing })],
  ])('%s: the refusal is MCPack\'s own, without the error', (_name, upstream) => {
    expect(() => checkDeclaredUpstreams(enforce, [upstream])).toThrow(
      /^MCPack: config\.enforce\.declaredPrograms\[0\]\.upstream names "local", which is no config\.upstreams entry's id\.$/,
    );
  });
});
