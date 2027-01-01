/**
 * Enforce mode for a remote tool server (21B PR 8; contracts draft §5.1 to §5.3): HU-E1 to HU-E3 of §8.2. Every gate
 * here is reached through `startProxy`, with its test seam. The separate-OS-user check reads the seam's
 * answers; the run with real accounts is CI's `separate-user` job.
 */
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer as createTcpServer, connect as connectTcp } from 'node:net';
import type { AddressInfo, Socket } from 'node:net';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import { inspect } from 'node:util';
import { Client } from '@modelcontextprotocol/client';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runEnforceCheck } from '../src/enforce/check.js';
import type { EnforceCheckResult } from '../src/enforce/check.js';
import { UPSTREAM_DETAIL } from '../src/enforce/checks/upstream.js';
import { readEnforceConfig } from '../src/enforce/config.js';
import type { EnforceIo } from '../src/enforce/io.js';
import { gatePathSets } from '../src/enforce/paths.js';
import { enforcePassLine, watchLine } from '../src/enforce/report.js';
import { isOnThisMachine } from '../src/http-login.js';
import { runMcpackCli } from '../src/journal/tool.js';
import { createMCPackProxy, startProxy } from '../src/proxy.js';
import type { MCPackProxyConfig, MCPackServer } from '../src/types.js';
import { makeCertificates } from './support/certificates.js';
import { ELSEWHERE, connectedTo } from './support/connected-to.js';
import { HEALTHY_IO, degrade, enforceFixture } from './support/enforce.js';
import { startHttpsUpstream } from './support/https-upstream.js';
import type { Fault } from './support/https-upstream.js';
import { createStdioPair } from './support/line-transport.js';

/** The module object itself, so that `syncBuiltinESMExports` passes a spy on to `src`. */
const os = createRequire(import.meta.url)('node:os') as typeof import('node:os');

const TOKEN = 'MARKER-credential-0123456789';
const SESSION = 'MARKER-session-0123456789';

const REMOTE_LINE =
  'MCPack: upstream "remote" is a remote server: MCPack can\'t see what code it runs, or whether an agent can call it without the gate. See docs/enforce-mode.md.';
const openLine = (request: string): string =>
  `MCPack: upstream "remote" didn't refuse a request ${request}: an agent that can reach it may be able to go around the gate. See docs/enforce-mode.md.`;
const localRefusal = (request: string): string =>
  `MCPack: upstream "remote" runs on this machine and didn't refuse a request ${request} (it must answer HTTP 401 or 403): any local user, an agent included, could call it without the gate. See docs/enforce-mode.md.`;
const NO_HEADERS_REFUSAL =
  'MCPack: upstream "remote" runs on this machine and config.upstreams[0].secretHeaders isn\'t given: any local user, an agent included, could call it without the gate. See docs/enforce-mode.md.';
const SCHEME_IN_FILE =
  'MCPack: upstream "remote": the file of secretHeaders.Authorization starts with an authentication scheme; name it in scheme and keep only the credential in the file.';
const NONE = 'without a credential';
const WRONG = 'with a wrong credential';

const certificates = makeCertificates();
const dir = mkdtempSync(join(os.tmpdir(), 'mcpack-http-enforce-'));
let files = 0;
function file(content: string, ending = ''): string {
  const path = join(dir, `file-${files++}${ending}`);
  writeFileSync(path, content, { mode: 0o600 });
  return path;
}
const token = file(`${TOKEN}\n`);
const ca = file(certificates.ca, '.pem');

const cleanups: Array<() => unknown> = [];
/** What went to stderr through the operator log's default, and to stdout, in order. */
let lines: string[] = [];
let stdout: string[] = [];
beforeEach(() => {
  lines = [];
  stdout = [];
  vi.spyOn(console, 'error').mockImplementation((line: unknown) => void lines.push(String(line)));
  for (const method of ['log', 'info'] as const) vi.spyOn(console, method).mockImplementation((line: unknown) => void stdout.push(String(line)));
});
afterEach(async () => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  connectedTo(undefined);
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  // The canary: no line has the credential, the session ID, the URL or the server's words.
  for (const line of [...lines, ...stdout]) expect(line).not.toMatch(/MARKER|https:\/\/127/);
});
afterAll(() => {
  certificates.remove();
  rmSync(dir, { recursive: true, force: true });
});

const status =
  (code: number): Fault =>
  ({ response }) =>
    void response.writeHead(code).end('MARKER-server-text');

/** `initialize` answered by `play` for the nth request of its kind; the session that opens is `SESSION`. */
type Login = Readonly<{ none?: Fault; wrong?: Fault; right?: Fault }>;
const lets: Fault = ({ response, answer }) => void response.setHeader('Mcp-Session-Id', SESSION).end(answer);
async function server(login: Login = {}, faults: Record<string, Fault> = {}, identity = certificates.good) {
  let at = 0;
  const upstream = await startHttpsUpstream(identity, {
    'tools/list': ({ response, message }) => void response.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { tools: [{ name: 'ok', inputSchema: { type: 'object' } }] } })),
    initialize: (sent) => {
      const given = upstream.received[upstream.received.length - 1]!.headers;
      const play =
        given.authorization === undefined ? (login.none ?? status(401)) : given.authorization === `Bearer ${TOKEN}` ? (login.right ?? lets) : (login.wrong ?? status(at++ % 2 === 0 ? 403 : 401));
      play(sent);
    },
    ...faults,
  });
  cleanups.push(() => upstream.close());
  return upstream;
}

const entry = (url: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 'remote',
  transport: 'http',
  url,
  caFile: ca,
  headers: { 'X-Org': 'MARKER-plain' },
  secretHeaders: { Authorization: { scheme: 'Bearer', file: token } },
  ...extra,
});
/** `config.enforce` without `upstreamCode`: a remote server needs none. */
const { upstreamCode: _unused, ...enforce } = enforceFixture();

