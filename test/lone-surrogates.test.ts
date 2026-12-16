/**
 * Lone (unpaired) UTF-16 surrogates (19-FIX-surrogates; 19-04 decision 5).
 *
 * RFC 8785 §3.2.2.2 says a lone surrogate MUST stop the serialiser, and the
 * journal's form, `canonicalise` with `{ undefinedMembers: 'omit' }`, refuses
 * one. So a request can't be allowed to carry one in: under the `raw`
 * profile, or inside a fact, it would make an evidence record the journal
 * can't write, and every call's record is written before the call runs
 * (board Q2 (a)).
 *
 * - The raw scan refuses a message with an unpaired `\u` escape, high or low, in
 *   any string, keys included; both edges answer the fixed `-32600` and write a
 *   tool-less `denied` record (19-05), which the journal can encode.
 * - A valid pair (an emoji) passes end to end, escaped or as UTF-8.
 * - `canonicalise` refuses a lone surrogate, so a rulebook or manifest with one
 *   is refused at startup, by the field that holds it (D-20-16).
 * - Cross-check: on accepted inputs, `canonicalise` and the journal's form
 *   (`{ undefinedMembers: 'omit' }`) agree byte for byte, and both refuse the
 *   same lone surrogates. Since Phase 20 they are one function (D-20-16), and
 *   the cross-check stays.
 *
 * Every surrogate here is written as a `\u` escape, never as a raw character.
 */
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { createOidcVerifier } from '../packages/mcpack-oidc/src/index.js';
import { createBuildBackend } from '../src/backend.js';
import type { BuildToolDefinition } from '../src/backend.js';
import { canonicalise } from '../src/canonical.js';
import type { StaticPrincipalConfig } from '../src/identity/config.js';
import { loadManifest, manifestToolEntry } from '../src/manifest/manifest.js';
import type { Rulebook } from '../src/rulebook/types.js';
import { servingSurface, startAssembled } from '../src/serve.js';
import { assembleEnforcing } from './support/enforce.js';
import type { CallerEvidenceRecord } from '../src/state/store.js';
import { createTestMemoryStateStore } from '../src/state/test-only.js';
import { scanRawJson } from '../src/transport/raw-scan.js';
import type { MCPackConfig } from '../src/types.js';
import { AUDIENCE_APPROVER, AUDIENCE_MCP, startIssuerServer } from './support/identity-kit.js';
import { scanRefusal } from './support/ingress-answers.js';
import { createStdioPair, LineClientTransport } from './support/line-transport.js';

const cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

