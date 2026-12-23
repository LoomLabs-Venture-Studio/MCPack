/**
 * The evidence vocabulary (plan 20-15c; signed draft §8.6, §2.1 rule 8).
 *
 * Rule IDs and fact names are [DOCUMENTED]: 2.x may add them, never rename or
 * remove them, and a reader ignores ones it doesn't know. Their catalogue is
 * `docs/evidence-rules.md` ("Evidence vocabulary"). This test keeps it whole.
 *
 * - **Collection by where values go, not by what they look like.** `src/` is
 *   read with the TypeScript compiler and its type checker, as
 *   `test/guards.test.ts` reads it with the parser. Every string literal and
 *   template literal is followed to where its value ends: through locals,
 *   parameters (into the called function), returns (to the calls), object
 *   properties (to the declared property, or to the reads of an undeclared
 *   one), constant lookup tables (`table[key]`), `push` and `Object.freeze`.
 *   A value that reaches a rule-ID property (`rulesFired`, `rule`, `rules`, or
 *   `RuleHit.id`) is a rule ID core writes.
 * - **Templates.** `` `raw_scan.${reason}` `` is collected as
 *   `raw_scan.<reason>`, and its values where the code fixes them: the span's
 *   literal type, or, for a span typed `string`, the callers or the object
 *   literals that fill it (the transports' `RawScanReason | 'hook'`;
 *   `actorRules`'s `prefix`). Each value is a rule ID.
 * - **Fact names** are the keys written to an object that reaches a `facts`
 *   property: object literal keys, `facts.name = …` and `facts[key] = …`.
 * - **The checks.** The catalogue lists every rule ID, template and fact name
 *   the code writes, and nothing else. Its reserved lists equal
 *   `RESERVED_RULE_PREFIXES` and `RESERVED_RULE_IDS`, and every core rule ID
 *   satisfies `isReservedRuleId`: the audit §2.1 rule 8 promises (plan check
 *   M4). A string under a reserved prefix that is not a rule ID must go
 *   somewhere known (a comparison, a fact key, a message, a file name), and a
 *   rule ID the code compares against must be one it writes.
 * - **The frozen lists.** At the 2.0.0 release,
 *   `test/fixtures/evidence-vocabulary-2.0.0.json` is written once and never
 *   edited: `{ "version": "2.0.0", "ruleIds": [...], "factNames": [...] }`,
 *   from the catalogue's tables. Each later release adds its own file. Every ID
 *   and fact name in any of them must stay in the code and the catalogue.
 *   Until the 2.0.0 file exists, `package.json`'s version must be below 2.0.0,
 *   so the release can't ship without it.
 *
 * Deployment text is outside the vocabulary: a rulebook's own rule IDs and a
 * configured engine's come from configuration at run time, never from a
 * literal in `src/`. So are the conformance suite's seeded sample records
 * (`SYNTHETIC`), which only a sink under test receives.
 *
 * Like the guards, the collection is best-effort: it doesn't see an ID built
 * from data at run time, or one carried through a container the follower
 * doesn't know (a `Map`, a class field read through `this`). The cross-check
 * catches such an ID when it sits under a reserved prefix, and the
 * self-checks run the collector on small sources, so a follower that stops
 * matching fails here too.
 */
import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { RESERVED_RULE_IDS, RESERVED_RULE_PREFIXES } from '../src/contracts.js';
import { isReservedRuleId } from '../src/engine/risk-engine.js';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const CATALOGUE_PATH = 'docs/evidence-rules.md';
const FIXTURES = join(ROOT, 'test', 'fixtures');
const FROZEN = /^evidence-vocabulary-(\d+\.\d+\.\d+)\.json$/;

/** The analysis takes a few seconds on a loaded machine: generous, as no test here is about time. */
const SLOW = 120_000;

// ─── Flows ─────────────────────────────────────────────────────────────────────

/** Where a value ends. */
interface Terminal {
  readonly kind: 'property' | 'read' | 'concat' | 'key' | 'discarded' | 'lib' | 'other';
  /** For messages: `property Draft.rule (src/plans/plan-store.ts)`, `argument paths of join`, `read`, … */
  readonly key: string;
  readonly name?: string;
  readonly container?: string;
}

const READ: Terminal = { kind: 'read', key: 'read' };
const CONCAT: Terminal = { kind: 'concat', key: 'concat' };
const KEY: Terminal = { kind: 'key', key: 'key' };
const DISCARDED: Terminal = { kind: 'discarded', key: 'discarded' };

/** Properties that carry rule IDs to evidence: `CallerEvidenceRecord.rulesFired`, `RuleHit.id`, and the `rule`/`rules` of the results in between. */
const RULE_PROPERTIES: ReadonlySet<string> = new Set(['rulesFired', 'rule', 'rules']);
const isRuleSink = (t: Terminal): boolean =>
  t.kind === 'property' && (RULE_PROPERTIES.has(t.name!) || (t.name === 'id' && t.container === 'RuleHit'));
const isFactsSink = (t: Terminal): boolean => t.kind === 'property' && t.name === 'facts';

/** Library methods that only look at a value. */
const READ_METHODS: ReadonlySet<string> = new Set(['includes', 'indexOf', 'lastIndexOf', 'has', 'startsWith', 'endsWith', 'get', 'delete']);
/** Library methods that add a value to their receiver: it goes where the receiver goes. */
const PUSH_METHODS: ReadonlySet<string> = new Set(['push', 'unshift']);

const K = ts.SyntaxKind;
const isObjectFreeze = (call: ts.CallExpression): boolean =>
  ts.isPropertyAccessExpression(call.expression) &&
  call.expression.name.text === 'freeze' &&
  ts.isIdentifier(call.expression.expression) &&
  call.expression.expression.text === 'Object';

/** A literal's own text is a name, not a value: `{ 'a.b': 1 }`, `interface X { 'a.b': … }`. */
const isNamePosition = (n: ts.Node): boolean => (n.parent as { readonly name?: ts.Node }).name === n;

