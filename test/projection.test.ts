/**
 * The bounded copy of a tool's answer and its projection for a detector (21C contracts §1.2, PR 2): RP-1 (every limit
 * at, under and over it) and the part of RP-2 that holds without the gate. The numbers are written out here, not read
 * from the code: 2.x may raise them, never lower them.
 */
import type { CallToolResult } from '@modelcontextprotocol/server';
import { describe, expect, it, vi } from 'vitest';
import type { ResultProjection } from '../src/contracts.js';
import { copyAnswer, projectAnswer } from '../src/engine/projection.js';

const TEXT = 8_192;

type Rest = { structuredContent?: unknown; _meta?: unknown; [member: string]: unknown };
const project = (content: unknown[], rest: Rest = {}): ResultProjection => projectAnswer({ content, ...rest } as unknown as CallToolResult);
const text = (value: string) => ({ type: 'text', text: value });
/** Text parts that leave exactly `n` bytes of the budget (n up to 8,192). */
const leaving = (n: number) => [...Array.from({ length: 7 }, () => text('a'.repeat(TEXT))), text('a'.repeat(TEXT - n))];
const bytesOf = (value: string) => Buffer.byteLength(value, 'utf8');
const nested = (levels: number, leaf: unknown): unknown => (levels === 0 ? leaf : { a: nested(levels - 1, leaf) });