const dir = mkdtempSync(join(tmpdir(), 'mcpack-surrogates-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** Every case is a request with id 7: its refusal echoes it (draft §6.1 and §6.2). */
const LONE_REFUSAL = scanRefusal('lone_surrogate', '7');
const LONE_REFUSED = 'MCPack: canonical JSON (RFC 8785) refuses a string with a lone (unpaired) UTF-16 surrogate.';

/** The UTF-8 bytes of JSON text written in this file (escapes stay escapes). */
const bytes = (text: string): Uint8Array => Buffer.from(text, 'utf8');

/** JSON text with every non-ASCII UTF-16 code unit as a `\u` escape, so a pair goes on the wire as two escapes. */
const asciiJson = (value: unknown): string =>
  JSON.stringify(value).replace(/[\u0080-\uffff]/g, (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`);

/** A tools/call line whose `arguments` JSON text is given as is. */
const callText = (args: string, id = 7): string => `{"jsonrpc":"2.0","id":${id},"method":"tools/call","params":{"name":"echo","arguments":${args}}}`;

// The escape text of each case, as the wire carries it (a backslash, `u`, four hex digits).
const HIGH = '\\ud800';
const LOW = '\\udc00';

/** Requests the scan must refuse: each has one unpaired surrogate escape somewhere. */
const LONE_CASES: ReadonlyArray<readonly [string, string]> = [
  ['a lone high surrogate', callText(`{"text":"a${HIGH}b"}`)],
  ['a lone low surrogate', callText(`{"text":"a${LOW}b"}`)],
  ['a reversed pair (low, then high)', callText(`{"text":"${LOW}${HIGH}"}`)],
  ['a high surrogate ending the string', callText(`{"text":"x${HIGH}"}`)],
  ['a high surrogate before another high one', callText(`{"text":"${HIGH}\\ud801\\udc01"}`)],
  ['a high surrogate before a non-surrogate escape', callText(`{"text":"${HIGH}\\u0041"}`)],
  ['a high surrogate before an escaped backslash and udc00', callText(`{"text":"${HIGH}\\\\udc00"}`)],
  ['a high surrogate before a raw (UTF-8) low half that is not one', callText(`{"text":"${HIGH}\u00e9"}`)],
  ['upper-case hex', callText('{"text":"\\uDBFF"}')],
  ['a lone surrogate in a key', callText(`{"te${HIGH}xt":"v"}`)],
  ['a lone surrogate in a nested key', callText(`{"text":"v","meta":{"a":[{"${LOW}":1}]}}`)],
  ['a lone surrogate in the tool name', `{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"echo${LOW}","arguments":{}}}`],
  ['a lone surrogate in the method', `{"jsonrpc":"2.0","id":7,"method":"tools/call${HIGH}","params":{}}`],
];

/** Requests the scan must let through: pairs, escaped or not, and text that only looks like an escape. */
const PAIRED_CASES: ReadonlyArray<readonly [string, string]> = [
  ['an escaped pair (an emoji)', callText('{"text":"\\ud83d\\ude00"}')],
  ['an escaped pair in upper case, then mixed', callText('{"text":"\\uD83D\\uDE00\\uDBFF\\udfff"}')],
  ['the emoji as UTF-8', callText('{"text":"\ud83d\ude00"}')],
  ['an escaped pair in a key', callText('{"\\ud83d\\ude00":"v"}')],
  ['an escaped backslash before ud800 (no escape at all)', callText('{"text":"\\\\ud800"}')],
  ['escapes next to surrogates: U+D7FF and U+E000', callText('{"text":"\\ud7ff\\ue000\\uffff"}')],
  ['a non-surrogate escape before a pair', callText('{"text":"\\u0041\\ud800\\udc00"}')],
];

// ─── The raw scan ──────────────────────────────────────────────────────────────

describe('lone surrogates: the raw scan', () => {
  it.each(LONE_CASES)('refuses %s', (_label, text) => {
    // Each case is valid JSON that decodes to a lone surrogate: the parse alone would accept it.
    expect(() => JSON.parse(text) as unknown).not.toThrow();
    expect(scanRawJson(bytes(text))).toEqual({ ok: false, reason: 'lone_surrogate' });
  });

  it.each(PAIRED_CASES)('lets through %s', (_label, text) => {
    expect(scanRawJson(bytes(text))).toEqual({ ok: true });
    // And what it lets through, the journal can encode.
    expect(() => canonicalise(JSON.parse(text), { undefinedMembers: 'omit' })).not.toThrow();
  });

  it('a bad escape or a cut string after a surrogate is the parser\'s to refuse; a high one before anything but \\u is lone', () => {
    const cases: ReadonlyArray<readonly [string, boolean]> = [
      ['{"t":"\\ud8"}', true], // not four hex digits: no surrogate at all
      ['{"t":"\\ud8', true], // the message ends inside the four hex digits
      ['{"t":"\\ud800\\u"}', true], // a bad escape follows
      ['{"t":"\\ud800\\udcz0"}', true],
      ['{"t":"\\ud800', true], // the string ends with the message
      ['{"t":"\\udc00', true],
      ['{"t":"\\ud800\\', false], // a backslash that isn't \u: the high surrogate is lone whatever follows
    ];
    for (const [text, passes] of cases) {
      expect(() => JSON.parse(text) as unknown).toThrow();
      expect(scanRawJson(bytes(text))).toEqual(passes ? { ok: true } : { ok: false, reason: 'lone_surrogate' });
    }
  });

  it('refuses exactly the well-formed messages that decode to a lone surrogate (property test, 5,000 messages)', () => {
    // String pieces as JSON text: pairs escaped (both cases) and as UTF-8, lone halves, escapes around them.
    const pieces = [
      'a', '\\\\', '\\"', '\\n', '\\/', '\\u0041', '\\u00e9', '\\ud7ff', '\\ue000', '\\uffff', '\u00e9', EMOJI,
      '\\ud83d\\ude00', '\\uD83D\\uDE00', '\\udbff\\udfff', '\\\\ud800', '\\\\\\ud83d\\ude00',
      '\\ud800', '\\udbff', '\\udc00', '\\uDFFF', '\\ud800\\u0041', '\\ud800\\ud800', '\\udc00\\ud800',
    ];
    const next = rng(19_0409);
    const piece = (): string => {
      let out = '';
      for (let n = Math.floor(next() * 4); n > 0; n--) out += pieces[Math.floor(next() * pieces.length)]!;
      return out;
    };
    const value = (depth: number): string => {
      const pick = Math.floor(next() * (depth > 2 ? 2 : 4));
      if (pick === 0) return `"${piece()}"`;
      if (pick === 1) return String(Math.floor(next() * 100));
      if (pick === 2) return `[${Array.from({ length: Math.floor(next() * 3) }, () => value(depth + 1)).join(',')}]`;
      return object(depth + 1);
    };
    // Keys start with their index, so no two decode alike and the scan has nothing else to refuse.
    const object = (depth: number): string =>
      `{${Array.from({ length: Math.floor(next() * 4) }, (_, k) => `"k${k}${piece()}":${value(depth)}`).join(',')}}`;
    const lone = (v: unknown): boolean =>
      typeof v === 'string' ? /\p{Cs}/u.test(v) : typeof v === 'object' && v !== null && Object.entries(v).some(([k, item]) => lone(k) || lone(item));
    let refused = 0;
    for (let n = 0; n < 5_000; n++) {
      const text = callText(object(0));
      const holds = lone(JSON.parse(text));
      expect(scanRawJson(bytes(text)), text).toEqual(holds ? { ok: false, reason: 'lone_surrogate' } : { ok: true });
      if (holds) refused += 1;
    }
    // Both answers were well covered.
    expect(refused).toBeGreaterThan(1_000);
    expect(refused).toBeLessThan(4_000);
  });

  it('the other refusals keep their reasons', () => {
    expect(scanRawJson(bytes('{"a":1,"a":2}'))).toEqual({ ok: false, reason: 'duplicate_key' });
    expect(scanRawJson(bytes('{"__proto__":1}'))).toEqual({ ok: false, reason: 'forbidden_key' });
  });
});

// ─── The edges: stdio and HTTP ─────────────────────────────────────────────────

const CALLER: StaticPrincipalConfig = { issuer: 'static', subject: 'stdio', tenant: 'local', userKey: '["static","stdio"]', role: 'agent' };

/** Echoes its text, so a test sees exactly what the handler received. */
const TOOLS: BuildToolDefinition[] = [
  {
    name: 'echo',
    inputSchema: { type: 'object', properties: { text: { type: 'string' }, meta: { type: 'object' } } },
    handler: (args) => String((args as { text?: unknown }).text),
  },
];

let manifests = 0;
/** A sealed manifest for {@link TOOLS} with the `raw` evidence profile, so records carry the arguments. */
function rawManifest(): MCPackConfig['manifest'] {
  manifests += 1;
  const file = join(dir, `manifest-${manifests}.json`);
  const doc = {
    mcpackManifest: 1,
    deployment: { id: 'surrogates', generation: 1 },
    evidence: { profile: 'raw' },
    hooks: { roleMapping: '1' },
    rulebook: null,
    tools: TOOLS.map((tool) => manifestToolEntry(tool, 'local')),
  };
  writeFileSync(file, JSON.stringify(doc, null, 2));
  return { file, hash: loadManifest(file).hash };
}

/** A build-mode server with a static stdio caller and an OIDC issuer for HTTP, its evidence readable. */
async function served() {
  const issuers = await startIssuerServer();
  cleanups.push(() => issuers.close());
  const issuer = issuers.addIssuer('e');
  const verifier = await createOidcVerifier({ issuers: [{ issuer: issuer.issuer, audiences: [AUDIENCE_MCP, AUDIENCE_APPROVER] }], allowInsecureLocalhost: true });
  const store = createTestMemoryStateStore();
  const config: MCPackConfig = {
    roles: { agent: { tools: ['echo'] }, finance: { tools: ['echo'] } },
    keys: {
      request: { active: { id: 'req-1', key: randomBytes(32) } },
      requestState: { active: { id: 'rs-1', key: randomBytes(32) } },
      content: { active: { id: 'ct-1', key: randomBytes(32) } },
      webhook: { active: { id: 'wh-1', key: randomBytes(32) } },
      principal: { active: { id: 'pr-1', key: randomBytes(32) } },
    },
    identity: {
      static: CALLER,
      issuers: [{ issuer: issuer.issuer, namespace: 'local', tenant: 'single', person: { claim: 'oid' } }],
      resources: { mcp: AUDIENCE_MCP, approver: AUDIENCE_APPROVER },
      verifier,
    },
    roleMapping: () => 'finance',
    manifest: rawManifest(),
  };
  const assembled = await startAssembled(assembleEnforcing(config, { ...createBuildBackend(TOOLS), serverInfo: { name: 'surrogates', version: '1.0.0' }, store }));
  const surface = servingSurface(assembled);
  cleanups.push(() => surface.handle.destroy());
  return {
    assembled,
    surface,
    token: () => issuer.mint({ sub: 'alice', oid: 'alice', client_id: 'alice-app' }, { aud: AUDIENCE_MCP }),
    async records(): Promise<CallerEvidenceRecord[]> {
      const out: CallerEvidenceRecord[] = [];
      for await (const [, entry] of store.scan('evidence/')) out.push(entry.value as CallerEvidenceRecord);
      return out;
    },
  };
}

type Served = Awaited<ReturnType<typeof served>>;

/** Serve stdio on a fresh pair; collect the lines written back. */
async function stdio(d: Served): Promise<{ write(line: string): void; lines: string[] }> {
  const pair = createStdioPair();
  const conn = await d.surface.serveStdio({ input: pair.serverInput, output: pair.serverOutput });
  cleanups.push(() => conn.close());
  const lines: string[] = [];
  pair.serverOutput.on('data', (chunk: Buffer) => lines.push(...chunk.toString('utf8').split('\n').filter((l) => l !== '')));
  return { write: (line) => pair.serverInput.write(`${line}\n`), lines };
}

/** Listen on HTTP; the endpoint URL. */
async function http(d: Served): Promise<string> {
  const listener = await d.surface.createHttpListener({ allowedHosts: ['127.0.0.1'] });
  await new Promise<void>((resolve) => listener.server.listen(0, '127.0.0.1', () => resolve()));
  cleanups.push(() => listener.close());
  return `http://127.0.0.1:${(listener.server.address() as AddressInfo).port}/mcp`;
}

const post = (url: string, token: string, body: string): Promise<Response> =>
  fetch(url, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body,
  });

/** The tool-less `denied` record a lone surrogate leaves, and proof the journal can write it. */
function expectScanDenied(records: CallerEvidenceRecord[], count: number, role: string): void {
  const denied = records.filter((e) => e.phase === 'denied');
  expect(denied).toHaveLength(count);
  for (const record of denied) {
    expect(record).toMatchObject({ tool: null, role, rulesFired: ['raw_scan.lone_surrogate'], argHash: null, facts: null, outcome: 'deny' });
    expect(record).not.toHaveProperty('args');
    expect(() => canonicalise(record, { undefinedMembers: 'omit' })).not.toThrow();
  }
  // Nothing was authorized: the call never reached the pipeline.
  expect(records.filter((e) => e.phase === 'authorized')).toEqual([]);
}

describe('lone surrogates: both edges refuse them, with a tool-less denied record (19-05)', () => {
  it('stdio: every case is answered with the lone-surrogate refusal, one denied record each, and the connection carries on', async () => {
    const d = await served();
    const io = await stdio(d);
    for (const [, text] of LONE_CASES) io.write(text);
    await until(() => io.lines.length === LONE_CASES.length);
    expect(io.lines).toEqual(LONE_CASES.map(() => expect.stringMatching(LONE_REFUSAL)));
    expectScanDenied(await d.records(), LONE_CASES.length, 'agent');
    const denied = (await d.records()).filter((e) => e.phase === 'denied');
    expect(new Set(denied.map((e) => e.principalKey)).size).toBe(1);
  });

  it('http: every case is answered 400 with the lone-surrogate refusal, one denied record each, with the verified caller', async () => {
    const d = await served();
    const url = await http(d);
    const token = d.token();
    for (const [, text] of LONE_CASES) {
      const res = await post(url, token, text);
      expect(res.status).toBe(400);
      expect(await res.text()).toMatch(LONE_REFUSAL);
    }
    expectScanDenied(await d.records(), LONE_CASES.length, 'finance');
  });
});

/** Poll without a short timeout: the subject here isn't a timeout. */
async function until(done: () => boolean): Promise<void> {
  while (!done()) await new Promise((resolve) => setImmediate(resolve));
}

// ─── A valid pair passes end to end ────────────────────────────────────────────

const EMOJI = '\ud83d\ude00';

/** The SDK client's line transport, sending every non-ASCII unit as a `\u` escape. */
class EscapingLineTransport extends LineClientTransport {
  constructor(
    input: ConstructorParameters<typeof LineClientTransport>[0],
    private readonly out: ConstructorParameters<typeof LineClientTransport>[1],
  ) {
    super(input, out);
  }

  override async send(message: unknown): Promise<void> {
    this.out.write(`${asciiJson(message)}\n`);
  }
}

/** The authorized record of the call, which under `raw` carries its arguments, and proof the journal can write it. */
async function expectAuthorizedWithEmoji(d: Served, count: number): Promise<void> {
  const records = await d.records();
  expect(records.filter((e) => e.phase === 'denied')).toEqual([]);
  const authorized = records.filter((e) => e.phase === 'authorized');
  expect(authorized).toHaveLength(count);
  for (const record of authorized) {
    expect(record).toMatchObject({ tool: 'echo', args: { text: `x${EMOJI}y` } });
    expect(canonicalise(record, { undefinedMembers: 'omit' })).toContain(EMOJI);
  }
}

describe('lone surrogates: a valid pair (an emoji) passes end to end', () => {
  it('stdio: escaped and as UTF-8, the handler receives the emoji, and the records carry it', async () => {
    const d = await served();
    for (const escaped of [true, false]) {
      const pair = createStdioPair();
      const conn = await d.surface.serveStdio({ input: pair.serverInput, output: pair.serverOutput });
      cleanups.push(() => conn.close());
      const client = new Client({ name: 'surrogates', version: '1' });
      await client.connect(escaped ? new EscapingLineTransport(pair.serverOutput, pair.serverInput) : pair.client);
      cleanups.push(() => client.close());
      const result = (await client.callTool({ name: 'echo', arguments: { text: `x${EMOJI}y` } })) as CallToolResult;
      expect(result.isError).not.toBe(true);
      expect(result.content).toEqual([{ type: 'text', text: `x${EMOJI}y` }]);
    }
    await expectAuthorizedWithEmoji(d, 2);
  });

  it('http: escaped and as UTF-8, the handler receives the emoji, and the records carry it', async () => {
    const d = await served();
    const url = new URL(await http(d));
    const token = d.token();
    const sent: string[] = [];
    for (const escaped of [true, false]) {
      const escapingFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const body = escaped && typeof init?.body === 'string' ? asciiJson(JSON.parse(init.body)) : init?.body;
        if (typeof body === 'string') sent.push(body);
        return fetch(input, { ...init, body });
      };
      const client = new Client({ name: 'surrogates', version: '1' });
      await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: `Bearer ${token}` } }, fetch: escapingFetch }));
      cleanups.push(() => client.close());
      const result = (await client.callTool({ name: 'echo', arguments: { text: `x${EMOJI}y` } })) as CallToolResult;
      expect(result.isError).not.toBe(true);
      expect(result.content).toEqual([{ type: 'text', text: `x${EMOJI}y` }]);
    }
    // The escaped run really sent the pair as two escapes; the other sent it as UTF-8.
    expect(sent.some((body) => body.includes('x\\ud83d\\ude00y'))).toBe(true);
    expect(sent.some((body) => body.includes(`x${EMOJI}y`))).toBe(true);
    await expectAuthorizedWithEmoji(d, 2);
  });
});

