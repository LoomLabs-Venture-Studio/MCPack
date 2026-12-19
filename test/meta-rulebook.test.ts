/**
 * The rulebook's per-tool `meta` allow-list (21A-21a; contracts draft §3.3, MT-4): the startup check, the format
 * check of a value, the seal in the policy hash.
 */
import { describe, expect, it } from 'vitest';
import type { MetaKeyRule } from '../src/index.js';
import { checkMetaValue, compileMetaChars } from '../src/meta/rule-format.js';
import type { MetaFormatStats } from '../src/meta/rule-format.js';
import type { NormalisedRulebook } from '../src/rulebook/types.js';
import { MAX_META_RULES, normaliseRulebook, policyHash } from '../src/rulebook/validate.js';
import type { RoleConfig, ToolDefinition } from '../src/types.js';

const TOOLS: ToolDefinition[] = [
  { name: 'search', inputSchema: { type: 'object', properties: { q: { type: 'string', maxLength: 64 } }, required: ['q'] } },
  { name: 'set_flag', inputSchema: { type: 'object', properties: { name: { type: 'string', maxLength: 64 } }, required: ['name'] } },
];
const ROLES: RoleConfig = { r: { tools: '*' } };

function load(meta?: unknown, extra: Record<string, unknown> = {}): NormalisedRulebook {
  const rulebook = {
    version: 1,
    planCaps: { '*': { tools: {}, maxExpiresInSeconds: 3600 } },
    planApproverRole: 'r',
    tools: {
      search: { needsPlan: false },
      set_flag: { needsPlan: false, sideEffects: 'retryable', ...(meta === undefined ? {} : { meta }), ...extra },
    },
  };
  return normaliseRulebook(rulebook, { tools: TOOLS, roles: ROLES, mode: 'enforce', keys: true, warn: () => {} });
}

/** The message a startup check refuses with. */
function refusal(meta: unknown): string {
  try {
    load(meta);
  } catch (error: unknown) {
    return (error as Error).message;
  }
  return '';
}

