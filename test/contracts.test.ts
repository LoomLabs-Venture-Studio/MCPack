import { describe, it, expect } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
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
  META_LIMITS,
} from '../src/contracts.js';
import { RESERVED_ARGUMENTS } from '../src/canonical.js';
import * as digest from '../src/crypto/digest.js';
import * as root from '../src/index.js';
import * as store from '../src/state/store.js';

// src/contracts.ts is the source of truth for the types of ADR-004 v1, the adapter contracts published in
// docs/contracts.md (contracts draft §1.2, signed 2026-12-11). Every ```ts block in that page marked
// `<!-- contract -->` holds declarations of src/contracts.ts, copied word for word with their JSDoc. These tests
// fail if the two drift: a declaration the page lacks or holds twice, one the file doesn't declare, a renamed field,
// a changed optionality, or an edited or dropped comment. They also keep the file to exported types and `as const`
// constants, and check the constants' values. ADR-004 v0 (`.planning/phases/16-sdk2-identity-spike/`) is superseded
// and no longer compared.

const SOURCE = readFileSync(new URL('../src/contracts.ts', import.meta.url), 'utf8');
const DOC_URL = new URL('../docs/contracts.md', import.meta.url);
/** docs/contracts.md, or nothing while it doesn't exist (every declaration is then reported missing). */
const DOC = existsSync(DOC_URL) ? readFileSync(DOC_URL, 'utf8') : '';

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
  'StartEvidence',
  'EvidenceBase',
  'ToolRef',
  'WouldBeStage',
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
  // Phase 21C: the response hook and sessions.
  'ProjectedPart',
  'ResultProjection',
  'ResponseContext',
  'ResponseOutput',
  'RESPONSE_TIMEOUT_MS',
  'SESSION_IDLE_MS',
  'UnscreenedReason',
  'UnscreenedMark',
  'SessionView',
  // 21A-21a (§15.5)
  'META_LIMITS',
  // 21A-23 (§9.1): a caller record's `meta`
  'MetaEvidence',
  // 21C (§9.1): what a reader of stored evidence may meet
  'UnknownPhaseRecord',
  'EvidenceWireRecord',
  ...MOVED,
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

/**
 * Every top-level statement of a TypeScript text, in order, with the name it declares. A list, not a map by name: a
 * name declared twice (interfaces merge in TypeScript) is there twice, so the checks below see it (#13).
 */
function declarations(source: string): Declaration[] {
  const file = ts.createSourceFile('contracts.ts', source, ts.ScriptTarget.Latest, true);
  const found: Declaration[] = [];
  for (const statement of file.statements) {
    // Start at the declaration's own JSDoc: the /** */ block right before it.
    // A section divider (`// ── … ──`) or a file header further up is not part of it.
    let start = statement.getStart(file);
    const before = source.slice(0, start).trimEnd();
    if (before.endsWith('*/')) start = before.lastIndexOf('/**');
    const name = declarationName(statement, file);
    found.push({ name, text: source.slice(start, statement.getEnd()), statement });
  }
  return found;
}

/** The marker that makes a ```ts block of docs/contracts.md a contract block. */
const CONTRACT_BLOCK = /<!-- contract -->\r?\n```ts\r?\n([\s\S]*?)\r?\n```/g;

/** Every contract block of docs/contracts.md, in page order. */
function docContractBlocks(): string[] {
  return [...DOC.matchAll(CONTRACT_BLOCK)].map((match) => match[1]!);
}

const sourceList = declarations(SOURCE);
const sourceDeclarations = new Map(sourceList.map((declaration) => [declaration.name, declaration]));
const docBlocks = docContractBlocks();
/** Each declaration of the page's contract blocks, with every block that declares it. */
const docDeclarations = new Map<string, Declaration[]>();
for (const block of docBlocks) {
  for (const declaration of declarations(block).values()) {
    docDeclarations.set(declaration.name, [...(docDeclarations.get(declaration.name) ?? []), declaration]);
  }
}

