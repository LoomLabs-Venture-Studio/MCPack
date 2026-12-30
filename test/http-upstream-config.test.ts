/**
 * HTTP upstream configuration and files (Phase 21B PR 3): HU-C1 (§1.3's texts, before any file is read, no refusal
 * repeats a secret), HU-C2 (the file reasons of §1.4 and §1.5) and HU-C3 (the strict PEM reader). Certificates are
 * made at run time with `openssl`; none is committed.
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, constants } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';
import { X509Certificate } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { snapshotConfig } from '../src/backend.js';
import { readHttpUpstreamFiles } from '../src/http-upstream.js';
import type { HttpUpstream } from '../src/http-upstream.js';
import { createMCPackProxy, readUpstreams, startProxy } from '../src/proxy.js';
import type { HttpUpstreamConfig } from '../src/index.js';
import type { MCPackProxyConfig } from '../src/types.js';
import { HEALTHY_IO, degraded, enforceFixture } from './support/enforce.js';

/** What the source opened, and the two seams: the owner `fstat` reports and whether the enforce check is skipped. */
const seams = vi.hoisted(() => ({
  opened: [] as { path: string; flags: number }[],
  uid: undefined as number | undefined,
  skipCheck: false,
  /** Descriptors opened and not yet closed. */
  unclosed: new Set<number>(),
  /** Runs once, right after the next `lstat`. */
  afterLstat: undefined as (() => void) | undefined,
}));

vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  const owned = <T extends object>(stats: T): T => (seams.uid === undefined ? stats : Object.assign(stats, { uid: seams.uid }));
  return {
    ...real,
    openSync: (path: string, flags: number) => {
      seams.opened.push({ path, flags });
      const fd = real.openSync(path, flags);
      seams.unclosed.add(fd);
      return fd;
    },
    closeSync: (fd: number) => {
      seams.unclosed.delete(fd);
      real.closeSync(fd);
    },
    lstatSync: (path: string) => {
      const stats = owned(real.lstatSync(path));
      const hook = seams.afterLstat;
      seams.afterLstat = undefined;
      hook?.();
      return stats;
    },
    fstatSync: (fd: number) => owned(real.fstatSync(fd)),
  };
});

vi.mock('../src/enforce/check.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/enforce/check.js')>();
  return { ...real, runEnforceCheck: (...args: Parameters<typeof real.runEnforceCheck>) => (seams.skipCheck ? [] : real.runEnforceCheck(...args)) };
});

const MARKER = 'Zq9SECRETmarker';
const TOKEN = 'token-0123456789';
/** Nothing listens on port 1, so a start that read its files ends here, and no test reaches the network. */
const UNREACHED = 'MCPack: upstream "remote" could not be reached (ECONNREFUSED); nothing was sent to it.';
const L = 'config.upstreams[0]';

let dir: string;
let ca: string;
let otherCa: string;
let leaf: string;
let trusted: string;
let privateKey: string;
let files = 0;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'mcpack-http-config-'));
  const conf = join(dir, 'openssl.cnf');
  await writeFile(
    conf,
    '[req]\ndistinguished_name=dn\nprompt=no\n[dn]\nCN=mcpack test\n[ca]\nbasicConstraints=critical,CA:TRUE\n[leaf]\nbasicConstraints=critical,CA:FALSE\n',
  );
  const make = async (name: string, extensions: string): Promise<string> => {
    const args = ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-config', conf, '-extensions', extensions];
    execFileSync('openssl', [...args, '-keyout', join(dir, `${name}.key`), '-out', join(dir, `${name}.pem`)], { stdio: 'ignore' });
    return readFile(join(dir, `${name}.pem`), 'utf8');
  };
  ca = await make('ca', 'ca');
  otherCa = await make('other', 'ca');
  leaf = await make('leaf', 'leaf');
  privateKey = await readFile(join(dir, 'ca.key'), 'utf8');
  trusted = execFileSync('openssl', ['x509', '-in', join(dir, 'ca.pem'), '-trustout'], { encoding: 'utf8' });
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

afterEach(() => {
  seams.opened.length = 0;
  seams.uid = undefined;
  seams.skipCheck = false;
  seams.unclosed.clear();
  seams.afterLstat = undefined;
});

async function file(content: string | Uint8Array, mode = 0o600): Promise<string> {
  const path = join(dir, `file-${files++}`);
  await writeFile(path, content);
  await chmod(path, mode);
  return path;
}

const entry = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 'remote',
  transport: 'http',
  url: 'https://127.0.0.1:1/mcp',
  ...extra,
});

/** `createMCPackProxy`'s own way in, with the enforce check's test seam. */
function start(upstream: unknown, extra: Record<string, unknown> = {}, enforceIo = HEALTHY_IO): Promise<unknown> {
  const config = { allowAll: true, upstreams: [upstream], ...extra } as unknown as MCPackProxyConfig;
  return startProxy(config, { enforceIo });
}

async function refusal(run: Promise<unknown> | (() => unknown)): Promise<Error> {
  try {
    await (typeof run === 'function' ? run() : run);
  } catch (error: unknown) {
    return error as Error;
  }
  throw new Error('nothing was refused');
}

const parsed = (extra: Record<string, unknown> = {}): HttpUpstream => readUpstreams([entry(extra)]) as HttpUpstream;