/** The follower over one program's sources (`isSource`); see the module comment. */
function flowAnalysis(program: ts.Program, isSource: (fileName: string) => boolean, rel: (fileName: string) => string) {
  const checker = program.getTypeChecker();
  const sources = program.getSourceFiles().filter((sf) => isSource(sf.fileName));
  const inSource = (d: ts.Node | undefined): boolean => d !== undefined && isSource(d.getSourceFile().fileName);

  // Every identifier of the sources by its text: references are found among these, then checked by symbol.
  const byName = new Map<string, ts.Identifier[]>();
  for (const sf of sources) {
    const visit = (n: ts.Node): void => {
      if (ts.isIdentifier(n)) {
        const list = byName.get(n.text);
        if (list) list.push(n);
        else byName.set(n.text, [n]);
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }

  function containerName(decl: ts.Node): string {
    for (let p: ts.Node | undefined = decl.parent; p; p = p.parent) {
      if ((ts.isFunctionDeclaration(p) || ts.isMethodDeclaration(p) || ts.isInterfaceDeclaration(p) || ts.isTypeAliasDeclaration(p) || ts.isClassDeclaration(p)) && p.name) {
        return p.name.getText();
      }
      if ((ts.isArrowFunction(p) || ts.isFunctionExpression(p)) && ts.isVariableDeclaration(p.parent) && ts.isIdentifier(p.parent.name)) return p.parent.name.text;
      if ((ts.isArrowFunction(p) || ts.isFunctionExpression(p)) && ts.isPropertyAssignment(p.parent)) return p.parent.name.getText();
      if (ts.isVariableDeclaration(p) && ts.isIdentifier(p.name)) return p.name.text;
    }
    return '(module)';
  }

  const propertyTerminal = (decl: ts.Node, name: string): Terminal => {
    const container = containerName(decl);
    return { kind: 'property', name, container, key: `property ${container}.${name} (${rel(decl.getSourceFile().fileName)})` };
  };

  const isMemberDeclaration = (d: ts.Node): boolean =>
    ts.isPropertySignature(d) || ts.isPropertyDeclaration(d) || ts.isMethodSignature(d) || ts.isMethodDeclaration(d);

  /** `name` of `type` (or a member of its union) when a source file declares it. */
  function propertyOf(type: ts.Type, name: string): ts.Symbol | undefined {
    const t = checker.getNonNullableType(type);
    for (const member of t.isUnion() ? t.types : [t]) {
      const prop = checker.getPropertyOfType(member, name);
      if (prop?.declarations?.some((d) => inSource(d) && isMemberDeclaration(d))) return prop;
    }
    return undefined;
  }

  function enclosingFunction(n: ts.Node): ts.SignatureDeclaration | undefined {
    for (let p = n.parent; p; p = p.parent) if (ts.isFunctionLike(p)) return p;
    return undefined;
  }

  /** The declared type a value at `node` must have, seen through Object.freeze, arrays, parentheses and declared return types. */
  function declaredTypeAt(node: ts.Expression): ts.Type | undefined {
    const p = node.parent;
    if (ts.isParenthesizedExpression(p) || ts.isAsExpression(p) || ts.isSatisfiesExpression(p) || (ts.isCallExpression(p) && isObjectFreeze(p))) {
      return declaredTypeAt(p);
    }
    if (ts.isArrayLiteralExpression(p)) {
      const t = declaredTypeAt(p);
      return t === undefined ? undefined : checker.getIndexTypeOfType(checker.getNonNullableType(t), ts.IndexKind.Number);
    }
    if (ts.isPropertyAssignment(p) && p.initializer === node) {
      const outer = declaredTypeAt(p.parent);
      const prop = outer === undefined ? undefined : propertyOf(outer, p.name.getText());
      return prop === undefined ? undefined : checker.getTypeOfSymbol(prop);
    }
    if (ts.isReturnStatement(p)) {
      const fn = enclosingFunction(p);
      return fn?.type === undefined ? checker.getContextualType(node) : checker.getTypeFromTypeNode(fn.type);
    }
    if (ts.isArrowFunction(p) && p.body === node && p.type !== undefined) return checker.getTypeFromTypeNode(p.type);
    return checker.getContextualType(node);
  }

  /** The identifiers that read `sym` (or a union member declared by its declarations), its own declaration's name excluded. */
  function references(sym: ts.Symbol): ts.Identifier[] {
    const decls = new Set<ts.Node>(sym.declarations ?? []);
    const out: ts.Identifier[] = [];
    for (const id of byName.get(sym.name) ?? []) {
      if (decls.has(id.parent) && (id.parent as ts.NamedDeclaration).name === id) continue;
      const s =
        ts.isShorthandPropertyAssignment(id.parent) && id.parent.name === id
          ? checker.getShorthandAssignmentValueSymbol(id.parent)
          : checker.getSymbolAtLocation(id);
      if (s === undefined) continue;
      if (s === sym || (s.declarations ?? []).some((d) => decls.has(d))) out.push(id);
      else if (s.flags & ts.SymbolFlags.Alias && checker.getAliasedSymbol(s) === sym) out.push(id);
    }
    return out;
  }

  const symbolMemo = new Map<ts.Symbol, Terminal[]>();
  const nodeMemo = new Map<ts.Node, Terminal[]>();
  const propertyMemo = new Map<ts.Node, Terminal[]>();

  /** Where a local's, a parameter's or a constant's value goes: each reference that reads it. */
  function flowsOfSymbol(sym: ts.Symbol): Terminal[] {
    const memo = symbolMemo.get(sym);
    if (memo) return memo;
    symbolMemo.set(sym, []); // a cycle ends here
    const out: Terminal[] = [];
    for (const ref of references(sym)) {
      const p = ref.parent;
      if (ts.isBinaryExpression(p) && p.left === ref && p.operatorToken.kind === K.EqualsToken) continue; // a write
      if (ts.isExportSpecifier(p) || ts.isImportSpecifier(p) || ts.isImportClause(p)) continue;
      if (ts.isPropertyAccessExpression(p) && p.expression === ref) {
        // `x.push(…)` adds to x, whose other reads carry it; any other member is not x's value.
        if (!(PUSH_METHODS.has(p.name.text) && ts.isCallExpression(p.parent))) out.push({ kind: 'other', key: `member ${p.name.text}` });
        continue;
      }
      if (ts.isElementAccessExpression(p) && p.expression === ref) {
        out.push(...flowsOf(p)); // an entry of a table or an array
        continue;
      }
      if (ts.isShorthandPropertyAssignment(p)) {
        out.push(...flowsOfProperty(p, p.name.text));
        continue;
      }
      out.push(...flowsOf(ref));
    }
    symbolMemo.set(sym, out);
    return out;
  }

  /** A declared property: a rule or facts property ends the flow; any other is followed to its reads. */
  function flowsOfDeclaredProperty(decl: ts.Declaration, name: string): Terminal[] {
    const terminal = propertyTerminal(decl, name);
    if (isRuleSink(terminal) || isFactsSink(terminal)) return [terminal];
    const memo = propertyMemo.get(decl);
    if (memo) return memo;
    propertyMemo.set(decl, [terminal]);
    const out: Terminal[] = [];
    for (const id of byName.get(name) ?? []) {
      const p = id.parent;
      if (ts.isPropertyAccessExpression(p) && p.name === id) {
        if (!checker.getSymbolAtLocation(id)?.declarations?.includes(decl)) continue;
        if (ts.isBinaryExpression(p.parent) && p.parent.left === p && p.parent.operatorToken.kind === K.EqualsToken) continue;
        out.push(...flowsOf(p));
      } else if (ts.isBindingElement(p) && (p.propertyName ?? p.name) === id && ts.isObjectBindingPattern(p.parent)) {
        if (!propertyOf(checker.getTypeAtLocation(p.parent), name)?.declarations?.includes(decl)) continue;
        const local = ts.isIdentifier(p.name) ? checker.getSymbolAtLocation(p.name) : undefined;
        if (local) out.push(...flowsOfSymbol(local));
      }
    }
    const result = out.length > 0 ? out : [terminal];
    propertyMemo.set(decl, result);
    return result;
  }

  /** A property of an object literal: the declared property it fills, or (undeclared) its reads and its table's reads. */
  function flowsOfProperty(pa: ts.PropertyAssignment | ts.ShorthandPropertyAssignment, name: string): Terminal[] {
    const obj = pa.parent;
    const declared = declaredTypeAt(obj);
    const prop = declared === undefined ? undefined : propertyOf(declared, name);
    const decl = prop?.declarations?.find((d) => inSource(d) && (ts.isPropertySignature(d) || ts.isPropertyDeclaration(d)));
    if (decl) return flowsOfDeclaredProperty(decl, name);
    const own = checker.getSymbolAtLocation(pa.name);
    const out: Terminal[] = [];
    if (own) for (const ref of references(own)) out.push(...flowsOf(ref.parent));
    out.push(...flowsOfTable(obj));
    if (out.length === 0) out.push(propertyTerminal(pa, name));
    return out;
  }

  /** An object literal kept in a constant and read as `table[key]`. */
  function flowsOfTable(obj: ts.ObjectLiteralExpression): Terminal[] {
    let cur: ts.Node = obj;
    for (;;) {
      const p = cur.parent;
      if (ts.isParenthesizedExpression(p) || ts.isAsExpression(p) || ts.isSatisfiesExpression(p) || (ts.isCallExpression(p) && isObjectFreeze(p))) cur = p;
      else break;
    }
    const decl = cur.parent;
    if (!ts.isVariableDeclaration(decl) || !ts.isIdentifier(decl.name)) return [];
    const sym = checker.getSymbolAtLocation(decl.name);
    if (!sym) return [];
    const out: Terminal[] = [];
    for (const ref of references(sym)) if (ts.isElementAccessExpression(ref.parent) && ref.parent.expression === ref) out.push(...flowsOf(ref.parent));
    return out;
  }

  /** What a function may be called as: its own declaration, and the interface member an object literal's function fills. */
  function signaturesOf(fn: ts.SignatureDeclaration): { readonly name: string | undefined; readonly decls: ReadonlySet<ts.Node> } {
    const decls = new Set<ts.Node>([fn]);
    const holder = ts.isMethodDeclaration(fn) ? fn : fn.parent;
    let name: string | undefined;
    if (ts.isFunctionDeclaration(fn) && fn.name) name = fn.name.text;
    else if (ts.isVariableDeclaration(holder) && ts.isIdentifier(holder.name)) name = holder.name.text;
    else if ((ts.isPropertyAssignment(holder) || ts.isMethodDeclaration(holder)) && ts.isIdentifier(holder.name)) {
      name = holder.name.text;
      if (ts.isObjectLiteralExpression(holder.parent)) {
        const declared = declaredTypeAt(holder.parent);
        const member = declared === undefined ? undefined : propertyOf(declared, name);
        for (const d of member?.declarations ?? []) decls.add(d);
      }
    }
    return { name, decls };
  }

  function callsOf(fn: ts.SignatureDeclaration): ts.CallExpression[] {
    const { name, decls } = signaturesOf(fn);
    const out: ts.CallExpression[] = [];
    for (const id of name === undefined ? [] : (byName.get(name) ?? [])) {
      const callee = ts.isPropertyAccessExpression(id.parent) && id.parent.name === id ? id.parent : id;
      const call = callee.parent;
      if (!ts.isCallExpression(call) || call.expression !== callee) continue;
      const decl = checker.getResolvedSignature(call)?.declaration;
      if (decl !== undefined && decls.has(decl)) out.push(call);
    }
    return out;
  }

  /** Where a function's result goes: its calls. */
  function flowsOfReturn(fn: ts.SignatureDeclaration | undefined): Terminal[] {
    if (fn === undefined) return [{ kind: 'other', key: 'a return outside a function' }];
    const calls = callsOf(fn);
    if (calls.length === 0) return [{ kind: 'other', key: `the result of ${signaturesOf(fn).name ?? 'an unnamed function'} (no call found)` }];
    return calls.flatMap((call) => flowsOf(call));
  }

  /** Where the value of `expr` goes, followed to its terminals. */
  function flowsOf(expr: ts.Node): Terminal[] {
    const memo = nodeMemo.get(expr);
    if (memo) return memo;
    nodeMemo.set(expr, []); // a cycle ends here
    const out = flowsFrom(expr);
    nodeMemo.set(expr, out);
    return out;
  }

  function flowsFrom(expr: ts.Node): Terminal[] {
    let cur: ts.Node = expr;
    for (;;) {
      const p = cur.parent;
      if (
        ts.isParenthesizedExpression(p) || ts.isAsExpression(p) || ts.isSatisfiesExpression(p) || ts.isNonNullExpression(p) ||
        ts.isTypeAssertionExpression(p) || ts.isSpreadElement(p) || ts.isArrayLiteralExpression(p) || ts.isAwaitExpression(p)
      ) {
        cur = p;
        continue;
      }
      if (ts.isConditionalExpression(p)) {
        if (p.condition === cur) return [READ];
        cur = p;
        continue;
      }
      if (ts.isBinaryExpression(p)) {
        const op = p.operatorToken.kind;
        if (op === K.QuestionQuestionToken || op === K.BarBarToken || (op === K.AmpersandAmpersandToken && p.right === cur)) {
          cur = p;
          continue;
        }
        if (op === K.EqualsToken && p.right === cur) {
          const target = ts.isPropertyAccessExpression(p.left) ? p.left.name : p.left;
          const sym = checker.getSymbolAtLocation(target);
          const decl = sym?.declarations?.[0];
          if (sym && decl && inSource(decl) && (ts.isVariableDeclaration(decl) || ts.isParameter(decl) || ts.isBindingElement(decl))) return flowsOfSymbol(sym);
          if (sym && decl && inSource(decl) && (ts.isPropertySignature(decl) || ts.isPropertyDeclaration(decl))) return flowsOfDeclaredProperty(decl, sym.name);
          return [{ kind: 'other', key: `assigned to ${p.left.getText()}` }];
        }
        if ([K.EqualsEqualsEqualsToken, K.ExclamationEqualsEqualsToken, K.EqualsEqualsToken, K.ExclamationEqualsToken, K.AmpersandAmpersandToken, K.InKeyword].includes(op)) {
          return [READ];
        }
        if (op === K.PlusToken || op === K.PlusEqualsToken) return [CONCAT];
        return [{ kind: 'other', key: `operator ${K[op]}` }];
      }
      if (ts.isTemplateSpan(p)) return [CONCAT];
      if (ts.isCallExpression(p) || ts.isNewExpression(p)) {
        if (p.expression === cur) return [{ kind: 'other', key: 'called' }];
        if (ts.isCallExpression(p) && isObjectFreeze(p)) {
          cur = p;
          continue;
        }
        const sig = checker.getResolvedSignature(p);
        const decl = sig?.declaration;
        if (ts.isPropertyAccessExpression(p.expression) && decl !== undefined && !inSource(decl)) {
          const method = p.expression.name.text;
          if (PUSH_METHODS.has(method)) {
            const receiver = p.expression.expression;
            const sym = checker.getSymbolAtLocation(ts.isPropertyAccessExpression(receiver) ? receiver.name : receiver);
            return sym ? flowsOfSymbol(sym) : [{ kind: 'other', key: `pushed to ${receiver.getText()}` }];
          }
          if (READ_METHODS.has(method)) return [READ];
        }
        if (ts.isNewExpression(p) && ts.isIdentifier(p.expression) && p.expression.text === 'Set') return [READ];
        const index = (p.arguments ?? ts.factory.createNodeArray<ts.Expression>()).indexOf(cur as ts.Expression);
        const params = sig?.getParameters() ?? [];
        const param = params[Math.min(index, params.length - 1)];
        if (decl !== undefined && inSource(decl) && param !== undefined) return flowsOfSymbol(param);
        return [{ kind: 'lib', key: `argument ${param?.name ?? String(index)} of ${p.expression.getText()}` }];
      }
      if (ts.isPropertyAssignment(p) && p.initializer === cur) return flowsOfProperty(p, p.name.getText());
      if ((ts.isVariableDeclaration(p) || ts.isPropertyDeclaration(p) || ts.isParameter(p) || ts.isBindingElement(p)) && p.initializer === cur) {
        const sym = ts.isIdentifier(p.name) ? checker.getSymbolAtLocation(p.name) : undefined;
        return sym ? flowsOfSymbol(sym) : [{ kind: 'other', key: 'destructured' }];
      }
      if (ts.isReturnStatement(p)) return flowsOfReturn(enclosingFunction(p));
      if (ts.isArrowFunction(p) && p.body === cur) return flowsOfReturn(p);
      if (ts.isCaseClause(p) || ts.isIfStatement(p) || ts.isPrefixUnaryExpression(p) || ts.isTypeOfExpression(p)) return [READ];
      if (ts.isElementAccessExpression(p) && p.argumentExpression === cur) return [KEY];
      if (ts.isExpressionStatement(p)) return [DISCARDED];
      if (ts.isPropertyAccessExpression(p)) return [{ kind: 'other', key: `member ${p.name.text}` }];
      return [{ kind: 'other', key: `in ${K[p.kind]}` }];
    }
  }

  // ─── Values where the code fixes them ───

  function literalValues(type: ts.Type): string[] | undefined {
    const out: string[] = [];
    for (const t of type.isUnion() ? type.types : [type]) {
      if (t.isStringLiteral() || t.isNumberLiteral()) out.push(String(t.value));
      else if (t.flags & ts.TypeFlags.BooleanLiteral) out.push(checker.typeToString(t));
      else return undefined;
    }
    return out;
  }

  /** The object literals' values for a declared property. */
  function writesOf(decl: ts.Declaration, name: string): ts.Expression[] {
    const out: ts.Expression[] = [];
    for (const id of byName.get(name) ?? []) {
      const p = id.parent;
      if (!(ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) || p.name !== id) continue;
      const declared = declaredTypeAt(p.parent);
      if (!(declared === undefined ? undefined : propertyOf(declared, name))?.declarations?.includes(decl)) continue;
      out.push(ts.isPropertyAssignment(p) ? p.initializer : p.name);
    }
    return out;
  }

  /** Every value an expression can take, or undefined when the code doesn't fix them. */
  function valuesOf(expr: ts.Expression, depth = 0): string[] | undefined {
    const fixed = literalValues(checker.getTypeAtLocation(expr));
    if (fixed !== undefined) return fixed;
    if (depth > 6) return undefined;
    const all = (exprs: readonly ts.Expression[]): string[] | undefined => {
      if (exprs.length === 0) return undefined;
      const out = new Set<string>();
      for (const e of exprs) {
        const values = valuesOf(e, depth + 1);
        if (values === undefined) return undefined;
        for (const v of values) out.add(v);
      }
      return [...out];
    };
    if (ts.isParenthesizedExpression(expr)) return valuesOf(expr.expression, depth);
    if (ts.isIdentifier(expr)) {
      const sym = ts.isShorthandPropertyAssignment(expr.parent) ? checker.getShorthandAssignmentValueSymbol(expr.parent) : checker.getSymbolAtLocation(expr);
      const decl = sym?.valueDeclaration;
      if (decl === undefined || !inSource(decl)) return undefined;
      if (ts.isParameter(decl)) {
        const index = decl.parent.parameters.indexOf(decl);
        return all(callsOf(decl.parent).map((call) => call.arguments[index]).filter((a): a is ts.Expression => a !== undefined));
      }
      if (ts.isBindingElement(decl) && ts.isObjectBindingPattern(decl.parent)) {
        const name = (decl.propertyName ?? decl.name).getText();
        const prop = propertyOf(checker.getTypeAtLocation(decl.parent), name)?.declarations?.find(inSource);
        return prop === undefined ? undefined : all(writesOf(prop, name));
      }
      if (ts.isVariableDeclaration(decl) && decl.initializer !== undefined && (ts.getCombinedNodeFlags(decl) & ts.NodeFlags.Const) !== 0) {
        return valuesOf(decl.initializer, depth + 1);
      }
      return undefined;
    }
    if (ts.isPropertyAccessExpression(expr)) {
      const prop = checker.getSymbolAtLocation(expr.name)?.declarations?.find(inSource);
      return prop === undefined ? undefined : all(writesOf(prop, expr.name.text));
    }
    return undefined;
  }

  /**
   * How a form names a placeholder: `n` for a number, as the catalogue writes a list's index (`target.<n>`), so
   * it stays apart from any other (#13); else the expression's own name, or `value`.
   */
  function placeholder(e: ts.Expression): string {
    if (checker.getTypeAtLocation(e).flags & ts.TypeFlags.NumberLike) return 'n';
    return ts.isIdentifier(e) ? e.text : ts.isPropertyAccessExpression(e) ? e.name.text : 'value';
  }

  type Built = { readonly form: string; readonly head: string; readonly values: readonly string[] | undefined };

  /** A form, its head (the text before the first placeholder) and its values when the code fixes every placeholder. */
  function expandParts(parts: readonly (string | ts.Expression)[]): Built {
    let form = '';
    let head = '';
    let fixed = true;
    let values: string[] | undefined = [''];
    for (const part of parts) {
      if (typeof part === 'string' || ts.isStringLiteralLike(part)) {
        const text = typeof part === 'string' ? part : part.text;
        form += text;
        if (fixed) head += text;
        values = values?.map((pre) => pre + text);
        continue;
      }
      fixed = false;
      form += `<${placeholder(part)}>`;
      const v = valuesOf(part);
      values = values === undefined || v === undefined ? undefined : values.flatMap((pre) => v.map((x) => pre + x));
    }
    return { form, head, values };
  }

  /** A template's parts, in order: its texts and its spans' expressions. */
  const templateParts = (t: ts.TemplateExpression): (string | ts.Expression)[] => [t.head.text, ...t.templateSpans.flatMap((span) => [span.expression, span.literal.text])];

  /** A template's form, `raw_scan.<reason>`, and its values when the code fixes every span. */
  function expandTemplate(t: ts.TemplateExpression): Built {
    return expandParts(templateParts(t));
  }

  /**
   * The outermost `+` of a chain that builds a string (one of its operands is a string literal or a template), as a
   * template is (#13): `'target.' + reason` is `target.<reason>`. Undefined for any other node.
   */
  function expandConcat(n: ts.Node): Built | undefined {
    const isPlus = (e: ts.Node): e is ts.BinaryExpression => ts.isBinaryExpression(e) && e.operatorToken.kind === K.PlusToken;
    if (!isPlus(n) || isPlus(n.parent)) return undefined;
    const parts: (string | ts.Expression)[] = [];
    let text = false;
    const flatten = (e: ts.Expression): void => {
      if (isPlus(e)) {
        flatten(e.left);
        flatten(e.right);
      } else if (ts.isTemplateExpression(e)) {
        text = true;
        parts.push(...templateParts(e));
      } else {
        if (ts.isStringLiteralLike(e)) text = true;
        parts.push(e);
      }
    };
    flatten(n);
    return text ? expandParts(parts) : undefined;
  }

  return { checker, sources, flowsOf, flowsOfSymbol, references, expandTemplate, expandConcat, literalValues };
}

// ─── The vocabulary ────────────────────────────────────────────────────────────

/**
 * Files whose rule IDs and fact names are not core's: the conformance suite's
 * seeded sample records (draft §3.4), which only a sink under test receives.
 */
const SYNTHETIC: ReadonlyMap<string, string> = new Map([
  ['src/conformance/records.ts', "the conformance suite's seeded sample records, sent only to a sink under test"],
]);

/**
 * Where a string under a reserved prefix may go without being a rule ID, by
 * its terminal (comparisons, fact keys, messages and discarded values are
 * always fine). A new entry needs a reason.
 */
const NOT_RULE_DESTINATIONS: ReadonlyMap<string, string> = new Map([
  ['argument paths of join', 'a file name in the journal directory (journal.kept, journal.compact.tmp, …)'],
  ['argument description of Symbol', "a sentinel symbol's description (mcpack.missing)"],
]);

interface Vocabulary {
  /** Rule ID → its sites (`src/…:line`). */
  readonly ruleIds: ReadonlyMap<string, readonly string[]>;
  /** Template form → its values (undefined: not fixed by the code) and sites. */
  readonly templates: ReadonlyMap<string, { readonly values: readonly string[] | undefined; readonly heads: readonly string[]; readonly sites: readonly string[] }>;
  /** Fact name (templates as forms, `target.<i>`) → its sites. */
  readonly factNames: ReadonlyMap<string, readonly string[]>;
  /** Rule IDs and fact names from `SYNTHETIC` files: not core's. */
  readonly synthetic: readonly string[];
  /** Strings under a reserved prefix that went somewhere unknown, and compared rule IDs no code writes. */
  readonly strays: readonly string[];
}

const addTo = (map: Map<string, string[]>, key: string, site: string): void => {
  const list = map.get(key);
  if (list === undefined) map.set(key, [site]);
  else if (!list.includes(site)) list.push(site);
};

/**
 * A string shaped like a dotted rule ID under a reserved prefix: `hold.expired`,
 * or a template's head `hold.after_`. Messages (`hold.reason is not …`), record
 * field paths (`approval.approverKey`) and undotted codes, which other
 * vocabularies share (`record_too_large` is also a store conflict), are not.
 */
const looksReserved = (text: string, template: boolean): boolean => {
  const dot = text.indexOf('.');
  if (dot <= 0 || !isReservedRuleId(text.slice(0, dot))) return false;
  return template ? /^[a-z][a-z0-9_]*\.[a-z0-9_.]*$/.test(text) : /^[a-z][a-z0-9_]*(\.[a-z0-9_]+)+$/.test(text);
};

/** Collect the vocabulary of the program's files under `<root>/src/`. */
function collectVocabulary(program: ts.Program, root: string): Vocabulary {
  const srcDir = join(root, 'src') + sep;
  const rel = (fileName: string): string => relative(root, fileName).split(sep).join('/');
  const a = flowAnalysis(program, (f) => f.startsWith(srcDir), rel);

  const ruleIds = new Map<string, string[]>();
  const templates = new Map<string, { values: readonly string[] | undefined; heads: string[]; sites: string[] }>();
  const factNames = new Map<string, string[]>();
  const synthetic = new Set<string>();
  const strays: string[] = [];
  const reads: Array<{ readonly value: string; readonly site: string }> = [];

  const factName = (name: ts.Node, sf: ts.SourceFile): string | undefined => {
    if (ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name)) return name.text;
    if (ts.isComputedPropertyName(name)) return factName(name.expression, sf);
    if (ts.isTemplateExpression(name)) return a.expandTemplate(name).form;
    const built = a.expandConcat(name);
    if (built !== undefined) return built.form;
    return undefined; // a name copied from data, not one core chooses
  };

  for (const sf of a.sources) {
    const file = rel(sf.fileName);
    const synth = SYNTHETIC.has(file);
    const siteOf = (n: ts.Node): string => `${file}:${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1}`;
    const addRule = (id: string, site: string): void => {
      if (synth) synthetic.add(id);
      else addTo(ruleIds, id, site);
    };
    const addFact = (name: string, site: string): void => {
      if (synth) synthetic.add(name);
      else addTo(factNames, name, site);
    };

    const visit = (n: ts.Node): void => {
      const literal = ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n);
      // A template, or a + chain that builds a string, is a form; its parts are visited below too (#13).
      const built = ts.isTemplateExpression(n) ? a.expandTemplate(n) : a.expandConcat(n);
      const value =
        (literal || built !== undefined) &&
        !isNamePosition(n) &&
        !ts.isLiteralTypeNode(n.parent) &&
        !ts.isImportDeclaration(n.parent) &&
        !ts.isExportDeclaration(n.parent) &&
        !ts.isExternalModuleReference(n.parent);
      if (value) {
        const terminals = a.flowsOf(n);
        const text = literal ? n.text : built!.head;
        if (terminals.some(isRuleSink)) {
          if (built !== undefined) {
            const t = built;
            const entry = templates.get(t.form) ?? { values: t.values, heads: [], sites: [] };
            if (!synth) templates.set(t.form, { values: entry.values === undefined || t.values === undefined ? undefined : [...new Set([...entry.values, ...t.values])], heads: [...entry.heads, t.head], sites: [...entry.sites, siteOf(n)] });
            for (const v of t.values ?? []) addRule(v, siteOf(n));
          } else addRule(text, siteOf(n));
        } else if (looksReserved(text, !literal)) {
          for (const t of terminals) {
            if (t.kind === 'read') reads.push({ value: literal ? text : n.getText(sf), site: siteOf(n) });
            else if (t.kind === 'concat' || t.kind === 'key' || t.kind === 'discarded' || NOT_RULE_DESTINATIONS.has(t.key)) continue;
            else strays.push(`${siteOf(n)}: "${text}…" goes to ${t.key}: a rule ID the collector can't follow there, or list the destination in NOT_RULE_DESTINATIONS`);
          }
        }
      }

      // Fact names: the keys of an object that reaches a `facts` property.
      if (ts.isObjectLiteralExpression(n) && a.flowsOf(n).some(isFactsSink)) {
        for (const p of n.properties) {
          const name = p.name === undefined ? undefined : factName(p.name, sf);
          if (name !== undefined) addFact(name, siteOf(p));
        }
      }
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer !== undefined && ts.isObjectLiteralExpression(n.initializer)) {
        const sym = a.checker.getSymbolAtLocation(n.name);
        if (sym !== undefined && a.flowsOfSymbol(sym).some(isFactsSink)) {
          for (const ref of a.references(sym)) {
            const p = ref.parent;
            const written = ts.isBinaryExpression(p.parent) && p.parent.left === p && p.parent.operatorToken.kind === K.EqualsToken;
            if (!written) continue;
            if (ts.isPropertyAccessExpression(p) && p.expression === ref) addFact(p.name.text, siteOf(p));
            if (ts.isElementAccessExpression(p) && p.expression === ref) {
              const name = factName(p.argumentExpression, sf);
              if (name !== undefined) addFact(name, siteOf(p));
            }
          }
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }

  // A rule ID the code compares against is one it writes (or a hold event type, which shares `hold.`).
  const eventTypes = new Set<string>();
  for (const sf of a.sources) {
    for (const s of sf.statements) {
      if (ts.isTypeAliasDeclaration(s) && s.name.text === 'HoldEventType') {
        for (const v of a.literalValues(a.checker.getTypeAtLocation(s.name)) ?? []) eventTypes.add(v);
      }
    }
  }
  for (const { value, site } of reads) {
    if (!ruleIds.has(value) && !eventTypes.has(value)) strays.push(`${site}: "${value}" is compared against, but no code writes it as a rule ID`);
  }

  return { ruleIds, templates, factNames, synthetic: [...synthetic].sort(), strays };
}

// ─── The catalogue ─────────────────────────────────────────────────────────────

/** The section headings the page keeps (level 2); the tests read them by name. */
const SECTIONS = {
  ruleIds: 'Rule IDs',
  templates: 'Rule IDs built from a template',
  reserved: 'Reserved prefixes and IDs',
  facts: 'Fact names',
} as const;

interface Catalogue {
  readonly ruleIds: ReadonlySet<string>;
  /** Template form → the rule IDs its row's values give. */
  readonly templates: ReadonlyMap<string, readonly string[]>;
  readonly reservedPrefixes: readonly string[];
  readonly reservedIds: readonly string[];
  readonly factNames: ReadonlySet<string>;
}

const codeSpans = (cell: string): string[] => [...cell.matchAll(/`([^`]+)`/g)].map((m) => m[1]!);
const cellsOf = (row: string): string[] => row.replace(/^\|/, '').replace(/\|\s*$/, '').split(/(?<!\\)\|/).map((c) => c.trim());

/**
 * The rule IDs a template row gives: its form with each placeholder replaced
 * by a value of its group. Groups are separated by `×`: the row
 * `<actor>.<overlap>` | `approval`, `dead_letter` × `self_approval` gives
 * `approval.self_approval` and `dead_letter.self_approval`.
 */
function expandRow(form: string, cell: string): string[] {
  const groups = cell.split('×').map(codeSpans);
  const fixed = form.split(/<[^>]*>/);
  if (fixed.length - 1 !== groups.length) return [];
  let out = [fixed[0]!];
  groups.forEach((values, i) => {
    out = out.flatMap((pre) => values.map((v) => pre + v + fixed[i + 1]!));
  });
  return out;
}

/** Read the catalogue's tables: the first cell's code spans, by section. */
function parseCatalogue(markdown: string): Catalogue {
  const ruleIds = new Set<string>();
  const templates = new Map<string, readonly string[]>();
  const factNames = new Set<string>();
  let reservedPrefixes: string[] = [];
  let reservedIds: string[] = [];
  let section = '';
  for (const line of markdown.split('\n')) {
    const heading = /^## (.+?)\s*$/.exec(line);
    if (heading) {
      section = heading[1]!;
      continue;
    }
    if (!line.startsWith('|') || /^\|[\s:|-]+\|?\s*$/.test(line)) continue;
    const cells = cellsOf(line);
    const first = codeSpans(cells[0] ?? '');
    if (section === SECTIONS.ruleIds) first.forEach((id) => ruleIds.add(id));
    else if (section === SECTIONS.templates && first[0] !== undefined) templates.set(first[0], expandRow(first[0], cells[1] ?? ''));
    else if (section === SECTIONS.facts) first.forEach((f) => factNames.add(f));
    else if (section === SECTIONS.reserved) {
      if (first[0] === 'RESERVED_RULE_PREFIXES') reservedPrefixes = codeSpans(cells[1] ?? '');
      if (first[0] === 'RESERVED_RULE_IDS') reservedIds = codeSpans(cells[1] ?? '');
    }
  }
  return { ruleIds, templates, reservedPrefixes, reservedIds, factNames };
}

/**
 * `raw_scan.<reason>` and `raw_scan.<…>` are one template: placeholder names are the page's own. But `<n>`, a list's
 * index (a number, as the collector names one), stays apart from any other: `target.<n>` is not `target.<path>` (#13).
 */
const shapeOf = (form: string): string => form.replace(/<([^>]*)>/g, (_whole, name: string) => (name === 'n' ? '<#>' : '<>'));

/** What the catalogue lacks or lists in excess, against the code. */
function catalogueProblems(vocab: Vocabulary, catalogue: Catalogue): string[] {
  const problems: string[] = [];
  for (const [id, sites] of vocab.ruleIds) if (!catalogue.ruleIds.has(id)) problems.push(`rule ID ${id} (${sites[0]}) is missing from ${CATALOGUE_PATH}`);
  for (const id of catalogue.ruleIds) if (!vocab.ruleIds.has(id)) problems.push(`rule ID ${id} is in ${CATALOGUE_PATH}, but no code writes it`);
  // A template's row: the same form, placeholders aside, and the same values.
  const idsKey = (ids: readonly string[]): string => [...new Set(ids)].sort().join(' ');
  const rows = [...catalogue.templates].map(([form, ids]) => ({ form, shape: shapeOf(form), ids: idsKey(ids) }));
  const matched = new Set<string>();
  for (const [form, { values, sites }] of vocab.templates) {
    const row = rows.find((r) => r.shape === shapeOf(form) && r.ids === idsKey(values ?? []));
    if (row === undefined) problems.push(`template ${form} (${sites[0]}) is missing from ${CATALOGUE_PATH}, or its values differ`);
    else matched.add(row.form);
  }
  for (const { form } of rows) if (!matched.has(form)) problems.push(`template ${form} is in ${CATALOGUE_PATH}, but no code builds it with those values`);
  const factShapes = new Set([...catalogue.factNames].map(shapeOf));
  const codeFactShapes = new Set([...vocab.factNames.keys()].map(shapeOf));
  for (const [name, sites] of vocab.factNames) if (!factShapes.has(shapeOf(name))) problems.push(`fact name ${name} (${sites[0]}) is missing from ${CATALOGUE_PATH}`);
  for (const name of catalogue.factNames) if (!codeFactShapes.has(shapeOf(name))) problems.push(`fact name ${name} is in ${CATALOGUE_PATH}, but no code writes it`);
  if (catalogue.reservedPrefixes.join(' ') !== RESERVED_RULE_PREFIXES.join(' ')) problems.push(`the reserved prefixes in ${CATALOGUE_PATH} are not RESERVED_RULE_PREFIXES, in order`);
  if (catalogue.reservedIds.join(' ') !== RESERVED_RULE_IDS.join(' ')) problems.push(`the reserved IDs in ${CATALOGUE_PATH} are not RESERVED_RULE_IDS, in order`);
  return problems;
}

/** Core's rule IDs that an engine could also write: each must satisfy isReservedRuleId (§2.1 rule 8; plan check M4). */
function reservedProblems(vocab: Vocabulary): string[] {
  const problems: string[] = [];
  for (const [id, sites] of vocab.ruleIds) if (!isReservedRuleId(id)) problems.push(`rule ID ${id} (${sites[0]}) is outside RESERVED_RULE_PREFIXES and RESERVED_RULE_IDS`);
  for (const [form, { values, heads, sites }] of vocab.templates) {
    if (values !== undefined) continue; // its values are checked above
    if (!heads.every((head) => head.includes('.') && isReservedRuleId(head.slice(0, head.indexOf('.'))))) {
      problems.push(`template ${form} (${sites[0]}) has values the code doesn't fix and no reserved prefix of its own`);
    }
  }
  return problems;
}