// ─── canonicalise ──────────────────────────────────────────────────────────────

/** Strings with one unpaired surrogate each. */
const LONE_STRINGS: readonly string[] = [
  '\ud800', '\udbff', '\udc00', '\udfff', 'a\ud800b', 'x\ud83d', '\ude00x', '\udc00\ud800', '\ud800\ud800', `${EMOJI}\udc00`, '\ud83d\ud83d\ude00',
];

describe('lone surrogates: canonicalise refuses them', () => {
  it('in a value, a key, an array and deep inside, with one fixed message that carries none of the input', () => {
    for (const lone of LONE_STRINGS) {
      for (const value of [lone, { [lone]: 1 }, [1, lone], { a: { b: [{ c: lone }] } }, { a: [{ [`k${lone}`]: null }] }]) {
        let message = '';
        try {
          canonicalise(value);
        } catch (error: unknown) {
          expect(error).toBeInstanceOf(TypeError);
          message = (error as Error).message;
        }
        expect(message).toBe(LONE_REFUSED);
      }
      // A null-prototype object, as parseStrict builds them.
      expect(() => canonicalise(Object.assign(Object.create(null) as object, { [lone]: 1 }))).toThrow(LONE_REFUSED);
    }
  });

  it('valid pairs and the code points around the surrogate range are encoded as before', () => {
    const value = { [EMOJI]: [EMOJI, '\ud7ff', '\ue000', '\uffff', '\udbff\udfff', '\ud800\udc00'] };
    expect(canonicalise(value)).toBe(JSON.stringify({ [EMOJI]: [EMOJI, '\ud7ff', '\ue000', '\uffff', '\udbff\udfff', '\ud800\udc00'] }));
    expect(canonicalise(value)).toBe(canonicalise(value, { undefinedMembers: 'omit' }));
  });
});

