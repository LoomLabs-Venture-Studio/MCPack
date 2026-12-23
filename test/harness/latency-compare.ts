/**
 * Runs `latency-v2.ts` in two trees, alternating, and compares MCPack's
 * overhead over bare SDK between them. The statistic and the pre-registered
 * verdict are in latency-compare-core.ts.
 *
 * Each round runs one session in each tree, base then head on even rounds and
 * head then base on odd ones, each with that tree's own harness, tsx and
 * dependencies, with `--limits ci`. Durable mode runs with `--no-copies` (the
 * copies cells are not compared). A session may exit 1 for a FAIL cell of its
 * own report (at fewer than 6 repetitions its CI is unbounded, so the harness
 * always prints FAIL); it still counts and is reported. Anything else aborts.
 *
 * Exit code 0 when the run completed, whatever the verdicts; non-zero only
 * for an aborted or malformed run.
 *
 * Usage: tsx test/harness/latency-compare.ts --base <dir> --head <dir>
 *        --mode gated|durable --rounds <n> --reps <n> --out <dir>
 *        [--dir <dir for durable>] [--quick]
 * `--out` gets results.json and summary.md. `--quick` (smoke only) passes
 * `--quick` to the harness.
 */

import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { arch, cpus, release, totalmem, type as osType } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { compareRounds, parseSession, summaryMarkdown } from './latency-compare-core.js';
import type { Mode, Round, Session } from './latency-compare-core.js';

export interface SessionOptions {
  readonly mode: Mode;
  readonly reps: number;
  readonly quick: boolean;
  readonly durableDir?: string;
}

/** One harness session in one tree; its stderr is passed through as it arrives. */
export async function runSession(tree: string, opts: SessionOptions): Promise<Session> {
  const args = [
    join(tree, 'node_modules/tsx/dist/cli.mjs'),
    'test/harness/latency-v2.ts',
    `--${opts.mode}`,
    '--reps',
    String(opts.reps),
    '--limits',
    'ci',
    ...(opts.mode === 'durable' ? ['--no-copies', ...(opts.durableDir === undefined ? [] : ['--dir', opts.durableDir])] : []),
    ...(opts.quick ? ['--quick'] : []),
  ];
  const child = spawn(process.execPath, args, { cwd: tree, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr += chunk;
    process.stderr.write(chunk);
  });
  const status = await new Promise<number | null>((done, fail) => {
    child.on('error', fail);
    child.on('close', done);
  });
  try {
    return parseSession(opts.mode, opts.reps, stdout, stderr, status);
  } catch (error: unknown) {
    process.stderr.write(stdout);
    throw error;
  }
}

/** A tree's commit and SDK version, without its path. */
function treeFacts(tree: string): { commit: string; sdkServer: string } {
  let commit = 'unknown';
  try {
    commit = execFileSync('git', ['-C', tree, 'rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    // Not a git checkout (an exported tree): the commit stays unknown.
  }
  const pkg = JSON.parse(readFileSync(join(tree, 'node_modules/@modelcontextprotocol/server/package.json'), 'utf8')) as { version: string };
  return { commit, sdkServer: pkg.version };
}

async function main(argv: readonly string[]): Promise<void> {
  const values = new Map<string, string>();
  let quick = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--quick') {
      quick = true;
    } else if (['--base', '--head', '--mode', '--rounds', '--reps', '--dir', '--out'].includes(arg) && argv[i + 1] !== undefined) {
      values.set(arg, argv[++i]!);
    } else {
      throw new Error(`latency-compare: unknown or incomplete argument ${JSON.stringify(arg)}`);
    }
  }
  const need = (name: string): string => {
    const value = values.get(name);
    if (value === undefined) throw new Error(`latency-compare: ${name} is required`);
    return value;
  };
  const whole = (name: string): number => {
    const value = Number(need(name));
    if (!Number.isInteger(value) || value < 1) throw new Error(`latency-compare: ${name} needs a whole number of at least 1`);
    return value;
  };
  const mode = need('--mode');
  if (mode !== 'gated' && mode !== 'durable') throw new Error('latency-compare: --mode is gated or durable');
  const rounds = whole('--rounds');
  const reps = whole('--reps');
  const trees = { base: resolve(need('--base')), head: resolve(need('--head')) };
  const out = resolve(need('--out'));
  const dir = values.get('--dir');
  const opts: SessionOptions = { mode, reps, quick, ...(dir === undefined ? {} : { durableDir: resolve(dir) }) };
  mkdirSync(out, { recursive: true });

  const facts = { base: treeFacts(trees.base), head: treeFacts(trees.head) };
  const startedAt = new Date().toISOString();
  const results: Round[] = [];
  const ceilings: { round: number; side: 'base' | 'head'; exceeded: readonly string[]; unbounded: readonly string[] }[] = [];
  for (let round = 0; round < rounds; round++) {
    const sessions: Partial<Record<'base' | 'head', Session>> = {};
    for (const side of round % 2 === 0 ? (['base', 'head'] as const) : (['head', 'base'] as const)) {
      console.error(`latency-compare: round ${round + 1}/${rounds}, ${side}`);
      sessions[side] = await runSession(trees[side], opts);
      ceilings.push({ round, side, ...sessions[side]!.ceiling });
    }
    results.push({ base: sessions.base!.samples, head: sessions.head!.samples });
  }

  const { cells, bare } = compareRounds(mode, reps, results);
  const machine = {
    node: process.version,
    os: `${osType()} ${release()}`,
    arch: arch(),
    cpu: cpus()[0]?.model ?? 'unknown',
    logicalCores: cpus().length,
    memGiB: Math.round(totalmem() / 2 ** 30),
  };
  const past = ceilings.filter((c) => c.exceeded.length > 0);
  const unboundedSessions = ceilings.filter((c) => c.unbounded.length > 0).length;
  const summary = summaryMarkdown(
    `Latency, ${mode}: head against base${quick ? ' (quick run: smoke only)' : ''}`,
    [
      `base ${facts.base.commit} (SDK server ${facts.base.sdkServer}); head ${facts.head.commit} (SDK server ${facts.head.sdkServer})`,
      `${rounds} rounds × ${reps} repetitions; ${machine.node}, ${machine.os} ${machine.arch}, ${machine.logicalCores} × ${machine.cpu}, ${machine.memGiB} GiB`,
      past.length === 0
        ? 'No session was past a CI ceiling.'
        : `PAST A CI CEILING: ${past.map((c) => `round ${c.round + 1} ${c.side}: ${c.exceeded.join(', ')}`).join('; ')}`,
      `${unboundedSessions} of ${ceilings.length} sessions exited 1 only because the harness's own CI is unbounded at this few repetitions.`,
    ],
    cells,
    bare,
  );
  writeFileSync(
    join(out, 'results.json'),
    JSON.stringify({ mode, quick, rounds, reps, startedAt, finishedAt: new Date().toISOString(), machine, trees: facts, cells, bare, ceilings, samples: results }, null, 1),
  );
  writeFileSync(join(out, 'summary.md'), summary);
  console.log(summary);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
