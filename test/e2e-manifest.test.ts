/**
 * The end-to-end example's manifest can't drift unnoticed (plan 20-13a).
 *
 * `examples/e2e/manifest.json` is checked in, and `examples/e2e/gate.ts`
 * names its hash as a literal, as a reviewed deployment does. If the counting
 * upstream's tools change, or the manifest changes without the literal, the
 * gate refuses to start. These tests make that a failure of `npm test`, not
 * only of `npm run example:e2e`:
 *
 * - the manifest's tool pins equal `manifestToolPins` of the tools the
 *   counting upstream actually lists (started as proxy mode starts it, over
 *   stdio with an SDK client);
 * - the hash literal in `gate.ts` equals what `mcpack manifest hash` gives for
 *   `manifest.json`;
 * - the manifest names the upstream ID and roles `gate.ts` configures.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { manifestToolPins } from '../src/index.js';
import { manifestHash } from '../src/manifest/cli.js';
import { loadManifest } from '../src/manifest/manifest.js';

const EXAMPLE = (name: string): string => fileURLToPath(new URL(`../examples/e2e/${name}`, import.meta.url));
const MANIFEST = EXAMPLE('manifest.json');
const GATE = EXAMPLE('gate.ts');
const UPSTREAM = EXAMPLE('counting-upstream.mjs');

/** The single `const NAME = '…';` string literal `name` in the gate's source. */
function gateLiteral(name: string): string {
  const found = [...readFileSync(GATE, 'utf8').matchAll(new RegExp(`^const ${name} = '([^']*)';$`, 'gm'))];
  expect(found, `one "const ${name} = '…';" line in examples/e2e/gate.ts`).toHaveLength(1);
  return found[0]![1]!;
}

describe('the example manifest (examples/e2e)', () => {
  it("the gate's hash literal is the manifest's hash, as mcpack manifest hash prints it", () => {
    const printed = manifestHash(MANIFEST);
    expect(printed.status).toBe('ok');
    const hash = (printed as { readonly text: readonly string[] }).text[0];
    expect(hash).toMatch(/^sha384:[0-9a-f]{96}$/);
    expect(gateLiteral('MANIFEST_HASH')).toBe(hash);
  });

  it("the pins are manifestToolPins of the counting upstream's own tools/list", { timeout: 60_000 }, async () => {
    const client = new Client({ name: 'e2e-manifest-test', version: '1.0.0' });
    const transport = new StdioClientTransport({ command: process.execPath, args: [UPSTREAM], stderr: 'pipe' });
    await client.connect(transport);
    try {
      const listed = (await client.listTools()).tools;
      expect(listed.map((tool) => tool.name).sort()).toEqual(['issue_refund', 'lookup_invoice']);
      const { manifest } = loadManifest(MANIFEST);
      expect(manifest.tools).toEqual(manifestToolPins(listed, gateLiteral('UPSTREAM_ID')));
    } finally {
      await client.close();
    }
  });

  it('names the deployment, the profile and the roles the gate configures', () => {
    const { manifest } = loadManifest(MANIFEST);
    expect(manifest.deployment).toEqual({ id: 'mcpack-e2e-example', generation: 1 });
    expect(manifest.evidence.profile).toBe('facts');
    const rulebook = manifest.rulebook as { planApproverRole: string; tools: Record<string, { hold?: { approverRole: string } }> };
    expect(rulebook.planApproverRole).toBe(gateLiteral('APPROVER_ROLE'));
    expect(rulebook.tools['counting.issue_refund']?.hold?.approverRole).toBe(gateLiteral('APPROVER_ROLE'));
    expect(Object.keys(rulebook.tools).sort()).toEqual(['counting.issue_refund', 'counting.lookup_invoice']);
  });
});