describe('RP-1: parts', () => {
  it.each([[0], [63], [64], [65], [1_000]])('%i parts: the first 64, and how many there were', (n) => {
    const p = project(Array.from({ length: n }, (_, i) => text(String(i))));
    expect(p.partCount).toBe(n);
    expect(p.parts.map((part) => part.text)).toEqual(Array.from({ length: Math.min(n, 64) }, (_, i) => String(i)));
    expect(p.truncated).toBe(n > 64);
  });

  it.each([
    ['a', 'a'],
    ['x-1_b'.padEnd(32, 'z'), 'x-1_b'.padEnd(32, 'z')],
    ['z'.repeat(33), 'unknown'],
    ['', 'unknown'],
    ['Text', 'unknown'],
    ['text\n', 'unknown'],
    [7, 'unknown'],
    [undefined, 'unknown'],
    // A name on Object.prototype is a word like any other.
    ['constructor', 'constructor'],
  ])('type %j is %j, with size 0 and nothing else shown', (given, type) => {
    const p = project([{ type: given, text: 'hidden', data: 'aGk=', mimeType: 'a/b', uri: 'x:y' }]);
    expect(p).toMatchObject({ parts: [{ type, bytes: 0 }], truncated: true });
    expect(Object.keys(p.parts[0]!)).toEqual(['type', 'bytes']);
    expect(project([{ type: given }]).truncated).toBe(given !== type);
  });

  it.each([
    ['mimeType', 128],
    ['uri', 1_024],
  ])('%s: kept whole up to %i UTF-8 bytes, left out over it', (name, most) => {
    const show = (value: unknown) => {
      const p = project([{ type: 'resource_link', [name]: value }, { type: 'resource', resource: { [name]: value } }]);
      const [a, b] = p.parts.map((part) => (part as unknown as Record<string, unknown>)[name]);
      expect(a).toBe(b);
      return [a, p.truncated];
    };
    for (const fits of ['a'.repeat(most - 1), 'a'.repeat(most), '\u00e9'.repeat(most / 2)]) expect(show(fits)).toEqual([fits, false]);
    for (const over of ['a'.repeat(most + 1), '\u00e9'.repeat(most / 2) + 'a', 5, null]) expect(show(over)).toEqual([undefined, true]);
    expect(show('x\ud800')).toEqual(['x\ufffd', false]);
  });

  it('every kind of part, as it is described; the data left out sets truncated', () => {
    const p = project(
      [
        text('h\u00e9'),
        { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' },
        { type: 'audio', data: 'aGVsbG8h', mimeType: 'audio/wav' },
        { type: 'resource', resource: { uri: 'file:a', mimeType: 'text/plain', text: 'abc' } },
        { type: 'resource', resource: { uri: 'file:b', blob: 'aGk=' } },
        { type: 'resource_link', uri: 'file:c', mimeType: 'text/csv' },
      ],
      { structuredContent: { ok: true }, _meta: { 'a/b': 1 }, isError: true },
    );
    expect(p).toEqual({
      isError: true,
      parts: [
        { type: 'text', bytes: 3, text: 'h\u00e9' },
        { type: 'image', bytes: 5, mimeType: 'image/png' },
        { type: 'audio', bytes: 6, mimeType: 'audio/wav' },
        { type: 'resource', bytes: 3, text: 'abc', mimeType: 'text/plain', uri: 'file:a' },
        { type: 'resource', bytes: 2, uri: 'file:b' },
        { type: 'resource_link', bytes: 0, mimeType: 'text/csv', uri: 'file:c' },
      ],
      partCount: 6,
      structured: { ok: true },
      meta: { 'a/b': 1 },
      truncated: true,
    });
  });

  it.each([
    ["a link's name", [{ type: 'resource_link', uri: 'x:y', name: 'n' }], {}],
    ["a part's _meta", [{ ...text('a'), _meta: {} }], {}],
    ["a part's annotations", [{ ...text('a'), annotations: {} }], {}],
    ["an embedded resource's _meta", [{ type: 'resource', resource: { uri: 'x:y', text: 'a', _meta: {} } }], {}],
    ['a member beside an embedded resource', [{ type: 'resource', resource: { uri: 'x:y', text: 'a' }, annotations: {} }], {}],
    ['a blob beside a text', [{ type: 'resource', resource: { uri: 'x:y', text: 'a', blob: 'aGk=' } }], {}],
    ['a part that is not an object', [null], {}],
    ['a resource that is not an object', [{ type: 'resource', resource: null }], {}],
    ['a text that is not a string', [{ type: 'text', text: 5 }], {}],
    ['another member of the answer', [], { extra: 1 }],
    ['a _meta that is not an object', [], { _meta: [1] }],
  ])('what has no field in the projection sets truncated: %s', (_name, content, rest) => {
    expect(project(content, rest).truncated).toBe(true);
  });

  it.each<[string, (data: string) => unknown]>([
    ['image', (data) => ({ type: 'image', data, mimeType: 'a/b' })],
    ['audio', (data) => ({ type: 'audio', data, mimeType: 'a/b' })],
    ['resource blob', (data) => ({ type: 'resource', resource: { uri: 'x:y', blob: data } })],
  ])('the data of an %s is left out, so any of it sets truncated; none does not', (_name, part) => {
    expect(project([part('')])).toMatchObject({ parts: [{ bytes: 0 }], truncated: false });
    for (const [data, bytes] of [['QQ==', 1], ['QUI=', 2], ['I', 0]] as const) {
      expect(project([part(data)])).toMatchObject({ parts: [{ bytes }], truncated: true });
    }
  });

  it.each([['IGNORE'], [1], [0], [null], [{ note: 'x' }]])('an isError of %j is shown as false and sets truncated', (isError) => {
    expect(project([], { isError })).toMatchObject({ isError: false, truncated: true });
  });

  it.each([[true], [false]])('an isError of %j is shown as it is, and sets nothing', (isError) => {
    expect(project([], { isError })).toMatchObject({ isError, truncated: false });
  });

  it('base64 sizes: exact for well-formed data, an estimate from the length otherwise', () => {
    const size = (data: string) => project([{ type: 'image', data, mimeType: 'a/b' }]).parts[0]!.bytes;
    for (let n = 0; n < 9; n += 1) expect(size(Buffer.alloc(n, 7).toString('base64'))).toBe(n);
    expect(['=', '==', '====', 'ab=c', 'aGk', 'aG k=', 'aGk=\n'].map(size)).toEqual([0, 0, 1, 2, 2, 2, 2]);
  });
});

describe('RP-1: text is cut between code points', () => {
  const kept = (value: string) => {
    const p = project([text(value)], { structuredContent: value });
    // A string of `structured` is cut the same way.
    expect(p.structured).toBe(p.parts[0]!.text);
    expect(p.parts[0]!.bytes).toBe(bytesOf(value));
    return [p.parts[0]!.text, p.truncated];
  };

  it('at, under and over 8,192 bytes', () => {
    for (const n of [0, 1, TEXT - 1, TEXT]) expect(kept('a'.repeat(n))).toEqual(['a'.repeat(n), false]);
    expect(kept('a'.repeat(TEXT + 1))).toEqual(['a'.repeat(TEXT), true]);
  });

  it('agrees with a cut made one code point at a time, wherever the limit falls', () => {
    const units = ['a', '\u00e9', '\u4e2d', '\u{1f600}', '\ud800', '\udc00', '\ufeff', '\u0301'];
    for (let pad = TEXT - 9; pad <= TEXT; pad += 1) {
      for (const first of units) {
        for (const second of units) {
          const value = 'a'.repeat(pad) + first + second + first;
          let want = '';
          let room = TEXT;
          // Buffer writes U+FFFD for a lone surrogate, and `for…of` walks code points.
          for (const point of Buffer.from(value, 'utf8').toString('utf8')) {
            if (bytesOf(point) > room) break;
            want += point;
            room -= bytesOf(point);
          }
          expect(kept(value)).toEqual([want, bytesOf(value) > TEXT]);
        }
      }
    }
  });
});

describe('RP-1: the budget of 65,536 bytes', () => {
  it('eight full texts spend it exactly; then nothing more is added, not even an empty part', () => {
    const full = Array.from({ length: 8 }, () => text('a'.repeat(TEXT)));
    expect(project(full)).toMatchObject({ partCount: 8, truncated: false });
    const over = project([...full, text(''), { type: 'image', data: '', mimeType: '' }], { structuredContent: '', _meta: {} });
    expect(over.parts).toHaveLength(8);
    expect(over).toMatchObject({ partCount: 10, truncated: true });
    expect('structured' in over || 'meta' in over).toBe(false);
  });

  it.each<[string, number, unknown[], Rest]>([
    ['a number', 8, [], { structuredContent: 1 }],
    ['a boolean', 8, [], { structuredContent: false }],
    ['null', 8, [], { structuredContent: null }],
    ['an object', 8, [], { structuredContent: {} }],
    ['an array', 8, [], { structuredContent: [] }],
    ['a string', 3, [], { structuredContent: '\u4e2d' }],
    ['a key and its number', 8 + 2 + 8, [], { structuredContent: { '\u00e9': 1 } }],
    ['a key and its string', 8 + 1 + 5, [], { structuredContent: { k: 'value' } }],
    ['items', 8 + 8 + 2 + 8, [], { structuredContent: [1, 'ab', []] }],
    ['meta', 8 + 3 + 8, [], { _meta: { 'a/b': 1 } }],
    ['structured, then meta', 8 + 8 + 1 + 8, [], { structuredContent: {}, _meta: { a: 1 } }],
    ['a text', 5, [text('ab\u4e2d')], {}],
    ['a mimeType', 3, [{ type: 'resource_link', mimeType: 'a/b' }], {}],
    ['a uri after a mimeType', 3 + 4, [{ type: 'resource_link', uri: 'x:yz', mimeType: 'a/b' }], {}],
    ['a lone surrogate, as U+FFFD', 3, [text('\ud800')], {}],
  ])('%s costs %i bytes: it fits in that, and not in one less', (_name, cost, content, rest) => {
    const whole = project(content, rest);
    expect(whole.truncated).toBe(false);
    const { parts, ...fits } = project([...leaving(cost), ...content], rest);
    expect(fits).toEqual({ ...whole, parts: undefined, partCount: 8 + content.length });
    expect(parts.slice(8)).toEqual(whole.parts);
    const over = project([...leaving(cost - 1), ...content], rest);
    expect(over.truncated).toBe(true);
    expect({ ...over, parts: over.parts.slice(8) }).not.toMatchObject({ parts: whole.parts, ...(whole.structured === undefined ? {} : { structured: whole.structured }), ...(whole.meta === undefined ? {} : { meta: whole.meta }) });
  });

  it('text comes before mimeType, and mimeType before uri; an empty one is not added to a spent budget either', () => {
    for (const [left, mimeType] of [[5, 'a/b'], [3, '']] as const) {
      const p = project([...leaving(left), { type: 'resource', resource: { uri: 'x', mimeType, text: 'abc' } }]);
      expect([p.parts[8], p.truncated]).toEqual([{ type: 'resource', bytes: 3, text: 'abc' }, true]);
    }
  });

  it('a text is cut to what is left, and that spends the rest', () => {
    const p = project([...leaving(3), text('a\u{1f600}'), text('b')], { structuredContent: '' });
    expect(p.parts.slice(8)).toEqual([{ type: 'text', bytes: 5, text: 'a' }]);
    expect('structured' in p).toBe(false);
  });

  it('what was kept is a prefix: after the first thing that does not fit, nothing smaller is added', () => {
    const p = project(leaving(8 + 1 + 8 + 9), { structuredContent: { a: 1, bb: 2, c: 'x' }, _meta: {} });
    expect(p.structured).toEqual({ a: 1 });
    expect('meta' in p).toBe(false);
    expect(project(leaving(8 + 1 + 3), { structuredContent: { a: [1], b: '' } }).structured).toEqual({});
    // A key that does not fit spends the rest too.
    const { structured, ...rest } = project(leaving(8 + 2), { structuredContent: { abc: '', d: '' } });
    expect([structured, rest.truncated]).toEqual([{}, true]);
  });
});

describe('RP-1: structured and meta', () => {
  it('8 levels: a value at level 8 is kept, one at level 9 is left out with its key', () => {
    for (const leaf of [1, 'x', null, {}, []]) {
      expect(project([], { structuredContent: nested(7, leaf) })).toMatchObject({ structured: nested(7, leaf), truncated: false });
      expect(project([], { structuredContent: nested(8, leaf), _meta: nested(8, leaf) })).toMatchObject({ structured: nested(7, {}), meta: nested(7, {}), truncated: true });
    }
    expect(project([], { structuredContent: [[[[[[[[1]]]]]]]] })).toMatchObject({ structured: [[[[[[[[]]]]]]]], truncated: true });
    // Only the branch that is too deep is cut.
    expect(project([], { structuredContent: { deep: nested(8, 1), b: 2 } }).structured).toEqual({ deep: nested(6, {}), b: 2 });
  });

  it('4,096 values together', () => {
    const items = (n: number) => Array.from({ length: n }, () => 0);
    expect(project([], { structuredContent: items(4_095) })).toMatchObject({ structured: items(4_095), truncated: false });
    expect(project([], { structuredContent: items(4_096) })).toMatchObject({ structured: items(4_095), truncated: true });
    expect(project([], { structuredContent: items(4_093), _meta: { a: 1 } })).toMatchObject({ meta: { a: 1 }, truncated: false });
    const over = project([], { structuredContent: items(4_094), _meta: { a: 1 } });
    expect(over).toMatchObject({ meta: {}, truncated: true });
    expect('meta' in project([], { structuredContent: items(4_095), _meta: {} })).toBe(false);
  });

  it('a member whose key is over 1,024 bytes is left out, and the next one is kept', () => {
    for (const key of ['k'.repeat(1_024), '\u00e9'.repeat(512)]) {
      expect(project([], { structuredContent: { [key]: 1 }, _meta: { [key]: 1 } })).toMatchObject({ structured: { [key]: 1 }, meta: { [key]: 1 }, truncated: false });
      expect(project([], { structuredContent: { [`${key}a`]: 1, b: 2 } })).toMatchObject({ structured: { b: 2 }, truncated: true });
    }
  });

  it('odd keys: __proto__ is data, no object has a prototype, lone surrogates become U+FFFD once', () => {
    const p = project([], { structuredContent: JSON.parse('{"__proto__":{"polluted":true},"constructor":1,"\\ud800":2,"\\ud801":3,"z":4}') as unknown });
    const structured = p.structured as Record<string, unknown>;
    expect(Object.getPrototypeOf(structured)).toBeNull();
    expect(Object.keys(structured)).toEqual(['__proto__', 'constructor', '\ufffd', 'z']);
    expect(structured['\ufffd']).toBe(2);
    expect(Object.getPrototypeOf(structured['__proto__'])).toBeNull();
    expect(p.truncated).toBe(true);
    expect('polluted' in {}).toBe(false);
  });
});

describe('RP-1: a skipped member counts as a value', () => {
  /** `n` keys that are too long, then one that fits. With `structuredContent` itself, 4,096 values hold 4,095 members. */
  const afterSkipped = (n: number) =>
    project([], {
      structuredContent: Object.fromEntries([...Array.from({ length: n }, (_, i) => [`${'k'.repeat(1_024)}${i}`, 0]), ['last', 1]]),
    });

  it.each([
    [4_093, { last: 1 }],
    [4_094, { last: 1 }],
    [4_095, {}],
  ])('after %i skipped keys', (n, structured) => {
    const p = afterSkipped(n);
    expect([p.structured, p.truncated]).toEqual([structured, true]);
  });

  it('so does a key equal to an earlier one after U+FFFD, and meta shares the count', () => {
    // 1,024 lone low surrogates, one name: the first is kept, 1,023 are skipped. Then 3,071 members are left.
    const equal = Object.fromEntries(Array.from({ length: 1_024 }, (_, i) => [String.fromCharCode(0xdc00 + i), 0]));
    const members = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, 1]));
    const kept = (n: number) => {
      const p = project([], { structuredContent: { ...equal, ...members(n) } });
      return Object.keys(p.structured as object).length;
    };
    expect([kept(3_070), kept(3_071), kept(3_072)]).toEqual([3_071, 3_072, 3_072]);
    expect(project([], { structuredContent: equal, _meta: members(3_071) }).meta).toEqual(members(3_070));
  });
});

