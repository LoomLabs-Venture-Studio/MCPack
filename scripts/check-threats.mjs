#!/usr/bin/env node
/**
 * Checks the threat list, `.planning/phases/22-hardening-docs-and-release/22-SECURITY.md`,
 * against the repository. It fails (exit 1) when:
 *
 * - a threat of the threat model (`16-THREAT-MODEL.md` section 2), of the 21B or
 *   21C contracts (section 9) or of the 21D design (section 11) has no row, or an
 *   ID has two rows, however the second one is spaced, padded or set in bold;
 * - a row names a test that doesn't exist, or that never proves anything
 *   because of the test or a `describe` around it: `skip`, `todo`, `fails`
 *   (it passes when its body fails), or a `skipIf` or `runIf` whose condition
 *   is a constant;
 * - a row names a limit whose words aren't in the public docs (`README.md`,
 *   `CHANGELOG.md`, `docs/`);
 * - a row names a source file that doesn't exist;
 * - a `covered` row has no test, a `limit` row no limit, an `open` row no
 *   reason, or a `planned` row no planned test ID known to the 21B contracts;
 * - the counts at the top of the list aren't the counts of its rows.
 *
 * A named test under a `skipIf` or `runIf` with a real condition (a platform)
 * is listed as conditional and doesn't fail: some job must meet the condition.
 *
 * A pass means that what the list points at exists. It doesn't mean that a
 * test proves its row: a person or an agent has to read the test for that. Nor
 * does it see a `skip()` called, or a `return`, inside a test's body.
 *
 *   node scripts/check-threats.mjs              the checks above; open rows are listed
 *   node scripts/check-threats.mjs --release    also fails while a row is planned or open
 *   node scripts/check-threats.mjs --self-test  breaks a copy of the list, or of a named test, in each way; each must fail
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PHASES = '.planning/phases';
const LIST = `${PHASES}/22-hardening-docs-and-release/22-SECURITY.md`;
const MODEL = `${PHASES}/16-sdk2-identity-spike/16-THREAT-MODEL.md`;
const REMOTE = `${PHASES}/21-response-hook-and-watch-only-mode/21B-CONTRACTS-DRAFT.md`;
const HOOK = `${PHASES}/21-response-hook-and-watch-only-mode/21C-CONTRACTS-DRAFT.md`;
const SERVERS = `${PHASES}/21-response-hook-and-watch-only-mode/21D-DESIGN.md`;
const STATUSES = ['covered', 'limit', 'planned', 'open'];
/** A shorter start of a title, or shorter words of a limit, could match by accident. */
const MIN_WORDS = 12;

const read = (path) => readFileSync(join(ROOT, path), 'utf8');
const flat = (text) => text.replace(/\s+/g, ' ').trim();

/** The section of a Markdown file from the heading `start` to the next heading of its level or above. */
function section(text, start) {
  const from = text.indexOf(`\n${start}`);
  if (from < 0) throw new Error(`no heading ${JSON.stringify(start)}`);
  const level = /^#+/.exec(start)[0].length;
  const rest = text.slice(from + 1 + start.length);
  const end = rest.search(new RegExp(`\\n#{1,${level}} `));
  return end < 0 ? rest : rest.slice(0, end);
}

/** The threats of a numbered table, in the section from `start`: number n is TM-(base + n) here. */
const numbered = (path, start, base) => [...section(read(path), start).matchAll(/^\| (\d+) \|/gm)].map((m) => `TM-${base + Number(m[1])}`);

/** The threats of 21D's table, which has no numbers: the nth row is TM-(base + n) here. The table after it lists tests. */
const inOrder = (path, start, base) =>
  section(read(path), start)
    .split('\n| Tests |')[0]
    .split('\n')
    .filter((line) => line.startsWith('| '))
    .slice(1)
    .map((_, index) => `TM-${base + index + 1}`);

/** Every threat that must have a row, by its source, with how many the source has at least: fewer means that its format changed. */
const sourcesOf = () => [
  { path: MODEL, least: 63, ids: [...section(read(MODEL), '## 2. ').matchAll(/^\| (TM-\d+) \|/gm)].map((m) => m[1]) },
  { path: REMOTE, least: 21, ids: numbered(REMOTE, '## 9. ', 200) },
  { path: HOOK, least: 6, ids: numbered(HOOK, '## 9. ', 300) },
  { path: SERVERS, least: 7, ids: inOrder(SERVERS, '## 11. ', 400) },
];

/**
 * The value of a condition that can't change between runs, as `{ value }`; undefined when it can. A `const` of the same
 * file is followed; anything imported, called or read from `process` counts as able to change.
 */
