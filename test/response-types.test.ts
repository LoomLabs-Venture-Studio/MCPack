/**
 * Phase 21C, PR 1: the hook's and the session's types. The compile-time checks run in `npm run typecheck:test`:
 * an engine and an adapter written against the types before this change still compile. The runtime checks are the
 * part of FZ-1 that holds now (test/contracts.test.ts holds the types to docs/contracts.md).
 */
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import * as root from '../src/index.js';
import type { CallContext, Decision, EvidenceRecord, EvidenceSink, RiskEngine, RuleHit } from '../src/index.js';

const decide = (ctx: CallContext): Decision => ({
  outcome: 'allow',
  decisionId: ctx.decisionId,
  policyHash: ctx.policyHash,
  engine: { name: 'before', version: '1' },
  scores: {},
  rulesFired: [],
});

/** An engine without the hook. */
const plain: RiskEngine = { name: 'before', version: '1', evaluateCall: decide };

/** An engine with a response method whose context is the call's, and the output written out as it was. */
class Detector implements RiskEngine {
  readonly name = 'before';
  readonly version = '1';
  evaluateCall(ctx: CallContext): Decision {
    return decide(ctx);
  }
  evaluateResponse(_ctx: CallContext, _signal: AbortSignal): { readonly scores: Readonly<Record<string, number>>; readonly rulesFired: readonly RuleHit[] } {
    return { scores: {}, rulesFired: [] };
  }
}

/** A sink written against the record union. */
const sink: EvidenceSink = {
  name: 'before',
  destination: 'memory:before',
  write: async (batch: readonly EvidenceRecord[]) => ({ ackedThroughSeq: batch.at(-1)?.evidenceSeq ?? 0 }),
  close: async () => {},
};

/** A context built without a session. */
const context = (ctx: Omit<CallContext, 'session'>): CallContext => ctx;

const NEW_NAMES = [
  'ProjectedPart',
  'ResultProjection',
  'ResponseContext',
  'ResponseOutput',
  'RESPONSE_TIMEOUT_MS',
  'SESSION_IDLE_MS',
  'UnscreenedReason',
  'UnscreenedMark',
  'SessionView',
];

describe('21C PR 1: types', () => {
  it('an engine and a sink written before the change still compile', () => {
    expect([plain, new Detector(), sink, context]).toHaveLength(4);
  });

  it('the constants are exported with their signed values', () => {
    expect(root.RESPONSE_TIMEOUT_MS).toBe(1_000);
    expect(root.SESSION_IDLE_MS).toBe(86_400_000);
  });

  it('FZ-1 (part): no documented number stands in the comments of the new declarations', () => {
    const text = readFileSync(new URL('../src/contracts.ts', import.meta.url), 'utf8');
    const file = ts.createSourceFile('contracts.ts', text, ts.ScriptTarget.Latest, true);
    const found: string[] = [];
    for (const statement of file.statements) {
      const name = ts.isVariableStatement(statement)
        ? statement.declarationList.declarations[0]!.name.getText(file)
        : (statement as ts.InterfaceDeclaration).name?.getText(file);
      if (name === undefined || !NEW_NAMES.includes(name)) continue;
      found.push(name);
      const full = text.slice(statement.getFullStart(), statement.getEnd());
      for (const [comment] of full.matchAll(/\/\*\*[\s\S]*?\*\//g)) {
        const rest = comment.replace(/§[\d.]+|UTF-8|base64|\[a-z0-9_-\]|v2\.0 \(Phase 21\)/g, '');
        // 0 is a value ("at least 0"), not a limit.
        expect(rest, name).not.toMatch(/[1-9]/);
      }
    }
    expect(found.sort()).toEqual([...NEW_NAMES].sort());
  });
});
