/**
 * Phase 21C, SC-1: data labels and session conditions in the rulebook. The public entries refuse them until sessions
 * are switched on; the internal option opens them here.
 */
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server } from '@modelcontextprotocol/server';
import ts from 'typescript';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { createBuildBackend } from '../src/backend.js';
import type { BuildToolDefinition } from '../src/backend.js';
import { startBuild } from '../src/build.js';
import type { CallContext, SessionView } from '../src/contracts.js';
import { createRuleEngine } from '../src/engine/rule-engine.js';
import { createMCPackProxy, createMCPackServer, mcpack } from '../src/index.js';
import type { MCPackConfig } from '../src/index.js';
import type { KeyPurpose, DeploymentKeysConfig } from '../src/keys/provider.js';
import { loadManifest, manifestToolEntry } from '../src/manifest/manifest.js';
import type { NormalisedRulebook, Rulebook } from '../src/rulebook/types.js';
import { normaliseRulebook, policyHash } from '../src/rulebook/validate.js';
import type { RulebookContext } from '../src/rulebook/validate.js';
import { assemble, startAssembled } from '../src/serve.js';
import { createTestMemoryStateStore } from '../src/state/test-only.js';
import type { RoleConfig, ToolDefinition } from '../src/types.js';

const dir = mkdtempSync(join(tmpdir(), 'mcpack-session-rulebook-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

const object = { type: 'object', properties: { n: { type: 'integer', minimum: 0 } } } as const;
const NAMES = ['read_customer', 'send_email', 'delete_account'];
const DEFS: ToolDefinition[] = NAMES.map((name) => ({ name, inputSchema: object }));
const ROLES: RoleConfig = { privacy: { tools: '*' } };

type Rules = Record<string, Record<string, unknown>>;
const rulebookOf = (tools: Rules): Record<string, unknown> => ({
  version: 1,
  planApproverRole: 'privacy',
  planCaps: {},
  tools,
});

const HOLD = (when: unknown[]) => ({ needsPlan: false, effect: 'e', hold: { approverRole: 'privacy', when } });
const REACHED = { id: 'after_pii', session: 'reached', dataClass: 'pii' };
const UNSCREENED = { id: 'after_bad_answer', session: 'unscreened' };
const LABELLED = { needsPlan: false, dataClasses: ['pii'] };

function load(tools: Rules, over: Partial<RulebookContext> = {}): NormalisedRulebook {
  const used = Object.keys(tools).map((name) => ({ name, inputSchema: object }));
  return normaliseRulebook(rulebookOf(tools), {
    tools: used,
    roles: ROLES,
    mode: 'watch',
    keys: true,
    sessions: true,
    responseHook: true,
    warn: () => {},
    ...over,
  });
}

function refusal(tools: Rules, over: Partial<RulebookContext> = {}): string {
  try {
    load(tools, over);
  } catch (error: unknown) {
    return (error as Error).message;
  }
  return '';
}

const at = (tool: string) => `MCPack: config.rulebook.tools["${tool}"]`;
const BAD_LIST = 'must be 1 to 8 different labels, each 1 to 64 characters of a-z, 0-9, "_", "." and "-", starting with a letter or a digit';
const labels = (n: number, from = 0) => Array.from({ length: n }, (_, i) => `c${from + i}`);

describe('SC-1: the startup refusals', () => {
  it.each([
    ['not a list', 'pii'],
    ['empty', []],
    ['nine labels', labels(9)],
    ['a repeat', ['pii', 'pii']],
    ['65 characters', ['a'.repeat(65)]],
    ['an empty label', ['']],
    ['all capitals', ['PII']],
    ['a leading capital', ['Pii']],
    ['a leading dot', ['.pii']],
    ['a leading underscore', ['__proto__']],
    ['a trailing newline', ['pii\n']],
    ['a number', [1]],
    ['a hole', new Array(2)],
  ])('refuses %s', (_name, dataClasses) => {
    expect(refusal({ read_customer: { needsPlan: false, dataClasses } })).toBe(`${at('read_customer')}.dataClasses ${BAD_LIST}`);
  });

  it('accepts 8 labels of 64 characters, each character class, and sorts them', () => {
    const eight = ['z', '9', 'a_b.c-d', 'a'.repeat(64), 'd', 'e', 'f', 'g'];
    expect(load({ read_customer: { needsPlan: false, dataClasses: eight } }).tools.read_customer!.dataClasses).toEqual([...eight].sort());
  });

  it('accepts 32 classes in all, counting each once, and refuses 33', () => {
    const tools = (last: number): Rules => ({
      read_customer: { needsPlan: false, dataClasses: labels(8) },
      send_email: { needsPlan: false, dataClasses: labels(8, 8) },
      delete_account: { needsPlan: false, dataClasses: labels(8, 16) },
      a: { needsPlan: false, dataClasses: labels(8, 24) },
      b: { needsPlan: false, dataClasses: ['c0', `c${last}`] },
    });
    expect(refusal(tools(31))).toBe('');
    expect(refusal(tools(32))).toBe('MCPack: the rulebook names 33 data classes; at most 32 are allowed');
  });

  it('refuses another kind of condition', () => {
    for (const session of ['reach', '', 1, undefined, null]) {
      expect(refusal({ send_email: HOLD([{ id: 'x', session }]) })).toBe(
        `${at('send_email')}.hold.when[0].session must be "reached" or "unscreened"`,
      );
    }
  });

  it.each([
    ['reached without dataClass', { id: 'x', session: 'reached' }, 'id, session and dataClass'],
    ['reached without id', { session: 'reached', dataClass: 'pii' }, 'id, session and dataClass'],
    ['reached with arg', { ...REACHED, arg: '/n' }, 'id, session and dataClass'],
    ['reached with op', { ...REACHED, op: 'exists' }, 'id, session and dataClass'],
    ['reached with arg in place of dataClass', { id: 'x', session: 'reached', arg: '/n' }, 'id, session and dataClass'],
    ['unscreened with another key in place of id', { session: 'unscreened', name: 'x' }, 'id and session'],
    ['unscreened with dataClass', { ...UNSCREENED, dataClass: 'pii' }, 'id and session'],
    ['unscreened without id', { session: 'unscreened' }, 'id and session'],
    ['unscreened with an unknown key', { ...UNSCREENED, extra: 1 }, 'id and session'],
  ])('refuses %s', (_name, condition, keys) => {
    expect(refusal({ read_customer: LABELLED, delete_account: { needsPlan: false, denyIf: [condition] } })).toBe(
      `${at('delete_account')}.denyIf[0] must have exactly the keys ${keys}`,
    );
  });

  it('refuses a label no tool lists, in either list, and finds one a later tool lists', () => {
    const wrong = { ...REACHED, dataClass: 'pi' };
    const tail = '.dataClass is "pi", which no tool\'s dataClasses lists';
    expect(refusal({ read_customer: LABELLED, send_email: HOLD([wrong]) })).toBe(`${at('send_email')}.hold.when[0]${tail}`);
    expect(refusal({ read_customer: LABELLED, delete_account: { needsPlan: false, denyIf: [UNSCREENED, wrong] } })).toBe(
      `${at('delete_account')}.denyIf[1]${tail}`,
    );
    expect(refusal({ send_email: HOLD([REACHED]), read_customer: LABELLED })).toBe('');
  });

  it('keeps the old checks: the id, the limit of 16, and one id per tool', () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `u${i}`, session: 'unscreened' }));
    expect(refusal({ delete_account: { needsPlan: false, denyIf: many(16) } })).toBe('');
    expect(refusal({ delete_account: { needsPlan: false, denyIf: many(17) } })).toContain('has 17 conditions; at most 16 are allowed.');
    expect(refusal({ delete_account: { needsPlan: false, denyIf: [{ id: 'session.x', session: 'unscreened' }] } })).toContain(
      'reserved prefix',
    );
    expect(
      refusal({ send_email: { ...HOLD([UNSCREENED]), denyIf: [{ ...UNSCREENED }] } }),
    ).toContain('uses the condition ID "after_bad_answer" more than once');
  });

  it('a session condition in when is enough for a hold, and a hold still needs an effect', () => {
    expect(refusal({ send_email: HOLD([UNSCREENED]) })).toBe('');
    expect(refusal({ send_email: { needsPlan: false, hold: { approverRole: 'privacy', when: [UNSCREENED] } } })).toContain(
      'has a hold but no effect',
    );
  });

  it('warns that unscreened cannot fire for new answers without the hook, and only then', () => {
    const tools: Rules = { delete_account: { needsPlan: false, denyIf: [UNSCREENED] } };
    const warned = (responseHook: boolean): string[] => {
      const warnings: string[] = [];
      load(tools, { responseHook, warn: (m) => warnings.push(m) });
      return warnings;
    };
    expect(warned(false)).toEqual([
      `MCPack: warning: config.rulebook.tools["delete_account"].denyIf[0] can't fire for new answers: the risk engine has no evaluateResponse.`,
    ]);
    expect(warned(true)).toEqual([]);
  });

  it('without the option, both new keys are unknown keys', () => {
    expect(refusal({ read_customer: LABELLED }, { sessions: false })).toContain('has the unknown key "dataClasses"; it accepts');
    expect(refusal({ send_email: HOLD([UNSCREENED]) }, { sessions: false })).toContain(
      'hold.when[0] has the unknown key "session"; it accepts "id", "arg", "of", "op", "value", "canonicalise".',
    );
  });

  it('the order of the labels does not change the policy hash, and a label does', () => {
    const hash = (dataClasses?: string[]) =>
      policyHash(load({ read_customer: { needsPlan: false, ...(dataClasses ? { dataClasses } : {}) } }));
    expect(hash(['a', 'b'])).toBe(hash(['b', 'a']));
    expect(hash(['a'])).not.toBe(hash());
    expect(load({ read_customer: { needsPlan: false } }).tools.read_customer).not.toHaveProperty('dataClasses');
  });
});

