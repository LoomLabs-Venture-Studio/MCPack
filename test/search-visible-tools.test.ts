/**
 * `search_tools` answers from the tools the caller's role may see, and from
 * nothing else (DEC-v11-08-02, changed 2026-12-30). Everything here goes
 * through the gate.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { MCPackEngine } from '../src/core.js';
import { createGate } from '../src/gate.js';
import { createBuildBackend } from '../src/backend.js';
import type { BuildToolDefinition } from '../src/backend.js';
import { snapshotRoleConfig } from '../src/roles.js';
import { buildIndexingString } from '../src/semantic-index-builder.js';
import type { EmbeddingProvider, RoleConfig } from '../src/types.js';
import { connectGate, testPrincipal } from './support/gate-harness.js';
import type { GateClient } from './support/gate-harness.js';

const DIM = 3;
const WORDS = ['pay', 'user', 'list', 'delete', 'report', 'mail', 'team', 'log'];

interface Spec {
  readonly name: string;
  readonly description: string;
  readonly vector: readonly number[];
}

interface Search {
  readonly query: string;
  readonly queryVector: readonly number[];
  readonly limit: number;
}

const engines: MCPackEngine[] = [];
const clients: GateClient[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  for (const engine of engines.splice(0)) engine.destroy();
});

/**
 * A gate over `specs` (in that order) where the caller's role sees `visible`.
 * With `searches`, the engine ranks by embeddings; without, by keywords.
 */
async function gateOver(
  specs: readonly Spec[],
  visible: readonly string[],
  searches?: readonly Search[],
): Promise<GateClient> {
  const tools: BuildToolDefinition[] = specs.map((s) => ({
    name: s.name,
    description: s.description,
    inputSchema: { type: 'object', properties: {} },
    handler: () => 'ran',
  }));
  const built = createBuildBackend(tools);
  const names = built.toolDefinitions.map((t) => t.name);
  const config: RoleConfig = { seer: { tools: [...visible] } };
  const roles = snapshotRoleConfig(config, names, { mode: 'enforce', allowAll: false });
  const vectors = new Map<string, readonly number[]>(
    built.toolDefinitions.map((t, i) => [buildIndexingString(t), specs[i]!.vector]),
  );
  for (const s of searches ?? []) vectors.set(s.query, s.queryVector);
  const provider: EmbeddingProvider = async (texts) => texts.map((t) => [...vectors.get(t)!]);
  const engine = new MCPackEngine(built.toolDefinitions, {
    roles,
    ...(searches === undefined ? {} : { embeddings: { provider } }),
  });
  engines.push(engine);
  if (searches !== undefined) {
    await (engine as unknown as { indexBuildPromise: Promise<void> }).indexBuildPromise;
    expect(engine.hasVectors()).toBe(true);
  }
  const gate = createGate({
    mode: 'enforce',
    engine,
    roles,
    roleOf: () => 'seer',
    backend: built.backend,
    toolNames: new Set(names),
    serverInfo: { name: 'search-test', version: '0.0.0' },
    schemas: new Map(built.toolDefinitions.map((t) => [t.name, t.inputSchema])),
  });
  const client = await connectGate(gate, testPrincipal());
  clients.push(client);
  return client;
}

async function found(client: GateClient, args: Record<string, unknown>): Promise<string[]> {
  const response = (await client.search(args)) as { tools: Array<{ name: string }> };
  return response.tools.map((t) => t.name);
}

// ─── The property ───────────────────────────────────────────────────────────

/** mulberry32: a small seeded generator, so a failure repeats from its seed. */
function generator(seed: number): (below: number) => number {
  let a = seed >>> 0;
  return (below) => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (((t ^ (t >>> 14)) >>> 0) / 4294967296 * below) | 0;
  };
}

// Small whole numbers, so ties, zero vectors and negative cosines all happen.
const randomVector = (next: (n: number) => number): number[] => Array.from({ length: DIM }, () => next(5) - 2);

const randomText = (next: (n: number) => number, max: number): string =>
  Array.from({ length: 1 + next(max) }, () => WORDS[next(WORDS.length)]!).join(' ');

const randomSpec = (next: (n: number) => number, name: string): Spec => ({
  name,
  description: randomText(next, 4),
  vector: randomVector(next),
});

/** Put `hidden` among `visible` at random places; the visible order is kept. */
function interleave(next: (n: number) => number, visible: readonly Spec[], hidden: readonly Spec[]): Spec[] {
  const out = [...visible];
  for (const spec of hidden) out.splice(next(out.length + 1), 0, spec);
  return out;
}

