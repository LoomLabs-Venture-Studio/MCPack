/**
 * `mcpack manifest pins --url` (21B PR 10; contracts draft §7.1): HU-P1, against the local HTTPS server of §8.1. Every
 * address is `127.0.0.1`.
 */
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { MCPACK_EXIT, runMcpackCli } from '../src/journal/tool.js';
import { createBuildBackend } from '../src/backend.js';
import { manifestToolEntry } from '../src/manifest/manifest.js';
import { assertUniqueToolNames } from '../src/serve.js';
import { certificates } from './support/upstream-http-kit.js';
import { startHttpsUpstream } from './support/https-upstream.js';
import type { Fault, Message } from './support/https-upstream.js';

const TOKEN = 'MARKER-credential-0123456789';
const dir = mkdtempSync(join(tmpdir(), 'mcpack-pins-url-'));
const cleanups: Array<() => unknown> = [];
let files = 0;

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function file(content: string, mode = 0o600): string {
  const path = join(dir, `file-${files++}`);
  writeFileSync(path, content);
  chmodSync(path, mode);
  return path;
}

const ca = file(certificates.ca, 0o644);
const token = file(`${TOKEN}\n`);

async function server(faults: Record<string, Fault> = {}) {
  const upstream = await startHttpsUpstream(certificates.good, faults);
  cleanups.push(() => upstream.close());
  return upstream;
}

async function cli(...argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = '';
  let stderr = '';
  const code = await runMcpackCli(argv, {
    stdout: { write: (text: string) => (stdout += text) },
    stderr: { write: (text: string) => (stderr += text) },
  });
  return { code, stdout, stderr };
}

/** The command against `url` with the test CA; more options follow. */
const pins = (url: string, ...more: string[]) => cli('manifest', 'pins', '--upstream', 'remote', '--url', url, '--ca', ca, ...more);

const answer = (message: Message, result: unknown): string => JSON.stringify({ jsonrpc: '2.0', id: message.id, result });
const listOf =
  (...tools: unknown[]): Fault =>
  ({ response, message }) =>
    void response.end(answer(message, { tools }));
const tool = (name: string, extra: object = {}) => ({ name, inputSchema: { type: 'object' }, ...extra });
const status =
  (code: number): Fault =>
  ({ response }) =>
    void response.writeHead(code, { 'X-Text': 'MARKER-server-text' }).end('MARKER-server-text');

const DEFINITIONS = [
  tool('refund', { description: 'Refunds.', inputSchema: { type: 'object', properties: { amount: { type: 'integer' } } } }),
  tool('look', { annotations: { readOnlyHint: true } }),
  tool('flip\u0441', { description: 'a\u202eb' }),
];

/** A stdio MCP server that lists {@link DEFINITIONS}. */
const stdioServer = file(`
  let buffer = '';
  process.stdin.on('data', (chunk) => {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf('\\n')) >= 0) {
      const message = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      if (message.id === undefined) continue;
      const result = message.method === 'initialize'
        ? { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 's', version: '1' } }
        : { tools: ${JSON.stringify(DEFINITIONS)} };
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) + '\\n');
    }
  });
`);

const REPEATS = "repeats MCPack's credential or session ID";
const WITHHELD_CREDENTIAL = `MCPack: upstream "remote" repeated MCPack's credential in a reply; the reply was withheld. Change the credential, and ask the server's owner to stop printing it.\n`;
const WITHHELD_SESSION = `MCPack: upstream "remote" repeated MCPack's session ID in a reply; the reply was withheld. Ask the server's owner to stop printing it; the credential need not change.\n`;

