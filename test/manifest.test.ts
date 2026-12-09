/**
 * The sealed manifest (19-06; 19-FORMAT-DRAFT §5, §7, §11.1; board Q3 (b),
 * D-19-07): sealing (SL-1), the manifest hash (SL-2), tool-surface pins in
 * build, wrap and proxy mode (SL-3), code-hook versions (SL-5) and parsing
 * (SL-6). The policy hash in hex (SL-4) is in test/rulebook.test.ts, with
 * its risk-engine-only form here.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server } from '@modelcontextprotocol/server';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { createBuildBackend } from '../src/backend.js';
import type { BuildToolDefinition, ToolBackend } from '../src/backend.js';
import { createMCPackServer } from '../src/build.js';
import { canonicalise } from '../src/canonical.js';
import type { RiskEngine } from '../src/engine/risk-engine.js';
import { createMCPackProxy, mcpack } from '../src/index.js';
import type { IdentityConfig } from '../src/identity/config.js';
import type { KeyProvider } from '../src/keys/provider.js';
import {
  MANIFEST_MAX_BYTES,
  RULEBOOK_BESIDE_MANIFEST,
  UNSEALED_RISK_ENGINE,
  UNSEALED_RULEBOOK,
  checkToolSurface,
  loadManifest,
  manifestToolEntry,
  parseManifest,
  readManifestConfig,
} from '../src/manifest/manifest.js';
import { normaliseRulebook, policyHash } from '../src/rulebook/validate.js';
import type { Rulebook } from '../src/rulebook/types.js';
import { BUILD_CONFIG_KEYS, PROXY_CONFIG_KEYS, WRAP_CONFIG_KEYS, assemble, startAssembled } from '../src/serve.js';
import { createMemoryStateStore } from '../src/state/memory-store.js';
import type { StateStore } from '../src/state/store.js';
import { createTestMemoryStateStore } from '../src/state/test-only.js';
import type { ManifestConfig, MCPackConfig, MCPackServer, ToolDefinition } from '../src/types.js';

// ─── Fixtures ──────────────────────────────────────────────────────────────────

/** Spawned-process tests: generous, for slow CI runners. */
const SPAWN_TIMEOUT = 30_000;
const FIXTURE = fileURLToPath(new URL('./support/proxy-upstream.mjs', import.meta.url));