// ─── Startup: a rulebook or a manifest with one is refused ─────────────────────

const RULEBOOK: Rulebook = {
  version: 1,
  planApproverRole: 'agent',
  planCaps: {},
  tools: { echo: { needsPlan: false, effect: 'echo' } },
};

const startupKeys = {
  name: 'test',
  load: async (purpose: string) => ({ active: { id: `${purpose}-1`, key: createHash('sha256').update(purpose).digest() }, retired: [] }),
};

const startupInput = () => ({ ...createBuildBackend(TOOLS), serverInfo: { name: 'surrogates', version: '1.0.0' }, store: createTestMemoryStateStore() });

describe('lone surrogates: startup refuses a rulebook or a manifest with one', () => {
  it('a rulebook string with a lone surrogate is refused at startup; with a pair it starts', () => {
    const roles = { agent: { tools: '*' as const } };
    const ok = assembleEnforcing({ roles, keys: startupKeys, rulebook: { ...RULEBOOK, tools: { echo: { needsPlan: false, effect: `echo ${EMOJI}` } } } }, startupInput());
    ok.handle.destroy();
    for (const lone of ['\ud800', '\udfff', '\udc00\ud800']) {
      const rulebook: Rulebook = { ...RULEBOOK, tools: { echo: { needsPlan: false, effect: `echo ${lone}` } } };
      expect(() => assembleEnforcing({ roles, keys: startupKeys, rulebook }, startupInput())).toThrow(
        'MCPack: config.rulebook.tools.echo.effect has a string with a lone (unpaired) UTF-16 surrogate, which canonical JSON (RFC 8785) refuses.',
      );
    }
  });

  it('a manifest string with a lone surrogate escape is refused at load and at startup; with a pair it loads', () => {
    const write = (name: string, text: string): string => {
      const file = join(dir, name);
      writeFileSync(file, text);
      return file;
    };
    const doc = (effect: string) => ({
      mcpackManifest: 1,
      deployment: { id: 'surrogates', generation: 1 },
      evidence: { profile: 'facts' },
      hooks: {},
      rulebook: { ...RULEBOOK, tools: { echo: { needsPlan: false, effect } } },
      tools: TOOLS.map((tool) => manifestToolEntry(tool, 'local')),
    });
    // JSON.stringify writes a lone surrogate as its escape, so the file is plain ASCII, as a manifest on disk would be.
    const paired = write('paired.json', JSON.stringify(doc(`echo ${EMOJI}`), null, 2));
    expect(loadManifest(paired).manifest.deployment.id).toBe('surrogates');
    const roles = { agent: { tools: '*' as const } };
    for (const [n, lone] of ['\ud800', '\udc00', '\udc00\ud800'].entries()) {
      const file = write(`lone-${n}.json`, JSON.stringify(doc(`echo ${lone}`), null, 2));
      expect(() => loadManifest(file)).toThrow(
        'MCPack: manifest.rulebook.tools.echo.effect has a string with a lone (unpaired) UTF-16 surrogate escape, ' +
          `which canonical JSON (RFC 8785) refuses (in the manifest file ${JSON.stringify(file)}).`,
      );
      const hash = `sha384:${'0'.repeat(96)}` as const;
      expect(() => assembleEnforcing({ roles, keys: startupKeys, manifest: { file, hash } }, startupInput())).toThrow('lone (unpaired) UTF-16 surrogate');
    }
  });
});

