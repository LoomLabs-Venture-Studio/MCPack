#!/usr/bin/env node
/**
 * Checks the threat list, `.planning/phases/22-hardening-docs-and-release/22-SECURITY.md`,
 * against the repository. It fails (exit 1) when:
 *
 * - a threat of the threat model (`16-THREAT-MODEL.md` section 2) or of the 21B
 *   contracts (section 9) has no row, or an ID has two rows;
 * - a row names a test that doesn't exist, is skipped or is a `todo`;
 * - a row names a limit whose words aren't in the public docs (`README.md`,
 *   `CHANGELOG.md`, `docs/`);
 * - a row names a source file that doesn't exist;
 * - a `covered` row has no test, a `limit` row no limit, an `open` row no
 *   reason, or a `planned` row no planned test ID known to the 21B contracts;
 * - the counts at the top of the list aren't the counts of its rows.
 *
 * A pass means that what the list points at exists. It doesn't mean that a
 * test proves its row: a person or an agent has to read the test for that.
 *
 *   node scripts/check-threats.mjs              the checks above; open rows are listed
 *   node scripts/check-threats.mjs --release    also fails while a row is planned or open
 *   node scripts/check-threats.mjs --self-test  breaks a copy of the list in each way; each must fail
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
/** 21B's threat n (section 9) is TM-200 + n here. */
const REMOTE_BASE = 200;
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

/** Every `it`, `test` and `describe` title of a test file, as the parser sees it (a commented-out test isn't one). */
const titlesByFile = new Map();
function titlesOf(file) {
  const known = titlesByFile.get(file);
  if (known !== undefined) return known;
  const titles = [];
  const source = ts.createSourceFile(file, read(file), ts.ScriptTarget.ES2022, true);
  /** `it.each(rows)` → ['it', 'each']; undefined when the call isn't a test's. */
  const chainOf = (node) => {
    if (ts.isIdentifier(node)) return ['it', 'test', 'describe'].includes(node.text) ? [node.text] : undefined;
    if (ts.isPropertyAccessExpression(node)) return chainOf(node.expression)?.concat(node.name.text);
    if (ts.isCallExpression(node) || ts.isTaggedTemplateExpression(node)) return chainOf(node.expression ?? node.tag);
    return undefined;
  };
  const visit = (node, skipped) => {
    let off = skipped;
    if (ts.isCallExpression(node)) {
      const title = node.arguments[0];
      const chain = chainOf(node.expression);
      if (chain !== undefined && title !== undefined && (ts.isStringLiteralLike(title) || ts.isTemplateExpression(title))) {
        off ||= chain.includes('skip') || chain.includes('todo');
        titles.push({ title: flat(ts.isStringLiteralLike(title) ? title.text : title.head.text), skipped: off });
      }
    }
    ts.forEachChild(node, (child) => visit(child, off));
  };
  visit(source, false);
  titlesByFile.set(file, titles);
  return titles;
}

/** The rows of the list: `| TM-nn | threat | what stops it | code | proof | checked | status |`. */
function rowsOf(list) {
  return list
    .split('\n')
    .filter((line) => /^\| TM-\d+ \|/.test(line))
    .map((line) => {
      const cells = line.split('|').slice(1, -1).map((cell) => cell.trim());
      const [id, threat, stops, code, proof, checked, status] = cells;
      return { id, threat, stops, code, proof, checked, status, cells: cells.length };
    });
}