async function start(upstream: Record<string, unknown>, options: { watch?: boolean; io?: EnforceIo } = {}): Promise<MCPackServer> {
  const config = { allowAll: true, upstreams: [upstream], ...(options.watch === true ? {} : { enforce }) } as unknown as MCPackProxyConfig;
  const surface = await startProxy(config, { enforceIo: options.io ?? HEALTHY_IO });
  cleanups.push(() => surface.handle.destroy());
  return surface;
}
async function refusal(run: Promise<unknown>): Promise<string> {
  const error = await run.then(
    () => new Error('nothing was refused'),
    (thrown: unknown) => thrown as Error,
  );
  expect(inspect(error, { depth: 9, showHidden: true })).not.toMatch(/MARKER|https:\/\/127/);
  expect(error.cause).toBeUndefined();
  return error.message;
}
async function call(surface: MCPackServer): Promise<string> {
  const pair = createStdioPair();
  const served = await surface.serveStdio({ input: pair.serverInput, output: pair.serverOutput });
  const client = new Client({ name: 'http-enforce-test', version: '1.0.0' });
  await client.connect(pair.client);
  const result = (await client.callTool({ name: 'remote.ok', arguments: {} })) as CallToolResult;
  await client.close();
  await served.close();
  return result.content[0]?.type === 'text' ? result.content[0].text : '';
}

// ─── HU-E1 ─────────────────────────────────────────────────────────────────────

