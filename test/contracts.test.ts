import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { PERSISTED_LIMITS, RESERVED_TOOLS } from '../src/contracts.js';

// src/contracts.ts is the identity slice of ADR-004's accepted "Contracts (v0)"
// block, copied word for word (D-17-12). These tests fail if a declaration in
// it drifts from the ADR text: a renamed field, a changed optionality, an
// edited or dropped JSDoc comment, or a declaration the slice must not hold.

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
];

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
        const init = statement.declarationList.declarations[0]!.initializer;
        const asConst = init !== undefined && ts.isAsExpression(init) && init.type.getText() === 'const';
        expect(asConst, `${name} is an \`as const\` constant`).toBe(true);
      } else {
        expect(ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)).toBe(true);
      }
    }
  });

  it.each(SLICE)('%s is word for word the ADR-004 declaration, JSDoc included', (name) => {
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

  it('PERSISTED_LIMITS holds the identity limits', () => {
    expect(PERSISTED_LIMITS.delegationHops).toBe(8);
    expect(PERSISTED_LIMITS.subjectBytes).toBe(256);
    expect(PERSISTED_LIMITS.roleBytes).toBe(64);
  });
});
