/**
 * The end-to-end example's ledger checker (plan 20-13a; D-20-08; threat
 * T-20-13a-01).
 *
 * The counting upstream (`examples/e2e/counting-upstream.mjs`) appends one
 * JSON line per `tools/call` it receives, before it answers: the tool, the
 * exact `arguments` and the `_meta` as received. The example's driver judges
 * that ledger with `checkDelivery` (`examples/e2e/ledger.ts`): for one tool
 * and one invoice, exactly one delivery; its arguments byte-equal to the
 * canonical form of what the agent sent (without `plan_handle`); and its
 * `_meta` exactly MCPack's two run keys when MCPack ran the call on approval,
 * or none at all on a direct call.
 *
 * The ledger counts deliveries, not effects, so an upstream that deduplicated
 * by idempotency key couldn't hide a second run. These tests show the checker
 * fails on each way a run could go wrong.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalise, checkDelivery, parseLedger, readLedger, RUN_META_KEYS } from '../examples/e2e/ledger.js';
import type { Delivery } from '../examples/e2e/ledger.js';

const RUN_META = { 'mcpack/execution-id': 'exe_AAAAAAAAAAAAAAAAAAAAAA', 'mcpack/idempotency-key': 'mcpack-idk2-BBBBBBBBBBBBBBBBBBBBBB' };

/** A good ledger: a lookup and a refund called directly, then a refund MCPack ran on approval. */
function goodLedger(): Record<string, unknown>[] {
  return [
    { n: 1, tool: 'lookup_invoice', arguments: { invoice_id: 'inv_1002' } },
    { n: 2, tool: 'issue_refund', arguments: { amount: 2500, invoice_id: 'inv_1001' } },
    { n: 3, tool: 'issue_refund', arguments: { amount: 25000, invoice_id: 'inv_1002' }, _meta: { ...RUN_META } },
  ];
}

const lines = (entries: readonly Record<string, unknown>[]): string => entries.map((entry) => `${JSON.stringify(entry)}\n`).join('');

/** What the agent sent for the held refund; the gate adds nothing and removes plan_handle. */
const HELD = { tool: 'issue_refund', arguments: { invoice_id: 'inv_1002', amount: 25000 }, ranOnApproval: true } as const;
const DIRECT = { tool: 'issue_refund', arguments: { invoice_id: 'inv_1001', amount: 2500 }, ranOnApproval: false } as const;
const LOOKUP = { tool: 'lookup_invoice', arguments: { invoice_id: 'inv_1002' }, ranOnApproval: false } as const;

const check = (entries: readonly Record<string, unknown>[], expected: Parameters<typeof checkDelivery>[1]) =>
  checkDelivery(parseLedger(lines(entries)), expected);

describe('canonicalise', () => {
  it('sorts keys by UTF-16 code unit at every depth, with no whitespace', () => {
    expect(canonicalise({ b: 1, a: { d: [3, { y: true, x: null }], c: 'é' } })).toBe('{"a":{"c":"é","d":[3,{"x":null,"y":true}]},"b":1}');
    expect(canonicalise({ é: 1, z: 2, Z: 3 })).toBe('{"Z":3,"z":2,"é":1}');
  });

  it('refuses values JSON cannot carry exactly', () => {
    expect(() => canonicalise(Number.NaN)).toThrow(/canonical/);
    expect(() => canonicalise({ a: undefined })).toThrow(/canonical/);
    expect(() => canonicalise(1n)).toThrow(/canonical/);
  });

  it('refuses a lone UTF-16 surrogate in a value or a name, as RFC 8785 does, and keeps a valid pair', () => {
    const lone = /lone \(unpaired\) UTF-16 surrogate/;
    expect(() => canonicalise('\uD800')).toThrow(lone);
    expect(() => canonicalise('a\uDC00b')).toThrow(lone);
    expect(() => canonicalise('\uDE00\uD83D')).toThrow(lone);
    expect(() => canonicalise({ a: ['ok', '\uDBFF'] })).toThrow(lone);
    expect(() => canonicalise({ ['\uD83D']: 1 })).toThrow(lone);
    expect(canonicalise({ s: '😀' })).toBe(`{"s":"😀"}`);
  });
});

