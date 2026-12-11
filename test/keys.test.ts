import { describe, it, expect, afterAll, vi } from 'vitest';
import { mkdtempSync, writeFileSync, chmodSync, symlinkSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  configKeyProvider,
  fileKeyProvider,
  loadDeploymentKeys,
  keyCheckValue,
  KEY_PURPOSES,
  type DeploymentKeysConfig,
  type KeyProvider,
  type KeyPurpose,
  type KeyRing,
} from '../src/keys/index.js';
import { retiredRing } from '../src/keys/provider.js';
import * as publicApi from '../src/index.js';
import { createBuildBackend, type BuildToolDefinition } from '../src/backend.js';
import { verifyEvidenceChain } from '../src/evidence/verify.js';
import type { JournalRecord } from '../src/journal/format.js';
import { runMcpackCli } from '../src/journal/tool.js';
import { loadManifest, manifestToolEntry } from '../src/manifest/manifest.js';
import type { Rulebook } from '../src/rulebook/types.js';
import { assemble, startAssembled } from '../src/serve.js';

// ─── Helpers ────────────────────────────────────────────────────────────────

const dir = mkdtempSync(join(tmpdir(), 'mcpack-keys-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let fileNo = 0;
function keyFile(content: string, mode = 0o600): string {
  const path = join(dir, `keys-${fileNo++}.json`);
  writeFileSync(path, content);
  chmodSync(path, mode);
  return path;
}

function fresh(): Uint8Array {
  return Uint8Array.from(randomBytes(32));
}

function configKeys(): DeploymentKeysConfig {
  return {
    request: { active: { id: 'req-2', key: fresh() }, retired: [{ id: 'req-1', key: fresh() }] },
    requestState: { active: { id: 'rs-1', key: Buffer.from(fresh()).toString('base64') } },
    content: { active: { id: 'ct-1', key: Buffer.from(fresh()).toString('base64url') } },
    webhook: { active: { id: 'wh-1', key: fresh() } },
    principal: { active: { id: 'pr-1', key: fresh() } },
  };
}

function fileJson(): string {
  const b64 = () => randomBytes(32).toString('base64url');
  return JSON.stringify({
    request: { active: { id: 'r1', key: b64() }, retired: [{ id: 'r0', key: b64() }] },
    requestState: { active: { id: 's1', key: b64() } },
    content: { active: { id: 'c1', key: b64() } },
    webhook: { active: { id: 'w1', key: b64() } },
    principal: { active: { id: 'p1', key: b64() } },
  });
}

function ringProvider(make: (purpose: KeyPurpose) => unknown, name = 'test'): KeyProvider {
  return { name, load: async (purpose) => make(purpose) as KeyRing };
}

const goodRing = (): KeyRing => ({ active: { id: 'k1', key: fresh() }, retired: [] });

// ─── Tests ──────────────────────────────────────────────────────────────────

describe('deployment keys (18-03)', () => {
  it('KP-1: config provider loads all five purposes with active and retired keys', async () => {
    const cfg = configKeys();
    const keys = await loadDeploymentKeys(configKeyProvider(cfg));
    expect(keys.provider).toBe('config');
    for (const purpose of KEY_PURPOSES) {
      expect(keys[purpose].active.key.length).toBe(32);
      expect(keys[purpose].active.checkValue).toBe(keyCheckValue(keys[purpose].active.key));
    }
    expect(keys.request.active.id).toBe('req-2');
    expect(keys.request.retired.map((k) => k.id)).toEqual(['req-1']);
    expect(keys.request.byId('req-1')?.key).toEqual(cfg.request.retired?.[0]?.key);
    expect(keys.request.byId('nope')).toBeUndefined();
    expect(Buffer.from(keys.content.active.key).toString('base64url')).toBe(cfg.content.active.key);
    expect(Object.isFrozen(keys)).toBe(true);
    expect(Object.isFrozen(keys.request)).toBe(true);
    expect(Object.isFrozen(keys.request.active)).toBe(true);
    // Key bytes are copied: later changes by the caller have no effect.
    (cfg.request.active.key as Uint8Array).fill(0);
    expect(keys.request.active.key.some((b) => b !== 0)).toBe(true);
    // Different keys, different check values; the check value is not the key.
    expect(keys.request.active.checkValue).not.toBe(keys.webhook.active.checkValue);
    expect(keys.request.active.checkValue).not.toContain(Buffer.from(keys.request.active.key).toString('base64url'));
  });

  it('KP-1: config provider refuses bad shapes', () => {
    const cfg = configKeys() as unknown as Record<string, unknown>;
    expect(() => configKeyProvider(null as never)).toThrow(/config.keys must be an object/);
    expect(() => configKeyProvider([] as never)).toThrow(/config.keys must be an object/);
    expect(() => configKeyProvider({ ...cfg, extra: {} } as never)).toThrow(/unknown purpose "extra"/);
    expect(() => configKeyProvider({ ...cfg, webhook: undefined } as never)).toThrow(/config.keys.webhook must be an object/);
    expect(() => configKeyProvider({ ...cfg, webhook: { active: 'x' } } as never)).toThrow(/active must be an object/);
    expect(() => configKeyProvider({ ...cfg, webhook: { active: { id: 'bad id!', key: 'AA' } } } as never)).toThrow(
      /webhook.active.id must match/,
    );
    expect(() => configKeyProvider({ ...cfg, webhook: { active: { id: 'w', key: 'a b' } } } as never)).toThrow(
      /base64 or base64url text/,
    );
    expect(() => configKeyProvider({ ...cfg, webhook: { active: { id: 'w', key: 5 } } } as never)).toThrow(
      /must be a base64 string or a Uint8Array, but it is a number/,
    );
    expect(() =>
      configKeyProvider({ ...cfg, webhook: { active: { id: 'w', key: fresh() }, retired: {} } } as never),
    ).toThrow(/retired must be an array/);
  });

  it('KP-2: key file with group or world bits is refused; 0600 is accepted', async () => {
    const json = fileJson();
    await expect(loadDeploymentKeys(fileKeyProvider({ path: keyFile(json, 0o640) }))).rejects.toThrow(
      /failed to load/,
    );
    for (const mode of [0o640, 0o604, 0o660, 0o644]) {
      const p = fileKeyProvider({ path: keyFile(json, mode) });
      await expect(p.load('request', new AbortController().signal)).rejects.toThrow(
        new RegExp(`group or others \\(mode ${mode.toString(8)}\\)`),
      );
    }
    const keys = await loadDeploymentKeys(fileKeyProvider({ path: keyFile(json, 0o600) }));
    expect(keys.provider).toBe('file');
    expect(keys.request.retired.map((k) => k.id)).toEqual(['r0']);
    expect(keys.webhook.active.id).toBe('w1');
  });

  it('KP-2: key file not owned by the process user is refused', async () => {
    const spy = vi.spyOn(process, 'getuid').mockReturnValue(424242);
    try {
      const p = fileKeyProvider({ path: keyFile(fileJson()) });
      await expect(p.load('request', new AbortController().signal)).rejects.toThrow(/not owned by the user/);
    } finally {
      spy.mockRestore();
    }
  });

  it('KP-3: symlinked key file, directories and missing files are refused', async () => {
    const target = keyFile(fileJson());
    const link = join(dir, 'link.json');
    symlinkSync(target, link);
    const signal = new AbortController().signal;
    await expect(fileKeyProvider({ path: link }).load('request', signal)).rejects.toThrow(/is a symlink/);
    const sub = join(dir, 'sub');
    mkdirSync(sub, { mode: 0o700 });
    await expect(fileKeyProvider({ path: sub }).load('request', signal)).rejects.toThrow(/not a regular file/);
    await expect(fileKeyProvider({ path: join(dir, 'missing.json') }).load('request', signal)).rejects.toThrow();
  });

  it('KP-3: file provider refuses bad options, bad JSON and Windows', async () => {
    const signal = new AbortController().signal;
    expect(() => fileKeyProvider({ path: '' })).toThrow(/needs \{ path \}/);
    expect(() => fileKeyProvider(null as never)).toThrow(/needs \{ path \}/);
    const secret = 'CANARY-not-json';
    const bad = fileKeyProvider({ path: keyFile(`{"request": ${secret}`) });
    const err = await bad.load('request', signal).catch((e: Error) => e);
    expect(String(err)).toMatch(/not valid JSON/);
    expect(String(err)).not.toContain(secret);
    await expect(fileKeyProvider({ path: keyFile('[1]') }).load('request', signal)).rejects.toThrow(/JSON object/);
    await expect(fileKeyProvider({ path: keyFile('{}') }).load('request', signal)).rejects.toThrow(
      /key file request must be an object/,
    );
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      expect(() => fileKeyProvider({ path: 'x' })).toThrow(/POSIX only/);
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  });

  it('KP-4: wrong key length, bad IDs and duplicate IDs are refused', async () => {
    const short = configKeys();
    short.webhook.active.key = new Uint8Array(16);
    await expect(loadDeploymentKeys(configKeyProvider(short))).rejects.toThrow(
      /webhook keys: active \(key ID "wh-1"\) must be 32 bytes, but it is 16 bytes/,
    );
    const long = configKeys();
    long.request.retired = [{ id: 'old', key: Buffer.from(randomBytes(33)).toString('base64') }];
    await expect(loadDeploymentKeys(configKeyProvider(long))).rejects.toThrow(/retired\[0\].*33 bytes/);
    const dup = configKeys();
    dup.request.retired = [{ id: 'req-2', key: fresh() }];
    await expect(loadDeploymentKeys(configKeyProvider(dup))).rejects.toThrow(/"req-2" is used twice/);

    const cases: Array<[unknown, RegExp]> = [
      [null, /must be a key ring, but it is null/],
      [{ active: goodRing().active }, /retired must be an array, but it is undefined/],
      [{ active: 'x', retired: [] }, /active must be an object/],
      [{ active: { id: '', key: fresh() }, retired: [] }, /id must match/],
      [{ active: { id: 'k', key: 'text' }, retired: [] }, /key must be a Uint8Array, but it is a string/],
      [{ active: { id: 'k', key: fresh() }, retired: [[]] }, /retired\[0\] must be an object.*an array/],
    ];
    for (const [ring, message] of cases) {
      const p = ringProvider((purpose) => (purpose === 'content' ? ring : goodRing()));
      await expect(loadDeploymentKeys(p)).rejects.toThrow(message);
    }
  });

  it('KP-5: a provider that throws or never resolves refuses startup', async () => {
    const throwing: KeyProvider = {
      name: 'vault',
      load: async () => {
        throw new Error('backend down');
      },
    };
    await expect(loadDeploymentKeys(throwing)).rejects.toThrow(
      /key provider "vault" failed to load the request keys\.$/,
    );

    let seen: AbortSignal | undefined;
    const hanging: KeyProvider = {
      name: 'slow',
      load: (_purpose, signal) => {
        seen = signal;
        return new Promise<KeyRing>(() => {});
      },
    };
    await expect(loadDeploymentKeys(hanging, 20)).rejects.toThrow(/"slow" did not load the keys within 20 ms/);
    expect(seen?.aborted).toBe(true);

    await expect(loadDeploymentKeys(null as never)).rejects.toThrow(/must be a KeyProvider/);
    await expect(loadDeploymentKeys({ name: 'x' } as never)).rejects.toThrow(/must be a KeyProvider/);
    for (const t of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(loadDeploymentKeys(ringProvider(goodRing), t)).rejects.toThrow(/timeout must be a positive/);
    }
  });

  it('KP-6: key bytes never appear in error text (canary scan)', async () => {
    const canary = Buffer.alloc(32, 0x5a); // "ZZZZ…"
    const forms = [canary.toString('base64'), canary.toString('base64url'), canary.toString('hex'), canary.toString('latin1')];
    const errors: string[] = [];
    const collect = async (run: () => unknown): Promise<void> => {
      try {
        await run();
      } catch (e) {
        errors.push(String(e), (e as Error).stack ?? '', JSON.stringify(e));
      }
    };
    // A provider whose own error message carries the key.
    await collect(() =>
      loadDeploymentKeys({
        name: 'leaky',
        load: async () => {
          throw new Error(`bad key ${forms.join(' ')}`);
        },
      }),
    );
    // Wrong-length canary keys, as text and as bytes, in config and a file.
    const shortText = Buffer.alloc(31, 0x5a).toString('base64');
    const cfg = configKeys();
    cfg.webhook.active.key = shortText;
    await collect(() => loadDeploymentKeys(configKeyProvider(cfg)));
    const cfg2 = configKeys();
    cfg2.content.active.key = Buffer.alloc(33, 0x5a);
    await collect(() => loadDeploymentKeys(configKeyProvider(cfg2)));
    const json = JSON.parse(fileJson()) as Record<string, { active: { key: string } }>;
    json['request']!.active.key = shortText;
    await collect(() => loadDeploymentKeys(fileKeyProvider({ path: keyFile(JSON.stringify(json)) })));
    await collect(() => loadDeploymentKeys(fileKeyProvider({ path: keyFile(JSON.stringify(json), 0o644) })));
    // A key with invalid characters.
    const cfg3 = configKeys();
    cfg3.request.active.key = `${forms[0]}!`;
    await collect(() => configKeyProvider(cfg3));

    expect(errors.length).toBeGreaterThanOrEqual(18);
    const all = errors.join('\n');
    for (const form of [...forms, shortText, Buffer.alloc(31, 0x5a).toString('base64url'), 'WlpaWlpa']) {
      expect(all).not.toContain(form);
    }
    expect(all).not.toContain('ZZZZZZZZ');
  });

  it('KP-7: a custom async provider works and receives each purpose once', async () => {
    const calls: KeyPurpose[] = [];
    const store = new Map(KEY_PURPOSES.map((p) => [p, fresh()]));
    const custom: KeyProvider = {
      name: 'secret-manager',
      load: async (purpose, signal) => {
        expect(signal.aborted).toBe(false);
        calls.push(purpose);
        await new Promise((r) => setTimeout(r, 5));
        return { active: { id: `${purpose}-v3`, key: store.get(purpose)! }, retired: [] };
      },
    };
    const keys = await loadDeploymentKeys(custom, 1000);
    expect(calls.sort()).toEqual([...KEY_PURPOSES].sort());
    expect(keys.provider).toBe('secret-manager');
    expect(keys.requestState.active.id).toBe('requestState-v3');
    expect(keys.webhook.active.key).toEqual(store.get('webhook'));
    expect(keys.webhook.active.key).not.toBe(store.get('webhook'));
    const unnamed = await loadDeploymentKeys({ name: '', load: async () => goodRing() });
    expect(unnamed.provider).toBe('unnamed');
  });

  it('KP-7: the public entry exports both providers', () => {
    expect(publicApi.configKeyProvider).toBe(configKeyProvider);
    expect(publicApi.fileKeyProvider).toBe(fileKeyProvider);
  });
});

// ─── EVD-3: the fifth purpose, principal (19-05) ───────────────────────────────

describe('EVD-3: the principal key (board Q6b; 19-FORMAT-DRAFT §4, §11.1)', () => {
  const REFUSAL = 'MCPack: config.keys needs a principal key (keys.principal): it keys the pseudonyms in evidence.';
  const withoutPrincipal = (): DeploymentKeysConfig => {
    const { principal: _principal, ...four } = configKeys();
    return four as DeploymentKeysConfig;
  };

  it('EVD-3: keys without a principal key are refused at startup, as config fields, a Phase 18 key file, a provider, and through the public entry', async () => {
    expect(KEY_PURPOSES).toEqual(['request', 'requestState', 'content', 'webhook', 'principal']);
    expect(() => configKeyProvider(withoutPrincipal())).toThrow(REFUSAL);
    // The shape refusals name all five purposes.
    expect(() => configKeyProvider(null as never)).toThrow(
      'MCPack: config.keys must be an object with request, requestState, content, webhook and principal keys.',
    );
    await expect(loadDeploymentKeys(fileKeyProvider({ path: keyFile('[]') }))).rejects.toThrow(/failed to load/);
    await expect(fileKeyProvider({ path: keyFile('[]') }).load('request', new AbortController().signal)).rejects.toThrow(
      'MCPack: the key file must hold a JSON object with request, requestState, content, webhook and principal.',
    );
    // A Phase 18 key file names four purposes: refused with the same text, not the provider's generic one.
    const phase18 = JSON.parse(fileJson()) as Record<string, unknown>;
    delete phase18.principal;
    await expect(loadDeploymentKeys(fileKeyProvider({ path: keyFile(JSON.stringify(phase18)) }))).rejects.toThrow(REFUSAL);
    // A provider that has no principal ring.
    const vault: KeyProvider = { name: 'vault', load: async (purpose) => (purpose === 'principal' ? undefined : goodRing()) as KeyRing };
    await expect(loadDeploymentKeys(vault)).rejects.toThrow(REFUSAL);
    await expect(loadDeploymentKeys({ name: 'vault', load: async (p) => (p === 'principal' ? null : goodRing()) as unknown as KeyRing })).rejects.toThrow(REFUSAL);
    // Through the public entry, at startup.
    await expect(
      publicApi.createMCPackServer({
        name: 'k', version: '1', allowAll: true, keys: withoutPrincipal(),
        tools: [{ name: 'echo', inputSchema: { type: 'object', properties: {} }, handler: () => 'ok' }],
      }),
    ).rejects.toThrow(REFUSAL);
  });

  it('EVD-3: a key file with the principal key loads; it must not share bytes with another purpose', async () => {
    const keys = await loadDeploymentKeys(fileKeyProvider({ path: keyFile(fileJson()) }));
    expect(keys.principal.active.id).toBe('p1');
    expect(keys.principal.active.checkValue).not.toBe(keys.content.active.checkValue);
    const cfg = configKeys();
    const shared = { ...cfg, principal: { active: { id: 'pr-1', key: cfg.webhook.active.key } } };
    await expect(loadDeploymentKeys(configKeyProvider(shared))).rejects.toThrow(
      'MCPack: key provider "config": the webhook and principal keys must use different key bytes, but keys "wh-1" and "pr-1" are the same. Give each purpose its own key.',
    );
  });
});

// ─── Review round 1, batch B (R1-B) ─────────────────────────────────────────────

describe('review round 1 (R1-B)', () => {
  it('R1-B-5, as 19-15 changed it: retired content keys load (D-18-43 lifted, board Q5 (a)); retiredRing keys only what it names', async () => {
    const cfg = configKeys();
    const old = fresh();
    cfg.content.retired = [{ id: 'ct-0', key: old }];
    const keys = await loadDeploymentKeys(configKeyProvider(cfg));
    expect(keys.content.retired.map((k) => k.id)).toEqual(['ct-0']);
    expect(keys.content.byId('ct-0')?.key).toEqual(old);
    // A ring for reads of carried items: the retired key as its active one, nothing else.
    const ring = retiredRing(keys.content, 'ct-0')!;
    expect(ring.active.id).toBe('ct-0');
    expect(ring.retired).toEqual([]);
    expect([ring.byId('ct-0')?.id, ring.byId(keys.content.active.id)]).toEqual(['ct-0', undefined]);
    expect(retiredRing(keys.content, keys.content.active.id)).toBeUndefined();
    // Retired keys of the other purposes still load.
    expect(keys.request.retired.map((k) => k.id)).toEqual(['req-1']);
  });

  it('R1-B-12: two purposes sharing key bytes are refused at load, active or retired, naming purposes and key IDs only', async () => {
    const shared = fresh();
    const text = Buffer.from(shared).toString('base64');
    const cases: [(cfg: DeploymentKeysConfig) => void, RegExp][] = [
      [(cfg) => { cfg.webhook.active.key = shared; cfg.content.active.key = text; }, /content and webhook keys.*"ct-1".*"wh-1"/],
      [(cfg) => { cfg.requestState.active.key = shared; cfg.request.retired = [{ id: 'req-1', key: shared }]; }, /request and requestState keys.*"req-1".*"rs-1"/],
    ];
    for (const [change, message] of cases) {
      const cfg = configKeys();
      change(cfg);
      let error: unknown;
      try {
        await loadDeploymentKeys(configKeyProvider(cfg));
      } catch (e) {
        error = e;
      }
      expect(String(error)).toMatch(message);
      expect(String(error)).not.toContain(text);
      expect(String(error)).not.toContain(keyCheckValue(shared));
    }
    // The same bytes twice within one purpose (active and retired) is not this refusal.
    const cfg = configKeys();
    cfg.request.retired = [{ id: 'req-1', key: cfg.request.active.key }];
    expect((await loadDeploymentKeys(configKeyProvider(cfg))).request.retired).toHaveLength(1);
  });
});

// ─── KI: mcpack keys init (20-12b; 20-CONTRACTS-DRAFT §5.3) ─────────────────────

describe('KI: mcpack keys init (20-CONTRACTS-DRAFT §5.3)', () => {
  /** `mcpack keys init` in process: its exit code and both streams. */
  async function keysInit(...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    let stdout = '';
    let stderr = '';
    const code = await runMcpackCli(['keys', 'init', ...args], {
      stdout: { write: (text: string) => (stdout += text) },
      stderr: { write: (text: string) => (stderr += text) },
    });
    return { code, stdout, stderr };
  }

  const PING: BuildToolDefinition[] = [
    { name: 'ping', description: 'Ping', inputSchema: { type: 'object', properties: {} }, handler: () => 'pong' },
  ] as BuildToolDefinition[];
  const PING_RULEBOOK = { version: 1, tools: { ping: { needsPlan: false } }, planApproverRole: 'approver', planCaps: {} } as Rulebook;

  it('KI-1: the key file keys init writes loads through fileKeyProvider and starts a durable deployment', async () => {
    const home = mkdtempSync(join(dir, 'ki1-'));
    const path = join(home, 'keys.json');
    const written = await keysInit(path);
    expect([written.code, written.stderr]).toEqual([0, '']);

    // fileKeyProvider accepts the file as written: five purposes, the signed key IDs, 32-byte keys.
    const keys = await loadDeploymentKeys(fileKeyProvider({ path }));
    expect(KEY_PURPOSES.map((purpose) => keys[purpose].active.id)).toEqual(['r1', 's1', 'c1', 'w1', 'p1']);
    expect(KEY_PURPOSES.every((purpose) => keys[purpose].active.key.length === 32 && keys[purpose].retired.length === 0)).toBe(true);

    // A deployment with a rulebook, a manifest and a journal starts on it, and its evidence is keyed by c1 and p1.
    const manifest = join(home, 'manifest.json');
    writeFileSync(
      manifest,
      JSON.stringify({
        mcpackManifest: 1, deployment: { id: 'keys-init', generation: 1 }, evidence: { profile: 'facts' }, hooks: {}, rulebook: PING_RULEBOOK,
        tools: PING.map((tool) => manifestToolEntry(tool, 'local')),
      }),
    );
    const started = await startAssembled(
      assemble(
        {
          roles: { agent: { tools: '*' }, approver: { tools: '*' } },
          defaultRole: 'agent',
          keys: fileKeyProvider({ path }),
          manifest: { file: manifest, hash: loadManifest(manifest).hash },
          journal: { dir: join(home, 'journal'), fsyncProbe: 'off' },
        },
        {
          ...createBuildBackend(PING),
          serverInfo: { name: 'keys-init', version: '1.0.0' },
          journalIo: { allowTmpfsForTests: true, probe: async () => 'blocked' },
        },
      ),
    );
    try {
      const result = await started.gate.callTool(started.stdioPrincipal, 'ping', {}, new AbortController().signal);
      expect(result.isError).not.toBe(true);
      const records = (await started.journal!.store()!.readAfter(0, { limit: 1_000 }))
        .filter((r): r is Extract<JournalRecord, { kind: 'evidence' }> => r.kind === 'evidence')
        .map((r) => r.record);
      expect(records.length).toBeGreaterThan(0);
      expect(verifyEvidenceChain(records, { setting: { alg: 'sha384', contentKeyId: 'c1', principalKeyId: 'p1' } }).ok).toBe(true);
    } finally {
      started.handle.destroy();
      await started.journal?.close();
    }
  }, 30_000);
});
