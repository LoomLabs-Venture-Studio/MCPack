/**
 * The fuzzers' self-test (22-4): puts one fault at a time into a copy of `src/` and runs the pull-request campaign on
 * it. Each fault must be found, by the rule it breaks. A fuzzer that went blind, or a copy that doesn't start, fails here.
 *
 *   npm run fuzz:self-test            every fault, seed 1
 *   npm run fuzz:self-test -- depth   the faults whose name holds a word
 */
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

interface Fault {
  readonly name: string;
  readonly file: string;
  /** The code taken out, which must be there exactly once, and what is put in. */
  readonly from: string;
  readonly to: string;
  /** The rules it breaks: the finding must name one. */
  readonly found: RegExp;
}

/** The model and `src/` disagree on one message. */
const MODEL = /the answer is the signed one|gets its one signed answer|messages delivered are the ones|nothing else ran/;
const FAULTS: readonly Fault[] = [
  { name: 'depth: one level too many passes', file: 'transport/raw-scan', from: 'open.length >= maxDepth', to: 'open.length > maxDepth', found: MODEL },
  { name: 'names: the first 16 are forgotten when an object grows', file: 'transport/raw-scan', from: 'for (let k = base; k < spans.length; k += 2) set.add(', to: 'for (let k = base; k < base; k += 2) set.add(', found: MODEL },
  { name: 'names: an escaped forbidden name passes', file: 'transport/raw-scan', from: 'if (FORBIDDEN_KEYS.has(key))', to: 'if (!escaped && FORBIDDEN_KEYS.has(key))', found: MODEL },
  { name: 'id: 16 digits are repeated', file: 'transport/id-echo', from: 'MAX_NUMBER_ID_DIGITS = 15', to: 'MAX_NUMBER_ID_DIGITS = 16', found: MODEL },
  { name: 'id: a response gets its id back', file: 'transport/id-echo', from: 'if (kind === RESPONSE) return null;', to: '', found: MODEL },
  { name: 'text: broken UTF-8 is repaired', file: 'transport/ingress', from: 'fatal: true', to: 'fatal: false', found: MODEL },
  { name: 'body: a chunked body may be one byte over', file: 'transport/ingress', from: 'if (needed > maxBytes) {', to: 'if (needed > maxBytes + 1) {', found: MODEL },
  { name: 'record: anything is taken for a decision ID', file: 'transport/ingress', from: "typeof value === 'string' && DECISION_ID.test(value)", to: "typeof value === 'string'", found: MODEL },
  { name: 'line: a growing buffer loses what it held', file: 'transport/stdio', from: 'this.line.copy(grown, 0, 0, this.size);', to: '', found: MODEL },
  { name: 'hook: a truthy answer passes on stdio', file: 'transport/stdio', from: "this.scan(raw, 'stdio').ok === true", to: "this.scan(raw, 'stdio').ok", found: MODEL },
  { name: 'token: the tool is told the token', file: 'transport/http-edge', from: 'delete headers.authorization;', to: '', found: /holds a secret/ },
  { name: 'closing: one request after the last answer is served', file: 'transport/http-edge', from: 'if (later !== undefined) {', to: 'if (later !== undefined && later > 0) {', found: /signs in once|nothing is answered|nothing else ran/ },
  { name: 'continue: a body is asked for before sign-in', file: 'transport/http-edge', from: 'const target = req.url;', to: 'const target = req.url; if (awaitingContinue.has(req)) res.writeContinue();', found: /asked for a body/ },
  { name: 'origin: the fetch face does not look', file: 'transport/http-edge', from: "origin: request.headers.get('origin'),", to: 'origin: undefined,', found: MODEL },
];

const root = fileURLToPath(new URL('../../', import.meta.url));
const wanted = FAULTS.filter(({ name }) => name.includes(process.argv[2] ?? ''));
if (wanted.length === 0) throw new Error(`no fault has "${process.argv[2]}" in its name`);
const copy = mkdtempSync(join(tmpdir(), 'mcpack-fuzz-'));
let blind = 0;
try {
  for (const path of ['src', 'test/fuzz', 'test/support', 'package.json', 'tsconfig.json']) cpSync(join(root, path), join(copy, path), { recursive: true });
  // Without the saved cases: the new ones alone must find each fault.
  rmSync(join(copy, 'test/fuzz/saved'), { recursive: true });
  mkdirSync(join(copy, 'test/fuzz/saved'));
  symlinkSync(join(root, 'node_modules'), join(copy, 'node_modules'));
  for (const { name, file, from, to, found } of wanted) {
    const path = join(copy, 'src', `${file}.ts`);
    const text = readFileSync(path, 'utf8');
    if (text.split(from).length !== 2) throw new Error(`"${from}" is not in src/${file}.ts exactly once: bring the fault "${name}" up to date`);
    writeFileSync(path, text.replace(from, () => to));
    const { status, stderr } = spawnSync(process.execPath, ['--import', 'tsx', 'test/fuzz/run.ts'], { cwd: copy, encoding: 'utf8', maxBuffer: 1 << 28 });
    writeFileSync(path, text);
    const where = /^FINDING (seed \S+ case \w+:\d+)$/m.exec(stderr)?.[1];
    const ok = status === 1 && where !== undefined && found.test(stderr);
    if (!ok) blind += 1;
    process.stdout.write(`${ok ? 'found ' : 'MISSED'} src/${file}.ts, ${name}: ${where ?? `exit ${status}`}\n${ok ? '' : stderr.slice(0, 2_000)}`);
  }
} finally {
  rmSync(copy, { recursive: true, force: true });
}
if (blind > 0) process.exitCode = 1;