describe('HU-E1: the upstream check and the files', () => {
  const URL_ = 'https://tools.example:8443/mcp?tenant=MARKER';
  const check = (upstream: Record<string, unknown>, given: object | undefined = enforce, io: EnforceIo = HEALTHY_IO): Record<string, EnforceCheckResult> =>
    Object.fromEntries(
      runEnforceCheck({ enforce: readEnforceConfig(given), developerApprover: undefined, config: { upstreams: [upstream] } }, io).map((result) => [result.id, result]),
    );

  it('is `declared` in both modes, without upstreamCode, and the report says no more', () => {
    for (const given of [enforce, undefined]) {
      expect(check(entry(URL_), given).upstream).toEqual({
        id: 'upstream',
        status: 'declared',
        detail: 'upstream "remote" is a server at https://tools.example:8443; MCPack can\'t see what it runs',
      });
      for (const secretHeaders of [undefined, {}]) expect(check(entry(URL_, { secretHeaders }), given).upstream!.detail).toMatch(/what it runs; no credential is sent$/);
    }
    const long = check(entry(`https://${'a'.repeat(60)}.${'b'.repeat(60)}.example/`)).upstream!.detail;
    expect(/at (https:.*); MCPack/.exec(long)![1]).toHaveLength(128);
    const results = Object.values(check(entry(URL_)));
    for (const line of [enforcePassLine(results, 'none'), watchLine(results, 'none')]) {
      expect(line).toContain('; upstream declared; ');
      expect(line).not.toContain('tools.example');
    }
  });

  it('a stdio upstream still needs upstreamCode; one given beside a remote server is judged', () => {
    const stdio = { id: 'files', transport: 'stdio', command: '/usr/bin/node' };
    expect(check(stdio).upstream).toMatchObject({ status: 'fail', detail: UPSTREAM_DETAIL.noCode });
    const given = { ...enforce, upstreamCode: ['/opt/tool'] };
    expect(check(entry(URL_), given).upstream!.status).toBe('declared');
    const foreign = degrade({ lstat: (path) => (path === '/opt/tool' ? { type: 'directory', uid: 1500, mode: 0o40755 } : HEALTHY_IO.lstat!(path)) });
    expect(check(entry(URL_), given, foreign).owner).toMatchObject({ status: 'fail', detail: '/opt/tool belongs to user 1500, not root' });
    const unreadable = degrade({ lstat: (path) => (path === '/opt/tool' ? { error: 'EACCES' } : HEALTHY_IO.lstat!(path)) });
    expect(check(entry(URL_), given, unreadable).upstream!.status).toBe('fail');
  });

  it('each credential file and its directory are private, the CA file trusted and no link', () => {
    const upstream = entry(URL_, { secretHeaders: { Authorization: { file: '/srv/a/one' }, 'X-Two': { file: '/srv/b/two', scheme: 'Token' } }, caFile: '/opt/ca.pem' });
    const sets = (config: object) => gatePathSets({ config: config as never, enforce: undefined, gate: { platform: 'linux', wsl: false, uid: 0, execPath: '/n', cwd: '/', packageDir: '/p' } });
    const [without, withIt] = [sets({}), sets({ upstreams: [upstream] })];
    expect(withIt.private.slice(without.private.length)).toEqual(['/srv/a', '/srv/a/one', '/srv/b', '/srv/b/two'].map((path) => ({ path, kind: 'leaf', secret: true, ...(/one|two/.test(path) ? { regularFile: true } : {}) })));
    expect(withIt.trusted.slice(without.trusted.length)).toEqual([{ path: '/opt/ca.pem', kind: 'leaf', regularFile: true }]);
  });

  const GATE = 1990;
  /** Root's directories, but for the gate user's `/srv/private`; `odd` is what one path is instead. */
  const machine = (odd: Record<string, object> = {}): EnforceIo =>
    degrade({
      pathFacts: { platform: 'linux', wsl: false, uid: GATE },
      lstat: (path) =>
        (odd[path] ??
          (path === '/srv/private'
            ? { type: 'directory', uid: GATE, mode: 0o40700 }
            : path === '/srv/private/token'
              ? { type: 'file', uid: GATE, mode: 0o100600 }
              : path === '/opt/ca/ca.pem'
                ? { type: 'file', uid: 0, mode: 0o100644 }
                : { type: 'directory', uid: 0, mode: 0o40755 })) as never,
      readlink: () => '/opt/ca/real.pem',
    });
  const LINK = { type: 'symlink', uid: 0, mode: 0o120777 };
  const FAULTS: readonly (readonly [string, Record<string, object>, 'owner' | 'mode', string])[] = [
    ["a credential another user's", { '/srv/private/token': { type: 'file', uid: 1500, mode: 0o100600 } }, 'owner', '/srv/private/token belongs to user 1500, not user 1990'],
    ['a credential others can read', { '/srv/private/token': { type: 'file', uid: GATE, mode: 0o100640 } }, 'mode', '/srv/private/token has mode 0640'],
    ['a directory as a credential', { '/srv/private/token': { type: 'directory', uid: GATE, mode: 0o40700 } }, 'owner', "/srv/private/token can't be examined (not a regular file)"],
    ['a linked credential', { '/srv/private/token': LINK }, 'owner', '/srv/private/token is a symbolic link'],
    ["a credential's directory others can enter", { '/srv/private': { type: 'directory', uid: GATE, mode: 0o40750 } }, 'mode', '/srv/private has mode 0750'],
    ['a directory above it others can write', { '/srv': { type: 'directory', uid: 0, mode: 0o40777 } }, 'mode', '/srv is writable by group or others'],
    ["a CA file that is the gate user's", { '/opt/ca/ca.pem': { type: 'file', uid: GATE, mode: 0o100644 } }, 'owner', '/opt/ca/ca.pem belongs to user 1990, not root'],
    ['a CA file its group can write', { '/opt/ca/ca.pem': { type: 'file', uid: 0, mode: 0o100664 } }, 'mode', '/opt/ca/ca.pem is writable by group or others'],
    ['a linked CA file', { '/opt/ca/ca.pem': LINK }, 'owner', '/opt/ca/ca.pem is a symbolic link'],
    ['a directory as the CA file', { '/opt/ca/ca.pem': { type: 'directory', uid: 0, mode: 0o40755 } }, 'owner', "/opt/ca/ca.pem can't be examined (not a regular file)"],
    ['a FIFO as the CA file', { '/opt/ca/ca.pem': { type: 'fifo', uid: 0, mode: 0o10644 } }, 'owner', "/opt/ca/ca.pem can't be examined (not a regular file)"],
    ["a CA file under the gate user's directory", { '/opt/ca': { type: 'directory', uid: GATE, mode: 0o40755 } }, 'owner', '/opt/ca belongs to user 1990'],
  ];

  it.each(FAULTS)('%s: refused by the check at startup, with nothing read or sent, and by mcpack enforce check', async (_name, odd, id, detail) => {
    const upstream = await server();
    const at = entry(upstream.url, { secretHeaders: { Authorization: { file: '/srv/private/token' } }, caFile: '/opt/ca/ca.pem' });
    const other = id === 'owner' ? 'mode' : 'owner';
    const [good, bad] = [check(at, enforce, machine()), check(at, enforce, machine(odd))];
    expect([good.owner!.status, good.mode!.status, bad[other]!.status]).toEqual(['pass', 'pass', 'pass']);
    expect(bad[id]).toMatchObject({ status: 'fail', detail: expect.stringContaining(detail) });
    // The files don't exist: a start that read one would say so.
    expect(await refusal(start(at, { io: machine(odd) }))).toContain(`${id} (${bad[id]!.detail})`);
    expect([upstream.received, lines]).toEqual([[], []]);

    const run = async (io: EnforceIo) => {
      let out = '';
      const sink = { write: (text: string) => ((out += text), true) };
      const args = ['enforce', 'check', '--secret', '/srv/private/token', '--ca', '/opt/ca/ca.pem'];
      const code = await runMcpackCli(args, { stdout: sink, stderr: sink, checkReads: io } as never);
      return { code, out };
    };
    expect((await run(machine())).code).toBe(0);
    const failed = await run(machine(odd));
    expect([failed.code, failed.out]).toEqual([1, expect.stringContaining(`${id} fail (${bad[id]!.detail})`)]);
  });

  it("a CA file with a slash behind it is refused by the check, as startup can't open it", async () => {
    for (const end of ['/', '/.', '//']) {
      expect(check(entry(URL_, { secretHeaders: undefined, caFile: `/opt/ca/ca.pem${end}` }), enforce, machine()).owner).toMatchObject({ status: 'fail', detail: `/opt/ca/ca.pem${end} can't be examined (not a regular file)` });
      expect(await refusal(start(entry(URL_, { caFile: `${ca}${end}` }), { watch: true }))).toMatch(/the CA file \(.*\) can't be read \(ENOTDIR\); see/);
    }
  });

  it('--ca takes an absolute path', async () => {
    let out = '';
    const sink = { write: (text: string) => ((out += text), true) };
    expect(await runMcpackCli(['enforce', 'check', '--ca', 'ca.pem'], { stdout: sink, stderr: sink } as never)).toBe(2);
    expect(out).toContain('--ca must be an absolute path');
  });

  it("startup's own read refuses what the check can't have seen: a linked CA file or credential, a mode, in both modes", async () => {
    const upstream = await server();
    const link = (target: string): string => {
      const path = join(dir, `link-${files++}.pem`);
      symlinkSync(target, path);
      return path;
    };
    const open = file(`${TOKEN}\n`);
    chmodSync(open, 0o640);
    const writable = file(certificates.ca, '.pem');
    chmodSync(writable, 0o664);
    const secret = (path: string) => ({ secretHeaders: { Authorization: { scheme: 'Bearer', file: path } } });
    for (const watch of [false, true]) {
      const run = (extra: Record<string, unknown>) => refusal(start(entry(upstream.url, extra), { watch }));
      expect(await run({ caFile: link(ca) })).toMatch(/the CA file \(.*\) is a symbolic link; see docs\/proxy\.md\.$/);
      expect(await run({ caFile: writable })).toMatch(/the CA file \(.*\) is writable by group or others \(mode 664\); see/);
      expect(await run(secret(link(token)))).toMatch(/secret file 1 \(.*\) is a symbolic link; see/);
      expect(await run(secret(open))).toMatch(/secret file 1 \(.*\) is readable or writable by group or others \(mode 640\); see/);
    }
    expect([upstream.received, lines]).toEqual([[], []]);
  });

  it('declaredPrograms can\'t name a remote server, and says so before the entry is judged', async () => {
    const declared = { ...enforce, declaredPrograms: [{ upstream: 'remote', program: '/usr/bin/perl', code: ['/opt/tool'] }] };
    const text = 'MCPack: config.enforce.declaredPrograms[0].upstream names an upstream MCPack reaches by URL: only a program MCPack starts can be declared.';
    for (const upstream of [entry(URL_), entry('http://MARKER')]) {
      const config = { allowAll: true, upstreams: [upstream], enforce: declared } as unknown as MCPackProxyConfig;
      expect(await refusal(startProxy(config, { enforceIo: HEALTHY_IO }))).toBe(text);
      expect(await refusal(createMCPackProxy(config))).toBe(text);
    }
  });

  it('the line about a remote server is on stderr before the first request, once, also when the start then fails', async () => {
    const seen: number[] = [];
    vi.mocked(console.error).mockImplementation((line: unknown) => {
      lines.push(String(line));
      seen.push(upstream.received.length, upstream.open());
    });
    const write = vi.spyOn(process.stdout, 'write');
    let upstream = await server();
    await start(entry(upstream.url));
    expect(lines).toEqual([REMOTE_LINE, expect.stringContaining('MCPack: enforce mode: the separate-OS-user check passed: ')]);
    expect(lines[1]).toContain('; upstream declared; ');
    expect(seen.slice(0, 2)).toEqual([0, 0]);

    for (const failing of [await server({ right: status(503) }), await server({ none: lets })]) {
      upstream = failing;
      [lines.length, seen.length] = [0, 0];
      await refusal(start(entry(upstream.url)));
      expect([lines, seen]).toEqual([[REMOTE_LINE], [0, 0]]);
      expect(upstream.received.length).toBeGreaterThan(0);
    }
    expect([stdout, write.mock.calls]).toEqual([[], []]);
  });

  it('watch mode prints no such line and sends no login request', async () => {
    const upstream = await server({ none: lets, wrong: lets });
    await start(entry(upstream.url), { watch: true });
    expect(lines).toEqual([]);
    expect(upstream.messages('initialize')).toHaveLength(1);
    // No address rule either: this server is on this machine, without a credential.
    const open = await server({ none: lets });
    expect(await call(await start(entry(open.url, { secretHeaders: undefined }), { watch: true }))).toBe('done');
  });
});

// ─── HU-E2 ─────────────────────────────────────────────────────────────────────

describe('HU-E2: the login test', () => {
  it('sends two initialize requests with the plain headers and no real credential, then opens the session', async () => {
    const upstream = await server();
    expect(await call(await start(entry(upstream.url, { secretHeaders: { Authorization: { scheme: 'Bearer', file: token }, 'X-Key': { file: token } } })))).toBe('done');
    const body = '{"jsonrpc":"2.0","id":0,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"mcpack-proxy","version":"0.0.0"}}}';
    const plain = [
      ...['Host', `127.0.0.1:${upstream.port}`, 'X-Org', 'MARKER-plain', 'Content-Type', 'application/json', 'Accept', 'application/json, text/event-stream'],
      ...['Accept-Encoding', 'identity', 'User-Agent', 'mcpack'],
    ];
    const end = ['Connection', 'close', 'Content-Length', String(body.length)];
    const [none, wrong, right] = upstream.received;
    expect([none!.raw, none!.body]).toEqual([[...plain, ...end], body]);
    const random = /^[0-9a-f]{64}$/;
    const [authorization, key] = [String(wrong!.headers.authorization), String(wrong!.headers['x-key'])];
    expect(authorization.slice(0, 7)).toBe('Bearer ');
    expect(authorization.slice(7)).toMatch(random);
    expect(key).toMatch(random);
    expect(key).not.toBe(authorization.slice(7));
    expect([wrong!.raw, wrong!.body]).toEqual([[...plain, 'Authorization', authorization, 'X-Key', key, ...end], body]);
    // The real session's first request is the same but for the credential.
    expect(right!.raw).toEqual([...plain, 'Authorization', `Bearer ${TOKEN}`, 'X-Key', TOKEN, ...end]);
    // Neither was let in, so neither has a session to end.
    expect(upstream.messages('initialize')).toHaveLength(3);
    expect(upstream.messages('DELETE')).toEqual([]);
    expect(lines).not.toContainEqual(expect.stringContaining("didn't refuse"));
    // A new start draws new values.
    const again = await server();
    await start(entry(again.url));
    expect(again.received[1]!.headers.authorization).not.toBe(authorization);
  });

  const reset: Fault = ({ tcp }) => void tcp.resetAndDestroy();
  const garbage: Fault = ({ response }) => void response.setHeader('Mcp-Session-Id', SESSION).end('MARKER-server-text');
  it.each<[string, Login, string, number, number]>([
    ['has no login', { none: lets, wrong: lets }, NONE, 1, 1],
    ['accepts any token', { wrong: lets }, WRONG, 2, 1],
    ['gives a session and no usable answer', { none: garbage }, NONE, 1, 1],
    ['opens no session', { none: ({ response, answer }) => void response.end(answer) }, NONE, 1, 0],
    ['answers 400', { none: status(400) }, NONE, 1, 0],
    ['answers 404', { wrong: status(404) }, WRONG, 2, 0],
    ['answers 500', { wrong: status(500) }, WRONG, 2, 0],
    ['redirects to a login page', { none: status(302) }, NONE, 1, 0],
    ['drops the connection', { wrong: reset }, WRONG, 2, 0],
  ])('a server that %s: refused on this machine, the line elsewhere', async (_name, login, request, sent, sessions) => {
    const here = await server(login);
    expect(await refusal(start(entry(here.url)))).toBe(localRefusal(request));
    expect(lines).toEqual([REMOTE_LINE]);
    expect([here.messages('initialize').length, here.messages('DELETE').length, here.received.length]).toEqual([sent, sessions, sent + sessions]);
    // Its DELETE has the session's ID; nothing has the credential.
    for (const { headers } of here.received) expect(headers.authorization ?? '').not.toContain(TOKEN);
    if (sessions === 1) expect(here.received.at(-1)!.headers['mcp-session-id']).toBe(SESSION);
    await vi.waitFor(() => expect(here.open()).toBe(0));

    lines.length = 0;
    connectedTo(ELSEWHERE);
    const there = await server(login);
    expect(await call(await start(entry(there.url)))).toBe('done');
    expect(lines.slice(0, 2)).toEqual([REMOTE_LINE, openLine(request)]);
    expect(lines.filter((line) => line.includes("didn't refuse"))).toHaveLength(1);
    expect([there.messages('initialize').length, there.messages('DELETE').length]).toEqual([sent + 1, sessions]);
  });

  it.each([
    ['2025-11-25', '2025-11-25'],
    // As before 2025-11-25 was taken.
    ['2025-06-18', '2025-06-18'],
    ['2025-03-26', '2025-06-18'],
    ['2026-07-28', '2025-06-18'],
  ])('a server that lets one in and answers %s: the same login request, and a DELETE that names %s', async (answered, named) => {
    connectedTo(ELSEWHERE);
    const upstream = await server({ none: (sent) => lets({ ...sent, answer: sent.answer.replace('2025-06-18', answered) }) });
    expect(await call(await start(entry(upstream.url)))).toBe('done');
    const [knock, end] = upstream.received;
    expect((JSON.parse(knock!.body) as { params: unknown }).params).toMatchObject({ protocolVersion: '2025-06-18' });
    expect([end!.body, end!.headers['mcp-session-id'], end!.headers['mcp-protocol-version']]).toEqual(['', SESSION, named]);
  });

  /** A server that asks only for the right form, whatever the credential. */
  const takesAny = async (header: string, form: RegExp) => {
    const judge: Fault = (sent) => (form.test(String(upstream.received.at(-1)!.headers[header] ?? '')) ? lets : status(401))(sent);
    const upstream = await server({ none: judge, wrong: judge, right: judge });
    return upstream;
  };

  it.each<[string, RegExp, string, string | undefined, string]>([
    ['Bearer, the scheme named', /^Bearer \S/, TOKEN, 'Bearer', localRefusal(WRONG)],
    ['Bearer, the scheme in the file', /^Bearer \S/, `Bearer ${TOKEN}`, undefined, SCHEME_IN_FILE],
    ['Bearer, the scheme in both', /^Bearer \S/, `Bearer ${TOKEN}`, 'Bearer', 'already starts with its scheme'],
    ['Basic, the scheme named', /^Basic \S/, TOKEN, 'Basic', localRefusal(WRONG)],
    ['Basic, the scheme in the file', /^Basic \S/, `Basic ${TOKEN}`, undefined, SCHEME_IN_FILE],
    ['any value without a scheme', /^\S+$/, TOKEN, undefined, localRefusal(WRONG)],
  ])('a server on this machine that takes any token is refused however the credential is written: %s', async (_name, form, content, scheme, text) => {
    const upstream = await takesAny('authorization', form);
    const secretHeaders = { Authorization: { file: file(`${content}\n`), ...(scheme === undefined ? {} : { scheme }) } };
    expect(await refusal(start(entry(upstream.url, { secretHeaders })))).toContain(text);
    expect(upstream.messages('initialize')).toHaveLength(text === localRefusal(WRONG) ? 2 : 0);
  });

  it.each<[string, string, RegExp, string, string | undefined]>([
    ['a session cookie', 'Cookie', /^sid=\w/, 'sid=MARKER0123456789', undefined],
    ['a key with a known beginning', 'X-Api-Key', /^sk-/, 'sk-MARKER0123456789', undefined],
    ['a token whose signature it does not check', 'Authorization', /^Bearer \w+\.\w+\.\w+$/, 'MARKER.payload.signature', 'Bearer'],
  ])('a stated limit: a server that takes any value of the right form passes: %s', async (_name, header, form, content, scheme) => {
    const upstream = await takesAny(header.toLowerCase(), form);
    await start(entry(upstream.url, { secretHeaders: { [header]: { file: file(content), ...(scheme === undefined ? {} : { scheme }) } } }));
    expect(lines).not.toContainEqual(expect.stringContaining("didn't refuse"));
  });

  it('a server that wants only a plain header lets the first request in', async () => {
    const wantsPlain: Fault = (sent) => (upstream.received.at(-1)!.headers['x-org'] === 'MARKER-plain' ? lets(sent) : status(401)(sent));
    const upstream = await server({ none: wantsPlain });
    expect(await refusal(start(entry(upstream.url)))).toBe(localRefusal(NONE));
  });

  it.each([undefined, {}])('no secretHeaders (%j): refused on this machine before anything is sent; elsewhere the line, after the session opened', async (secretHeaders) => {
    const upstream = await server({ none: lets });
    expect(await refusal(start(entry(upstream.url, { secretHeaders })))).toBe(NO_HEADERS_REFUSAL);
    expect([upstream.received, lines]).toEqual([[], [REMOTE_LINE]]);

    lines.length = 0;
    connectedTo(ELSEWHERE);
    expect(await call(await start(entry(upstream.url, { secretHeaders })))).toBe('done');
    expect(lines.slice(0, 2)).toEqual([REMOTE_LINE, openLine(NONE)]);
    expect(upstream.messages('initialize')).toHaveLength(1);
    // The line waits for the session: a server that then asks for a credential is refused as usual.
    lines.length = 0;
    const asks = await server({ none: status(401) });
    expect(await refusal(start(entry(asks.url, { secretHeaders })))).toBe('MCPack: upstream "remote" needs a credential (HTTP 401): name it in secretHeaders.');
    expect(lines).toEqual([REMOTE_LINE]);
  });

  it('elsewhere, a session that then cannot open refuses the start as usual, after the line', async () => {
    connectedTo(ELSEWHERE);
    const upstream = await server({ none: lets, right: status(401) });
    expect(await refusal(start(entry(upstream.url)))).toBe('MCPack: upstream "remote" refused MCPack\'s credential (HTTP 401).');
    expect(lines).toEqual([REMOTE_LINE, openLine(NONE)]);
  });

  it('a server that cannot be reached, or has another certificate, is refused as in watch mode', async () => {
    const gone = await server();
    await gone.close();
    expect(await refusal(start(entry(gone.url)))).toBe('MCPack: upstream "remote" could not be reached (ECONNREFUSED); nothing was sent to it.');
    const untrusted = await server({}, {}, certificates.untrusted);
    expect(await refusal(start(entry(untrusted.url)))).toMatch(/has a certificate MCPack doesn't trust \([A-Z_]+\); nothing was sent to it/);
    expect([untrusted.received, lines]).toEqual([[], [REMOTE_LINE, REMOTE_LINE]]);
  });

  describe('each login request has 10 s, and all of the start shares 30 s', () => {
    const TOO_SLOW = 'MCPack: upstream "remote" did not finish its handshake and tool list within 30 s.';
    const turns = async (done: () => boolean): Promise<void> => {
      const limit = performance.now() + 20_000;
      while (!done() && performance.now() < limit) await new Promise((resolve) => setImmediate(resolve));
      expect(done()).toBe(true);
    };
    const silent: Fault = () => {};
    const halfAnswer: Fault = ({ response, answer }) => void response.setHeader('Mcp-Session-Id', SESSION).write(answer.slice(0, 9));
    /** A start under a clock that only the test moves; `outcome` is `started`, or the refusal once there is one. */
    const watched = (url: string): { outcome?: string } => {
      const seen: { outcome?: string } = {};
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      void start(entry(url)).then(() => (seen.outcome = 'started'), (error: Error) => (seen.outcome = error.message));
      return seen;
    };

    it.each<[string, Login, string, number, number]>([
      ['silent to the first request', { none: silent }, NONE, 1, 0],
      ['silent to the second', { wrong: silent }, WRONG, 2, 0],
      ['a session given and half an answer', { none: halfAnswer }, NONE, 1, 1],
    ])('%s: no answer after 10 s, so refused on this machine; elsewhere the line, and the session opens', async (_name, login, request, sent, sessions) => {
      for (const address of [undefined, ELSEWHERE]) {
        lines.length = 0;
        connectedTo(address);
        const upstream = await server(login);
        const seen = watched(upstream.url);
        await turns(() => upstream.messages('initialize').length === sent);
        await vi.advanceTimersByTimeAsync(9_999);
        expect([seen.outcome, lines]).toEqual([undefined, [REMOTE_LINE]]);
        await vi.advanceTimersByTimeAsync(1);
        await turns(() => seen.outcome !== undefined);
        vi.useRealTimers();
        expect(seen.outcome).toBe(address === undefined ? localRefusal(request) : 'started');
        expect(lines.slice(1, 2)).toEqual(address === undefined ? [] : [openLine(request)]);
        expect([upstream.messages('initialize').length, upstream.messages('DELETE').length]).toEqual([address === undefined ? sent : sent + 1, sessions]);
      }
    }, 60_000);

    it('the 10 s include the connection', async () => {
      const upstream = await server({ none: silent });
      const held: Socket[] = [];
      const front = createTcpServer((socket) => void held.push(socket.on('error', () => {})));
      await new Promise<void>((resolve) => front.listen(0, '127.0.0.1', resolve));
      cleanups.push(() => front.close());
      const seen = watched(`https://127.0.0.1:${(front.address() as AddressInfo).port}/mcp`);
      await turns(() => held.length === 1);
      await vi.advanceTimersByTimeAsync(6_000);
      held[0]!.pipe(connectTcp(upstream.port, '127.0.0.1').on('error', () => {})).pipe(held[0]!);
      await turns(() => upstream.messages('initialize').length === 1);
      await vi.advanceTimersByTimeAsync(3_999);
      expect(seen.outcome).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      await turns(() => seen.outcome !== undefined);
      expect(seen.outcome).toBe(localRefusal(NONE));
    }, 60_000);

    it.each<[string, Login, number, readonly string[]]>([
      ['silent once the test has passed', { right: silent }, 3, []],
      ['silent to every request', { none: silent, right: silent }, 2, [openLine(NONE)]],
    ])('%s: refused after 30 s in all', async (_name, login, sent, more) => {
      connectedTo(ELSEWHERE);
      const upstream = await server(login);
      const seen = watched(upstream.url);
      if (more.length > 0) {
        await turns(() => upstream.received.length === 1);
        await vi.advanceTimersByTimeAsync(10_000);
      }
      await turns(() => upstream.messages('initialize').length === sent);
      await vi.advanceTimersByTimeAsync(more.length > 0 ? 19_999 : 29_999);
      expect(seen.outcome).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      await turns(() => seen.outcome !== undefined && upstream.open() === 0);
      expect([seen.outcome, upstream.received.length, lines]).toEqual([TOO_SLOW, sent, [REMOTE_LINE, ...more]]);
    }, 60_000);

    it('a gate that was paused past both limits: refused, and nothing more is sent or printed', async () => {
      connectedTo(ELSEWHERE);
      const upstream = await server({ none: silent });
      const seen = watched(upstream.url);
      await turns(() => upstream.messages('initialize').length === 1);
      vi.advanceTimersByTime(30_000);
      await turns(() => seen.outcome !== undefined && upstream.open() === 0);
      expect([seen.outcome, upstream.received.length, lines]).toEqual([TOO_SLOW, 1, [REMOTE_LINE]]);
    }, 60_000);

    it('a silent server is given up after idleTimeoutMs, when that is shorter', async () => {
      const upstream = await server({ none: silent });
      expect(await refusal(start(entry(upstream.url, { idleTimeoutMs: 1_000 })))).toBe(localRefusal(NONE));
    }, 30_000);

    it('a DELETE that gets no answer takes 2 s of the start', async () => {
      const upstream = await server({ none: lets }, { DELETE: silent });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const starting = refusal(start(entry(upstream.url)));
      await turns(() => upstream.messages('DELETE').length === 1);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(await starting).toBe(localRefusal(NONE));
      // Nothing left keeps the process from exiting.
      expect(vi.getTimerCount()).toBe(0);
    }, 60_000);
  });
});

// ─── HU-E3 ─────────────────────────────────────────────────────────────────────

describe('HU-E3: the address rule', () => {
  const interfaces = (...addresses: string[]): void => {
    vi.spyOn(os, 'networkInterfaces').mockReturnValue({ eth0: addresses.map((address) => ({ address })) as never });
    syncBuiltinESMExports();
  };

  it.each<[string, string, boolean]>([
    ['IPv4 loopback', '127.0.0.1', true],
    ['all of 127.0.0.0/8', '127.255.3.4', true],
    ['the address after it', '128.0.0.1', false],
    ['IPv6 loopback', '::1', true],
    ['IPv6 loopback in full, with a zone', '0:0:0:0:0:0:0:1%lo', true],
    ['the address after it', '::2', false],
    ['unspecified', '0.0.0.0', true],
    ['IPv6 unspecified', '::', true],
    ['mapped loopback', '::ffff:127.0.0.1', true],
    ['mapped loopback in hex', '::FFFF:7f00:1', true],
    ['mapped loopback with a zone', '::ffff:127.9.9.9%4', true],
    ['mapped unspecified', '::ffff:0.0.0.0', true],
    ["the socket's own address", '198.51.100.9', true],
    ['the same, mapped', '::ffff:198.51.100.9', true],
    ["a second address of the machine's", '192.0.2.20', true],
    ['the same, mapped', '::ffff:c000:214', true],
    ["an IPv6 address of the machine's", '2001:db8::5', true],
    ['the same, written in full', '2001:0db8:0:0:0:0:0:5', true],
    ["a link-local address of the machine's, with the zone", 'fe80::1:2%eth0', true],
    ['a zone Node takes for no part of an address', 'fe80::1:2%br_lan', true],
    ['another link-local address', 'fe80::1:3%eth0', false],
    ['its neighbour', '192.0.2.21', false],
    ['another machine', ELSEWHERE, false],
    ['another machine, mapped', `::ffff:${ELSEWHERE}`, false],
    ['another machine over IPv6', '2001:db8::6', false],
  ])('%s: %s', (_name, remoteAddress, here) => {
    interfaces('192.0.2.10', '192.0.2.20', '2001:db8::5', 'fe80::1:2');
    expect(isOnThisMachine({ remoteAddress, localAddress: '198.51.100.9' })).toBe(here);
  });

  it.each<[string, boolean]>([
    ['127.0.0.1', true],
    ['127.9.9.9', true],
    ['::1', true],
    ['::ffff:127.0.0.1', true],
    ['198.51.100.9', false],
  ])("from the socket's own address %s to an address Node doesn't list: %s", (localAddress, here) => {
    interfaces('192.0.2.10');
    expect(isOnThisMachine({ remoteAddress: ELSEWHERE, localAddress })).toBe(here);
  });

  it('reads the interfaces for each connection, and does not judge without an address', () => {
    interfaces('192.0.2.10');
    const at = { remoteAddress: '192.0.2.20', localAddress: '192.0.2.10' };
    expect(isOnThisMachine(at)).toBe(false);
    interfaces('192.0.2.10', '192.0.2.20');
    expect(isOnThisMachine(at)).toBe(true);
    for (const odd of [undefined, '', 'localhost']) {
      for (const localAddress of ['192.0.2.10', '127.0.0.1']) expect(() => isOnThisMachine({ localAddress, remoteAddress: odd })).toThrow();
    }
    expect(() => isOnThisMachine({ ...at, localAddress: undefined })).toThrow();
  });

  it('real sockets: loopback, a mapped address, and each address of this machine', async () => {
    const listener = createTcpServer((socket) => void socket.on('error', () => {}).resume());
    await new Promise<void>((resolve) => listener.listen(0, '::', resolve));
    cleanups.push(() => listener.close());
    const own = Object.values(os.networkInterfaces()).flatMap((addresses) => (addresses ?? []).filter(({ family }) => family === 'IPv4').map(({ address }) => address));
    expect(own).toContain('127.0.0.1');
    for (const host of [...own, '::1', '::ffff:127.0.0.1']) {
      const socket: Socket = await new Promise((resolve, reject) => {
        const connection = connectTcp({ host, port: (listener.address() as AddressInfo).port }, () => resolve(connection)).on('error', reject);
      });
      expect(isOnThisMachine(socket), host).toBe(true);
      socket.destroy();
    }
  });

  it.each(['127.0.0.1', '::ffff:127.0.0.1', '::1', '192.0.2.20'])('a start against %s without a login is refused', async (address) => {
    interfaces('192.0.2.10', '192.0.2.20');
    connectedTo(address);
    const upstream = await server({ none: lets });
    expect(await refusal(start(entry(upstream.url)))).toBe(localRefusal(NONE));
    expect(await refusal(start(entry(upstream.url, { secretHeaders: {} })))).toBe(NO_HEADERS_REFUSAL);
  });

  const NOT_SENT = 'Tool "remote.ok" failed: MCPack could not verify the tool server; nothing was sent.';

  it.each<[string, Login, Record<string, unknown>]>([
    ['that failed the login test', { wrong: lets }, {}],
    ['without secretHeaders', { none: lets }, { secretHeaders: undefined }],
  ])('a server %s elsewhere, whose name leads to this machine later: calls are not sent until it leads away again', async (_name, login, extra) => {
    connectedTo(ELSEWHERE);
    const upstream = await server(login);
    const surface = await start(entry(upstream.url, extra));
    expect(await call(surface)).toBe('done');
    const before = upstream.received.length;
    connectedTo(undefined);
    expect(await call(surface)).toBe(NOT_SENT);
    expect(await call(surface)).toBe(NOT_SENT);
    expect(upstream.received).toHaveLength(before);
    connectedTo(ELSEWHERE);
    expect(await call(surface)).toBe('done');
    expect(upstream.messages('tools/call')).toHaveLength(2);
  });

  it('a name that leads to this machine in the middle of the start: refused, and nothing more is sent', async () => {
    for (const method of ['initialize', 'notifications/initialized']) {
      connectedTo(ELSEWHERE);
      const moves: Fault = (sent) => {
        connectedTo(undefined);
        if (method === 'initialize') lets(sent);
        else sent.response.writeHead(202).end();
      };
      const upstream = await server({ wrong: lets, ...(method === 'initialize' ? { right: moves } : {}) }, method === 'initialize' ? {} : { [method]: moves });
      expect(await refusal(start(entry(upstream.url)))).toBe(localRefusal(WRONG));
      expect(upstream.messages('tools/list')).toEqual([]);
      // The login test's session got its DELETE; the real one's would have led here.
      expect(upstream.messages('DELETE')).toHaveLength(1);
    }
  });

  it('a login test that this machine failed refuses the start, wherever the name leads next', async () => {
    const moves: Fault = (sent) => {
      connectedTo(ELSEWHERE);
      lets(sent);
    };
    const upstream = await server({ wrong: moves });
    expect(await refusal(start(entry(upstream.url)))).toBe(localRefusal(WRONG));
    expect([upstream.messages('initialize').length, upstream.messages('DELETE').length, lines]).toEqual([2, 1, [REMOTE_LINE]]);
  });

  /** Refuses the request; the next connection then leads to `address`. */
  const thenTo =
    (address: string | undefined): Fault =>
    (sent) => {
      connectedTo(address);
      status(401)(sent);
    };

  it.each<[string, string | undefined, string | undefined, string]>([
    ['elsewhere', ELSEWHERE, ELSEWHERE, NONE],
    ['one elsewhere, one here', ELSEWHERE, undefined, NONE],
    ['one here, one elsewhere', undefined, ELSEWHERE, WRONG],
  ])('a login test passed %s does not count on this machine: the start is refused, a later call is not sent', async (_name, first, second, request) => {
    connectedTo(first);
    const atStart = await server({ none: thenTo(second), wrong: thenTo(undefined) });
    expect(await refusal(start(entry(atStart.url)))).toBe(localRefusal(request));
    expect([atStart.received.length, lines]).toEqual([2, [REMOTE_LINE]]);

    connectedTo(first);
    const later = await server({ none: thenTo(second), wrong: thenTo(ELSEWHERE) });
    const surface = await start(entry(later.url));
    expect(await call(surface)).toBe('done');
    const before = later.received.length;
    connectedTo(undefined);
    expect(await call(surface)).toBe(NOT_SENT);
    expect(later.received).toHaveLength(before);
    connectedTo(ELSEWHERE);
    expect(await call(surface)).toBe('done');
    expect(lines).not.toContainEqual(expect.stringContaining("didn't refuse"));
  });

  it('a session opened after a 404, on a connection that leads to this machine: nothing is sent, and the call says so', async () => {
    connectedTo(ELSEWHERE);
    let ended = false;
    const upstream = await server({}, { ok: (sent) => (ended ? void sent.response.end(sent.answer) : ((ended = true), status(404)(sent))) });
    const surface = await start(entry(upstream.url));
    expect(await call(surface)).toBe('Tool "remote.ok" failed: the tool server answered HTTP 404 instead of a result; the call may have run.');
    const before = upstream.received.length;
    connectedTo(undefined);
    expect(await call(surface)).toBe(NOT_SENT);
    expect(upstream.received).toHaveLength(before);
    connectedTo(ELSEWHERE);
    expect(await call(surface)).toBe('done');
    // The login test's two, and one for each session.
    expect(upstream.messages('initialize')).toHaveLength(4);
  });

  it('a server that passed the login test on this machine may be here or elsewhere at any time', async () => {
    const surface = await start(entry((await server()).url));
    for (const address of [ELSEWHERE, undefined]) {
      connectedTo(address);
      expect(await call(surface)).toBe('done');
    }
  });

  it('a connection whose address cannot be read gets nothing', async () => {
    const upstream = await server({ none: lets });
    connectedTo('');
    await refusal(start(entry(upstream.url)));
    expect(upstream.received).toEqual([]);
  });
});