// ─── The frozen lists ──────────────────────────────────────────────────────────

interface FrozenList {
  readonly version: string;
  readonly ruleIds: readonly string[];
  readonly factNames: readonly string[];
}

/** A frozen list's IDs and fact names that the code or the catalogue lost: the 2.x rule (never rename or remove). */
function frozenProblems(file: string, frozen: FrozenList, vocab: Vocabulary, catalogue: Catalogue): string[] {
  const problems: string[] = [];
  const codeFacts = new Set([...vocab.factNames.keys()].map(shapeOf));
  const pageFacts = new Set([...catalogue.factNames].map(shapeOf));
  for (const id of frozen.ruleIds) {
    if (!vocab.ruleIds.has(id)) problems.push(`${file}: rule ID ${id} is no longer written by the code (2.x never removes or renames one)`);
    if (!catalogue.ruleIds.has(id)) problems.push(`${file}: rule ID ${id} is missing from ${CATALOGUE_PATH}`);
  }
  for (const name of frozen.factNames) {
    if (!codeFacts.has(shapeOf(name))) problems.push(`${file}: fact name ${name} is no longer written by the code (2.x never removes or renames one)`);
    if (!pageFacts.has(shapeOf(name))) problems.push(`${file}: fact name ${name} is missing from ${CATALOGUE_PATH}`);
  }
  return problems;
}