describe('RP-1: the work is bounded before anything is read', () => {
  /** `target`, counting the members and items that are read. */
  const counting = <T extends object>(target: T): [T, () => number] => {
    let reads = 0;
    const isMember = (key: string | symbol) => typeof key === 'string' && key !== 'length' && Object.hasOwn(target, key);
    return [new Proxy(target, { get: (t, key, self) => ((reads += isMember(key) ? 1 : 0), Reflect.get(t, key, self) as unknown) }), () => reads];
  };
  const wide = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, 1]));

  it('a million parts, items or members: only what fits is read', () => {
    const [parts, partReads] = counting(Array.from({ length: 1_000_000 }, () => text('')));
    expect(project(parts).partCount).toBe(1_000_000);
    expect(partReads()).toBe(64);
    const [items, itemReads] = counting(new Array<number>(1_000_000).fill(1));
    project([], { structuredContent: items });
    expect(itemReads()).toBe(4_095);
    const [members, memberReads] = counting(wide(100_000));
    project([], { structuredContent: members });
    expect(memberReads()).toBe(4_095);
  });

  it('members that are skipped end the loop too', () => {
    let looked = 0;
    const keys = Object.fromEntries(Array.from({ length: 100_000 }, (_, i) => [`${'k'.repeat(1_024)}${i}`, 0]));
    const counted = new Proxy(keys, { getOwnPropertyDescriptor: (t, k) => ((looked += 1), Reflect.getOwnPropertyDescriptor(t, k)) });
    project([], { structuredContent: counted });
    // A Proxy is asked twice for each member the loop reaches: by `for…in` and by `Object.hasOwn`.
    expect(looked).toBeLessThanOrEqual(2 * 4_096);
  });

  it('a long string is never encoded past its limit', () => {
    const from = vi.spyOn(Buffer, 'from');
    try {
      const long = 'a'.repeat(1_000_000);
      project([text(long), { type: 'resource_link', mimeType: long, uri: long }], { structuredContent: { a: long, [long]: 1 } });
      expect(Math.max(...from.mock.calls.map(([given]) => (given as unknown as string).length))).toBe(TEXT);
    } finally {
      from.mockRestore();
    }
  });

  it('a level too deep, a spent budget: nothing is read', () => {
    for (const make of [() => new Array<number>(1_000).fill(1), () => wide(1_000)]) {
      const [deep, deepReads] = counting<object>(make());
      project([], { structuredContent: nested(7, deep) });
      const [late, lateReads] = counting<object>(make());
      project(leaving(8), { structuredContent: late, _meta: late });
      expect([deepReads(), lateReads()]).toEqual([0, 0]);
    }
  });
});