const dir = mkdtempSync(join(tmpdir(), 'mcpack-manifest-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

let files = 0;
/** Write a manifest (an object as indented JSON, or text as given) to its own file and return the path. */
function write(content: unknown): string {
  files += 1;
  const file = join(dir, `manifest-${files}.json`);
  writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
  return file;
}

const sha384 = (text: string): string => `sha384:${createHash('sha384').update(text, 'utf8').digest('hex')}`;

const TOOLS: BuildToolDefinition[] = [
  {
    name: 'list_invoices',
    description: 'List invoices',
    inputSchema: { type: 'object', properties: { customer: { type: 'string', maxLength: 64 } } },
    handler: () => 'invoices',
  },
  {
    name: 'refund_payment',
    description: 'Refund a payment',
    inputSchema: {
      type: 'object',
      properties: { invoice_id: { type: 'string', maxLength: 64 }, amount: { type: 'integer', minimum: 0 } },
      required: ['invoice_id', 'amount'],
    },
    handler: () => 'refunded',
  },
];

const pins = (upstream = 'local', tools: readonly ToolDefinition[] = TOOLS) =>
  tools.map((tool) => manifestToolEntry(tool, upstream));

/** A valid manifest document: no rulebook, the build tools pinned under 'local'. */
function doc(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    mcpackManifest: 1,
    deployment: { id: 'payments-prod', generation: 7 },
    evidence: { profile: 'facts' },
    hooks: {},
    rulebook: null,
    tools: pins(),
    ...over,
  };
}

/** `config.manifest` for a document: its file and its real hash. */
function sealed(content: unknown): ManifestConfig {
  const file = write(content);
  return { file, hash: loadManifest(file).hash };
}

/** A build-mode server, destroyed after the test. */
async function build(config: Partial<MCPackConfig> & { tools?: BuildToolDefinition[] }): Promise<MCPackServer> {
  const server = await createMCPackServer({ name: 'payments', version: '1.0.0', allowAll: true, tools: TOOLS, ...config } as never);
  cleanups.push(() => server.handle.destroy());
  return server;
}

/** The assembly input for build-mode tools, with a store (the test store by default). */
function input(store: StateStore | undefined = createTestMemoryStateStore(), tools: BuildToolDefinition[] = TOOLS) {
  return {
    ...createBuildBackend(tools),
    serverInfo: { name: 'payments', version: '1.0.0' },
    ...(store === undefined ? {} : { store }),
  };
}

/** A store that is neither memory nor process-shared and isn't the test store: what a deployment would run on. */
function productionStore(): StateStore {
  return { ...createMemoryStateStore(), durability: 'durable', sharing: 'host' };
}

const keys: KeyProvider = {
  name: 'test',
  load: async (purpose) => ({ active: { id: `${purpose}-1`, key: createHash('sha256').update(purpose).digest() }, retired: [] }),
};

const ROLES = { agent: { tools: '*' as const }, 'finance-lead': { tools: '*' as const } };

const RULEBOOK: Rulebook = {
  version: 1,
  planApproverRole: 'finance-lead',
  planCaps: {},
  tools: {
    list_invoices: { needsPlan: false },
    refund_payment: { needsPlan: true, effect: 'refund', measure: { arg: '/amount', unit: 'USD cents' } },
  },
};

const ENGINE: RiskEngine = {
  name: 'always-allow',
  version: '1.4',
  evaluateCall: (ctx) => ({
    outcome: 'allow',
    decisionId: ctx.decisionId,
    policyHash: ctx.policyHash,
    engine: { name: 'always-allow', version: '1.4' },
    scores: {},
    rulesFired: [],
  }),
};

/** The message a call refuses with, for the expectations that need its exact text. */
function refusal(fn: () => unknown): string {
  try {
    fn();
  } catch (error: unknown) {
    return (error as Error).message;
  }
  throw new Error('expected a refusal');
}

// ─── SL-6: parsing ─────────────────────────────────────────────────────────────

describe('manifest: parsing (SL-6)', () => {
  it('a valid manifest loads frozen, with its defaults filled, and names its file', () => {
    const file = write(doc({ evidence: undefined, hooks: undefined }));
    const loaded = loadManifest(file);
    expect(loaded.file).toBe(file);
    expect(loaded.manifest).toEqual({
      mcpackManifest: 1,
      deployment: { id: 'payments-prod', generation: 7 },
      evidence: { profile: 'facts' },
      hooks: {},
      rulebook: null,
      tools: pins(),
    });
    expect(Object.isFrozen(loaded.manifest.deployment) && Object.isFrozen(loaded.manifest.tools[0])).toBe(true);
    const full = loadManifest(write(doc({ evidence: { profile: 'raw' }, hooks: { roleMapping: '2026-12-01', riskEngine: 'rules-1.4' }, rulebook: RULEBOOK })));
    expect(full.manifest.evidence.profile).toBe('raw');
    expect(full.manifest.hooks).toEqual({ roleMapping: '2026-12-01', riskEngine: 'rules-1.4' });
    expect(full.manifest.rulebook).toEqual(RULEBOOK);
    expect(Object.isFrozen(full.manifest.rulebook)).toBe(true);
    expect(loadManifest(write(doc({ evidence: {} }))).manifest.evidence.profile).toBe('facts');
  });

  /** Expect `content` refused at `path`, naming the file, with `fragment` in the message. */
  function refusedAt(content: unknown, path: string, fragment: string): void {
    const file = write(content);
    const message = refusal(() => loadManifest(file));
    expect(message.startsWith(`MCPack: ${path} `)).toBe(true);
    expect(message).toContain(fragment);
    expect(message.endsWith(`(in the manifest file ${JSON.stringify(file)}).`)).toBe(true);
  }

  it.each([
    ['at the top', doc({ extra: 1 }), 'manifest', '"extra"'],
    ['in deployment', doc({ deployment: { id: 'p', generation: 1, name: 'x' } }), 'manifest.deployment', '"name"'],
    ['in evidence', doc({ evidence: { profile: 'facts', sink: 'file' } }), 'manifest.evidence', '"sink"'],
    ['in hooks (an unknown hook)', doc({ hooks: { responseHook: '1' } }), 'manifest.hooks', '"responseHook"'],
    ['in a tool entry', doc({ tools: [{ ...pins()[0], title: 'x' }, pins()[1]] }), 'manifest.tools[0]', '"title"'],
  ])('SL-6: an unknown key %s is refused with its path', (_label, content, path, key) => {
    refusedAt(content, path, `has the unknown key ${key}; it accepts`);
  });

  it.each([
    ['mcpackManifest', 'manifest'],
    ['deployment', 'manifest'],
    ['rulebook', 'manifest'],
    ['tools', 'manifest'],
  ])('SL-6: a missing %s is refused', (key, path) => {
    const content = doc();
    delete content[key];
    refusedAt(content, path, `is missing "${key}"`);
  });

  it('SL-6: a missing deployment ID or generation, or a tool entry missing a field, is refused with its path', () => {
    refusedAt(doc({ deployment: { generation: 1 } }), 'manifest.deployment', 'is missing "id"');
    refusedAt(doc({ deployment: { id: 'p' } }), 'manifest.deployment', 'is missing "generation"');
    const { description: _d, ...partial } = pins()[0]!;
    refusedAt(doc({ tools: [partial] }), 'manifest.tools[0]', 'is missing "description"');
  });

  it('SL-6: duplicate keys are refused at any depth, escaped spellings included, with the path of their object', () => {
    const text = JSON.stringify(doc());
    // At the top: the same key twice.
    refusedAt(text.replace('{"mcpackManifest":1,', '{"mcpackManifest":1,"mcpackManifest":1,'), 'manifest', 'has the key "mcpackManifest" twice');
    // Escaped: "id" is "id".
    refusedAt(
      text.replace('"deployment":{"id":"payments-prod",', '"deployment":{"id":"payments-prod","\\u0069d":"other",'),
      'manifest.deployment',
      'has the key "id" twice',
    );
    // Inside an array element, and inside a rulebook record whose key needs brackets.
    const entries = pins();
    const tools = `[${JSON.stringify(entries[0])},${JSON.stringify(entries[1]).replace('{"name":', '{"name":"x","name":')}]`;
    refusedAt(text.replace(JSON.stringify(entries), tools), 'manifest.tools[1]', 'has the key "name" twice');
    const rulebook = '{"version":1,"planApproverRole":"r","tools":{"refund-payment":{"needsPlan":false,"needsPlan":true}}}';
    refusedAt(text.replace('"rulebook":null', `"rulebook":${rulebook}`), 'manifest.rulebook.tools["refund-payment"]', 'twice');
  });

  it.each([
    ['__proto__', 'manifest', (text: string) => text.replace('{"mcpackManifest":1,', '{"__proto__":{},"mcpackManifest":1,')],
    ['constructor', 'manifest.hooks', (text: string) => text.replace('"hooks":{}', '"hooks":{"constructor":"1"}')],
    [
      'prototype',
      'manifest.rulebook.tools.a[0]',
      (text: string) => text.replace('"rulebook":null', '"rulebook":{"tools":{"a":[{"prototype":1}]}}'),
    ],
    ['an escaped __proto__', 'manifest.deployment', (text: string) => text.replace('"deployment":{', '"deployment":{"\\u005f_proto__":1,')],
  ])('SL-6: the name %s is refused anywhere, with its path', (key, path, edit) => {
    refusedAt(edit(JSON.stringify(doc())), path, `has the key "${key === 'an escaped __proto__' ? '__proto__' : key}", a name refused anywhere`);
  });

  it.each([
    ['empty', ''],
    ['with a space', 'payments prod'],
    ['65 characters', 'a'.repeat(65)],
    ['with a slash', 'payments/prod'],
    ['a number', 7],
  ])('SL-6: a bad deployment ID (%s) is refused', (_label, id) => {
    refusedAt(doc({ deployment: { id, generation: 1 } }), 'manifest.deployment.id', 'must be 1 to 64 letters, digits');
  });

  it('SL-6: the deployment ID accepts letters, digits, ".", "_" and "-" up to 64 characters', () => {
    expect(loadManifest(write(doc({ deployment: { id: `Pay.ments_prod-${'9'.repeat(49)}`, generation: 1 } }))).manifest.deployment.id).toHaveLength(64);
  });

  it.each([
    ['0', 0],
    ['-1', -1],
    ['1.5', 1.5],
    ['a string', '7'],
    ['above the safe integers', 2 ** 53],
  ])('SL-6: a generation of %s is refused', (_label, generation) => {
    refusedAt(doc({ deployment: { id: 'p', generation } }), 'manifest.deployment.generation', 'must be a positive integer');
  });

  it('SL-6: a file over 4 MiB is refused before it is parsed, naming the file', () => {
    const file = write(`{"pad":"${'x'.repeat(MANIFEST_MAX_BYTES)}"}`);
    expect(() => loadManifest(file)).toThrow(
      `MCPack: the manifest file ${JSON.stringify(file)} is larger than 4 MiB (4194304 bytes), the most a manifest may be.`,
    );
    // Exactly at the limit, the size is accepted (and the content refused for what it is).
    const atLimit = JSON.stringify(doc());
    const padded = write(atLimit + ' '.repeat(MANIFEST_MAX_BYTES - atLimit.length));
    expect(loadManifest(padded).manifest.deployment.id).toBe('payments-prod');
    // The bytes form refuses the same way.
    expect(() => parseManifest(new Uint8Array(MANIFEST_MAX_BYTES + 1), '"bytes"')).toThrow('larger than 4 MiB');
  });

  it.each([
    ['a format other than 1', doc({ mcpackManifest: 2 }), 'manifest.mcpackManifest', 'must be 1, but it is number 2'],
    ['an unknown evidence profile', doc({ evidence: { profile: 'full' } }), 'manifest.evidence.profile', 'must be "minimal", "facts" or "raw"'],
    ['an empty hook version', doc({ hooks: { roleMapping: '' } }), 'manifest.hooks.roleMapping', 'must be a version of 1 to 64'],
    ['a hook version over 64 characters', doc({ hooks: { riskEngine: 'v'.repeat(65) } }), 'manifest.hooks.riskEngine', 'printable ASCII'],
    ['a hook version outside ASCII', doc({ hooks: { callerStatus: 'v1é' } }), 'manifest.hooks.callerStatus', 'printable ASCII'],
    ['a numeric hook version', doc({ hooks: { identityResolver: 1 } }), 'manifest.hooks.identityResolver', 'but it is number 1'],
    ['a rulebook that is a string', doc({ rulebook: 'rules.json' }), 'manifest.rulebook', 'must be a rulebook object, or null'],
    ['a rulebook that is an array', doc({ rulebook: [] }), 'manifest.rulebook', 'but it is an array'],
    ['tools that are not an array', doc({ tools: {} }), 'manifest.tools', 'must be an array of tool entries'],
    ['a tool entry that is not an object', doc({ tools: ['list_invoices'] }), 'manifest.tools[0]', 'must be an object'],
    ['an empty tool name', doc({ tools: [{ ...pins()[0], name: '' }] }), 'manifest.tools[0].name', 'must be a tool name'],
    ['an upstream outside the ID rule', doc({ tools: [{ ...pins()[0], upstream: 'Payments' }] }), 'manifest.tools[0].upstream', '"wrap" (wrap mode)'],
    ['a base64url digest', doc({ tools: [{ ...pins()[0], inputSchema: `sha384:${'A'.repeat(64)}` }] }), 'manifest.tools[0].inputSchema', 'must be a sha384 digest'],
    ['a digest of another method', doc({ tools: [{ ...pins()[0], description: `sha256:${'0'.repeat(64)}` }] }), 'manifest.tools[0].description', 'must be a sha384 digest'],
    ['the same tool twice', doc({ tools: [pins()[0], pins()[1], pins()[0]] }), 'manifest.tools[2]', 'pins tool "list_invoices" from upstream "local" again (first at manifest.tools[0])'],
    ['a deployment that is not an object', doc({ deployment: 'payments-prod' }), 'manifest.deployment', 'must be an object'],
    ['a manifest that is an array', [doc()], 'manifest', 'must be an object, but it is an array'],
  ])('SL-6: %s is refused with its path', (_label, content, path, fragment) => {
    refusedAt(content, path, fragment);
  });

  it('SL-6: bytes that are not UTF-8 or not JSON, nesting past 64 levels, a directory and a missing file are refused, naming the file', () => {
    const bad = join(dir, 'latin1.json');
    writeFileSync(bad, Buffer.from([0x7b, 0x22, 0xe9, 0x22, 0x3a, 0x31, 0x7d]));
    expect(() => loadManifest(bad)).toThrow(`MCPack: the manifest file ${JSON.stringify(bad)} isn't valid UTF-8.`);
    const notJson = write('{"mcpackManifest":1,');
    expect(() => loadManifest(notJson)).toThrow(`MCPack: the manifest file ${JSON.stringify(notJson)} isn't valid JSON (`);
    const deep = write(`{"rulebook":${'['.repeat(70)}${']'.repeat(70)}}`);
    expect(() => loadManifest(deep)).toThrow(`MCPack: the manifest file ${JSON.stringify(deep)} nests objects and arrays deeper than 64 levels.`);
    const folder = join(dir, 'a-directory');
    mkdirSync(folder);
    expect(() => loadManifest(folder)).toThrow(`MCPack: the manifest file ${JSON.stringify(folder)} isn't a regular file.`);
    const missing = join(dir, 'missing.json');
    expect(() => loadManifest(missing)).toThrow(`MCPack: the manifest file ${JSON.stringify(missing)} can't be read (ENOENT).`);
  });

  it('a UTF-8 byte-order mark is accepted and changes nothing in the hash', () => {
    const plain = write(doc());
    const bom = join(dir, 'bom.json');
    writeFileSync(bom, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify(doc()))]));
    expect(loadManifest(bom).hash).toBe(loadManifest(plain).hash);
  });
});

