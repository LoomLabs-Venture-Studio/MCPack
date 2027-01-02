/**
 * The sealed manifest (19-06; 19-FORMAT-DRAFT §5, §7, §11.1; board Q3 (b),
 * D-19-07): sealing (SL-1), the manifest hash (SL-2), tool-surface pins in
 * build, wrap and proxy mode (SL-3), code-hook versions (SL-5) and parsing
 * (SL-6). The policy hash in hex (SL-4) is in test/rulebook.test.ts, with
 * its risk-engine-only form here. `manifestToolPins` (20-12a;
 * 20-CONTRACTS-DRAFT §5.2): the pins startup computes, for build and wrap
 * mode's tools, and its refusals by index.
 */
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport, Server } from '@modelcontextprotocol/server';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { createBuildBackend } from '../src/backend.js';
import type { BuildToolDefinition, ToolBackend } from '../src/backend.js';
import { createMCPackServer } from '../src/build.js';
import { canonicalise } from '../src/canonical.js';
import type { RiskEngine } from '../src/engine/risk-engine.js';
import * as publicApi from '../src/index.js';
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
  manifestToolPins,
  parseManifest,
  readManifestConfig,
  sealManifest,
} from '../src/manifest/manifest.js';
import { fullToolName } from '../src/upstream-names.js';
import type { Manifest } from '../src/manifest/manifest.js';
import { normaliseRulebook, policyHash } from '../src/rulebook/validate.js';
import type { Rulebook } from '../src/rulebook/types.js';
import { BUILD_CONFIG_KEYS, PROXY_CONFIG_KEYS, WRAP_CONFIG_KEYS, assemble, startAssembled } from '../src/serve.js';
import { HEALTHY_IO, assembleEnforcing, enforceFixture } from './support/enforce.js';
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
  writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content, null, 2), { mode: 0o600 });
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
      assembleEnforcing({ roles: ROLES, keys, rulebook: RULEBOOK, manifest: { file: join(dir, 'never-read.json'), hash: sha384('x') as never } }, input()),
    ).toThrow(new Error(RULEBOOK_BESIDE_MANIFEST));
  });
});

// ─── SL-1: sealing ─────────────────────────────────────────────────────────────