function constantOf(node, consts, depth = 0) {
  if (node === undefined) return { value: undefined };
  if (depth > 20) return undefined;
  const of = (inner) => constantOf(inner, consts, depth + 1);
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node)) return of(node.expression);
  if (node.kind === ts.SyntaxKind.TrueKeyword) return { value: true };
  if (node.kind === ts.SyntaxKind.FalseKeyword) return { value: false };
  if (node.kind === ts.SyntaxKind.NullKeyword) return { value: null };
  if (ts.isStringLiteralLike(node)) return { value: node.text };
  if (ts.isNumericLiteral(node)) return { value: Number(node.text) };
  if (ts.isVoidExpression(node)) return { value: undefined };
  if (ts.isArrayLiteralExpression(node) || ts.isObjectLiteralExpression(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node)) return { value: true };
  if (ts.isIdentifier(node)) {
    if (node.text === 'undefined') return { value: undefined };
    const declared = consts.get(node.text);
    return declared === undefined ? undefined : of(declared);
  }
  if (ts.isPrefixUnaryExpression(node)) {
    const operand = of(node.operand);
    if (operand === undefined) return undefined;
    return { value: node.operator === ts.SyntaxKind.ExclamationToken ? !operand.value : Number(operand.value) };
  }
  if (ts.isBinaryExpression(node)) {
    const [left, right] = [of(node.left), of(node.right)];
    const either = (absorbs) => [left, right].find((side) => side !== undefined && Boolean(side.value) === absorbs);
    switch (node.operatorToken.kind) {
      case ts.SyntaxKind.BarBarToken:
        return either(true) ?? (left && right);
      case ts.SyntaxKind.AmpersandAmpersandToken:
        return either(false) ?? (left && right);
      case ts.SyntaxKind.EqualsEqualsEqualsToken:
      case ts.SyntaxKind.EqualsEqualsToken:
        return left && right && { value: left.value === right.value };
      case ts.SyntaxKind.ExclamationEqualsEqualsToken:
      case ts.SyntaxKind.ExclamationEqualsToken:
        return left && right && { value: left.value !== right.value };
      default:
        return left && right && { value: true };
    }
  }
  return undefined;
}

/**
 * Every `it`, `test` and `describe` title in a test file's text, as the parser sees it (a commented-out test isn't one).
 * `off` says why a test proves nothing, `when` the conditions it runs under; both include those of the `describe`s around it.
 */
function titlesIn(file, text) {
  const titles = [];
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true);
  /** Each `const` with a value; a name declared twice is followed nowhere. */
  const consts = new Map();
  const declare = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined && node.parent.flags & ts.NodeFlags.Const) {
      consts.set(node.name.text, consts.has(node.name.text) ? undefined : node.initializer);
    }
    ts.forEachChild(node, declare);
  };
  declare(source);
  /** `it.skipIf(c).each(rows)` → [{ name: 'it' }, { name: 'skipIf', call }, { name: 'each', call }]; undefined when the call isn't a test's. */
  const chainOf = (node) => {
    if (ts.isIdentifier(node)) return ['it', 'test', 'describe'].includes(node.text) ? [{ name: node.text }] : undefined;
    if (ts.isPropertyAccessExpression(node)) return chainOf(node.expression)?.concat({ name: node.name.text });
    if (ts.isTaggedTemplateExpression(node)) return chainOf(node.tag);
    if (ts.isCallExpression(node)) {
      const chain = chainOf(node.expression);
      return chain?.with(-1, { ...chain.at(-1), call: node });
    }
    return undefined;
  };
  const visit = (node, outer) => {
    let { off, when } = outer;
    if (ts.isCallExpression(node)) {
      const title = node.arguments[0];
      const chain = chainOf(node.expression);
      if (chain !== undefined && title !== undefined && (ts.isStringLiteralLike(title) || ts.isTemplateExpression(title))) {
        for (const { name, call } of chain) {
          if (name === 'skip' || name === 'todo') off ??= 'the test is skipped';
          if (name === 'fails') off ??= 'the test is expected to fail';
          if (name === 'skipIf' || name === 'runIf') {
            const condition = call?.arguments[0];
            const written = `${name}(${flat(condition?.getText(source) ?? '')})`;
            if (constantOf(condition, consts) !== undefined) off ??= `the test's condition never changes, ${written}`;
            else when = [...when, written];
          }
        }
        // The same as options: `it(title, { fails: true }, f)`.
        const options = node.arguments[1];
        for (const option of options !== undefined && ts.isObjectLiteralExpression(options) ? options.properties : []) {
          const name = option.name?.getText(source);
          const value = ts.isPropertyAssignment(option) ? constantOf(option.initializer, consts) : undefined;
          if (['skip', 'todo', 'fails'].includes(name) && !(value !== undefined && !value.value)) {
            off ??= name === 'fails' ? 'the test is expected to fail' : 'the test is skipped';
          }
        }
        titles.push({ title: flat(ts.isStringLiteralLike(title) ? title.text : title.head.text), off, when });
      }
    }
    ts.forEachChild(node, (child) => visit(child, { off, when }));
  };
  visit(source, { off: undefined, when: [] });
  return titles;
}