describe('MT-4: the allow-list is checked at startup, naming the tool and the key', () => {
  it('accepts a well-formed list and keeps it, frozen, in the normalised rule', () => {
    const rb = load([
      { key: 'x-region', type: 'string', chars: 'a-z0-9-', maxBytes: 32 },
      { key: 'retries', type: 'integer', minimum: 0, maximum: 5 },
      { key: 'ratio', type: 'number', minimum: -1.5, maximum: 1.5 },
      { key: 'dry', type: 'boolean' },
    ]);
    const meta = rb.tools.set_flag!.meta!;
    expect(meta.map((r) => r.key)).toEqual(['x-region', 'retries', 'ratio', 'dry']);
    expect(Object.isFrozen(meta)).toBe(true);
    expect(Object.isFrozen(meta[0])).toBe(true);
    expect(meta[0]).toEqual({ chars: 'a-z0-9-', key: 'x-region', maxBytes: 32, type: 'string' });
    expect(rb.tools.search!.meta).toBeUndefined();
  });

  it('accepts 16 rules and refuses 17', () => {
    const rules = (n: number) => Array.from({ length: n }, (_, i) => ({ key: `k${i}`, type: 'boolean' }));
    expect(MAX_META_RULES).toBe(16);
    expect(load(rules(16)).tools.set_flag!.meta).toHaveLength(16);
    expect(refusal(rules(17))).toContain('has 17 rules; at most 16 are allowed');
  });

  it('names the tool and the key in each refusal', () => {
    const message = refusal([{ key: 'baggage', type: 'string' }]);
    expect(message).toContain('config.rulebook.tools["set_flag"].meta[0].key');
    expect(message).toContain('"baggage"');
  });

  it.each([
    ['baggage'],
    ['traceparent'],
    ['tracestate'],
    ['progressToken'],
  ])('refuses %s: it has a rule of its own', (key) => {
    expect(refusal([{ key, type: 'string' }])).toContain('has a rule of its own');
  });

  it.each([
    ['mcpack/x'],
    ['MCPack/x'],
    ['io.mcpack/x'],
    ['mcpack-idempotency-key'],
    ['io.modelcontextprotocol/related-task'],
    ['mcp/x'],
  ])('refuses %s: MCPack always strips it', (key) => {
    expect(refusal([{ key, type: 'string' }])).toContain('always strips');
  });

  it.each([['Traceparent'], ['BAGGAGE'], ['ProgressToken']])('refuses %s: a reserved name in any case', (key) => {
    expect(refusal([{ key, type: 'string' }])).toContain('has a rule of its own');
  });

  it('accepts a key that only resembles a reserved name (control)', () => {
    expect(load([{ key: 'x.traceparent-like', type: 'string' }]).tools.set_flag!.meta).toHaveLength(1);
  });

  it.each([[''], ['a b'], ['cl\u00e9'], ['x'.repeat(65)], ['\uFF0Fx'], ['a\u200Bb']])('refuses the key syntax %j', (key) => {
    expect(refusal([{ key, type: 'string' }])).not.toBe('');
  });

  it('accepts a 64-byte key', () => {
    expect(load([{ key: 'k'.repeat(64), type: 'string' }]).tools.set_flag!.meta).toHaveLength(1);
  });

  it('refuses a key listed twice', () => {
    expect(refusal([{ key: 'a', type: 'string' }, { key: 'a', type: 'boolean' }])).toContain('repeats the key "a"');
  });

  it('refuses a rule with a type outside the four, an unknown field, or no type', () => {
    expect(refusal([{ key: 'a', type: 'object' }])).toContain('.type must be one of');
    expect(refusal([{ key: 'a', type: 'string', pattern: 'x' }])).toContain('unknown key "pattern"');
    expect(refusal([{ key: 'a' }])).toContain('.type must be one of');
    expect(refusal('nope')).toContain('must be an array');
    expect(refusal(['nope'])).toContain('must be an object');
  });

  it('refuses chars that are malformed, empty, non-ASCII, not ascending, or on another type', () => {
    expect(refusal([{ key: 'a', type: 'string', chars: 'z-a' }])).toContain('not ascending');
    expect(refusal([{ key: 'a', type: 'string', chars: '' }])).toContain('is empty');
    expect(refusal([{ key: 'a', type: 'string', chars: 'aé' }])).toContain('not printable ASCII');
    expect(refusal([{ key: 'a', type: 'string', chars: 'a-é' }])).toContain('not printable ASCII');
    expect(refusal([{ key: 'a', type: 'string', chars: 'a\n' }])).toContain('not printable ASCII');
    expect(refusal([{ key: 'a', type: 'string', chars: 5 }])).toContain('must be a string');
    expect(refusal([{ key: 'a', type: 'integer', chars: 'a-z' }])).toContain('only for type "string"');
  });

  it('refuses maxBytes outside 1 to 1,024, or on another type', () => {
    expect(refusal([{ key: 'a', type: 'string', maxBytes: 0 }])).toContain('maxBytes');
    expect(refusal([{ key: 'a', type: 'string', maxBytes: 1025 }])).toContain('maxBytes');
    expect(refusal([{ key: 'a', type: 'string', maxBytes: 1.5 }])).toContain('maxBytes');
    expect(refusal([{ key: 'a', type: 'boolean', maxBytes: 5 }])).toContain('only for type "string"');
    expect(load([{ key: 'a', type: 'string', maxBytes: 1024 }]).tools.set_flag!.meta).toHaveLength(1);
    expect(load([{ key: 'a', type: 'string', maxBytes: 1 }]).tools.set_flag!.meta).toHaveLength(1);
  });

  it('refuses bounds that are not finite, are reversed, or sit on another type', () => {
    expect(refusal([{ key: 'a', type: 'number', minimum: Infinity }])).toContain('finite');
    expect(refusal([{ key: 'a', type: 'number', maximum: Number.NaN }])).toContain('finite');
    expect(refusal([{ key: 'a', type: 'number', minimum: '1' }])).toContain('finite');
    expect(refusal([{ key: 'a', type: 'integer', minimum: 5, maximum: 4 }])).toContain('minimum above its maximum');
    expect(refusal([{ key: 'a', type: 'string', minimum: 0 }])).toContain('only for type "integer" or "number"');
    expect(refusal([{ key: 'a', type: 'boolean', maximum: 0 }])).toContain('only for type "integer" or "number"');
    expect(load([{ key: 'a', type: 'integer', minimum: 3, maximum: 3 }]).tools.set_flag!.meta).toHaveLength(1);
  });
});