// ─── Cross-check: canonicalise and the journal's form ('omit') ────────────────

/** Small seeded PRNG (mulberry32), as `test/canonical.test.ts` uses for its RS-6 property test. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** String pieces: escapes JSON must write, separators, non-ASCII, the code points around the surrogates, pairs. */
const PIECES: readonly string[] = [
  '', 'a', 'Z', '0', '10', '2', ' ', 'k1', '__proto__', 'constructor', '"', '\\', '/', '\b', '\f', '\n', '\r', '\t',
  '\u0000', '\u001f', '\u007f', '\u0080', '\u00e9', '\u00ff', '\u0100', '\u2028', '\u2029', '\u200b', '\ufeff',
  '\ud7ff', '\ue000', '\ufffd', '\uffff', '\u65e5\u672c', EMOJI, '\ud800\udc00', '\udbff\udfff',
];

/** Numbers whose ECMAScript serialisation has a form of its own (RFC 8785 Appendix B, and neighbours). */
const NUMBERS: readonly number[] = [
  0, -0, 1, -1, 0.1, 0.5, 1 / 3, 4.35, 0.30000000000000004, 1e21, 1e20, 1e-6, 1e-7, 123456789012345680000, 5e-324, -5e-324,
  1.7976931348623157e308, -1.7976931348623157e308, 2 ** 53 - 1, -(2 ** 53), 9007199254740992, 333333333.3333333, 1e300, 2 ** -1074,
];