/** Everything wrong with `list`, one line each. */
function problemsOf(list, release) {
  const problems = [];
  const rows = rowsOf(list);
  const byId = new Map();
  for (const row of rows) {
    if (byId.has(row.id)) problems.push(`${row.id}: two rows`);
    byId.set(row.id, row);
  }

  // Every threat of the two sources has a row.
  const expected = [
    ...[...section(read(MODEL), '## 2. ').matchAll(/^\| (TM-\d+) \|/gm)].map((m) => m[1]),
    ...[...section(read(REMOTE), '## 9. ').matchAll(/^\| (\d+) \|/gm)].map((m) => `TM-${REMOTE_BASE + Number(m[1])}`),
  ];
  if (expected.length < 80) problems.push(`only ${expected.length} threats found in the two sources: has their format changed?`);
  for (const id of expected) if (!byId.has(id)) problems.push(`${id}: no row`);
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
        else if (found.every(({ skipped }) => skipped)) bad(`the test is skipped: ${file} › ${JSON.stringify(words)}`);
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

/** Breaks a copy of the list in each way the checks are for; each copy must fail with its own problem. */
function selfTest(list) {
  const lines = list.split('\n');
  const rowWith = (status, pattern = /./) =>
    lines.find((line) => /^\| TM-\d+ \|/.test(line) && line.endsWith(`| ${status} |`) && pattern.test(line));
  const covered = rowWith('covered', /^((?!docs\/|README|CHANGELOG).)*$/);
  const limit = rowWith('limit');
  const planned = rowWith('planned');
  const swap = (from, to) => list.replace(from, () => to);
  const cases = [
    ['a row removed', swap(`${rowsOf(list)[0].id} |`, 'TM-999 |'), /: no row$/m],
    ['a row twice', swap(covered, `${covered}\n${covered}`), /: two rows$/m],
    ['a test renamed', swap(covered, covered.replace(/(\.ts` › ")/, '$1no test has this title ')), /: no such test: /m],
    ['a test file gone', swap(covered, covered.replace(/`[^`]*test\/[^`]+`( › )/, '`test/gone.test.ts`$1')), /: no such file: test\/gone/m],
    ['a source file gone', swap(covered, covered.replace(/`(src|packages)\/[^`]+`/, '`src/gone.ts`')), /: no such file: src\/gone/m],
    ['a covered row without its test', swap(covered, covered.replace(/`[^`]+` › "[^"]+"/g, 'none')), /: covered, but it names no test/m],
    ['a limit the docs don\'t state', swap(limit, limit.replace(/(\.md` › ")/, '$1words no page has ')), /: the docs don't say it: /m],
    ['a limit without its page', swap(limit, limit.replace(/`[^`]+` › "[^"]+"/g, 'none')), /: a limit, but it names no public page/m],
    ['a wrong count', swap(/^threats_open: \d+$/m, 'threats_open: 0'), /^threats_open is 0 /m],
  ];
  if (planned !== undefined) {
    cases.push(['an unknown planned test', swap(planned, planned.replace(/HU-[A-Z]\d+|TU-\d+/, 'HU-Z99')), /: HU-Z99 isn't a test/m]);
  }
  let failed = 0;
  for (const [name, broken, expected] of cases) {
    const caught = broken !== list && expected.test(problemsOf(broken, false).join('\n'));
    if (!caught) failed += 1;
    console.log(`${caught ? 'caught' : 'MISSED'}: ${name}`);
  }
  return failed;
}

const args = process.argv.slice(2);
const unknown = args.find((arg) => arg !== '--release' && arg !== '--self-test');
if (unknown !== undefined) {
  console.error(`check-threats: unknown option ${unknown}`);
  process.exitCode = 2;
} else {
  const list = read(LIST);
  const problems = problemsOf(list, args.includes('--release'));
  const rows = rowsOf(list);
  const counts = countsOf(rows);
  for (const { id, status, threat } of rows) {
    if (status === 'planned' || status === 'open') console.log(`${status}: ${id} ${threat}`);
  }
  console.log(`check-threats: ${rows.length} threats: ${STATUSES.map((status) => `${counts[status]} ${status}`).join(', ')}.`);
  for (const problem of problems) console.error(`FAIL ${problem}`);
  if (problems.length > 0) process.exitCode = 1;
  if (args.includes('--self-test') && selfTest(list) > 0) process.exitCode = 1;
}