describe('src/contracts.ts', () => {
  it('exports exactly the contract declarations, each once', () => {
    expect(sourceList.map((declaration) => declaration.name).sort()).toEqual([...SLICE].sort());
    // CallerStatusCheck is Phase 18's (run on approval), and internal.
    expect(sourceDeclarations.has('CallerStatusCheck')).toBe(false);
  });

  it('holds only exported types, `as const` constants and number constants, no runtime logic', () => {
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
        const isNumber = init !== undefined && ts.isNumericLiteral(init);
        expect(asConst || isNumber, `${name} is an \`as const\` constant or a number`).toBe(true);
      } else {
        expect(ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)).toBe(true);
      }
    }
  });
});

describe('docs/contracts.md holds src/contracts.ts word for word (ADR-004 v1, contracts draft §1.2)', () => {
  it('has contract blocks', () => {
    expect(DOC, 'docs/contracts.md exists').not.toBe('');
    expect(docBlocks.length).toBeGreaterThan(0);
  });

  it('holds every declaration of src/contracts.ts', () => {
    const missing = [...sourceDeclarations.keys()].filter((name) => !docDeclarations.has(name));
    expect(missing, 'declarations of src/contracts.ts that no contract block of docs/contracts.md holds').toEqual([]);
  });

  it('declares nothing src/contracts.ts doesn\'t', () => {
    const extra = [...docDeclarations.keys()].filter((name) => !sourceDeclarations.has(name));
    expect(extra, 'declarations in docs/contracts.md that src/contracts.ts doesn\'t hold').toEqual([]);
  });

  it('declares each name once', () => {
    const twice = [...docDeclarations].filter(([, found]) => found.length > 1).map(([name]) => name);
    expect(twice, 'declarations held by more than one contract block, or twice in one').toEqual([]);
  });

  it('#13: a name declared twice in one block is collected twice, so the check above sees it', () => {
    const block = '/** One. */\nexport interface Twice {\n  readonly a: 1;\n}\n/** Two. */\nexport interface Twice {\n  readonly b: 2;\n}';
    expect([...declarations(block).values()].map((d) => d.name)).toEqual(['Twice', 'Twice']);
  });

  it.each(SLICE)('%s is word for word the declaration in src/contracts.ts, JSDoc included', (name) => {
    const ours = sourceDeclarations.get(name);
    const doc = docDeclarations.get(name)?.[0];
    expect(ours, `${name} is declared in src/contracts.ts`).toBeDefined();
    expect(doc, `${name} is in a contract block of docs/contracts.md`).toBeDefined();
    expect(normalise(doc!.text)).toBe(normalise(ours!.text));
  });
});

describe('ToolRef names every producer of tool: null', () => {
  it('#14: the raw scan (§4.3) and a closing copy (gate.closing, src/gate.ts refuseClosing)', () => {
    const text = sourceDeclarations.get('ToolRef')!.text;
    expect(text).toContain('the raw scan');
    expect(text).toContain('`gate.closing`');
  });
});