function randomString(next: () => number): string {
  let out = '';
  for (let n = Math.floor(next() * 5); n > 0; n--) out += PIECES[Math.floor(next() * PIECES.length)]!;
  return out;
}

function randomNumber(next: () => number): number {
  const pick = next();
  if (pick < 0.4) return NUMBERS[Math.floor(next() * NUMBERS.length)]!;
  if (pick < 0.7) return Math.floor((next() - 0.5) * 2 ** Math.floor(next() * 54));
  return (next() - 0.5) * 10 ** Math.floor(next() * 60 - 30);
}

/** A random JSON value; objects are plain or null-prototype, their keys own properties whatever their name. */
function jsonValue(next: () => number, depth: number): unknown {
  const pick = Math.floor(next() * (depth > 4 ? 5 : 7));
  switch (pick) {
    case 0: return null;
    case 1: return next() < 0.5;
    case 2: return randomNumber(next);
    case 3:
    case 4: return randomString(next);
    case 5: return Array.from({ length: Math.floor(next() * 5) }, () => jsonValue(next, depth + 1));
    default: {
      const out = (next() < 0.3 ? Object.create(null) : {}) as Record<string, unknown>;
      for (let i = Math.floor(next() * 6); i > 0; i--) {
        Object.defineProperty(out, randomString(next), { value: jsonValue(next, depth + 1), enumerable: true, writable: true, configurable: true });
      }
      return out;
    }
  }
}

