// src/ has no run-time import loop: no module is evaluated while one it needs is still half done. The imports are
// read from the JavaScript tsc would emit, so type-only imports, which leave nothing there, don't count.
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', 'src');

/** The relative modules a source file still imports or re-exports once emitted, as paths among `files`. */
function runtimeImports(file: string, source: string): string[] {
  const compilerOptions = { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, verbatimModuleSyntax: true };
  const emitted = ts.createSourceFile('out.js', ts.transpileModule(source, { compilerOptions, fileName: file }).outputText, ts.ScriptTarget.ES2022);
  const found: string[] = [];
  for (const node of emitted.statements) {
    if (!ts.isImportDeclaration(node) && !ts.isExportDeclaration(node)) continue;
    const from = node.moduleSpecifier;
    if (from === undefined || !ts.isStringLiteral(from) || !from.text.startsWith('.')) continue;
    found.push(posix.join(posix.dirname(file), from.text).replace(/\.js$/, '.ts'));
  }
  return found;
}

/** Each loop found, as the modules along it, ending where it began. */
function importLoops(files: ReadonlyMap<string, string>): string[] {
  const graph = new Map([...files].map(([file, source]) => [file, runtimeImports(file, source)]));
  const loops: string[] = [];
  const done = new Set<string>();
  const path: string[] = [];
  const visit = (file: string): void => {
    const at = path.indexOf(file);
    if (at >= 0) loops.push([...path.slice(at), file].join(' -> '));
    if (at >= 0 || done.has(file)) return;
    path.push(file);
    for (const next of graph.get(file) ?? []) visit(next);
    path.pop();
    done.add(file);
  };
  for (const file of graph.keys()) visit(file);
  return loops;
}

describe('run-time import loops', () => {
  it('src/ has none', () => {
    const names = readdirSync(SRC, { recursive: true, encoding: 'utf8' }).filter((name) => name.endsWith('.ts'));
    const files = new Map(names.map((name) => [name.replaceAll('\\', '/'), readFileSync(join(SRC, name), 'utf8')]));
    // Guards against a scan that read nothing: one import known to be there is found.
    expect(runtimeImports('roles.ts', files.get('roles.ts')!)).toContain('upstream-names.ts');
    expect(importLoops(files)).toEqual([]);
  });

  it('the scan finds a loop through an import or a re-export, and none through types alone', () => {
    const loop = (back: string): string[] => importLoops(new Map([['a.ts', "import { b } from './d/b.js';\nexport const a = b;\n"], ['d/b.ts', back]]));
    const found = ['a.ts -> d/b.ts -> a.ts'];
    expect(loop("import { a } from '../a.js';\nexport const b = () => a;\n")).toEqual(found);
    expect(loop("export { a } from '../a.js';\nexport const b = 1;\n")).toEqual(found);
    expect(loop("export * from '../a.js';\nexport const b = 1;\n")).toEqual(found);
    // `import { type A }` is emitted as `import {} from`, which still loads the module.
    expect(loop("import { type A } from '../a.js';\nexport const b = 1;\n")).toEqual(found);
    expect(loop("import type { A } from '../a.js';\nexport type { A } from '../a.js';\nexport const b = 1;\n")).toEqual([]);
  });
});
