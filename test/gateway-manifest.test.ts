/**
 * The gateway example's manifest can't drift unnoticed: `examples/gateway/gate.ts` names its hash as a literal, as a
 * reviewed deployment does. (The pins are checked by the example itself: a server whose tools differ stops the gate.)
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { manifestHash } from '../src/manifest/cli.js';

const example = (name: string): string => fileURLToPath(new URL(`../examples/gateway/${name}`, import.meta.url));

describe('the gateway example', () => {
  it("has the manifest's hash as the gate's literal", () => {
    const printed = manifestHash(example('manifest.json'));
    expect(printed.status).toBe('ok');
    const literal = /^const MANIFEST_HASH = '([^']+)';$/m.exec(readFileSync(example('gate.ts'), 'utf8'))?.[1];
    expect(literal).toBe((printed as { readonly text: readonly string[] }).text[0]);
  });
});
