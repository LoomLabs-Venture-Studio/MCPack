import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { PERSISTED_LIMITS, RESERVED_RULE_IDS, RESERVED_RULE_PREFIXES, RESERVED_TOOLS } from '../src/contracts.js';
import * as root from '../src/index.js';

// src/contracts.ts is the identity slice of ADR-004's accepted "Contracts (v0)"
// block, copied word for word (D-17-12). These tests fail if a declaration in
// it drifts from the ADR text: a renamed field, a changed optionality, an
// edited or dropped JSDoc comment, or a declaration the slice must not hold.
// Declarations the signed Phase 20 contracts draft adds or changes are listed
// in PHASE_20_PENDING and tested by value instead, until ADR-004 v1 exists.

const SOURCE = readFileSync(new URL('../src/contracts.ts', import.meta.url), 'utf8');
const ADR = readFileSync(
  new URL('../.planning/phases/16-sdk2-identity-spike/ADR-004-interface-contracts-v0.md', import.meta.url),
  'utf8',
);

/** The exported declarations the Phase 17 slice holds, and nothing else. */
const SLICE = [
  'DelegationHop',
  'Principal',
  'VerifiedToken',
  'IdentityResolver',
  'PersonResolver',
  'RoleMapping',
  'GateMode',
  'CallToolArguments',
  'RESERVED_TOOLS',
  'PERSISTED_LIMITS',
  'RESERVED_RULE_PREFIXES',
  'RESERVED_RULE_IDS',
];

/**
 * Declarations the signed Phase 20 contracts draft (`20-CONTRACTS-DRAFT.md`, signed 2026-12-11) adds or changes, each
 * with the section that defines it. ADR-004 v0 has no block for them, so each is tested by its exact value below
 * instead of word for word against v0. 20-15b removes this map once `docs/contracts.md` holds the v1 block and this
 * test compares against it.
 */
const PHASE_20_PENDING: Readonly<Record<string, string>> = {
  RESERVED_RULE_PREFIXES: '§2.1 rule 8',
  RESERVED_RULE_IDS: '§2.1 rule 8',
  PERSISTED_LIMITS: '§7',
  Principal: '§8.1',
};

interface Declaration {
  readonly name: string;
  /** From the declaration's own JSDoc comment (if any) to its closing `}` or `;`. */
  readonly text: string;
  readonly statement: ts.Statement;
}

/** Collapse every run of whitespace so formatting alone never counts as drift. */
function normalise(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function declarationName(statement: ts.Statement, file: ts.SourceFile): string {
  if (ts.isVariableStatement(statement)) {
    return statement.declarationList.declarations[0]!.name.getText(file);
  }
  if (ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)) {
    return statement.name.text;
  }
  throw new Error(`unexpected statement: ${statement.getText(file).slice(0, 60)}`);
}

/** Every top-level statement of a TypeScript text, keyed by the name it declares. */
function declarations(source: string): Map<string, Declaration> {
  const file = ts.createSourceFile('contracts.ts', source, ts.ScriptTarget.Latest, true);
  const found = new Map<string, Declaration>();
  for (const statement of file.statements) {
    // Start at the declaration's own JSDoc: the /** */ block right before it.
    // A section divider (`// ── … ──`) or a file header further up is not part of it.
    let start = statement.getStart(file);
    const before = source.slice(0, start).trimEnd();
    if (before.endsWith('*/')) start = before.lastIndexOf('/**');
    const name = declarationName(statement, file);
    found.set(name, { name, text: source.slice(start, statement.getEnd()), statement });
  }
  return found;
}

function adrContractsBlock(): string {
  const match = /## Contracts \(v0\)\r?\n\r?\n```ts\r?\n([\s\S]*?)\r?\n```/.exec(ADR);
  if (!match) throw new Error('ADR-004: the "Contracts (v0)" ts block was not found');
  return match[1]!;
}

const sourceDeclarations = declarations(SOURCE);
const adrBlock = adrContractsBlock();
const adrDeclarations = declarations(adrBlock);
const normalisedAdrBlock = normalise(adrBlock);