/** The value with `lone` placed somewhere inside it: as a string or a key, at a random depth. */
function inject(value: unknown, lone: string, next: () => number): unknown {
  if (Array.isArray(value) && value.length > 0 && next() < 0.6) {
    const at = Math.floor(next() * value.length);
    return value.map((item, i) => (i === at ? inject(item, lone, next) : item));
  }
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const keys = Object.keys(value);
    if (keys.length > 0 && next() < 0.6) {
      const at = keys[Math.floor(next() * keys.length)]!;
      const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
      for (const key of keys) out[key] = key === at ? inject((value as Record<string, unknown>)[key], lone, next) : (value as Record<string, unknown>)[key];
      return out;
    }
  }
  const out = Object.create(null) as Record<string, unknown>;
  if (next() < 0.5) out[`k${lone}`] = value;
  else out.v = [value, `s${lone}`];
  return out;
}

describe('lone surrogates: cross-check of canonicalise and the journal form (one canonicaliser since Phase 20, D-20-16)', () => {
  it('on 5,000 accepted inputs and their JSON round trips, canonicalise and the journal form agree byte for byte', () => {
    const next = rng(19_0407);
    let strings = 0;
    for (let i = 0; i < 5_000; i++) {
      const value = jsonValue(next, 0);
      const ours = canonicalise(value);
      const journal = canonicalise(value, { undefinedMembers: 'omit' });
      expect(Buffer.from(ours, 'utf8').equals(Buffer.from(journal, 'utf8'))).toBe(true);
      expect(ours).toBe(journal);
      // What a request decodes to: the same text, parsed back.
      const parsed: unknown = JSON.parse(ours);
      expect(canonicalise(parsed)).toBe(ours);
      expect(canonicalise(parsed, { undefinedMembers: 'omit' })).toBe(ours);
      if (ours.includes('\\u')) strings += 1;
    }
    // The corpus really exercised the escapes JSON must write.
    expect(strings).toBeGreaterThan(500);
  });

  it('RFC 8785 §3.2.2\'s sample and the boundary numbers agree too', () => {
    const sample = {
      numbers: [333333333.33333329, 1e30, 4.5, 2e-3, 0.000000000000000000000000001],
      string: '\u20ac$\u000f\nA\'B"\\\\"/',
      literals: [null, true, false],
    };
    expect(canonicalise(sample)).toBe(canonicalise(sample, { undefinedMembers: 'omit' }));
    expect(canonicalise(NUMBERS)).toBe(canonicalise(NUMBERS, { undefinedMembers: 'omit' }));
  });

  it('on 2,000 inputs with a lone surrogate placed inside, both refuse', () => {
    const next = rng(19_0408);
    for (let i = 0; i < 2_000; i++) {
      const lone = LONE_STRINGS[Math.floor(next() * LONE_STRINGS.length)]!;
      const value = inject(jsonValue(next, 0), lone, next);
      expect(() => canonicalise(value)).toThrow(LONE_REFUSED);
      expect(() => canonicalise(value, { undefinedMembers: 'omit' })).toThrow(LONE_REFUSED);
    }
  });
});