const view = (over: Partial<SessionView> = {}): SessionView => ({
  startedAt: 0,
  scores: {},
  scoresFull: false,
  tools: [],
  toolsFull: false,
  dataClasses: [],
  dataClassesFull: false,
  unscreened: [],
  ...over,
});

describe('the rule engine reads ctx.session', () => {
  const engine = createRuleEngine(
    load({
      read_customer: LABELLED,
      send_email: HOLD([REACHED, { id: 'bad', session: 'unscreened' }]),
      delete_account: { needsPlan: false, denyIf: [REACHED, UNSCREENED] },
    }),
  );
  const run = (tool: string, session: SessionView | undefined) =>
    engine.evaluateCall({
      decisionId: 'd',
      policyHash: 'sha384:0',
      tool: { name: tool, sensitive: false, needsPlan: false },
      args: {},
      ...(session === undefined ? {} : { session }),
    } as unknown as CallContext);
  const marked = view({ unscreened: [{ reason: 'response_error', until: 1 }] });
  const fired = (tool: string, session: SessionView | undefined) => {
    const d = run(tool, session);
    return [d.outcome, d.rulesFired.map((hit) => `${hit.id}:${hit.severity}`)];
  };

  it.each([
    ['send_email', 'hold', 'high', 'bad'],
    ['delete_account', 'deny', 'critical', 'after_bad_answer'],
  ])('%s: reached by the class, by a full set; unscreened by a mark', (tool, outcome, severity, bad) => {
    expect(fired(tool, view())).toEqual(['allow', []]);
    expect(fired(tool, view({ dataClasses: ['other'], scoresFull: true, toolsFull: true }))).toEqual(['allow', []]);
    expect(fired(tool, view({ dataClasses: ['pii'] }))).toEqual([outcome, [`after_pii:${severity}`]]);
    expect(fired(tool, view({ dataClassesFull: true }))).toEqual([outcome, [`after_pii:${severity}`]]);
    expect(fired(tool, marked)).toEqual([outcome, [`${bad}:${severity}`]]);
  });

  it('a context without a session holds every session condition', () => {
    expect(fired('send_email', undefined)).toEqual(['hold', ['after_pii:high', 'bad:high']]);
    expect(fired('delete_account', undefined)).toEqual(['deny', ['after_pii:critical', 'after_bad_answer:critical']]);
  });

  it("a tool's own label is not in the session it is judged with", () => {
    expect(fired('read_customer', view())).toEqual(['allow', []]);
  });
});

