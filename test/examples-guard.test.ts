/**
 * The examples use the public API only (D-20-08; plan 20-13a, threat
 * T-20-13a-02).
 *
 * Every source file under `examples/` may load only:
 * - `node:*` built-ins (written with the `node:` prefix);
 * - `@modelcontextprotocol/*`, the MCP SDK packages;
 * - the package's own entries, exactly `@llvs/mcpack` and
 *   `@llvs/mcpack/conformance`;
 * - relative paths that stay inside `examples/`.
 *
 * So an example can't reach into `src/` or `dist/`, or into a subpath the
 * package doesn't export, and what it shows is what an outside user can do.
 *
 * The files are parsed with the TypeScript compiler (already a dev
 * dependency), so comments are never read. Every way to name a module is
 * checked: static imports (type-only ones too), `export … from`, `import x =
 * require(…)`, `import('…')` types, dynamic `import(…)`, `require(…)` and
 * `import.meta.resolve(…)`. A dynamic form whose argument isn't a string
 * literal can't be checked, so it fails; so does `createRequire`, which loads
 * a module without any of these.
 *
 * The self-check tests run the scanner on small inline sources, so a scanner
 * that silently stops matching fails here too.
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const EXAMPLES = join(ROOT, 'examples');

/** Every TypeScript and JavaScript source extension. */
const SOURCE_EXTENSION = /\.[cm]?[jt]sx?$/;

/** The package's own entries an example may import. */
const PACKAGE_ENTRIES: ReadonlySet<string> = new Set(['@llvs/mcpack', '@llvs/mcpack/conformance']);

/** One place a file names a module, or a form that can't be checked. */
interface Reference {
  readonly line: number;
  /** The module named, or undefined when the form can't be checked. */
  readonly specifier: string | undefined;
  /** How it is named, for the failure message. */
  readonly form: string;
}

/** Every source file under `examples/`, sorted, as paths relative to the repository root. */
function exampleFiles(): string[] {
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile() && SOURCE_EXTENSION.test(entry.name)) files.push(relative(ROOT, path).split(sep).join('/'));
    }
  };
  walk(EXAMPLES);
  return files.sort();
}