describe('docs/contracts.md §14.2: what `ok` means', () => {
  it('#14: names every hook whose absence puts a required check in notChecked, with its checks', () => {
    const sentence = /A required check whose hook wasn't given[^\n]*/.exec(DOC)?.[0] ?? '';
    // The checks test/conformance-store.test.ts and test/conformance-sink.test.ts find in notChecked without each hook.
    for (const [hook, ids] of [['`fault`', ['S3', 'X1', 'X2']], ['`fault.tearNextAppend`', ['X4']], ['`wrongCredentials`', ['R4']]] as const) {
      expect([hook, sentence.includes(hook)]).toEqual([hook, true]);
      for (const id of ids) expect([hook, id, sentence.includes(id)]).toEqual([hook, id, true]);
    }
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
      'session', 'settlement', 'target', 'tool', 'watch',
    ]);
    expect(RESERVED_RULE_IDS).toEqual(['record_too_large']);
    expect(Object.isFrozen(RESERVED_RULE_PREFIXES)).toBe(true);
    expect(Object.isFrozen(RESERVED_RULE_IDS)).toBe(true);
    // Exported from the package root as values.
    expect(root.RESERVED_RULE_PREFIXES).toBe(RESERVED_RULE_PREFIXES);
    expect(root.RESERVED_RULE_IDS).toBe(RESERVED_RULE_IDS);
    // isReservedRuleId stays internal (20-RV-5): the docs point to these two lists and to checkRiskEngine instead.
    expect(Object.hasOwn(root, 'isReservedRuleId')).toBe(false);
    // isReservedRuleId matches a prefix by the ID's part before its first dot, so no prefix may hold a dot.
    expect(RESERVED_RULE_PREFIXES.filter((prefix) => prefix.includes('.'))).toEqual([]);
  });

  it('META_LIMITS is the signed `_meta` limits (draft §3.2), frozen by `as const`, and not a package export', () => {
    expect({ ...META_LIMITS }).toEqual({ keys: 32, nameBytes: 64, forwardedBytes: 8192, progressTokenBytes: 256 });
    expect(Object.hasOwn(root, 'META_LIMITS')).toBe(false);
  });

  it('PERSISTED_LIMITS holds the identity limits', () => {
    expect(PERSISTED_LIMITS.delegationHops).toBe(8);
    expect(PERSISTED_LIMITS.subjectBytes).toBe(256);
    expect(PERSISTED_LIMITS.roleBytes).toBe(64);
  });
});

// ─── Values signed in the contracts draft ─────────────────────────────────────

/** The member draft §8.1 puts in place of v0's `budgetKey` (B-20-1), as `normalise` writes it. */
const SIGNED_QUOTA_KEY = '/** Stable across token refresh: issuer, tenant, subject, clientId. Plans and quotas key on this. */ readonly quotaKey: string;';

