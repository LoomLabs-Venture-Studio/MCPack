import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, it, expect } from 'vitest';
import { createBuildBackend } from '../src/backend.js';
import type { BuildToolDefinition } from '../src/backend.js';
import {
  RESERVED_ARGUMENTS,
  canonicalise,
  fieldPath,
  findLoneSurrogate,
  parseStrict,
  stripMcpackMeta,
  stripReserved,
} from '../src/canonical.js';
import type { StrictSchema } from '../src/canonical.js';
import { loadManifest, manifestToolEntry } from '../src/manifest/manifest.js';
import type { Rulebook } from '../src/rulebook/types.js';
import { assembleEnforcing } from './support/enforce.js';
import { createTestMemoryStateStore } from '../src/state/test-only.js';
import type { MCPackConfig } from '../src/types.js';

const REFUND: StrictSchema = {
  type: 'object',
  properties: {
    payment_id: { type: 'string' },
    amount: { type: 'integer', minimum: 0 },
    ratio: { type: 'number', exclusiveMinimum: 0, exclusiveMaximum: 1 },
    cap: { type: 'number', maximum: 10 },
    mode: { enum: ['full', 'partial'] },
    force: { type: 'boolean' },
    tags: { type: 'array', items: { type: 'string' } },
    meta: { type: 'object', properties: { note: { type: ['string', 'null'] } } },
    free: { type: 'object' },
  },
  required: ['payment_id'],
};

const ok = (raw: unknown) => parseStrict(REFUND, raw);

// ─── RS-5: type confusion ──────────────────────────────────────────────────────

describe('parseStrict', () => {
  it.each([
    ['a string number', { payment_id: 'p', amount: '100' }, 'wrong_type'],
    ['NaN', { payment_id: 'p', cap: Number.NaN }, 'not_finite'],
    ['Infinity', { payment_id: 'p', cap: Number.POSITIVE_INFINITY }, 'not_finite'],
    ['-1 where minimum is 0', { payment_id: 'p', amount: -1 }, 'out_of_range'],
    ['2^53', { payment_id: 'p', amount: 2 ** 53 }, 'unsafe_integer'],
    ['-(2^53) as a number', { payment_id: 'p', cap: -(2 ** 53) }, 'unsafe_integer'],
    ['a fraction for an integer', { payment_id: 'p', amount: 1.5 }, 'wrong_type'],
    ['an unknown key', { payment_id: 'p', extra: 1 }, 'unknown_key'],
    ['an inherited name as key', { payment_id: 'p', toString: 1 }, 'unknown_key'],
    ['a nested unknown key', { payment_id: 'p', meta: { other: 1 } }, 'unknown_key'],
    ['a constructor key', { payment_id: 'p', constructor: 1 }, 'forbidden_key'],
    ['a nested prototype key', { payment_id: 'p', free: { prototype: 1 } }, 'forbidden_key'],
    ['a missing required key', { amount: 1 }, 'missing_required'],
    ['a number for a string', { payment_id: 7 }, 'wrong_type'],
    ['"true" for a boolean', { payment_id: 'p', force: 'true' }, 'wrong_type'],
    ['a value outside the enum', { payment_id: 'p', mode: 'half' }, 'not_in_enum'],
    ['a ratio at the exclusive minimum', { payment_id: 'p', ratio: 0 }, 'out_of_range'],
    ['a ratio at the exclusive maximum', { payment_id: 'p', ratio: 1 }, 'out_of_range'],
    ['a cap above the maximum', { payment_id: 'p', cap: 11 }, 'out_of_range'],
    ['a number inside a string array', { payment_id: 'p', tags: ['a', 1] }, 'wrong_type'],
    ['undefined, which is not JSON', { payment_id: 'p', free: { x: undefined } }, 'wrong_type'],
    ['a bigint', { payment_id: 'p', free: { x: 1n } }, 'wrong_type'],
  ] as const)('RS-5: %s is refused', (_label, raw, reason) => {
    expect(ok(raw)).toEqual({ ok: false, reason });
  });

  it('RS-5: non-objects are refused', () => {
    for (const raw of [null, undefined, [], 'x', 1]) expect(ok(raw)).toEqual({ ok: false, reason: 'not_object' });
  });

  it('RS-5: nesting past 64 levels is refused', () => {
    let deep: unknown = 1;
    for (let i = 0; i < 70; i++) deep = { a: deep };
    expect(parseStrict({ type: 'object' }, deep)).toEqual({ ok: false, reason: 'too_deep' });
  });

  it('RS-5: valid arguments become null-prototype copies at every level', () => {
    const raw = { payment_id: 'p', amount: 0, ratio: 0.5, mode: 'full', force: false, tags: ['a'], meta: { note: null }, free: { any: { thing: [1] } } };
    const result = ok(raw);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(Object.getPrototypeOf(result.args)).toBeNull();
    expect(Object.getPrototypeOf(result.args.meta)).toBeNull();
    expect(Object.getPrototypeOf((result.args.free as Record<string, unknown>).any)).toBeNull();
    expect(result.args).not.toBe(raw);
    expect(canonicalise(result.args)).toBe(canonicalise(raw));
    // A schema with no type accepts any JSON value; an integer passes as a number.
    expect(parseStrict({ properties: { v: {} } }, { v: 'x' }).ok).toBe(true);
    expect(parseStrict({ properties: { v: { type: 'number' } } }, { v: 3 }).ok).toBe(true);
  });

  it('does not swallow unexpected errors', () => {
    const raw = { payment_id: 'p' };
    Object.defineProperty(raw, 'payment_id', { enumerable: true, get: () => { throw new Error('boom'); } });
    expect(() => ok(raw)).toThrow('boom');
  });
});

