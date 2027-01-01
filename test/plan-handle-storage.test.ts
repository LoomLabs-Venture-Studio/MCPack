/**
 * TM-13 (22-SECURITY.md): a plan handle is kept only as a keyed hash, so no raw handle is in what a served gate leaves
 * behind: the journal's files, the evidence files and what it writes to the console or stderr. A gate in enforce mode,
 * over stdio, runs a declare, calls, refusals, a held call and its approval, and a held plan and its approval, under
 * the `raw` evidence profile (the profile that copies arguments). Then every byte is searched for every handle, as
 * text, as hex and as base64.
 */
import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { format } from 'node:util';
import { Client } from '@modelcontextprotocol/client';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBuildBackend } from '../src/backend.js';
import type { BuildToolDefinition } from '../src/backend.js';
import { loadManifest, manifestToolEntry } from '../src/manifest/manifest.js';
import type { Rulebook } from '../src/rulebook/types.js';
import { servingSurface, startAssembled } from '../src/serve.js';
import { assembleEnforcing } from './support/enforce.js';
import { createStdioPair } from './support/line-transport.js';
import { separateApprover, separateApproverMapping, stdioWithApproverApi } from './support/separate-approver.js';

const cleanups: (() => Promise<unknown> | unknown)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

/** Each step waits on disk flushes: generous, for slow CI runners. */
const TEST_TIMEOUT = 30_000;

const RULEBOOK = {
  version: 1,
  planApproverRole: 'approver',
  planCaps: { agent: { tools: { note: { calls: 10 }, refund: { calls: 10, measure: 100_000 } }, maxExpiresInSeconds: 3600 } },
  tools: {
    note: { needsPlan: true },
    refund: { needsPlan: true, measure: { arg: 'amount', unit: 'USD cents' }, effect: 'refund', hold: { approvalThreshold: 100, approverRole: 'approver' }, sideEffects: 'once' },
    // In no cap, so a plan naming it is held for a person.
    wipe: { needsPlan: true },
  },
} as Rulebook;

const TOOLS: BuildToolDefinition[] = [
  { name: 'note', description: 'Write a note', inputSchema: { type: 'object', properties: { text: { type: 'string', maxLength: 64 } } }, handler: async () => 'noted' },
  { name: 'refund', description: 'Refund', inputSchema: { type: 'object', properties: { amount: { type: 'integer', minimum: 0 } }, required: ['amount'] }, handler: async () => 'refunded' },
  { name: 'wipe', description: 'Wipe', inputSchema: { type: 'object', properties: {} }, handler: async () => 'wiped' },
];

/** The base64 characters that `bytes` alone decide, when they start 0, 1 or 2 bytes into a longer encoded value. */
function base64Forms(bytes: Buffer): string[] {
  const forms: string[] = [];
  for (const offset of [0, 1, 2]) {
    const all = Buffer.concat([Buffer.alloc(offset), bytes]).toString('base64');
    const part = all.slice(Math.ceil((offset * 8) / 6), Math.floor(((offset + bytes.length) * 8) / 6));
    forms.push(part, part.replaceAll('+', '-').replaceAll('/', '_'));
  }
  return forms;
}

/** Every form of a handle that counts as a leak: the handle, its random part, its bytes, and those in hex and base64. */
function handleForms(handle: string): Map<string, Buffer> {
  const body = handle.slice('pln_'.length);
  const random = Buffer.from(body, 'base64url');
  const forms = new Map<string, Buffer>([
    ['the random part as text', Buffer.from(body)],
    ['the random bytes', random],
  ]);
  for (const [what, bytes] of [['handle', Buffer.from(handle)], ['random part', Buffer.from(body)], ['random bytes', random]] as const) {
    forms.set(`hex of the ${what}`, Buffer.from(bytes.toString('hex')));
    forms.set(`upper-case hex of the ${what}`, Buffer.from(bytes.toString('hex').toUpperCase()));
    base64Forms(bytes).forEach((form, i) => forms.set(`base64 ${i} of the ${what}`, Buffer.from(form)));
  }
  return forms;
}

/** Which forms of `handle` are in `bytes`. The handle itself holds its random part, so it needs no form of its own. */
const found = (bytes: Buffer, handle: string): string[] => [...handleForms(handle)].filter(([, form]) => bytes.includes(form)).map(([name]) => name);

/** Every file under `dir`, with its bytes. */
function filesUnder(dir: string): [string, Buffer][] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .map((path) => [path.slice(dir.length + 1), readFileSync(path)]);
}

const textOf = (result: unknown): string => ((result as CallToolResult).content as { text: string }[])[0]!.text;

