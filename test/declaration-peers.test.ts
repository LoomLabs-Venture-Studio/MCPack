/**
 * No declaration that a public entry reaches may name an optional peer, not
 * even for a type: a TypeScript user who installs only the required peers, and
 * checks libraries (`skipLibCheck: false`), couldn't compile. The declarations
 * are emitted in memory from `tsconfig.json`, so no build is needed.
 * `scripts/release-check.mjs` compiles such a user against the packed package.
 */
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

interface PackageJson {
  exports: Record<string, { types: string }>;
  peerDependenciesMeta: Record<string, { optional?: boolean }>;
}

/** What `tsc` would write to `dist`, by path. */
function declarations(): Map<string, string> {
  const config = ts.getParsedCommandLineOfConfigFile(join(ROOT, 'tsconfig.json'), { emitDeclarationOnly: true }, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
      throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'));
    },
  })!;
  const out = new Map<string, string>();
  ts.createProgram(config.fileNames, config.options).emit(undefined, (file, text) => {
    if (file.endsWith('.d.ts')) out.set(resolve(file), text);
  });
  return out;
}

/** Every module a declaration file names: imports, re-exports, `import('…')` types and `///` references. */
function namedBy(file: string, text: string): string[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const names = [...source.typeReferenceDirectives, ...source.referencedFiles].map((reference) => reference.fileName);
  const visit = (node: ts.Node): void => {
    let name: ts.Node | undefined;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) name = node.moduleSpecifier;
    else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) name = node.argument.literal;
    else if (ts.isModuleDeclaration(node)) name = node.name;
    else if (ts.isExternalModuleReference(node)) name = node.expression;
    if (name !== undefined && ts.isStringLiteral(name)) names.push(name.text);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return names;
}

describe('published declarations', () => {
  it('name no optional peer in anything a public entry reaches', { timeout: 60_000 }, () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as PackageJson;
    const optional = Object.keys(pkg.peerDependenciesMeta).filter((name) => pkg.peerDependenciesMeta[name]!.optional);
    expect(optional).not.toHaveLength(0);

    const files = declarations();
    const queue = Object.values(pkg.exports).map((entry) => resolve(ROOT, entry.types));
    const reached = new Set(queue);
    const found: string[] = [];
    // A Set's iterator also visits what is added while it runs.
    for (const file of reached) {
      const text = files.get(file);
      expect(text, `${file} is not emitted`).toBeDefined();
      for (const name of namedBy(file, text!)) {
        if (name.startsWith('.')) reached.add(resolve(dirname(file), name.replace(/\.js$/, '.d.ts')));
        else if (optional.some((peer) => name === peer || name.startsWith(`${peer}/`))) found.push(`${file} names ${name}`);
      }
    }
    // Not passing on an empty walk: these are reached only through other files.
    expect([...reached]).toEqual(expect.arrayContaining([resolve(ROOT, 'dist/backend-types.d.ts'), resolve(ROOT, 'dist/types.d.ts')]));
    expect(found).toEqual([]);
  });
});