describe('the type and the public entries (AC1, AC2)', () => {
  const full: HttpUpstreamConfig = {
    id: 'remote',
    transport: 'http',
    url: 'https://127.0.0.1:1/mcp',
    headers: { 'X-Org-Id': '42' },
    secretHeaders: { Authorization: { scheme: 'Bearer', file: '/nonexistent/token' } },
    caFile: '/nonexistent/ca.pem',
    idleTimeoutMs: 1_000,
  };

  it('a public entry reads an http entry, and its files before anything is sent', async () => {
    const config: MCPackProxyConfig = { allowAll: true, upstreams: [full] };
    expect((await refusal(createMCPackProxy(config))).message).toBe(
      'MCPack: upstream "remote": secret file 1 (/nonexistent/token) can\'t be read (ENOENT); see docs/proxy.md.',
    );
    expect(createMCPackProxy.length).toBe(1);
  });

  it('a public entry refuses another transport, naming its kind only', async () => {
    const config = { allowAll: true, upstreams: [{ ...entry(), transport: 'MARKER-sse' }] } as unknown as MCPackProxyConfig;
    expect((await refusal(createMCPackProxy(config))).message).toBe(`MCPack: ${L}.transport must be 'stdio' or 'http', but it is a string.`);
  });

  it.each<[string, unknown]>([
    ['a Map', new Map([['Authorization', { file: '/nonexistent/token' }]])],
    ['Headers', new Headers({ Authorization: 'MARKER-value' })],
    ['a class instance', new (class Given { Authorization = { file: '/nonexistent/token' }; })()],
    ['an empty Map', new Map()],
  ])('a public entry refuses %s as headers or secretHeaders, so no credential is dropped without a word', async (_name, value) => {
    for (const option of ['headers', 'secretHeaders']) {
      const config = { allowAll: true, upstreams: [entry({ [option]: value })] } as unknown as MCPackProxyConfig;
      const { message } = await refusal(createMCPackProxy(config));
      expect(message).toBe(`MCPack: ${L}.${option} must be an object of header names, but it is a class instance.`);
    }
    expect(seams.opened).toEqual([]);
  });

  it('the reading gives a frozen copy with the URL normalised and empty header objects as not given', () => {
    const upstream = parsed({ url: 'HTTPS://Tools.Example.com:443/a%20b', headers: {}, secretHeaders: {} });
    expect(upstream).toEqual({ id: 'remote', transport: 'http', url: 'https://tools.example.com/a%20b', headers: [], secretHeaders: [], idleTimeoutMs: 300_000 });
    expect(Object.isFrozen(upstream)).toBe(true);
  });
});