// ─── The entries ────────────────────────────────────────────────────────────────

const bytes = (label: string): Uint8Array => Uint8Array.from(createHash('sha256').update(label).digest());
function keyConfig(): DeploymentKeysConfig {
  const ring = (purpose: KeyPurpose) => ({ active: { id: `${purpose}-1`, key: bytes(purpose) }, retired: [] });
  return { request: ring('request'), requestState: ring('requestState'), content: ring('content'), webhook: ring('webhook'), principal: ring('principal') };
}

let files = 0;
function sealed(rulebook: Record<string, unknown>): Pick<MCPackConfig, 'manifest' | 'journal' | 'keys' | 'roles' | 'defaultRole'> {
  files += 1;
  const file = join(dir, `manifest-${files}.json`);
  writeFileSync(
    file,
    JSON.stringify({ mcpackManifest: 1, deployment: { id: 'sc1', generation: 1 }, rulebook, tools: [] }),
    { mode: 0o600 },
  );
  return {
    manifest: { file, hash: loadManifest(file).hash },
    journal: { dir: join(dir, `journal-${files}`) },
    keys: keyConfig(),
    roles: ROLES,
    defaultRole: 'privacy',
  };
}

const echo: BuildToolDefinition = { name: 'echo', description: 'echo', inputSchema: object, handler: () => 'ok' };
function wrapped(): Server {
  const server = new Server({ name: 'sc1', version: '1.0.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler('tools/list', () => ({ tools: [{ name: 'echo', inputSchema: object }] }) as never);
  server.setRequestHandler('tools/call', () => ({ content: [] }) as never);
  return server;
}
const upstream = {
  id: 'sc1',
  transport: 'stdio' as const,
  command: process.execPath,
  args: [fileURLToPath(new URL('./support/proxy-upstream.mjs', import.meta.url))],
};

const ENTRIES = [
  ['createMCPackServer', (c: object) => createMCPackServer({ name: 'sc1', version: '1.0.0', tools: [echo], ...c })],
  ['mcpack', (c: object) => mcpack(wrapped(), c)],
  ['createMCPackProxy', (c: object) => createMCPackProxy({ upstreams: [upstream], ...c })],
] as const;

describe('SC-1: every public entry refuses the new keys, as unknown keys', () => {
  it.each(ENTRIES)('%s', { timeout: 30_000 }, async (_name, start) => {
    for (const [rule, key] of [
      [LABELLED, 'dataClasses'],
      [HOLD([UNSCREENED]), 'session'],
    ] as const) {
      await expect(start(sealed(rulebookOf({ echo: rule })))).rejects.toThrow(`has the unknown key "${key}"; it accepts`);
    }
  });

  const refused = 'has the unknown key "dataClasses"; it accepts';

  it.each(ENTRIES)('%s: an inherited sessionRulebook opens nothing', { timeout: 30_000 }, async (_name, start) => {
    const config = sealed(rulebookOf({ echo: LABELLED }));
    Object.defineProperty(Object.prototype, 'sessionRulebook', { value: true, configurable: true });
    try {
      await expect(
        start(config).then((server) => {
          cleanups.push(() => server.handle.destroy());
        }),
      ).rejects.toThrow(refused);
    } finally {
      delete (Object.prototype as { sessionRulebook?: unknown }).sessionRulebook;
    }
  });

  const local = { name: 'sc1', version: '1.0.0', tools: [echo], roles: ROLES, defaultRole: 'privacy' };

  it('the internal option set to false opens nothing', async () => {
    const rulebook = rulebookOf({ echo: LABELLED }) as unknown as Rulebook;
    await expect(
      startBuild({ ...local, keys: keyConfig(), rulebook }, { store: createTestMemoryStateStore(), sessionRulebook: false }),
    ).rejects.toThrow(refused);
  });

  it.each([[false], [true]])('with the option %j, the hook is read exactly once at startup', async (sessionRulebook) => {
    let reads = 0;
    const riskEngine = {
      name: 'e',
      version: '1',
      evaluateCall: () => {
        throw new Error('not called');
      },
      get evaluateResponse() {
        reads += 1;
        return () => ({ scores: {}, rulesFired: [] });
      },
    };
    const rulebook = rulebookOf({ echo: { needsPlan: false } }) as unknown as Rulebook;
    const server = await startBuild(
      { ...local, keys: keyConfig(), rulebook, riskEngine },
      { store: createTestMemoryStateStore(), sessionRulebook },
    );
    cleanups.push(() => server.handle.destroy());
    expect(reads).toBe(1);
  });

  it.each(['name', 'version', 'evaluateCall', 'evaluatePlan', 'evaluateResponse'])(
    "a getter of the risk engine's %s that throws stops startup, without the engine's text",
    async (member) => {
      const riskEngine = { name: 'e', version: '1', evaluateCall: () => undefined as never };
      Object.defineProperty(riskEngine, member, {
        get: () => {
          throw new Error('secret engine text');
        },
      });
      const rulebook = rulebookOf({ echo: { needsPlan: false } }) as unknown as Rulebook;
      await expect(
        startBuild({ ...local, keys: keyConfig(), rulebook, riskEngine }, { store: createTestMemoryStateStore() }),
      ).rejects.toThrow(new Error(`MCPack: config.riskEngine.${member} could not be read.`));
    },
  );

  it('the internal option opens it, and tells the validator whether the engine has the hook', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const config = { name: 'sc1', version: '1.0.0', tools: [echo], roles: ROLES, defaultRole: 'privacy', keys: keyConfig() };
    const rulebook = rulebookOf({ echo: { ...LABELLED, denyIf: [UNSCREENED] } }) as unknown as Rulebook;
    const engine = (hook: boolean) => ({
      name: 'e',
      version: '1',
      evaluateCall: () => {
        throw new Error('not called');
      },
      ...(hook ? { evaluateResponse: () => ({ scores: {}, rulesFired: [] }) } : {}),
    });
    const start = async (hook: boolean) => {
      const server = await startBuild(
        { ...config, rulebook, riskEngine: engine(hook) },
        { store: createTestMemoryStateStore(), sessionRulebook: true },
      );
      cleanups.push(() => server.handle.destroy());
      return warn.mock.calls.filter(([line]) => String(line).includes("can't fire")).length;
    };
    expect(await start(true)).toBe(0);
    expect(await start(false)).toBe(1);
  });
});

// ─── A deployment that uses none of it ──────────────────────────────────────────

describe('SC-1: without labels or session conditions, the hash and the fingerprint are those of main', () => {
  const tools: BuildToolDefinition[] = [
    { name: 'list_invoices', description: 'List invoices', inputSchema: { type: 'object', properties: {} }, handler: () => 'ok' },
    {
      name: 'refund_payment',
      description: 'Refund a payment',
      inputSchema: {
        type: 'object',
        properties: { invoice_id: { type: 'string', maxLength: 64 }, amount: { type: 'integer', minimum: 0 } },
        required: ['invoice_id', 'amount'],
      },
      handler: () => 'ok',
    },
  ];
  const roles = { agent: { tools: '*' as const }, 'finance-lead': { tools: '*' as const }, auditor: { tools: ['list_invoices'] } };
  const rulebook: Rulebook = {
    version: 1,
    planApproverRole: 'finance-lead',
    planCaps: { agent: { tools: { refund_payment: { calls: 2, measure: 100_000 } }, maxExpiresInSeconds: 600 } },
    tools: {
      list_invoices: { needsPlan: false },
      refund_payment: {
        needsPlan: true,
        effect: 'refund',
        measure: { arg: '/amount', unit: 'USD cents' },
        hold: { approvalThreshold: 50_000, approverRole: 'finance-lead', when: [{ id: 'big', arg: '/amount', op: 'gt', value: 9 }] },
        denyIf: [{ id: 'huge', arg: '/amount', op: 'gt', value: 1_000_000 }],
      },
    },
  };

  it.each([false, true])('with the internal option %s', async (sessionRulebook) => {
    const file = join(dir, `pinned-${sessionRulebook}.json`);
    writeFileSync(
      file,
      JSON.stringify({
        mcpackManifest: 1,
        deployment: { id: 'payments-prod', generation: 7 },
        rulebook,
        tools: tools.map((tool) => manifestToolEntry(tool, 'local')),
      }),
      { mode: 0o600 },
    );
    const assembled = assemble(
      { roles, defaultRole: 'agent', keys: keyConfig(), manifest: { file, hash: loadManifest(file).hash } },
      {
        ...createBuildBackend(tools),
        serverInfo: { name: 'payments', version: '1.0.0' },
        store: createTestMemoryStateStore(),
        sessionRulebook,
      },
    );
    cleanups.push(() => assembled.handle.destroy());
    const started = await startAssembled(assembled);
    expect({ policyHash: started.policyHash, fingerprint: started.fingerprint }).toEqual({
      policyHash: 'sha384:2220a60e0a810f3676a8187e9f7eb8127a022f945d25d7b9bb72d3b3cb0d688ea7ed786dc72069c71353e36e04cc6222',
      fingerprint: 'sha384:ac15349c75533f152fa220e5e84de0172126f50387297df95db486bf3d1dcb9071a010916506b09b69977f04f64ef452',
    });
  });
});

// ─── The docs' examples ─────────────────────────────────────────────────────────

const root = new URL('../', import.meta.url);
/** Keys that only a tool rule has, among the objects of an example's `tools`. */
const RULE_KEYS = ['needsPlan', 'hold', 'denyIf', 'deadLetter', 'meta', 'dataClasses', 'sideEffects'];

function literal(node: ts.Expression): unknown {
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isNumericLiteral(node)) return Number(node.text.replaceAll('_', ''));
  if (node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword) return node.kind === ts.SyntaxKind.TrueKeyword;
  if (node.kind === ts.SyntaxKind.NullKeyword) return null;
  if (ts.isArrayLiteralExpression(node)) return node.elements.map(literal);
  if (ts.isObjectLiteralExpression(node)) {
    return Object.fromEntries(
      node.properties.map((p) => {
        if (!ts.isPropertyAssignment(p)) throw new Error(`not a literal: ${p.getText()}`);
        return [(p.name as ts.Identifier | ts.StringLiteral).text, literal(p.initializer)];
      }),
    );
  }
  throw new Error(`not a literal: ${node.getText()}`);
}