// ─── RS-6: canonical form ──────────────────────────────────────────────────────

/** Small seeded PRNG (mulberry32) so the property test is reproducible. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomValue(next: () => number, depth: number): unknown {
  const pick = Math.floor(next() * (depth > 3 ? 5 : 7));
  switch (pick) {
    case 0: return null;
    case 1: return next() < 0.5;
    case 2: return Math.floor((next() - 0.5) * 1e6);
    case 3: return (next() - 0.5) * 1e3;
    case 4: return `s${Math.floor(next() * 1e4)}é"\\`;
    case 5: return Array.from({ length: Math.floor(next() * 4) }, () => randomValue(next, depth + 1));
    default: {
      const out: Record<string, unknown> = {};
      for (let i = Math.floor(next() * 5); i > 0; i--) out[`k${Math.floor(next() * 20)}`] = randomValue(next, depth + 1);
      return out;
    }
  }
}

/** The same value with every object's keys inserted in a shuffled order. */
function shuffleKeys(value: unknown, next: () => number): unknown {
  if (Array.isArray(value)) return value.map((item) => shuffleKeys(item, next));
  if (typeof value !== 'object' || value === null) return value;
  const entries = Object.entries(value);
  for (let i = entries.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    [entries[i], entries[j]] = [entries[j]!, entries[i]!];
  }
  const out: Record<string, unknown> = {};
  for (const [key, item] of entries) out[key] = shuffleKeys(item, next);
  return out;
}