describe('HU-C1: the entry (§1.2, §1.3)', () => {
  const BAD_URL = `MCPack: ${L}.url must be an absolute https:// URL of at most 2,048 visible ASCII characters, without a backslash.`;
  const HTTPS = `MCPack: ${L}.url must start with https://: MCPack sends tool calls and credentials only over verified TLS, on this machine too. See docs/proxy.md.`;
  const PORT = `MCPack: ${L}.url must have a port from 1 to 65535, or none.`;
  const USER = `MCPack: ${L}.url must not hold a user name or a password: the configuration isn't private. Put the credential in a file and name it in secretHeaders.`;
  const FRAGMENT = `MCPack: ${L}.url must not have a fragment (#).`;
  const query = (name: string): string =>
    `MCPack: ${L}.url has a query parameter named like a credential ("${name}"): the configuration isn't private. Put the credential in a file and name it in secretHeaders.`;
  const H = `MCPack: ${L}.headers`;
  const S = `MCPack: ${L}.secretHeaders`;
  const reserved = (name: string, at = H): string => `${at} can't set ${name}: MCPack or HTTP itself sets it.`;
  const named = (n: number): string => `${H} entry ${n} is named like a credential: the configuration isn't private. Put the value in a file and name it in secretHeaders.`;
  const value = (n: number): string => `${H} entry ${n} must be 1 to 1,024 printable ASCII characters, without a space at either end.`;
  const CA = `MCPack: ${L}.caFile must be an absolute path of at most 4,096 bytes, without NUL or a lone surrogate.`;
  const IDLE = `MCPack: ${L}.idleTimeoutMs must be a whole number from 1000 to 3600000.`;
  const PATH = `${S} entry 1: file must be an absolute path of at most 4,096 bytes, without NUL or a lone surrogate.`;
  const SCHEME = `${S} entry 1: scheme must be a letter followed by up to 31 letters, digits, "-" or "_", such as "Bearer".`;
  const SHAPE = `${S} entry 1 must be { file, scheme? }.`;
  const ENCODED = `MCPack: ${L}.url must name its host without percent-encoding.`;
  const TWICE = 'names a header that is already given; header names ignore letter case, and "_" counts as "-".';
  const many = (n: number, header: (i: number) => unknown): Record<string, unknown> =>
    Object.fromEntries(Array.from({ length: n }, (_, i) => [`x-h${i}`, header(i)]));

  const rows: [string, Record<string, unknown>, string][] = [
    ['another transport', { transport: MARKER }, `MCPack: ${L}.transport must be 'stdio' or 'http', but it is a string.`],
    [
      'an unknown key',
      { [MARKER]: 1 },
      `MCPack: ${L} has an unknown key (key 5); with transport 'http' it accepts "id", "transport", "url", "headers", "secretHeaders", "caFile", "idleTimeoutMs".`,
    ],
    [
      'a stdio key',
      { command: MARKER },
      `MCPack: ${L} has an unknown key (key 5); with transport 'http' it accepts "id", "transport", "url", "headers", "secretHeaders", "caFile", "idleTimeoutMs".`,
    ],
    ['a bad id', { id: MARKER }, `MCPack: ${L}.id must be a lowercase letter followed by up to 63 lowercase letters, digits, "-" or "_".`],
    ['no url', { url: undefined }, `MCPack: ${L}.url must be a string, but it is undefined.`],
    ['a url that is an object', { url: { MARKER } }, `MCPack: ${L}.url must be a string, but it is an object.`],
    ['an empty url', { url: '' }, BAD_URL],
    ['a space', { url: `https://h.example/${MARKER} x` }, BAD_URL],
    ['a backslash', { url: `https://h.example\\${MARKER}` }, BAD_URL],
    ['a non-ASCII host', { url: `https://bücher.example/${MARKER}` }, BAD_URL],
    ['too long', { url: `https://h.example/${'a'.repeat(2_031)}` }, BAD_URL],
    ['not a URL', { url: MARKER }, BAD_URL],
    ['a port over 65535', { url: `https://h.example:65536/${MARKER}` }, BAD_URL],
    ['http', { url: `http://127.0.0.1/${MARKER}` }, HTTPS],
    ['port 0', { url: `https://h.example:0/${MARKER}` }, PORT],
    ['a user name', { url: `https://${MARKER}@h.example/` }, USER],
    ['a password', { url: `https://:${MARKER}@h.example/` }, USER],
    ['an empty fragment', { url: `https://h.example/${MARKER}#` }, FRAGMENT],
    ['a fragment', { url: `https://h.example/#${MARKER}` }, FRAGMENT],
    ['api_key', { url: `https://h.example/?a=1&API_Key=${MARKER}` }, query('apikey')],
    ['x-api-key', { url: `https://h.example/?x-api.key=${MARKER}` }, query('apikey')],
    ['an encoded name', { url: `https://h.example/?to%6Ben=${MARKER}` }, query('token')],
    ['sessionId', { url: `https://h.example/?session_id=${MARKER}` }, query('sessionid')],
    ['headers that are a string', { headers: MARKER }, `${H} must be an object of header names, but it is a string.`],
    ['secretHeaders that are an array', { secretHeaders: [MARKER] }, `${S} must be an object of header names, but it is an array.`],
    ['17 headers', { headers: many(17, () => 'v') }, `${H} must name at most 16 headers, but it names 17.`],
    ['9 secret headers', { secretHeaders: many(9, () => ({ file: '/f' })) }, `${S} must name at most 8 headers, but it names 9.`],
    ['a header name with a space', { headers: { [`${MARKER} x`]: 'v' } }, `${H} entry 1 is not named by a header name of 1 to 64 characters.`],
    ['a header name of 65', { headers: { [MARKER.padEnd(65, 'a')]: 'v' } }, `${H} entry 1 is not named by a header name of 1 to 64 characters.`],
    ['host', { headers: { hOsT: MARKER } }, reserved('Host')],
    ['content-type', { secretHeaders: { 'content-type': { file: '/f' } } }, reserved('Content-Type', S)],
    ['last-event-id', { headers: { 'last-event-id': MARKER } }, reserved('Last-Event-ID')],
    ['a Proxy- header', { headers: { [`proxy-${MARKER}`]: 'v' } }, reserved('a header that starts with Proxy-')],
    ['an Mcp- header', { secretHeaders: { [`MCP-${MARKER}`]: { file: '/f' } } }, reserved('a header that starts with Mcp-', S)],
    ['a name twice', { headers: { 'X-A': 'v', 'x-a': MARKER } }, `${H} entry 2 names a header that is already given; header names ignore letter case, and "_" counts as "-".`],
    [
      'a name in both',
      { headers: { 'X-A': 'v' }, secretHeaders: { 'x-a': { file: '/f' } } },
      `${S} entry 1 names a header that is already given; header names ignore letter case, and "_" counts as "-".`,
    ],
    ['Authorization in headers', { headers: { Authorization: MARKER } }, named(1)],
    ['a cookie in headers', { headers: { 'X-A': 'v', Cookie: MARKER } }, named(2)],
    ...['X-Signing-Key', 'Client_Token', 'app.secret', 'x_db_password', 'X-Hub-Signature'].map(
      (name): [string, Record<string, unknown>, string] => [`the ending of ${name}`, { headers: { [name]: MARKER } }, named(1)],
    ),
    ['an empty value', { headers: { 'X-A': '' } }, value(1)],
    ['a value that is a number', { headers: { 'X-A': 7 } }, value(1)],
    ['a value of 1,025', { headers: { 'X-A': MARKER.padEnd(1_025, 'a') } }, value(1)],
    ['a value with a line break', { headers: { 'X-A': `${MARKER}\r\n` } }, value(1)],
    ['a value with a leading space', { headers: { 'X-A': ` ${MARKER}` } }, value(1)],
    ['a value with a trailing space', { headers: { 'X-A': `${MARKER} ` } }, value(1)],
    ['a value object that is a string', { secretHeaders: { Authorization: MARKER } }, SHAPE],
    ['a value object with another key', { secretHeaders: { Authorization: { file: '/f', [MARKER]: 1 } } }, SHAPE],
    ['a value object without file', { secretHeaders: { Authorization: { scheme: 'Bearer' } } }, SHAPE],
    ['a relative file', { secretHeaders: { Authorization: { file: MARKER } } }, PATH],
    ['a file with a NUL', { secretHeaders: { Authorization: { file: `/${MARKER}\u0000` } } }, PATH],
    ['a file with a lone surrogate', { secretHeaders: { Authorization: { file: '/a\ud800' } } }, PATH],
    ['a file of 4,097 bytes', { secretHeaders: { Authorization: { file: `/${'a'.repeat(4_096)}` } } }, PATH],
    ['a scheme with a space', { secretHeaders: { Authorization: { file: '/f', scheme: `${MARKER} ` } } }, SCHEME],
    ['a scheme of 33', { secretHeaders: { Authorization: { file: '/f', scheme: 'a'.repeat(33) } } }, SCHEME],
    ['a relative caFile', { caFile: MARKER }, CA],
    ['a caFile that is a number', { caFile: 1 }, CA],
    ['idle 999', { idleTimeoutMs: 999 }, IDLE],
    ['idle 3,600,001', { idleTimeoutMs: 3_600_001 }, IDLE],
    ['idle 1000.5', { idleTimeoutMs: 1_000.5 }, IDLE],
    ['idle as a string', { idleTimeoutMs: MARKER }, IDLE],
  ];

  // 22-17: the four forms refused since 2026-12-29, several spellings of each.
  const urls = (what: string, text: string, ...given: string[]): void => {
    for (const url of given) rows.push([`${what}: ${url.replaceAll(MARKER, 'h')}`, { url }, text]);
  };
  urls('no slashes', HTTPS, `https:${MARKER}.example`, `HTTPS:/${MARKER}.example/x`, `Https:${MARKER}.example:8443`, `https:[::1]/${MARKER}`);
  urls('a third slash', BAD_URL, `https:///${MARKER}.example`, `HTTPS:////${MARKER}.example:8443`, `https:///[::1]/${MARKER}`);
  urls(
    'an encoded host',
    ENCODED,
    `https://${MARKER}%41.example/`,
    `HTTPS://${MARKER}.ex%61mple:8443/mcp`,
    `https://%31%32%37.0.0.1:443/${MARKER}`,
    `https://${MARKER}%2Eexample?a=1`,
  );
  urls('the user rule first', USER, `https://${MARKER}@h%41.example/`);
  urls('the port rule first', PORT, `https://${MARKER}%41.example:0/`);
  urls('the fragment rule first', FRAGMENT, `https://${MARKER}%41.example#`);
  for (const [name, match] of [
    ['github_token', 'token'],
    ['tavilyApiKey', 'key'],
    ['X-Signing.Key', 'key'],
    ['%67ithub_Token', 'token'],
    ['DB_PASSWORD', 'password'],
    ['app.secret', 'secret'],
    ['hub-signature', 'signature'],
    ['monkey', 'key'],
  ] as const) {
    urls('a query ending', query(match), `https://h.example/?${name}=${MARKER}`, `HTTPS://[::1]:8443/mcp?a=1&${name}=${MARKER}`);
  }
  rows.push(
    ['Content_Length', { headers: { Content_Length: MARKER } }, reserved('Content-Length')],
    ['last_EVENT-id', { headers: { 'last_EVENT-id': MARKER } }, reserved('Last-Event-ID')],
    ['user_agent as a secret header', { secretHeaders: { user_agent: { file: '/f' } } }, reserved('User-Agent', S)],
    ['Mcp_Session_Id', { headers: { [`Mcp_Session_${MARKER}`]: 'v' } }, reserved('a header that starts with Mcp-')],
    ['Proxy_Authorization', { secretHeaders: { Proxy_Authorization: { file: '/f' } } }, reserved('a header that starts with Proxy-', S)],
    ['X_Org beside X-Org', { headers: { 'X-Org': 'v', X_Org: MARKER } }, `${H} entry 2 ${TWICE}`],
    ['x-a-b beside X_A_B', { headers: { X_A_B: 'v', 'x-a-b': MARKER } }, `${H} entry 2 ${TWICE}`],
    ['A_B beside a-b across both', { headers: { 'a-b': 'v' }, secretHeaders: { A_B: { file: '/f' } } }, `${S} entry 1 ${TWICE}`],
  );

  it.each(rows)('%s', async (_name, extra, text) => {
    // A valid file beside the fault shows the refusal comes before anything is read.
    const good = await file(TOKEN);
    const error = await refusal(start({ ...entry({ caFile: good }), ...extra }));
    expect(error.message).toBe(text);
    expect(inspect(error, { depth: 5 })).not.toContain(MARKER);
    expect(seams.opened).toEqual([]);
  });

  it('accepts the bounds themselves, an IPv6 address, a harmless query and a plain header', () => {
    const upstream = parsed({
      url: `https://[::1]:65535/${'a'.repeat(100)}?features=all&monkeys=1`,
      headers: { 'X-Org-Id': 'a'.repeat(1_024), 'X-Keyspace': 'v' },
      secretHeaders: { 'X-Api-Key': { file: '/f', scheme: `a${'-'.repeat(31)}` } },
      idleTimeoutMs: 3_600_000,
    });
    expect(upstream.headers).toHaveLength(2);
    expect(upstream.idleTimeoutMs).toBe(3_600_000);
  });

  it.each([
    'https://EXAMPLE.com:8443/mcp?features=a%2Fb',
    'HTTPS://[::1]/',
    'https://[::1]:8443/a%20b?q=%41&keys=1',
    'https://h.example?x=%25',
    'https://h.example/%2F%41',
  ])('accepts %s', (url) => {
    expect(parsed({ url }).url).toBe(new URL(url).href);
  });

  it('accepts "_" in a header name that is neither reserved nor given twice, and keeps it as written', () => {
    const upstream = parsed({ headers: { X_Org: 'v', Content_Lengths: 'v' }, secretHeaders: { Api_Key: { file: '/f' } } });
    expect(upstream.headers.map((header) => header.name)).toEqual(['X_Org', 'Content_Lengths']);
    expect(upstream.secretHeaders.map((header) => header.name)).toEqual(['Api_Key']);
    expect(parsed({ headers: { 'X-Org': 'v' } }).headers[0]?.name).toBe('X-Org');
  });

  it('refuses secretHeaders on Windows', async () => {
    const platform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      expect((await refusal(() => parsed({ secretHeaders: { Authorization: { file: '/f' } } }))).message).toBe(
        `MCPack: upstream "remote": secretHeaders is POSIX only; on Windows a file's mode and owner don't say who can read it.`,
      );
    } finally {
      Object.defineProperty(process, 'platform', { value: platform });
    }
  });

  const thrower = (key: string, base: Record<string, unknown> = {}): Record<string, unknown> =>
    Object.defineProperty(base, key, {
      enumerable: true,
      get: () => {
        throw new Error(MARKER);
      },
    });
  const trap = new Proxy(
    {},
    {
      getPrototypeOf: () => {
        throw new Error(MARKER);
      },
    },
  );

  it.each<[string, unknown, string]>([
    ['the url', [thrower('url', { id: 'remote', transport: 'http' })], `MCPack: ${L} could not be read.`],
    ['a key named with the secret', [thrower(MARKER, entry())], `MCPack: ${L} could not be read.`],
    ['a header', [entry({ headers: thrower(MARKER) })], `MCPack: ${L} could not be read.`],
    ['a secret header file', [entry({ secretHeaders: { [MARKER]: thrower('file') } })], `MCPack: ${L} could not be read.`],
    ['a proxy trap', [entry({ headers: trap })], `MCPack: ${L} could not be read.`],
    ['the entry', thrower('0', [] as unknown as Record<string, unknown>), `MCPack: ${L} could not be read.`],
    ['an object for upstreams', thrower(MARKER), 'MCPack: config.upstreams could not be read.'],
    [
      'a revoked proxy',
      (() => {
        const { proxy, revoke } = Proxy.revocable([], {});
        revoke();
        return proxy;
      })(),
      'MCPack: config.upstreams could not be read.',
    ],
    [
      'the length of an array',
      new Proxy([entry()], {
        get: (target, key) => {
          if (key === 'length') throw new Error(MARKER);
          return Reflect.get(target, key) as unknown;
        },
      }),
      'MCPack: config.upstreams could not be read.',
    ],
    [
      'the keys of an array',
      new Proxy([entry()], {
        ownKeys: () => {
          throw new Error(MARKER);
        },
      }),
      'MCPack: config.upstreams could not be read.',
    ],
  ])('the configuration snapshot says nothing of a throwing getter: %s', async (name, upstreams, text) => {
    // A getter at index 0 of an empty array doesn't raise its length.
    if (name === 'the entry') (upstreams as unknown[]).length = 1;
    const error = await refusal(() => snapshotConfig({ upstreams }));
    expect(error.message).toBe(text);
    expect(error.cause).toBeUndefined();
    expect(inspect(error)).not.toContain(MARKER);
  });
});