// ─── config.manifest ───────────────────────────────────────────────────────────

describe('manifest: config.manifest', () => {
  const file = '/etc/mcpack/payments/manifest.json';
  const hash = sha384('x');

  it('is a config key in build, wrap and proxy mode, and an absolute file with a sha384 hex hash', () => {
    expect(BUILD_CONFIG_KEYS).toContain('manifest');
    expect(WRAP_CONFIG_KEYS).toContain('manifest');
    expect(PROXY_CONFIG_KEYS).toContain('manifest');
    expect(readManifestConfig(undefined)).toBeUndefined();
    const config = readManifestConfig({ file, hash });
    expect(config).toEqual({ file, hash });
    expect(Object.isFrozen(config)).toBe(true);
  });

  it.each([
    ['a string', file, 'MCPack: config.manifest must be an object { file, hash }, but it is the string'],
    ['an array', [file, hash], 'MCPack: config.manifest must be an object { file, hash }, but it is an array'],
    ['an unknown key', { file, hash, sha384: hash }, 'MCPack: config.manifest has the unknown key "sha384"; it accepts "file", "hash".'],
    ['no file', { hash }, 'MCPack: config.manifest.file must name the manifest file, but it is undefined.'],
    ['an empty file', { file: '', hash }, 'MCPack: config.manifest.file must name the manifest file, but it is the string "".'],
    ['a NUL in the file', { file: `${file}\u0000`, hash }, 'MCPack: config.manifest.file must name the manifest file'],
    ['a relative file', { file: 'manifest.json', hash }, 'MCPack: config.manifest.file must be an absolute path, but it is "manifest.json".'],
    ['no hash', { file }, "MCPack: config.manifest.hash must be the manifest's hash as mcpack manifest hash prints it"],
    ['a base64url hash', { file, hash: `sha384:${'A'.repeat(64)}` }, '(sha384: and 96 lowercase hex digits)'],
    ['an uppercase hash', { file, hash: hash.toUpperCase().replace('SHA384', 'sha384') }, '(sha384: and 96 lowercase hex digits)'],
  ])('refuses %s', (_label, value, message) => {
    expect(() => readManifestConfig(value)).toThrow(message);
  });
});