describe('HU-P1: the pins of a remote server', () => {
  it("prints them for a server that puts the session ID into each answer's own `_meta`, without the ID; one in a tool's `_meta` is refused", async () => {
    const session = 'MARKER-session-0123456789';
    const _meta = { 'host.example/widget': session };
    const initialize: Fault = ({ response, message, answer: text }) =>
      void response.setHeader('Mcp-Session-Id', session).end(answer(message, { ...(JSON.parse(text) as { result: object }).result, _meta }));
    const [first, ...rest] = DEFINITIONS;
    const upstream = await server({
      initialize,
      'tools/list': ({ response, message }) =>
        void response.end(answer(message, message.params?.cursor === undefined ? { tools: [first], nextCursor: '2', _meta } : { tools: rest, _meta })),
    });
    for (const json of [[], ['--json']]) {
      const run = await pins(upstream.url, '--bearer', token, ...json);
      expect(run).toEqual(await cli('manifest', 'pins', '--upstream', 'remote', ...json, '--', process.execPath, stdioServer));
      expect(run.code).toBe(MCPACK_EXIT.ok);
      expect(run.stdout + run.stderr).not.toContain('MARKER');
    }
    const refused = await pins((await server({ initialize, 'tools/list': listOf(tool('a', { _meta })) })).url, '--bearer', token);
    expect(refused).toMatchObject({ code: MCPACK_EXIT.invalid, stdout: '' });
    expect(refused.stderr).toContain("repeats MCPack's credential or session ID");
    // The gate's line, once, so the operator knows the credential need not change.
    expect(refused.stderr.split(WITHHELD_SESSION)).toHaveLength(2);
    expect(refused.stderr).not.toContain('Change the credential');
    expect(refused.stderr).not.toContain('MARKER');
  });

  it('says the line once for two withheld messages of one run', async () => {
    const note = JSON.stringify({ jsonrpc: '2.0', method: 'notifications/message', params: { level: 'info', data: TOKEN } });
    const upstream = await server({
      'tools/list': ({ response, message }) =>
        void response
          .writeHead(200, { 'Content-Type': 'text/event-stream' })
          .end(`data: ${note}\n\ndata: ${note}\n\ndata: ${answer(message, { tools: DEFINITIONS })}\n\n`),
    });
    const run = await pins(upstream.url, '--bearer', token);
    expect(run.code).toBe(MCPACK_EXIT.ok);
    expect(run.stderr.split(WITHHELD_CREDENTIAL)).toHaveLength(2);
    expect(run.stdout + run.stderr).not.toContain(TOKEN);
  });

  it('prints what the stdio form prints for the same tools, sends each header, and ends its session', async () => {
    const upstream = await server({
      initialize: ({ response, answer: text }) => void response.writeHead(200, { 'Mcp-Session-Id': 'session-0123456789' }).end(text),
      'tools/list': listOf(...DEFINITIONS),
    });
    for (const json of [[], ['--json']]) {
      const stdio = await cli('manifest', 'pins', '--upstream', 'remote', ...json, '--', process.execPath, stdioServer);
      const remote = await pins(
        upstream.url,
        '--bearer', token,
        '--secret-header', `X-Scheme:Token=${token}`,
        '--secret-header', `X-Raw=${token}`,
        '--header', 'X-Feature=a=b',
        ...json,
      );
      expect(remote).toEqual(stdio);
      expect(remote.code).toBe(MCPACK_EXIT.ok);
      expect(remote.stdout).toContain('refund');
      expect(remote.stdout).toContain('flip\\u0441');
      expect(remote.stdout + remote.stderr).not.toContain(TOKEN);
    }
    expect(upstream.messages('tools/call')).toEqual([]);
    expect(upstream.messages('DELETE')).toHaveLength(2);
    expect(upstream.received[0]!.headers).toMatchObject({
      authorization: `Bearer ${TOKEN}`,
      'x-scheme': `Token ${TOKEN}`,
      'x-raw': TOKEN,
      'x-feature': 'a=b',
    });
  });

  it.each(['2025-06-18', '2025-03-26', '2025-11-25'])('takes a server that answers %s, and names that version in every later request', async (version) => {
    const initialize: Fault = ({ response, answer: text }) => void response.setHeader('Mcp-Session-Id', 'session-0123456789').end(text.replace('2025-06-18', version));
    const upstream = await server({ initialize, 'tools/list': listOf(tool('a')) });
    expect(await pins(upstream.url)).toMatchObject({ code: MCPACK_EXIT.ok, stderr: '' });
    expect(upstream.messages('initialize').map(({ params }) => params?.protocolVersion)).toEqual(['2025-06-18']);
    expect(upstream.received.map(({ headers }) => headers['mcp-protocol-version'])).toEqual([undefined, version, version, version]);
  });

  it('refuses a server that answers another version', async () => {
    const upstream = await server({ initialize: ({ response, answer: text }) => void response.end(text.replace('2025-06-18', '2026-07-28')) });
    const { code, stdout, stderr } = await pins(upstream.url);
    expect([code, stdout]).toEqual([MCPACK_EXIT.io, '']);
    expect(stderr).toContain('upstream "remote" speaks none of the MCP versions MCPack uses over HTTP (2025-06-18, 2025-03-26, 2025-11-25).');
  });

  it('prints an empty array for a server without tools, as the stdio form does', async () => {
    const upstream = await server({ 'tools/list': listOf() });
    expect(await pins(upstream.url)).toEqual({ code: 0, stdout: '[]\n', stderr: '' });
  });

  it('joins the pages', async () => {
    const upstream = await server({
      'tools/list': ({ response, message }) =>
        void response.end(answer(message, message.params?.cursor === undefined ? { tools: [tool('a')], nextCursor: '2' } : { tools: [tool('b')] })),
    });
    const run = await pins(upstream.url, '--json');
    expect((JSON.parse(run.stdout) as { tools: { name: string }[] }).tools.map((t) => t.name)).toEqual(['a', 'b']);
  });
});