describe('the ledger file', () => {
  it('reads every line in order, and an empty or missing ledger has no deliveries', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcpack-ledger-'));
    try {
      const file = join(dir, 'ledger.jsonl');
      expect(readLedger(file)).toEqual([]);
      writeFileSync(file, '');
      expect(readLedger(file)).toEqual([]);
      writeFileSync(file, lines(goodLedger()));
      expect(readLedger(file).map((d: Delivery) => d.n)).toEqual([1, 2, 3]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a line that is not a delivery fails the whole ledger, by line number', () => {
    expect(() => parseLedger('{"n":1,"tool":"x","arguments":{}}\nnot json\n')).toThrow(/line 2/);
    expect(() => parseLedger('{"n":1,"tool":"x","arguments":{}}\n{"n":2,"tool":"x"')).toThrow(/line 2/);
    expect(() => parseLedger('[1,2]\n')).toThrow(/line 1/);
    expect(() => parseLedger('{"n":1,"arguments":{}}\n')).toThrow(/line 1/);
    expect(() => parseLedger('{"n":"1","tool":"x","arguments":{}}\n')).toThrow(/line 1/);
    expect(() => parseLedger('{"n":1,"tool":"x","arguments":{},"_meta":"k"}\n')).toThrow(/line 1/);
    expect(() => parseLedger('{"n":1,"tool":"x","arguments":{},"extra":1}\n')).toThrow(/line 1/);
  });

  it("journalBytes, the journal's size when the call arrived, is kept when it is a whole number from 0, and fails the ledger otherwise", () => {
    const read = parseLedger('{"n":1,"tool":"x","arguments":{},"journalBytes":4096}\n{"n":2,"tool":"x","arguments":{},"journalBytes":0}\n');
    expect(read.map((delivery) => delivery.journalBytes)).toEqual([4096, 0]);
    expect(parseLedger('{"n":1,"tool":"x","arguments":{}}\n')[0]!.journalBytes).toBeUndefined();
    for (const bad of ['-1', '1.5', '"4096"', 'null', '1e300']) {
      expect(() => parseLedger(`{"n":1,"tool":"x","arguments":{},"journalBytes":${bad}}\n`), bad).toThrow(/line 1/);
    }
  });
});

describe('checkDelivery', () => {
  it('a good ledger passes for the held refund, the direct refund and the lookup', () => {
    for (const expected of [HELD, DIRECT, LOOKUP]) {
      const result = check(goodLedger(), expected);
      expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
    }
    const held = check(goodLedger(), HELD);
    expect(held.ok && held.delivery.n).toBe(3);
    expect([...RUN_META_KEYS]).toEqual(['mcpack/execution-id', 'mcpack/idempotency-key']);
  });

  it('a duplicated delivery fails (the gate ran the held call twice)', () => {
    const entries = goodLedger();
    entries.push({ ...entries[2]!, n: 4 });
    expect(check(entries, HELD)).toEqual({ ok: false, problem: 'issue_refund for inv_1002 was delivered 2 times, not once' });
    // Even when the second delivery is a retry under another execution ID.
    const retried = goodLedger();
    retried.push({ ...retried[2]!, n: 4, _meta: { ...RUN_META, 'mcpack/execution-id': 'exe_CCCCCCCCCCCCCCCCCCCCCC' } });
    expect(check(retried, HELD)).toMatchObject({ ok: false });
  });

  it('a missing delivery fails (the approved call never reached the upstream)', () => {
    expect(check(goodLedger().slice(0, 2), HELD)).toEqual({ ok: false, problem: 'issue_refund for inv_1002 was delivered 0 times, not once' });
    expect(check([], DIRECT)).toMatchObject({ ok: false });
  });

  it('an extra or a missing _meta key fails, and so does _meta on a direct call', () => {
    const extra = goodLedger();
    extra[2] = { ...extra[2]!, _meta: { ...RUN_META, progressToken: 7 } };
    expect(check(extra, HELD)).toEqual({
      ok: false,
      problem: 'issue_refund for inv_1002 carried _meta keys ["mcpack/execution-id","mcpack/idempotency-key","progressToken"], not exactly ["mcpack/execution-id","mcpack/idempotency-key"]',
    });
    const missing = goodLedger();
    missing[2] = { ...missing[2]!, _meta: { 'mcpack/idempotency-key': RUN_META['mcpack/idempotency-key'] } };
    expect(check(missing, HELD)).toMatchObject({ ok: false });
    const none = goodLedger();
    delete none[2]!._meta;
    expect(check(none, HELD)).toEqual({ ok: false, problem: 'issue_refund for inv_1002 carried no _meta, but MCPack ran it on approval' });
    const empty = goodLedger();
    empty[2] = { ...empty[2]!, _meta: { 'mcpack/execution-id': '', 'mcpack/idempotency-key': RUN_META['mcpack/idempotency-key'] } };
    expect(check(empty, HELD)).toMatchObject({ ok: false });
    const direct = goodLedger();
    direct[1] = { ...direct[1]!, _meta: { ...RUN_META } };
    expect(check(direct, DIRECT)).toEqual({ ok: false, problem: 'issue_refund for inv_1001 carried _meta, but it was a direct call' });
    const emptyDirect = goodLedger();
    emptyDirect[1] = { ...emptyDirect[1]!, _meta: {} };
    expect(check(emptyDirect, DIRECT)).toMatchObject({ ok: false });
  });

  it("MCPack's two values have MCPack's formats: exe_ and mcpack-idk2- each with 22 base64url characters", () => {
    const wrong = (meta: Record<string, string>) => {
      const entries = goodLedger();
      entries[2] = { ...entries[2]!, _meta: { ...RUN_META, ...meta } };
      return check(entries, HELD);
    };
    expect(wrong({})).toMatchObject({ ok: true });
    for (const key of ['idk-0.4f9a', 'mcpack-idk1-BBBBBBBBBBBBBBBBBBBBBB', 'mcpack-idk2-BBBBBBBBBBBBBBBBBBBBB', 'mcpack-idk2-BBBBBBBBBBBBBBBBBBBBBBB', 'mcpack-idk2-BBBBBBBBBBBBBBBBBBBB+/', '00000000-0000-4000-8000-000000000000']) {
      expect(wrong({ 'mcpack/idempotency-key': key }), key).toMatchObject({ ok: false, problem: expect.stringContaining('mcpack/idempotency-key') });
    }
    for (const id of ['exe_1', 'exe_AAAAAAAAAAAAAAAAAAAAA', 'exe_AAAAAAAAAAAAAAAAAAAAAAA', 'run_AAAAAAAAAAAAAAAAAAAAAA']) {
      expect(wrong({ 'mcpack/execution-id': id }), id).toMatchObject({ ok: false, problem: expect.stringContaining('mcpack/execution-id') });
    }
  });

  it("the caller's own _meta never arrives: not on a direct call, and not in place of MCPack's values on a run on approval", () => {
    const callerMeta = { 'e2e-agent/note': 'from the agent', 'mcpack/execution-id': 'exe_DDDDDDDDDDDDDDDDDDDDDD', 'mcpack/idempotency-key': 'mcpack-idk2-EEEEEEEEEEEEEEEEEEEEEE' };
    for (const expected of [HELD, DIRECT, LOOKUP]) {
      expect(check(goodLedger(), { ...expected, callerMeta })).toMatchObject({ ok: true });
    }
    const passedOn = goodLedger();
    passedOn[2] = { ...passedOn[2]!, _meta: { ...RUN_META, 'mcpack/idempotency-key': callerMeta['mcpack/idempotency-key'] } };
    expect(check(passedOn, { ...HELD, callerMeta })).toEqual({
      ok: false,
      problem: "issue_refund for inv_1002 carried the caller's own _meta value for mcpack/idempotency-key, not MCPack's",
    });
    // Without callerMeta the same ledger passes: the check needs to know what the caller sent.
    expect(check(passedOn, HELD)).toMatchObject({ ok: true });
    const merged = goodLedger();
    merged[2] = { ...merged[2]!, _meta: { ...RUN_META, 'e2e-agent/note': 'from the agent' } };
    expect(check(merged, { ...HELD, callerMeta })).toMatchObject({ ok: false });
    const direct = goodLedger();
    direct[0] = { ...direct[0]!, _meta: { 'e2e-agent/note': 'from the agent' } };
    expect(check(direct, { ...LOOKUP, callerMeta })).toEqual({ ok: false, problem: 'lookup_invoice for inv_1002 carried _meta, but it was a direct call' });
  });

  it('changed arguments fail: another amount, an added argument, plan_handle passed on, or keys out of canonical order', () => {
    const want = '{"amount":25000,"invoice_id":"inv_1002"}';
    const variants: Record<string, unknown>[] = [
      { amount: 25001, invoice_id: 'inv_1002' },
      { amount: 25000, invoice_id: 'inv_1002', note: 'x' },
      { amount: 25000, invoice_id: 'inv_1002', plan_handle: 'pln_1' },
      { invoice_id: 'inv_1002', amount: 25000 },
      { amount: '25000', invoice_id: 'inv_1002' },
    ];
    for (const args of variants) {
      const entries = goodLedger();
      entries[2] = { ...entries[2]!, arguments: args };
      expect(check(entries, HELD)).toEqual({
        ok: false,
        problem: `issue_refund for inv_1002 arrived with arguments ${JSON.stringify(args)}, not the canonical ${want}`,
      });
    }
  });

  it('deliveries of another tool or another invoice are not counted', () => {
    const entries = goodLedger();
    entries.push({ n: 4, tool: 'lookup_invoice', arguments: { invoice_id: 'inv_1001' } });
    entries.push({ n: 5, tool: 'issue_refund', arguments: { amount: 100, invoice_id: 'inv_9999' } });
    expect(check(entries, HELD)).toMatchObject({ ok: true });
    expect(check(entries, LOOKUP)).toMatchObject({ ok: true });
  });

  it('the expected arguments must name an invoice', () => {
    expect(() => checkDelivery([], { tool: 'issue_refund', arguments: { amount: 1 }, ranOnApproval: false })).toThrow(/invoice_id/);
  });
});