// ─── SL-2: the manifest hash ───────────────────────────────────────────────────

describe('manifest: the hash (SL-2)', () => {
  it('SL-2: the hash is sha384 and the lowercase hex of the canonical JSON; reformatting or reordering keys keeps it, any value change changes it', () => {
    const content = doc({ rulebook: RULEBOOK, hooks: { riskEngine: 'rules-1.4' } });
    const hash = loadManifest(write(content)).hash;
    expect(hash).toMatch(/^sha384:[0-9a-f]{96}$/);
    expect(hash).toBe(sha384(canonicalise(JSON.parse(JSON.stringify(content)))));
    // Compact, tab-indented, CRLF line ends: one hash.
    expect(loadManifest(write(JSON.stringify(content))).hash).toBe(hash);
    expect(loadManifest(write(JSON.stringify(content, null, '\t').replaceAll('\n', '\r\n'))).hash).toBe(hash);
    // Keys reversed at every level.
    const reverse = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(reverse);
      if (typeof value === 'object' && value !== null) {
        return Object.fromEntries(Object.entries(value).reverse().map(([k, v]) => [k, reverse(v)]));
      }
      return value;
    };
    expect(loadManifest(write(reverse(content))).hash).toBe(hash);
    // Any value change, the tool order included (the file is what was reviewed).
    const changed = [
      doc({ rulebook: RULEBOOK, hooks: { riskEngine: 'rules-1.5' } }),
      doc({ rulebook: RULEBOOK, hooks: { riskEngine: 'rules-1.4' }, deployment: { id: 'payments-prod', generation: 8 } }),
      doc({ rulebook: { ...RULEBOOK, planApproverRole: 'agent' }, hooks: { riskEngine: 'rules-1.4' } }),
      doc({ rulebook: RULEBOOK, hooks: { riskEngine: 'rules-1.4' }, tools: pins().reverse() }),
    ];
    const seen = new Set([hash]);
    for (const other of changed) {
      const h = loadManifest(write(other)).hash;
      expect(seen.has(h)).toBe(false);
      seen.add(h);
    }
  });

  it('SL-2: a manifest whose hash differs from config.manifest.hash stops startup; the right hash starts', async () => {
    const file = write(doc());
    const actual = loadManifest(file).hash;
    const pinned = sha384('the reviewed manifest');
    await expect(build({ manifest: { file, hash: pinned as ManifestConfig['hash'] } })).rejects.toThrow(
      new Error(`MCPack: the manifest's hash is ${actual} but config.manifest.hash is ${pinned}. If the change was reviewed, update config.manifest.hash.`),
    );
    // An edit after review: the pinned hash no longer matches.
    const config = sealed(doc());
    writeFileSync(config.file, JSON.stringify(doc({ deployment: { id: 'payments-prod', generation: 8 } })));
    await expect(build({ manifest: config })).rejects.toThrow(`but config.manifest.hash is ${config.hash}.`);
    // The reviewed bytes start.
    const server = await build({ manifest: sealed(doc()) });
    expect(typeof server.serveStdio).toBe('function');
  });

  it('config.rulebook beside config.manifest is refused before the file is read', () => {
    expect(() =>
      assemble({ roles: ROLES, keys, rulebook: RULEBOOK, manifest: { file: join(dir, 'never-read.json'), hash: sha384('x') as never } }, input()),
    ).toThrow(new Error(RULEBOOK_BESIDE_MANIFEST));
  });
});