describe('TM-13: no raw plan handle is left behind', () => {
  it('the search finds a handle planted as text, bytes, hex or base64, wherever it starts', () => {
    const handle = `pln_${randomBytes(24).toString('base64url')}`;
    const body = handle.slice(4);
    const random = Buffer.from(body, 'base64url');
    expect(found(Buffer.from(`{"a":"${handle}"}`), handle)).not.toEqual([]);
    expect(found(Buffer.concat([Buffer.from('xx'), random, Buffer.from('yy')]), handle)).not.toEqual([]);
    for (const value of [Buffer.from(handle), Buffer.from(body), random]) {
      expect(found(Buffer.from(value.toString('hex')), handle)).not.toEqual([]);
      for (const lead of [0, 1, 2, 3, 4, 5]) {
        const wrapped = Buffer.concat([Buffer.alloc(lead, 'q'), value, Buffer.from('tail')]);
        for (const encoding of ['base64', 'base64url'] as const) expect(found(Buffer.from(wrapped.toString(encoding)), handle), `${lead} ${encoding}`).not.toEqual([]);
      }
    }
    expect(found(Buffer.from(randomBytes(256).toString('base64')), handle)).toEqual([]);
  });

  it('a served gate: declare, calls, refusals, a held call and a held plan, each approved', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mcpack-tm13-'));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const printed: string[] = [];
    for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, method).mockImplementation((...args) => void printed.push(format(...args)));
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      printed.push(Buffer.from(chunk).toString('latin1'));
      return true;
    });

    const manifest = join(root, 'manifest.json');
    writeFileSync(
      manifest,
      JSON.stringify({
        mcpackManifest: 1, deployment: { id: 'tm13', generation: 1 }, evidence: { profile: 'raw' }, hooks: {}, rulebook: RULEBOOK,
        tools: TOOLS.map((tool) => manifestToolEntry(tool, 'local')),
      }),
    );
    const key = (id: string) => ({ active: { id, key: randomBytes(32) } });
    const assembled = assembleEnforcing(
      {
        roles: { agent: { tools: '*' }, approver: { tools: '*' } },
        identity: stdioWithApproverApi('agent'),
        roleMapping: separateApproverMapping('approver'),
        keys: { request: key('r1'), requestState: key('s1'), content: key('c1'), webhook: key('w1'), principal: key('p1') },
        manifest: { file: manifest, hash: loadManifest(manifest).hash },
        journal: { dir: join(root, 'journal'), fsyncProbe: 'off', durableWaitTimeoutMs: 30_000 },
      },
      {
        ...createBuildBackend(TOOLS),
        serverInfo: { name: 'tm13', version: '1.0.0' },
        journalIo: { allowTmpfsForTests: true, probe: async () => 'blocked' as const },
        evidenceIo: { drainDelayMs: 1, drainPollMs: 20, drainIntervalMs: 0 },
      },
    );
    cleanups.push(() => assembled.handle.destroy({ timeoutMs: 0 }));
    const started = await startAssembled(assembled);
    const pair = createStdioPair();
    const served = await servingSurface(started).serveStdio({ input: pair.serverInput, output: pair.serverOutput });
    const client = new Client({ name: 'tm13-agent', version: '1' });
    await client.connect(pair.client);
    cleanups.push(async () => {
      await client.close();
      await served.close();
    });
    const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args });
    const approver = separateApprover();
    const approve = async (holdId: string): Promise<void> => {
      const hold = (await started.handle.approvals.list(approver)).holds.find((h) => h.holdId === holdId)!;
      const answer = await started.handle.approvals.decide(approver, holdId, { decision: 'approve', statementDigest: hold.statementDigest });
      expect(answer).toMatchObject({ ok: true });
    };

    const plan = JSON.parse(textOf(await call('declare_intent', { goal: 'goal-marker-tm13', tools: ['note', 'refund'] }))) as { status: string; plan_handle: string };
    expect(plan.status).toBe('approved');
    const handle = plan.plan_handle;
    expect(textOf(await call('note', { text: 'hi', plan_handle: handle }))).toBe('noted');
    expect(textOf(await call('call_tool', { name: 'note', arguments: { text: 'again', plan_handle: handle } }))).toBe('noted');
    // Refusals that carry the live handle: a tool outside the plan, and arguments that don't fit.
    expect((await call('wipe', { plan_handle: handle })).isError).toBe(true);
    expect((await call('note', { text: 5, plan_handle: handle })).isError).toBe(true);

    const held = JSON.parse(textOf(await call('refund', { amount: 500, plan_handle: handle }))) as { status: string; hold_id: string };
    expect(held.status).toBe('held');
    await approve(held.hold_id);
    await vi.waitFor(async () => expect(textOf(await call('refund', { amount: 500, hold_id: held.hold_id, plan_handle: handle }))).toContain('refunded'), { timeout: 10_000, interval: 50 });

    const second = JSON.parse(textOf(await call('declare_intent', { goal: 'wipe it', tools: ['wipe'], limits: { wipe: { max_calls: 1 } } }))) as { status: string; plan_handle: string; hold_id: string };
    expect(second.status).toBe('held');
    expect((await call('wipe', { plan_handle: second.plan_handle })).isError).toBe(true);
    await approve(second.hold_id);
    expect(textOf(await call('wipe', { plan_handle: second.plan_handle }))).toBe('wiped');

    // Everything is on disk, in the sink and printed once the gate has stopped.
    await client.close();
    await served.close();
    await assembled.handle.destroy();

    const files = filesUnder(root);
    const journal = Buffer.concat(files.filter(([path]) => path.startsWith('journal/') && !path.startsWith('journal/evidence/')).map(([, bytes]) => bytes));
    const evidence = Buffer.concat(files.filter(([path]) => path.startsWith('journal/evidence/')).map(([, bytes]) => bytes));
    // The search reads what was written: each holds what the run put there.
    expect(journal.includes('goal-marker-tm13')).toBe(true);
    expect(journal.includes('plan/')).toBe(true);
    expect(evidence.includes('"authorized"')).toBe(true);
    expect(evidence.includes('again')).toBe(true);
    expect(printed.join('')).toContain('MCPack: enforce mode');

    const places: [string, Buffer][] = [...files, ['console and stderr', Buffer.from(printed.join('\n'), 'latin1')]];
    const handles = [handle, second.plan_handle];
    for (const raw of handles) expect(raw).toMatch(/^pln_[A-Za-z0-9_-]{32}$/);
    // Every leak at once, each as the place and the forms found there.
    expect(handles.flatMap((raw) => places.flatMap(([place, bytes]) => found(bytes, raw).map((form) => `${place}: ${form}`)))).toEqual([]);
  }, TEST_TIMEOUT);
});