describe('nothing under config.upstreams repeats a getter’s label or error (§1.2)', () => {
  const thrower = <T extends object>(key: string, base: T): T =>
    Object.defineProperty(base, key, {
      enumerable: true,
      get: () => {
        throw new Error(MARKER);
      },
    });
  const asMap = <T extends object>(members: T): T => Object.assign(new Map(), members) as unknown as T;

  async function unreadable(run: Promise<unknown>, at: string): Promise<void> {
    const error = await refusal(run);
    expect(error.message).toBe(`MCPack: ${at} could not be read.`);
    expect(error.cause).toBeUndefined();
    expect(inspect(error)).not.toContain(MARKER);
  }

  it('a getter on config.upstreams itself', async () => {
    const config = thrower('upstreams', { allowAll: true }) as unknown as MCPackProxyConfig;
    await unreadable(createMCPackProxy(config), 'config.upstreams');
  });

  // An entry that is a Map or an Error is copied by its own keys; odd headers are kept, so their check reads them.
  it.each<[string, () => unknown]>([
    ['a Map entry', () => thrower(MARKER, asMap(entry()))],
    ['an Error entry', () => thrower('url', Object.assign(new Error('x'), { id: 'remote', transport: 'http' }))],
    ['Map headers', () => entry({ headers: thrower(MARKER, new Map()) })],
    ['a Map secret header', () => entry({ secretHeaders: { Authorization: thrower('file', new Map()) } })],
  ])('%s', async (_name, upstream) => {
    await unreadable(start(upstream()), L);
  });
});

