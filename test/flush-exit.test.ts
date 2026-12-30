/** A harness's long output reaches a slow reader whole, whatever the exit code. */
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../', import.meta.url));

/** Runs the fixture and reads its stdout only after it has had time to fill the pipe. */
async function slowlyRead(how: 'flush' | 'exit', code: number): Promise<{ status: number | null; stdout: string }> {
  const child = spawn(process.execPath, ['--import', 'tsx', 'test/harness/flush-exit-fixture.ts', how, String(code)], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const closed = new Promise<number | null>((done) => child.on('close', done));
  await new Promise((done) => setTimeout(done, 3_000));
  let stdout = '';
  for await (const chunk of child.stdout.setEncoding('utf8')) stdout += chunk as string;
  return { status: await closed, stdout };
}

describe('the latency harness ends with its output written', () => {
  it.each([0, 1])('over 2 MB reach a slow reader to the last line, with exit code %i', async (code) => {
    const run = await slowlyRead('flush', code);
    expect(run.status).toBe(code);
    expect(run.stdout.length).toBeGreaterThan(2_000_000);
    expect(run.stdout.endsWith('LAST LINE\n')).toBe(true);
  }, 60_000);

  it('the same output is cut off by a bare process.exit, so the reader is slow enough to show it', async () => {
    const run = await slowlyRead('exit', 0);
    expect(run.stdout).not.toContain('LAST LINE');
  }, 60_000);

  it('latency-v2 ends through flushAndExit only', () => {
    const source = readFileSync(new URL('./harness/latency-v2.ts', import.meta.url), 'utf8');
    expect(source).not.toMatch(/process\.exit\(/);
    expect(source).toContain('flushAndExit(');
  });
});