/** Semver precedence against 2.0.0: a 2.0.0 prerelease is still below it. */
function belowTwo(version: string): boolean {
  const m = /^(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?(\+.*)?$/.exec(version);
  if (m === null) throw new Error(`package.json's version ${version} is not semver`);
  const [major, minor, patch] = [Number(m[1]), Number(m[2]), Number(m[3])];
  return major < 2 || (major === 2 && minor === 0 && patch === 0 && m[4] !== undefined);
}

// ─── Programs ──────────────────────────────────────────────────────────────────

/** `src/` as `tsc -p .` compiles it. */
function sourceProgram(): ts.Program {
  const configPath = join(ROOT, 'tsconfig.json');
  const read = ts.readConfigFile(configPath, ts.sys.readFile);
  if (read.error !== undefined) throw new Error(ts.flattenDiagnosticMessageText(read.error.messageText, '\n'));
  const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, ROOT, undefined, configPath);
  return ts.createProgram({ rootNames: parsed.fileNames, options: parsed.options });
}

/** A program of small inline sources under `/vocabulary-self-check/src/`, for the self-checks. */
const VIRTUAL_ROOT = join(sep, 'vocabulary-self-check');
function virtualProgram(files: Readonly<Record<string, string>>): ts.Program {
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, strict: true, noEmit: true, types: [], lib: ['lib.es2022.d.ts'],
  };
  const host = ts.createCompilerHost(options, true);
  const named = new Map(Object.entries(files).map(([name, text]) => [join(VIRTUAL_ROOT, 'src', name), text]));
  const { getSourceFile, fileExists, readFile } = host;
  host.getSourceFile = (fileName, language, onError) => {
    const text = named.get(fileName);
    return text === undefined ? getSourceFile.call(host, fileName, language, onError) : ts.createSourceFile(fileName, text, language, true);
  };
  host.fileExists = (fileName) => named.has(fileName) || fileExists.call(host, fileName);
  // Module resolution asks whether the folder exists before it looks for `./contracts.js`'s `.ts`.
  host.directoryExists = (dir) => dir === VIRTUAL_ROOT || dir.startsWith(VIRTUAL_ROOT + sep) || ts.sys.directoryExists(dir);
  host.readFile = (fileName) => named.get(fileName) ?? readFile.call(host, fileName);
  return ts.createProgram({ rootNames: [...named.keys()], options, host });
}