describe('canonicalise', () => {
  it('RS-6: sorted keys, no whitespace', () => {
    expect(canonicalise({ b: 1, a: [true, null, 'x'], c: { z: 1, y: 2 } })).toBe('{"a":[true,null,"x"],"b":1,"c":{"y":2,"z":1}}');
    expect(canonicalise(Object.assign(Object.create(null) as object, { b: 2, a: 1 }))).toBe('{"a":1,"b":2}');
  });

  it('RS-6: the canonical form is stable under key order and round-trips (property test, 500 cases)', () => {
    const next = rng(18_01);
    for (let i = 0; i < 500; i++) {
      const value = randomValue(next, 0);
      const form = canonicalise(value);
      expect(canonicalise(shuffleKeys(value, next))).toBe(form);
      expect(canonicalise(JSON.parse(form))).toBe(form);
      expect(form).not.toMatch(/[\n\t]|": |, "/);
    }
  });

  it('RS-6: non-JSON values are refused, each with one fixed text that carries none of the input', () => {
    const cases: readonly (readonly [unknown, string])[] = [
      [undefined, 'a value of type undefined'],
      [Number.NaN, 'a non-finite number'],
      [Number.POSITIVE_INFINITY, 'a non-finite number'],
      [() => 1, 'a value of type function'],
      [Symbol('secret'), 'a value of type symbol'],
      [1n, 'a value of type bigint'],
      [{ secret: holed() }, 'an array with a hole'],
      [{ secret: new Date(0) }, 'an object that is not plain JSON data'],
      [{ secret: new Point() }, 'an object that is not plain JSON data'],
      [{ secret: undefined }, 'an object member whose value is undefined'],
      [`secret${LONE}`, 'a string with a lone (unpaired) UTF-16 surrogate'],
      [{ [`secret${LONE}`]: 1 }, 'a string with a lone (unpaired) UTF-16 surrogate'],
    ];
    for (const [bad, what] of cases) {
      const error = refusalOf(() => canonicalise(bad));
      expect(error).toBeInstanceOf(TypeError);
      expect(error.message).toBe(`MCPack: canonical JSON (RFC 8785) refuses ${what}.`);
    }
  });
});

/** An array with a hole in the middle. */
function holed(): unknown[] {
  const out = [1, 2, 3];
  delete out[1];
  return out;
}

class Point {
  readonly x = 1;
}

/** A lone (unpaired) high surrogate and a lone low one, built without a raw character in this file. */
const LONE = String.fromCharCode(0xd800);
const LOW = String.fromCharCode(0xdc00);
/** A valid pair (U+1F600). */
const EMOJI = String.fromCodePoint(0x1f600);

/** What `fn` throws, which must be an Error. */
function refusalOf(fn: () => unknown): Error {
  try {
    fn();
  } catch (error: unknown) {
    return error as Error;
  }
  throw new Error('expected a refusal');
}

const refuses = (what: string): string => `MCPack: canonical JSON (RFC 8785) refuses ${what}.`;

