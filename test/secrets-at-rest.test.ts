/**
 * Keys at rest (docs/contracts.md §13.4): in enforce mode a key or credential that is on a disk stops the start. The
 * `secrets` check judges paths and names before anything is read; MCPack's readers judge the open file again. In watch
 * mode the check is a line in the report and nothing else.
 *
 * The seam ({@link disk}) puts one directory in memory and everything else on ext4, so these run on every machine. The
 * last suite asks the real system, on Linux.
 */
import { randomBytes } from 'node:crypto';
import { closeSync, fstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { Client } from '@modelcontextprotocol/client';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createBuildBackend } from '../src/backend.js';
import { runEnforceCheck } from '../src/enforce/check.js';
import { DECLARATION_DETAIL } from '../src/enforce/checks/declaration.js';
import { SECRETS_DETAIL } from '../src/enforce/checks/secrets.js';
import { readEnforceConfig } from '../src/enforce/config.js';
import type { EnforceIo } from '../src/enforce/io.js';
import { deepenConfig } from '../src/enforce/snapshot.js';
import { storageOf } from '../src/enforce/storage.js';
import { createMCPackServer, manifestToolPins } from '../src/index.js';
import { FS_MAGIC } from '../src/journal/fs-check.js';
import { MCPACK_EXIT, runMcpackCli } from '../src/journal/tool.js';
import { configKeyProvider, fileKeyProvider } from '../src/keys/index.js';
import type { KeyProvider } from '../src/keys/index.js';
import { KEY_PURPOSES } from '../src/keys/provider.js';
import { loadManifest } from '../src/manifest/manifest.js';
import { startProxy } from '../src/proxy.js';
import { assemble, startAssembled } from '../src/serve.js';
import type { MCPackConfig, MCPackProxyConfig, MCPackServer, ToolDefinition } from '../src/types.js';
import { HEALTHY_IO, PROXY_FIXTURES, degrade, enforceFixture } from './support/enforce.js';
import { startHttpsUpstream } from './support/https-upstream.js';
import { createStdioPair } from './support/line-transport.js';
import { memoryKeys } from './support/memory-keys.js';
import { separateApprover, separateApproverMapping } from './support/separate-approver.js';
import { certificates } from './support/upstream-http-kit.js';

const EXT4 = 0xef53;
const root = realpathSync(mkdtempSync(join(tmpdir(), 'mcpack-secrets-')));
const memory = join(root, 'memory');
const onDisk = join(root, 'disk');
const fields = Object.fromEntries(KEY_PURPOSES.map((purpose) => [purpose, { active: { id: `${purpose}-1`, key: randomBytes(32).toString('base64url') } }]));
const TOKEN = 'the-token-itself';
const FAILED = 'MCPack: config.enforce is given, but the separate-OS-user check failed: ';