// ─── SL-1: sealing ─────────────────────────────────────────────────────────────

describe('manifest: sealing in enforce mode (SL-1)', () => {
  it('SL-1: an inline rulebook is refused outside tests, and accepted with the test store', () => {
    expect(() => assemble({ roles: ROLES, keys, rulebook: RULEBOOK }, input(productionStore()))).toThrow(new Error(UNSEALED_RULEBOOK));
    expect(UNSEALED_RULEBOOK).toBe(
      'MCPack: config.rulebook is inline, but enforce mode needs a sealed rulebook: put it in the manifest and set ' +
        'config.manifest = { file, hash }. Run: mcpack manifest hash <file>.',
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const tested = assemble({ roles: ROLES, keys, rulebook: RULEBOOK }, input());
    cleanups.push(() => tested.handle.destroy());
    expect(tested.rulebook!.tools.refund_payment!.needsPlan).toBe(true);
    expect(tested.manifest).toBeUndefined();
    warn.mockRestore();
  });

  it('SL-1: the same rulebook in the manifest is accepted outside tests; the policy hash is the rulebook\'s alone', () => {
    const manifest = sealed(doc({ rulebook: RULEBOOK }));
    const assembled = assemble({ roles: ROLES, keys, manifest }, input(productionStore()));
    cleanups.push(() => assembled.handle.destroy());
    expect(assembled.manifest?.hash).toBe(manifest.hash);
    expect(assembled.manifest?.manifest.deployment).toEqual({ id: 'payments-prod', generation: 7 });
    expect(assembled.rulebook!.tools.refund_payment!.needsPlan).toBe(true);
    const inline = normaliseRulebook(RULEBOOK, { tools: TOOLS, roles: ROLES, mode: 'enforce', keys: true });
    expect(assembled.policyHash).toBe(policyHash(inline));
    // A manifest that differs only outside the rulebook keeps the policy hash (plans stay valid).
    const other = assemble(
      { roles: ROLES, keys, manifest: sealed(doc({ rulebook: RULEBOOK, deployment: { id: 'payments-prod', generation: 8 } })) },
      input(productionStore()),
    );
    cleanups.push(() => other.handle.destroy());
    expect(other.manifest!.hash).not.toBe(manifest.hash);
    expect(other.policyHash).toBe(assembled.policyHash);
  });

  it('SL-1: the manifest\'s rulebook is validated as Phase 18 validates it, naming manifest.rulebook', () => {
    const missing = { ...RULEBOOK, tools: { list_invoices: { needsPlan: false } } };
    expect(() => assemble({ roles: ROLES, keys, manifest: sealed(doc({ rulebook: missing })) }, input(productionStore()))).toThrow(
      'MCPack: manifest.rulebook.tools has no entry for "refund_payment".',
    );
  });

  it('SL-1 (risk engine): without a manifest it is refused outside tests; a manifest with rulebook null and hooks.riskEngine starts', () => {
    expect(() => assemble({ roles: ROLES, riskEngine: ENGINE }, input(productionStore()))).toThrow(new Error(UNSEALED_RISK_ENGINE));
    const tested = assemble({ roles: ROLES, riskEngine: ENGINE }, input());
    cleanups.push(() => tested.handle.destroy());
    const sealedEngine = assemble(
      { roles: ROLES, riskEngine: ENGINE, manifest: sealed(doc({ hooks: { riskEngine: 'rules-1.4' } })) },
      input(productionStore()),
    );
    cleanups.push(() => sealedEngine.handle.destroy());
    expect(sealedEngine.rulebook).toBeUndefined();
  });

  it('SL-4: a risk-engine-only deployment decides under the hash of null; a roles-only one has no policy hash', () => {
    const nullHash = `sha384:${createHash('sha384').update('null').digest('hex')}`;
    const engineOnly = assemble({ roles: ROLES, riskEngine: ENGINE }, input());
    cleanups.push(() => engineOnly.handle.destroy());
    expect(engineOnly.policyHash).toBe(nullHash);
    expect(engineOnly.policyHash).toMatch(/^sha384:[0-9a-f]{96}$/);
    const rolesOnly = assemble({ roles: ROLES }, input());
    cleanups.push(() => rolesOnly.handle.destroy());
    expect(rolesOnly.policyHash).toBeUndefined();
  });

  it('SL-1: through a public entry point without a journal, the journal requirement answers first (19-07)', async () => {
    await expect(build({ roles: ROLES, allowAll: undefined, keys, rulebook: RULEBOOK } as never)).rejects.toThrow(
      'MCPack: config.journal.dir is required in enforce mode when a rulebook or a risk engine is configured: quotas, holds and evidence are kept on disk.',
    );
    await expect(build({ roles: ROLES, allowAll: undefined, keys, manifest: sealed(doc({ rulebook: RULEBOOK })) } as never)).rejects.toThrow(
      'MCPack: config.journal.dir is required',
    );
  });
});

// ─── SL-3: the tool surface ────────────────────────────────────────────────────

/** The four drifts SL-3 names, each as a change to the pinned entries and the message it must give. */
function drifts(entries: ReturnType<typeof pins>, upstream: string) {
  const [first, second] = entries as [ReturnType<typeof pins>[number], ReturnType<typeof pins>[number]];
  const old = sha384('an older schema');
  const named = `tool ${JSON.stringify(second.name)} from upstream ${JSON.stringify(upstream)}`;
  return [
    {
      label: 'a missing tool',
      tools: [first],
      message: `MCPack: tool surface drift: ${named} isn't in the manifest. After review, add this manifest entry: ${JSON.stringify(second)}`,
    },
    {
      label: 'an extra tool',
      tools: [...entries, { ...first, name: 'void_invoice' }],
      message:
        `MCPack: tool surface drift: the manifest pins tool "void_invoice" from upstream ${JSON.stringify(upstream)}, which this deployment ` +
        `doesn't serve. After review, remove this manifest entry: ${JSON.stringify({ ...first, name: 'void_invoice' })}`,
    },
    {
      label: 'a changed input schema',
      tools: [first, { ...second, inputSchema: old }],
      message:
        `MCPack: tool surface drift: ${named} has an input schema digest ${second.inputSchema} but the manifest pins ${old}. ` +
        `After review, use this manifest entry: ${JSON.stringify(second)}`,
    },
    {
      label: 'a changed description',
      tools: [first, { ...second, description: old }],
      message:
        `MCPack: tool surface drift: ${named} has a description digest ${second.description} but the manifest pins ${old}. ` +
        `After review, use this manifest entry: ${JSON.stringify(second)}`,
    },
  ];
}

describe('manifest: the tool surface (SL-3)', () => {
  it.each(drifts(pins('local'), 'local').map((d) => [d.label, d] as const))(
    'SL-3 (build mode): %s refuses startup with the entry to paste',
    async (_label, drift) => {
      await expect(build({ manifest: sealed(doc({ tools: drift.tools })) })).rejects.toThrow(new Error(drift.message));
    },
  );

  it('SL-3 (build mode): the pins are config.tools under "local"; the digests are of the schema as declared and of the description\'s bytes', async () => {
    const [entry] = pins('local');
    expect(entry).toEqual({
      name: 'list_invoices',
      upstream: 'local',
      inputSchema: sha384(canonicalise(TOOLS[0]!.inputSchema)),
      description: sha384('List invoices'),
    });
    // Key order in a schema doesn't matter; a member left undefined is not part of the JSON form.
    const reordered = { ...TOOLS[0]!, inputSchema: { properties: TOOLS[0]!.inputSchema.properties, type: 'object' as const, title: undefined } };
    expect(manifestToolEntry(reordered, 'local')).toEqual(entry);
    // No description pins the hash of ""; no schema pins the hash of null.
    expect(manifestToolEntry({ name: 'bare' } as unknown as ToolDefinition, 'local')).toEqual({
      name: 'bare',
      upstream: 'local',
      inputSchema: sha384('null'),
      description: sha384(''),
    });
    expect(() => manifestToolEntry({ name: 'odd', inputSchema: { type: 'object', maximum: 10n } } as unknown as ToolDefinition, 'local')).toThrow(
      'MCPack: tool "odd" has an inputSchema that isn\'t JSON, so the manifest can\'t pin it.',
    );
    await build({ manifest: sealed(doc()) });
  });

  it('SL-3: several drifts are listed together, each with its entry; both digests changing name both', () => {
    const [first, second] = pins('local') as [ReturnType<typeof pins>[number], ReturnType<typeof pins>[number]];
    const old = sha384('old');
    const manifest = loadManifest(write(doc({ tools: [{ ...first, inputSchema: old, description: old }] }))).manifest;
    const message = refusal(() => checkToolSurface(manifest, TOOLS, 'local'));
    expect(message).toBe(
      'MCPack: tool surface drift in 2 entries:\n' +
        `  tool "list_invoices" from upstream "local" has an input schema digest ${first.inputSchema} but the manifest pins ${old}, ` +
        `and a description digest ${first.description} but the manifest pins ${old}. After review, use this manifest entry: ${JSON.stringify(first)}\n` +
        `  tool "refund_payment" from upstream "local" isn't in the manifest. After review, add this manifest entry: ${JSON.stringify(second)}`,
    );
  });

  it('SL-3: a tool pinned under another upstream is both missing and extra', () => {
    const [first, second] = pins('local') as [ReturnType<typeof pins>[number], ReturnType<typeof pins>[number]];
    const manifest = loadManifest(write(doc({ tools: [first, { ...second, upstream: 'wrap' }] }))).manifest;
    const message = refusal(() => checkToolSurface(manifest, TOOLS, 'local'));
    expect(message).toContain('tool surface drift in 2 entries');
    expect(message).toContain(`add this manifest entry: ${JSON.stringify(second)}`);
    expect(message).toContain(`remove this manifest entry: ${JSON.stringify({ ...second, upstream: 'wrap' })}`);
  });

  it('SL-3: the paste workflow: an empty tool list prints every entry; pasting them starts', async () => {
    const message = await build({ manifest: sealed(doc({ tools: [] })) }).then(
      () => '',
      (error: Error) => error.message,
    );
    const entries = [...message.matchAll(/add this manifest entry: (\{.*\})/g)].map((m) => JSON.parse(m[1]!) as unknown);
    expect(entries).toEqual(pins('local'));
    await build({ manifest: sealed(doc({ tools: entries })) });
  });

  it('SL-3: the input-schema digest is taken before MCPack adds plan_handle to an advertised schema', async () => {
    const assembled = assemble({ roles: ROLES, keys, manifest: sealed(doc({ rulebook: RULEBOOK })) }, input(productionStore()));
    cleanups.push(() => assembled.handle.destroy());
    const searched = await assembled.engine.searchTools({ tools: ['refund_payment'] }, { role: 'agent', owner: 'o' });
    expect(JSON.stringify(searched)).toContain('plan_handle');
    expect(assembled.manifest!.manifest.tools[1]!.inputSchema).toBe(sha384(canonicalise(TOOLS[1]!.inputSchema)));
    expect(assembled.toolSource).toEqual({ upstream: 'local' });
  });

  // Wrap mode: a low-level SDK server listing the same tools as build mode.
  function wrappedServer(): Server {
    const server = new Server({ name: 'payments-upstream', version: '1.0.0' }, { capabilities: { tools: {} } });
    const listed = TOOLS.map(({ handler: _h, ...definition }) => definition);
    server.setRequestHandler('tools/list', async () => ({ tools: listed as never }));
    server.setRequestHandler('tools/call', async () => ({ content: [{ type: 'text', text: 'ok' }] }));
    return server;
  }

  it.each(drifts(pins('wrap'), 'wrap').map((d) => [d.label, d] as const))(
    'SL-3 (wrap mode): %s refuses startup with the entry to paste, and releases the server',
    async (_label, drift) => {
      const server = wrappedServer();
      await expect(mcpack(server, { allowAll: true, manifest: sealed(doc({ tools: drift.tools })) })).rejects.toThrow(new Error(drift.message));
      // The refusal disconnected the server: it can be wrapped again.
      const again = await mcpack(server, { allowAll: true, manifest: sealed(doc({ tools: pins('wrap') })) });
      cleanups.push(() => again.handle.destroy());
    },
  );

  it('SL-3 (wrap mode): the wrapped server\'s startup list is pinned under "wrap", not "local"', async () => {
    await expect(mcpack(wrappedServer(), { allowAll: true, manifest: sealed(doc()) })).rejects.toThrow(
      'MCPack: tool surface drift in 4 entries:',
    );
  });

  // Proxy mode: the fixture upstream (test/support/proxy-upstream.mjs) and its tools as it declares them.
  const object = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object' as const, properties, required });
  const UPSTREAM_TOOLS: ToolDefinition[] = [
    { name: 'echo', description: 'Echo the request it received', inputSchema: object({ text: { type: 'string' } }) },
    { name: 'env_report', description: 'Report its own environment', inputSchema: object({}) },
    { name: 'die', description: 'Exit without answering', inputSchema: object({}) },
    {
      name: 'issue_refund',
      description: 'Refund an invoice',
      inputSchema: object({ invoice_id: { type: 'string' }, amount: { type: 'integer', minimum: 0 } }, ['invoice_id', 'amount']),
    },
    { name: 'note', description: 'Write a note', inputSchema: object({ text: { type: 'string' } }) },
  ];
  const upstream = { id: 'payments', transport: 'stdio' as const, command: process.execPath, args: [FIXTURE] };
  const proxyPins = () => pins('payments', UPSTREAM_TOOLS);

  it.each(
    drifts(proxyPins().slice(3, 5), 'payments').map((d) => {
      const rest = proxyPins().slice(0, 3);
      return [d.label, { ...d, tools: [...rest, ...d.tools] }] as const;
    }),
  )(
    'SL-3 (proxy mode): %s refuses startup with the entry to paste',
    async (_label, drift) => {
      await expect(createMCPackProxy({ allowAll: true, upstreams: [upstream], manifest: sealed(doc({ tools: drift.tools })) })).rejects.toThrow(
        new Error(drift.message),
      );
    },
    SPAWN_TIMEOUT,
  );

  it(
    'SL-3 (proxy mode): the upstream\'s startup list, pinned under its ID, starts',
    async () => {
      const proxy = await createMCPackProxy({ allowAll: true, upstreams: [upstream], manifest: sealed(doc({ tools: proxyPins() })) });
      await proxy.handle.destroy();
    },
    SPAWN_TIMEOUT,
  );
});

// ─── SL-5: code-hook versions ──────────────────────────────────────────────────

describe('manifest: code-hook versions (SL-5)', () => {
  const ISSUER = 'https://issuer.test.invalid';
  const identity = (person: unknown, extra: Record<string, unknown> = {}): IdentityConfig =>
    ({
      issuers: [
        { issuer: 'https://a.test.invalid', namespace: 'a', tenant: 'single', person: { claim: 'oid' } },
        { issuer: ISSUER, namespace: 'corp', tenant: { claim: 'tid' }, person },
      ],
      resources: { mcp: 'https://gate.test.invalid/mcp' },
      ...extra,
    }) as IdentityConfig;

  it.each([
    ['roleMapping', { roles: ROLES, roleMapping: () => 'agent' }, 'config.roleMapping'],
    ['callerStatus', { allowAll: true, callerStatus: async () => true }, 'config.callerStatus'],
    ['riskEngine', { allowAll: true, riskEngine: ENGINE }, 'config.riskEngine'],
    ['identityResolver', { roles: ROLES, identity: identity({ claim: 'oid' }, { resolver: async () => null }) }, 'config.identity.resolver'],
    ['personResolver', { roles: ROLES, identity: identity({ resolver: async () => 'p', version: '1' }) }, 'config.identity.issuers[1].person.resolver'],
  ])('SL-5: a code %s without a hooks version refuses startup; with one it starts', (hook, config, where) => {
    expect(() => assemble({ ...config, manifest: sealed(doc()) } as MCPackConfig, input())).toThrow(
      new Error(`MCPack: ${where} is code, so the manifest must name its version in hooks.${hook}.`),
    );
    const assembled = assemble({ ...config, manifest: sealed(doc({ hooks: { [hook]: '2026-12-01' } })) } as MCPackConfig, input());
    cleanups.push(() => assembled.handle.destroy());
    expect(assembled.manifest!.manifest.hooks).toEqual({ [hook]: '2026-12-01' });
  });

  it('SL-5: the format\'s example message, word for word', () => {
    expect(() => assemble({ roles: ROLES, roleMapping: () => 'agent', manifest: sealed(doc()) }, input())).toThrow(
      new Error('MCPack: config.roleMapping is code, so the manifest must name its version in hooks.roleMapping.'),
    );
  });

  it('SL-5: declarative role-mapping rules need no version; without a manifest no version is asked for', () => {
    const rules = assemble(
      { roles: ROLES, roleMapping: [{ when: { issuer: ISSUER }, role: 'agent' }], identity: identity({ claim: 'oid' }), manifest: sealed(doc()) },
      input(),
    );
    cleanups.push(() => rules.handle.destroy());
    const unsealed = assemble({ roles: ROLES, roleMapping: () => 'agent', callerStatus: async () => true }, input());
    cleanups.push(() => unsealed.handle.destroy());
    expect(unsealed.manifest).toBeUndefined();
  });
});

// ─── The assembly ──────────────────────────────────────────────────────────────

describe('manifest: what the assembly exposes', () => {
  it('the manifest, the role snapshot and the tool source', async () => {
    const manifest = sealed(doc());
    const assembled = assemble({ roles: ROLES, manifest }, input());
    cleanups.push(() => assembled.handle.destroy());
    expect(assembled.manifest?.file).toBe(manifest.file);
    expect(Object.keys(assembled.roles!)).toEqual(['agent', 'finance-lead']);
    expect(assembled.toolSource).toEqual({ upstream: 'local' });
    // Without keys, startup loads nothing and hands back the same assembly.
    expect(await startAssembled(assembled)).toBe(assembled);
  });

  it('proxy mode: the tool source is the upstream with its route', () => {
    const backend: ToolBackend = { call: async () => ({ content: [] }) };
    const assembled = assemble(
      { allowAll: true },
      {
        backend,
        toolDefinitions: UPSTREAM_TOOLS_FOR_SOURCE,
        serverInfo: { name: 'up', version: '1' },
        upstream: { id: 'payments', command: '/usr/bin/node', args: ['server.js'], env: ['TOKEN'], cwd: '/srv' },
      },
    );
    cleanups.push(() => assembled.handle.destroy());
    expect(assembled.toolSource).toEqual({
      upstream: 'payments',
      route: { command: '/usr/bin/node', args: ['server.js'], env: ['TOKEN'], cwd: '/srv' },
    });
    const bare = assemble(
      { allowAll: true },
      { backend, toolDefinitions: UPSTREAM_TOOLS_FOR_SOURCE, serverInfo: { name: 'up', version: '1' }, upstream: { id: 'payments', command: 'node' } },
    );
    cleanups.push(() => bare.handle.destroy());
    expect(bare.toolSource).toEqual({ upstream: 'payments', route: { command: 'node', args: [], env: [] } });
  });
});

const UPSTREAM_TOOLS_FOR_SOURCE: ToolDefinition[] = [{ name: 'echo', inputSchema: { type: 'object' } }];
