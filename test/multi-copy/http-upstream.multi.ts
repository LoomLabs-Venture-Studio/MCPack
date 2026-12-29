/**
 * HU-F1's second copy (21B contracts draft §5.4): a copy of the same generation whose HTTP upstream has another URL is
 * refused, and one with the same URL runs. Real copies over one journal; the tool server is in this process. Runs
 * through `npm run test:multi`; its children run `dist/` (build first).
 */
import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { sameGenerationRefusal } from '../../src/journal/file-store.js';
import { loadManifest, manifestToolEntry } from '../../src/manifest/manifest.js';
import { makeCertificates } from '../support/certificates.js';
import { startHttpsUpstream } from '../support/https-upstream.js';

const certificates = makeCertificates();
const root = mkdtempSync(join(tmpdir(), 'mcpack-mc-http-'));
const children: ChildProcessWithoutNullStreams[] = [];
const cleanups: (() => unknown)[] = [];

afterEach(async () => {
  for (const child of children.splice(0)) child.kill('SIGKILL');
  for (const cleanup of cleanups.splice(0)) await cleanup();
});
afterAll(() => {
  certificates.remove();
  rmSync(root, { recursive: true, force: true });
});

/** One copy of the gate: it says `ready` or its refusal, and runs until it is killed. */
const COPY = `
const { startProxy } = await import(new URL('proxy.js', process.argv[2]));
const { config, keys } = JSON.parse(process.argv[3]);
const ring = (hex) => ({ active: { id: hex.id, key: Uint8Array.from(Buffer.from(hex.key, 'hex')) }, retired: [] });
config.keys = Object.fromEntries(Object.entries(keys).map(([purpose, key]) => [purpose, ring(key)]));
try {
  await startProxy(config, { journalIo: { allowTmpfsForTests: true } });
  console.log('ready');
  setInterval(() => {}, 1000);
} catch (error) {
  console.log(error.message);
}
`;

const DIST = new URL('../../dist/', import.meta.url).href;

function copy(config: unknown): Promise<string> {
  const keys = Object.fromEntries(
    ['request', 'requestState', 'content', 'webhook', 'principal'].map((p) => [p, { id: `${p}-1`, key: createHash('sha256').update(p).digest('hex') }]),
  );
  // A file, not `-e --input-type=module`: the journal's worker thread inherits the process's options.
  const script = join(root, 'copy.mjs');
  writeFileSync(script, COPY);
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', script, DIST, JSON.stringify({ config, keys })]);
  children.push(child);
  return new Promise((resolve, reject) => {
    let out = '';
    let err = '';
    child.stderr.on('data', (chunk: Buffer) => (err += String(chunk)));
    child.stdout.on('data', (chunk: Buffer) => {
      out += String(chunk);
      if (out.includes('\n')) resolve(out.trim());
    });
    child.on('exit', (code) => reject(new Error(`the copy exited (${code}) without a word: ${err}`)));
  });
}

describe('HU-F1: a second copy', () => {
  it('of one generation with another URL is refused; with the same URL it runs', async () => {
    const tool = { name: 'ok', inputSchema: { type: 'object' as const } };
    const upstream = await startHttpsUpstream(certificates.good, {
      'tools/list': ({ response, message }) => void response.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { tools: [tool] } })),
    });
    cleanups.push(() => upstream.close());
    const ca = join(root, 'ca.pem');
    writeFileSync(ca, certificates.ca, { mode: 0o600 });
    const manifest = join(root, 'manifest.json');
    writeFileSync(
      manifest,
      JSON.stringify({ mcpackManifest: 1, deployment: { id: 'http-test', generation: 1 }, rulebook: null, tools: [manifestToolEntry(tool, 'remote')] }),
      { mode: 0o600 },
    );
    const config = (url: string) => ({
      allowAll: true,
      upstreams: [{ id: 'remote', transport: 'http', url, caFile: ca }],
      manifest: { file: manifest, hash: loadManifest(manifest).hash },
      journal: { dir: join(root, 'journal'), fsyncProbe: 'off', durableWaitTimeoutMs: 30_000 },
    });
    expect(await copy(config(upstream.url))).toBe('ready');
    expect(await copy(config(upstream.url))).toBe('ready');
    expect(await copy(config(`${upstream.url}2`))).toBe(sameGenerationRefusal(1));
  });
});