// ─── Tests ─────────────────────────────────────────────────────────────────────

describe('the evidence vocabulary (draft §8.6; plan 20-15c)', () => {
  let vocab: Vocabulary;
  let catalogue: Catalogue;
  const vocabulary = (): Vocabulary => (vocab ??= collectVocabulary(sourceProgram(), ROOT));
  const page = (): Catalogue => (catalogue ??= parseCatalogue(readFileSync(join(ROOT, CATALOGUE_PATH), 'utf8')));

  it('the collection reaches the pipeline, holds, plans, approvals, dead letters, the engines and the journal', { timeout: SLOW }, () => {
    const v = vocabulary();
    expect(v.ruleIds.size).toBeGreaterThanOrEqual(150);
    for (const id of [
      'role.not_visible', 'hold.check_back', 'rules.forbidden', 'args.not_object', 'plan.required', 'quota.rolling_cap', 'record_too_large',
      'engine.error', 'engine.timeout', 'rules.no_entry', 'hold.threshold', 'evidence.buffer_full', 'journal.superseded', 'gate.closing',
      'raw_scan.hook', 'approval.not_verified', 'dead_letter.self_approval', 'hold.after_uncertain', 'hold.after_settled_done',
      'hold.after_settled_not_done', 'settlement.contradicted', 'plan.deployment_limit', 'quota.failed_timeout',
      // 21A-08a: a call's commit refuses with the D9 causes, the failed journal, the timed-out wait and the fence.
      'journal.disk_low', 'journal.failed', 'journal.durable_timeout',
    ]) {
      expect(v.ruleIds.has(id), id).toBe(true);
    }
    expect([...v.factNames.keys()].sort()).toContain('target');
    // The conformance suite's sample records are its own, not core's (SYNTHETIC).
    expect(v.synthetic).toEqual(['amount', 'currency', 'r\u00e8gle.\u00e9lev\u00e9e', 'sample.deny', 'sample.hold', 'sample.\u{1F512}']);
  });

  it('every template is fixed by the code: its values are rule IDs', { timeout: SLOW }, () => {
    const open = [...vocabulary().templates].filter(([, t]) => t.values === undefined).map(([form, t]) => `${form} (${t.sites[0]})`);
    expect(open).toEqual([]);
  });

  it(`${CATALOGUE_PATH} lists every rule ID, template and fact name the code writes, and nothing else`, { timeout: SLOW }, () => {
    const c = page();
    expect(c.ruleIds.size, `the "${SECTIONS.ruleIds}" section's tables`).toBeGreaterThan(0);
    expect(c.templates.size, `the "${SECTIONS.templates}" section's table`).toBeGreaterThan(0);
    expect(c.factNames.size, `the "${SECTIONS.facts}" section's table`).toBeGreaterThan(0);
    expect(catalogueProblems(vocabulary(), c)).toEqual([]);
  });

  it('the catalogue holds the rule IDs 21A-16a added (draft §4)', () => {
    for (const id of ['hold.approvers_incompatible', 'plan.approvers_incompatible', 'rules.other_hold']) expect(page().ruleIds.has(id), id).toBe(true);
  });

  it('the catalogue holds the rule IDs 21A-16b added (draft §4)', () => {
    for (const id of ['hold.legacy', 'plan.legacy']) expect(page().ruleIds.has(id), id).toBe(true);
  });

  it('the catalogue holds the rule IDs Phase 20 added (draft §8.6)', () => {
    for (const id of ['hold.after_uncertain', 'hold.after_settled_done', 'hold.after_settled_not_done', 'gate.closing']) expect(page().ruleIds.has(id), id).toBe(true);
    // 21A-08a: the D9 rules, and the fence's, are catalogued as also refusing at a call's commit.
    for (const id of ['evidence.buffer_full', 'journal.disk_low', 'journal.failed', 'journal.durable_timeout', 'journal.superseded']) expect(page().ruleIds.has(id), id).toBe(true);
    expect(readFileSync(join(ROOT, CATALOGUE_PATH), 'utf8')).toContain("these rules also appear on a refusal at the commit of a call's `authorized` record");
  });

  it("every core rule ID satisfies isReservedRuleId (§2.1 rule 8; plan check M4)", { timeout: SLOW }, () => {
    expect(reservedProblems(vocabulary())).toEqual([]);
  });

  it('a string under a reserved prefix that is not a rule ID goes somewhere known; a compared rule ID is written', { timeout: SLOW }, () => {
    expect(vocabulary().strays).toEqual([]);
  });

  it('the frozen lists: every ID and fact name stays; before the 2.0.0 list exists, the version is below 2.0.0', { timeout: SLOW }, () => {
    const files = existsSync(FIXTURES) ? readdirSync(FIXTURES).filter((f) => FROZEN.test(f)).sort() : [];
    const problems: string[] = [];
    for (const file of files) {
      const frozen = JSON.parse(readFileSync(join(FIXTURES, file), 'utf8')) as FrozenList;
      expect(frozen.version, file).toBe(FROZEN.exec(file)![1]);
      problems.push(...frozenProblems(file, frozen, vocabulary(), page()));
    }
    expect(problems).toEqual([]);
    if (!files.includes('evidence-vocabulary-2.0.0.json')) {
      const { version } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { readonly version: string };
      expect(
        belowTwo(version),
        `package.json is at ${version}: write test/fixtures/evidence-vocabulary-2.0.0.json from ${CATALOGUE_PATH} first (module comment)`,
      ).toBe(true);
    }
  });

  describe('self-checks', () => {
    const SAMPLE = {
      'contracts.ts': [
        'export interface RuleHit { readonly id: string; readonly severity?: string }',
        'export interface Rec { readonly rulesFired: readonly string[]; readonly facts: Readonly<Record<string, unknown>> | null }',
        "export type Reason = 'too_deep' | 'lone_surrogate';",
        "export type HoldEventType = 'hold.created' | 'hold.expired';",
      ].join('\n'),
      'core.ts': [
        "import type { Reason, Rec, RuleHit } from './contracts.js';",
        'export const record = (rulesFired: readonly string[], facts: Rec["facts"] = null): Rec => ({ rulesFired, facts });',
        // A helper's parameter, then a shorthand result read later.
        "const refuse = (rule: string) => ({ ok: false as const, rule });",
        "export const a = () => record([refuse('plan.required').rule]);",
        // A lookup table read with a computed key, and a conditional.
        "const TABLE = Object.freeze({ disk: 'journal.disk_low', full: 'evidence.buffer_full' });",
        "export const b = (k: 'disk' | 'full', late: boolean) => record([late ? 'quota.completed_late' : TABLE[k]]);",
        // push into a local, and a result through a function's return.
        "const fired: string[] = []; fired.push('quota.queue_full'); export const c = () => record(fired);",
        "function ruleFor(): string { return 'hold.check_back'; } export const d = () => record([ruleFor()]);",
        // A RuleHit inside Object.freeze, and a bare reserved ID.
        "export const hit = (): readonly RuleHit[] => Object.freeze([Object.freeze({ id: 'engine.error', severity: 'critical' })]);",
        "export const e = () => record(['record_too_large']);",
        // A template with a literal-union span, and one whose span the callers fix.
        "export const f = (reason: Reason) => record([`raw_scan.${reason}`]);",
        "function actor(input: { readonly prefix: string }) { const { prefix } = input; return record([`${prefix}.tenant`]); }",
        "export const g = () => [actor({ prefix: 'approval' }), actor({ prefix: 'dead_letter' })];",
        // A rule ID outside the reserved lists, which M4 refuses.
        "export const h = () => record(['foo.bar']);",
        // Facts: writes to a local and an object literal.
        'export function facts(i: number): Rec { const out: Record<string, unknown> = {}; out.effect = 1; out[`target.${i}`] = 2; return record([], out); }',
        "export const k = () => record(['hold.request_too_large'], { 'hold.request_too_large': true });",
        // Not rule IDs: a message, a comparison with a written rule ID, an event type, a file name.
        "export const message = 'MCPack: the plan.required check';",
        "export const isCheckBack = (r: Rec) => r.rulesFired.includes('hold.check_back');",
        "export const isEvent = (t: string) => t === 'hold.created';",
        "export const problem = 'hold.reason is not a string';",
        // Stray: a reserved string to an unknown destination, and a compared rule ID nobody writes.
        "export const store = new Map<string, number>(); store.set('quota.mystery', 1);",
        "export const isGone = (r: Rec) => r.rulesFired.includes('plan.renamed_away');",
      ].join('\n'),
    };
    let sample: Vocabulary;
    const sampleVocabulary = (): Vocabulary => (sample ??= collectVocabulary(virtualProgram(SAMPLE), VIRTUAL_ROOT));

    it('the collector follows parameters, results, tables, push, returns, Object.freeze and templates', { timeout: SLOW }, () => {
      expect([...sampleVocabulary().ruleIds.keys()].sort()).toEqual([
        'approval.tenant', 'dead_letter.tenant', 'engine.error', 'evidence.buffer_full', 'foo.bar', 'hold.check_back', 'hold.request_too_large',
        'journal.disk_low', 'plan.required', 'quota.completed_late', 'quota.queue_full', 'raw_scan.lone_surrogate', 'raw_scan.too_deep',
        'record_too_large',
      ]);
      expect([...sampleVocabulary().templates.keys()].sort()).toEqual(['<prefix>.tenant', 'raw_scan.<reason>']);
      // `${i}` is a number: the collector names it `<n>`, as the page writes a list's index.
      expect([...sampleVocabulary().factNames.keys()].sort()).toEqual(['effect', 'hold.request_too_large', 'target.<n>']);
    });

    /** #13's own sample: what sits inside a template's `${…}`, what `+` builds, and a list index beside a path. */
    const SAMPLE_13 = {
      'contracts.ts': 'export interface Rec { readonly rulesFired: readonly string[]; readonly facts: Readonly<Record<string, unknown>> | null }',
      'core.ts': [
        "import type { Rec } from './contracts.js';",
        "export const record = (rulesFired: readonly string[], facts: Rec['facts'] = null): Rec => ({ rulesFired, facts });",
        // A rule ID and a fact name inside a template's ${…}.
        "export const nested = () => `${String(record(['plan.inner'], { 'gate.inner': 1 }).facts)}`;",
        // A rule ID and a fact name built with +.
        "export const plus = (reason: string) => record(['target.' + reason]);",
        "export function plusFacts(i: number): Rec { const out: Record<string, unknown> = {}; out['slot.' + i] = 1; return record([], out); }",
        // A list element's index and a composite target's path: two fact names, kept apart.
        "export function both(i: number, tokens: readonly string[]): Rec { const out: Record<string, unknown> = {}; out[`target.${i}`] = 1; out[`target.${tokens.join('.')}`] = 2; return record([], out); }",
      ].join('\n'),
    };

    it("#13: the collector visits a template's ${…}, follows +, and keeps a list index apart from a path", { timeout: SLOW }, () => {
      const v = collectVocabulary(virtualProgram(SAMPLE_13), VIRTUAL_ROOT);
      expect([...v.ruleIds.keys()]).toEqual(['plan.inner']);
      expect([...v.templates.keys()]).toEqual(['target.<reason>']);
      expect([...v.factNames.keys()].sort()).toEqual(['gate.inner', 'slot.<n>', 'target.<n>', 'target.<value>']);
      // A page that lists the index form but not the path form misses the path form.
      const page: Catalogue = {
        ruleIds: new Set(['plan.inner']),
        templates: new Map([['target.<reason>', []]]),
        reservedPrefixes: [...RESERVED_RULE_PREFIXES],
        reservedIds: [...RESERVED_RULE_IDS],
        factNames: new Set(['gate.inner', 'slot.<n>', 'target.<n>']),
      };
      expect(catalogueProblems(v, page)).toEqual([`fact name target.<value> (src/core.ts:6) is missing from ${CATALOGUE_PATH}`]);
    });

    it('a rule ID outside the reserved lists (foo.bar) fails the M4 check, named', { timeout: SLOW }, () => {
      expect(reservedProblems(sampleVocabulary())).toEqual(['rule ID foo.bar (src/core.ts:14) is outside RESERVED_RULE_PREFIXES and RESERVED_RULE_IDS']);
    });

    it('a reserved string going somewhere unknown, and a compared rule ID nobody writes, are strays', { timeout: SLOW }, () => {
      expect(sampleVocabulary().strays).toEqual([
        'src/core.ts:21: "quota.mystery…" goes to argument key of store.set: a rule ID the collector can\'t follow there, or list the destination in NOT_RULE_DESTINATIONS',
        'src/core.ts:22: "plan.renamed_away" is compared against, but no code writes it as a rule ID',
      ]);
    });

    it('a catalogue missing a rule ID names it; one listing a stale ID, template or fact name, or other reserved lists, is named too', { timeout: SLOW }, () => {
      const v = sampleVocabulary();
      const full: Catalogue = {
        ruleIds: new Set(v.ruleIds.keys()),
        templates: new Map([
          ['raw_scan.<reason>', ['raw_scan.too_deep', 'raw_scan.lone_surrogate']],
          ['<actor>.tenant', ['approval.tenant', 'dead_letter.tenant']],
        ]),
        reservedPrefixes: [...RESERVED_RULE_PREFIXES],
        reservedIds: [...RESERVED_RULE_IDS],
        factNames: new Set(['effect', 'hold.request_too_large', 'target.<n>']),
      };
      expect(catalogueProblems(v, full)).toEqual([]);
      const ruleIds = new Set(full.ruleIds);
      ruleIds.delete('plan.required');
      ruleIds.add('plan.gone');
      expect(
        catalogueProblems(v, {
          ...full,
          ruleIds,
          templates: new Map([['raw_scan.<reason>', ['raw_scan.too_deep']], ['args.<reason>', ['args.too_deep']], ['<actor>.tenant', ['approval.tenant', 'dead_letter.tenant']]]),
          reservedIds: [],
          factNames: new Set(['effect', 'target.<n>']),
        }),
      ).toEqual([
        `rule ID plan.required (src/core.ts:4) is missing from ${CATALOGUE_PATH}`,
        `rule ID plan.gone is in ${CATALOGUE_PATH}, but no code writes it`,
        `template raw_scan.<reason> (src/core.ts:11) is missing from ${CATALOGUE_PATH}, or its values differ`,
        `template raw_scan.<reason> is in ${CATALOGUE_PATH}, but no code builds it with those values`,
        `template args.<reason> is in ${CATALOGUE_PATH}, but no code builds it with those values`,
        `fact name hold.request_too_large (src/core.ts:16) is missing from ${CATALOGUE_PATH}`,
        `the reserved IDs in ${CATALOGUE_PATH} are not RESERVED_RULE_IDS, in order`,
      ]);
    });

    it('the catalogue parser reads IDs, templates, reserved lists and fact names by section', () => {
      const markdown = [
        '# Evidence vocabulary', '', `## ${SECTIONS.ruleIds}`, '', '### `plan.*`', '', '| Rule ID | Records | Meaning |', '|---|---|---|',
        '| `plan.required` | `denied` | A call needs a plan; `x \\| y` stays one cell. |', '| `record_too_large` | `denied` | Too large. |', '',
        `## ${SECTIONS.templates}`, '', '| Template | Values |', '|---|---|', '| `raw_scan.<reason>` | `hook`, `too_deep` |',
        '| `<actor>.<overlap>` | `approval`, `dead_letter` × `self_approval` |', '| `<a>.<b>` | `one` |', '',
        `## ${SECTIONS.reserved}`, '', '| List | Entries |', '|---|---|', '| `RESERVED_RULE_PREFIXES` | `approval`, `args` |', '| `RESERVED_RULE_IDS` | `record_too_large` |', '',
        `## ${SECTIONS.facts}`, '', '| Fact name | Value |', '|:--|--:|', '| `target.<path>` | `plan.required` is not a fact name here |', '',
        '## Not in this catalogue', '', '| `sample.deny` | ignored |',
      ].join('\n');
      const c = parseCatalogue(markdown);
      expect([...c.ruleIds]).toEqual(['plan.required', 'record_too_large']);
      expect([...c.templates]).toEqual([
        ['raw_scan.<reason>', ['raw_scan.hook', 'raw_scan.too_deep']],
        ['<actor>.<overlap>', ['approval.self_approval', 'dead_letter.self_approval']],
        ['<a>.<b>', []], // a group per placeholder, or nothing
      ]);
      expect(c.reservedPrefixes).toEqual(['approval', 'args']);
      expect(c.reservedIds).toEqual(['record_too_large']);
      expect([...c.factNames]).toEqual(['target.<path>']);
    });

    it('a frozen list names an ID or fact name the code or the catalogue lost; the version rule is semver', { timeout: SLOW }, () => {
      const v = sampleVocabulary();
      const c: Catalogue = { ruleIds: new Set(['plan.required']), templates: new Map(), reservedPrefixes: [], reservedIds: [], factNames: new Set(['effect']) };
      expect(frozenProblems('x.json', { version: '2.0.0', ruleIds: ['plan.required', 'plan.old'], factNames: ['effect', 'target.<n>'] }, v, c)).toEqual([
        'x.json: rule ID plan.old is no longer written by the code (2.x never removes or renames one)',
        `x.json: rule ID plan.old is missing from ${CATALOGUE_PATH}`,
        `x.json: fact name target.<n> is missing from ${CATALOGUE_PATH}`,
      ]);
      expect(['1.1.1', '1.99.0', '2.0.0-rc.1'].map(belowTwo)).toEqual([true, true, true]);
      expect(['2.0.0', '2.0.1', '2.1.0-rc.1', '3.0.0'].map(belowTwo)).toEqual([false, false, false, false]);
      expect(() => belowTwo('two')).toThrow(/not semver/);
    });
  });
});