describe('src/contracts.ts matches ADR-004 v0 (D-17-12)', () => {
  it('reads the ADR-004 contracts block', () => {
    expect(adrDeclarations.has('Principal')).toBe(true);
    expect(adrDeclarations.has('CallerStatusCheck')).toBe(true);
  });

  it('exports exactly the Phase 17 identity slice', () => {
    expect([...sourceDeclarations.keys()].sort()).toEqual([...SLICE].sort());
    // CallerStatusCheck is Phase 18's (run on approval).
    expect(sourceDeclarations.has('CallerStatusCheck')).toBe(false);
  });

  it('holds only exported types and `as const` constants, no runtime logic', () => {
    for (const { name, statement } of sourceDeclarations.values()) {
      const exported = ts.canHaveModifiers(statement)
        && (ts.getModifiers(statement) ?? []).some((modifier) => modifier.getText() === 'export');
      expect(exported, `${name} is exported`).toBe(true);
      if (ts.isVariableStatement(statement)) {
        expect(statement.declarationList.flags & ts.NodeFlags.Const, `${name} is const`).toBeTruthy();
        let init = statement.declarationList.declarations[0]!.initializer;
        // A frozen constant: `Object.freeze(<literal> as const)`, and nothing else around the literal.
        if (
          init !== undefined && ts.isCallExpression(init) && init.expression.getText() === 'Object.freeze'
          && init.arguments.length === 1
        ) {
          init = init.arguments[0];
        }
        const asConst = init !== undefined && ts.isAsExpression(init) && init.type.getText() === 'const'
          && (ts.isArrayLiteralExpression(init.expression) || ts.isObjectLiteralExpression(init.expression));
        expect(asConst, `${name} is an \`as const\` constant`).toBe(true);
      } else {
        expect(ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)).toBe(true);
      }
    }
  });

  it('every Phase 20 declaration is in the slice', () => {
    for (const name of Object.keys(PHASE_20_PENDING)) expect(SLICE, name).toContain(name);
  });

  it.each(SLICE.filter((name) => !Object.hasOwn(PHASE_20_PENDING, name)))('%s is word for word the ADR-004 declaration, JSDoc included', (name) => {
    const ours = sourceDeclarations.get(name);
    const adr = adrDeclarations.get(name);
    expect(ours, `${name} is declared in src/contracts.ts`).toBeDefined();
    expect(adr, `${name} is declared in ADR-004`).toBeDefined();

    const text = normalise(ours!.text);
    expect(normalisedAdrBlock.includes(text), `${name} appears in the ADR-004 block`).toBe(true);
    expect(text).toBe(normalise(adr!.text));
  });
});

describe('contract constants', () => {
  it('RESERVED_TOOLS is the standard surface', () => {
    expect(RESERVED_TOOLS).toEqual(['search_tools', 'declare_intent', 'call_tool']);
  });

  it('RESERVED_RULE_PREFIXES and RESERVED_RULE_IDS are the signed lists, in order, frozen (draft §2.1 rule 8)', () => {
    expect(RESERVED_RULE_PREFIXES).toEqual([
      'approval', 'args', 'call', 'call_tool', 'caller', 'clock', 'dead_letter', 'engine', 'evidence', 'gate', 'hold',
      'journal', 'mcpack', 'measure', 'plan', 'quota', 'raw_scan', 'response', 'role', 'rules', 'run', 'schema',
      'settlement', 'target', 'tool', 'watch',
    ]);
    expect(RESERVED_RULE_IDS).toEqual(['record_too_large']);
    expect(Object.isFrozen(RESERVED_RULE_PREFIXES)).toBe(true);
    expect(Object.isFrozen(RESERVED_RULE_IDS)).toBe(true);
    // Exported from the package root as values.
    expect(root.RESERVED_RULE_PREFIXES).toBe(RESERVED_RULE_PREFIXES);
    expect(root.RESERVED_RULE_IDS).toBe(RESERVED_RULE_IDS);
    // isReservedRuleId matches a prefix by the ID's part before its first dot, so no prefix may hold a dot.
    expect(RESERVED_RULE_PREFIXES.filter((prefix) => prefix.includes('.'))).toEqual([]);
  });

  it('PERSISTED_LIMITS holds the identity limits', () => {
    expect(PERSISTED_LIMITS.delegationHops).toBe(8);
    expect(PERSISTED_LIMITS.subjectBytes).toBe(256);
    expect(PERSISTED_LIMITS.roleBytes).toBe(64);
  });
});