const many = (option: string, count: number, value: (i: number) => string): string[] =>
  Array.from({ length: count }, (_, i) => [option, value(i)]).flat();

/** A credential in the wrong place: it must never come back. */
const S = 'SENTINEL-s3cret';

describe('HU-P1: usage errors exit 2, send nothing, read nothing and repeat nothing typed', () => {
  const none = join(dir, 'no-such-file');
  it.each<[string, string[], string]>([
    ['an http URL', ['--url', `http://${S}/mcp`], '--url must start with https://'],
    ['a URL that is not one', ['--url', `https://${S} x`], '--url must be an absolute https:// URL'],
    ['a user name', ['--url', `https://user:${S}@127.0.0.1/mcp`], '--url must not hold a user name'],
    ['a credential in the query', ['--url', `https://127.0.0.1/mcp?token=${S}`], '--url has a query parameter named like a credential'],
    ['a fragment', ['--url', `https://127.0.0.1/mcp#${S}`], '--url must not have a fragment'],
    ['--tools', ['--url', 'https://127.0.0.1/', '--tools', S], '--url is its own form'],
    ['--env', ['--url', 'https://127.0.0.1/', '--env', 'HOME'], '--url is its own form'],
    ['a command', ['--url', 'https://127.0.0.1/', '--', S], '--url is its own form'],
    ['a timeout of 0', ['--url', 'https://127.0.0.1/', '--timeout-ms', '0'], '--timeout-ms must be a whole number'],
    ['a timeout too long', ['--url', 'https://127.0.0.1/', '--timeout-ms', '600001'], '--timeout-ms must be a whole number'],
    ['an unknown option', [`--heder=${S}`, '--url', 'https://127.0.0.1/'], 'an option is not known'],
    ['a secret header without =', ['--secret-header', S], '--secret-header (number 1) must be <Name>[:<scheme>]=<file>'],
    ['a second with a bad name', ['--secret-header', `A=${none}`, '--secret-header', `${S} x=${none}`], '--secret-header (number 2) is not named by a header name'],
    ['a bad scheme', ['--secret-header', `A:${S} x=${none}`], '--secret-header (number 1): scheme must be'],
    ['an empty scheme', ['--secret-header', `A:=${none}`], '--secret-header (number 1): scheme must be'],
    ['a path that is not absolute', ['--secret-header', `A=${S}`], '--secret-header (number 1): file must be an absolute path'],
    ['a reserved header', ['--secret-header', `Mcp-Session-Id=${none}`], "--secret-header (number 1) can't set a header that starts with Mcp-"],
    ['a header given twice', ['--secret-header', `A=${none}`, '--secret-header', `a=${none}`], '--secret-header (number 2) names a header that is already given'],
    ['--bearer and Authorization', ['--bearer', none, '--secret-header', `authorization=${none}`], '--secret-header (number 1) names a header that is already given'],
    ['a plain and a secret header alike', ['--secret-header', `X-A=${none}`, '--header', `x-a=${S}`], '--header (number 1) names a header that is already given'],
    ['a ninth secret header', many('--secret-header', 9, (i) => `H${i}=${none}`), '--secret-header (number 9) is one too many'],
    ['a ninth, --bearer counted', ['--bearer', none, ...many('--secret-header', 8, (i) => `H${i}=${none}`)], '--secret-header (number 8) is one too many'],
    ['a relative --bearer', ['--bearer', S], '--bearer: file must be an absolute path'],
    ['a header without =', ['--header', S], '--header (number 1) must be <Name>=<value>'],
    ['a header named like a credential', ['--header', `X-Api-Key=${S}`], '--header (number 1) is named like a credential'],
    ['a header value with a space at the end', ['--header', `A=${S} `], '--header (number 1) must be 1 to 1,024 printable'],
    ['a reserved plain header', ['--header', `Host=${S}`], "--header (number 1) can't set Host"],
    ['a seventeenth header', many('--header', 17, (i) => `H${i}=v`), '--header (number 17) is one too many'],
    ['a relative --ca', ['--ca', S], '--ca must be an absolute path'],
  ])('%s', async (_case, more, expected) => {
    const upstream = await server();
    const url = more.includes('--url') || more.some((arg) => arg.startsWith('--url=')) ? [] : ['--url', upstream.url];
    const run = await cli('manifest', 'pins', '--upstream', 'remote', ...url, ...more);
    expect(run).toMatchObject({ code: MCPACK_EXIT.usage, stdout: '' });
    expect(run.stderr).toContain(expected);
    expect(run.stderr).not.toContain(S);
    expect(run.stderr).not.toContain('can\'t be read');
    expect(upstream.received).toEqual([]);
  });

  it.each(['bearer', 'secret-header', 'header', 'ca'])('--%s needs --url', async (option) => {
    const run = await cli('manifest', 'pins', '--upstream', 'remote', `--${option}`, S, '--', 'x');
    expect(run).toMatchObject({ code: MCPACK_EXIT.usage, stdout: '' });
    expect(run.stderr).toContain(`--${option} needs --url`);
    expect(run.stderr).not.toContain(S);
  });

  it('refuses a bad --upstream', async () => {
    const run = await cli('manifest', 'pins', '--upstream', 'No', '--url', 'https://127.0.0.1/');
    expect(run.code).toBe(MCPACK_EXIT.usage);
  });
});