describe('signed values (contracts draft §7, §8.1)', () => {
  it('Principal carries quotaKey with §8.1\'s comment, and no budgetKey', () => {
    const text = normalise(sourceDeclarations.get('Principal')!.text);
    expect(text).toContain(SIGNED_QUOTA_KEY);
    expect(text).not.toContain('budgetKey');
  });

  it('PERSISTED_LIMITS is v0\'s 19 limits, the eight signed identity limits (§7) and Phase 21\'s heldPrincipalBytes and metaEvidenceBytes, exactly', () => {
    expect({ ...PERSISTED_LIMITS }).toEqual({
      toolNameBytes: 128,
      goalChars: 500,
      recordBytes: 16 * 1024,
      batchBytes: 4 * 1024 * 1024,
      heldRequestBytes: 8 * 1024,
      heldResultBytes: 8 * 1024,
      attestationBytes: 4 * 1024,
      resultRefBytes: 256,
      factsBytes: 1024,
      attempts: 8,
      planTargets: 10,
      targetBytes: 128,
      overrideReasonChars: 500,
      rulesFired: 16,
      ruleIdBytes: 64,
      scores: 16,
      delegationHops: 8,
      subjectBytes: 256,
      roleBytes: 64,
      principalScopes: 128,
      scopeBytes: 256,
      principalScopesBytes: 4096,
      issuerBytes: 2048,
      tenantBytes: 289,
      principalKeyBytes: 2048,
      principalClaims: 64,
      claimNameBytes: 256,
      heldPrincipalBytes: 2048,
      metaEvidenceBytes: 4096,
    });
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

/** The sentence that replaced v0's on `RESERVED_ARGS`: the constant is `RESERVED_ARGUMENTS` in `src/canonical.ts`. */
const RESERVED_ARGUMENTS_SENTENCE = 'The argument names in `RESERVED_ARGUMENTS` (`src/canonical.ts`) are reserved on every tool';

/** Draft §8.4's wording, as the `selfApproval` member's comment, citing v1 (§6.2) where the draft cited ADR-003 §5.2. */
const SIGNED_SELF_APPROVAL = '/** `selfApproval` is always `false` in 2.0. Self-approval is refused (docs/contracts.md §6.2); the field stays so a later release can record an allowed one. */ readonly selfApproval: boolean;';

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
  it('RESERVED_TOOLS: its comment names RESERVED_ARGUMENTS, not v0\'s RESERVED_ARGS', () => {
    const text = normalise(sourceDeclarations.get('RESERVED_TOOLS')!.text);
    expect(text).toContain(RESERVED_ARGUMENTS_SENTENCE);
    expect(text).not.toMatch(/\bRESERVED_ARGS\b/);
    expect(RESERVED_ARGUMENTS).toEqual(['plan_handle', 'hold_id']);
  });

  it('ApprovalEvidence.selfApproval has draft §8.4\'s wording', () => {
    expect(normalise(sourceDeclarations.get('ApprovalEvidence')!.text)).toContain(SIGNED_SELF_APPROVAL);
  });

  it('PERSISTED_LIMITS: engine output over the caps is cut (§2.1 rule 6), and the identity limits are named (§7)', () => {
    const text = prose('PERSISTED_LIMITS');
    expect(text).not.toContain('over the rule or score caps is an engine error');
    expect(text).toContain('Engine output over the rule or score caps is cut to them, critical rules kept first');
    expect(text).toContain('The identity limits, delegationHops, subjectBytes and the keys from principalScopes on (docs/contracts.md §2.3)');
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

// ─── [PUBLIC, STABLE] declarations outside src/contracts.ts (20-15b; T-20-15b-01) ──────────

// v1 also copies declarations that live elsewhere in `src/`: the conformance suite's API, `manifestToolPins` and
// `ManifestToolEntry`, `readFileSinkRecords`, `ApproverClientOptions`, and single members of `MCPackHandle`,
// `MCPackApproverListener` and `MCPackMetrics`. Two marks hold them to the code:
// - `<!-- contract: elsewhere -->` before a ```ts block: each declaration in it is a whole exported declaration of
//   one file of `src/` other than contracts.ts, word for word with its JSDoc. A function is compared by its
//   signature: its body and an `async` modifier aren't part of the contract, as in a `.d.ts` file.
// - `<!-- contract: <Interface> members: <path> [<path>…] -->` before a ```ts block that shows the interface with
//   only those members (a path such as `clock.recordsLost` names a member of a member's object type): each named
//   member is word for word the exported interface's, with its JSDoc and any comment on its last line.
// Each declaration's text is normalised as above (`normalise`).

/** One exported top-level declaration of `src/`, outside contracts.ts. */
interface SrcDeclaration {
  readonly path: string;
  readonly text: string;
  readonly statement: ts.Statement;
  readonly file: ts.SourceFile;
}

/** A declaration's text from its own JSDoc, as `declarations` reads it. */
function withJsDoc(text: string, node: ts.Node, file: ts.SourceFile): number {
  const start = node.getStart(file);
  const before = text.slice(0, start).trimEnd();
  return before.endsWith('*/') ? before.lastIndexOf('/**') : start;
}

/** A statement's contract text: from its JSDoc to its end, or, for a function, to its signature's end. */
function contractText(text: string, statement: ts.Statement, file: ts.SourceFile): string {
  const start = withJsDoc(text, statement, file);
  if (ts.isFunctionDeclaration(statement) && statement.body !== undefined) {
    return `${text.slice(start, statement.body.getStart(file)).trimEnd()};`.replace(/\bexport async function\b/, 'export function');
  }
  return text.slice(start, statement.getEnd());
}

/** The name a top-level statement declares, or undefined for other statements. */
function statementName(statement: ts.Statement, file: ts.SourceFile): string | undefined {
  if (ts.isVariableStatement(statement)) return statement.declarationList.declarations[0]!.name.getText(file);
  if (ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)) return statement.name.text;
  if (ts.isFunctionDeclaration(statement)) return statement.name?.text;
  return undefined;
}

/** Every exported top-level declaration in `src/` outside contracts.ts, by name (re-exports aren't declarations). */
function exportedElsewhere(): Map<string, SrcDeclaration[]> {
  const found = new Map<string, SrcDeclaration[]>();
  const paths = readdirSync(SRC, { recursive: true, encoding: 'utf8' })
    .filter((path) => path.endsWith('.ts') && path !== 'contracts.ts')
    .sort();
  for (const path of paths) {
    const text = readFileSync(`${SRC}${path}`, 'utf8');
    const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
    for (const statement of file.statements) {
      const exported = ts.canHaveModifiers(statement)
        && (ts.getModifiers(statement) ?? []).some((modifier) => modifier.getText(file) === 'export');
      const name = exported ? statementName(statement, file) : undefined;
      if (name === undefined) continue;
      found.set(name, [...(found.get(name) ?? []), { path, text, statement, file }]);
    }
  }
  return found;
}

/** The `<!-- contract: elsewhere -->` blocks of docs/contracts.md. */
const ELSEWHERE_BLOCK = /<!-- contract: elsewhere -->\r?\n```ts\r?\n([\s\S]*?)\r?\n```/g;
/** The `<!-- contract: <Interface> members: <paths> -->` blocks of docs/contracts.md. */
const MEMBERS_BLOCK = /<!-- contract: ([A-Za-z_$][\w$]*) members: ([\w$. ]+?) -->\r?\n```ts\r?\n([\s\S]*?)\r?\n```/g;

/** The members of an interface, or of the object type a member's type holds (`{…}`, `Readonly<{…}>`, `null | {…}`). */
function membersOf(node: ts.Node | undefined): readonly ts.TypeElement[] | undefined {
  if (node === undefined) return undefined;
  if (ts.isInterfaceDeclaration(node) || ts.isTypeLiteralNode(node)) return node.members;
  if (ts.isPropertySignature(node)) return membersOf(node.type);
  if (ts.isParenthesizedTypeNode(node)) return membersOf(node.type);
  if (ts.isUnionTypeNode(node)) return node.types.map(membersOf).find((members) => members !== undefined);
  if (ts.isTypeReferenceNode(node)) return node.typeArguments?.map(membersOf).find((members) => members !== undefined);
  return undefined;
}

/** A member's text: from its JSDoc to its end, with a `//` comment on its last line. */
function memberText(text: string, member: ts.TypeElement, file: ts.SourceFile): string {
  const start = withJsDoc(text, member, file);
  let end = member.getEnd();
  const trailing = /^[ \t]*\/\/[^\n]*/.exec(text.slice(end));
  if (trailing !== null) end += trailing[0].length;
  return text.slice(start, end);
}

function memberNamed(members: readonly ts.TypeElement[], name: string, file: ts.SourceFile): ts.TypeElement | undefined {
  return members.find((member) => member.name !== undefined && member.name.getText(file) === name);
}

/**
 * Compare the members a mark names, level by level: the block may hold only the named members (and the members
 * on the way to them), and each named member must be the source's, word for word. Returns the problems found.
 */
function compareMembers(
  where: string,
  block: { readonly text: string; readonly file: ts.SourceFile; readonly members: readonly ts.TypeElement[] },
  source: { readonly text: string; readonly file: ts.SourceFile; readonly members: readonly ts.TypeElement[] },
  paths: readonly (readonly string[])[],
): string[] {
  const problems: string[] = [];
  const heads = new Map<string, (readonly string[])[]>();
  for (const [head, ...rest] of paths) heads.set(head!, [...(heads.get(head!) ?? []), rest]);
  for (const member of block.members) {
    const name = member.name?.getText(block.file);
    if (name === undefined || !heads.has(name)) problems.push(`${where}: the block shows ${name ?? 'a member'}, which the mark doesn't name`);
  }
  for (const [head, rests] of heads) {
    const ours = memberNamed(source.members, head, source.file);
    const shown = memberNamed(block.members, head, block.file);
    if (ours === undefined) {
      problems.push(`${where}.${head}: no such member in src/`);
      continue;
    }
    if (shown === undefined) {
      problems.push(`${where}.${head}: the block doesn't show it`);
      continue;
    }
    if (rests.some((rest) => rest.length === 0)) {
      if (normalise(memberText(block.text, shown, block.file)) !== normalise(memberText(source.text, ours, source.file))) {
        problems.push(`${where}.${head}: differs from src/`);
      }
      continue;
    }
    const inner = membersOf(ours);
    const innerShown = membersOf(shown);
    if (inner === undefined || innerShown === undefined) {
      problems.push(`${where}.${head}: not an object type, so it has no members to name`);
      continue;
    }
    problems.push(...compareMembers(`${where}.${head}`, { ...block, members: innerShown }, { ...source, members: inner }, rests));
  }
  return problems;
}

/** The conformance entry's exports (`src/conformance/index.ts`): each is [PUBLIC, STABLE] (draft §3.2). */
function conformanceExports(): string[] {
  const text = readFileSync(`${SRC}conformance/index.ts`, 'utf8');
  const file = ts.createSourceFile('index.ts', text, ts.ScriptTarget.Latest, true);
  const names: string[] = [];
  for (const statement of file.statements) {
    if (ts.isExportDeclaration(statement) && statement.exportClause !== undefined && ts.isNamedExports(statement.exportClause)) {
      names.push(...statement.exportClause.elements.map((element) => element.name.text));
    }
  }
  return names;
}

/** Whole declarations outside src/contracts.ts that v1 marks [PUBLIC, STABLE] (draft §3.2, §5.2, §5.4, §5.5). */
const ELSEWHERE_REQUIRED = [...conformanceExports(), 'ApproverClientOptions', 'manifestToolPins', 'ManifestToolEntry', 'readFileSinkRecords', 'isKnownEvidenceRecord', 'SessionCondition'];
/** Single members v1 marks [PUBLIC, STABLE] (draft §5.1, §5.6, §9). */
const MEMBERS_REQUIRED = ['ToolRule.dataClasses', 'ToolRule.denyIf', 'HoldRule.when', 'MCPackHandle.destroy', 'MCPackApproverListener.whenActive', 'MCPackMetrics.clock.recordsLost', 'MCPackMetrics.duties'];

describe('docs/contracts.md holds the [PUBLIC, STABLE] declarations outside src/contracts.ts word for word (20-15b)', () => {
  const elsewhere = exportedElsewhere();
  const elsewhereBlocks = [...DOC.matchAll(ELSEWHERE_BLOCK)].map((match) => match[1]!);
  const membersBlocks = [...DOC.matchAll(MEMBERS_BLOCK)].map((match) => ({
    symbol: match[1]!,
    paths: match[2]!.trim().split(/\s+/).map((path) => path.split('.')),
    block: match[3]!,
  }));
  /** Each declaration the elsewhere blocks hold, by name, with its text and every block that holds it. */
  const shownWhole = new Map<string, string[]>();
  const unnamed: string[] = [];
  const overloadsIn = new Map<string, number>();
  for (const [index, block] of elsewhereBlocks.entries()) {
    const file = ts.createSourceFile('block.ts', block, ts.ScriptTarget.Latest, true);
    if (file.statements.length === 0) unnamed.push(`elsewhere block ${index + 1} declares nothing`);
    for (const statement of file.statements) {
      const name = statementName(statement, file);
      if (name === undefined) {
        unnamed.push(`elsewhere block ${index + 1}: a statement that declares no name`);
        continue;
      }
      const text = contractText(block, statement, file);
      const before = shownWhole.get(name) ?? [];
      // A function's overloads stand together in one block and are one declaration.
      const overload = ts.isFunctionDeclaration(statement) && overloadsIn.get(name) === index;
      shownWhole.set(name, overload ? [`${before[0]!}\n${text}`] : [...before, text]);
      overloadsIn.set(name, index);
    }
  }
  const shownMembers = membersBlocks.flatMap(({ symbol, paths }) => paths.map((path) => [symbol, ...path].join('.')));

  it('marks a block for every [PUBLIC, STABLE] declaration and member outside src/contracts.ts', () => {
    expect(ELSEWHERE_REQUIRED.filter((name) => !shownWhole.has(name)), 'declarations no elsewhere block holds').toEqual([]);
    expect(MEMBERS_REQUIRED.filter((path) => !shownMembers.includes(path)), 'members no members block names').toEqual([]);
  });

  it('every elsewhere block names declarations, each once', () => {
    expect(unnamed).toEqual([]);
    expect([...shownWhole].filter(([, texts]) => texts.length > 1).map(([name]) => name)).toEqual([]);
  });

  it('each declaration an elsewhere block holds is one exported declaration of src/, word for word, JSDoc included', () => {
    const problems: string[] = [];
    for (const [name, [shown]] of shownWhole) {
      const found = elsewhere.get(name) ?? [];
      // An overloaded function: its signatures without a body, in one file, are what callers see.
      const signatures = found.filter((d) => ts.isFunctionDeclaration(d.statement) && d.statement.body === undefined);
      if (signatures.length > 0 && found.every((d) => d.path === signatures[0]!.path && ts.isFunctionDeclaration(d.statement))) {
        const joined = signatures.map((d) => contractText(d.text, d.statement, d.file)).join('\n');
        if (normalise(shown!) !== normalise(joined)) problems.push(`${name}: differs from ${signatures[0]!.path}`);
        continue;
      }
      if (found.length !== 1) {
        problems.push(`${name}: ${found.length === 0 ? 'no exported declaration in src/ outside contracts.ts' : `declared in ${found.map((d) => d.path).join(', ')}`}`);
        continue;
      }
      const ours = found[0]!;
      if (normalise(shown!) !== normalise(contractText(ours.text, ours.statement, ours.file))) problems.push(`${name}: differs from ${ours.path}`);
    }
    expect(problems).toEqual([]);
  });

  it('each member a members block names is the exported interface\'s, word for word, JSDoc included', () => {
    const problems: string[] = [];
    for (const { symbol, paths, block } of membersBlocks) {
      const file = ts.createSourceFile('block.ts', block, ts.ScriptTarget.Latest, true);
      const shown = file.statements.filter(ts.isInterfaceDeclaration);
      if (file.statements.length !== 1 || shown.length !== 1 || shown[0]!.name.text !== symbol) {
        problems.push(`${symbol}: the block must hold exactly the interface ${symbol}`);
        continue;
      }
      const found = (elsewhere.get(symbol) ?? []).filter((d) => ts.isInterfaceDeclaration(d.statement));
      if (found.length !== 1) {
        problems.push(`${symbol}: ${found.length === 0 ? 'no exported interface in src/ outside contracts.ts' : 'declared more than once'}`);
        continue;
      }
      const ours = found[0]!;
      problems.push(...compareMembers(
        symbol,
        { text: block, file, members: shown[0]!.members },
        { text: ours.text, file: ours.file, members: (ours.statement as ts.InterfaceDeclaration).members },
        paths,
      ));
    }
    expect(problems).toEqual([]);
  });
});

// ─── The contract map's exports are the package root's (20-RV-5, #11) ─────────────

/** Every name `src/index.ts` exports, types included (read from the source: types are erased at run time). */
function rootExports(): Set<string> {
  const text = readFileSync(`${SRC}index.ts`, 'utf8');
  const file = ts.createSourceFile('index.ts', text, ts.ScriptTarget.Latest, true);
  const names = new Set<string>();
  for (const statement of file.statements) {
    if (ts.isExportDeclaration(statement) && statement.exportClause !== undefined && ts.isNamedExports(statement.exportClause)) {
      for (const element of statement.exportClause.elements) names.add(element.name.text);
    }
  }
  return names;
}

/** The rows of §1's contract map: [contract, mark, where], each cell as written. */
function contractMapRows(): string[][] {
  const section = DOC.slice(DOC.indexOf('## 1. Contract map'), DOC.indexOf('## 2. '));
  return section
    .split('\n')
    .filter((line) => line.startsWith('| ') && !line.startsWith('| Contract |'))
    .map((line) => line.slice(2, -2).split(' | '));
}

describe('the contract map names what the package root exports (20-RV-5, #11)', () => {
  const exported = rootExports();
  const rows = contractMapRows();
  /** The declarations the map places in src/contracts.ts only: `X` in `src/contracts.ts`, or (`X`, `Y` and `Z` are in …). */
  const notExported = new Set(
    rows.flatMap(([, , where]) =>
      [...where!.matchAll(/((?:`[A-Za-z_$][\w$]*`(?:, | and )?)+) (?:are )?\(?in `src\/contracts\.ts`/g)].flatMap((match) =>
        [...match[1]!.matchAll(/`([^`]+)`/g)].map((name) => name[1]!),
      ),
    ),
  );

  it('reads the map: its rows, and the declarations it keeps in src/contracts.ts', () => {
    expect(rows.length).toBeGreaterThan(10);
    expect([...notExported].sort()).toEqual(['CALLER_PHASES', 'EvidenceBase', 'GATE_PHASES', 'HASH_ALGS', 'META_LIMITS', 'PERSISTED_LIMITS', 'RESERVED_TOOLS', 'ToolRef']);
  });

  it('every declaration of src/contracts.ts is exported from the package root, except those the map keeps there', () => {
    const missing = [...sourceDeclarations.keys()].filter((name) => !notExported.has(name) && !exported.has(name));
    expect(missing, 'declarations of src/contracts.ts the map says @llvs/mcpack exports, but src/index.ts doesn\'t').toEqual([]);
    const leaked = [...notExported].filter((name) => exported.has(name));
    expect(leaked, 'declarations the map keeps in src/contracts.ts, but src/index.ts exports').toEqual([]);
  });

  it('every name in a row the map places in @llvs/mcpack is exported from the package root', () => {
    const named = rows
      .filter(([, , where]) => where!.includes('`@llvs/mcpack`'))
      // A name, or `Interface.member` for its interface; a call such as `handle.destroy()` names no export.
      .flatMap(([contract]) => [...contract!.matchAll(/`([A-Za-z_$][\w$]*)(?:\.[\w$]+)?`/g)].map((match) => match[1]!));
    expect(named).toEqual(expect.arrayContaining(['Principal', 'MCPackApproverListener', 'MCPackMetrics', 'manifestToolPins', 'RESERVED_TOOLS']));
    expect(named.filter((name) => !notExported.has(name) && !exported.has(name))).toEqual([]);
  });
});

// ─── Public doc comments cite v1, not planning text (20-15b) ─────────────────────

/** References into `.planning/`, which a reader of the published types can't open. */
const PLANNING_REFERENCE = /contracts draft|CONTRACTS-DRAFT|FORMAT-DRAFT|\bD-\d\d-\d\d\b|\bcarry \w*\d|\bADR-00[0-3]\b|ADR-004 (?:v0|decisions?)\b|\bQA [A-Z]|red team|\bRT-\d|\bboard (?:Q|decision)|\b(?:1[6-9]|20)-(?:\d\d[a-z]?|FIX)\b|\bB-20-\d|\(G\d+\)/;

describe('the declarations v1 copies cite v1, not planning text (20-15b)', () => {
  it('no comment in a marked block cites a planning document, decision, finding or plan', () => {
    const blocks = [...DOC.matchAll(/<!-- contract(?:: [^>]*)? -->\r?\n```ts\r?\n([\s\S]*?)\r?\n```/g)].map((match) => match[1]!);
    expect(blocks.length).toBeGreaterThan(0);
    const cited = blocks.flatMap((block) => block.split('\n')).filter((line) => PLANNING_REFERENCE.test(line)).map((line) => line.trim());
    expect(cited).toEqual([]);
  });
});