/** The files made under `memory`, by inode: what the seam says is in memory, wherever it is moved or linked. */
const inMemory = new Set<number>();
/** Write `text` as a private file and return its path. */
const put = (dir: string, name: string, text: string): string => {
  const path = join(dir, name);
  writeFileSync(path, text, { mode: 0o600 });
  // Linux gives a freed inode to the next file, so a file made elsewhere takes its number out.
  if (dir.startsWith(memory)) inMemory.add(statSync(path).ino);
  else inMemory.delete(statSync(path).ino);
  return path;
};
const cleanups: (() => unknown)[] = [];
beforeEach(() => {
  inMemory.clear();
  for (const dir of [memory, onDisk]) {
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { mode: 0o700 });
    put(dir, 'keys.json', JSON.stringify(fields));
    put(dir, 'token', TOKEN);
  }
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** The seam: a file made under `memory` is on tmpfs (or `type`), any other on ext4. As `statfs`, it follows links; an open file is that file. */
function disk(asked: (string | number)[] = [], type: number = FS_MAGIC.TMPFS_MAGIC): EnforceIo {
  return degrade({
    fileSystem: (at) => {
      asked.push(at);
      try {
        return inMemory.has((typeof at === 'number' ? fstatSync(at) : statSync(at)).ino) ? type : EXT4;
      } catch (error) {
        return { error: (error as NodeJS.ErrnoException).code! };
      }
    },
  });
}

const env = (extra: Record<string, string>) => {
  const fixture = enforceFixture();
  return { ...fixture, launcher: { ...fixture.launcher, env: { ...fixture.launcher.env, ...extra } } };
};
const secrets = (config: object, io: EnforceIo = disk(), enforce: object = enforceFixture()) =>
  runEnforceCheck({ enforce: readEnforceConfig(enforce), developerApprover: undefined, config: deepenConfig({ ...config }) }, io, ['secrets'])[0]!;
const keyText = (path: string): string => `the key file ${path} is on a disk in plain text: keep it only in memory, or give config.keys a KeyProvider`;
const fileText = (id: string, what: string, path: string): string => `upstream "${id}": the secret file ${what} (${path}) is on a disk in plain text: keep it only in memory`;
const envText = (name: string): string =>
  `config.enforce.launcher.env names ${name}, which looks like a credential, in plain text in the launcher: give a tool server's in secretFiles, and your own through a KeyProvider`;
const FIELDS_TEXT = 'config.keys holds the keys themselves: give a KeyProvider that fetches them, or fileKeyProvider with a file in memory';
const own = (): KeyProvider => memoryKeys(fields);
const stdio = (path: string, id = 'files') => ({ id, transport: 'stdio', command: process.execPath, args: [join(PROXY_FIXTURES, 'proxy-upstream.mjs')], secretFiles: { TOKEN: path } });
const http = (path: string, id = 'web') => ({ id, transport: 'http', url: 'https://tools.example/mcp', secretHeaders: { 'X-Org': { file: join(memory, 'token') }, Authorization: { scheme: 'Bearer', file: path } } });

/** §4's table: the configuration, and the finding when it is refused. */
const [KEYS_ON_DISK, TOKEN_ON_DISK] = [join(onDisk, 'keys.json'), join(onDisk, 'token')];
const ROWS: readonly (readonly [string, () => object, string | undefined])[] = [
  ['key rings as fields', () => ({ keys: fields }), FIELDS_TEXT],
  ['configKeyProvider', () => ({ keys: configKeyProvider(fields as never) }), FIELDS_TEXT],
  ['fileKeyProvider, a file on a disk', () => ({ keys: fileKeyProvider({ path: KEYS_ON_DISK }) }), keyText(KEYS_ON_DISK)],
  ['fileKeyProvider, a file in memory', () => ({ keys: fileKeyProvider({ path: join(memory, 'keys.json') }) }), undefined],
  ['a KeyProvider of the operator\'s own', () => ({ keys: own() }), undefined],
  ['secretFiles on a disk', () => ({ upstreams: [stdio(TOKEN_ON_DISK)] }), fileText('files', 'for TOKEN', TOKEN_ON_DISK)],
  ['secretFiles in memory', () => ({ upstreams: [stdio(join(memory, 'token'))] }), undefined],
  ['secretHeaders on a disk', () => ({ upstreams: [http(TOKEN_ON_DISK)] }), fileText('web', '2', TOKEN_ON_DISK)],
  ['secretHeaders in memory', () => ({ upstreams: [http(join(memory, 'token'))] }), undefined],
];

describe('the secrets check', () => {
  it.each(ROWS)('%s', (_, config, detail) => {
    expect(secrets(config())).toEqual(detail === undefined ? { id: 'secrets', status: 'declared', detail: SECRETS_DETAIL.declared } : { id: 'secrets', status: 'fail', detail });
  });

  it('a deployment with no key and no credential passes', () => {
    expect(secrets({ upstreams: [{ id: 'plain', transport: 'stdio' }] })).toEqual({ id: 'secrets', status: 'pass', detail: '' });
  });

  it('a name in launcher.env that looks like a credential fails; PWD, PATH, HOME and a name MCPack can\'t know don\'t', () => {
    for (const name of ['KMS_KEY', 'BILLING_TOKEN', 'X_PWD', 'DB_PASSWORD', 'jwt', 'pwd']) expect(secrets({}, disk(), env({ [name]: 'v' })), name).toEqual({ id: 'secrets', status: 'fail', detail: envText(name) });
    expect(secrets({}, disk(), env({ PWD: '/opt/mcpack-test', DATABASE_URL: 'postgres://u:hunter2@db/x' }))).toMatchObject({ status: 'pass' });
  });

  it('a relative key path with `..` behind a link is judged at the file the reader opens', () => {
    for (const dir of [memory, onDisk]) mkdirSync(join(dir, 'sub'));
    symlinkSync(join(memory, 'sub'), join(onDisk, 'to-memory'));
    symlinkSync(join(onDisk, 'sub'), join(memory, 'to-disk'));
    const from = (cwd: string, path: string) => secrets({ keys: fileKeyProvider({ path }) }, { ...disk(), pathFacts: { ...HEALTHY_IO.pathFacts, cwd } });
    // By its text the first path is on the disk and the second in memory; the links say otherwise.
    expect(from(onDisk, 'to-memory/../keys.json').status).toBe('declared');
    expect(from(memory, 'to-disk/../keys.json').detail).toBe(keyText(`${memory}/to-disk/../keys.json`));
  });

  it('a control character in a missing file\'s path is escaped', () => {
    const { detail } = secrets({ keys: fileKeyProvider({ path: join(memory, 'gone\u001b.json') }) });
    expect(detail).toBe(`${join(memory, 'gone\\u{1b}.json')} isn't there: a file in memory is gone after a restart, so put it back first`);
  });

  it('a missing statement about keys at rest has its own text beside another missing statement\'s', () => {
    const { noSecretReadableFromDisk: _, approvalsFromElsewhere: __, ...declaration } = enforceFixture().declaration!;
    const input = { enforce: readEnforceConfig({ ...enforceFixture(), declaration }), developerApprover: undefined, config: deepenConfig({}) };
    expect(runEnforceCheck(input, disk(), ['declaration'])[0]!.detail).toBe(`${DECLARATION_DETAIL.notTrue}; ${DECLARATION_DETAIL.secretsOnDisk}`);
  });

  it('several findings: the first, and how many more; no value, key or content is in a detail', () => {
    const config = { keys: fileKeyProvider({ path: KEYS_ON_DISK }), upstreams: [stdio(TOKEN_ON_DISK), http(TOKEN_ON_DISK)] };
    const { detail } = secrets(config, disk(), env({ KMS_KEY: 'the-value' }));
    expect(detail).toBe(`${keyText(KEYS_ON_DISK)} (and 3 more)`);
    expect(secrets({ keys: fields }, disk(), env({ KMS_KEY: 'the-value' })).detail).toBe(`${FIELDS_TEXT} (and 1 more)`);
  });

  it('only tmpfs and ramfs are memory: an overlay, hugetlbfs, a shared folder and NFS are not', () => {
    const at = (type: number) => secrets({ keys: fileKeyProvider({ path: join(memory, 'keys.json') }) }, disk([], type)).status;
    expect([FS_MAGIC.TMPFS_MAGIC, FS_MAGIC.RAMFS_MAGIC].map(at)).toEqual(['declared', 'declared']);
    expect([FS_MAGIC.OVERLAYFS_SUPER_MAGIC, 0x958458f6, FS_MAGIC.FUSE_SUPER_MAGIC, FS_MAGIC.NFS_SUPER_MAGIC, 0].map(at)).toEqual(Array(5).fill('fail'));
  });

  it('a file that isn\'t there, one that can\'t be judged, and any system but Linux are refused, each with its text', () => {
    const gone = join(memory, 'gone.json');
    expect(secrets({ keys: fileKeyProvider({ path: gone }) }).detail).toBe(`${gone} isn't there: a file in memory is gone after a restart, so put it back first`);
    const path = join(memory, 'keys.json');
    const cannotTell = { id: 'secrets', status: 'fail', detail: `${path}: MCPack can't tell on this system whether a file is in memory` };
    const config = { keys: fileKeyProvider({ path }) };
    const denied = { ...cannotTell, detail: `${path}: MCPack was refused permission to ask whether a file is in memory` };
    for (const error of ['EACCES', 'EPERM']) expect(secrets(config, degrade({ fileSystem: () => ({ error }) })), error).toEqual(denied);
    expect(secrets(config, degrade({ fileSystem: () => ({ error: 'EIO' }) }))).toEqual(cannotTell);
    expect(secrets(config, degrade({ fileSystem: () => { throw new Error('no'); } }))).toEqual(cannotTell);
    for (const platform of ['darwin', 'freebsd']) expect(secrets(config, degrade({ platform })), platform).toEqual(cannotTell);
    // Without a file to judge there is nothing to tell: a KeyProvider of one's own starts there.
    expect(secrets({ keys: own() }, degrade({ platform: 'darwin' })).status).toBe('declared');
  });

  it('a path through a link is judged at what it leads to, and a relative one from the gate\'s working directory', () => {
    symlinkSync(onDisk, join(memory, 'link'));
    const through = join(memory, 'link', 'keys.json');
    expect(secrets({ keys: fileKeyProvider({ path: through }) }).detail).toBe(keyText(through));
    const io = { ...disk(), pathFacts: { ...HEALTHY_IO.pathFacts, cwd: onDisk } };
    expect(secrets({ keys: fileKeyProvider({ path: 'keys.json' }) }, io).detail).toBe(keyText(KEYS_ON_DISK));
  });
});

// ─── A start in both modes ─────────────────────────────────────────────────────

const PING = [{ name: 'ping', description: 'Ping', inputSchema: { type: 'object' as const, properties: {} }, handler: () => 'pong' }];
const pins = (tools: readonly object[], id: string, rulebook: object, generation = 1) => {
  const file = put(root, `manifest-${id}-${generation}.json`, JSON.stringify({ mcpackManifest: 1, deployment: { id: 'secrets', generation }, hooks: {}, rulebook, tools: manifestToolPins(tools as never, id) }));
  return { file, hash: loadManifest(file).hash };
};

/** A build-mode gate with `keys`, started over a journal of its own. Returns its log lines. */
async function build(keys: unknown, enforce: object | undefined, io: EnforceIo): Promise<string[]> {
  const lines: string[] = [];
  const journal = mkdtempSync(join(root, 'journal-'));
  const config = {
    roles: { agent: { tools: '*' }, approver: { tools: '*' } }, defaultRole: 'agent', keys,
    manifest: pins(PING, 'local', { version: 1, tools: { ping: { needsPlan: false } }, planApproverRole: 'approver', planCaps: {} }),
    journal: { dir: join(journal, 'j'), fsyncProbe: 'off' },
    ...(enforce === undefined ? {} : { enforce }),
  } as unknown as MCPackConfig;
  const assembled = assemble(config, {
    ...createBuildBackend(PING), serverInfo: { name: 's', version: '1' }, enforceIo: io,
    journalIo: { allowTmpfsForTests: true, probe: async () => 'blocked' as const }, evidenceIo: { log: (line: string) => void lines.push(line) },
  });
  const started = await startAssembled(assembled);
  cleanups.push(() => started.handle.destroy({ timeoutMs: 200 }));
  return lines;
}
const refusal = (start: Promise<unknown>): Promise<string> => start.then(() => 'started', (error: unknown) => (error as Error).message);

describe('a start', () => {
  it.each(ROWS.filter(([name]) => !name.startsWith('secret')))('%s: enforce mode refuses what is on a disk, watch mode only says so', async (_, config, detail) => {
    const { keys } = config() as { keys: unknown };
    const enforced = await refusal(build(keys, enforceFixture(), disk()));
    if (detail === undefined) expect(enforced).toBe('started');
    else expect(enforced.startsWith(`${FAILED}secrets (${detail}). `)).toBe(true);
    const [line] = await build((config() as { keys: unknown }).keys, undefined, disk());
    expect(line).toContain(detail === undefined ? '; secrets declared; ' : `; secrets fail (${detail}); `);
  });

  it.each(ROWS.filter(([name]) => name.startsWith('secretFiles')))('%s: the same for a tool server, which isn\'t started', async (_, config, detail) => {
    const asked: (string | number)[] = [];
    const start = (enforce?: object) => startProxy({ allowAll: true, ...config(), ...(enforce === undefined ? {} : { enforce }) } as MCPackProxyConfig, { enforceIo: disk(asked), evidenceIo: { log: () => undefined } });
    const enforced = await refusal(start(enforceFixture()).then((surface) => surface.handle.destroy({ timeoutMs: 200 })));
    if (detail === undefined) return void expect(enforced).toBe('started');
    expect(enforced.startsWith(`${FAILED}secrets (${detail}). `)).toBe(true);
    // Only paths were asked about: the check came before any file was opened.
    expect(asked).toEqual([TOKEN_ON_DISK]);
    const watch = await start();
    await watch.handle.destroy({ timeoutMs: 200 });
  });

  it('secretHeaders on a disk: refused before the file is opened or anything is sent; watch mode reads it', async () => {
    const received: unknown[] = [];
    const server = await startHttpsUpstream(certificates.good, { initialize: ({ response, headers }) => void (received.push(headers.authorization), response.writeHead(500).end()) });
    cleanups.push(() => server.close());
    const entry = { ...http(TOKEN_ON_DISK), url: server.url, caFile: put(root, 'ca.pem', certificates.ca) };
    const start = (extra: object) => refusal(startProxy({ allowAll: true, upstreams: [entry], ...extra } as unknown as MCPackProxyConfig, { enforceIo: disk(), evidenceIo: { log: () => undefined } }));
    expect((await start({ enforce: enforceFixture() })).startsWith(`${FAILED}secrets (${fileText('web', '2', TOKEN_ON_DISK)}). `)).toBe(true);
    expect(received).toEqual([]);
    await start({});
    expect(received).toEqual([`Bearer ${TOKEN}`]);
  });

  it('a failed check: no KeyProvider is called, and the statement about keys at rest is required', async () => {
    const load = vi.fn(own().load);
    const { noSecretReadableFromDisk: _, ...others } = enforceFixture().declaration!;
    const text = `${FAILED}declaration (config.enforce.declaration.noSecretReadableFromDisk isn't true: say that no key or credential of this gate can be read from a disk). `;
    for (const declaration of [others, { ...others, noSecretReadableFromDisk: false }]) {
      expect((await refusal(build({ name: 'own', load }, { ...enforceFixture(), declaration }, disk()))).startsWith(text)).toBe(true);
    }
    expect(await refusal(build({ name: 'own', load }, { ...enforceFixture(), declaration: { ...others, noSecretReadableFromDisk: 'yes' } }, disk()))).toMatch(/^MCPack: config\.enforce\.declaration\.noSecretReadableFromDisk must be true, but it is /);
    expect(load).not.toHaveBeenCalled();
  });
});

// ─── The readers' second look ──────────────────────────────────────────────────

describe('MCPack\'s readers judge the open file again', () => {
  const READER = (path: string): string => `MCPack: ${keyText(path)}. See docs/enforce-mode.md.`;
  const file = (path = KEYS_ON_DISK): KeyProvider => fileKeyProvider({ path });
  const wrap = (load: KeyProvider['load']): KeyProvider => ({ name: 'mine', load });

  it.each<[string, () => KeyProvider | Promise<KeyProvider>]>([
    ['a wrapper that passes the call on', () => { const inner = file(); return wrap((purpose, signal) => inner.load(purpose, signal)); }],
    ['one made for each call, without the signal', () => wrap(async (purpose) => file().load(purpose, new AbortController().signal))],
    ['one that throws an error of its own', () => wrap((purpose, signal) => file().load(purpose, signal).catch(() => { throw new Error('mine'); }))],
    ['one that falls back to keys from elsewhere', () => wrap((purpose, signal) => file().load(purpose, signal).catch(() => own().load(purpose, signal)))],
    ['one whose file provider had read the file before the start', async () => { const inner = file(); await inner.load('request', new AbortController().signal); return wrap((purpose, signal) => inner.load(purpose, signal)); }],
  ])('%s is refused in enforce mode, with the reader\'s own text, and starts in watch mode', async (_, make) => {
    expect(await refusal(build(await make(), enforceFixture(), disk()))).toBe(READER(KEYS_ON_DISK));
    expect(await build(wrap(file().load), undefined, disk())).toHaveLength(1);
  });

  it('a wrapper around a file in memory starts; where MCPack can\'t tell, it is refused', async () => {
    const path = join(memory, 'keys.json');
    expect(await refusal(build(wrap(file(path).load), enforceFixture(), disk()))).toBe('started');
    const blind = degrade({ fileSystem: () => ({ error: 'ENOENT' }) });
    expect(await refusal(build(wrap(file(path).load), enforceFixture(), blind))).toBe(`MCPack: ${path}: MCPack can't tell on this system whether a file is in memory. See docs/enforce-mode.md.`);
  });

  it('where the system refuses permission to ask, the key file and a credential file say so and are refused', async () => {
    const [keys, token] = [join(memory, 'keys.json'), join(memory, 'token')];
    /** Memory by path, permission refused for every open file: the second look's own answer. */
    const late = (): EnforceIo => {
      const io = disk();
      return { ...io, fileSystem: (at) => (typeof at === 'number' ? { error: 'EACCES' } : io.fileSystem!(at)) };
    };
    const why = 'MCPack was refused permission to ask whether a file is in memory';
    expect(await refusal(build(file(keys), enforceFixture(), late()))).toBe(`MCPack: ${keys}: ${why}. See docs/enforce-mode.md.`);
    const start = startProxy({ allowAll: true, enforce: enforceFixture(), upstreams: [stdio(token)] } as unknown as MCPackProxyConfig, { enforceIo: late() });
    expect(await refusal(start)).toBe(`MCPack: upstream "files": secret file for TOKEN (${token}) may be on a disk: ${why}; see docs/proxy.md.`);
  });

  it('the second look comes before any byte is read: the key file and a stdio and a remote server\'s credential', async () => {
    const unread: boolean[] = [];
    /** Memory by path, a disk for every open file. Reading it here takes all of it only if nothing was read before. */
    const late = (): EnforceIo => {
      const io = disk();
      return {
        ...io,
        fileSystem: (at) => {
          if (typeof at !== 'number') return io.fileSystem!(at);
          const { size } = fstatSync(at);
          unread.push(readSync(at, Buffer.alloc(size), 0, size, null) === size);
          return EXT4;
        },
      };
    };
    const [keys, token] = [join(memory, 'keys.json'), join(memory, 'token')];
    expect(await refusal(build(file(keys), enforceFixture(), late()))).toBe(READER(keys));
    for (const upstream of [stdio(token), { ...http(token), secretHeaders: { Authorization: { scheme: 'Bearer', file: token } } }]) {
      const start = startProxy({ allowAll: true, enforce: enforceFixture(), upstreams: [upstream] } as unknown as MCPackProxyConfig, { enforceIo: late() });
      expect(await refusal(start)).toContain('is on a disk in plain text');
    }
    expect(unread).toEqual([true, true, true]);
  });

  /** The seam, with the file at `path` replaced by the one on the disk as soon as the check has judged it. */
  const swapped = (path: string, from: string): EnforceIo => {
    const io = disk();
    return {
      ...io,
      fileSystem: (at) => {
        const answer = io.fileSystem!(at);
        if (at === path) renameSync(from, path);
        return answer;
      },
    };
  };

  it('a file swapped between the check and the read is refused: the key file, a stdio and a remote server\'s credential', async () => {
    const [keys, token] = [join(memory, 'keys.json'), join(memory, 'token')];
    expect(await refusal(build(file(keys), enforceFixture(), swapped(keys, KEYS_ON_DISK)))).toBe(READER(keys));
    const proxy = (upstream: object): Promise<string> =>
      refusal(startProxy({ allowAll: true, enforce: enforceFixture(), upstreams: [upstream] } as unknown as MCPackProxyConfig, { enforceIo: swapped(token, TOKEN_ON_DISK) }));
    expect(await proxy(stdio(token))).toBe(`MCPack: upstream "files": secret file for TOKEN (${token}) is on a disk in plain text: keep it only in memory; see docs/proxy.md.`);
    for (const dir of [memory, onDisk]) put(dir, 'token', TOKEN);
    expect(await proxy({ ...http(token), secretHeaders: { Authorization: { scheme: 'Bearer', file: token } } })).toBe(`MCPack: upstream "web": secret file 1 (${token}) is on a disk in plain text: keep it only in memory; see docs/proxy.md.`);
  });
});

// ─── A change of storage only ──────────────────────────────────────────────────

it('a hold made before a storage-only change (new paths, another statement, a higher generation) is approved after it and runs once', async () => {
  const REFUND = { name: 'refund', description: 'Refund', inputSchema: { type: 'object', properties: { amount: { type: 'integer' } }, required: ['amount'] } } as unknown as ToolDefinition;
  const server = await startHttpsUpstream(certificates.good, {
    initialize: ({ response, answer, headers }) => void (headers.authorization === `Bearer ${TOKEN}` ? response.end(answer) : response.writeHead(401).end()),
    'tools/list': ({ response, message }) => void response.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { tools: [REFUND] } })),
  });
  cleanups.push(() => server.close());
  const rulebook = { version: 1, planApproverRole: 'boss', planCaps: {}, tools: { 'web.refund': { needsPlan: false, effect: 'refund', measure: { arg: '/amount', unit: 'cents' }, hold: { approvalThreshold: 0, approverRole: 'boss' }, sideEffects: 'once' } } };
  const journal = mkdtempSync(join(root, 'journal-'));
  const caFile = put(root, 'ca.pem', certificates.ca);
  const start = async (dir: string, generation: number, declaration: object) => {
    const surface: MCPackServer = await startProxy(
      {
        roles: { agent: { tools: ['web.refund'] }, boss: { tools: [] } }, defaultRole: 'agent', roleMapping: separateApproverMapping('boss'),
        keys: fileKeyProvider({ path: join(dir, 'keys.json') }), manifest: pins([REFUND], 'web', rulebook, generation), journal: { dir: join(journal, 'j'), fsyncProbe: 'off' },
        enforce: { ...enforceFixture(), declaration },
        upstreams: [{ id: 'web', transport: 'http', url: server.url, caFile, secretHeaders: { Authorization: { scheme: 'Bearer', file: join(dir, 'token') } } }],
      } as unknown as MCPackProxyConfig,
      { enforceIo: disk(), journalIo: { allowTmpfsForTests: true, probe: async () => 'blocked' as const }, evidenceIo: { log: () => undefined } },
    );
    const pair = createStdioPair();
    const served = await surface.serveStdio({ input: pair.serverInput, output: pair.serverOutput });
    const client = new Client({ name: 'c', version: '1' });
    await client.connect(pair.client);
    const stop = async () => (await client.close(), await served.close(), await surface.handle.destroy({ timeoutMs: 2_000 }));
    cleanups.push(stop);
    return { stop, approvals: surface.handle.approvals, call: async (args: object) => (((await client.callTool({ name: 'web.refund', arguments: { ...args } })) as CallToolResult).content[0] as { text: string }).text };
  };
  const all = enforceFixture().declaration!;
  const { stdioServersTrustedAsGate: _, ...fewer } = all;
  const moved = join(memory, 'new');
  mkdirSync(moved, { mode: 0o700 });
  for (const name of ['keys.json', 'token']) put(moved, name, readFileSync(join(memory, name), 'utf8'));

  const before = await start(memory, 1, fewer);
  const { hold_id } = JSON.parse(await before.call({ amount: 7 })) as { hold_id: string };
  await before.stop();
  const after = await start(moved, 2, all);
  const view = (await after.approvals.get(separateApprover(), hold_id))!;
  expect(view.status).toBe('pending');
  expect(await after.approvals.decide(separateApprover(), hold_id, { decision: 'approve', statementDigest: view.statementDigest })).toMatchObject({ ok: true });
  await vi.waitFor(async () => expect(await after.call({ hold_id })).not.toContain('"hold_id"'), { timeout: 20_000, interval: 50 });
  expect(server.messages('tools/call')).toHaveLength(1);
}, 60_000);