describe('search_tools depends only on the tools the role may see', () => {
  it.each([
    ['ranking by embeddings', true],
    ['ranking by keywords', false],
  ])('%s: hidden tools can be taken away, added or changed without changing an answer', async (_label, semantic) => {
    for (let seed = 1; seed <= 150; seed++) {
      const next = generator(seed);
      // Names share words with the queries, so hidden tools would score.
      const name = (prefix: string, i: number): string => `${prefix}${i}_${WORDS[next(WORDS.length)]!}`;
      const visible = Array.from({ length: 1 + next(5) }, (_, i) => randomSpec(next, name('v', i)));
      const hidden = Array.from({ length: next(6) }, (_, i) => randomSpec(next, name('h', i)));
      const changed = hidden.filter(() => next(2) === 0).map((s) => randomSpec(next, s.name));
      const added = Array.from({ length: next(4) }, (_, i) => randomSpec(next, name('n', i)));
      const searches: Search[] = Array.from({ length: 4 }, (_, i) => ({
        query: `${randomText(next, 3)}${' '.repeat(i)}`,
        queryVector: randomVector(next),
        limit: 1 + next(8),
      }));
      const names = visible.map((s) => s.name);
      const worlds = [visible, interleave(next, visible, hidden), interleave(next, visible, [...changed, ...added])];
      const answers: string[][] = [];
      for (const specs of worlds) {
        const client = await gateOver(specs, names, semantic ? searches : undefined);
        const answer: string[] = [];
        for (const { query, limit } of searches) {
          await client.search({ query, limit });
          answer.push(client.lastResultJson()!);
        }
        answers.push(answer);
        await clients.pop()!.close();
        engines.pop()!.destroy();
      }
      expect(answers[1], `seed ${seed}, hidden tools added`).toEqual(answers[0]);
      expect(answers[2], `seed ${seed}, hidden tools changed`).toEqual(answers[0]);
    }
  });
});

// ─── What is left out, and in what order ────────────────────────────────────

/** Ranking by embeddings for one query, `zzz`, that matches no tool's words. */
async function searchAll(specs: readonly Spec[], visible: readonly string[], queryVector: number[]): Promise<string[]> {
  const client = await gateOver(specs, visible, [{ query: 'zzz', queryVector, limit: 10 }]);
  return found(client, { query: 'zzz', limit: 10 });
}

const spec = (name: string, vector: number[]): Spec => ({ name, description: 'a tool', vector });

describe('a tool is left out only if neither track has a raw score above 0', () => {
  it('a role that sees one tool finds it', async () => {
    const specs = [spec('one', [1, 0, 0]), spec('other', [1, 1, 0])];
    expect(await searchAll(specs, ['one'], [1, 0, 0])).toEqual(['one']);
  });

  it('a role that sees two tools finds both, the lower one too', async () => {
    const specs = [spec('low', [1, 2, 0]), spec('high', [1, 0, 0]), spec('other', [0, 1, 0])];
    expect(await searchAll(specs, ['low', 'high'], [1, 0, 0])).toEqual(['high', 'low']);
  });

  it('two tools with the same scores are both found, in the index order', async () => {
    const specs = [spec('second_name', [1, 0, 0]), spec('first_name', [1, 0, 0])];
    expect(await searchAll(specs, ['first_name', 'second_name'], [1, 0, 0])).toEqual(['second_name', 'first_name']);
  });

  it('a tool with a signal on neither track is left out', async () => {
    const specs = [spec('opposite', [-1, 0, 0]), spec('square', [0, 1, 0]), spec('near', [1, 0, 0])];
    expect(await searchAll(specs, ['opposite', 'square', 'near'], [1, 0, 0])).toEqual(['near']);
  });

  it('a tool with a keyword match and no semantic signal is found', async () => {
    const specs = [spec('zzz_words', [-1, 0, 0]), spec('near', [1, 0, 0])];
    expect((await searchAll(specs, ['zzz_words', 'near'], [1, 0, 0])).sort()).toEqual(['near', 'zzz_words']);
  });

  it('a vector with a value that is not a number gives no semantic signal', async () => {
    const specs = [spec('broken', [Number.NaN, 0, 0]), spec('low', [1, 2, 0]), spec('high', [1, 0, 0])];
    expect(await searchAll(specs, ['broken', 'low', 'high'], [1, 0, 0])).toEqual(['high', 'low']);
  });
});