describe('nothing on Object.prototype reaches an upstream', () => {
  async function polluted(members: Record<string, unknown>, run: () => unknown): Promise<void> {
    for (const [key, value] of Object.entries(members)) Object.defineProperty(Object.prototype, key, { value, configurable: true });
    try {
      await run();
    } finally {
      for (const key of Object.keys(members)) Reflect.deleteProperty(Object.prototype, key);
    }
  }

  it('a public stdio start behaves as without it and opens no file', async () => {
    const trap = await file(TOKEN);
    const fixture = fileURLToPath(new URL('./support/proxy-upstream.mjs', import.meta.url));
    const upstreams = [{ id: 'local', transport: 'stdio' as const, command: process.execPath, args: [fixture, `--log=${join(dir, 'up.log')}`] }];
    const inherited = { transport: 'http', secretHeaders: [{ name: 'A', path: trap }], caFile: trap, scheme: 'Bearer' };
    await polluted(inherited, async () => {
      const server = await createMCPackProxy({ allowAll: true, upstreams });
      await server.handle.destroy();
    });
    expect(seams.opened.map((open) => open.path)).not.toContain(trap);
  });

  it('an entry without caFile and scheme gets neither', async () => {
    const token = await file(TOKEN);
    const upstream = parsed({ secretHeaders: { Authorization: { file: token } } });
    await polluted({ caFile: '/inherited', scheme: 'Inherited' }, () => {
      const read = readHttpUpstreamFiles(upstream);
      expect([upstream.caFile, upstream.secretHeaders[0]!.scheme, read.ca, read.secretHeaders[0]!.scheme]).toEqual([
        undefined,
        undefined,
        undefined,
        undefined,
      ]);
    });
    expect(seams.opened.map((open) => open.path)).toEqual([token]);
  });
});

describe('the configuration snapshot reads an upstreams array once', () => {
  it('takes the copy made under an earlier key', () => {
    let reads = 0;
    const list = Object.defineProperty([] as unknown[], '0', {
      enumerable: true,
      get: () => {
        reads += 1;
        return entry();
      },
    });
    const snapshot = snapshotConfig({ journal: { shared: list }, upstreams: list }) as { journal: { shared: unknown }; upstreams: unknown };
    expect(reads).toBe(1);
    expect(snapshot.upstreams).toBe(snapshot.journal.shared);
  });
});