describe('MT-4: a value is checked against its key\'s format', () => {
  const rule = (r: Partial<MetaKeyRule> & Pick<MetaKeyRule, 'type'>): MetaKeyRule => ({ key: 'k', ...r });

  it('string: default is printable ASCII, 256 bytes', () => {
    const r = rule({ type: 'string' });
    expect(checkMetaValue(r, 'Hello, world ~!')).toBe(true);
    expect(checkMetaValue(r, '')).toBe(true);
    expect(checkMetaValue(r, 'x'.repeat(256))).toBe(true);
    expect(checkMetaValue(r, 'x'.repeat(257))).toBe(false);
    expect(checkMetaValue(r, 'tab\there')).toBe(false);
    expect(checkMetaValue(r, 'del\u007f')).toBe(false);
    expect(checkMetaValue(r, 'café')).toBe(false);
    expect(checkMetaValue(r, 5)).toBe(false);
  });

  it('string: chars lists single characters and ranges; a "-" first or last is itself', () => {
    const r = rule({ type: 'string', chars: 'a-c_-' });
    for (const ok of ['', 'abc', 'a_b-c', '---']) expect(checkMetaValue(r, ok), ok).toBe(true);
    for (const bad of ['d', 'A', 'a b', 'a.b']) expect(checkMetaValue(r, bad), bad).toBe(false);
    const lead = rule({ type: 'string', chars: '-a' });
    expect(checkMetaValue(lead, '-a-a')).toBe(true);
    expect(checkMetaValue(lead, 'b')).toBe(false);
    // "+--" is the range from "+" to "-": "+", "," and "-".
    const range = rule({ type: 'string', chars: '+--' });
    expect(checkMetaValue(range, '+,-')).toBe(true);
    expect(checkMetaValue(range, '.')).toBe(false);
  });

  it('string: maxBytes bounds the value; a lone surrogate or any non-ASCII character fails', () => {
    const r = rule({ type: 'string', maxBytes: 4 });
    expect(checkMetaValue(r, 'abcd')).toBe(true);
    expect(checkMetaValue(r, 'abcde')).toBe(false);
    expect(checkMetaValue(r, 'ab\ud800')).toBe(false);
    expect(checkMetaValue(r, '\udc00')).toBe(false);
    expect(checkMetaValue(r, '😀')).toBe(false);
    expect(checkMetaValue(rule({ type: 'string', maxBytes: 1024 }), 'x'.repeat(1024))).toBe(true);
    expect(checkMetaValue(rule({ type: 'string', maxBytes: 1024 }), 'x'.repeat(1025))).toBe(false);
  });

  it('integer: safe integers within the bounds, inclusive', () => {
    const r = rule({ type: 'integer', minimum: -2, maximum: 5 });
    for (const ok of [-2, 0, 5]) expect(checkMetaValue(r, ok), String(ok)).toBe(true);
    for (const bad of [-3, 6, 1.5, Number.NaN, Infinity, 2 ** 53, '1', true, null, undefined]) {
      expect(checkMetaValue(r, bad), String(bad)).toBe(false);
    }
    expect(checkMetaValue(rule({ type: 'integer' }), 2 ** 53 - 1)).toBe(true);
    expect(checkMetaValue(rule({ type: 'integer' }), -(2 ** 53 - 1))).toBe(true);
    expect(checkMetaValue(rule({ type: 'integer' }), 2 ** 53 + 2)).toBe(false);
  });

  it('number: finite numbers within the bounds; one bound alone', () => {
    const r = rule({ type: 'number', minimum: 0.5 });
    expect(checkMetaValue(r, 0.5)).toBe(true);
    expect(checkMetaValue(r, 1e300)).toBe(true);
    expect(checkMetaValue(r, 0.4999)).toBe(false);
    expect(checkMetaValue(r, Infinity)).toBe(false);
    expect(checkMetaValue(r, -Infinity)).toBe(false);
    expect(checkMetaValue(r, Number.NaN)).toBe(false);
    expect(checkMetaValue(rule({ type: 'number', maximum: 1 }), 1.0001)).toBe(false);
    expect(checkMetaValue(rule({ type: 'number', maximum: 1 }), -50)).toBe(true);
    expect(checkMetaValue(rule({ type: 'number' }), '5')).toBe(false);
  });

  it('boolean: exactly true or false', () => {
    const r = rule({ type: 'boolean' });
    expect(checkMetaValue(r, true)).toBe(true);
    expect(checkMetaValue(r, false)).toBe(true);
    for (const bad of [0, 1, 'true', null, undefined, {}, []]) expect(checkMetaValue(r, bad), String(bad)).toBe(false);
  });

  it('refuses objects and arrays for every type (scalars only in 2.0)', () => {
    for (const type of ['string', 'integer', 'number', 'boolean'] as const) {
      expect(checkMetaValue(rule({ type }), {})).toBe(false);
      expect(checkMetaValue(rule({ type }), ['a'])).toBe(false);
    }
  });

  it('chars is one linear pass: a 1,024-byte value costs at most 1,024 steps, and a failure stops early', () => {
    const r = rule({ type: 'string', chars: 'a-zA-Z0-9._-', maxBytes: 1024 });
    // A pattern that would make a backtracking engine blow up, as a value.
    const hostile = `${'a'.repeat(1023)}!`;
    const stats: MetaFormatStats = { steps: 0 };
    expect(checkMetaValue(r, hostile, stats)).toBe(false);
    expect(stats.steps).toBe(1024);
    const ok: MetaFormatStats = { steps: 0 };
    expect(checkMetaValue(r, 'a'.repeat(1024), ok)).toBe(true);
    expect(ok.steps).toBe(1024);
    const early: MetaFormatStats = { steps: 0 };
    expect(checkMetaValue(r, `!${'a'.repeat(1023)}`, early)).toBe(false);
    expect(early.steps).toBe(1);
    // Over the length bound: refused before any character is read.
    const over: MetaFormatStats = { steps: 0 };
    expect(checkMetaValue(r, 'a'.repeat(1025), over)).toBe(false);
    expect(over.steps).toBe(0);
  });

  it('compileMetaChars builds one table, once per rule (a second check reuses it)', () => {
    const table = compileMetaChars('a-c');
    expect(typeof table).toBe('object');
    expect(compileMetaChars('c-a')).toEqual(expect.any(String));
    const r = rule({ type: 'string', chars: 'a-c' });
    expect(checkMetaValue(r, 'abc')).toBe(true);
    expect(checkMetaValue(r, 'abc')).toBe(true);
    // A rule that skipped the startup check and is malformed allows nothing but the empty string.
    const broken = rule({ type: 'string', chars: 'z-a' });
    expect(checkMetaValue(broken, 'a')).toBe(false);
    expect(checkMetaValue(broken, 'a')).toBe(false);
    expect(checkMetaValue(broken, '')).toBe(true);
  });
});