describe('canonicalise: the one canonicaliser (D-20-16)', () => {
  it('an undefined member is refused by default and left out with { undefinedMembers: "omit" }, the journal form', () => {
    const value = { b: undefined, a: [{ c: undefined, d: 1 }] };
    expect(() => canonicalise(value)).toThrow(refuses('an object member whose value is undefined'));
    expect(() => canonicalise(value, { undefinedMembers: 'refuse' })).toThrow(refuses('an object member whose value is undefined'));
    expect(canonicalise(value, { undefinedMembers: 'omit' })).toBe('{"a":[{"d":1}]}');
    // Without one, the form is the same either way.
    const plain = { b: 2, a: [true, null, 'x', { z: -0, y: 1e21 }] };
    expect(canonicalise(plain, { undefinedMembers: 'omit' })).toBe(canonicalise(plain));
    expect(canonicalise(plain)).toBe('{"a":[true,null,"x",{"y":1e+21,"z":0}],"b":2}');
  });

  it('omitting changes nothing else: holes, non-plain objects, an undefined element, and a lone surrogate in an omitted name', () => {
    const cases: readonly (readonly [unknown, string])[] = [
      [holed(), 'an array with a hole'],
      [{ at: [new Map()] }, 'an object that is not plain JSON data'],
      [[undefined], 'a value of type undefined'],
      // The name is read first, so a lone surrogate in it is refused even when the member is left out.
      [{ [`k${LONE}`]: undefined }, 'a string with a lone (unpaired) UTF-16 surrogate'],
    ];
    for (const [bad, what] of cases) {
      expect(() => canonicalise(bad, { undefinedMembers: 'omit' })).toThrow(refuses(what));
      expect(() => canonicalise(bad)).toThrow(TypeError);
    }
  });

  it('findLoneSurrogate: the first lone surrogate in canonical order, as a path; pairs pass and non-plain objects are not searched', () => {
    expect(findLoneSurrogate({ a: ['x', EMOJI, `${LONE}${LOW}`], b: { c: 1 }, [EMOJI]: null })).toBeUndefined();
    expect(findLoneSurrogate(`x${LONE}`)).toEqual({ path: [], inName: false });
    // Members by name (a before z), array elements in order.
    expect(findLoneSurrogate({ z: LONE, a: [0, { b: `x${LOW}` }] })).toEqual({ path: ['a', 1, 'b'], inName: false });
    // In a name: the path ends at the object holding the member, and the name comes before its value.
    expect(findLoneSurrogate({ tools: { [`echo${LONE}`]: LOW } })).toEqual({ path: ['tools'], inName: true });
    // Not plain data: not searched (canonicalise refuses it whole).
    expect(findLoneSurrogate({ at: Object.assign(Object.create({}) as object, { x: LONE }), when: new Date(0) })).toBeUndefined();
    // A cycle is walked once.
    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic.self = cyclic;
    expect(findLoneSurrogate(cyclic)).toBeUndefined();
    cyclic.z = [LONE];
    const found = findLoneSurrogate(cyclic);
    expect(found).toEqual({ path: ['z', 0], inName: false });
    expect(Object.isFrozen(found!.path)).toBe(true);
  });

  it('fieldPath: a dot before a plain name, brackets around an index or any other name', () => {
    expect(fieldPath('config.rulebook', [])).toBe('config.rulebook');
    expect(fieldPath('manifest', ['rulebook', 'tools', 'issue_refund', 'target', 'pattern'])).toBe(
      'manifest.rulebook.tools.issue_refund.target.pattern',
    );
    expect(fieldPath('manifest', ['tools', 0, 'name'])).toBe('manifest.tools[0].name');
    expect(fieldPath('x', ['a-b', '', '0', '$ok', '_1', 'é'])).toBe('x["a-b"][""]["0"].$ok._1["é"]');
  });
});

// ─── Startup: a lone surrogate in configuration is refused by its field ───────

const TOOLS: BuildToolDefinition[] = [
  {
    name: 'echo',
    inputSchema: { type: 'object', properties: { text: { type: 'string', description: 'What to echo' } } },
    handler: (args) => String((args as { text?: unknown }).text),
  },
];

const RULEBOOK: Rulebook = {
  version: 1,
  planApproverRole: 'agent',
  planCaps: {},
  tools: { echo: { needsPlan: false, effect: 'echo' } },
};

const startupKeys = {
  name: 'test',
  load: async (purpose: string) => ({ active: { id: `${purpose}-1`, key: createHash('sha256').update(purpose).digest() }, retired: [] }),
};

const startupInput = (tools: readonly BuildToolDefinition[]) => ({
  ...createBuildBackend(tools),
  serverInfo: { name: 'canonical', version: '1.0.0' },
  store: createTestMemoryStateStore(),
});

const ISSUER = { issuer: 'https://issuer.example', namespace: 'ns', tenant: 'single', person: { claim: 'oid' } };

/** The startup refusal of `config`; it never carries a lone surrogate, so never the value. */
function startupRefusal(config: MCPackConfig, tools: readonly BuildToolDefinition[] = TOOLS): string {
  const { message } = refusalOf(() => assembleEnforcing(config, startupInput(tools)));
  expect(message).not.toMatch(/\p{Cs}/u);
  return message;
}

