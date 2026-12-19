/**
 * The `_meta` classifier (21A-21a; contracts draft §3.2, MT-1 and MT-3's classifier cases): every rule, in both modes.
 */
import { describe, expect, it } from 'vitest';
import { canonicalise } from '../src/canonical.js';
import { META_LIMITS } from '../src/contracts.js';
import type { GateMode } from '../src/contracts.js';
import { classify, relayableProgressToken } from '../src/meta/classify.js';
import type { MetaClassification, MetaRuleView } from '../src/meta/classify.js';
import {
  isAlwaysStrippedMetaKey,
  isMcpackFamilyKey,
  isMcpReservedKey,
  isValidMetaKeySyntax,
  SDK_RESERVED_META_KEYS,
} from '../src/meta/keys.js';
import type { MetaKeyRule } from '../src/rulebook/types.js';

const TRACEPARENT = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';
const TRACESTATE = 'congo=t61rcWkgMzE,rojo=00f067aa0ba902b7';

const ALLOW: MetaKeyRule[] = [
  { key: 'x-region', type: 'string', chars: 'a-z0-9-', maxBytes: 16 },
  { key: 'retries', type: 'integer', minimum: 0, maximum: 5 },
];
const RULE: MetaRuleView = { meta: ALLOW };

function run(meta: unknown, mode: GateMode = 'enforce', rule: MetaRuleView | undefined = undefined, slot = false): MetaClassification {
  return classify(meta, rule, mode, slot);
}

/** Parse JSON the way the wire does, so `1e999` is an infinity. */
const wire = (text: string): unknown => JSON.parse(text);

const names = (c: MetaClassification): string[] => Object.keys(c.forwarded);

describe('classify: the shape of the answer', () => {
  it('returns nothing for a `_meta` that is absent, empty or not a plain object', () => {
    for (const meta of [undefined, null, 5, 'x', true, [], ['a'], new Map([['a', 1]]), new Date(), Object.create({ inherited: 1 })]) {
      for (const mode of ['enforce', 'watch'] as const) {
        const result = run(meta, mode);
        expect([names(result), result.received, result.dropped, result.wouldDrop], String(meta)).toEqual([[], [], 0, []]);
        expect(Object.getPrototypeOf(result.forwarded)).toBeNull();
      }
    }
    expect(run({}).dropped).toBe(0);
  });

  it('accepts a null-prototype `_meta`, and copies into a null-prototype object that keeps the received key order', () => {
    const meta = Object.assign(Object.create(null) as Record<string, unknown>, { tracestate: TRACESTATE, traceparent: TRACEPARENT });
    const result = run(meta);
    expect(Object.getPrototypeOf(result.forwarded)).toBeNull();
    expect(names(result)).toEqual(['tracestate', 'traceparent']);
  });

  it('never changes its input', () => {
    const meta = { traceparent: TRACEPARENT, 'mcpack/x': 1, nested: { a: 1 } };
    const before = structuredClone(meta);
    run(meta, 'watch', RULE);
    expect(meta).toEqual(before);
  });

  it('copies values by reference as sent (not re-serialised): a forwarded string is the same string', () => {
    const result = run({ traceparent: TRACEPARENT });
    expect(result.forwarded.traceparent).toBe(TRACEPARENT);
  });

  it('lists `received` sorted, whatever the key order', () => {
    const result = run({ traceparent: TRACEPARENT, baggage: 'a=b', 'x-region': 'eu' }, 'enforce', RULE);
    expect(result.received).toEqual(['baggage', 'traceparent', 'x-region']);
  });
});

