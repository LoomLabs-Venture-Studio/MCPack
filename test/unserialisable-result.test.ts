/**
 * An own handler's result that JSON can't hold (a cycle, a `BigInt`, a getter or `toJSON` that throws) is an invalid
 * result like any other: the same answer to the caller at once, and the same record, usage, hold status and stored
 * result. What is sent is what was checked.
 */
import { rm } from 'node:fs/promises';
import { afterEach, describe, expect, it } from 'vitest';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { Server } from '@modelcontextprotocol/server';
import { createBuildBackend, createWrapBackend } from '../src/backend.js';
import type { BuildToolDefinition } from '../src/backend.js';
import { assemble } from '../src/serve.js';
import { connectGate } from './support/gate-harness.js';
import { ALICE, BOB, journalEvidence, journalHome, key, ring, startGate } from './support/journal-gate.js';
import type { JournalGate, StartGateOptions } from './support/journal-gate.js';

const said = (text: string) => ({ type: 'text' as const, text });
const invalid = (name: string): CallToolResult => ({ content: [said(`Tool "${name}" failed: the tool returned an invalid result`)], isError: true });
const cycle = (): object => {
  const value: Record<string, unknown> = {};
  value['self'] = value;
  return value;
};
const boom = (): never => {
  throw new Error('CANARY');
};

/** Results JSON can't hold, or whose JSON form is no tool result. */
const ODD: Record<string, () => unknown> = {
  'a cycle in structuredContent': () => ({ content: [], structuredContent: cycle() }),
  'a cycle in _meta': () => ({ content: [], _meta: cycle() }),
  'a BigInt': () => ({ content: [], structuredContent: { n: 1n } }),
  'a getter that throws': () => ({ get content() { return boom(); } }),
  'a nested getter that throws': () => ({ content: [], structuredContent: { get a() { return boom(); } } }),
  'a toJSON that throws': () => ({ content: [], structuredContent: { toJSON: boom } }),
  'a toJSON of the whole result that throws': () => ({ content: [], toJSON: boom }),
  'a toJSON that gives no tool result': () => ({ content: [], toJSON: () => ({ content: [1] }) }),
  'a plain object with a cycle': cycle,
  'a plain object with a BigInt': () => ({ n: 1n }),
};

const closers: (() => unknown)[] = [];
const homes: string[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  for (const root of homes.splice(0)) await rm(root, { recursive: true, force: true });
});

async function client(handler: BuildToolDefinition['handler']) {
  const built = createBuildBackend([{ name: 't', inputSchema: { type: 'object' }, handler }]);
  const assembled = assemble({ allowAll: true }, { ...built, serverInfo: { name: 'odd', version: '1' } });
  closers.push(() => assembled.handle.destroy());
  const connected = await connectGate(assembled.gate, assembled.stdioPrincipal!);
  closers.push(() => connected.close());
  return connected;
}

