import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import {
  CALLER_PHASES,
  GATE_PHASES,
  HASH_ALGS,
  PERSISTED_LIMITS,
  RESERVED_RULE_IDS,
  RESERVED_RULE_PREFIXES,
  RESERVED_TOOLS,
} from '../src/contracts.js';
import { RESERVED_ARGUMENTS } from '../src/canonical.js';
import * as digest from '../src/crypto/digest.js';
import * as root from '../src/index.js';
import * as store from '../src/state/store.js';

// src/contracts.ts is the identity slice of ADR-004's accepted "Contracts (v0)"
// block, copied word for word (D-17-12). These tests fail if a declaration in
// it drifts from the ADR text: a renamed field, a changed optionality, an
// edited or dropped JSDoc comment, or a declaration the slice must not hold.
// Declarations the signed Phase 20 contracts draft adds, changes or moves here
// (20-14b: the adapter types of draft §2 and the hash and evidence types they
// use) are listed in PHASE_20_PENDING and tested by value instead, until
// ADR-004 v1 exists.

const SOURCE = readFileSync(new URL('../src/contracts.ts', import.meta.url), 'utf8');
const ADR = readFileSync(
  new URL('../.planning/phases/16-sdk2-identity-spike/ADR-004-interface-contracts-v0.md', import.meta.url),
  'utf8',
);

/** The declarations src/contracts.ts moved here in 20-14b (draft §1.2, §2): declared once, here, and re-exported from their old modules. */
const MOVED = [
  // §8.3: the hash types.
  'HASH_ALGS',
  'HashAlg',
  'Digest',
  'KeyedDigest',
  'HashSetting',
  // §2.1: the risk engine.
  'Outcome',
  'Severity',
  'RuleHit',
  'Limits',
  'Decision',
  'PlanView',
  'CallContext',
  'PlanRequest',
  'PlanContext',
  'RiskEngine',
  // §4: the evidence record union and its member types.
  'TruncatedFact',
  'Facts',
  'ApprovalEvidence',
  'CALLER_PHASES',
  'CallerEvidencePhase',
  'GATE_PHASES',
  'GateEvidencePhase',
  'EvidencePhase',
  'ClockEvidence',
  'EvidenceBase',
  'ToolRef',
  'CallerEvidenceRecord',
  'GateEvidenceRecord',
  'EvidenceRecord',
  // §2.2 to §2.4: the sink, the checkpoint store and the checkpoint.
  'Checkpoint',
  'CheckpointStore',
  'EvidenceSink',
];

/** The exported declarations src/contracts.ts holds, and nothing else: the Phase 17 identity slice, the Phase 20 additions and the moved types. */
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
  ...MOVED,
];

/**
 * Declarations the signed Phase 20 contracts draft (`20-CONTRACTS-DRAFT.md`, signed 2026-12-11) adds, changes or
 * moves into this file, each with the section that defines it. ADR-004 v0 has no block for them, or v1's differs from
 * v0's, so each is tested below instead of word for word against v0: by its exact value, or, for a moved one, as
 * declared here and nowhere else in `src/` (20-14b). 20-15b removes this map once `docs/contracts.md` holds the v1
 * block and this test compares against it.
 */