interface Example {
  readonly page: string;
  readonly rulebook?: Record<string, unknown>;
  readonly rules: Rules;
}

/** Every rulebook, or set of tool rules, that a fenced block of README.md or docs/*.md shows. */
function examples(): Example[] {
  const pages = ['README.md', ...readdirSync(new URL('docs/', root)).filter((f) => f.endsWith('.md')).map((f) => `docs/${f}`)];
  const found: Example[] = [];
  for (const page of pages) {
    const text = readFileSync(new URL(page, root), 'utf8');
    for (const [, block] of text.matchAll(/^```(?:ts|typescript|js|javascript|json)\n([\s\S]*?)^```/gm)) {
      if (!/needsPlan|dataClass|denyIf|deadLetter/.test(block!)) continue;
      const parse = (source: string) => ts.createSourceFile('x.ts', source, ts.ScriptTarget.Latest, true);
      const errors = (file: ts.SourceFile) => (file as unknown as { parseDiagnostics: unknown[] }).parseDiagnostics.length;
      let file = parse(block!);
      if (errors(file) > 0) file = parse(`(${block})`);
      if (errors(file) > 0) file = parse(`({${block}})`);
      expect(errors(file), `${page}: an example that doesn't parse:\n${block}`).toBe(0);
      let rulebook: Record<string, unknown> | undefined;
      const rules: Rules = {};
      const visit = (node: ts.Node): void => {
        if (ts.isPropertyAssignment(node) && ts.isObjectLiteralExpression(node.initializer)) {
          const names = node.initializer.properties.map((p) => (p.name as ts.Identifier | undefined)?.text ?? '');
          if (names.includes('version') && names.includes('tools')) rulebook = literal(node.initializer) as Record<string, unknown>;
          else if (RULE_KEYS.some((k) => names.includes(k))) {
            rules[(node.name as ts.Identifier).text] = literal(node.initializer) as Record<string, unknown>;
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(file);
      if (rulebook !== undefined) found.push({ page, rulebook, rules: rulebook.tools as Rules });
      else if (Object.keys(rules).length > 0) found.push({ page, rules });
    }
  }
  return found;
}

/** A tool definition with a schema that has every argument the rule reads. */
function definition(name: string, rule: Record<string, unknown>): ToolDefinition {
  const properties: Record<string, unknown> = {};
  const put = (arg: unknown, schema: unknown) => {
    properties[String(arg).replace(/^\//, '')] = schema;
  };
  const target = rule.target as { arg: unknown; each?: boolean } | undefined;
  for (const arg of target === undefined ? [] : [target.arg].flat()) put(arg, { type: 'string', maxLength: 64 });
  const measure = rule.measure as { arg: unknown; of?: string } | undefined;
  if (measure !== undefined) {
    put(measure.arg, measure.of === 'length' ? { type: 'array', items: { type: 'string' } } : { type: 'integer', minimum: 0 });
  }
  const conditions = [(rule.hold as { when?: unknown[] } | undefined)?.when, rule.denyIf].flat() as Array<Record<string, unknown> | undefined>;
  for (const c of conditions) {
    if (c?.arg === undefined || String(c.arg).replace(/^\//, '') in properties) continue;
    put(c.arg, { type: typeof [c.value ?? ''].flat()[0] });
  }
  return { name, inputSchema: { type: 'object', properties: properties as never } };
}

function validate(example: Example): void {
  const rules = Object.fromEntries(Object.entries(example.rules).map(([n, r]) => [n, { needsPlan: false, ...r }]));
  const rulebook = example.rulebook ?? rulebookOf(rules);
  const roleNames = new Set<string>();
  JSON.stringify(rulebook, (k, v: unknown) => {
    if (/^(approverRole|planApproverRole|role|overrideRole|alsoApprovedBy|forbiddenFor)$/.test(k)) {
      for (const role of [v].flat()) roleNames.add(role as string);
    }
    return v;
  });
  normaliseRulebook(rulebook, {
    tools: Object.entries(rules).map(([n, r]) => definition(n, r)),
    roles: Object.fromEntries([...roleNames].map((role) => [role, { tools: '*' }])),
    mode: 'enforce',
    keys: true,
    sessions: true,
    responseHook: true,
    warn: () => {},
  });
}

describe('SC-1: every rulebook example in the docs passes the validator', () => {
  const found = examples();

  it('finds them', () => {
    expect([...new Set(found.map((e) => e.page))].sort()).toEqual([
      'README.md',
      'docs/approvals.md',
      'docs/contracts.md',
      'docs/docs.md',
      'docs/manifest.md',
      'docs/watch-mode.md',
    ]);
  });

  it.each(found.map((e, i) => [`${e.page} #${i}`, e] as const))('%s', (_name, example) => {
    expect(() => validate(example)).not.toThrow();
  });
});