describe('MT-4: sealed with the rulebook', () => {
  /** The policy hash of this file's rulebook without `meta`, computed on the phase branch before `meta` existed. */
  const BASE_HASH = 'sha384:cba255979a7e8c1d4a61a71bf8e20358ccbaa185ded56041e4bb6ae71ea1fda953454f620a0784d03e4126bddb28cdd5';

  it('a rulebook without meta hashes as before', () => {
    expect(policyHash(load())).toBe(BASE_HASH);
    // An empty list is no list.
    expect(policyHash(load([]))).toBe(BASE_HASH);
    expect(load([]).tools.set_flag!.meta).toBeUndefined();
    expect(Object.hasOwn(load().tools.set_flag!, 'meta')).toBe(false);
  });

  it('a change of meta changes the policy hash', () => {
    const a = policyHash(load([{ key: 'x', type: 'string' }]));
    expect(a).not.toBe(BASE_HASH);
    expect(policyHash(load([{ key: 'x', type: 'string' }]))).toBe(a);
    for (const other of [
      [{ key: 'y', type: 'string' }],
      [{ key: 'x', type: 'boolean' }],
      [{ key: 'x', type: 'string', maxBytes: 10 }],
      [{ key: 'x', type: 'string', chars: 'a-z' }],
      [{ key: 'x', type: 'string' }, { key: 'y', type: 'string' }],
    ]) {
      expect(policyHash(load(other)), JSON.stringify(other)).not.toBe(a);
    }
    expect(policyHash(load([{ key: 'a', type: 'integer', minimum: 1 }]))).not.toBe(
      policyHash(load([{ key: 'a', type: 'integer', minimum: 2 }])),
    );
  });

  it('is the same hash whatever order the rule\'s fields are written in', () => {
    const one = policyHash(load([{ key: 'x', type: 'string', chars: 'a-z', maxBytes: 9 }]));
    const two = policyHash(load([{ maxBytes: 9, chars: 'a-z', type: 'string', key: 'x' }]));
    expect(two).toBe(one);
  });
});