/** {@link titlesIn} of each file read so far. */
const titlesByFile = new Map();
function titlesOf(file) {
  if (!titlesByFile.has(file)) titlesByFile.set(file, titlesIn(file, read(file)));
  return titlesByFile.get(file);
}

/** The ID in a table line's first cell, whatever its spacing, padding or emphasis; undefined for any other line. */
function idOf(line) {
  const cells = line.trim().replace(/^\|/, '').split('|');
  const id = /^TM-0*(\d+)$/i.exec(cells[0].replace(/<[^>]*>|\]\([^)]*\)|[\s*_`~[\]]/g, ''));
  return cells.length > 1 && id !== null ? `TM-${id[1].padStart(2, '0')}` : undefined;
}

/** The rows of the list: `| TM-nn | threat | what stops it | code | proof | checked | status |`. */
function rowsOf(list) {
  return list
    .split('\n')
    .filter((line) => idOf(line) !== undefined)
    .map((line) => {
      const cells = line.trim().replace(/^\||\|$/g, '').split('|').map((cell) => cell.trim());
      const [, threat, stops, code, proof, checked, status] = cells;
      const id = idOf(line);
      return { id, threat, stops, code, proof, checked, status, cells: cells.length };
    });
}

/** Everything wrong with `list`, one line each; `conditional` gets a line for each named test that runs only under a condition. */
function problemsOf(list, release, conditional = []) {
  const problems = [];
  const rows = rowsOf(list);
  const byId = new Map();
  for (const row of rows) {
    if (byId.has(row.id)) problems.push(`${row.id}: two rows`);
    byId.set(row.id, row);
  }

  // Every threat of the four sources has a row.
  for (const { path, least, ids } of sourcesOf()) {
    if (ids.length < least) problems.push(`only ${ids.length} threats found in ${path}, not ${least}: has its format changed?`);
    for (const id of ids) if (!byId.has(id)) problems.push(`${id}: no row`);
  }
  const plannedIds = new Set(section(read(REMOTE), '### 8.2 ').match(/\b(?:HU-[A-Z]\d+|TU-\d+)\b/g));

  for (const { id, cells, code, proof, checked, status } of rows) {
    const bad = (text) => problems.push(`${id}: ${text}`);
    if (cells !== 7) {
      bad(`${cells} cells instead of 7`);
      continue;
    }
    if (!STATUSES.includes(status)) bad(`unknown status ${JSON.stringify(status)}`);
    if (!['mutation', 'read', '-'].includes(checked)) bad(`"checked" is ${JSON.stringify(checked)}, not mutation, read or -`);

    const files = [...code.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
    for (const file of files) if (!existsSync(join(ROOT, file))) bad(`no such file: ${file}`);

    const refs = [...proof.matchAll(/`([^`]+)` › "([^"]+)"/g)].map((m) => ({ file: posix.normalize(m[1]), words: flat(m[2]) }));
    if (refs.length !== proof.split('›').length - 1) bad('a reference isn\'t written `file` › "words"');
    let tests = 0;
    let limits = 0;
    for (const { file, words } of refs) {
      if (words.length < MIN_WORDS) bad(`${JSON.stringify(words)} is too short to be sure of`);
      if (!existsSync(join(ROOT, file))) {
        bad(`no such file: ${file}`);
      } else if (/^(packages\/[^/]+\/)?test\/.*\.ts$/.test(file)) {
        tests += 1;
        const found = titlesOf(file).filter(({ title }) => title.startsWith(words));
        if (found.length === 0) bad(`no such test: ${file} › ${JSON.stringify(words)}`);
        else if (found.every(({ off }) => off !== undefined)) bad(`${found[0].off}: ${file} › ${JSON.stringify(words)}`);
        else if (found.every(({ off, when }) => off !== undefined || when.length > 0)) {
          const { when } = found.find(({ off }) => off === undefined);
          conditional.push(`${id} ${file} › ${JSON.stringify(words)}: ${when.join(', ')}`);
        }
      } else if (/^(README\.md|CHANGELOG\.md|docs\/.*\.md)$/.test(file)) {
        limits += 1;
        if (!flat(read(file)).includes(words)) bad(`the docs don't say it: ${file} › ${JSON.stringify(words)}`);
      } else {
        bad(`neither a test nor a public page: ${file}`);
      }
    }

    if (status === 'covered' && (tests === 0 || files.length === 0)) bad('covered, but it names no test or no code');
    if (status === 'covered' && checked === '-') bad('covered, but nobody read or broke its test');
    if (status === 'limit' && limits === 0) bad('a limit, but it names no public page');
    if (status === 'open' && !/\bOpen: \S/.test(proof)) bad('open, but it doesn\'t say why ("Open: ...")');
    if (status === 'planned') {
      const named = proof.match(/\b(?:HU-[A-Z]\d+|TU-\d+)\b/g) ?? [];
      if (named.length === 0) bad('planned, but it names no planned test');
      for (const test of named) if (!plannedIds.has(test)) bad(`${test} isn't a test of the 21B contracts`);
    }
    if (release && (status === 'planned' || status === 'open')) bad(`still ${status}`);
  }

  const counts = countsOf(rows);
  const stated = {
    threats_total: rows.length,
    threats_covered: counts.covered,
    threats_limit: counts.limit,
    threats_planned: counts.planned,
    threats_open: counts.planned + counts.open,
  };
  for (const [key, value] of Object.entries(stated)) {
    const said = new RegExp(`^${key}: (\\d+)$`, 'm').exec(list)?.[1];
    if (said !== String(value)) problems.push(`${key} is ${said ?? 'missing'} at the top, but the rows give ${value}`);
  }
  return problems;
}