// ─── Phase 20 pending declarations ─────────────────────────────────────────────

/** The value of a numeric initializer in the ADR block: a literal, or a product of literals (`16 * 1024`). */
function numberOf(node: ts.Expression): number {
  if (ts.isNumericLiteral(node)) return Number(node.text);
  if (ts.isParenthesizedExpression(node)) return numberOf(node.expression);
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.AsteriskToken) {
    return numberOf(node.left) * numberOf(node.right);
  }
  throw new Error(`ADR-004: an initializer that is not a number: ${node.getText()}`);
}

/** ADR-004 v0's PERSISTED_LIMITS, parsed from its block: each key with its value, in order. */
function v0PersistedLimits(): Record<string, number> {
  const statement = adrDeclarations.get('PERSISTED_LIMITS')!.statement as ts.VariableStatement;
  let init = statement.declarationList.declarations[0]!.initializer!;
  if (ts.isAsExpression(init)) init = init.expression;
  if (!ts.isObjectLiteralExpression(init)) throw new Error('ADR-004: PERSISTED_LIMITS is not an object literal');
  const limits: Record<string, number> = {};
  for (const property of init.properties) {
    if (!ts.isPropertyAssignment(property) || !ts.isIdentifier(property.name)) {
      throw new Error('ADR-004: PERSISTED_LIMITS holds something other than `key: number`');
    }
    limits[property.name.text] = numberOf(property.initializer);
  }
  return limits;
}

/** The eight identity limits of the signed draft, §7 (20-07a). */
const SIGNED_IDENTITY_LIMITS = {
  principalScopes: 128,
  scopeBytes: 256,
  principalScopesBytes: 4096,
  issuerBytes: 2048,
  tenantBytes: 289,
  principalKeyBytes: 2048,
  principalClaims: 64,
  claimNameBytes: 256,
} as const;

/** ADR-004 v0's `budgetKey` member, JSDoc included, as `normalise` writes it. */
const V0_BUDGET_KEY = '/** Stable across token refresh: issuer, tenant, subject, clientId. Plans and plan budgets key on this. */ readonly budgetKey: string;';

/** The member draft §8.1 puts in its place (B-20-1). */
const SIGNED_QUOTA_KEY = '/** Stable across token refresh: issuer, tenant, subject, clientId. Plans and quotas key on this. */ readonly quotaKey: string;';

describe('Phase 20 pending declarations (PHASE_20_PENDING)', () => {
  it('each names its draft section', () => {
    for (const [name, section] of Object.entries(PHASE_20_PENDING)) expect(section, name).toMatch(/^§\d+(\.\d+)*( .+)?$/);
  });

  it('Principal (§8.1): v0\'s declaration word for word, its budgetKey member replaced by the draft\'s quotaKey member', () => {
    const v0 = normalise(adrDeclarations.get('Principal')!.text);
    expect(v0).toContain(V0_BUDGET_KEY);
    expect(normalise(sourceDeclarations.get('Principal')!.text)).toBe(v0.replace(V0_BUDGET_KEY, SIGNED_QUOTA_KEY));
  });

  it('PERSISTED_LIMITS (§7): every v0 key keeps its v0 value, and the only other keys are the eight signed identity limits', () => {
    const v0 = v0PersistedLimits();
    expect(Object.keys(v0)).toHaveLength(19);
    expect(v0.recordBytes).toBe(16 * 1024);
    for (const key of Object.keys(SIGNED_IDENTITY_LIMITS)) expect(Object.hasOwn(v0, key), `${key} is new in §7`).toBe(false);
    expect({ ...PERSISTED_LIMITS }).toEqual({ ...v0, ...SIGNED_IDENTITY_LIMITS });
  });
});