// ─── Who reaches the seam, and the command ─────────────────────────────────────

it('nothing public turns the rule off or reaches its seam: no option, no variable, no second argument', async () => {
  const config = { name: 'n', version: '1', allowAll: true, tools: PING, keys: fields };
  const never = { fileSystem: () => FS_MAGIC.TMPFS_MAGIC, platform: 'linux' };
  const publicStart = createMCPackServer as (...args: unknown[]) => Promise<unknown>;
  for (const extra of [{ enforceIo: never }, { fileSystem: never.fileSystem }]) expect(await refusal(publicStart({ ...config, ...extra }))).toMatch(/^MCPack: config has the unknown key /);
  for (const extra of [{ fileSystem: never.fileSystem }, { secrets: false }]) expect(await refusal(publicStart({ ...config, enforce: { ...enforceFixture(), ...extra } }))).toMatch(/^MCPack: config\.enforce has the unknown key /);
  expect(await refusal(publicStart({ ...config, enforce: enforceFixture() }, { enforceIo: HEALTHY_IO }))).toContain(`secrets (${FIELDS_TEXT})`);
  for (const file of ['storage.ts', 'checks/secrets.ts']) expect(readFileSync(new URL(`../src/enforce/${file}`, import.meta.url), 'utf8')).not.toMatch(/process\.env|argv/);
});