describe('MT-1: rule 1, the count', () => {
  const keys = (n: number): Record<string, unknown> => Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${String(i).padStart(2, '0')}`, i]));
  const rule: MetaRuleView = { meta: Array.from({ length: 16 }, (_, i) => ({ key: `k${String(i).padStart(2, '0')}`, type: 'integer' as const })) };

  it('judges the first 32 keys and drops the rest, in both modes; `received` lists only those 32', () => {
    expect(META_LIMITS.keys).toBe(32);
    for (const mode of ['enforce', 'watch'] as const) {
      const at32 = run(keys(32), mode, rule);
      expect(at32.received).toHaveLength(32);
      expect(at32.dropped).toBe(mode === 'enforce' ? 16 : 0);
      const at33 = run(keys(33), mode, rule);
      expect(at33.received).toHaveLength(32);
      expect(at33.received).not.toContain('k32');
      expect(at33.dropped).toBe(mode === 'enforce' ? 17 : 1);
      expect(names(at33)).not.toContain('k32');
    }
    expect(run(keys(31), 'enforce', rule).received).toHaveLength(31);
  });

  it('counts the keys in object order: integer-like keys first, ascending, then the rest as sent', () => {
    const meta: Record<string, unknown> = {};
    for (let i = 0; i < 33; i += 1) meta[`a${i}`] = 1;
    // "7" and "3" sort ahead of the string keys, so the last string key is the one cut.
    meta['7'] = 1;
    meta['3'] = 1;
    const result = run(meta);
    expect(Object.keys(meta).slice(0, 2)).toEqual(['3', '7']);
    expect(result.received).toContain('3');
    expect(result.received).toContain('7');
    expect(result.received).toHaveLength(32);
    expect(result.received).not.toContain('a32');
    expect(result.received).not.toContain('a31');
    expect(result.received).not.toContain('a30');
    expect(result.dropped).toBe(35);
  });
});

describe('MT-1: rule 2, the key syntax, and the lookalikes it removes', () => {
  it('judges the syntax: 1 to 64 bytes of ASCII [A-Za-z0-9._/-]', () => {
    for (const ok of ['a', 'A', '0', '.', '_', '/', '-', 'a.b_c/d-e', 'k'.repeat(64)]) expect(isValidMetaKeySyntax(ok), ok).toBe(true);
    for (const bad of ['', 'k'.repeat(65), 'a b', 'a:b', 'a+b', 'a@b', 'a\n', 'café', '中']) expect(isValidMetaKeySyntax(bad), bad).toBe(false);
  });

  it.each([
    ['a Cyrillic letter in place of a Latin one', 'mсpack/x'],
    ['a zero-width space', 'mcpack\u200B/x'],
    ['a zero-width joiner', 'mc\u200Dpack/x'],
    ['a full-width solidus', 'mcpack\uFF0Fx'],
    ['full-width letters', '\uFF4D\uFF43\uFF50\uFF41\uFF43\uFF4B/x'],
    ['a BiDi override', '\u202Emcpack/x'],
    ['a soft hyphen', 'mcpack\u00AD/x'],
    ['a dotless i in the MCP namespace', 'io.modelcontextprotocolı/x'],
    ['a trace key with a zero-width space', 'trace\u200Bparent'],
  ])('drops %s, in both modes, and does not list it as received', (_name, key) => {
    const allow: MetaRuleView = { meta: [{ key: 'harmless', type: 'string' }] };
    for (const mode of ['enforce', 'watch'] as const) {
      const result = run({ [key]: 'v', harmless: 'ok' }, mode, allow);
      expect(result.received).toEqual(['harmless']);
      expect(names(result)).toEqual(['harmless']);
      expect(result.dropped).toBe(1);
      expect(result.wouldDrop).toEqual([]);
    }
  });
});

describe('MT-1: rule 2a, a value MCPack can not put in canonical JSON', () => {
  it('drops a number that parsed to an infinity, at any depth, in both modes', () => {
    for (const text of ['{"x":1e999}', '{"x":[1,{"y":-1e999}]}', '{"x":{"a":{"b":{"c":[1e999]}}}}']) {
      for (const mode of ['enforce', 'watch'] as const) {
        const result = run(wire(text), mode, { meta: [] });
        expect([names(result), result.dropped, result.received], `${text} ${mode}`).toEqual([[], 1, ['x']]);
      }
    }
  });

  it('drops, from an in-process caller, a lone surrogate, NaN, undefined, a function, a symbol, a bigint, a class instance, a hole, a cycle', () => {
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    // eslint-disable-next-line no-sparse-arrays
    const hole = [1, , 3];
    const bad: Array<[string, unknown]> = [
      ['lone', 'a\ud800b'],
      ['lonekey', { 'k\udc00': 1 }],
      ['nan', Number.NaN],
      ['undef', undefined],
      ['fn', () => 1],
      ['sym', Symbol('s')],
      ['big', 10n],
      ['inst', new Date()],
      ['hole', hole],
      ['cycle', cycle],
      ['deep', Array.from({ length: 20_000 }).reduce<unknown>((inner) => [inner], 1)],
    ];
    for (const [key, value] of bad) {
      for (const mode of ['enforce', 'watch'] as const) {
        const result = run({ [key]: value, good: 1 }, mode, { meta: [{ key: 'good', type: 'integer' }] });
        expect(names(result), `${key} ${mode}`).toEqual(['good']);
        expect(result.dropped, key).toBe(1);
      }
    }
  });

  it('keeps an ordinary nested value of a listed key out (an allow-list takes scalars only) but forwards it in watch as sent', () => {
    const rule: MetaRuleView = { meta: [{ key: 'obj', type: 'string' }] };
    expect(names(run({ obj: { a: 1 } }, 'enforce', rule))).toEqual([]);
    const watch = run({ obj: { a: 1 } }, 'watch', rule);
    expect(names(watch)).toEqual(['obj']);
    expect(watch.wouldDrop).toEqual(['obj']);
  });
});

describe('MT-1: rules 3 and 4, MCPack\'s family and the MCP-reserved prefixes', () => {
  const FAMILY = [
    'mcpack/idempotency-key', 'mcpack/execution-id', 'mcpack/operation-id', 'MCPack/x', 'MCPACK/x', 'io.mcpack/x', 'mcpack.dev/x',
    'a.b.MCPack.c/x', 'mcpack-idempotency-key', 'mcpack', 'mcpackish', 'MCPack_thing', 'foo.mcpack',
  ];
  const RESERVED = [
    ...SDK_RESERVED_META_KEYS, 'io.modelcontextprotocol/anything', 'IO.ModelContextProtocol/x', 'mcp/x', 'MCP/x', 'api.mcp.example/x',
    'mcp', 'mcp.x', 'modelcontextprotocol', 'a.modelcontextprotocol.b/x',
  ];
  const PLAIN = ['mcpish/x', 'xmcpack/x', 'example.com/mcpack', 'x/mcpack/y', 'mcp-foo/x', 'notmcp/x', 'io.mcpx/y', 'modelcontext/x', 'x-region'];

  it('lists the SDK 2.4.0 reserved keys of the draft, all under io.modelcontextprotocol/', () => {
    expect([...SDK_RESERVED_META_KEYS].sort()).toEqual(
      ['clientCapabilities', 'clientInfo', 'logLevel', 'protocolVersion', 'related-task', 'serverInfo', 'skills', 'subscriptionId']
        .map((name) => `io.modelcontextprotocol/${name}`)
        .sort(),
    );
  });

  it('judges the family and the reserved prefixes by label', () => {
    for (const key of FAMILY) expect([key, isMcpackFamilyKey(key)], key).toEqual([key, true]);
    for (const key of RESERVED) expect([key, isMcpReservedKey(key)], key).toEqual([key, true]);
    for (const key of PLAIN) expect([key, isAlwaysStrippedMetaKey(key)], key).toEqual([key, false]);
  });

  it.each([...FAMILY, ...RESERVED])('strips %s in both modes, even a rule that lists it, counted as dropped and received', (key) => {
    for (const mode of ['enforce', 'watch'] as const) {
      const result = run({ [key]: 'v' }, mode, { meta: [{ key, type: 'string' }] });
      expect([names(result), result.dropped, result.received, result.wouldDrop]).toEqual([[], 1, [key], []]);
    }
  });

  it.each(PLAIN)('does not strip %s: an extension a rule may list', (key) => {
    const rule: MetaRuleView = { meta: [{ key, type: 'string', maxBytes: 8 }] };
    expect(names(run({ [key]: 'v' }, 'enforce', rule))).toEqual([key]);
    expect(names(run({ [key]: 'v' }, 'enforce', undefined))).toEqual([]);
  });
});

describe('MT-1: rule 5, progressToken', () => {
  const token = (value: unknown, slot: boolean, mode: GateMode = 'enforce') => run({ progressToken: value }, mode, undefined, slot);

  it('never forwards it, in either mode, with or without a slot', () => {
    for (const mode of ['enforce', 'watch'] as const) {
      for (const slot of [true, false]) expect(names(token('t', slot, mode))).toEqual([]);
    }
  });

  it('a relayable token with a slot is relayed, not counted as dropped; with no slot it is dropped', () => {
    for (const mode of ['enforce', 'watch'] as const) {
      for (const value of ['abc', 'x', 'a'.repeat(256), 0, 7, -3, Number.MAX_SAFE_INTEGER]) {
        const withSlot = token(value, true, mode);
        expect([String(value).slice(0, 8), withSlot.dropped, withSlot.received]).toEqual([String(value).slice(0, 8), 0, ['progressToken']]);
        expect(token(value, false, mode).dropped, String(value)).toBe(1);
      }
    }
  });

  it('counts a token the relay can not take, even with a slot: 257 bytes, an empty string, a float, an unsafe integer, other types', () => {
    const twoByte = 'é'.repeat(129); // 129 characters, 258 UTF-8 bytes
    expect(Buffer.byteLength(twoByte)).toBe(258);
    const bad: unknown[] = ['a'.repeat(257), twoByte, '', 1.5, 2 ** 53, -(2 ** 53), true, null, { a: 1 }, ['a'], Number.NaN, Infinity];
    for (const mode of ['enforce', 'watch'] as const) {
      for (const value of bad) expect([String(value).slice(0, 8), token(value, true, mode).dropped]).toEqual([String(value).slice(0, 8), 1]);
    }
    // 128 two-byte characters is exactly 256 bytes: relayable.
    expect(token('é'.repeat(128), true).dropped).toBe(0);
  });

  it('a token among other keys: the others are judged on their own', () => {
    const result = run({ progressToken: 't', traceparent: TRACEPARENT, 'mcpack/x': 1 }, 'enforce', undefined, true);
    expect(names(result)).toEqual(['traceparent']);
    expect(result.dropped).toBe(1);
    expect(result.received).toEqual(['mcpack/x', 'progressToken', 'traceparent']);
  });

  it('relayed says whether the token was counted as relayed, and relayableProgressToken asks the same before a slot is taken (21A-fix16)', () => {
    const keys = (n: number): Record<string, string> => Object.fromEntries(Array.from({ length: n }, (_, i) => [`example.com/k${i}`, 'v']));
    // [the `_meta`, the token the gate may take a slot for]
    const cases: readonly (readonly [unknown, string | number | undefined])[] = [
      [{ progressToken: 't' }, 't'],
      [{ progressToken: 7 }, 7],
      [{ ...keys(31), progressToken: 'last' }, 'last'],
      // Rule 1: the 33rd key is dropped unseen; rule 2a: a lone surrogate; rule 5: a value the relay can't take.
      [{ ...keys(32), progressToken: 'past' }, undefined],
      [{ progressToken: '\ud800' }, undefined],
      [{ progressToken: 1.5 }, undefined],
      [{ progressToken: '' }, undefined],
      [{ traceparent: TRACEPARENT }, undefined],
      [Object.assign(Object.create(null) as Record<string, unknown>, { progressToken: 'np' }), 'np'],
      [undefined, undefined],
      [['progressToken'], undefined],
      [new Map([['progressToken', 't']]), undefined],
    ];
    for (const [meta, expected] of cases) {
      expect(relayableProgressToken(meta), JSON.stringify(meta)).toBe(expected);
      for (const mode of ['enforce', 'watch'] as const) {
        expect(classify(meta, undefined, mode, true).relayed, `${mode} ${JSON.stringify(meta)}`).toBe(expected !== undefined);
        expect(classify(meta, undefined, mode, false).relayed).toBe(false);
      }
    }
  });
});

describe('MT-3: rules 6 to 8 and 10 in enforce mode', () => {
  it('forwards a valid traceparent and tracestate as sent', () => {
    const result = run({ traceparent: TRACEPARENT, tracestate: TRACESTATE });
    expect(result.forwarded).toEqual({ traceparent: TRACEPARENT, tracestate: TRACESTATE });
    expect([result.dropped, result.wouldDrop]).toEqual([0, []]);
  });

  it('forwards a version 01 traceparent with a suffix', () => {
    const value = `01-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01-future`;
    expect(names(run({ traceparent: value }))).toEqual(['traceparent']);
  });

  it.each([
    ['upper-case hex', '00-0AF7651916CD43DD8448EB211C80319C-b7ad6b7169203331-01'],
    ['all-zero trace ID', `00-${'0'.repeat(32)}-b7ad6b7169203331-01`],
    ['all-zero parent ID', `00-0af7651916cd43dd8448eb211c80319c-${'0'.repeat(16)}-01`],
    ['version ff', 'ff-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01'],
    ['54 bytes', TRACEPARENT.slice(0, 54)],
    ['56 bytes with version 00', `${TRACEPARENT}0`],
    ['a number', 5],
  ])('drops an invalid traceparent (%s) and with it the tracestate (rule 10)', (_name, value) => {
    const result = run({ traceparent: value, tracestate: TRACESTATE });
    expect(names(result)).toEqual([]);
    expect(result.dropped).toBe(2);
  });

  it('drops a tracestate that is invalid but keeps the traceparent', () => {
    const bad = (value: string) => run({ traceparent: TRACEPARENT, tracestate: value });
    const members33 = Array.from({ length: 33 }, (_, i) => `k${i}=v`).join(',');
    for (const value of [members33, 'a=1,a=2', `a=${'v'.repeat(300)}`, `k=${'v'.repeat(520)}`, 'Bad=1']) {
      const result = bad(value);
      expect([names(result), result.dropped], value.slice(0, 20)).toEqual([['traceparent'], 1]);
    }
  });

  it('drops a tracestate that has no traceparent at all (rule 10)', () => {
    const result = run({ tracestate: TRACESTATE });
    expect([names(result), result.dropped, result.wouldDrop]).toEqual([[], 1, []]);
  });

  it('drops baggage always, and no allow-list can name it', () => {
    const result = run({ baggage: 'userId=alice', traceparent: TRACEPARENT }, 'enforce', { meta: [{ key: 'baggage', type: 'string' }] });
    expect(names(result)).toEqual(['traceparent']);
    expect(result.dropped).toBe(1);
  });

  it('a deployment without a rulebook forwards only the valid trace keys', () => {
    const result = run({ traceparent: TRACEPARENT, tracestate: TRACESTATE, 'x-region': 'eu', retries: 2 }, 'enforce', undefined);
    expect(names(result)).toEqual(['traceparent', 'tracestate']);
    expect(result.dropped).toBe(2);
  });
});

describe('rule 9: an extension key', () => {
  it('is forwarded in enforce only when the tool\'s rule lists it and the value passes', () => {
    const result = run({ 'x-region': 'eu-west-1', retries: 3 }, 'enforce', RULE);
    expect(result.forwarded).toEqual({ 'x-region': 'eu-west-1', retries: 3 });
    expect(result.dropped).toBe(0);
  });

  it('drops one that is not listed, or whose value fails its format, and goes on', () => {
    const result = run({ 'x-region': 'EU', retries: 9, other: 'x', 'x-ok': 1 }, 'enforce', RULE);
    expect(names(result)).toEqual([]);
    expect(result.dropped).toBe(4);
    expect(run({ 'x-region': 'eu', retries: 1.5 }, 'enforce', RULE).forwarded).toEqual({ 'x-region': 'eu' });
  });

  it('a key whose name is an Object.prototype member is just a key: never confused with the allow-list, never pollutes', () => {
    const meta = JSON.parse('{"constructor":"x","toString":"y","__proto__":"z","hasOwnProperty":"w"}') as unknown;
    expect(names(run(meta, 'enforce', RULE))).toEqual([]);
    const listed: MetaRuleView = { meta: ['constructor', '__proto__'].map((key) => ({ key, type: 'string' as const })) };
    const result = run(meta, 'enforce', listed);
    expect(names(result).sort()).toEqual(['__proto__', 'constructor']);
    expect(Object.getPrototypeOf(result.forwarded)).toBeNull();
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('a host-action name in a request is an extension key: the host-action rule is for results only (draft §3.7; 21A-29a)', () => {
    // 21A-29a's last-non-empty-segment reading changes what a result loses, never how a caller's key is judged.
    const meta = { www_authenticate: 'a', 'x/WWW-Authenticate': 'b', 'x/www_authenticate/': 'c', 'a/b/www-authenticate//': 'd' };
    const keys = Object.keys(meta).sort();
    const watch = run(meta, 'watch');
    expect([names(watch), watch.dropped, watch.wouldDrop]).toEqual([Object.keys(meta), 0, keys]);
    expect(watch.enforced).toEqual({ forwarded: {}, dropped: 4 });
    expect([names(run(meta, 'enforce')), run(meta, 'enforce').dropped]).toEqual([[], 4]);
    const listed: MetaRuleView = { meta: Object.keys(meta).map((key) => ({ key, type: 'string' as const })) };
    expect(names(run(meta, 'enforce', listed))).toEqual(Object.keys(meta));
  });
});

describe('MT-3: rule 11, the size fit, and rule 10 again', () => {
  const long = (n: number, key = 'v') => ({ key, type: 'string' as const, maxBytes: 1024, chars: 'a' });
  const bigRule = (keys: string[]): MetaRuleView => ({ meta: keys.map((key) => long(0, key)) });
  const value = (n: number): string => 'a'.repeat(n);
  const sizeOf = (forwarded: Record<string, unknown>): number => Buffer.byteLength(canonicalise(forwarded));

  it('forwards the keys in order while the canonical JSON stays within 8 KiB, and drops the one that would pass it', () => {
    const keys = Array.from({ length: 10 }, (_, i) => `k${i}`);
    const meta = Object.fromEntries(keys.map((k) => [k, value(1000)]));
    for (const mode of ['enforce', 'watch'] as const) {
      const result = run(meta, mode, bigRule(keys));
      expect(names(result)).toEqual(keys.slice(0, 8));
      expect(result.dropped).toBe(2);
      expect(sizeOf(result.forwarded as Record<string, unknown>)).toBeLessThanOrEqual(META_LIMITS.forwardedBytes);
    }
  });

  it('lands exactly on 8,192 bytes (forwarded) and one byte over (dropped)', () => {
    const keys = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'];
    // Eight keys of 1,000 characters, then a last one sized to land on the limit.
    const fixed = Object.fromEntries(keys.slice(0, 8).map((k) => [k, value(1000)]));
    const room = META_LIMITS.forwardedBytes - sizeOf({ ...fixed, i: '' });
    expect(room).toBeGreaterThan(0);
    expect(room).toBeLessThanOrEqual(1024);
    const exact = run({ ...fixed, i: value(room) }, 'enforce', bigRule(keys));
    expect(names(exact)).toEqual(keys);
    expect(sizeOf(exact.forwarded as Record<string, unknown>)).toBe(8192);
    const over = run({ ...fixed, i: value(room + 1) }, 'enforce', bigRule(keys));
    expect(names(over)).toEqual(keys.slice(0, 8));
    expect(over.dropped).toBe(1);
  });

  it('a key that does not fit is skipped, and a later smaller one that does fit is forwarded', () => {
    const keys = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
    const meta: Record<string, string> = Object.fromEntries(keys.map((k) => [k, value(1000)]));
    meta.big = value(1000);
    meta.small = 'a';
    const result = run(meta, 'enforce', bigRule([...keys, 'big', 'small']));
    expect(names(result)).toEqual([...keys, 'small']);
    expect(result.dropped).toBe(1);
  });

  it('a traceparent the size fit drops takes its tracestate with it, whichever comes first', () => {
    const keys = Array.from({ length: 8 }, (_, i) => `k${i}`);
    // Five keys of 1,000 and three of 1,024 leave 55 bytes: a traceparent entry (72 with its comma) does not fit,
    // a short tracestate entry (19) does.
    const filler = Object.fromEntries(keys.map((k, i) => [k, value(i >= 5 ? 1024 : 1000)]));
    expect(META_LIMITS.forwardedBytes - sizeOf(filler)).toBe(55);
    for (const order of [['traceparent', 'tracestate'], ['tracestate', 'traceparent']] as const) {
      const meta: Record<string, unknown> = { ...filler };
      for (const k of order) meta[k] = k === 'traceparent' ? TRACEPARENT : 'a=1';
      for (const mode of ['enforce', 'watch'] as const) {
        const result = run(meta, mode, bigRule(keys));
        expect(sizeOf(result.forwarded as Record<string, unknown>)).toBeLessThanOrEqual(8192);
        expect(names(result), `${order.join()} ${mode}`).toEqual(keys);
        expect(result.dropped).toBe(2);
      }
    }
    // With its traceparent forwarded, the same short tracestate is: it fits on its own.
    expect(names(run({ tracestate: 'a=1', traceparent: TRACEPARENT }, 'enforce'))).toEqual(['tracestate', 'traceparent']);
  });

  it('a tracestate still goes with its traceparent when both fit', () => {
    expect(names(run({ k: value(1000), traceparent: TRACEPARENT, tracestate: TRACESTATE }, 'enforce', bigRule(['k'])))).toEqual([
      'k',
      'traceparent',
      'tracestate',
    ]);
  });
});

describe('watch mode: what is forwarded as sent, and what would be dropped in enforce', () => {
  it('forwards an invalid traceparent as sent, wouldDrop; and so the tracestate, wouldDrop too (CTO decision (b))', () => {
    const bad = '00-0AF7651916CD43DD8448EB211C80319C-b7ad6b7169203331-01';
    const result = run({ traceparent: bad, tracestate: TRACESTATE }, 'watch');
    expect(result.forwarded).toEqual({ traceparent: bad, tracestate: TRACESTATE });
    expect(result.wouldDrop).toEqual(['traceparent', 'tracestate']);
    expect(result.dropped).toBe(0);
    // Enforce, the same input: both dropped.
    expect(names(run({ traceparent: bad, tracestate: TRACESTATE }, 'enforce'))).toEqual([]);
  });

  it('forwards an invalid tracestate beside a valid traceparent, wouldDrop only the tracestate', () => {
    const result = run({ traceparent: TRACEPARENT, tracestate: 'Bad=1' }, 'watch');
    expect(names(result)).toEqual(['traceparent', 'tracestate']);
    expect(result.wouldDrop).toEqual(['tracestate']);
  });

  it('forwards valid trace keys with nothing marked', () => {
    const result = run({ traceparent: TRACEPARENT, tracestate: TRACESTATE }, 'watch');
    expect([names(result), result.wouldDrop, result.dropped]).toEqual([['traceparent', 'tracestate'], [], 0]);
  });

  it('rule 10 holds in watch: a tracestate with no traceparent is dropped, not forwarded, and not wouldDrop', () => {
    const result = run({ tracestate: TRACESTATE }, 'watch');
    expect([names(result), result.dropped, result.wouldDrop]).toEqual([[], 1, []]);
  });

  it('a traceparent that is not even a string is forwarded as sent in watch, wouldDrop', () => {
    const result = run({ traceparent: 5 }, 'watch');
    expect([result.forwarded, result.wouldDrop]).toEqual([{ traceparent: 5 }, ['traceparent']]);
  });

  it('forwards baggage as sent, wouldDrop', () => {
    const result = run({ baggage: 'userId=alice' }, 'watch');
    expect(result.forwarded).toEqual({ baggage: 'userId=alice' });
    expect(result.wouldDrop).toEqual(['baggage']);
    expect(result.dropped).toBe(0);
  });

  it('forwards every extension as sent; wouldDrop for those enforce would drop (not listed, or failing the format)', () => {
    const result = run({ 'x-region': 'eu', retries: 99, other: 'x' }, 'watch', RULE);
    expect(names(result)).toEqual(['x-region', 'retries', 'other']);
    expect(result.wouldDrop).toEqual(['other', 'retries']);
    expect(result.dropped).toBe(0);
    expect(run({ other: 'x' }, 'watch', undefined).wouldDrop).toEqual(['other']);
  });

  it('enforce never reports wouldDrop', () => {
    expect(run({ baggage: 'a=b', other: 1, traceparent: 'x' }, 'enforce', RULE).wouldDrop).toEqual([]);
  });

  it('still drops by rules 1 to 4, 2a and the size, as enforce does', () => {
    const result = run(wire('{"mcpack/x":1,"io.modelcontextprotocol/skills":1,"n":1e999,"caf\\u00e9":1}'), 'watch', RULE);
    expect([names(result), result.dropped, result.wouldDrop]).toEqual([[], 4, []]);
  });

  it('the size fit applies to what watch forwards: a key past 8 KiB is dropped, not wouldDrop', () => {
    const keys = Array.from({ length: 10 }, (_, i) => `k${i}`);
    const meta = Object.fromEntries(keys.map((k) => [k, 'a'.repeat(1000)]));
    const result = run(meta, 'watch', undefined);
    // Without a rule every key is an extension enforce would drop: 8 forwarded as wouldDrop, 2 dropped by size.
    expect(names(result)).toEqual(keys.slice(0, 8));
    expect(result.wouldDrop).toEqual([...keys.slice(0, 8)].sort());
    expect(result.dropped).toBe(2);
  });
});

// ─── The property test: the forwarded part never holds a key rules 1 to 4 strip ───────

/** A small seeded generator (xorshift32), so a failure replays. */
function prng(seed: number): () => number {
  let state = seed >>> 0 || 1;
  return () => {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state / 0x1_0000_0000;
  };
}

/** Rules 2 to 4 written out a second way (regular expressions), to judge the classifier against. */
function strippedByRules1To4(name: string, index: number): boolean {
  if (index >= 32) return true;
  if (!/^[A-Za-z0-9._/-]{1,64}$/.test(name)) return true;
  const lower = name.toLowerCase();
  if (lower.startsWith('mcpack')) return true;
  const slash = lower.indexOf('/');
  const labels = (slash === -1 ? lower : lower.slice(0, slash)).split('.');
  return labels.includes('mcpack') || labels.includes('mcp') || labels.includes('modelcontextprotocol');
}

describe('property: the forwarded part never contains a key rules 1 to 4 strip (10,000 cases, seed 21)', () => {
  const POOL = [
    'mcpack/idempotency-key', 'MCPack/x', 'io.mcpack/x', 'mcpack.dev/x', 'mcpack-x', 'mcpack', 'io.modelcontextprotocol/skills',
    'mcp/x', 'MCP/x', 'api.mcp.example/y', 'mcp', 'modelcontextprotocol', 'a.mcp.b/c', 'mсpack/x', 'mcpack\uFF0Fx',
    'mcpack\u200B/x', 'café', 'a b', '', 'k'.repeat(65), 'traceparent', 'tracestate', 'baggage', 'progressToken',
    'x-region', 'retries', 'ok', 'a.b/c', 'Z-9', '__proto__', 'constructor', 'x/mcpack', 'mcpish/x', 'notmcp/y',
  ];
  const ALPHABET = ['a', 'b', 'M', 'c', 'p', 'k', '.', '/', '-', '_', '0', 'm', 'C', 'P', 'A', 'с', ' ', '\u200B'];
  const VALUES: unknown[] = [TRACEPARENT, TRACESTATE, 'eu', 3, 0, true, null, 'x'.repeat(40), { a: 1 }, [1, 2], 1.5, 'bad'];

  it('holds, in both modes, with and without an allow-list, for a progress slot or none', () => {
    const next = prng(21);
    const pick = <T,>(list: readonly T[]): T => list[Math.floor(next() * list.length)]!;
    const allowList: MetaKeyRule[] = [...POOL.filter((k) => isValidMetaKeySyntax(k)), 'rand'].map((key) => ({ key, type: 'string' as const }));
    let forwardedTotal = 0;
    for (let n = 0; n < 10_000; n += 1) {
      const meta: Record<string, unknown> = {};
      const count = Math.floor(next() * 40);
      for (let i = 0; i < count; i += 1) {
        const key = next() < 0.6 ? pick(POOL) : Array.from({ length: 1 + Math.floor(next() * 12) }, () => pick(ALPHABET)).join('');
        meta[key] = pick(VALUES);
      }
      const order = Object.keys(meta);
      const mode: GateMode = n % 2 === 0 ? 'enforce' : 'watch';
      const rule: MetaRuleView | undefined = n % 3 === 0 ? undefined : { meta: allowList };
      const result = classify(meta, rule, mode, n % 5 === 0);
      for (const key of Object.keys(result.forwarded)) {
        expect(strippedByRules1To4(key, order.indexOf(key)), `case ${n}: ${JSON.stringify(key)} in ${mode}`).toBe(false);
        expect(key, `case ${n}`).not.toBe('progressToken');
        forwardedTotal += 1;
      }
      expect(result.received.length).toBeLessThanOrEqual(32);
      expect(Buffer.byteLength(canonicalise({ ...result.forwarded })), `case ${n}`).toBeLessThanOrEqual(8192);
      expect(result.dropped, `case ${n}`).toBeGreaterThanOrEqual(0);
      expect(result.dropped + Object.keys(result.forwarded).length, `case ${n}`).toBeLessThanOrEqual(order.length);
      if (mode === 'enforce') expect(result.wouldDrop).toEqual([]);
      for (const name of result.wouldDrop) expect(Object.hasOwn(result.forwarded, name)).toBe(true);
    }
    // The generator does forward things, so the assertion above isn't vacuous.
    expect(forwardedTotal).toBeGreaterThan(10_000);
  });
});