/** The refusal of a string at `path` (rulebook, manifest, roles, identity). */
const refusedAt = (path: string): string =>
  `MCPack: ${path} has a lone (unpaired) UTF-16 surrogate, which canonical JSON (RFC 8785) refuses.`;

describe('startup: a lone surrogate in configuration is refused by the field holding it, never its value (D-20-16)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcpack-canonical-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const roles = { agent: { tools: '*' as const } };

  it('config.rulebook: a string or a key; a pair starts', () => {
    const effect = (text: string): Rulebook => ({ ...RULEBOOK, tools: { echo: { needsPlan: false, effect: text } } });
    expect(startupRefusal({ roles, keys: startupKeys, rulebook: effect(`echo ${LONE}`) })).toBe(
      'MCPack: config.rulebook.tools.echo.effect has a string with a lone (unpaired) UTF-16 surrogate, which canonical JSON (RFC 8785) refuses.',
    );
    const keyed = { ...RULEBOOK, tools: { [`echo${LOW}`]: { needsPlan: false, effect: 'echo' } } } as Rulebook;
    expect(startupRefusal({ roles, keys: startupKeys, rulebook: keyed })).toBe(
      'MCPack: config.rulebook.tools has a key with a lone (unpaired) UTF-16 surrogate, which canonical JSON (RFC 8785) refuses.',
    );
    assembleEnforcing({ roles, keys: startupKeys, rulebook: effect(`echo ${EMOJI}`) }, startupInput(TOOLS)).handle.destroy();
  });

  it('the manifest file: a string or a key, at load and at startup; text that doesn\'t parse to it keeps the file-level refusal', () => {
    const write = (name: string, text: string): string => {
      const file = join(dir, name);
      writeFileSync(file, text);
      return file;
    };
    const doc = (rulebook: unknown) => ({
      mcpackManifest: 1,
      deployment: { id: 'canonical', generation: 1 },
      evidence: { profile: 'facts' },
      hooks: {},
      rulebook,
      tools: TOOLS.map((tool) => manifestToolEntry(tool, 'local')),
    });
    const inFile = (file: string): string => ` (in the manifest file ${JSON.stringify(file)}).`;
    const escape = 'escape, which canonical JSON (RFC 8785) refuses';
    // JSON.stringify writes a lone surrogate as its escape, so each file is plain ASCII, as on disk.
    const inString = write('string.json', JSON.stringify(doc({ ...RULEBOOK, tools: { echo: { needsPlan: false, effect: `echo ${LONE}` } } })));
    const stringRefusal = `MCPack: manifest.rulebook.tools.echo.effect has a string with a lone (unpaired) UTF-16 surrogate ${escape}${inFile(inString)}`;
    expect(refusalOf(() => loadManifest(inString)).message).toBe(stringRefusal);
    const hash = `sha384:${'0'.repeat(96)}` as const;
    expect(startupRefusal({ roles, keys: startupKeys, manifest: { file: inString, hash } })).toBe(stringRefusal);
    const inKey = write('key.json', JSON.stringify(doc({ ...RULEBOOK, tools: { [`echo${LOW}`]: { needsPlan: false, effect: 'echo' } } })));
    expect(refusalOf(() => loadManifest(inKey)).message).toBe(
      `MCPack: manifest.rulebook.tools has a key with a lone (unpaired) UTF-16 surrogate ${escape}${inFile(inKey)}`,
    );
    const inTools = { ...doc(RULEBOOK), tools: [{ ...manifestToolEntry(TOOLS[0]!, 'local'), name: `echo${LONE}` }] };
    const inToolName = write('tool-name.json', JSON.stringify(inTools));
    expect(refusalOf(() => loadManifest(inToolName)).message).toBe(
      `MCPack: manifest.tools[0].name has a string with a lone (unpaired) UTF-16 surrogate ${escape}${inFile(inToolName)}`,
    );
    // Text that isn't JSON, or a duplicate key whose last value has no lone surrogate: no field to name.
    const fileLevel = (file: string): string =>
      `MCPack: the manifest file ${JSON.stringify(file)} has a string with a lone (unpaired) UTF-16 surrogate escape, which canonical JSON (RFC 8785) refuses.`;
    const notJson = write('not-json.json', `{"mcpackManifest":${JSON.stringify(LONE)},}`);
    expect(refusalOf(() => loadManifest(notJson)).message).toBe(fileLevel(notJson));
    const hidden = write('hidden.json', `{"mcpackManifest":${JSON.stringify(LONE)},"mcpackManifest":1}`);
    expect(refusalOf(() => loadManifest(hidden)).message).toBe(fileLevel(hidden));
  });

  it('a served tool\'s inputSchema, when the manifest pins it: a string or a key, at startup', () => {
    const file = join(dir, 'pins.json');
    writeFileSync(
      file,
      JSON.stringify({
        mcpackManifest: 1,
        deployment: { id: 'canonical', generation: 1 },
        evidence: { profile: 'facts' },
        hooks: {},
        rulebook: null,
        tools: TOOLS.map((tool) => manifestToolEntry(tool, 'local')),
      }),
    );
    const { hash } = loadManifest(file);
    const withSchema = (properties: Record<string, unknown>): BuildToolDefinition[] => [
      { ...TOOLS[0]!, inputSchema: { type: 'object', properties } },
    ];
    const pinned = { roles, keys: startupKeys, manifest: { file, hash } };
    const suffix = ', which canonical JSON (RFC 8785) refuses, so the manifest can\'t pin it.';
    expect(startupRefusal(pinned, withSchema({ text: { type: 'string', description: `What ${LONE}` } }))).toBe(
      `MCPack: tool "echo" has a string with a lone (unpaired) UTF-16 surrogate at inputSchema.properties.text.description${suffix}`,
    );
    expect(startupRefusal(pinned, withSchema({ [`text${LOW}`]: { type: 'string' } }))).toBe(
      `MCPack: tool "echo" has a key with a lone (unpaired) UTF-16 surrogate at inputSchema.properties${suffix}`,
    );
    // The same tools as pinned: it starts.
    assembleEnforcing(pinned, startupInput(TOOLS)).handle.destroy();
  });

  it('identity: a trusted issuer\'s claims, person claim, tenant claim and resolver version', () => {
    const withIssuer = (over: Record<string, unknown>): MCPackConfig =>
      ({ roles: { agent: { tools: ['echo'] } }, identity: { issuers: [{ ...ISSUER, ...over }] } }) as MCPackConfig;
    const of = ' of issuer "https://issuer.example"';
    expect(startupRefusal(withIssuer({ claims: ['email', `grp${LONE}`] }))).toBe(refusedAt(`identity.issuers[0].claims[1]${of}`));
    expect(startupRefusal(withIssuer({ person: { claim: `oid${LOW}` } }))).toBe(refusedAt(`identity.issuers[0].person.claim${of}`));
    expect(startupRefusal(withIssuer({ tenant: { claim: `tid${LONE}` } }))).toBe(refusedAt(`identity.issuers[0].tenant.claim${of}`));
    expect(startupRefusal(withIssuer({ person: { resolver: () => 'p', version: `v${LONE}` } }))).toBe(
      refusedAt(`identity.issuers[0].person.version${of}`),
    );
  });

  it('role mapping: a condition string, a scope and a claim value', () => {
    const rule = (when: Record<string, unknown>): MCPackConfig =>
      ({
        roles: { agent: { tools: ['echo'] } },
        identity: { issuers: [{ ...ISSUER, claims: ['grp'] }] },
        roleMapping: [{ when: {}, role: 'agent' }, { when, role: 'agent' }],
      }) as MCPackConfig;
    for (const field of ['issuer', 'tenant', 'subject']) {
      expect(startupRefusal(rule({ [field]: `x${LONE}` }))).toBe(refusedAt(`config.roleMapping[1].when.${field}`));
    }
    expect(startupRefusal(rule({ scopesAny: ['read', `write${LOW}`] }))).toBe(refusedAt('config.roleMapping[1].when.scopesAny[1]'));
    expect(startupRefusal(rule({ claims: { grp: `admins${LONE}` } }))).toBe(refusedAt('config.roleMapping[1].when.claims.grp'));
  });

  it('roles: a role name, a tools entry, an inherits entry and a v1 list entry', () => {
    expect(startupRefusal({ roles: { [`agent${LONE}`]: { tools: ['echo'] } } })).toBe(
      'MCPack: a role name in config.roles has a lone (unpaired) UTF-16 surrogate, which canonical JSON (RFC 8785) refuses. Rename the role.',
    );
    expect(startupRefusal({ roles: { agent: { tools: ['echo', `x${LOW}`] } } })).toBe(refusedAt('config.roles.agent.tools[1]'));
    expect(startupRefusal({ roles: { base: { tools: ['echo'] }, agent: { inherits: [`base${LONE}`], tools: [] } } })).toBe(
      refusedAt('config.roles.agent.inherits[0]'),
    );
    expect(startupRefusal({ roles: { agent: [`echo${LONE}`] } })).toBe(refusedAt('config.roles.agent[0]'));
  });
});

