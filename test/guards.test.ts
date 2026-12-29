/**
 * Static guards over `src/` and `package.json` (plan 17-18, task 1).
 *
 * - IE-2 (scan): no code under `src/` reads `sessionId`, `Mcp-Session-Id` or
 *   `clientInfo` (D-17-17, R-21, R-1; threat TM-58). Identity comes only from
 *   the token or the static principal, never from handshake data.
 * - IE-6: no private SDK internals (`_requestHandlers`, `core-internal`, any
 *   other `_`-prefixed member but the protocol's public `_meta`) and no SDK
 *   import path the package does not export (D-17-06).
 * - IE-9: `engines.node` is `>=22.13.0`; the peer dependencies are exactly the
 *   `@modelcontextprotocol/*` packages `src/` imports, and the optional ones
 *   exactly those it loads by dynamic `import()` (D-17-07; the v1.0 retro
 *   lesson "audit peers against actual imports").
 *
 * The files are parsed with the TypeScript compiler (already a dev
 * dependency), so comments are never read and every identifier, string
 * literal and import specifier is seen with its line. A failure names
 * `src/<file>:<line>`. Every source extension under `src/` is scanned
 * (`.ts`, `.mts`, `.cts`, `.tsx` and their JavaScript forms), and every file
 * `tsc` compiles must be among them (QA W8-L2).
 *
 * These guards are lexical and best-effort (QA W8-L3). They also see:
 * - string concatenations made only of literals (`'session' + 'Id'`), folded
 *   to one string;
 * - `createRequire` and `getBuiltinModule`, the ways to load a module without
 *   an `import` the scan records;
 * - any `_`-prefixed member, which is how the SDK marks its private fields
 *   (`_requestHandlers`, `_clientVersion`, …).
 * They do not see a name built at run time from variables, arrays or char
 * codes (`[a, b].join('')`, `String.fromCharCode(…)`), or one read from data.
 * Catching those would need type information or data flow, and a rule that
 * guessed would be brittle, so code review covers them.
 *
 * The self-check tests run the same scanners on small inline sources, so a
 * scanner that silently stops matching fails here too.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

// ─── Source tree ───────────────────────────────────────────────────────────────

const ROOT = new URL('../', import.meta.url);

interface SourceFile {
  /** Path relative to the repository root, with `/` separators, e.g. `src/gate.ts`. */
  readonly path: string;
  readonly text: string;
}

/** Every TypeScript and JavaScript source extension (`.ts`, `.mts`, `.cts`, `.tsx`, `.js`, `.mjs`, `.cjs`, `.jsx`). */
const SOURCE_EXTENSION = /\.[cm]?[jt]sx?$/;

