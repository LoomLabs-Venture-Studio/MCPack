/**
 * The fuzzers' self-test (22-4): puts one fault at a time into a copy of `src/` and runs the pull-request campaign on
 * it. Each fault must be found, by the rule it breaks. A fuzzer that went blind, or a copy that doesn't start, fails here.
 *
 * Its output goes to a public log, so it prints neither input nor seed nor case: a real fault in `src/` could stop a
 * planted run. For the rest, make the fault by hand at home and run `npm run fuzz`.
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
/** The same, or a call ran for somebody else. */
const MODEL_OR_CALLER = new RegExp(`${MODEL.source}|runs for its own caller`);
/** The connection is let go of while the client still sends. */
const RESET = /taken, not reset/;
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
  { name: 'closing: one request after the last answer is served', file: 'transport/linger', from: 'if (later === undefined) return false;', to: 'if (later === undefined || later === 0) return false;', found: /signs in once|nothing is answered|nothing else ran/ },
  { name: 'continue: a body is asked for before sign-in', file: 'transport/http-edge', from: 'const target = req.url;', to: 'const target = req.url; if (awaitingContinue.has(req)) res.writeContinue();', found: /asked for a body/ },
  { name: 'caller: a connection keeps its first caller', file: 'transport/http-edge', from: 'const auth = await authenticateCaller(req.headers.authorization);', to: 'let auth = await authenticateCaller(req.headers.authorization); if (auth !== undefined) { const kept = req.socket as unknown as { first?: AuthInfo }; auth = kept.first ??= auth; }', found: MODEL_OR_CALLER },
  { name: 'host: a proxy header wins', file: 'transport/http-edge', from: 'host: req.headers.host,', to: "host: (req.headers['x-forwarded-host'] as string | undefined) ?? req.headers.host,", found: MODEL },
  { name: 'host: the first of a list is taken', file: 'transport/http-edge', from: 'host: req.headers.host,', to: "host: req.headers.host?.split(',')[0],", found: MODEL },
  { name: 'origin: the first of two lines is taken', file: 'transport/http-edge', from: 'origin: req.headers.origin,', to: "origin: req.headers.origin?.split(', ')[0],", found: MODEL },
  { name: 'caller: the last of repeated Authorization lines counts', file: 'transport/http-edge', from: 'const auth = await authenticateCaller(req.headers.authorization);', to: 'const auth = await authenticateCaller(req.headersDistinct.authorization?.at(-1));', found: MODEL_OR_CALLER },
  { name: 'closing: a 401 lets go of the connection', file: 'transport/http-edge', from: "if (answer.headers.connection === 'close') lingerOnClose(req.socket);", to: "if (answer.headers.connection === 'close' && answer !== CHALLENGE) lingerOnClose(req.socket);", found: RESET },
  { name: 'closing: a 413 in mid-read lets go of the connection', file: 'transport/http-edge', from: 'lingerOnClose(req.socket);\n  writeAnswer(res, TOO_LARGE);', to: 'writeAnswer(res, TOO_LARGE);', found: RESET },
  { name: 'text: a second low surrogate passes', file: 'transport/raw-scan', from: 'unit <= 0xdbff && bytes', to: 'bytes', found: MODEL },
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
    const { status, stderr } = spawnSync(process.execPath, ['--import', 'tsx', 'test/fuzz/run.ts', '--quiet'], { cwd: copy, encoding: 'utf8', maxBuffer: 1 << 28 });
    writeFileSync(path, text);
    const ok = status === 1 && found.test(/^rule: (.*)$/m.exec(stderr)?.[1] ?? '');
    if (!ok) blind += 1;
    const why = ok ? '' : `: exit ${status}${/^FINDING /m.test(stderr) ? ', the run stopped on something else' : ''}`;
    process.stdout.write(`${ok ? 'found ' : 'MISSED'} src/${file}.ts, ${name}${why}\n`);
  }
} finally {
  rmSync(copy, { recursive: true, force: true });
}
if (blind > 0) process.exitCode = 1;
