/**
 * The configuration fingerprint (19-06 Task 2; ADR-001 §4.7 item 10, red
 * team RT-12; carry C3): FP-1 (each input that decides changes it) and FP-2
 * (every key purpose's IDs and check values, never key bytes).
 */
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { createBuildBackend } from '../src/backend.js';
import type { BuildToolDefinition } from '../src/backend.js';
import { canonicalise } from '../src/canonical.js';
import { keyedDigest } from '../src/crypto/digest.js';
import type { RiskEngine } from '../src/engine/risk-engine.js';
import { configKeyProvider } from '../src/keys/config-provider.js';
import { keyCheckValue, loadDeploymentKeys } from '../src/keys/provider.js';
import type { DeploymentKeys, DeploymentKeysConfig, KeyPurpose, LoadedKeyRing } from '../src/keys/provider.js';
import { FINGERPRINT_KEY_PURPOSES, SECRET_FILE_LABEL, configFingerprint, fingerprintInput } from '../src/manifest/fingerprint.js';
import type { EvidenceFingerprint, FingerprintOptions, FingerprintSource, SecretFileInput, ServerValues } from '../src/manifest/fingerprint.js';
import { loadManifest, manifestToolEntry } from '../src/manifest/manifest.js';
import type { Rulebook } from '../src/rulebook/types.js';
import { assemble, startAssembled } from '../src/serve.js';
import { HEALTHY_IO, enforceFixture } from './support/enforce.js';
import type { Assembled } from '../src/serve.js';
import { createTestMemoryStateStore } from '../src/state/test-only.js';
import type { MCPackConfig } from '../src/types.js';
import { inMemory } from './support/memory-keys.js';

/** Over 1.2 s on a developer machine: room for a runner five times slower than that. */
const SLOW_TEST_TIMEOUT = 30_000;

// ─── Fixtures ──────────────────────────────────────────────────────────────────