/** The parser's script kind for a source path. */
function scriptKindOf(path: string): ts.ScriptKind {
  if (path.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (path.endsWith('.jsx')) return ts.ScriptKind.JSX;
  if (/\.[cm]?js$/.test(path)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

/** Every source file under `src/`, whatever its extension, sorted by path (W8-L2). */
function sourceFiles(): SourceFile[] {
  const files: SourceFile[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(new URL(dir, ROOT), { withFileTypes: true })) {
      const path = `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile() && SOURCE_EXTENSION.test(entry.name)) files.push({ path, text: readFileSync(new URL(path, ROOT), 'utf8') });
    }
  };
  walk('src');
  return files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

const SRC = sourceFiles();

/** The files `tsc -p .` compiles under `src/`, relative to the repository root, from the tsconfig itself. */
function compiledSourcePaths(): string[] {
  const root = fileURLToPath(ROOT);
  const configPath = join(root, 'tsconfig.json');
  const read = ts.readConfigFile(configPath, ts.sys.readFile);
  if (read.error !== undefined) throw new Error(ts.flattenDiagnosticMessageText(read.error.messageText, '\n'));
  const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, root, undefined, configPath);
  return parsed.fileNames.map((file) => relative(root, file).split(sep).join('/')).filter((path) => path.startsWith('src/'));
}

// ─── Scanner ───────────────────────────────────────────────────────────────────

/**
 * One identifier or string-literal piece of code (never a comment). A
 * `string` may also be a folded all-literal concatenation (`'a' + 'b'`).
 */
interface Token {
  readonly kind: 'identifier' | 'string';
  readonly text: string;
  readonly line: number;
  /** A string piece of an `MCPack: …` error message. */
  readonly message: boolean;
}

/** How a module specifier is used. */
type ImportKind = 'static' | 'type' | 'dynamic';

interface ImportRef {
  readonly specifier: string;
  readonly kind: ImportKind;
  readonly line: number;
}

/** A member name the code reads or binds: `x.name`, `x['name']`, `{ name } = x`. */
interface Member {
  readonly name: string;
  readonly line: number;
}

interface Scan {
  readonly tokens: readonly Token[];
  readonly members: readonly Member[];
  readonly imports: readonly ImportRef[];
  /** `import(…)` calls whose argument is not a string literal: they can't be checked. */
  readonly unresolvedDynamic: readonly number[];
}

const STRING_KINDS: ReadonlySet<ts.SyntaxKind> = new Set([
  ts.SyntaxKind.StringLiteral,
  ts.SyntaxKind.NoSubstitutionTemplateLiteral,
  ts.SyntaxKind.TemplateHead,
  ts.SyntaxKind.TemplateMiddle,
  ts.SyntaxKind.TemplateTail,
]);

/** The first literal text of a string-building expression (`'a' + b`, `` `a${b}` ``), or undefined. */
function leadingText(node: ts.Node): string | undefined {
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isTemplateExpression(node)) return node.head.text;
  if (ts.isParenthesizedExpression(node)) return leadingText(node.expression);
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) return leadingText(node.left);
  return undefined;
}

/**
 * The value of an expression built only from string literals with `+`,
 * parentheses or literal-only template spans (`'session' + 'Id'`,
 * `` `_request${'Handlers'}` ``), or undefined when any piece is not a literal.
 */
function constantText(node: ts.Node): string | undefined {
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isParenthesizedExpression(node)) return constantText(node.expression);
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = constantText(node.left);
    const right = left === undefined ? undefined : constantText(node.right);
    return right === undefined ? undefined : left! + right;
  }
  if (ts.isTemplateExpression(node)) {
    let text = node.head.text;
    for (const span of node.templateSpans) {
      const value = constantText(span.expression);
      if (value === undefined) return undefined;
      text += value + span.literal.text;
    }
    return text;
  }
  return undefined;
}

/** True for the string-building expressions whose literal pieces form one message. */
function isStringBuilder(node: ts.Node): boolean {
  return (
    ts.isTemplateExpression(node) ||
    ts.isParenthesizedExpression(node) ||
    (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken)
  );
}

/**
 * Parse `text` and collect its identifiers, string pieces and import
 * specifiers with their lines. Comments (JSDoc included) are trivia to the
 * parser and never visited.
 */
function scanSource(path: string, text: string): Scan {
  const sf = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, scriptKindOf(path));
  const lineOf = (node: ts.Node): number => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
  const tokens: Token[] = [];
  const members: Member[] = [];
  const imports: ImportRef[] = [];
  const unresolvedDynamic: number[] = [];

  const visit = (node: ts.Node, message: boolean): void => {
    if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) {
      tokens.push({ kind: 'identifier', text: node.text, line: lineOf(node), message: false });
    } else if (STRING_KINDS.has(node.kind)) {
      tokens.push({ kind: 'string', text: (node as ts.LiteralLikeNode).text, line: lineOf(node), message });
    }

    // An all-literal concatenation is also seen whole (W8-L3), once, at its outermost expression.
    if (!ts.isStringLiteralLike(node) && isStringBuilder(node) && !isStringBuilder(node.parent) && !ts.isTemplateSpan(node.parent)) {
      const folded = constantText(node);
      if (folded !== undefined) {
        tokens.push({ kind: 'string', text: folded, line: lineOf(node), message: message || folded.startsWith('MCPack:') });
      }
    }

    // Member names read or bound (W8-L3).
    if (ts.isPropertyAccessExpression(node)) {
      members.push({ name: node.name.text, line: lineOf(node.name) });
    } else if (ts.isElementAccessExpression(node)) {
      const key = constantText(node.argumentExpression);
      if (key !== undefined) members.push({ name: key, line: lineOf(node.argumentExpression) });
    } else if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
      const key = node.propertyName ?? node.name;
      const name = ts.isIdentifier(key) || ts.isStringLiteralLike(key) ? key.text : ts.isComputedPropertyName(key) ? constantText(key.expression) : undefined;
      if (name !== undefined) members.push({ name, line: lineOf(key) });
    }

    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause;
      const typeOnly =
        clause !== undefined &&
        (clause.isTypeOnly ||
          (clause.name === undefined &&
            clause.namedBindings !== undefined &&
            ts.isNamedImports(clause.namedBindings) &&
            clause.namedBindings.elements.length > 0 &&
            clause.namedBindings.elements.every((element) => element.isTypeOnly)));
      imports.push({ specifier: node.moduleSpecifier.text, kind: typeOnly ? 'type' : 'static', line: lineOf(node) });
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined && ts.isStringLiteral(node.moduleSpecifier)) {
      imports.push({ specifier: node.moduleSpecifier.text, kind: node.isTypeOnly ? 'type' : 'static', line: lineOf(node) });
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      const expression = node.moduleReference.expression;
      if (ts.isStringLiteral(expression)) imports.push({ specifier: expression.text, kind: node.isTypeOnly ? 'type' : 'static', line: lineOf(node) });
    } else if (ts.isImportTypeNode(node)) {
      const argument = node.argument;
      if (ts.isLiteralTypeNode(argument) && ts.isStringLiteral(argument.literal)) {
        imports.push({ specifier: argument.literal.text, kind: 'type', line: lineOf(node) });
      }
    } else if (ts.isCallExpression(node) && ts.tokenToString(node.expression.kind) === 'import') {
      const first = node.arguments[0];
      if (first !== undefined && ts.isStringLiteralLike(first)) imports.push({ specifier: first.text, kind: 'dynamic', line: lineOf(node) });
      else unresolvedDynamic.push(lineOf(node));
    } else if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'require') {
      const first = node.arguments[0];
      if (first !== undefined && ts.isStringLiteralLike(first)) imports.push({ specifier: first.text, kind: 'static', line: lineOf(node) });
      else unresolvedDynamic.push(lineOf(node));
    }

    // The literal pieces of an expression that starts `MCPack: …` are one error message.
    const childMessage = message || (isStringBuilder(node) && leadingText(node)?.startsWith('MCPack:') === true);
    ts.forEachChild(node, (child) => {
      // Only the literal pieces inherit the flag; an interpolated expression is code again.
      const keep = childMessage && (STRING_KINDS.has(child.kind) || isStringBuilder(child) || ts.isTemplateSpan(child));
      visit(child, keep);
    });
    if (ts.isStringLiteralLike(node) && !message && node.text.startsWith('MCPack:')) {
      // A lone `'MCPack: …'` literal: re-mark the token just pushed.
      const last = tokens[tokens.length - 1]!;
      tokens[tokens.length - 1] = { ...last, message: true };
    }
  };
  visit(sf, false);
  return { tokens, members, imports, unresolvedDynamic };
}

const SCANS: ReadonlyMap<string, Scan> = new Map(SRC.map((file) => [file.path, scanSource(file.path, file.text)]));

/** Lower case, with `_` and `-` removed: `CLIENT_INFO`, `clientInfo` and `client-info` all become `clientinfo`. */
function fold(text: string): string {
  return text.toLowerCase().replace(/[_-]/g, '');
}

// ─── IE-2 / IE-6 rules ─────────────────────────────────────────────────────────

/**
 * IE-2: handshake and transport-session data. Folded, so `sessionId`,
 * `Mcp-Session-Id`, `mcp-session-id`, `clientInfo` and `CLIENT_INFO_META_KEY`
 * all match. `getClientVersion` is the SDK accessor that returns the
 * client's `clientInfo`; `_clientVersion` is the SDK Server's private field
 * that holds it (W8-L3), caught by `clientversion`.
 */
const HANDSHAKE_NEEDLES: readonly string[] = ['sessionid', 'clientinfo', 'getclientversion', 'clientversion'];

/**
 * Identifiers that match a needle but read nothing, by file. Each entry is
 * exact; anything else in the same file is still checked.
 *
 * - `WRAP_CLIENT_INFO` in `src/backend.ts`: the name and version MCPack's own
 *   inner wrap client *sends* to the wrapped server. Nothing reads it back.
 * - `PROXY_CLIENT_INFO` in `src/proxy.ts`: the name and version MCPack's proxy
 *   client *sends* to the upstream, and the fallback server info when the
 *   upstream gives none. Nothing reads it back.
 * - `clientInfo` in `src/http-login.ts`: the same name and version in the
 *   `initialize` requests that the login test writes itself (21B contracts
 *   §5.3). That file only sends them, to the upstream; it never sees a caller.
 * - `SESSION_IDLE_MS` in `src/contracts.ts`, `src/index.ts` and
 *   `src/session/record.ts`: a duration, signed in the 21C contracts §2.1, that only looks like a session ID when
 *   folded. A later file that needs the name adds its own line.
 */
const HANDSHAKE_ALLOWED: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['src/backend.ts', new Set(['WRAP_CLIENT_INFO'])],
  ['src/proxy.ts', new Set(['PROXY_CLIENT_INFO'])],
  ['src/http-login.ts', new Set(['clientInfo'])],
  ['src/contracts.ts', new Set(['SESSION_IDLE_MS'])],
  ['src/index.ts', new Set(['SESSION_IDLE_MS'])],
  ['src/session/record.ts', new Set(['SESSION_IDLE_MS'])],
]);

/**
 * String literals that match a needle but read nothing, by file, compared with
 * the whole literal.
 *
 * - In `src/http-upstream.ts`: the fixed list of names an HTTP upstream's
 *   configuration may not use in its URL or plain headers (21B contracts
 *   §1.2). It is only compared with names the operator typed.
 * - In `src/transport/upstream-secrets.ts`: the header with the session ID a
 *   remote tool server gives MCPack, which sends it back to that server only
 *   (21B contracts §3.6). It says nothing about MCPack's own callers.
 */
const HANDSHAKE_STRINGS_ALLOWED: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  [
    'src/http-upstream.ts',
    new Set([
      'key apikey accesskey secretkey privatekey token apitoken accesstoken authtoken idtoken refreshtoken bearer bearertoken auth authorization secret clientsecret apisecret password passwd pwd pass credential credentials sig signature jwt pat cookie session sessionid',
    ]),
  ],
  ['src/transport/upstream-secrets.ts', new Set(['Mcp-Session-Id'])],
]);

/** Violations of IE-2 in one scan: identifiers and non-message strings only. */
function handshakeViolations(path: string, scan: Scan): string[] {
  const out: string[] = [];
  const allowed = HANDSHAKE_ALLOWED.get(path);
  for (const token of scan.tokens) {
    if (token.message) continue;
    if (token.kind === 'identifier' && allowed?.has(token.text) === true) continue;
    if (token.kind === 'string' && HANDSHAKE_STRINGS_ALLOWED.get(path)?.has(token.text) === true) continue;
    const folded = fold(token.text);
    const hit = HANDSHAKE_NEEDLES.find((needle) => folded.includes(needle));
    if (hit !== undefined) out.push(`${path}:${token.line}: ${token.kind} ${JSON.stringify(token.text)} reads handshake data (${hit})`);
  }
  return out;
}

/** IE-6: names of private SDK internals; matched case-sensitively in every identifier and string, messages included. */
const PRIVATE_NEEDLES: readonly string[] = ['_requestHandlers', 'core-internal'];

/**
 * `_`-prefixed names that are public: `_meta` is a field of the MCP protocol
 * itself, not an SDK internal.
 */
const PUBLIC_UNDERSCORE_NAMES: ReadonlySet<string> = new Set(['_meta']);

/** A name shaped like a private member: `_` then an identifier. */
const UNDERSCORE_NAME = /^_[A-Za-z$][\w$]*$/;

function privateViolations(path: string, scan: Scan): string[] {
  const out: string[] = [];
  for (const token of scan.tokens) {
    const hit = PRIVATE_NEEDLES.find((needle) => token.text.includes(needle));
    if (hit !== undefined) out.push(`${path}:${token.line}: ${token.kind} ${JSON.stringify(token.text)} uses a private SDK internal (${hit})`);
    // A private name as a string (`Reflect.get(s, '_x')`, a key built from literals).
    else if (token.kind === 'string' && !token.message && UNDERSCORE_NAME.test(token.text) && !PUBLIC_UNDERSCORE_NAMES.has(token.text)) {
      out.push(`${path}:${token.line}: string ${JSON.stringify(token.text)} names a private member (_-prefixed)`);
    }
  }
  // Any `_`-prefixed member read or bound: the SDK's convention for its private fields (W8-L3).
  for (const member of scan.members) {
    if (member.name.startsWith('_') && !PUBLIC_UNDERSCORE_NAMES.has(member.name) && !PRIVATE_NEEDLES.some((needle) => member.name.includes(needle))) {
      out.push(`${path}:${member.line}: member ${JSON.stringify(member.name)} is private (_-prefixed)`);
    }
  }
  return out;
}

/**
 * IE-9: ways to load a module that the import scan does not record (W8-L3):
 * `createRequire` (from `node:module`) and `process.getBuiltinModule`, as an
 * identifier or as a string key, and any import of `node:module` itself.
 */
const LOADER_NAMES: ReadonlySet<string> = new Set(['createRequire', 'getBuiltinModule']);

function loaderViolations(path: string, scan: Scan): string[] {
  const out: string[] = [];
  for (const ref of scan.imports) {
    if (ref.specifier === 'module' || ref.specifier === 'node:module') out.push(`${path}:${ref.line}: imports ${ref.specifier}, which can load modules the scan can't see`);
  }
  for (const token of scan.tokens) {
    if (!token.message && LOADER_NAMES.has(token.text)) out.push(`${path}:${token.line}: ${token.kind} ${JSON.stringify(token.text)} loads modules the scan can't see`);
  }
  return out;
}

// ─── IE-9 helpers ──────────────────────────────────────────────────────────────

/** `@scope/name/sub/path` → `@scope/name`; `name/sub` → `name`; `node:x` and relative paths → undefined. */
function packageOf(specifier: string): string | undefined {
  if (specifier.startsWith('.') || specifier.startsWith('/') || specifier.startsWith('node:')) return undefined;
  const parts = specifier.split('/');
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
}

/** The subpath export key a specifier asks for: `@x/y` → `.`, `@x/y/stdio` → `./stdio`. */
function subpathOf(specifier: string, pkg: string): string {
  return specifier === pkg ? '.' : `.${specifier.slice(pkg.length)}`;
}

interface PackageJson {
  engines?: { node?: string };
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
}

const PKG = JSON.parse(readFileSync(new URL('package.json', ROOT), 'utf8')) as PackageJson;

/** Every import of an `@modelcontextprotocol/*` package under `src/`, with where it is. */
function sdkImports(scans: ReadonlyMap<string, Scan>): Array<ImportRef & { readonly path: string; readonly pkg: string }> {
  const out: Array<ImportRef & { readonly path: string; readonly pkg: string }> = [];
  for (const [path, scan] of scans) {
    for (const ref of scan.imports) {
      const pkg = packageOf(ref.specifier);
      if (pkg?.startsWith('@modelcontextprotocol/')) out.push({ ...ref, path, pkg });
    }
  }
  return out;
}

const sorted = (values: Iterable<string>): string[] => [...new Set(values)].sort();

/**
 * IE-9: the peer list against the imports. Returns one line per mismatch,
 * naming the import's file and line (or `package.json`).
 */
function peerViolations(scans: ReadonlyMap<string, Scan>, pkg: PackageJson): string[] {
  const out: string[] = [];
  const refs = sdkImports(scans);
  const where = (name: string, kind?: ImportKind): string =>
    refs
      .filter((ref) => ref.pkg === name && (kind === undefined || ref.kind === kind))
      .map((ref) => `${ref.path}:${ref.line}`)
      .join(', ');

  const imported = sorted(refs.map((ref) => ref.pkg));
  const peers = sorted(Object.keys(pkg.peerDependencies ?? {}));
  for (const name of imported) if (!peers.includes(name)) out.push(`${where(name)}: imports ${name}, which is not in package.json peerDependencies`);
  for (const name of peers) if (!imported.includes(name)) out.push(`package.json: peerDependencies lists ${name}, which src/ never imports`);

  const dynamic = sorted(refs.filter((ref) => ref.kind === 'dynamic').map((ref) => ref.pkg));
  const optional = sorted(
    Object.entries(pkg.peerDependenciesMeta ?? {})
      .filter(([, meta]) => meta?.optional === true)
      .map(([name]) => name),
  );
  for (const name of dynamic) if (!optional.includes(name)) out.push(`${where(name, 'dynamic')}: loads ${name} by dynamic import, but peerDependenciesMeta does not mark it optional`);
  for (const name of optional) if (!dynamic.includes(name)) out.push(`package.json: peerDependenciesMeta marks ${name} optional, but src/ never loads it by dynamic import`);
  for (const name of optional) {
    const runtime = where(name, 'static');
    if (runtime !== '') out.push(`${runtime}: imports the optional peer ${name} statically at run time (use import type or a dynamic import)`);
  }

  const sdk1 = where('@modelcontextprotocol/sdk');
  if (sdk1 !== '') out.push(`${sdk1}: imports the SDK 1.x package @modelcontextprotocol/sdk`);
  return out;
}

/** Bare specifiers outside node builtins and the peer list: run-time dependencies the package does not declare. */
function undeclaredViolations(scans: ReadonlyMap<string, Scan>, pkg: PackageJson): string[] {
  const declared = new Set([...Object.keys(pkg.peerDependencies ?? {}), ...Object.keys(pkg.dependencies ?? {})]);
  const out: string[] = [];
  for (const [path, scan] of scans) {
    for (const ref of scan.imports) {
      const name = packageOf(ref.specifier);
      if (name !== undefined && !declared.has(name)) out.push(`${path}:${ref.line}: imports ${ref.specifier}, which package.json does not declare`);
    }
    for (const line of scan.unresolvedDynamic) out.push(`${path}:${line}: import() with a computed specifier can't be checked`);
  }
  return out;
}

/** An `exports` key matches a subpath exactly, or as a `./x/*` pattern. */
function exportMatches(pattern: string, key: string): boolean {
  const star = pattern.indexOf('*');
  if (star === -1) return pattern === key;
  const prefix = pattern.slice(0, star);
  const suffix = pattern.slice(star + 1);
  return key.length >= prefix.length + suffix.length && key.startsWith(prefix) && key.endsWith(suffix);
}

/** Every `@modelcontextprotocol/*` specifier must be a subpath its package exports (public interface). */
function exportViolations(scans: ReadonlyMap<string, Scan>): string[] {
  const out: string[] = [];
  const exportsOf = new Map<string, string[] | undefined>();
  for (const ref of sdkImports(scans)) {
    if (!exportsOf.has(ref.pkg)) {
      let keys: string[] | undefined;
      try {
        const manifest = JSON.parse(readFileSync(new URL(`node_modules/${ref.pkg}/package.json`, ROOT), 'utf8')) as {
          exports?: Record<string, unknown> | string;
        };
        keys = typeof manifest.exports === 'object' && manifest.exports !== null ? Object.keys(manifest.exports) : ['.'];
      } catch {
        keys = undefined;
      }
      exportsOf.set(ref.pkg, keys);
    }
    const keys = exportsOf.get(ref.pkg);
    const key = subpathOf(ref.specifier, ref.pkg);
    if (keys === undefined) out.push(`${ref.path}:${ref.line}: ${ref.pkg} is not installed, so ${ref.specifier} can't be checked`);
    else if (!keys.some((pattern) => exportMatches(pattern, key)) || key.includes('_')) {
      out.push(`${ref.path}:${ref.line}: ${ref.specifier} is not a public export of ${ref.pkg} (exports: ${keys.join(', ')})`);
    }
  }
  return out;
}

function collect(rule: (path: string, scan: Scan) => string[]): string[] {
  return [...SCANS].flatMap(([path, scan]) => rule(path, scan));
}

// ─── Tests ─────────────────────────────────────────────────────────────────────

describe('static guards over src/ and package.json', () => {
  it('the scan covers the whole source tree', () => {
    const paths = SRC.map((file) => file.path);
    expect(paths.length).toBeGreaterThanOrEqual(20);
    for (const expected of ['src/gate.ts', 'src/backend.ts', 'src/serve.ts', 'src/transport/http-edge.ts', 'src/identity/resolver.ts']) {
      expect(paths).toContain(expected);
    }
    // The parser saw real code: identifiers and imports in every file but the type-only entry points.
    for (const [path, scan] of SCANS) expect(scan.tokens.length, path).toBeGreaterThan(0);
    expect(sdkImports(SCANS).length).toBeGreaterThanOrEqual(10);
  });

  it('every file tsc compiles under src/ is scanned, whatever its extension (W8-L2)', () => {
    const compiled = compiledSourcePaths();
    expect(compiled.length).toBeGreaterThanOrEqual(20);
    const scanned = new Set(SRC.map((file) => file.path));
    expect(compiled.filter((path) => !scanned.has(path))).toEqual([]);
  });

  it('W8-L2 self-check: every TypeScript and JavaScript extension is a source file, with its script kind', () => {
    for (const name of ['a.ts', 'a.mts', 'a.cts', 'a.tsx', 'a.d.ts', 'a.js', 'a.mjs', 'a.cjs', 'a.jsx']) expect(SOURCE_EXTENSION.test(name), name).toBe(true);
    for (const name of ['a.json', 'a.md', 'a.ts.map', 'a.tsbuildinfo']) expect(SOURCE_EXTENSION.test(name), name).toBe(false);
    expect(scriptKindOf('src/x.cjs')).toBe(ts.ScriptKind.JS);
    expect(scriptKindOf('src/x.mts')).toBe(ts.ScriptKind.TS);
    expect(scriptKindOf('src/x.tsx')).toBe(ts.ScriptKind.TSX);
    // A JavaScript file is parsed, not skipped.
    const js = scanSource('src/x.mjs', 'export const y = server._requestHandlers;');
    expect(privateViolations('src/x.mjs', js)).toEqual(['src/x.mjs:1: identifier "_requestHandlers" uses a private SDK internal (_requestHandlers)']);
  });

  describe('IE-2 (scan): identity never from handshake data (D-17-17, R-21, R-1)', () => {
    it('IE-2 (scan): no file under src/ reads sessionId, Mcp-Session-Id or clientInfo', () => {
      expect(collect(handshakeViolations)).toEqual([]);
    });

    it('IE-2 (scan) self-check: code uses are caught with their line; comments and MCPack: messages are not', () => {
      const source = [
        '// ctx.sessionId in a comment',
        '/** clientInfo in JSDoc */',
        'const a = ctx.sessionId;',
        "const b = req.headers.get('Mcp-Session-Id');",
        "const c = req.headers['mcp-session-id'];",
        'const { clientInfo } = params;',
        'const d = server.getClientVersion();',
        'const e = meta[CLIENT_INFO_META_KEY];',
        "throw new Error('MCPack: clientInfo is never read');",
        'throw new Error(`MCPack: no sessionId for ${String(sessionIdLike)}`);',
        "const f = 'MCPack: ' + 'sessionId ' + clientInfoValue;",
      ].join('\n');
      expect(handshakeViolations('src/x.ts', scanSource('src/x.ts', source))).toEqual([
        'src/x.ts:3: identifier "sessionId" reads handshake data (sessionid)',
        'src/x.ts:4: string "Mcp-Session-Id" reads handshake data (sessionid)',
        'src/x.ts:5: string "mcp-session-id" reads handshake data (sessionid)',
        'src/x.ts:6: identifier "clientInfo" reads handshake data (clientinfo)',
        'src/x.ts:7: identifier "getClientVersion" reads handshake data (getclientversion)',
        'src/x.ts:8: identifier "CLIENT_INFO_META_KEY" reads handshake data (clientinfo)',
        // Interpolated code inside a message is still code.
        'src/x.ts:10: identifier "sessionIdLike" reads handshake data (sessionid)',
        'src/x.ts:11: identifier "clientInfoValue" reads handshake data (clientinfo)',
      ]);
      // The one allowance is exact and per file: elsewhere the same name is caught.
      const sent = 'const WRAP_CLIENT_INFO = { name: "x" };\nconst info = WRAP_CLIENT_INFO.clientInfo;';
      expect(handshakeViolations('src/backend.ts', scanSource('src/backend.ts', sent))).toEqual([
        'src/backend.ts:2: identifier "clientInfo" reads handshake data (clientinfo)',
      ]);
      expect(handshakeViolations('src/gate.ts', scanSource('src/gate.ts', sent))).toHaveLength(3);
    });

    it('IE-2 (scan) self-check: SESSION_IDLE_MS is allowed as an exact identifier, in its three files only', () => {
      const source = [
        'const a = SESSION_IDLE_MS;',
        'const b = ctx.sessionId;',
        'const c = SESSION_ID;',
        'const d = SESSION_IDLE_MS_X;',
      ].join('\n');
      const others = [
        'identifier "sessionId" reads handshake data (sessionid)',
        'identifier "SESSION_ID" reads handshake data (sessionid)',
        'identifier "SESSION_IDLE_MS_X" reads handshake data (sessionid)',
      ];
      for (const path of ['src/contracts.ts', 'src/index.ts', 'src/session/record.ts']) {
        expect(handshakeViolations(path, scanSource(path, source))).toEqual(others.map((text, i) => `${path}:${i + 2}: ${text}`));
      }
      expect(handshakeViolations('src/x.ts', scanSource('src/x.ts', source))).toEqual([
        'src/x.ts:1: identifier "SESSION_IDLE_MS" reads handshake data (sessionid)',
        ...others.map((text, i) => `src/x.ts:${i + 2}: ${text}`),
      ]);
    });

    it('IE-2 (scan) self-check: the credential-name list is allowed as a whole literal, in its file only', () => {
      const [list] = HANDSHAKE_STRINGS_ALLOWED.get('src/http-upstream.ts')!;
      const source = [
        `const names = '${list}'.split(' ');`,
        "const a = headers['sessionid'];",
        "const b = headers['mcp-session-id'];",
        'const c = ctx.sessionId;',
      ].join('\n');
      expect(handshakeViolations('src/http-upstream.ts', scanSource('src/http-upstream.ts', source))).toEqual([
        'src/http-upstream.ts:2: string "sessionid" reads handshake data (sessionid)',
        'src/http-upstream.ts:3: string "mcp-session-id" reads handshake data (sessionid)',
        'src/http-upstream.ts:4: identifier "sessionId" reads handshake data (sessionid)',
      ]);
      expect(handshakeViolations('src/x.ts', scanSource('src/x.ts', source))).toHaveLength(4);
    });

    it('IE-2 (scan) self-check: keys built from literals and the SDK private client field are caught (W8-L3)', () => {
      const source = [
        "const a = ctx['session' + 'Id'];",
        "const b = ctx[`session${'Id'}`];",
        "const c = s['_clientVersion'];",
        'const d = s._clientVersion;',
        "const e = 'MCPack: no ' + 'session' + 'Id';",
        "const f = ctx['session' + suffix];",
      ].join('\n');
      expect(handshakeViolations('src/x.ts', scanSource('src/x.ts', source))).toEqual([
        'src/x.ts:1: string "sessionId" reads handshake data (sessionid)',
        'src/x.ts:2: string "sessionId" reads handshake data (sessionid)',
        'src/x.ts:3: string "_clientVersion" reads handshake data (clientversion)',
        'src/x.ts:4: identifier "_clientVersion" reads handshake data (clientversion)',
        // A message built from literals is still a message; a key built from a variable is not resolved (best-effort).
      ]);
    });
  });

  describe('IE-6: public SDK interfaces only (D-17-06)', () => {
    it('IE-6: no file under src/ uses _requestHandlers, core-internal or any other _-prefixed member but _meta', () => {
      expect(collect(privateViolations)).toEqual([]);
    });

    it('IE-6: every @modelcontextprotocol/* import is a path the package exports', () => {
      expect(exportViolations(SCANS)).toEqual([]);
    });

    it('IE-6 self-check: computed keys and any _-prefixed member are caught; _meta is public (W8-L3)', () => {
      const source = [
        "const a = server['_request' + 'Handlers'];",
        "const b = (server as any)['_on' + 'request'];",
        'const c = server._transport;',
        'const { _serverInfo: info } = server;',
        "const d = Reflect.get(server, '_capabilities');",
        'const e = params._meta;',
        "const f = params['_meta'];",
        "const g = 'snake_case_tool';",
      ].join('\n');
      expect(privateViolations('src/x.ts', scanSource('src/x.ts', source))).toEqual([
        // The folded key, then (strings) each literal piece that looks private on its own.
        'src/x.ts:1: string "_requestHandlers" uses a private SDK internal (_requestHandlers)',
        'src/x.ts:1: string "_request" names a private member (_-prefixed)',
        'src/x.ts:2: string "_onrequest" names a private member (_-prefixed)',
        'src/x.ts:2: string "_on" names a private member (_-prefixed)',
        'src/x.ts:5: string "_capabilities" names a private member (_-prefixed)',
        // Members read or bound.
        'src/x.ts:2: member "_onrequest" is private (_-prefixed)',
        'src/x.ts:3: member "_transport" is private (_-prefixed)',
        'src/x.ts:4: member "_serverInfo" is private (_-prefixed)',
      ]);
    });

    it('IE-6 self-check: a private handler map or internal package is caught with its line; a comment is not', () => {
      const source = [
        '// (server as any)._requestHandlers was v1.1',
        'const map = (server as any)._requestHandlers;',
        "import { x } from '@modelcontextprotocol/core-internal';",
        "const y = server['_requestHandlers'];",
      ].join('\n');
      expect(privateViolations('src/x.ts', scanSource('src/x.ts', source))).toEqual([
        'src/x.ts:2: identifier "_requestHandlers" uses a private SDK internal (_requestHandlers)',
        'src/x.ts:3: string "@modelcontextprotocol/core-internal" uses a private SDK internal (core-internal)',
        'src/x.ts:4: string "_requestHandlers" uses a private SDK internal (_requestHandlers)',
      ]);
      const deep = new Map([['src/x.ts', scanSource('src/x.ts', "import { y } from '@modelcontextprotocol/server/dist/index.mjs';")]]);
      expect(exportViolations(deep)).toEqual([
        expect.stringMatching(/^src\/x\.ts:1: @modelcontextprotocol\/server\/dist\/index\.mjs is not a public export/),
      ]);
    });
  });

  describe('IE-9: runtime floor and peers equal imports (D-17-07)', () => {
    it('IE-9: engines.node is >=22.13.0', () => {
      expect(PKG.engines?.node).toBe('>=22.13.0');
    });

    it('IE-9: peerDependencies equal the @modelcontextprotocol packages src/ imports; the optional ones are exactly the dynamic imports', () => {
      expect(peerViolations(SCANS, PKG)).toEqual([]);
      // The expected shape today, so a change to it is deliberate.
      expect(sorted(Object.keys(PKG.peerDependencies ?? {}))).toEqual([
        '@modelcontextprotocol/client',
        '@modelcontextprotocol/node',
        '@modelcontextprotocol/server',
      ]);
    });

    it('IE-9: src/ loads no module through createRequire, getBuiltinModule or node:module (W8-L3)', () => {
      expect(collect(loaderViolations)).toEqual([]);
    });

    it('IE-9 self-check: createRequire, getBuiltinModule, node:module and a computed require are caught', () => {
      const source = [
        "import { createRequire } from 'node:module';",
        "const sdk = createRequire(import.meta.url)('@modelcontextprotocol/sdk/types.js');",
        "const m = process.getBuiltinModule('module');",
        "const r = m['create' + 'Require'];",
        "throw new Error('MCPack: createRequire is never used');",
        'const x = require(name);',
      ].join('\n');
      const scan = scanSource('src/x.ts', source);
      expect(loaderViolations('src/x.ts', scan)).toEqual([
        "src/x.ts:1: imports node:module, which can load modules the scan can't see",
        'src/x.ts:1: identifier "createRequire" loads modules the scan can\'t see',
        'src/x.ts:2: identifier "createRequire" loads modules the scan can\'t see',
        'src/x.ts:3: identifier "getBuiltinModule" loads modules the scan can\'t see',
        'src/x.ts:4: string "createRequire" loads modules the scan can\'t see',
      ]);
      expect(scan.unresolvedDynamic).toEqual([6]);
    });

    it('IE-9: @modelcontextprotocol/sdk (SDK 1.x) is not imported under src/', () => {
      expect(sdkImports(SCANS).filter((ref) => ref.pkg === '@modelcontextprotocol/sdk')).toEqual([]);
    });

    it('IE-9: src/ imports nothing at run time beyond node builtins and its declared packages', () => {
      expect(undeclaredViolations(SCANS, PKG)).toEqual([]);
      expect(PKG.dependencies ?? {}).toEqual({});
    });

    it('IE-9 self-check: drift in either direction is reported with the file and line', () => {
      const scans = new Map([
        [
          'src/x.ts',
          scanSource(
            'src/x.ts',
            [
              "import { Server } from '@modelcontextprotocol/server';",
              "import type { Client } from '@modelcontextprotocol/client';",
              "import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';",
              "const node = () => import('@modelcontextprotocol/node');",
              "import { Client as C2 } from '@modelcontextprotocol/client';",
              "export { serveStdio } from '@modelcontextprotocol/server/stdio';",
              'const dyn = (name: string) => import(name);',
              "import leftpad from 'left-pad';",
            ].join('\n'),
          ),
        ],
      ]);
      const pkg: PackageJson = {
        peerDependencies: { '@modelcontextprotocol/server': '^2', '@modelcontextprotocol/express': '^2' },
        peerDependenciesMeta: { '@modelcontextprotocol/client': { optional: true } },
      };
      expect(peerViolations(scans, pkg)).toEqual([
        'src/x.ts:2, src/x.ts:5: imports @modelcontextprotocol/client, which is not in package.json peerDependencies',
        'src/x.ts:4: imports @modelcontextprotocol/node, which is not in package.json peerDependencies',
        'src/x.ts:3: imports @modelcontextprotocol/sdk, which is not in package.json peerDependencies',
        'package.json: peerDependencies lists @modelcontextprotocol/express, which src/ never imports',
        'src/x.ts:4: loads @modelcontextprotocol/node by dynamic import, but peerDependenciesMeta does not mark it optional',
        'package.json: peerDependenciesMeta marks @modelcontextprotocol/client optional, but src/ never loads it by dynamic import',
        'src/x.ts:5: imports the optional peer @modelcontextprotocol/client statically at run time (use import type or a dynamic import)',
        'src/x.ts:3: imports the SDK 1.x package @modelcontextprotocol/sdk',
      ]);
      expect(undeclaredViolations(scans, pkg)).toEqual([
        'src/x.ts:2: imports @modelcontextprotocol/client, which package.json does not declare',
        'src/x.ts:3: imports @modelcontextprotocol/sdk/server/stdio.js, which package.json does not declare',
        'src/x.ts:4: imports @modelcontextprotocol/node, which package.json does not declare',
        'src/x.ts:5: imports @modelcontextprotocol/client, which package.json does not declare',
        'src/x.ts:8: imports left-pad, which package.json does not declare',
        'src/x.ts:7: import() with a computed specifier can\'t be checked',
      ]);
    });
  });
});