describe('HU-P1: exit 4, for files, connections and time', () => {
  const refused = async (run: Awaited<ReturnType<typeof cli>>, code: number, expected: string): Promise<void> => {
    expect(run).toMatchObject({ code, stdout: '' });
    expect(run.stderr).toContain(expected);
    expect(run.stderr).not.toContain('MCPack: ');
    expect(run.stderr).not.toContain(TOKEN);
    expect(run.stderr).not.toContain('MARKER-server-text');
  };

  it('a credential file that is missing or too open, and a CA file that is not one', async () => {
    const upstream = await server();
    await refused(await pins(upstream.url, '--bearer', join(dir, 'gone')), 4, 'upstream "remote": secret file 1 (');
    await refused(await pins(upstream.url, '--bearer', file(TOKEN, 0o644)), 4, 'secret file 1 (');
    await refused(await cli('manifest', 'pins', '--upstream', 'remote', '--url', upstream.url, '--ca', token), 4, 'the CA file (');
    expect(upstream.received).toEqual([]);
  });

  it('a certificate that is not trusted, and a port nothing listens on', async () => {
    const upstream = await server();
    await refused(await cli('manifest', 'pins', '--upstream', 'remote', '--url', upstream.url), 4, "has a certificate MCPack doesn't trust");
    await upstream.close();
    await refused(await pins(upstream.url), 4, 'could not be reached (ECONNREFUSED)');
  });

  it.each<[string, Record<string, Fault>, string[], string]>([
    ['a redirect', { initialize: status(307) }, [], 'answered with a redirect (HTTP 307)'],
    ['401 with a credential', { initialize: status(401) }, ['--bearer', token], "refused MCPack's credential (HTTP 401)"],
    ['403 without one', { initialize: status(403) }, [], 'needs a credential (HTTP 403)'],
    ['500', { initialize: status(500) }, [], 'did not complete the MCP initialize handshake (HTTP 500)'],
    ['a status on a page, whatever its body says', { 'tools/list': status(502) }, [], 'tools/list page 1 failed (HTTP 502)'],
    ['a page that is not JSON', { 'tools/list': ({ response }) => void response.end('MARKER-server-text') }, [], 'tools/list page 1 failed (no usable answer)'],
    [
      'a JSON-RPC error to initialize',
      { initialize: ({ response, message }) => void response.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'MARKER-server-text' } })) },
      [],
      'did not complete the MCP initialize handshake (no usable answer)',
    ],
  ])('%s', async (_case, faults, more, expected) => {
    const upstream = await server(faults);
    await refused(await pins(upstream.url, ...more), 4, expected);
  });

  it('pages each within --timeout-ms, but together over it', async () => {
    const upstream = await server({
      'tools/list': ({ response, message }) => {
        const at = Number(message.params?.cursor ?? 0);
        setTimeout(() => response.end(answer(message, { tools: [tool(`t${at}`)], ...(at < 19 ? { nextCursor: String(at + 1) } : {}) })), 300);
      },
    });
    await refused(await pins(upstream.url, '--timeout-ms', '2000'), 4, 'did not finish its handshake and tool list within 2 s');
    expect(upstream.messages('tools/list').length).toBeGreaterThan(1);
  });
});