describe('RP-2: one plain copy, and a frozen projection', () => {
  const copyOf = (answer: unknown) => copyAnswer(answer as CallToolResult);

  it('is what JSON gives: a getter is read once, and toJSON, a proxy, a class and a hole are resolved', () => {
    let reads = 0;
    const answer = {
      get content() {
        reads += 1;
        return [text(`read ${reads}`)];
      },
      structuredContent: { when: new Date(0), gone: undefined, holes: [1, , 3], nan: NaN },
      _meta: new Proxy({ 'a/b': 1 }, {}),
    };
    expect(copyOf(answer)).toEqual({
      content: [text('read 1')],
      structuredContent: { when: '1970-01-01T00:00:00.000Z', holes: [1, null, 3], nan: null },
      _meta: { 'a/b': 1 },
    });
    expect(reads).toBe(1);
    expect(copyOf({ toJSON: () => ({ content: [text('from toJSON')] }) })).toEqual({ content: [text('from toJSON')] });
  });

  it('nothing the tool changes later reaches the copy, and nothing in the copy reaches the projection', () => {
    const answer = { content: [text('checked')], structuredContent: { a: { b: 1 } }, _meta: { m: [1] } };
    const copy = copyOf(answer)!;
    const sent = JSON.stringify(answer);
    const projection = projectAnswer(copy);
    const shown = JSON.stringify(projection);
    answer.content[0]!.text = 'changed';
    answer.content.push(text('added'));
    answer.structuredContent.a.b = 2;
    expect(JSON.stringify(copy)).toBe(sent);
    (copy.content[0] as { text: string }).text = 'changed';
    (copy as unknown as typeof answer).structuredContent.a.b = 3;
    (copy as unknown as typeof answer)._meta.m.push(2);
    expect(JSON.stringify(projection)).toBe(shown);
  });

  it('reads own members only, whatever was added to Object.prototype', () => {
    const polluted = Object.prototype as Record<string, unknown>;
    polluted.uri = 'x:y';
    try {
      expect(project([{ type: 'resource_link' }], { structuredContent: {} })).toMatchObject({ parts: [{ type: 'resource_link', bytes: 0 }], structured: {}, truncated: false });
      const p = project([{ type: 'resource_link' }], { structuredContent: {} });
      expect([Object.hasOwn(p.parts[0]!, 'uri'), Object.keys(p.structured!)]).toEqual([false, []]);
    } finally {
      delete polluted.uri;
    }
  });

  it('is frozen at every depth', () => {
    const p = project([text('a'), { type: 'nope' }], { structuredContent: { a: [{ b: [] }] }, _meta: { m: { n: {} } } });
    const check = (value: unknown): number => {
      if (typeof value !== 'object' || value === null) return 0;
      expect(Object.isFrozen(value)).toBe(true);
      return Object.values(value).reduce<number>((n, v) => n + check(v), 1);
    };
    expect(check(p)).toBe(11);
  });

  const cycle: Record<string, unknown> = { content: [] };
  cycle.structuredContent = { cycle };
  const revoked = Proxy.revocable({ content: [] }, {});
  revoked.revoke();
  it.each<[string, unknown]>([
    ['a cycle', cycle],
    ['a getter that throws', { content: [], get structuredContent() { throw new Error('no'); } }],
    ['a toJSON that throws', { content: [{ toJSON() { throw new Error('no'); } }] }],
    ['a BigInt', { content: [], structuredContent: { n: 1n } }],
    ['a revoked proxy', revoked.proxy],
    ['nesting too deep to write', { content: [], structuredContent: JSON.parse('['.repeat(200_000) + ']'.repeat(200_000)) as unknown }],
    ['no JSON form', { content: [], toJSON: () => undefined }],
    ['a JSON form that is no answer', { content: [], toJSON: () => 'text' }],
    ['a JSON form without a content array', { content: [], toJSON: () => ({ content: {} }) }],
  ])('an answer that cannot be copied is undefined, never a throw: %s', (_name, answer) => {
    expect(copyOf(answer)).toBeUndefined();
  });
});