const countsOf = (rows) => Object.fromEntries(STATUSES.map((status) => [status, rows.filter((row) => row.status === status).length]));

/**
 * Breaks a copy of the list, or of a test it names, in each way the checks are for; each copy must fail with its own
 * problem. A real condition is the one case that must pass, and be listed.
 */
function selfTest(list) {
  const lines = list.split('\n');
  const rowWith = (status, pattern = /./) =>
    lines.find((line) => /^\| TM-\d+ \|/.test(line) && line.endsWith(`| ${status} |`) && pattern.test(line));
  const covered = rowWith('covered', /^((?!docs\/|README|CHANGELOG).)*$/);
  const limit = rowWith('limit');
  const planned = rowWith('planned');
  const swap = (from, to) => list.replace(from, () => to);
  const wrong = countsOf(rowsOf(list)).planned + countsOf(rowsOf(list)).open + 1;
  const cases = [
    ['a row removed', swap(`${rowsOf(list)[0].id} |`, 'TM-999 |'), /: no row$/m],
    ["the row of 21C's last threat removed", swap('| TM-306 |', '| TM-998 |'), /^TM-306: no row$/m],
    ["the row of 21D's last threat removed", swap('| TM-407 |', '| TM-998 |'), /^TM-407: no row$/m],
    ['a row twice', swap(covered, `${covered}\n${covered}`), /: two rows$/m],
    ['a test renamed', swap(covered, covered.replace(/(\.ts` › ")/, '$1no test has this title ')), /: no such test: /m],
    ['a test file gone', swap(covered, covered.replace(/`[^`]*test\/[^`]+`( › )/, '`test/gone.test.ts`$1')), /: no such file: test\/gone/m],
    ['a source file gone', swap(covered, covered.replace(/`(src|packages)\/[^`]+`/, '`src/gone.ts`')), /: no such file: src\/gone/m],
    ['a covered row without its test', swap(covered, covered.replace(/`[^`]+` › "[^"]+"/g, 'none')), /: covered, but it names no test/m],
    ['a limit the docs don\'t state', swap(limit, limit.replace(/(\.md` › ")/, '$1words no page has ')), /: the docs don't say it: /m],
    ['a limit without its page', swap(limit, limit.replace(/`[^`]+` › "[^"]+"/g, 'none')), /: a limit, but it names no public page/m],
    ['a wrong count', swap(/^threats_open: \d+$/m, `threats_open: ${wrong}`), new RegExp(`^threats_open is ${wrong} `, 'm')],
  ];
  if (planned !== undefined) {
    cases.push(['an unknown planned test', swap(planned, planned.replace(/HU-[A-Z]\d+|TU-\d+/, 'HU-Z99')), /: HU-Z99 isn't a test/m]);
  }
  const id = idOf(covered);
  for (const [how, second] of [
    ['without a space', covered.replace(`| ${id} |`, `|${id} |`)],
    ['with more spaces', covered.replace(`| ${id} |`, `  |  ${id}  |`)],
    ['in bold', covered.replace(`| ${id} |`, `| **${id}** |`)],
    ['as a link', covered.replace(`| ${id} |`, `| [${id}](#top) |`)],
    ['without its first bar', covered.replace(`| ${id} |`, `${id} |`)],
    ['with a zero before it', covered.replace(`| ${id} |`, `| ${id.replace('-', '-0')} |`)],
  ]) {
    cases.push([`a second row, its ID ${how}`, swap(covered, `${covered}\n${second}`), new RegExp(`^${id}: two rows$`, 'm')]);
  }
  let failed = 0;
  const say = (caught, name) => {
    if (!caught) failed += 1;
    console.log(`${caught ? 'caught' : 'MISSED'}: ${name}`);
  };
  for (const [name, broken, expected] of cases) say(broken !== list && expected.test(problemsOf(broken, false).join('\n')), name);

  // The same for the first test the row names: its file as it would be with only that test, written this way.
  const [, file, words] = /`([^`]*test\/[^`]+\.ts)` › "([^"]+)"/.exec(covered);
  const sources = [
    ['skip', 'it.skip(T, f)', 'the test is skipped'],
    ['todo', 'it.todo(T)', 'the test is skipped'],
    ['fails', 'it.fails(T, f)', 'the test is expected to fail'],
    ['fails.each', 'it.fails.each([1])(T, f)', 'the test is expected to fail'],
    ['fails around it', "describe.fails('d', () => { it(T, f); })", 'the test is expected to fail'],
    ['the option fails', 'it(T, { fails: true }, f)', 'the test is expected to fail'],
    ['skipIf(true)', 'it.skipIf(true)(T, f)', "the test's condition never changes"],
    ['skipIf(true).each', 'it.skipIf(true).each([1])(T, f)', "the test's condition never changes"],
    ['skipIf(true) around it', "describe.skipIf(true)('d', () => { it(T, f); })", "the test's condition never changes"],
    ['runIf(false)', 'it.runIf(false)(T, f)', "the test's condition never changes"],
    ['runIf(false) around it', "describe.runIf(false)('d', () => { it(T, f); })", "the test's condition never changes"],
    ['a constant with a name', 'const OFF = !0; it.skipIf(OFF)(T, f)', "the test's condition never changes"],
    ['a platform or true', "it.skipIf(process.platform === 'win32' || true)(T, f)", "the test's condition never changes"],
  ];
  const real = titlesOf(file);
  const withSource = (text) => {
    titlesByFile.set(file, titlesIn(file, text.replace(/\bT\b/, () => JSON.stringify(words))));
    const conditional = [];
    const problems = problemsOf(list, false, conditional).filter((line) => line.endsWith(`${file} › ${JSON.stringify(words)}`));
    return { problems, conditional: conditional.filter((line) => line.startsWith(`${id} ${file} › ${JSON.stringify(words)}: `)) };
  };
  for (const [name, text, why] of sources) say(withSource(text).problems.some((line) => line.startsWith(`${id}: ${why}`)), `a named test under ${name}`);
  for (const text of ["it.skipIf(process.platform === 'win32')(T, f)", "describe.runIf(process.platform === 'linux')('d', () => { it(T, f); })"]) {
    const { problems, conditional } = withSource(text);
    say(problems.length === 0 && conditional.length === 1, `a platform condition, ${text.slice(0, text.indexOf('('))}: listed, not refused`);
  }
  say(withSource('it(T, f)').problems.length === 0 && withSource('it(T, f)').conditional.length === 0, 'a plain test: neither listed nor refused');
  titlesByFile.set(file, real);
  return failed;
}

const args = process.argv.slice(2);
const unknown = args.find((arg) => arg !== '--release' && arg !== '--self-test');
if (unknown !== undefined) {
  console.error(`check-threats: unknown option ${unknown}`);
  process.exitCode = 2;
} else {
  const list = read(LIST);
  const conditional = [];
  const problems = problemsOf(list, args.includes('--release'), conditional);
  const rows = rowsOf(list);
  const counts = countsOf(rows);
  for (const { id, status, threat } of rows) {
    if (status === 'planned' || status === 'open') console.log(`${status}: ${id} ${threat}`);
  }
  for (const line of conditional) console.log(`conditional: ${line}`);
  console.log(`check-threats: ${rows.length} threats: ${STATUSES.map((status) => `${counts[status]} ${status}`).join(', ')}.`);
  for (const problem of problems) console.error(`FAIL ${problem}`);
  if (problems.length > 0) process.exitCode = 1;
  if (args.includes('--self-test') && selfTest(list) > 0) process.exitCode = 1;
}
