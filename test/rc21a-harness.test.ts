/**
 * The `_meta` live test's server (plan 21A-26; `test/harness/rc21a-server.ts`): the formats its logs are read by (the
 * self-check and the board's `--check` read them), its argument parsing, and one real run of the upstream role under
 * plain Node, as the gate starts it. The self-check (`rc21a-self-check.ts`) is the end-to-end run.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import {
  ACTION_KEYS_REMOVED,
  ACTION_KEY_KEPT,
  ACTION_RESULT_META,
  FAULTS,
  RULEBOOK,
  TOOLS,
  actionResult,
  parseLog,
  readArguments,
  resultMetaKeys,
  rootPaths,
  upstreamLine,
  wireEvent,
  resetCommand as resetRc21a,
} from './harness/rc21a-server.js';
import { resetCommand as resetRc21c } from './harness/rc21c-server.js';

const dir = mkdtempSync(join(tmpdir(), 'mcpack-rc21a-test-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('the upstream log line', () => {
  it('holds every _meta key with its value as it arrived, the keys sorted, the context and the arguments', () => {
    const line = JSON.parse(upstreamLine(3, 'echo_meta', { b: 'two', a: { nested: 1 }, progressToken: 9 }, { a: 1 }, { note: 'x' })) as Record<string, unknown>;
    expect(line).toMatchObject({ seq: 3, ev: 'call', tool: 'echo_meta', keys: ['a', 'b', 'progressToken'], ctxMeta: { a: 1 }, args: { note: 'x' } });
    expect(line.meta).toEqual({ b: 'two', a: { nested: 1 }, progressToken: 9 });
    expect(line.pid).toBe(process.pid);
  });

  it('logs a _meta that is absent or not an object as null with no keys', () => {
    for (const meta of [undefined, null, 'x', 7, ['a']]) {
      const line = JSON.parse(upstreamLine(1, 't', meta, undefined, undefined)) as Record<string, unknown>;
      expect(line).toMatchObject({ meta: null, keys: [], ctxMeta: null, args: null });
    }
  });

  it('keeps a lookalike key apart from the real one (the log is read for exact names)', () => {
    const line = JSON.parse(upstreamLine(1, 't', { 'mcpack/idempotency-key': 'a', 'mcpack/idempotency-key\u200b': 'b' }, {}, {})) as { keys: string[] };
    expect(line.keys).toHaveLength(2);
  });
});

describe('the result _meta paths', () => {
  it('lists the result, each part and each embedded resource, sorted', () => {
    expect(resultMetaKeys({ _meta: { z: 1 }, content: [{ type: 'text', _meta: { a: 1 } }, { type: 'resource', resource: { _meta: { b: 1 } } }, 'x'] })).toEqual([
      'content[0]:a',
      'content[1].resource:b',
      'result:z',
    ]);
    expect(resultMetaKeys(undefined)).toEqual([]);
    expect(resultMetaKeys({ content: 'no' })).toEqual([]);
  });

  it('the action result carries every action key and the kept key in all three places', () => {
    const keys = resultMetaKeys(actionResult());
    for (const where of ['result', 'content[0]', 'content[1].resource']) {
      for (const key of [...ACTION_KEYS_REMOVED, ACTION_KEY_KEPT]) expect(keys).toContain(`${where}:${key}`);
    }
    expect(ACTION_KEYS_REMOVED).not.toContain(ACTION_KEY_KEPT);
    expect(Object.keys(ACTION_RESULT_META)).toContain('mcp/www_authenticate');
  });
});

describe('the wire log', () => {
  it('records the client, each call with its _meta, the progress sent and each result under its tool', () => {
    const pending = new Map<unknown, string>();
    expect(wireEvent('in', { jsonrpc: '2.0', id: 0, method: 'initialize', params: { clientInfo: { name: 'c', version: '1' }, protocolVersion: '2025-11-25' } }, pending)).toEqual({
      ev: 'client',
      clientInfo: { name: 'c', version: '1' },
      protocolVersion: '2025-11-25',
    });
    expect(wireEvent('in', { id: 4, method: 'tools/call', params: { name: 'slow', _meta: { progressToken: 4 } } }, pending)).toEqual({ ev: 'call', id: 4, tool: 'slow', meta: { progressToken: 4 } });
    expect(wireEvent('in', { id: 5, method: 'tools/call', params: { name: 'echo_meta' } }, pending)).toMatchObject({ meta: null });
    expect(wireEvent('out', { method: 'notifications/progress', params: { progressToken: 4, progress: 1, total: 2 } }, pending)).toEqual({ ev: 'progress', token: 4, progress: 1, total: 2 });
    const result = wireEvent('out', { id: 4, result: { content: [{ type: 'text', text: 'done' }], isError: true, _meta: { k: 1 } } }, pending);
    expect(result).toEqual({ ev: 'result', id: 4, tool: 'slow', isError: true, metaKeys: ['result:k'], resultMeta: { k: 1 }, text: 'done' });
    // A result is logged once, under the call it answers.
    expect(wireEvent('out', { id: 4, result: { content: [] } }, pending)).toBeUndefined();
    expect(wireEvent('out', { id: 5, error: { code: -32602, message: 'bad' } }, pending)).toEqual({ ev: 'error', id: 5, tool: 'echo_meta', code: -32602, message: 'bad' });
  });

  it('ignores what it does not record', () => {
    const pending = new Map<unknown, string>();
    for (const [direction, message] of [
      ['in', 'text'],
      ['in', { id: 1, method: 'tools/list' }],
      ['out', { id: 9, result: {} }],
      ['out', { method: 'notifications/message', params: {} }],
    ] as const) {
      expect(wireEvent(direction, message, pending)).toBeUndefined();
    }
  });

  it('parseLog skips a line that is not a JSON object and a torn last line', () => {
    expect(parseLog('{"a":1}\nnot json\n[1]\n\n{"b":2}\n{"c":')).toEqual([{ a: 1 }, { b: 2 }]);
    expect(parseLog('')).toEqual([]);
  });
});

describe('the deployment and the arguments', () => {
  it('the rulebook has a rule for exactly the upstream tools, and the manifest names them', () => {
    expect(Object.keys((RULEBOOK as { tools: object }).tools).sort()).toEqual(TOOLS.map((tool) => `metatest.${tool.name}`).sort());
  });

  it('a root has its own files under <dir>/<name>', () => {
    expect(rootPaths('/x', 'enforce')).toMatchObject({ root: '/x/enforce', upstreamLog: '/x/enforce/upstream.jsonl', wire: '/x/enforce/wire.jsonl', sink: '/x/enforce/journal/evidence' });
  });

  it('reads one role or command, and refuses anything else with a usage error', () => {
    expect(readArguments(['--gate', 'watch', '--dir', '/x'])).toMatchObject({ role: 'gate', mode: 'watch', dir: '/x' });
    expect(readArguments(['--control'])).toMatchObject({ role: 'control' });
    expect(readArguments(['--check', '--dir', '/y'])).toMatchObject({ role: 'check', dir: '/y' });
    expect(readArguments(['--upstream', '--log=/l', '--wire=/w'])).toMatchObject({ role: 'upstream', log: '/l', wire: '/w' });
    expect(readArguments(['--fake-gate', FAULTS[0]])).toMatchObject({ role: 'fake-gate', fault: FAULTS[0] });
    expect(readArguments(['--help'])).toMatchObject({ role: 'help' });
    for (const bad of [[], ['--gate', 'both'], ['--gate'], ['--control', '--check'], ['--upstream'], ['--fake-gate', 'nope'], ['--dir', ''], ['--unknown']]) {
      expect(() => readArguments(bad), bad.join(' ')).toThrow();
    }
  });
});

describe('--reset on a symbolic link', () => {
  it.each([
    ['rc21a', resetRc21a, 'RC21A-DEPLOYMENT'],
    ['rc21c', resetRc21c, 'RC21C-DEPLOYMENT'],
  ])('%s refuses it and removes nothing; the directory itself is removed', (name, reset, marker) => {
    const target = join(dir, `${name}-reset`);
    const link = `${target}-link`;
    mkdirSync(target);
    writeFileSync(join(target, marker), 'test\n');
    symlinkSync(target, link);
    expect(reset(link)).toBe(1);
    expect([existsSync(link), existsSync(join(target, marker))]).toEqual([true, true]);
    expect(reset(target)).toBe(0);
    expect(existsSync(target)).toBe(false);
  });
});

describe('the upstream role under plain Node', () => {
  it('runs without tsx (type stripping), logs each call, reports progress, answers the action result and exits when its stdin closes', async () => {
    const log = join(dir, 'upstream.jsonl');
    const wire = join(dir, 'wire.jsonl');
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--no-warnings', join(import.meta.dirname, 'harness/rc21a-upstream.mjs'), '--upstream', `--log=${log}`, `--wire=${wire}`],
    });
    const client = new Client({ name: 'rc21a-test', version: '1.0.0' }, { capabilities: {} });
    await client.connect(transport);
    const progress: number[] = [];
    const slow = await client.callTool({ name: 'slow', arguments: { steps: 2, delay_ms: 5 }, _meta: { traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01' } }, { onprogress: (p) => progress.push(p.progress) });
    // The SDK client hands a progress notification to its handler a microtask after reading it, and drops the handler
    // when the result arrives: a progress report that shares a read with the result (the role sends the last one right
    // before it) is lost on the client's side, though the role sent it. So the client's list is a prefix of [1, 2]; the
    // role's own wire log, written as it sends, is what holds both (asserted below).
    expect(progress.every((value, index) => value === index + 1)).toBe(true);
    expect(progress.length).toBeLessThanOrEqual(2);
    expect(JSON.stringify(slow)).toContain('slow finished: 2 steps');
    const action = await client.callTool({ name: 'result_with_action_key', arguments: {} });
    expect(resultMetaKeys(action)).toContain('result:mcp/www_authenticate');
    await client.close();
    const lines = parseLog(readFileSync(log, 'utf8'));
    expect(lines.map((line) => line.tool)).toEqual(['slow', 'result_with_action_key']);
    expect((lines[0]!.meta as Record<string, unknown>).traceparent).toBe('00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01');
    const events = parseLog(readFileSync(wire, 'utf8'));
    expect(events.filter((event) => event.ev === 'progress').map((event) => event.progress)).toEqual([1, 2]);
    expect(events.find((event) => event.ev === 'client')).toMatchObject({ clientInfo: { name: 'rc21a-test' } });
    expect(events.filter((event) => event.ev === 'result').map((event) => event.tool)).toEqual(['slow', 'result_with_action_key']);
  }, 30_000);

  it('refuses to start without a log', async () => {
    const child = spawn(process.execPath, ['--no-warnings', join(import.meta.dirname, 'harness/rc21a-upstream.mjs'), '--upstream'], { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (text: string) => (stderr += text));
    const code = await new Promise<number | null>((done) => child.on('close', done));
    expect(code).toBe(2);
    expect(stderr).toContain('--upstream needs --log');
  }, 30_000);
});