describe('build mode: the caller is answered', () => {
  it.each(Object.entries(ODD))('%s, direct and through call_tool', async (_name, value) => {
    const c = await client(() => value());
    expect(await c.callTool('t')).toEqual(invalid('t'));
    expect(await c.callTool('call_tool', { name: 't' })).toEqual(invalid('t'));
    expect(c.lastResultJson()).not.toContain('CANARY');
  });

  it('what is sent is what was checked: the first answer of a result that answers differently the second time', async () => {
    let reads = 0;
    const getter = await client(() => ({ content: [{ type: 'text', get text() { return (reads += 1) === 1 ? 'first' : 1; } }] }));
    expect(await getter.callTool('t')).toEqual({ content: [said('first')] });
    expect(reads).toBe(1);
    let turns = 0;
    const json = await client(() => ({ content: [], structuredContent: { toJSON: () => ((turns += 1) === 1 ? { n: 1 } : boom()) } }));
    expect(await json.callTool('t')).toEqual({ content: [], structuredContent: { n: 1 } });
    expect(turns).toBe(1);
  });

  it('a change the handler makes after it returned is not sent', async () => {
    const live = { content: [said('first')] };
    const built = createBuildBackend([{ name: 't', inputSchema: { type: 'object' }, handler: () => live }]);
    const result = await built.backend.call('t', {}, { toolName: 't', signal: new AbortController().signal } as never);
    live.content[0]!.text = 'second';
    expect(result).toEqual({ content: [said('first')] });
  });

  it('a good result is sent as before, byte for byte: toJSON, a getter on a class, extra members', async () => {
    class Answer {
      get content() {
        return [said('from a class')];
      }
    }
    const good: [unknown, string][] = [
      [
        { zz: 1, structuredContent: { d: new Date(0), gone: undefined, nan: NaN }, content: [said('t')], isError: false },
        '{"content":[{"type":"text","text":"t"}],"structuredContent":{"d":"1970-01-01T00:00:00.000Z","nan":null},"isError":false,"zz":1}',
      ],
      [new Answer(), '{"content":[{"type":"text","text":"from a class"}]}'],
      [{ content: [], toJSON: () => ({ content: [said('toJSON')] }) }, '{"content":[{"type":"text","text":"toJSON"}]}'],
      [{ content: [new (class { type = 'text'; get text() { return 'a part from a class'; } })()] }, '{"content":[{"type":"text","text":"a part from a class"}]}'],
    ];
    for (const [value, sent] of good) {
      const c = await client(() => value);
      await c.callTool('t');
      expect(c.lastResultJson()).toBe(sent);
    }
  });

  // The handler's own object is never what is copied: the schema's parse of it is. These are the bytes `main` sent.
  class TextFile {
    get uri() { return 'file:///a'; }
    get text() { return 'body'; }
  }
  class TypedFile {
    uri = 'file:///a';
    text = 'body';
    get mimeType() { return 'text/plain'; }
  }
  class Note {
    get audience() { return ['assistant']; }
    get priority() { return 1; }
  }
  class Icon {
    get src() { return 'https://x/i.png'; }
    get sizes() { return ['48x48']; }
  }
  const link = { type: 'resource_link', uri: 'file:///a', name: 'n' };
  const linked = (icon: string) => `{"content":[{"name":"n","icons":[${icon}],"uri":"file:///a","type":"resource_link"}]}`;
  const below: [string, () => unknown, string][] = [
    ['a resource from a class', () => ({ content: [{ type: 'resource', resource: new TextFile() }] }), '{"content":[{"type":"resource","resource":{"uri":"file:///a","text":"body"}}]}'],
    ['a resource with a getter for an optional member', () => ({ content: [{ type: 'resource', resource: new TypedFile() }] }), '{"content":[{"type":"resource","resource":{"uri":"file:///a","mimeType":"text/plain","text":"body"}}]}'],
    ['annotations from a class', () => ({ content: [{ ...said('a'), annotations: new Note() }] }), '{"content":[{"type":"text","text":"a","annotations":{"audience":["assistant"],"priority":1}}]}'],
    ['inherited members in the result\'s _meta', () => ({ content: [], _meta: Object.create({ k: 'v' }) as object }), '{"_meta":{"k":"v"},"content":[]}'],
    ['inherited members in a part\'s _meta', () => ({ content: [{ ...said('a'), _meta: Object.create({ k: 'v' }) as object }] }), '{"content":[{"type":"text","text":"a","_meta":{}}]}'],
    ['a resource_link icon from a class', () => ({ content: [{ ...link, icons: [new Icon()] }] }), linked('{"src":"https://x/i.png","sizes":["48x48"]}')],
    ['a resource_link icon that inherits', () => ({ content: [{ ...link, icons: [Object.create({ src: 'https://x/i.png' }) as object] }] }), linked('{"src":"https://x/i.png"}')],
    ['a part\'s own toJSON', () => ({ content: [{ ...said('a'), toJSON: () => said('other') }] }), '{"content":[{"type":"text","text":"a"}]}'],
    ['members the schema does not know: gone inside a part, kept on the result', () => ({ content: [{ ...said('a'), extra: 1 }], extra: 2 }), '{"content":[{"type":"text","text":"a"}],"extra":2}'],
  ];

  it.each(below)('%s is sent as before, byte for byte', async (_name, value, sent) => {
    const c = await client(() => value());
    await c.callTool('t');
    expect(c.lastResultJson()).toBe(sent);
  });
});