describe('HU-C2: the files (§1.4, §1.5)', () => {
  const secret = (path: string, scheme?: string): Record<string, unknown> => ({
    secretHeaders: { Authorization: { file: path, ...(scheme === undefined ? {} : { scheme }) } },
  });
  const secretText = (path: string, reason: string, n = 1): string =>
    `MCPack: upstream "remote": secret file ${n} (${path}) ${reason}; see docs/proxy.md.`;
  const caText = (path: string, reason: string): string => `MCPack: upstream "remote": the CA file (${path}) ${reason}; see docs/proxy.md.`;

  /** Watch without a check, watch with the check as a report, and enforce (the check itself is PR 8's). */
  const modes: [string, () => Record<string, unknown>][] = [
    ['watch', () => ({})],
    ['gated watch', () => ({ riskEngine: {} })],
    [
      'enforce',
      () => {
        seams.skipCheck = true;
        return { enforce: enforceFixture() };
      },
    ],
  ];

  it.each(modes)('are read at startup in %s mode', async (_mode, extra) => {
    const bad = await file('short');
    expect((await refusal(start(entry(secret(bad)), extra()))).message).toBe(secretText(bad, 'is under 8 bytes'));
    const badCa = await file(leaf);
    expect((await refusal(start(entry({ caFile: badCa }), extra()))).message).toBe(caText(badCa, "holds a certificate that isn't a CA's (block 1)"));
    const good = await file(`${TOKEN}\n`);
    expect((await refusal(start(entry({ ...secret(good), caFile: await file(ca) }), extra()))).message).toBe(UNREACHED);
  });

  it('gives the value without its line break, keeps the bytes, and opens each file once without following links', async () => {
    const token = await file(`${TOKEN}\r\n`);
    const key = await file('key-9876543210');
    const caFile = await file(ca, 0o644);
    const read = readHttpUpstreamFiles(
      parsed({ secretHeaders: { Authorization: { file: token, scheme: 'Bearer' }, 'X-Api-Key': { file: key } }, caFile }),
    );
    expect(read.secretHeaders.map(({ name, value, scheme }) => [name, value, scheme])).toEqual([
      ['Authorization', TOKEN, 'Bearer'],
      ['X-Api-Key', 'key-9876543210', undefined],
    ]);
    expect(read.secretHeaders[0]!.bytes.toString()).toBe(`${TOKEN}\r\n`);
    expect(seams.opened.map((open) => open.path)).toEqual([token, key, caFile]);
    for (const { flags } of seams.opened) expect(flags & constants.O_NOFOLLOW).toBe(constants.O_NOFOLLOW);
  });

  it.each<[string, string | Uint8Array, string, string?]>([
    ['over 4,096 bytes', 'a'.repeat(4_097), 'is over 4,096 bytes'],
    ['a NUL', `${TOKEN}\u0000`, 'holds a NUL or a line break'],
    ['two lines', `${TOKEN}\n${TOKEN}`, 'holds a NUL or a line break'],
    ['not UTF-8', new Uint8Array([0xff, 0xfe, 1, 2, 3, 4, 5, 6]), "isn't UTF-8"],
    ['7 bytes', '1234567\n', 'is under 8 bytes'],
    ['a tab', `${TOKEN}\tx`, "holds a character a header can't carry"],
    ['a letter outside ASCII', `${TOKEN}é`, "holds a character a header can't carry"],
    ['a leading space', ` ${TOKEN}`, 'starts or ends with a space'],
    ['a trailing space', `${TOKEN} \n`, 'starts or ends with a space'],
    ['Bearer and a space', 'Bearer abc', 'already starts with its scheme', 'Bearer'],
    ['bearer and a space', 'bearer abc', 'already starts with its scheme', 'Bearer'],
  ])('refuses a secret file: %s', async (_name, content, reason, scheme) => {
    const path = await file(content);
    const error = await refusal(start(entry(secret(path, scheme))));
    expect(error.message).toBe(secretText(path, reason));
  });

  const inFile = (name: string): string =>
    `MCPack: upstream "remote": the file of secretHeaders.${name} starts with an authentication scheme; name it in scheme and keep only the credential in the file.`;

  it.each(modes)('refuses an Authorization file that brings its scheme, in %s mode, and shows nothing of it', async (_mode, extra) => {
    for (const [name, content] of [
      ['Authorization', `Bearer ${TOKEN}`],
      ['authorization', `basic  ${TOKEN}\n`],
      ['AUTHORIZATION', `A1!#$%&'*+-.^_\`|~ ${TOKEN}`],
      // A scheme written in a way no rule of form would name: any space is enough.
      ['Authorization', `Bearer: ${TOKEN}`],
      ['Authorization', `"Bearer" ${TOKEN}`],
      ['Authorization', `a/b= ${TOKEN}`],
    ] as const) {
      const upstream = entry({ secretHeaders: { [name]: { file: await file(content) } } });
      expect((await refusal(start(upstream, extra()))).message).toBe(inFile(name));
    }
  });

  it('judges the scheme for the two authorization headers only, and a value only by its spaces', async () => {
    const read = async (name: string, content: string, scheme?: string) =>
      readHttpUpstreamFiles({ ...parsed({}), secretHeaders: [{ name, path: await file(content), ...(scheme === undefined ? {} : { scheme }) }] });
    // `secretHeaders` can't name this one today: `Proxy-` is reserved.
    await expect(read('Proxy-Authorization', `Bearer ${TOKEN}`)).rejects.toThrow(inFile('Proxy-Authorization'));
    for (const [name, content, scheme] of [
      ['X-Api-Key', `Bearer ${TOKEN}`],
      ['X-Authorization', `Bearer ${TOKEN}`],
      ['Authorization', `Bearer${TOKEN}`],
      // The login test sends the scheme that is named.
      ['Authorization', `two ${TOKEN}`, 'Bearer'],
    ] as const) {
      expect((await read(name, content, scheme)).secretHeaders[0]!.value).toBe(content);
    }
  });

  it('refuses an Authorization file with a tab, whatever stands before it', async () => {
    const path = await file(`Bearer:\t${TOKEN}`);
    const error = await refusal(start(entry(secret(path))));
    expect(error.message).toBe(secretText(path, "holds a character a header can't carry"));
  });

  it('takes "_" in a scheme, so that Api_Key can be named', async () => {
    const read = readHttpUpstreamFiles(parsed(secret(await file(TOKEN), 'Api_Key')));
    expect(read.secretHeaders[0]!.scheme).toBe('Api_Key');
  });

  it('accepts a value that starts with the scheme without a space, and 8 bytes', async () => {
    for (const content of ['Bearer9f', '12345678', 'a'.repeat(4_096)]) {
      const read = readHttpUpstreamFiles(parsed(secret(await file(content), 'Bearer')));
      expect(read.secretHeaders[0]!.value).toBe(content);
    }
  });

  it('refuses the file checks of both kinds of file', async () => {
    const link = join(dir, 'link');
    await symlink(await file(TOKEN), link);
    const folder = join(dir, 'folder');
    await mkdir(folder, { mode: 0o700 });
    const fifo = join(dir, 'fifo');
    execFileSync('mkfifo', ['-m', '600', fifo]);
    const missing = join(dir, 'missing');
    const open = await file(TOKEN, 0o640);
    const rows: [Record<string, unknown>, string][] = [
      [secret(link), secretText(link, 'is a symbolic link')],
      [secret(folder), secretText(folder, 'is not a regular file')],
      [secret(missing), secretText(missing, "can't be read (ENOENT)")],
      [secret(open), secretText(open, 'is readable or writable by group or others (mode 640)')],
      [{ caFile: link }, caText(link, 'is a symbolic link')],
      [{ caFile: folder }, caText(folder, 'is not a regular file')],
      [{ caFile: fifo }, caText(fifo, 'is not a regular file')],
      [{ caFile: missing }, caText(missing, "can't be read (ENOENT)")],
    ];
    for (const mode of [0o620, 0o602]) {
      const path = await file(ca, mode);
      rows.push([{ caFile: path }, caText(path, `is writable by group or others (mode ${mode.toString(8)})`)]);
    }
    const big = await file(`${ca}${'#'.repeat(256 * 1_024)}`);
    rows.push([{ caFile: big }, caText(big, 'is over 256 KiB')]);
    for (const [extra, text] of rows) expect((await refusal(start(entry(extra)))).message).toBe(text);
  });

  it('judges the owner: the key file rule for a secret, root or this user for the CA file', async () => {
    const token = await file(TOKEN);
    const caFile = await file(ca, 0o644);
    seams.uid = 0;
    expect(readHttpUpstreamFiles(parsed({ caFile })).ca).toHaveLength(1);
    expect((await refusal(start(entry(secret(token))))).message).toBe(secretText(token, 'is not owned by the user running MCPack'));
    seams.uid = process.getuid!() + 1;
    expect((await refusal(start(entry({ caFile })))).message).toBe(caText(caFile, 'is not owned by root or the user running MCPack'));
  });

  it('numbers the file and zeroes those read before the one refused', async () => {
    const first = await file(TOKEN);
    const second = await file('short');
    const fill = vi.spyOn(Buffer.prototype, 'fill');
    const error = await refusal(start(entry({ secretHeaders: { Authorization: { file: first }, 'X-Api-Key': { file: second } } })));
    const zeroed = (fill.mock.contexts as Buffer[]).map((buffer) => [buffer.length, buffer.every((byte) => byte === 0)]);
    fill.mockRestore();
    expect(error.message).toBe(secretText(second, 'is under 8 bytes', 2));
    expect(zeroed).toContainEqual([TOKEN.length, true]);
  });
});