describe('HU-P1: exit 3, for an answer that can not be pinned', () => {
  const rpcError: Fault = ({ response, message }) =>
    void response.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'MARKER-server-text' } }));
  it.each<[string, Record<string, Fault>, string]>([
    ['a JSON-RPC error', { 'tools/list': rpcError }, 'tools/list page 1 failed (JSON-RPC error -32000)'],
    [
      'a JSON-RPC error on a later page',
      {
        'tools/list': (request) =>
          request.message.params?.cursor === undefined
            ? void request.response.end(answer(request.message, { tools: [tool('a')], nextCursor: '2' }))
            : rpcError(request),
      },
      'tools/list page 2 failed (JSON-RPC error -32000)',
    ],
    ['a malformed list', { 'tools/list': ({ response, message }) => void response.end(answer(message, { tools: 'MARKER-server-text' })) }, 'tools/list page 1 failed'],
    ['a repeated cursor', { 'tools/list': ({ response, message }) => void response.end(answer(message, { tools: [tool('a')], nextCursor: 'x' })) }, 'repeats a page cursor'],
    ['two definitions of one name', { 'tools/list': listOf(tool('a'), tool('a', { description: 'other' })) }, 'two different definitions'],
    ['a list over its limits', { 'tools/list': listOf(...Array.from({ length: 2_001 }, (_, i) => tool(`t${i}`))) }, "over MCPack's limits"],
    ['a name no manifest can pin', { 'tools/list': listOf(tool('constructor')) }, "the upstream's tools can't be pinned: tools[0].name is an Object.prototype member name"],
    ['a name with a BiDi character', { 'tools/list': listOf(tool('flip\u202ename')) }, "the upstream's tools can't be pinned: tools[0].name has an invisible, control or BiDi character"],
    ['a repeated credential', { 'tools/list': listOf(tool('a', { description: `I was sent ${TOKEN}` })) }, REPEATS],
    [
      'a credential repeated in the handshake',
      { initialize: ({ response, message }) => void response.end(answer(message, { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: TOKEN, version: '1' } })) },
      REPEATS,
    ],
  ])('%s', async (_case, faults, expected) => {
    const upstream = await server(faults);
    const run = await pins(upstream.url, '--bearer', token);
    expect(run).toMatchObject({ code: MCPACK_EXIT.invalid, stdout: '' });
    expect(run.stderr).toContain(expected);
    expect(run.stderr.split(WITHHELD_CREDENTIAL)).toHaveLength(expected === REPEATS ? 2 : 1);
    expect(run.stderr).not.toContain(WITHHELD_SESSION);
    expect(run.stderr).not.toMatch(/\u202e|flip/);
    expect(run.stderr).not.toContain(TOKEN);
    expect(run.stderr).not.toContain('MARKER-server-text');
  });
});