function scriptKindOf(path: string): ts.ScriptKind {
  if (path.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (path.endsWith('.jsx')) return ts.ScriptKind.JSX;
  if (/\.[cm]?js$/.test(path)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

/** True for the `import` keyword's token (the callee of `import(…)`, the keyword of `import.meta`). */
const isImportToken = (kind: ts.SyntaxKind): boolean => ts.tokenToString(kind) === 'import';

/** True for `import.meta.resolve`. */
function isImportMetaResolve(node: ts.Expression): boolean {
  return (
    ts.isPropertyAccessExpression(node) &&
    node.name.text === 'resolve' &&
    ts.isMetaProperty(node.expression) &&
    isImportToken(node.expression.keywordToken) &&
    node.expression.name.text === 'meta'
  );
}

/** Every module reference in one source text. */
function moduleReferences(path: string, text: string): Reference[] {
  const sf = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, scriptKindOf(path));
  const lineOf = (node: ts.Node): number => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
  const found: Reference[] = [];
  const literalArgument = (call: ts.CallExpression): string | undefined => {
    const first = call.arguments[0];
    return first !== undefined && ts.isStringLiteralLike(first) ? first.text : undefined;
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      found.push({ line: lineOf(node), specifier: node.moduleSpecifier.text, form: 'import' });
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined && ts.isStringLiteral(node.moduleSpecifier)) {
      found.push({ line: lineOf(node), specifier: node.moduleSpecifier.text, form: 'export … from' });
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      const expression = node.moduleReference.expression;
      found.push({ line: lineOf(node), specifier: ts.isStringLiteral(expression) ? expression.text : undefined, form: 'import = require' });
    } else if (ts.isImportTypeNode(node)) {
      const argument = node.argument;
      const specifier = ts.isLiteralTypeNode(argument) && ts.isStringLiteral(argument.literal) ? argument.literal.text : undefined;
      found.push({ line: lineOf(node), specifier, form: "import('…') type" });
    } else if (ts.isCallExpression(node) && isImportToken(node.expression.kind)) {
      found.push({ line: lineOf(node), specifier: literalArgument(node), form: 'import()' });
    } else if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'require') {
      found.push({ line: lineOf(node), specifier: literalArgument(node), form: 'require()' });
    } else if (ts.isCallExpression(node) && isImportMetaResolve(node.expression)) {
      found.push({ line: lineOf(node), specifier: literalArgument(node), form: 'import.meta.resolve()' });
    } else if (ts.isIdentifier(node) && node.text === 'createRequire') {
      found.push({ line: lineOf(node), specifier: undefined, form: 'createRequire' });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

/** Why `specifier`, named in `path` (relative to the repository root), isn't allowed; undefined when it is. */
function disallowed(path: string, specifier: string): string | undefined {
  if (specifier.startsWith('node:')) return undefined;
  if (specifier.startsWith('@modelcontextprotocol/')) return undefined;
  if (PACKAGE_ENTRIES.has(specifier)) return undefined;
  if (specifier === '.' || specifier === '..' || specifier.startsWith('./') || specifier.startsWith('../')) {
    const target = relative(EXAMPLES, join(ROOT, dirname(path), specifier));
    return target.startsWith('..') || isAbsolute(target) ? 'a relative path outside examples/' : undefined;
  }
  return 'not node:*, @modelcontextprotocol/*, @llvs/mcpack or @llvs/mcpack/conformance';
}

/** Every violation in one source text, as `path:line …`. */
function violations(path: string, text: string): string[] {
  const out: string[] = [];
  for (const ref of moduleReferences(path, text)) {
    if (ref.specifier === undefined) {
      out.push(`${path}:${ref.line} ${ref.form}: can't be checked (not a string literal)`);
      continue;
    }
    const why = disallowed(path, ref.specifier);
    if (why !== undefined) out.push(`${path}:${ref.line} ${ref.form} '${ref.specifier}': ${why}`);
  }
  return out;
}

describe('examples/ uses the public API only (D-20-08)', () => {
  it('finds the examples', () => {
    const files = exampleFiles();
    expect(files).toContain('examples/approval-webhook-connector.ts');
    expect(files.length).toBeGreaterThan(0);
  });

  it('every module an example names is node:*, @modelcontextprotocol/*, a package entry or inside examples/', () => {
    const found: string[] = [];
    for (const path of exampleFiles()) found.push(...violations(path, readFileSync(join(ROOT, path), 'utf8')));
    expect(found).toEqual([]);
  });
});

describe('the guard itself (self-check on inline sources)', () => {
  const at = 'examples/e2e/fixture.ts';
  const check = (text: string, path = at): string[] => violations(path, text);

  it('an import of ../src/index.js fails, from the top of examples/ and from a subfolder', () => {
    expect(check("import { mcpack } from '../src/index.js';\n", 'examples/fixture.ts')).toEqual([
      "examples/fixture.ts:1 import '../src/index.js': a relative path outside examples/",
    ]);
    expect(check("import { mcpack } from '../../src/index.js';\n")).toEqual([
      "examples/e2e/fixture.ts:1 import '../../src/index.js': a relative path outside examples/",
    ]);
  });

  it('every form of reaching src/ or dist/ fails', () => {
    const text = [
      "import type { Rulebook } from '../../src/rulebook/types.js';",
      "export { verifyJournal } from '../../src/evidence/verify.js';",
      "export * from '../../dist/index.js';",
      "import x = require('../../src/index.js');",
      "type T = import('../../src/types.js').MCPackConfig;",
      "const a = await import('../../dist/journal/tool.js');",
      "const b = require('../../src/index.js');",
      "const c = import.meta.resolve('../../dist/bin/mcpack.js');",
    ].join('\n');
    expect(check(text).map((line) => line.split(' ')[0])).toEqual([1, 2, 3, 4, 5, 6, 7, 8].map((n) => `${at}:${n}`));
  });

  it('subpaths the package does not export, other packages, bare built-ins and absolute paths fail', () => {
    const text = [
      "import '@llvs/mcpack/dist/index.js';",
      "import '@llvs/mcpack/src/index.js';",
      "import '@llvs/mcpack-oidc';",
      "import 'zod';",
      "import 'fs';",
      "import '/home/someone/MCPack/src/index.js';",
      "import 'file:///home/someone/MCPack/src/index.js';",
    ].join('\n');
    expect(check(text)).toHaveLength(7);
  });

  it('a relative path that leaves examples/ and comes back is judged by where it ends', () => {
    expect(check("import './../e2e/ledger.js';\n")).toEqual([]);
    expect(check("import '../../examples/e2e/ledger.js';\n")).toEqual([]);
    expect(check("import '../../test/support/clients.js';\n")).toHaveLength(1);
    expect(check("import '..';\n", 'examples/e2e/fixture.ts')).toEqual([]);
    expect(check("import '..';\n", 'examples/fixture.ts')).toHaveLength(1);
  });

  it('forms that cannot be checked fail', () => {
    const text = [
      'const name = process.argv[2]!;',
      'await import(name);',
      'require(name);',
      'import.meta.resolve(name);',
      "import { createRequire } from 'node:module';",
    ].join('\n');
    expect(check(text).map((line) => line.split(' ').slice(0, 2).join(' '))).toEqual([
      `${at}:2 import():`,
      `${at}:3 require():`,
      `${at}:4 import.meta.resolve():`,
      `${at}:5 createRequire:`,
    ]);
  });

  it('what is allowed passes, and comments are never read', () => {
    const text = [
      '// import { x } from "../../src/index.js";',
      '/** import("../../dist/index.js") */',
      "import { readFileSync } from 'node:fs';",
      "import { Client } from '@modelcontextprotocol/client';",
      "import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';",
      "import { createMCPackProxy } from '@llvs/mcpack';",
      "import type { MCPackHandle } from '@llvs/mcpack';",
      "import { checkEvidenceSink } from '@llvs/mcpack/conformance';",
      "import { checkDelivery } from './ledger.js';",
      "export { checkDelivery } from './ledger.js';",
      "const bin = import.meta.resolve('@llvs/mcpack');",
      "const later = await import('node:os');",
    ].join('\n');
    expect(check(text)).toEqual([]);
  });

  it('.mjs files are parsed as JavaScript', () => {
    expect(check("import { Server } from '@modelcontextprotocol/server';\n", 'examples/e2e/upstream.mjs')).toEqual([]);
    expect(check("const s = await import('../../src/index.js');\n", 'examples/e2e/upstream.mjs')).toHaveLength(1);
  });
});