describe('the reserved headers (§1.2), as the signed list has them', () => {
  const names =
    'Host Accept Accept-Encoding Connection Content-Encoding Content-Length Content-Type Expect Keep-Alive Last-Event-ID TE Trailer Transfer-Encoding Upgrade User-Agent'.split(' ');
  const rows: [string, string][] = [
    ...names.map((name): [string, string] => [name, name]),
    ...['Proxy-', 'Mcp-'].map((prefix): [string, string] => [`${prefix}x`, `a header that starts with ${prefix}`]),
  ];

  it.each(rows)('%s can be set in neither option', async (name, shown) => {
    for (const [option, header] of [
      ['headers', 'v'],
      ['secretHeaders', { file: '/f' }],
    ] as const) {
      expect((await refusal(() => parsed({ [option]: { [name.toUpperCase()]: header } }))).message).toBe(
        `MCPack: ${L}.${option} can't set ${shown}: MCPack or HTTP itself sets it.`,
      );
    }
  });
});

describe('the files: hardening', () => {
  const reading = (caFile: string): (() => unknown) => () => readHttpUpstreamFiles(parsed({ caFile }));

  it('judges the CA file by the descriptor, not by the earlier lstat', async () => {
    const caFile = await file(ca, 0o644);
    seams.afterLstat = () => chmodSync(caFile, 0o666);
    expect((await refusal(reading(caFile))).message).toContain('is writable by group or others (mode 666)');
  });

  it('closes what it opens, whether the file is accepted or refused', async () => {
    readHttpUpstreamFiles(parsed({ caFile: await file(ca) }));
    await refusal(reading(await file(ca, 0o622)));
    await refusal(reading(await file(leaf)));
    expect(seams.opened).toHaveLength(3);
    expect(seams.unclosed.size).toBe(0);
  });

  it('reads no file when the separate-user check refuses', async () => {
    const token = await file(TOKEN);
    const caFile = await file(ca);
    const upstream = entry({ secretHeaders: { Authorization: { file: token } }, caFile });
    const error = await refusal(start(upstream, { enforce: enforceFixture() }, degraded('root')));
    expect(error.message).toMatch(/^MCPack: config\.enforce is given, but the separate-OS-user check failed: root \(/);
    const opened = seams.opened.map((open) => open.path);
    expect(opened).not.toContain(token);
    expect(opened).not.toContain(caFile);
  });

  it.each<[string, () => string, (path: string) => Record<string, unknown>]>([
    ['a secret file', () => 'short', (path) => ({ secretHeaders: { Authorization: { file: path } } })],
    ['a CA file with a private key', () => privateKey, (path) => ({ caFile: path })],
    ['a CA file over 256 KiB', () => 'k'.repeat(256 * 1_024 + 1), (path) => ({ caFile: path })],
  ])('zeroes the bytes of %s it refuses', async (_name, content, extra) => {
    const text = content();
    const upstream = parsed(extra(await file(text)));
    const fill = vi.spyOn(Buffer.prototype, 'fill');
    await refusal(() => readHttpUpstreamFiles(upstream));
    const zeroed = (fill.mock.contexts as Buffer[]).filter((buffer) => buffer.every((byte) => byte === 0)).map((buffer) => buffer.length);
    fill.mockRestore();
    expect(zeroed.some((length) => length >= text.length)).toBe(true);
  });

  it('escapes the path in a refusal', async () => {
    const path = join(dir, 'no\n\u202esuch');
    for (const extra of [{ caFile: path }, { secretHeaders: { Authorization: { file: path } } }]) {
      const { message } = await refusal(() => readHttpUpstreamFiles(parsed(extra)));
      expect(message).toContain('such');
      expect(message).not.toMatch(/[\n\u202e]/);
    }
  });
});

describe('HU-C3: the CA file (§1.5)', () => {
  const read = async (content: string): Promise<readonly string[]> => readHttpUpstreamFiles(parsed({ caFile: await file(content) })).ca!;
  const broken = '-----BEGIN CERTIFICATE-----\nbm90IGEgY2VydGlmaWNhdGU=\n-----END CERTIFICATE-----\n';
  const unreadable = (n: number): string => `holds a certificate that can't be read (block ${n})`;
  const OTHER = 'holds something other than certificates';

  it.each<[string, () => string, string]>([
    ['text between blocks', () => `${ca}hello\n${otherCa}`, OTHER],
    ['text after the last block', () => `${ca}hello`, OTHER],
    ['a byte-order mark', () => `\ufeff${ca}`, OTHER],
    ['a CR that hides a certificate behind a comment', () => `${ca}# old\r${otherCa}`, OTHER],
    ['a CR at the end of the file', () => `${ca}# end\r`, OTHER],
    ['TRUSTED CERTIFICATE', () => trusted, OTHER],
    ['a public key block', () => `${ca}-----BEGIN PUBLIC KEY-----\nAAAA\n-----END PUBLIC KEY-----\n`, OTHER],
    ['a private key', () => `${ca}${privateKey}`, 'holds a private key'],
    ['an RSA private key alone', () => '-----BEGIN RSA PRIVATE KEY-----\nAAAA\n-----END RSA PRIVATE KEY-----\n', 'holds a private key'],
    ['an empty file', () => '', 'holds no certificate'],
    ['only comments', () => '# nothing\n\n', 'holds no certificate'],
    ['a broken block before a good one', () => `${broken}${ca}`, unreadable(1)],
    ['a broken block after a good one', () => `${ca}${broken}`, unreadable(2)],
    ['a block that never ends', () => `${ca}-----BEGIN CERTIFICATE-----\nAAAA\n`, unreadable(2)],
    ['a comment inside a block', () => ca.replace('\n', '\n# note\n'), unreadable(1)],
    ['a certificate that is not a CA', () => `${ca}${leaf}`, "holds a certificate that isn't a CA's (block 2)"],
    ['17 certificates', () => ca.repeat(17), 'holds more than 16 certificates'],
  ])('refuses %s', async (_name, content, reason) => {
    const path = await file(content());
    const error = await refusal(() => readHttpUpstreamFiles(parsed({ caFile: path })));
    expect(error.message).toBe(`MCPack: upstream "remote": the CA file (${path}) ${reason}; see docs/proxy.md.`);
  });

  it.each<[string, (der: Buffer) => Buffer]>([
    ['two certificates in one block', (der) => Buffer.concat([der, new X509Certificate(otherCa).raw])],
    ['a certificate with a few bytes behind it', (der) => Buffer.concat([der, Buffer.from([1, 2, 3, 4])])],
    // OpenSSL takes a SEQUENCE behind a certificate as trust data and reads the block without complaint.
    ['a certificate with an empty sequence behind it', (der) => Buffer.concat([der, Buffer.from([0x30, 0x00])])],
  ])('refuses %s', async (_name, pack) => {
    const body = pack(new X509Certificate(ca).raw).toString('base64').replace(/.{64}/g, '$&\n');
    const path = await file(`${otherCa}-----BEGIN CERTIFICATE-----\n${body}\n-----END CERTIFICATE-----\n`);
    const error = await refusal(() => readHttpUpstreamFiles(parsed({ caFile: path })));
    expect(error.message).toBe(`MCPack: upstream "remote": the CA file (${path}) ${unreadable(2)}; see docs/proxy.md.`);
  });

  it('hands on its own re-encoding of each certificate, as many as it counted', async () => {
    const own = (pem: string): string => new X509Certificate(pem).toString();
    const crlf = `# our CA\r\n\r\n${ca.replaceAll('\n', '\r\n')}\n# the other\n${otherCa}`;
    expect(await read(crlf)).toEqual([own(ca), own(otherCa)]);
    expect(await read(ca.repeat(16))).toEqual(Array.from({ length: 16 }, () => own(ca)));
  });
});