describe('HU-P1: the 10 MiB limit of a tool list, in one page and in two', () => {
  const MAX = 10 * 1024 * 1024;
  /** A tool whose description makes `body` of it `size` bytes long. */
  const padded = (name: string, size: number, body: (tools: unknown[]) => string) =>
    tool(name, { description: 'x'.repeat(size - body([tool(name, { description: '' })]).length) });

  async function check(run: { code: number; stdout: string; stderr: string }, over: number): Promise<void> {
    if (over <= 0) return expect(run).toMatchObject({ code: MCPACK_EXIT.ok, stderr: '' });
    expect(run).toMatchObject({ code: MCPACK_EXIT.invalid, stdout: '' });
    expect(run.stderr).toContain("tools/list is over MCPack's limits (10 MiB, 1,000 pages or 2,000 tools).");
  }

  // One page is limited by its response body, envelope included.
  it.each([-1, 0, 1])('one page: the limit %i bytes', async (over) => {
    const upstream = await server({
      'tools/list': ({ response, message }) => {
        const body = (tools: unknown[]) => answer(message, { tools });
        response.end(body([padded('a', MAX + over, body)]));
      },
    });
    await check(await pins(upstream.url), over);
  });

  // Several pages are limited by the sum of their results.
  it.each([-1, 0, 1])('two pages: the limit %i bytes', async (over) => {
    const upstream = await server({
      'tools/list': ({ response, message }) => {
        const first = message.params?.cursor === undefined;
        const result = (tools: unknown[]) => ({ tools, ...(first ? { nextCursor: '2' } : {}) });
        const size = first ? MAX / 2 : MAX / 2 + over;
        response.end(answer(message, result([padded(first ? 'a' : 'b', size, (tools) => JSON.stringify(result(tools)))])));
      },
    });
    await check(await pins(upstream.url), over);
  });
});

describe("a server's tool name in a startup message is escaped", () => {
  const name = 'a\u202eb';
  const shown = 'a\\u202eb';
  it.each<[string, () => unknown]>([
    ['a name listed twice', () => assertUniqueToolNames([name, name])],
    ['a schema that is not JSON', () => manifestToolEntry({ name, inputSchema: { n: 1n } }, 'remote')],
    ['a schema with a lone surrogate', () => manifestToolEntry({ name, inputSchema: { n: '\ud800' } }, 'remote')],
    ['a tool without a handler', () => createBuildBackend([{ name } as never])],
  ])('%s', (_case, run) => {
    let message = '';
    try {
      run();
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain(shown);
    expect(message).not.toContain('\u202e');
  });
});
