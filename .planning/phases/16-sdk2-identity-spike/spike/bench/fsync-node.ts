/**
 * Node's durability calls on the same storage, for comparison with
 * fsync-raw.c: fs.fsyncSync, fs.fdatasyncSync, and the async fs.fsync
 * (libuv threadpool). If Node's timings match F_FULLFSYNC rather than
 * fsync(2), libuv is issuing F_FULLFSYNC on macOS.
 *
 * Run: node bench/fsync-node.ts <dir> <iterations>
 */
import { openSync, writeSync, fsyncSync, fdatasyncSync, fsync, closeSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { summarize } from '../src/corpus.ts';

const dir = process.argv[2] ?? '.';
const n = Number(process.argv[3] ?? 500);
const buf = Buffer.alloc(256, 'x');

async function run(mode: 'fsyncSync' | 'fdatasyncSync' | 'fsyncAsync') {
  const p = join(dir, `fsync-node-${mode}.log`);
  const fd = openSync(p, 'a');
  const s: number[] = [];
  for (let i = 0; i < n + 50; i++) {
    writeSync(fd, buf);
    const t0 = performance.now();
    if (mode === 'fsyncSync') fsyncSync(fd);
    else if (mode === 'fdatasyncSync') fdatasyncSync(fd);
    else await new Promise<void>((res, rej) => fsync(fd, (e) => (e ? rej(e) : res())));
    if (i >= 50) s.push((performance.now() - t0) * 1000);
  }
  closeSync(fd);
  unlinkSync(p);
  const r = summarize(s);
  console.log(JSON.stringify({ mode, n, p50_us: r.p50, p99_us: r.p99, max_us: r.max }));
}

await run('fsyncSync');
await run('fdatasyncSync');
await run('fsyncAsync');