// ─── Stripping ─────────────────────────────────────────────────────────────────

describe('stripping', () => {
  it('CB-6 (strip): plan_handle and hold_id never pass; other keys do, and the input is unchanged', () => {
    expect(RESERVED_ARGUMENTS).toEqual(['plan_handle', 'hold_id']);
    const args = { plan_handle: 'pln_x', hold_id: 'hold_y', amount: 5, nested: { plan_handle: 'kept' } };
    const out = stripReserved(args);
    expect(Object.getPrototypeOf(out)).toBeNull();
    expect({ ...out }).toEqual({ amount: 5, nested: { plan_handle: 'kept' } });
    expect(args.plan_handle).toBe('pln_x');
  });

  it('RA-11 (strip): every caller _meta key under mcpack/ is removed', () => {
    const meta = { 'mcpack/idempotency-key': 'k', 'mcpack/execution-id': 'e', 'mcpack/anything': 1, progressToken: 7, 'other/mcpack/x': 2 };
    const out = stripMcpackMeta(meta);
    expect(Object.getPrototypeOf(out)).toBeNull();
    expect({ ...out }).toEqual({ progressToken: 7, 'other/mcpack/x': 2 });
    expect(stripMcpackMeta(undefined)).toBeUndefined();
  });
});

// ─── Review round 1 (R1-A) ─────────────────────────────────────────────────────