const PHASE_20_PENDING: Readonly<Record<string, string>> = {
  RESERVED_RULE_PREFIXES: '§2.1 rule 8',
  RESERVED_RULE_IDS: '§2.1 rule 8',
  PERSISTED_LIMITS: '§7 (its comment: §2.1 rule 6)',
  Principal: '§8.1',
  RESERVED_TOOLS: '§1.2 (its comment names RESERVED_ARGUMENTS; 20-14b)',
  HASH_ALGS: '§8.3',
  HashAlg: '§8.3',
  Digest: '§8.3',
  KeyedDigest: '§8.3',
  HashSetting: '§8.3',
  Outcome: '§2.1',
  Severity: '§2.1',
  RuleHit: '§2.1',
  Limits: '§2.1',
  Decision: '§2.1',
  PlanView: '§2.1',
  CallContext: '§2.1',
  PlanRequest: '§2.1',
  PlanContext: '§2.1',
  RiskEngine: '§2.1',
  TruncatedFact: '§4',
  Facts: '§4',
  ApprovalEvidence: '§4 (its selfApproval comment: §8.4)',
  CALLER_PHASES: '§4',
  CallerEvidencePhase: '§4',
  GATE_PHASES: '§4',
  GateEvidencePhase: '§4',
  EvidencePhase: '§4',
  ClockEvidence: '§4',
  EvidenceBase: '§4',
  ToolRef: '§4',
  CallerEvidenceRecord: '§4',
  GateEvidenceRecord: '§4',
  EvidenceRecord: '§4',
  Checkpoint: '§2.4',
  CheckpointStore: '§2.3',
  EvidenceSink: '§2.2',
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

  it('exports exactly the contract declarations', () => {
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

// ─── The contract move (20-14b; draft §1.2, §2) ────────────────────────────────

const SRC = fileURLToPath(new URL('../src/', import.meta.url));

/** Every name a file of `src/` declares (an interface, type alias, class, enum, function or variable, at any depth), with the files that declare it. */
function srcDeclarations(): Map<string, string[]> {
  const found = new Map<string, string[]>();
  const files = readdirSync(SRC, { recursive: true, encoding: 'utf8' }).filter((path) => path.endsWith('.ts')).sort();
  for (const path of files) {
    const file = ts.createSourceFile(path, readFileSync(`${SRC}${path}`, 'utf8'), ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node): void => {
      if (
        (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isClassDeclaration(node)
          || ts.isEnumDeclaration(node) || ts.isFunctionDeclaration(node) || ts.isVariableDeclaration(node))
        && node.name !== undefined && ts.isIdentifier(node.name)
      ) {
        const name = node.name.text;
        const where = found.get(name) ?? [];
        if (!where.includes(path)) where.push(path);
        found.set(name, where);
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
  }
  return found;
}

describe('the contract move (20-14b)', () => {
  const declared = srcDeclarations();

  it('every moved declaration is in PHASE_20_PENDING', () => {
    for (const name of MOVED) expect(Object.hasOwn(PHASE_20_PENDING, name), name).toBe(true);
  });

  it.each(MOVED)('%s is exported from src/contracts.ts, a type or an `as const` constant', (name) => {
    const statement = sourceDeclarations.get(name)?.statement;
    expect(statement, `${name} is declared in src/contracts.ts`).toBeDefined();
    const exported = ts.canHaveModifiers(statement!)
      && (ts.getModifiers(statement!) ?? []).some((modifier) => modifier.getText() === 'export');
    expect(exported, `${name} is exported`).toBe(true);
    if (ts.isVariableStatement(statement!)) {
      const init = statement.declarationList.declarations[0]!.initializer;
      expect(init !== undefined && ts.isAsExpression(init) && init.type.getText() === 'const', `${name} is \`as const\``).toBe(true);
    } else {
      expect(ts.isInterfaceDeclaration(statement!) || ts.isTypeAliasDeclaration(statement!), `${name} is a type`).toBe(true);
    }
  });

  it.each(SLICE)('%s is declared in src/contracts.ts and nowhere else in src/', (name) => {
    expect(declared.get(name)).toEqual(['contracts.ts']);
  });

  it('the stored execution no longer shares the public ExecutionRecord\'s name', () => {
    expect(declared.get('ExecutionRecord')).toEqual(['approvals/dead-letter.ts']);
    expect(declared.get('StoredExecution')).toEqual(['holds/hold-store.ts']);
  });

  it('the old modules re-export the moved constants: one array each', () => {
    expect(HASH_ALGS).toEqual(['sha256', 'sha384', 'sha512']);
    expect(digest.HASH_ALGS).toBe(HASH_ALGS);
    expect(store.HASH_ALGS).toBe(HASH_ALGS);
    expect(store.CALLER_PHASES).toBe(CALLER_PHASES);
    expect(store.GATE_PHASES).toBe(GATE_PHASES);
  });
});

// ─── The stale comments (20-14b Task 2; draft §2.1 rule 6, §8.3, §8.4) ──────────

/** v0's sentence on reserved arguments, as `normalise` writes it; the constant is `RESERVED_ARGUMENTS` in `src/canonical.ts`. */
const V0_RESERVED_ARGS = '`RESERVED_ARGS` are reserved on every tool';
const RESERVED_ARGUMENTS_SENTENCE = 'The argument names in `RESERVED_ARGUMENTS` (`src/canonical.ts`) are reserved on every tool';

/** Draft §8.4's wording, as the `selfApproval` member's comment. */
const SIGNED_SELF_APPROVAL = '/** `selfApproval` is always `false` in 2.0. Self-approval is refused (ADR-003 §5.2); the field stays so a later release can record an allowed one. */ readonly selfApproval: boolean;';

/** A declaration's text with each JSDoc line's leading ` * ` removed, then normalised: its comment as prose. */
function prose(name: string): string {
  return normalise(sourceDeclarations.get(name)!.text.replace(/^\s*\*(?!\/)\s?/gm, ''));
}

/** The text of every file of `src/`, by path. */
function srcTexts(): [string, string][] {
  return readdirSync(SRC, { recursive: true, encoding: 'utf8' })
    .filter((path) => path.endsWith('.ts'))
    .sort()
    .map((path) => [path, readFileSync(`${SRC}${path}`, 'utf8')]);
}

describe('the stale comments (20-14b)', () => {
  it('RESERVED_TOOLS: v0\'s declaration word for word, its comment naming RESERVED_ARGUMENTS where v0 says RESERVED_ARGS', () => {
    const v0 = normalise(adrDeclarations.get('RESERVED_TOOLS')!.text);
    expect(v0).toContain(V0_RESERVED_ARGS);
    expect(normalise(sourceDeclarations.get('RESERVED_TOOLS')!.text)).toBe(v0.replace(V0_RESERVED_ARGS, RESERVED_ARGUMENTS_SENTENCE));
    expect(RESERVED_ARGUMENTS).toEqual(['plan_handle', 'hold_id']);
  });

  it('ApprovalEvidence.selfApproval has draft §8.4\'s wording', () => {
    expect(normalise(sourceDeclarations.get('ApprovalEvidence')!.text)).toContain(SIGNED_SELF_APPROVAL);
  });

  it('PERSISTED_LIMITS: engine output over the caps is cut (§2.1 rule 6), and the identity limits are named (§7)', () => {
    const text = prose('PERSISTED_LIMITS');
    expect(text).not.toContain('over the rule or score caps is an engine error');
    expect(text).toContain('Engine output over the rule or score caps is cut to them, critical rules kept first');
    expect(text).toContain('The identity limits, delegationHops, subjectBytes and the keys from principalScopes on (contracts draft §7, 20-07a)');
    expect(text).toContain('refused, never cut down');
  });

  it('HASH_ALGS: 2.0 writes sha384 only; all three are read (§8.3)', () => {
    const text = prose('HASH_ALGS');
    expect(text).not.toContain('can still be chosen');
    expect(text).toContain('2.0 writes sha384 only, and no configuration chooses another');
  });

  it('no comment in src/ says the rulebook allows self-approval, or names RESERVED_ARGS', () => {
    for (const [path, text] of srcTexts()) {
      expect(/rulebook (may )?allow/i.test(text), `${path} says the rulebook allows self-approval`).toBe(false);
      expect(/\bRESERVED_ARGS\b/.test(text), `${path} names RESERVED_ARGS`).toBe(false);
    }
  });
});