describe('wrap mode: a wrapped server\'s result that JSON can\'t hold is answered the same way', () => {
  // A throwing top-level getter is met by the server's own SDK, whose error is the server's answer; a result that isn't
  // a `content` array is refused by that SDK.
  const names = ['a cycle in structuredContent', 'a cycle in _meta', 'a BigInt', 'a toJSON that throws'];

  it.each(names)('%s, direct and through call_tool', async (name) => {
    const server = new Server({ name: 'w', version: '1' }, { capabilities: { tools: {} } });
    server.setRequestHandler('tools/list', () => ({ tools: [{ name: 't', inputSchema: { type: 'object' as const } }] }));
    server.setRequestHandler('tools/call', (() => ODD[name]!()) as never);
    const parts = await createWrapBackend(server);
    const assembled = assemble({ allowAll: true }, { ...parts, serverInfo: { name: 'odd', version: '1' } });
    closers.push(() => assembled.handle.destroy());
    const c = await connectGate(assembled.gate, assembled.stdioPrincipal!);
    closers.push(() => c.close());
    expect(await c.callTool('t')).toEqual(invalid('t'));
    expect(await c.callTool('call_tool', { name: 't' })).toEqual(invalid('t'));
  });
});

/** A gate over a real journal and the rulebook, with every handler answering `answer()`. */
async function gate(answer: () => unknown, mode: NonNullable<StartGateOptions['mode']>) {
  const home = await journalHome('mcpack-odd-');
  homes.push(home.root);
  const keys = { content: ring(key('ct-1')), principal: ring(key('pr-1')), request: ring(key('req-1')) };
  const g = await startGate(home, { keys, mode, answer });
  return { home, keys, g };
}
const records = async (at: Awaited<ReturnType<typeof gate>>) => {
  await at.g.close();
  const { records: all, chain, verifyExit } = await journalEvidence(at.home, at.keys);
  expect([chain.ok, verifyExit]).toEqual([true, 0]);
  return all.map(({ record }) => [record['phase'], record['outcome'], record['rulesFired'], record['toolError']]);
};
/** What a deploy under a rolling cap of five a day, and a run on approval, leave behind. */
async function scenario(answer: () => unknown, mode: 'enforce' | 'watch') {
  const at = await gate(answer, mode);
  const { g } = at;
  const direct: CallToolResult[] = [];
  for (let i = 0; i < 6; i += 1) direct.push(await g.call(ALICE, 'deploy', { service: 'api' }));
  let held: unknown;
  if (mode === 'enforce') held = await approvedRun(g);
  // Decision, plan and hold IDs are fresh each time.
  const answers = JSON.parse(JSON.stringify([direct, held]).replace(/(dec|pln|hold|exe)_[A-Za-z0-9_-]+/g, '$1_x')) as unknown;
  return { answers, records: await records(at) };
}
async function approvedRun(g: JournalGate) {
  const handle = await g.planHandle();
  const holdId = await g.held('issue_refund', { invoice_id: 'inv-7', amount: 12_345, plan_handle: handle });
  await g.decide(BOB, holdId);
  await g.settled();
  const record = (await g.record(holdId))!;
  const checkBack = await g.call(ALICE, 'issue_refund', { hold_id: holdId });
  return { status: record.status, executions: record.executions.map(({ outcome, errorClass }) => [outcome, errorClass]), checkBack };
}

describe.each(['enforce', 'watch'] as const)('%s mode with a rulebook: everything is as for an invalid result', (mode) => {
  it.each(Object.entries(ODD))('%s', { timeout: 60_000 }, async (_name, value) => {
    // The reference: a result the schema refuses, which was answered this way before.
    const reference = await scenario(() => ({ content: [{ type: 'text' }] }), mode);
    expect(await scenario(value, mode)).toEqual(reference);
    expect(reference.records.map(([phase]) => phase)).toContain('completed');
  });
});