it('mcpack enforce check judges the file --keys names: seven of twelve checks', async () => {
  const run = async (path: string) => {
    let out = '';
    const code = await runMcpackCli(['enforce', 'check', '--keys', path], { stdout: { write: (text: string) => (out += text) }, stderr: { write: () => true }, checkReads: disk() } as never);
    return { code, lines: out.trimEnd().split('\n') };
  };
  const good = await run(join(memory, 'keys.json'));
  expect([good.code, good.lines[5], good.lines.at(-1)]).toEqual([
    MCPACK_EXIT.ok, `secrets declared: ${SECRETS_DETAIL.declared}`, 'enforce check: none of the 7 checks it ran failed; this is a dry run of 7 of 12 checks, not a verification of the deployment.',
  ]);
  const bad = await run(KEYS_ON_DISK);
  expect([bad.code, bad.lines[5], bad.lines.at(-1)]).toEqual([MCPACK_EXIT.refused, `secrets fail (${keyText(KEYS_ON_DISK)})`, 'enforce check: failed: secrets.']);
});

// ─── The real system ───────────────────────────────────────────────────────────

describe.skipIf(process.platform !== 'linux')('on Linux, the system\'s own answers', () => {
  it('/dev/shm is memory and /proc is not; an open file is judged as itself, also when its name now leads elsewhere', () => {
    const dir = mkdtempSync('/dev/shm/mcpack-secrets-');
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const path = put(dir, 'token', TOKEN);
    expect([path, '/proc/self/status', '/etc/passwd', join(dir, 'gone'), `${path}/below`].map((at) => storageOf(at, {}))).toEqual(['memory', 'disk', 'disk', 'missing', 'missing']);
    const fd = openSync(path, 'r');
    cleanups.push(() => closeSync(fd));
    rmSync(path);
    symlinkSync('/etc/passwd', path);
    expect([storageOf(fd, {}), storageOf(path, {}), storageOf(999_999, {})]).toEqual(['memory', 'disk', 'untold']);
  });
});