const dir = mkdtempSync(join(tmpdir(), 'mcpack-fingerprint-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});
const cleanups: Array<() => unknown> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

const TOOLS: BuildToolDefinition[] = [
  { name: 'list_invoices', description: 'List invoices', inputSchema: { type: 'object', properties: {} }, handler: () => 'ok' },
  {
    name: 'refund_payment',
    description: 'Refund a payment',
    inputSchema: {
      type: 'object',
      properties: { invoice_id: { type: 'string', maxLength: 64 }, amount: { type: 'integer', minimum: 0 } },
      required: ['invoice_id', 'amount'],
    },
    handler: () => 'ok',
  },
];

const ROLES = { agent: { tools: '*' as const }, 'finance-lead': { tools: '*' as const }, auditor: { tools: ['list_invoices'] } };
const ISSUER = 'https://issuer.test.invalid';
const IDENTITY = {
  issuers: [
    { issuer: ISSUER, namespace: 'corp', tenant: { claim: 'tid' }, person: { claim: 'oid' }, claims: ['dept', 'groups'] },
    { issuer: 'https://contractors.test.invalid', namespace: 'ext', tenant: 'single' as const, person: { resolver: async () => 'p', version: '3' } },
  ],
  resources: { mcp: 'https://gate.test.invalid/mcp', approver: 'https://gate.test.invalid/approver' },
};
const MAPPING = [
  { when: { issuer: ISSUER, claims: { dept: 'finance' } }, role: 'finance-lead' },
  { when: { issuer: ISSUER }, role: 'agent' },
];

const RULEBOOK: Rulebook = {
  version: 1,
  planApproverRole: 'finance-lead',
  planCaps: { agent: { tools: { refund_payment: { calls: 2, measure: 100_000 } }, maxExpiresInSeconds: 600, planApproverRole: 'auditor' } },
  tools: {
    list_invoices: { needsPlan: false },
    refund_payment: {
      needsPlan: true,
      effect: 'refund',
      measure: { arg: '/amount', unit: 'USD cents' },
      hold: { approvalThreshold: 50_000, approverRole: 'finance-lead', alsoApprovedBy: ['auditor'] },
      deadLetter: { role: 'finance-lead', overrideRole: 'agent' },
    },
  },
};

/** 32 key bytes derived from a label, so every purpose and variant gets its own. */
const bytes = (label: string): Uint8Array => Uint8Array.from(createHash('sha256').update(label).digest());

function keyConfig(over: Partial<Record<KeyPurpose, { id: string; label: string; retired?: string[] }>> = {}): DeploymentKeysConfig {
  const ring = (purpose: KeyPurpose) => {
    const { id, label, retired = [] } = over[purpose] ?? { id: `${purpose}-1`, label: purpose };
    return { active: { id, key: bytes(label) }, retired: retired.map((r) => ({ id: r, key: bytes(`${label}/${r}`) })) };
  };
  return { request: ring('request'), requestState: ring('requestState'), content: ring('content'), webhook: ring('webhook'), principal: ring('principal') };
}

let files = 0;
/** A manifest file for these tools, and config.manifest naming it with its hash. */
function manifest(over: Record<string, unknown> = {}): MCPackConfig['manifest'] {
  files += 1;
  const file = join(dir, `manifest-${files}.json`);
  writeFileSync(
    file,
    JSON.stringify({
      mcpackManifest: 1,
      deployment: { id: 'payments-prod', generation: 7 },
      hooks: { identityResolver: '2026-11-30', personResolver: '3' },
      rulebook: RULEBOOK,
      tools: TOOLS.map((tool) => manifestToolEntry(tool, 'local')),
      ...over,
    }),
    { mode: 0o600 },
  );
  return { file, hash: loadManifest(file).hash };
}

const BASE: MCPackConfig = {
  roles: ROLES,
  roleMapping: MAPPING,
  identity: { ...IDENTITY, resolver: async () => null },
  keys: keyConfig(),
};

/** Assemble (on the test store) and start; the started assembly carries the fingerprint. */
async function started(config: MCPackConfig, extra: Partial<Parameters<typeof assemble>[1]> = {}): Promise<Assembled> {
  const assembled = assemble(
    { ...config, manifest: config.manifest ?? manifest(), ...(config.enforce === undefined ? {} : { keys: inMemory(config.keys) }) },
    { ...createBuildBackend(TOOLS), serverInfo: { name: 'payments', version: '1.0.0' }, store: createTestMemoryStateStore(), ...extra },
  );
  cleanups.push(() => assembled.handle.destroy());
  return startAssembled(assembled);
}

// ─── FP-1 ──────────────────────────────────────────────────────────────────────

describe('configuration fingerprint (FP-1)', () => {
  it('is sha384 hex over the canonical JSON of its input, and repeatable', async () => {
    const config = { ...BASE, manifest: manifest() };
    const a = await started(config);
    const b = await started(config);
    expect(a.fingerprint).toMatch(/^sha384:[0-9a-f]{96}$/);
    expect(b.fingerprint).toBe(a.fingerprint);
    const input = fingerprintInput(a, a.keys);
    expect(a.fingerprint).toBe(`sha384:${createHash('sha384').update(canonicalise(input)).digest('hex')}`);
    expect(configFingerprint(a, a.keys)).toBe(a.fingerprint);
    expect(input).toMatchObject({
      fingerprint: 2,
      mode: 'watch',
      enforce: null,
      generation: 7,
      policyHash: a.policyHash,
      hashAlg: 'sha384',
      deployment: 'payments-prod',
      evidence: null,
      evidenceProfile: 'facts',
      hooks: { identityResolver: '2026-11-30', personResolver: '3' },
      engine: null,
      manifest: config.manifest!.hash,
    });
  });

  it('FP-1: the same generation, policy hash and key IDs, but another role mapping, identity, route, hook version or key bytes: another fingerprint', async () => {
    const base = await started(BASE);
    const same = (other: Assembled): void => {
      const a = fingerprintInput(base, base.keys);
      const b = fingerprintInput(other, other.keys);
      expect(b.generation).toBe(a.generation);
      expect(b.policyHash).toBe(a.policyHash);
      const ids = (input: Readonly<Record<string, unknown>>) =>
        JSON.stringify(input.keys, (key, value: unknown) => (key === 'check' ? undefined : value));
      expect(ids(b)).toBe(ids(a));
    };
    const variants: Array<[string, Assembled]> = [
      // Role mapping: another rule, a function, another role list, allowAll's opposite is a configuration error, so defaultRole.
      ['another mapping rule', await started({ ...BASE, roleMapping: [{ when: { issuer: ISSUER }, role: 'auditor' }] })],
      [
        'a mapping function',
        await started({ ...BASE, roleMapping: () => 'agent', manifest: manifest({ hooks: { identityResolver: '2026-11-30', personResolver: '3', roleMapping: '1' } }) }),
      ],
      ['another role', await started({ ...BASE, roles: { ...ROLES, auditor: { tools: '*' } } })],
      // Identity: another namespace, another claim allowed, another audience.
      ['another issuer namespace', await started({ ...BASE, identity: { ...BASE.identity!, issuers: [{ ...IDENTITY.issuers[0]!, namespace: 'corp2' }, IDENTITY.issuers[1]!] } })],
      ['another claim', await started({ ...BASE, identity: { ...BASE.identity!, issuers: [{ ...IDENTITY.issuers[0]!, claims: ['dept'] }, IDENTITY.issuers[1]!] } })],
      ['another audience', await started({ ...BASE, identity: { ...BASE.identity!, resources: { mcp: 'https://gate2.test.invalid/mcp' } } })],
      // Key bytes behind one key ID (the webhook key: carry C3).
      ['other webhook key bytes', await started({ ...BASE, keys: keyConfig({ webhook: { id: 'webhook-1', label: 'webhook-rotated' } }) })],
      ['other content key bytes', await started({ ...BASE, keys: keyConfig({ content: { id: 'content-1', label: 'content-other' } }) })],
    ];
    const seen = new Map<string, string>([[base.fingerprint!, 'base']]);
    for (const [label, other] of variants) {
      same(other);
      expect(seen.get(other.fingerprint!), label).toBeUndefined();
      seen.set(other.fingerprint!, label);
    }

    // The upstream route: the same upstream ID, another command, argument, variable name or directory.
    const route = { id: 'payments', command: '/usr/bin/node', args: ['server.js'], env: ['PAYMENTS_TOKEN'] };
    const pinned = manifest({ tools: TOOLS.map((tool) => manifestToolEntry(tool, 'payments')) });
    const proxied = async (upstream: typeof route & { cwd?: string }) =>
      (await started({ ...BASE, manifest: pinned }, { upstream })).fingerprint!;
    const routed = await proxied(route);
    for (const other of [
      { ...route, command: '/usr/local/bin/node' },
      { ...route, args: ['server.js', '--live'] },
      { ...route, env: ['PAYMENTS_TOKEN', 'PAYMENTS_ACCOUNT'] },
      { ...route, cwd: '/srv/payments' },
    ]) {
      expect(await proxied(other)).not.toBe(routed);
    }
  }, SLOW_TEST_TIMEOUT);

  it('FP-1: a code-hook version alone changes it, with the manifest hash held fixed', async () => {
    const base = await started(BASE);
    const loaded = base.manifest!;
    const withHooks = (hooks: Record<string, string>): FingerprintSource => ({
      ...base,
      manifest: { ...loaded, manifest: { ...loaded.manifest, hooks } },
    });
    const a = configFingerprint(withHooks({ identityResolver: '2026-11-30', personResolver: '3' }), base.keys);
    const b = configFingerprint(withHooks({ identityResolver: '2026-12-01', personResolver: '3' }), base.keys);
    expect(a).toBe(base.fingerprint);
    expect(b).not.toBe(a);
    // Through the manifest file too (its hash changes with it).
    const bumped = await started({ ...BASE, manifest: manifest({ hooks: { identityResolver: '2026-12-01', personResolver: '3' } }) });
    expect(bumped.fingerprint).not.toBe(base.fingerprint);
  });

  it('FP-1: the approver rules, the caller-status hook, the developer approver, the engine, the profile and the deployment ID count', async () => {
    const base = await started(BASE);
    const input = fingerprintInput(base, base.keys);
    expect(input.approvers).toEqual({
      rulebook: {
        planApproverRole: 'finance-lead',
        planCaps: { agent: 'auditor' },
        tools: {
          refund_payment: {
            hold: { approverRole: 'finance-lead', alsoApprovedBy: ['auditor'] },
            deadLetter: { role: 'finance-lead', overrideRole: 'agent' },
          },
        },
      },
      callerStatus: null,
      developerApprover: null,
    });
    const hooks = { identityResolver: '2026-11-30', personResolver: '3' };
    const engine: RiskEngine = {
      name: 'rules',
      version: '1.4',
      evaluateCall: (ctx) => ({ outcome: 'allow', decisionId: ctx.decisionId, policyHash: ctx.policyHash, engine: { name: 'rules', version: '1.4' }, scores: {}, rulesFired: [] }),
    };
    const others = [
      await started({ ...BASE, callerStatus: async () => true, manifest: manifest({ hooks: { ...hooks, callerStatus: '1' } }) }),
      await started({ ...BASE, riskEngine: engine, manifest: manifest({ hooks: { ...hooks, riskEngine: '1' } }) }),
      await started({ ...BASE, manifest: manifest({ evidence: { profile: 'minimal' } }) }),
      await started({ ...BASE, manifest: manifest({ deployment: { id: 'payments-eu', generation: 7 } }) }),
    ];
    expect(fingerprintInput(others[0]!, others[0]!.keys).approvers).toMatchObject({ callerStatus: { timeoutMs: 5_000 } });
    expect(fingerprintInput(others[1]!, others[1]!.keys).engine).toEqual({ name: 'rules', version: '1.4' });
    expect(fingerprintInput(others[2]!, others[2]!.keys).evidenceProfile).toBe('minimal');
    expect(fingerprintInput(others[3]!, others[3]!.keys).deployment).toBe('payments-eu');
    expect(new Set([base, ...others].map((a) => a.fingerprint)).size).toBe(5);

    // The developer approver (no HTTP identity): its principal, role and token file.
    const developer = {
      allowAll: undefined,
      roles: ROLES,
      identity: undefined,
      roleMapping: undefined,
      developerApprover: {
        principal: { issuer: 'static', subject: 'dev', tenant: 'local', userKey: 'dev', role: 'finance-lead' },
        tokenFile: '/run/mcpack/approver.token',
      },
    };
    const dev = await started({ ...BASE, ...developer, manifest: manifest({ hooks: {} }) });
    expect(fingerprintInput(dev, dev.keys).approvers).toMatchObject({
      developerApprover: { issuer: 'static', subject: 'dev', tenant: 'local', userKey: 'dev', role: 'finance-lead', tokenFile: '/run/mcpack/approver.token' },
    });
    const moved = await started({
      ...BASE,
      ...developer,
      developerApprover: { ...developer.developerApprover, tokenFile: '/run/mcpack/other.token' },
      manifest: manifest({ hooks: {} }),
    });
    expect(moved.fingerprint).not.toBe(dev.fingerprint);
  }, SLOW_TEST_TIMEOUT);

  it('options: the active hash method counts; the defaults change nothing', async () => {
    const base = await started(BASE);
    const plain = configFingerprint(base, base.keys);
    expect(configFingerprint(base, base.keys, { hashAlg: 'sha512' })).not.toBe(plain);
    expect(configFingerprint(base, base.keys, { evidence: null, hashAlg: 'sha384', servers: new Map() })).toBe(plain);
  });

  it('order that decides nothing changes nothing: issuers, claims and retired keys', async () => {
    const reordered = {
      ...BASE,
      identity: {
        ...BASE.identity!,
        issuers: [IDENTITY.issuers[1]!, { ...IDENTITY.issuers[0]!, claims: ['groups', 'dept'] }],
        // The PRM document's list follows config order by default; that order is visible, so it is pinned here.
        authorizationServers: [ISSUER, 'https://contractors.test.invalid'],
      },
    };
    expect((await started(reordered)).fingerprint).toBe((await started(BASE)).fingerprint);
    // Retired request keys (retired content keys wait for 19-15, D-18-43).
    const retired = (order: string[]) => keyConfig({ request: { id: 'request-3', label: 'request', retired: order } });
    const a = await started({ ...BASE, keys: retired(['request-1', 'request-2']) });
    const b = await started({ ...BASE, keys: retired(['request-2', 'request-1']) });
    expect(b.fingerprint).toBe(a.fingerprint);
  });

  it('assemble sets it for a deployment without keys; with keys, startAssembled sets it once they load', async () => {
    const config = { roles: ROLES, manifest: manifest({ rulebook: null, hooks: {} }) };
    const build = () => ({ ...createBuildBackend(TOOLS), serverInfo: { name: 'payments', version: '1.0.0' }, store: createTestMemoryStateStore() });
    const unkeyed = assemble(config, build());
    cleanups.push(() => unkeyed.handle.destroy());
    expect(unkeyed.fingerprint).toMatch(/^sha384:[0-9a-f]{96}$/);
    expect(await startAssembled(unkeyed)).toBe(unkeyed);
    const keyed = assemble({ ...config, keys: keyConfig() }, build());
    cleanups.push(() => keyed.handle.destroy());
    expect(keyed.fingerprint).toBeUndefined();
    const started = await startAssembled(keyed);
    expect(started.fingerprint).toMatch(/^sha384:[0-9a-f]{96}$/);
    expect(started.fingerprint).toBe(configFingerprint(started, started.keys));
    expect(started.fingerprint).not.toBe(unkeyed.fingerprint);
  });

  it('without keys and without a manifest it still names everything else; a roles-only deployment has a null policy hash', async () => {
    const assembled = assemble(
      { roles: ROLES },
      { ...createBuildBackend(TOOLS), serverInfo: { name: 'payments', version: '1.0.0' }, store: createTestMemoryStateStore() },
    );
    cleanups.push(() => assembled.handle.destroy());
    expect(assembled.fingerprint).toBe(configFingerprint(assembled, undefined));
    expect(fingerprintInput(assembled, undefined)).toMatchObject({
      generation: null,
      policyHash: null,
      keys: null,
      approvers: { rulebook: null, callerStatus: null, developerApprover: null },
      deployment: null,
      evidenceProfile: 'facts',
      hooks: {},
      manifest: null,
      // No key to hide a launch spec with: only the upstream label.
      routes: [{ upstream: 'local' }],
    });
  });
});

// ─── FP-3: the route, keyed (19-06 CTO review) ─────────────────────────────────

describe('configuration fingerprint: the upstream route (FP-3)', () => {
  const route = { id: 'payments', command: '/usr/bin/node', args: ['server.js', '--api-key=sk_test_1234'], env: ['PAYMENTS_TOKEN'] };
  const routeObject = (args: readonly string[]) => ({
    upstream: 'payments', transport: 'stdio', command: route.command, args, env: route.env, cwd: null, environment: {}, secretFiles: [],
  });
  const sha384Hex = (text: string): string => createHash('sha384').update(text, 'utf8').digest('hex');

  it('FP-3: configurations differing only in one upstream argument get different fingerprints, and the fingerprint holds no plain hash of the arguments', async () => {
    const pinned = manifest({ tools: TOOLS.map((tool) => manifestToolEntry(tool, 'payments')) });
    const a = await started({ ...BASE, manifest: pinned }, { upstream: route });
    const otherArgs = ['server.js', '--api-key=sk_test_5678'];
    const b = await started({ ...BASE, manifest: pinned }, { upstream: { ...route, args: otherArgs } });
    expect(b.fingerprint).not.toBe(a.fingerprint);

    // The route is an hmac-sha384 under the active content key, in the keyed-digest tag format.
    const input = fingerprintInput(a, a.keys);
    expect(input.routes).toMatch(/^hmac-sha384:content-1:[0-9a-f]{96}$/);
    expect(input.routes).toBe(
      keyedDigest(a.keys!.content, 'mcpack-fingerprint-route-v1', Buffer.from(canonicalise([routeObject(route.args)]), 'utf8')),
    );
    expect(fingerprintInput(b, b.keys).routes).not.toBe(input.routes);

    // Neither the arguments nor any plain hash of them (or of the route) appears.
    const text = canonicalise(input);
    const plain = [
      ...route.args,
      canonicalise(route.args),
      canonicalise(routeObject(route.args)),
      canonicalise({ upstream: 'payments', transport: 'stdio', command: route.command, args: route.args, env: route.env }),
      canonicalise({ upstream: 'payments', transport: 'stdio', command: route.command, args: route.args, env: route.env, cwd: null }),
      canonicalise({ command: route.command, args: route.args, env: route.env }),
    ];
    for (const value of plain) {
      expect(text).not.toContain(value);
      expect(text).not.toContain(sha384Hex(value));
      expect(text).not.toContain(createHash('sha384').update(value, 'utf8').digest('base64url'));
    }
    expect(text).not.toContain('sk_test_1234');
  });

  it('FP-3: a content-key switch changes the route digest; without keys only the upstream label counts', async () => {
    const pinned = manifest({ tools: TOOLS.map((tool) => manifestToolEntry(tool, 'payments')) });
    const before = await started({ ...BASE, manifest: pinned }, { upstream: route });
    const after = await started(
      { ...BASE, manifest: pinned, keys: keyConfig({ content: { id: 'content-2', label: 'content-next' } }) },
      { upstream: route },
    );
    expect(fingerprintInput(after, after.keys).routes).toMatch(/^hmac-sha384:content-2:[0-9a-f]{96}$/);
    expect(after.fingerprint).not.toBe(before.fingerprint);

    const keyless = assemble(
      { allowAll: true },
      { ...createBuildBackend(TOOLS), serverInfo: { name: 'payments', version: '1.0.0' }, store: createTestMemoryStateStore(), upstream: route },
    );
    cleanups.push(() => keyless.handle.destroy());
    const input = fingerprintInput(keyless, undefined);
    expect(input.routes).toEqual([{ upstream: 'payments' }]);
    expect(canonicalise(input)).not.toContain('sk_test_1234');
    expect(keyless.fingerprint).toBe(configFingerprint(keyless, undefined));
  });
});

// ─── FP-2 ──────────────────────────────────────────────────────────────────────

describe('configuration fingerprint: keys (FP-2)', () => {
  it('FP-2: every purpose\'s key IDs and check values are covered, webhook and principal included', async () => {
    const base = await started(BASE);
    const keys = base.keys!;
    expect(FINGERPRINT_KEY_PURPOSES).toEqual(['request', 'requestState', 'content', 'webhook', 'principal']);
    const input = fingerprintInput(base, keys);
    const refs = input.keys as Record<string, { active: { id: string; check: string }; retired: unknown[] } | null>;
    expect(refs.webhook).toEqual({ active: { id: 'webhook-1', check: keyCheckValue(bytes('webhook')) }, retired: [] });
    // The principal key (19-05): its ID and check value, like every purpose's.
    expect(refs.principal).toEqual({ active: { id: 'principal-1', check: keyCheckValue(bytes('principal')) }, retired: [] });

    // A webhook key ID change, or other bytes behind the same ID, changes the fingerprint.
    const renamed = await started({ ...BASE, keys: keyConfig({ webhook: { id: 'webhook-2', label: 'webhook' } }) });
    const rekeyed = await started({ ...BASE, keys: keyConfig({ webhook: { id: 'webhook-1', label: 'webhook-new' } }) });
    expect(new Set([base.fingerprint, renamed.fingerprint, rekeyed.fingerprint]).size).toBe(3);
    // A retired webhook key counts too.
    const retiring = await started({ ...BASE, keys: keyConfig({ webhook: { id: 'webhook-2', label: 'webhook', retired: ['webhook-1'] } }) });
    expect(retiring.fingerprint).not.toBe(renamed.fingerprint);

    // The principal key, once loaded: its ID and its bytes each count.
    const principal = (id: string, label: string): DeploymentKeys => {
      const ring: LoadedKeyRing = {
        active: Object.freeze({ id, key: bytes(label), checkValue: keyCheckValue(bytes(label)) }),
        retired: [],
        byId: () => undefined,
      };
      return Object.freeze({ ...keys, principal: ring }) as DeploymentKeys;
    };
    const p1 = configFingerprint(base, principal('p1', 'principal'));
    const p2 = configFingerprint(base, principal('p2', 'principal'));
    const p1b = configFingerprint(base, principal('p1', 'principal-other'));
    expect(new Set([base.fingerprint, p1, p2, p1b]).size).toBe(4);
    expect(fingerprintInput(base, principal('p1', 'principal')).keys).toMatchObject({
      principal: { active: { id: 'p1', check: keyCheckValue(bytes('principal')) }, retired: [] },
    });
  });

  it('FP-2: the check value is computed from the key bytes, not read from the loaded key', async () => {
    const base = await started(BASE);
    const keys = base.keys!;
    const stale = Object.freeze({
      ...keys,
      webhook: { ...keys.webhook, active: { ...keys.webhook.active, key: bytes('swapped'), checkValue: keys.webhook.active.checkValue } },
    }) as DeploymentKeys;
    expect(configFingerprint(base, stale)).not.toBe(base.fingerprint);
  });

  it('FP-2: key bytes never appear in the fingerprint\'s input, in any encoding', async () => {
    const config = { ...BASE, keys: keyConfig({ request: { id: 'request-2', label: 'request', retired: ['request-1'] } }) };
    const base = await started(config);
    const loaded = await loadDeploymentKeys(configKeyProvider(config.keys as DeploymentKeysConfig), 10_000);
    const text = canonicalise(fingerprintInput(base, base.keys));
    const secrets: Uint8Array[] = [];
    for (const purpose of ['request', 'requestState', 'content', 'webhook'] as const) {
      secrets.push(loaded[purpose].active.key, ...loaded[purpose].retired.map((key) => key.key));
    }
    expect(secrets).toHaveLength(5);
    for (const key of secrets) {
      const buffer = Buffer.from(key);
      for (const encoding of ['hex', 'base64', 'base64url'] as const) {
        expect(text).not.toContain(buffer.toString(encoding));
        // A partial leak (the first 16 bytes) would show too.
        expect(text).not.toContain(buffer.subarray(0, 16).toString(encoding).slice(0, 16));
      }
    }
    // What it holds instead: the IDs and check values.
    expect(text).toContain(keyCheckValue(loaded.request.retired[0]!.key));
    expect(text).toContain('"request-1"');
  });
});

// ─── fingerprint 2 (21A-03; contracts draft §1.7, A-27, A-32) ────────────────────

describe('fingerprint: 2 (21A-03)', () => {
  const route = { id: 'payments', command: '/usr/bin/node', args: ['server.js'], env: ['PAYMENTS_TOKEN'] };
  // Built at run time: no secret-shaped literal in the source.
  const credential = (label: string): string => `cred-${createHash('sha256').update(label).digest('hex').slice(0, 24)}`;
  const pinned = () => manifest({ tools: TOOLS.map((tool) => manifestToolEntry(tool, 'payments')) });
  const sha384Hex = (text: string): string => createHash('sha384').update(text, 'utf8').digest('hex');

  const evidence = (over: Partial<EvidenceFingerprint> = {}): EvidenceFingerprint => ({
    sink: { name: 'file', destination: 'file:/var/mcpack/evidence', directory: '/var/mcpack/evidence' },
    checkpoints: { destination: 'file:/var/mcpack/evidence/checkpoints.jsonl', declared: false, location: 'local' },
    d9: { bufferLimitBytes: 268_435_456, reserveFreeBytes: 67_108_864 },
    durableWaitTimeoutMs: 2_000,
    ...over,
  });

  it('golden: the input\'s member names, the mode and enforce (watch, none), and the evidence member\'s canonical form', async () => {
    const base = await started(BASE);
    const input = fingerprintInput(base, base.keys, { evidence: evidence() });
    expect(Object.keys(input).sort()).toEqual([
      'approvers', 'deployment', 'enforce', 'engine', 'evidence', 'evidenceProfile', 'fingerprint', 'generation', 'hashAlg', 'hooks',
      'identity', 'keys', 'manifest', 'mode', 'policyHash', 'roleMapping', 'routes',
    ]);
    expect(input.fingerprint).toBe(2);
    expect(canonicalise({ mode: input.mode, enforce: input.enforce, evidence: input.evidence })).toBe(
      '{"enforce":null,"evidence":{"checkpoints":{"declared":false,"destination":"file:/var/mcpack/evidence/checkpoints.jsonl","location":"local"},' +
        '"d9":{"bufferLimitBytes":268435456,"reserveFreeBytes":67108864},"durableWaitTimeoutMs":2000,' +
        '"sink":{"destination":"file:/var/mcpack/evidence","directory":"/var/mcpack/evidence","name":"file"}},"mode":"watch"}',
    );
    // No checkpointStore member any more: the evidence member replaces it.
    expect(input).not.toHaveProperty('checkpointStore');
  });

  it('21A-09a: the mode and the digest of config.enforce are in the fingerprint; the digest is over its canonical JSON', async () => {
    const enforce = enforceFixture();
    const watch = await started(BASE);
    const enforcing = await started({ ...BASE, enforce }, { enforceIo: HEALTHY_IO });
    const a = fingerprintInput(watch, watch.keys);
    const b = fingerprintInput(enforcing, enforcing.keys);
    expect([a.mode, a.enforce]).toEqual(['watch', null]);
    expect(b.mode).toBe('enforce');
    expect(b.enforce).toBe(`sha384:${createHash('sha384').update(canonicalise(enforce)).digest('hex')}`);
    // Identical but for config.enforce: another fingerprint; the same config.enforce: the same one.
    expect(enforcing.fingerprint).not.toBe(watch.fingerprint);
    const again = await started({ ...BASE, enforce: enforceFixture() }, { enforceIo: HEALTHY_IO });
    expect(again.fingerprint).toBe(enforcing.fingerprint);
    // Any member of it is another fingerprint, and key order isn't one.
    const other = enforceFixture();
    // (The wrapper: the healthy seam's launch still matches it, so the launcher check passes; 21A-13a.)
    const changed = await started({ ...BASE, enforce: { ...other, launcher: { ...other.launcher, wrapper: '/opt/other/launch' } } }, { enforceIo: HEALTHY_IO });
    expect(changed.fingerprint).not.toBe(enforcing.fingerprint);
    const reordered = await started(
      {
        ...BASE,
        enforce: {
          declaration: enforce.declaration,
          upstreamCode: enforce.upstreamCode,
          launcher: { env: enforce.launcher.env, command: enforce.launcher.command, cwd: enforce.launcher.cwd, wrapper: enforce.launcher.wrapper },
        },
      },
      { enforceIo: HEALTHY_IO },
    );
    expect(reordered.fingerprint).toBe(enforcing.fingerprint);
    // No value of it is held in the input beyond the digest.
    expect(JSON.stringify(b)).not.toContain(enforce.launcher.wrapper);
  });

  it('every part of the evidence member changes the fingerprint, and equal ones do not', async () => {
    const base = await started(BASE);
    const of = (e: EvidenceFingerprint | null) => configFingerprint(base, base.keys, { evidence: e });
    const plain = of(evidence());
    expect(of(evidence())).toBe(plain);
    expect(of(null)).not.toBe(plain);
    const e = evidence();
    const variants: Record<string, EvidenceFingerprint> = {
      'sink name': evidence({ sink: { ...e.sink, name: 'other' } }),
      'sink destination': evidence({ sink: { ...e.sink, destination: 'file:/elsewhere' } }),
      'sink directory': evidence({ sink: { ...e.sink, directory: '/elsewhere' } },),
      'no directory': evidence({ sink: { ...e.sink, directory: null } }),
      'store destination': evidence({ checkpoints: { ...e.checkpoints, destination: 'remote:chain-2' } }),
      'no store': evidence({ checkpoints: { destination: null, declared: false, location: null } }),
      'store declared': evidence({ checkpoints: { ...e.checkpoints, declared: true } }),
      'store location': evidence({ checkpoints: { ...e.checkpoints, location: 'remote' } }),
      'buffer limit': evidence({ d9: { ...e.d9, bufferLimitBytes: 536_870_912 } }),
      'free-space reserve': evidence({ d9: { ...e.d9, reserveFreeBytes: 134_217_728 } }),
      'durable wait': evidence({ durableWaitTimeoutMs: 100 }),
    };
    const seen = new Set<string>([plain]);
    for (const [name, variant] of Object.entries(variants)) {
      const fingerprint = of(variant);
      expect(seen.has(fingerprint), name).toBe(false);
      seen.add(fingerprint);
    }
  });

  const of = (values: ServerValues): FingerprintOptions => ({ servers: new Map([[route.id, values]]) });

  it('the forwarded environment\'s values are in the route, keyed: another value, another fingerprint; no value in the input', async () => {
    const env = (value: string) => ({ PATH: '/usr/bin', PAYMENTS_TOKEN: value });
    const a = await started({ ...BASE, manifest: pinned() }, { upstream: route });
    const first = credential('first');
    const second = credential('second');
    const withFirst = configFingerprint(a, a.keys, of({ forwardedEnv: env(first) }));
    expect(configFingerprint(a, a.keys, of({ forwardedEnv: env(first) }))).toBe(withFirst);
    expect(configFingerprint(a, a.keys, of({ forwardedEnv: env(second) }))).not.toBe(withFirst);
    // The same name with no value forwarded (the variable unset) is another environment too.
    expect(configFingerprint(a, a.keys, of({ forwardedEnv: { PATH: '/usr/bin' } }))).not.toBe(withFirst);
    expect(configFingerprint(a, a.keys, of({ forwardedEnv: { PATH: '/usr/local/bin', PAYMENTS_TOKEN: first } }))).not.toBe(withFirst);

    const input = fingerprintInput(a, a.keys, of({ forwardedEnv: env(first) }));
    const text = canonicalise(input);
    expect(input.routes).toBe(
      keyedDigest(
        a.keys!.content,
        'mcpack-fingerprint-route-v1',
        Buffer.from(
          canonicalise([{
            upstream: 'payments', transport: 'stdio', command: route.command, args: route.args, env: route.env, cwd: null,
            environment: env(first), secretFiles: [],
          }]),
          'utf8',
        ),
      ),
    );
    for (const value of [first, canonicalise(env(first)), sha384Hex(first), sha384Hex(canonicalise(env(first)))]) expect(text).not.toContain(value);
  });

  it('secret files: name, path and the bytes\' keyed digest are in the route; neither the bytes nor a plain hash of them', async () => {
    const a = await started({ ...BASE, manifest: pinned() }, { upstream: route });
    const bytesOf = (label: string) => Buffer.from(credential(label), 'utf8');
    const files = (over: Partial<SecretFileInput> = {}): readonly SecretFileInput[] => [
      { name: 'token', path: '/run/secrets/token', bytes: bytesOf('one'), ...over },
      { name: 'cert', path: '/run/secrets/cert', bytes: bytesOf('two') },
    ];
    const plain = configFingerprint(a, a.keys, of({ secretFiles: files() }));
    expect(configFingerprint(a, a.keys, of({ secretFiles: [...files()].reverse() }))).toBe(plain);
    expect(configFingerprint(a, a.keys, of({ secretFiles: files({ name: 'token2' }) }))).not.toBe(plain);
    expect(configFingerprint(a, a.keys, of({ secretFiles: files({ path: '/run/secrets/other' }) }))).not.toBe(plain);
    expect(configFingerprint(a, a.keys, of({ secretFiles: files({ bytes: bytesOf('rotated') }) }))).not.toBe(plain);
    expect(configFingerprint(a, a.keys, of({ secretFiles: [] }))).not.toBe(plain);

    const digest = keyedDigest(a.keys!.content, SECRET_FILE_LABEL, bytesOf('one'));
    expect(digest).toMatch(/^hmac-sha384:content-1:[0-9a-f]{96}$/);
    expect(SECRET_FILE_LABEL).toBe('mcpack-secret-file-v1');
    const text = canonicalise(fingerprintInput(a, a.keys, of({ secretFiles: files() })));
    for (const label of ['one', 'two']) {
      expect(text).not.toContain(credential(label));
      expect(text).not.toContain(sha384Hex(credential(label)));
      expect(text).not.toContain(createHash('sha384').update(credential(label)).digest('base64url'));
    }
    // Without a route (build or wrap mode) there is nothing to give files to: the options change nothing.
    const built = await started(BASE);
    expect(configFingerprint(built, built.keys, of({ secretFiles: files(), forwardedEnv: { PATH: '/bin' } }))).toBe(configFingerprint(built, built.keys));
  });
});