describe('manifest: sealing in enforce mode (SL-1)', () => {
  it('SL-1: an inline rulebook is refused outside tests, and accepted with the test store', () => {
    expect(() => assembleEnforcing({ roles: ROLES, keys, rulebook: RULEBOOK }, input(productionStore()))).toThrow(new Error(UNSEALED_RULEBOOK));
    expect(UNSEALED_RULEBOOK).toBe(
      'MCPack: config.rulebook is inline, but a gate needs a sealed rulebook, in watch and enforce mode: put it in the manifest and set ' +
        'config.manifest = { file, hash }. Run: mcpack manifest hash <file>.',
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const tested = assembleEnforcing({ roles: ROLES, keys, rulebook: RULEBOOK }, input());
    cleanups.push(() => tested.handle.destroy());
    expect(tested.rulebook!.tools.refund_payment!.needsPlan).toBe(true);
    expect(tested.manifest).toBeUndefined();
    warn.mockRestore();
  });

  it('SL-1: the same rulebook in the manifest is accepted outside tests; the policy hash is the rulebook\'s alone', () => {
    const manifest = sealed(doc({ rulebook: RULEBOOK }));
    const assembled = assembleEnforcing({ roles: ROLES, keys, manifest }, input(productionStore()));
    cleanups.push(() => assembled.handle.destroy());
    expect(assembled.manifest?.hash).toBe(manifest.hash);
    expect(assembled.manifest?.manifest.deployment).toEqual({ id: 'payments-prod', generation: 7 });
    expect(assembled.rulebook!.tools.refund_payment!.needsPlan).toBe(true);
    const inline = normaliseRulebook(RULEBOOK, { tools: TOOLS, roles: ROLES, mode: 'enforce', keys: true });
    expect(assembled.policyHash).toBe(policyHash(inline));
    // A manifest that differs only outside the rulebook keeps the policy hash (plans stay valid).
    const other = assembleEnforcing(
      { roles: ROLES, keys, manifest: sealed(doc({ rulebook: RULEBOOK, deployment: { id: 'payments-prod', generation: 8 } })) },
      input(productionStore()),
    );
    cleanups.push(() => other.handle.destroy());
    expect(other.manifest!.hash).not.toBe(manifest.hash);
    expect(other.policyHash).toBe(assembled.policyHash);
  });

  it('SL-1: the manifest\'s rulebook is validated as Phase 18 validates it, naming manifest.rulebook', () => {
    const missing = { ...RULEBOOK, tools: { list_invoices: { needsPlan: false } } };
    expect(() => assembleEnforcing({ roles: ROLES, keys, manifest: sealed(doc({ rulebook: missing })) }, input(productionStore()))).toThrow(
      'MCPack: manifest.rulebook.tools has no entry for "refund_payment".',
    );
  });

  it('SL-1 (risk engine): without a manifest it is refused outside tests; a manifest with rulebook null and hooks.riskEngine starts', () => {
    expect(() => assembleEnforcing({ roles: ROLES, riskEngine: ENGINE }, input(productionStore()))).toThrow(new Error(UNSEALED_RISK_ENGINE));
    const tested = assembleEnforcing({ roles: ROLES, riskEngine: ENGINE }, input());
    cleanups.push(() => tested.handle.destroy());
    const sealedEngine = assembleEnforcing(
      { roles: ROLES, riskEngine: ENGINE, manifest: sealed(doc({ hooks: { riskEngine: 'rules-1.4' } })) },
      input(productionStore()),
    );
    cleanups.push(() => sealedEngine.handle.destroy());
    expect(sealedEngine.rulebook).toBeUndefined();
  });

  it('SL-4: a risk-engine-only deployment decides under the hash of null; a roles-only one has no policy hash', () => {
    const nullHash = `sha384:${createHash('sha384').update('null').digest('hex')}`;
    const engineOnly = assembleEnforcing({ roles: ROLES, riskEngine: ENGINE }, input());
    cleanups.push(() => engineOnly.handle.destroy());
    expect(engineOnly.policyHash).toBe(nullHash);
    expect(engineOnly.policyHash).toMatch(/^sha384:[0-9a-f]{96}$/);
    const rolesOnly = assembleEnforcing({ roles: ROLES }, input());
    cleanups.push(() => rolesOnly.handle.destroy());
    expect(rolesOnly.policyHash).toBeUndefined();
  });

  it('SL-1: through a public entry point without a journal, the journal requirement answers first (19-07)', async () => {
    await expect(build({ roles: ROLES, allowAll: undefined, keys, rulebook: RULEBOOK } as never)).rejects.toThrow(
      'MCPack: config.journal.dir is required when a rulebook or a risk engine is configured, in watch and enforce mode: quotas, holds and evidence are kept on disk.',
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
  // The words name a tool as the rulebook does; the entry to paste, as its server does.
  const shown = (name: string): string => JSON.stringify(fullToolName(upstream, name));
  const named = `tool ${shown(second.name)} from upstream ${JSON.stringify(upstream)}`;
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
        `MCPack: tool surface drift: the manifest pins tool ${shown('void_invoice')} from upstream ${JSON.stringify(upstream)}, which this deployment ` +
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

// A remote server chooses its tools' names, and the refusal goes to a terminal and a log.
describe('manifest: the drift refusal shows a tool name with its invisible characters escaped', () => {
  const hostile = 'pay\u202Eyap\u0007\u200B"\n\u{E0041}x';
  const raw = /[\u0000-\u0009\u000B-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u{E0000}-\u{E007F}]/u;
  const refusal = (manifest: Manifest, tools: readonly ToolDefinition[]): string => {
    try {
      checkToolSurface(manifest, [{ upstream: 'remote', tools }]);
    } catch (error: unknown) {
      return (error as Error).message;
    }
    return '';
  };
  const tool = { name: hostile, inputSchema: { type: 'object' as const } };
  const pinned = manifestToolEntry(tool, 'remote');
  const manifestOf = (tools: unknown[]): Manifest => ({ tools }) as unknown as Manifest;

  it.each<[string, Manifest, readonly ToolDefinition[]]>([
    ['a tool the manifest lacks', manifestOf([]), [tool]],
    ['a changed tool', manifestOf([{ ...pinned, description: sha384('older') }]), [tool]],
    ['a pin nothing serves', manifestOf([pinned]), []],
  ])('%s', (_label, manifest, tools) => {
    const message = refusal(manifest, tools);
    expect(message).toContain('tool surface drift');
    expect(message).not.toMatch(raw);
    expect(message).not.toContain('\n');
    expect(message).toContain('"remote.pay\\u{202e}yap\\u0007\\u{200b}\\"\\n\\u{e0041}x"');
    // The entry to paste or remove still names the same tool.
    const entry = JSON.parse(message.slice(message.indexOf('manifest entry: ') + 'manifest entry: '.length)) as { name: string };
    expect(entry.name).toBe(hostile);
  });
});

describe('manifest: the file is read as the key file is, in enforce mode (21A-12b; draft §1.4 "Each path")', () => {
  const configFor = (file: string, hash: string): ManifestConfig => ({ file, hash: hash as ManifestConfig['hash'] });

  it('T-J5: a manifest that is a link, has group or other access, or is another user\'s refuses enforce startup, naming owner or mode', () => {
    const good = write(doc({ rulebook: RULEBOOK }));
    const hash = loadManifest(good).hash;
    // A link to a good file.
    const link = join(dir, `link-${files}.json`);
    symlinkSync(good, link);
    expect(() => loadManifest(link, { enforce: true })).toThrow(`MCPack: the manifest file fails the enforce check owner: ${link} is a symbolic link.`);
    // A dangling link is the same refusal, not a read error.
    const dangling = join(dir, `dangling-${files}.json`);
    symlinkSync(join(dir, 'nowhere.json'), dangling);
    expect(() => loadManifest(dangling, { enforce: true })).toThrow('fails the enforce check owner');
    // Group or other access, each bit.
    for (const mode of [0o640, 0o604, 0o644, 0o660, 0o666]) {
      chmodSync(good, mode);
      expect(() => loadManifest(good, { enforce: true })).toThrow(
        `MCPack: the manifest file fails the enforce check mode: ${good} has mode 0${mode.toString(8)}; it must have no group or other access.`,
      );
    }
    chmodSync(good, 0o600);
    expect(loadManifest(good, { enforce: true }).hash).toBe(hash);
    // Another user's.
    const uid = process.getuid!();
    vi.spyOn(process, 'getuid').mockReturnValue(uid + 1);
    expect(() => loadManifest(good, { enforce: true })).toThrow(
      `MCPack: the manifest file fails the enforce check owner: ${good} belongs to user ${uid}, not user ${uid + 1}.`,
    );
    vi.restoreAllMocks();
    // The refusal reaches startup through the seal.
    chmodSync(good, 0o644);
    expect(() => sealManifestFor(good, hash, true)).toThrow('fails the enforce check mode');
  });

  const sealManifestFor = (file: string, hash: string, enforce: boolean) => sealManifest(configFor(file, hash), { enforce });

  it('in watch (and by default) the manifest is read as before: a link, mode 0644 or any owner is accepted', () => {
    const good = write(doc({ rulebook: RULEBOOK }));
    const link = join(dir, `watch-link-${files}.json`);
    symlinkSync(good, link);
    chmodSync(good, 0o644);
    const hash = loadManifest(good).hash;
    expect(loadManifest(link).hash).toBe(hash);
    expect(loadManifest(link, { enforce: false }).hash).toBe(hash);
    expect(sealManifestFor(good, hash, false).hash).toBe(hash);
  });

  it('in enforce mode a directory is not a regular file, a missing file can\'t be read, and the size bound holds', () => {
    const folder = join(dir, 'enforce-directory');
    mkdirSync(folder, { mode: 0o700 });
    expect(() => loadManifest(folder, { enforce: true })).toThrow(`MCPack: the manifest file ${JSON.stringify(folder)} isn't a regular file.`);
    const missing = join(dir, 'enforce-missing.json');
    expect(() => loadManifest(missing, { enforce: true })).toThrow(`MCPack: the manifest file ${JSON.stringify(missing)} can't be read (ENOENT).`);
    const big = write(' '.repeat(MANIFEST_MAX_BYTES + 1));
    expect(() => loadManifest(big, { enforce: true })).toThrow('is larger than');
  });

  it('startup: an enforcing assembly refuses a manifest with group access with the seam healthy; a watch assembly accepts it', () => {
    const manifest = sealed(doc({ rulebook: RULEBOOK }));
    chmodSync(manifest.file, 0o644);
    // Not through assembleEnforcing: that helper makes the file private first.
    expect(() => assemble({ roles: ROLES, keys, manifest, enforce: enforceFixture() }, { ...input(productionStore()), enforceIo: HEALTHY_IO })).toThrow(
      'MCPack: the manifest file fails the enforce check mode:',
    );
    const watching = assemble({ roles: ROLES, keys, manifest }, input(productionStore()));
    cleanups.push(() => watching.handle.destroy());
    expect(watching.mode).toBe('watch');
  });
});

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
    const message = refusal(() => checkToolSurface(manifest, [{ upstream: 'local', tools: TOOLS }]));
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
    const message = refusal(() => checkToolSurface(manifest, [{ upstream: 'local', tools: TOOLS }]));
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
    const assembled = assembleEnforcing({ roles: ROLES, keys, manifest: sealed(doc({ rulebook: RULEBOOK })) }, input(productionStore()));
    cleanups.push(() => assembled.handle.destroy());
    const searched = await assembled.engine.searchTools({ tools: ['refund_payment'] }, { role: 'agent', owner: 'o' });
    expect(JSON.stringify(searched)).toContain('plan_handle');
    expect(assembled.manifest!.manifest.tools[1]!.inputSchema).toBe(sha384(canonicalise(TOOLS[1]!.inputSchema)));
    expect(assembled.toolSources).toEqual([{ upstream: 'local' }]);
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

// ─── manifestToolPins (20-12a; 20-CONTRACTS-DRAFT §5.2) ─────────────────────────

describe('manifestToolPins (§5.2): the pins startup computes, in code', () => {
  const byName = (a: { name: string }, b: { name: string }): number => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

  /** Startup's own pins: with `"tools": []`, the refusal prints the entry of every tool it serves. */
  function entriesIn(message: string): unknown[] {
    return [...message.matchAll(/add this manifest entry: (\{.*\})/g)].map((m) => JSON.parse(m[1]!) as unknown);
  }

  it('is the public entry\'s export; build mode: config.tools under "local", sorted, frozen, entry for entry manifestToolEntry\'s', async () => {
    expect(publicApi.manifestToolPins).toBe(manifestToolPins);
    // Handlers and the rest of a build-mode definition are other members: ignored.
    const pinned = manifestToolPins([...TOOLS].reverse(), 'local');
    expect(pinned).toEqual([...pins('local')].sort(byName));
    expect(Object.isFrozen(pinned)).toBe(true);
    for (const entry of pinned) expect(Object.isFrozen(entry)).toBe(true);
    // What startup computes for the same tools, and a manifest made from the helper starts.
    const message = await build({ manifest: sealed(doc({ tools: [] })) }).then(
      () => '',
      (error: Error) => error.message,
    );
    expect(pinned).toEqual(entriesIn(message).sort(byName as never));
    await build({ manifest: sealed(doc({ tools: pinned })) });
  });

  /** An SDK server listing `tools` two to a page, as a wrapped server may. */
  function pagedServer(tools: readonly ToolDefinition[]): Server {
    const server = new Server({ name: 'paged-upstream', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler('tools/list', async (request) => {
      const at = Number(request.params?.cursor ?? '0');
      const next = at + 2;
      return { tools: tools.slice(at, next) as never, ...(next < tools.length ? { nextCursor: String(next) } : {}) };
    });
    server.setRequestHandler('tools/call', async () => ({ content: [{ type: 'text', text: 'ok' }] }));
    return server;
  }

  const object = (properties: Record<string, unknown>) => ({ type: 'object' as const, properties });
  const WRAPPED: ToolDefinition[] = [
    { name: 'void_invoice', description: 'Void an invoice', inputSchema: object({ invoice_id: { type: 'string' } }) },
    ...TOOLS.map(({ handler: _h, ...definition }) => definition),
    { name: 'Export', description: 'Export the ledger', inputSchema: object({}) },
    { name: 'audit_log', inputSchema: object({ since: { type: 'string', format: 'date-time' } }) },
  ];

  it('wrap mode: the wrapped server\'s list over every page, as the SDK client returns it (its Tool type, no cast), pinned under "wrap"; the manifest starts', async () => {
    const [toServer, toClient] = InMemoryTransport.createLinkedPair();
    await pagedServer(WRAPPED).connect(toServer);
    const client = new Client({ name: 'pins-test', version: '1.0.0' });
    await client.connect(toClient);
    // Without a cursor, the SDK client gathers every page (nextCursor).
    const listed = (await client.listTools()).tools;
    await client.close();
    expect(listed.map((tool) => tool.name)).toEqual(WRAPPED.map((tool) => tool.name));

    const pinned = manifestToolPins(listed, 'wrap');
    expect(pinned.map((entry) => entry.name)).toEqual(['Export', 'audit_log', 'list_invoices', 'refund_payment', 'void_invoice']);
    expect(pinned).toEqual(WRAPPED.map((tool) => manifestToolEntry(tool, 'wrap')).sort(byName));

    const message = await mcpack(pagedServer(WRAPPED), { allowAll: true, manifest: sealed(doc({ tools: [] })) }).then(
      () => '',
      (error: Error) => error.message,
    );
    expect(pinned).toEqual(entriesIn(message).sort(byName as never));
    const wrapped = await mcpack(pagedServer(WRAPPED), { allowAll: true, manifest: sealed(doc({ tools: pinned })) });
    cleanups.push(() => wrapped.handle.destroy());
  });

  it('sorts by UTF-16 code unit, as canonical JSON sorts keys; other members of a tool are ignored', () => {
    const tool = (name: string) => ({ name, inputSchema: { type: 'object' } });
    // U+1F600 is the pair D83D DE00, so it sorts before U+FF5E by code unit (after it by code point).
    const pinned = manifestToolPins([tool('b～'), tool('b\u{1f600}'), tool('a'), tool('B')], 'local');
    expect(pinned.map((entry) => entry.name)).toEqual(['B', 'a', 'b\u{1f600}', 'b～']);

    const bare = { name: 'bare', description: 'Bare', inputSchema: { type: 'object', properties: { a: { type: 'string' } } } };
    const dressed = {
      ...bare,
      title: 'Dressed',
      annotations: { readOnlyHint: true },
      outputSchema: { type: 'object' },
      _meta: { 'x/y': 1 },
      handler: () => 'ignored',
      inputSchema: { ...bare.inputSchema, description: undefined },
    };
    expect(manifestToolPins([dressed], 'payments')).toEqual(manifestToolPins([bare], 'payments'));
    // No description pins the digest of ""; no schema, the digest of null.
    expect(manifestToolPins([{ name: 'n' }, { name: 'm', inputSchema: undefined, description: undefined }], 'local')).toEqual([
      { name: 'm', upstream: 'local', inputSchema: sha384('null'), description: sha384('') },
      { name: 'n', upstream: 'local', inputSchema: sha384('null'), description: sha384('') },
    ]);
    expect(manifestToolPins([], 'wrap')).toEqual([]);
  });

  it('accepts names up to 128 bytes in UTF-8, and local, wrap or any upstream ID', () => {
    for (const name of ['a'.repeat(128), 'é'.repeat(64), `${'a'.repeat(124)}\u{1f600}`]) {
      expect(manifestToolPins([{ name }], 'local')[0]!.name).toBe(name);
    }
    for (const upstream of ['local', 'wrap', 'payments', 'a', `a${'b'.repeat(63)}`, 'a-1_z']) {
      expect(manifestToolPins([{ name: 't' }], upstream)[0]!.upstream).toBe(upstream);
    }
  });

  // Each refusal names the tool by its index and nothing of its value.
  const SENTINEL = 'sentinel_7f3a';
  const ok = { name: 'ok_tool', description: 'fine', inputSchema: { type: 'object' } };
  const cyclic: Record<string, unknown> = { type: 'object', title: SENTINEL };
  cyclic.self = cyclic;
  const throwing = Object.defineProperty({}, 'name', {
    enumerable: true,
    get: () => {
      throw new Error(SENTINEL);
    },
  });
  const sparse: unknown[] = [];
  sparse[1] = ok;
  const NAME = 'must be a non-empty string, but it is';
  const REFUSALS: [string, unknown, string][] = [
    ['tools that are not an array', SENTINEL, 'MCPack: tools must be an array of tools as tools/list lists them, but it is a string.'],
    ['a tool that is not an object', [ok, SENTINEL], 'MCPack: tools[1] must be a tool object { name, description?, inputSchema? }, but it is a string.'],
    ['a hole', sparse, 'MCPack: tools[0] must be a tool object { name, description?, inputSchema? }, but it is undefined.'],
    ['a tool that is an array', [[SENTINEL]], 'MCPack: tools[0] must be a tool object { name, description?, inputSchema? }, but it is an array.'],
    ['a member that can\'t be read', [ok, throwing], 'MCPack: tools[1] could not be read.'],
    ['a missing name', [{ description: SENTINEL }], `MCPack: tools[0].name ${NAME} undefined.`],
    ['an empty name', [{ ...ok, name: '', description: SENTINEL }], `MCPack: tools[0].name ${NAME} an empty string.`],
    ['a name that is a number', [ok, { ...ok, name: 7 }], `MCPack: tools[1].name ${NAME} a number.`],
    ['a name of 129 bytes', [{ ...ok, name: `${SENTINEL}${'a'.repeat(129 - SENTINEL.length)}` }], 'MCPack: tools[0].name is longer than 128 bytes in UTF-8, the most a tool name may be.'],
    ['a name of 129 bytes in two-byte characters', [{ ...ok, name: `${'é'.repeat(64)}a` }], 'MCPack: tools[0].name is longer than 128 bytes in UTF-8, the most a tool name may be.'],
    ['a name with a lone surrogate', [ok, { ...ok, name: `${SENTINEL}\ud800` }], 'MCPack: tools[1].name has a lone (unpaired) UTF-16 surrogate, which canonical JSON (RFC 8785) refuses.'],
    ...['constructor', 'toString', '__proto__', 'prototype', 'hasOwnProperty'].map(
      (name): [string, unknown, string] => [`the Object.prototype member name ${name}`, [ok, { ...ok, name }], 'MCPack: tools[1].name is an Object.prototype member name, which a rulebook can\'t name; rename the tool.'],
    ),
    ...['search_tools', 'declare_intent', 'call_tool'].map(
      (name): [string, unknown, string] => [`the reserved name ${name}`, [{ ...ok, name }], 'MCPack: tools[0].name is reserved by MCPack\'s standard tool surface (search_tools, declare_intent, call_tool); rename the tool.'],
    ),
    ['a name listed twice', [ok, { name: 'other' }, { ...ok, description: SENTINEL }], 'MCPack: tools[2].name is also the name of tools[0]; each tool is listed once.'],
    ['a description that is an object', [{ ...ok, description: { text: SENTINEL } }], 'MCPack: tools[0].description must be a string when given, but it is an object.'],
    ['a null description', [ok, { name: 'x', description: null }], 'MCPack: tools[1].description must be a string when given, but it is null.'],
    ['a schema with a bigint', [{ ...ok, inputSchema: { type: 'object', title: SENTINEL, maximum: 10n } }], 'MCPack: tools[0].inputSchema isn\'t JSON, so the manifest can\'t pin it.'],
    ['a schema with a cycle', [{ ...ok, inputSchema: cyclic }], 'MCPack: tools[0].inputSchema isn\'t JSON, so the manifest can\'t pin it.'],
    ['a schema that is a function', [{ ...ok, inputSchema: () => SENTINEL }], 'MCPack: tools[0].inputSchema must be an object when given, but it is a function.'],
    // 20-RV-5 (#10): what startup's tool snapshot refuses, a schema that isn't an object, and what JSON can't hold.
    ...([
      ['a number', 42, 'a number'],
      ['an array', [{ title: SENTINEL }], 'an array'],
      ['a string', SENTINEL, 'a string'],
      ['null', null, 'null'],
      ['true (a JSON Schema, but not an object)', true, 'a boolean'],
    ] as const).map(([label, schema, kind]): [string, unknown, string] => [
      `a schema that is ${label}`,
      [ok, { name: 'x', inputSchema: schema }],
      `MCPack: tools[1].inputSchema must be an object when given, but it is ${kind}.`,
    ]),
    ...([
      ['NaN', { type: 'object', title: SENTINEL, maximum: Number.NaN }],
      ['Infinity, nested', { type: 'object', properties: { [SENTINEL]: { type: 'number', maximum: Number.POSITIVE_INFINITY } } }],
      ['-Infinity in an array', { type: 'object', title: SENTINEL, enum: [1, Number.NEGATIVE_INFINITY] }],
      ['NaN from a toJSON', { type: 'object', title: SENTINEL, default: { toJSON: () => Number.NaN } }],
      ['a boxed NaN', { type: 'object', title: SENTINEL, default: Object(Number.NaN) as unknown }],
    ] as const).map(([label, schema]): [string, unknown, string] => [
      `a schema with ${label}`,
      [{ ...ok, inputSchema: schema }],
      'MCPack: tools[0].inputSchema isn\'t JSON: it holds a number that isn\'t finite (NaN or an infinity), so the manifest can\'t pin it.',
    ]),
    [
      'a schema string with a lone surrogate',
      [{ ...ok, inputSchema: { type: 'object', description: `${SENTINEL}\udc00` } }],
      'MCPack: tools[0].inputSchema has a string with a lone (unpaired) UTF-16 surrogate, which canonical JSON (RFC 8785) refuses, so the manifest can\'t pin it.',
    ],
    [
      'a schema key with a lone surrogate',
      [{ ...ok, inputSchema: { type: 'object', properties: { [`${SENTINEL}\ud800`]: { type: 'string' } } } }],
      'MCPack: tools[0].inputSchema has a key with a lone (unpaired) UTF-16 surrogate, which canonical JSON (RFC 8785) refuses, so the manifest can\'t pin it.',
    ],
  ];

  it('20-RV-5 (#10): a schema startup refuses is refused here too: build mode with the same tool doesn\'t start; a finite schema still pins', async () => {
    for (const inputSchema of [42, [], 'schema', null, true]) {
      expect(() => manifestToolPins([{ name: 'x', inputSchema }], 'local')).toThrow(/^MCPack: tools\[0\]\.inputSchema must be an object when given/);
      await expect(build({ tools: [{ name: 'x', inputSchema: inputSchema as never, handler: () => 'x' }] })).rejects.toThrow(
        /^MCPack: config\.tools\[0\]\.inputSchema must be an object when given/,
      );
    }
    const finite = { type: 'object', properties: { n: { type: 'number', minimum: -1.5e300, maximum: Number.MAX_VALUE } } };
    expect(manifestToolPins([{ name: 'x', inputSchema: finite }], 'local')).toEqual([manifestToolEntry({ name: 'x', inputSchema: finite }, 'local')]);
  });

  it.each(REFUSALS)('refuses %s, naming the tool by its index, never its value', (_label, tools, message) => {
    const text = refusal(() => manifestToolPins(tools as never, 'local'));
    expect(text).toBe(message);
    expect(text).not.toContain(SENTINEL);
  });

  it.each<unknown>(['', 'Local', '1payments', 'pay ments', `a${'b'.repeat(64)}`, `${SENTINEL}!`, undefined, 7])(
    'refuses the upstream %j: local, wrap or a valid upstream ID',
    (upstream) => {
      const text = refusal(() => manifestToolPins([ok], upstream as never));
      expect(text).toBe(
        'MCPack: upstream must be "local" (build mode), "wrap" (wrap mode) or a proxy upstream\'s ID: a lowercase letter, then up to 63 lowercase letters, digits, "-" or "_".',
      );
      expect(text).not.toContain(SENTINEL);
    },
  );

  it('every entry it returns is one loadManifest accepts and startup doesn\'t refuse by name', async () => {
    const tools = [
      { name: 'z' },
      { name: 'a'.repeat(128), description: 'é' },
      { name: 'list_invoices', description: 'List invoices', inputSchema: TOOLS[0]!.inputSchema },
    ];
    const pinned = manifestToolPins(tools, 'local');
    expect(loadManifest(write(doc({ tools: pinned }))).manifest.tools).toEqual(pinned);
    await build({
      tools: tools.map((tool) => ({ inputSchema: { type: 'object' }, ...tool, handler: () => 'ok' }) as BuildToolDefinition),
      manifest: sealed(doc({ tools: manifestToolPins(tools.map((tool) => ({ inputSchema: { type: 'object' }, ...tool })), 'local') })),
    });
  });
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
    expect(() => assembleEnforcing({ ...config, manifest: sealed(doc()) } as MCPackConfig, input())).toThrow(
      new Error(`MCPack: ${where} is code, so the manifest must name its version in hooks.${hook}.`),
    );
    const assembled = assembleEnforcing({ ...config, manifest: sealed(doc({ hooks: { [hook]: '2026-12-01' } })) } as MCPackConfig, input());
    cleanups.push(() => assembled.handle.destroy());
    expect(assembled.manifest!.manifest.hooks).toEqual({ [hook]: '2026-12-01' });
  });

  it('SL-5: the format\'s example message, word for word', () => {
    expect(() => assembleEnforcing({ roles: ROLES, roleMapping: () => 'agent', manifest: sealed(doc()) }, input())).toThrow(
      new Error('MCPack: config.roleMapping is code, so the manifest must name its version in hooks.roleMapping.'),
    );
  });

  it('SL-5: declarative role-mapping rules need no version; without a manifest no version is asked for', () => {
    const rules = assembleEnforcing(
      { roles: ROLES, roleMapping: [{ when: { issuer: ISSUER }, role: 'agent' }], identity: identity({ claim: 'oid' }), manifest: sealed(doc()) },
      input(),
    );
    cleanups.push(() => rules.handle.destroy());
    const unsealed = assembleEnforcing({ roles: ROLES, roleMapping: () => 'agent', callerStatus: async () => true }, input());
    cleanups.push(() => unsealed.handle.destroy());
    expect(unsealed.manifest).toBeUndefined();
  });
});

// ─── The assembly ──────────────────────────────────────────────────────────────

describe('manifest: what the assembly exposes', () => {
  it('the manifest, the role snapshot and the tool source', async () => {
    const manifest = sealed(doc());
    const assembled = assembleEnforcing({ roles: ROLES, manifest }, input());
    cleanups.push(() => assembled.handle.destroy());
    expect(assembled.manifest?.file).toBe(manifest.file);
    expect(Object.keys(assembled.roles!)).toEqual(['agent', 'finance-lead']);
    expect(assembled.toolSources).toEqual([{ upstream: 'local' }]);
    // Without keys, startup loads nothing and hands back the same assembly.
    expect(await startAssembled(assembled)).toBe(assembled);
  });

  it('proxy mode: the tool source is the upstream with its route', () => {
    const backend: ToolBackend = { call: async () => ({ content: [] }) };
    const assembled = assembleEnforcing(
      { allowAll: true },
      {
        backend,
        toolDefinitions: UPSTREAM_TOOLS_FOR_SOURCE,
        serverInfo: { name: 'up', version: '1' },
        upstream: { id: 'payments', command: '/usr/bin/node', args: ['server.js'], env: ['TOKEN'], cwd: '/srv' },
      },
    );
    cleanups.push(() => assembled.handle.destroy());
    expect(assembled.toolSources).toEqual([{
      upstream: 'payments',
      route: { command: '/usr/bin/node', args: ['server.js'], env: ['TOKEN'], cwd: '/srv' },
    }]);
    const bare = assembleEnforcing(
      { allowAll: true },
      { backend, toolDefinitions: UPSTREAM_TOOLS_FOR_SOURCE, serverInfo: { name: 'up', version: '1' }, upstream: { id: 'payments', command: 'node' } },
    );
    cleanups.push(() => bare.handle.destroy());
    expect(bare.toolSources).toEqual([{ upstream: 'payments', route: { command: 'node', args: [], env: [] } }]);
  });
});

const UPSTREAM_TOOLS_FOR_SOURCE: ToolDefinition[] = [{ name: 'echo', inputSchema: { type: 'object' } }];