describe('parseStrict: review round 1 (R1-A)', () => {
  const SCHEMA: StrictSchema = {
    type: 'object',
    properties: {
      kind: { const: 'refund' },
      nothing: { const: null },
      shape: { const: { a: [1, 'x'] } },
      code: { type: 'string', pattern: '^[A-Z]{3}$' },
      loose: { type: 'string', pattern: 'b' },
      note: { type: 'string', maxLength: 3 },
      never: false,
      anything: true,
      none: { type: 'array', items: false },
      where: { anyOf: [{ type: 'string' }, { type: 'null' }] },
      one: { oneOf: [{ type: 'integer' }, { type: 'string', maxLength: 2 }] },
      ambiguous: { oneOf: [{ type: 'number' }, { type: 'integer' }] },
      bounded: { type: 'integer', minimum: 0, maximum: 9 },
    },
  };
  const parse = (raw: unknown) => parseStrict(SCHEMA, raw);

  it('R1-A-12: const, pattern and maxLength are enforced; a false sub-schema refuses any value (D-18-40)', () => {
    const accepted: Record<string, unknown>[] = [
      { kind: 'refund' }, { nothing: null }, { shape: { a: [1, 'x'] } }, { code: 'ABC' }, { loose: 'abc' }, { note: 'héé' },
      { note: '\u{1F600}\u{1F600}\u{1F600}' }, { anything: { deep: [1] } }, { none: [] }, { bounded: 0 }, { bounded: 9 },
    ];
    for (const raw of accepted) expect([raw, parse(raw).ok]).toEqual([raw, true]);
    const refused: [Record<string, unknown>, string][] = [
      [{ kind: 'charge' }, 'not_const'], [{ nothing: 0 }, 'not_const'], [{ shape: { a: [1] } }, 'not_const'],
      [{ code: 'abc' }, 'pattern'], [{ code: 'ABCD' }, 'pattern'], [{ loose: 'a' }, 'pattern'],
      [{ note: 'four' }, 'too_long'], [{ note: '\u{1F600}'.repeat(4) }, 'too_long'],
      [{ never: 1 }, 'false_schema'], [{ never: null }, 'false_schema'], [{ none: [1] }, 'false_schema'],
      [{ bounded: -1 }, 'out_of_range'], [{ bounded: 10 }, 'out_of_range'],
    ];
    for (const [raw, reason] of refused) expect([raw, parse(raw)]).toEqual([raw, { ok: false, reason }]);
    // A pattern that only compiles without the u flag still applies; one that never compiles refuses every value.
    expect(parseStrict({ properties: { s: { type: 'string', pattern: '^a\\-b$' } } }, { s: 'a-b' }).ok).toBe(true);
    expect(parseStrict({ properties: { s: { type: 'string', pattern: '^a\\-b$' } } }, { s: 'ab' })).toEqual({ ok: false, reason: 'pattern' });
    expect(parseStrict({ properties: { s: { type: 'string', pattern: '(' } } }, { s: '(' })).toEqual({ ok: false, reason: 'pattern' });
    // pattern and maxLength apply to strings only.
    expect(parseStrict({ properties: { s: { pattern: '^x$', maxLength: 0 } } }, { s: 5 }).ok).toBe(true);
    // A const that is not JSON never matches.
    expect(parseStrict({ properties: { c: { const: Number.NaN } } }, { c: 1 })).toEqual({ ok: false, reason: 'not_const' });
    expect(parseStrict(false as unknown as StrictSchema, {})).toEqual({ ok: false, reason: 'false_schema' });
    expect(parseStrict(true as unknown as StrictSchema, { x: 1 }).ok).toBe(true);
  });

  it('R1-A-12: anyOf needs one branch to accept the value, oneOf exactly one (D-18-40)', () => {
    for (const where of ['', 'id=1', null]) expect(parse({ where }).ok).toBe(true);
    for (const where of [[], 0, {}, false]) expect(parse({ where })).toEqual({ ok: false, reason: 'wrong_type' });
    for (const one of [7, 'ab']) expect(parse({ one }).ok).toBe(true);
    for (const one of ['abc', 1.5, null]) expect(parse({ one })).toEqual({ ok: false, reason: 'wrong_type' });
    // 3 is both a number and an integer: two branches accept it, so oneOf refuses it.
    expect(parse({ ambiguous: 3 })).toEqual({ ok: false, reason: 'wrong_type' });
    expect(parse({ ambiguous: 3.5 }).ok).toBe(true);
    // The copy is still built from null-prototype objects.
    const objectOrNull: StrictSchema = { properties: { v: { anyOf: [{ type: 'object' }, { type: 'null' }] } } };
    const deep = parseStrict(objectOrNull, { v: { a: { b: 1 } } });
    expect(deep.ok && Object.getPrototypeOf(deep.args.v)).toBeNull();
    // An unexpected error inside a branch is not swallowed.
    const boom = {};
    Object.defineProperty(boom, 'x', { enumerable: true, get: () => { throw new Error('boom'); } });
    expect(() => parseStrict(objectOrNull, { v: boom })).toThrow('boom');
  });
});
