/**
 * Writes `journal.json` next to this file: a journal as MCPack wrote it
 * before plan 20-14a renamed `Principal.budgetKey` to `quotaKey` (contracts
 * draft §8.1, B-20-1). `test/quota-key.test.ts` restarts a deployment on it.
 *
 * It was run once, at c6c6c96 (`feat/20-conformance-e2e` before 20-14a), with
 * `npx tsx test/fixtures/pre-quota-key/generate.ts`. Don't run it again: the
 * code after the rename writes `quotaKey`, so it would no longer write the
 * old journal, and it refuses to (every sealed principal must name
 * `budgetKey` and no `quotaKey`).
 *
 * The journal, written through `test/support/journal-gate.ts` at its fixed
 * clock: ALICE's approved plan for `issue_refund`; two calls held above the
 * 10,000 threshold (one to run, one left pending); and a plan hold (25 calls,
 * over the plan cap of 20). The keys are test keys made for this fixture and
 * protect nothing else.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { open, sealAd } from '../../../src/crypto/seal.js';
import { holdKeyOf, requestKeyOf } from '../../../src/holds/hold-store.js';
import { JOURNAL_FILE } from '../../../src/journal/file-store.js';
import type { LoadedKey } from '../../../src/keys/provider.js';
import { ALICE, journalHome, json, key, ring, startGate } from '../../support/journal-gate.js';
import type { GateKeys } from '../../support/journal-gate.js';

const OUT = new URL('./journal.json', import.meta.url);

const keys: GateKeys = { content: ring(key('c1')), principal: ring(key('p1')), request: ring(key('r1')) };
const home = await journalHome('mcpack-pqk-');
try {
  const g = await startGate(home, { keys });
  const planHandle = await g.planHandle();
  const run = await g.held('issue_refund', { invoice_id: 'inv-1', amount: 15_000, plan_handle: planHandle });
  const pending = await g.held('issue_refund', { invoice_id: 'inv-2', amount: 16_000, plan_handle: planHandle });
  const reply = json(await g.call(ALICE, 'declare_intent', { goal: 'refund a batch', tools: ['issue_refund'], limits: { issue_refund: { max_calls: 25 } } }));
  if (reply.status !== 'held') throw new Error(`the plan was not held: ${JSON.stringify(reply)}`);
  const plan = reply.hold_id as string;

  // Every sealed principal names budgetKey and no quotaKey: only the code before the rename writes that.
  let policyHash = '';
  for (const holdId of [run, pending, plan]) {
    const holdKey = holdKeyOf(keys.content, holdId);
    const record = (await g.store.get<{ contentHash: string; policyHash: string }>(holdKey))!.value;
    policyHash = record.policyHash;
    const sealed = (await g.store.get<string>(requestKeyOf(holdKey)))!.value;
    const stored = JSON.parse(Buffer.from(open(keys.request, sealed, sealAd('request', holdId, record.contentHash))).toString('utf8')) as {
      principal: Record<string, unknown>;
    };
    if (typeof stored.principal['budgetKey'] !== 'string' || Object.hasOwn(stored.principal, 'quotaKey')) {
      throw new Error(`hold ${holdId}'s sealed principal doesn't name budgetKey alone: this is not the code before the rename`);
    }
  }
  await g.close();

  const keyOf = (k: LoadedKey) => ({ id: k.id, key: Buffer.from(k.key).toString('base64url') });
  const fixture = {
    about: 'A journal written before 20-14a renamed Principal.budgetKey to quotaKey (draft §8.1). Made by generate.ts at c6c6c96; test keys only.',
    base: 'c6c6c96',
    clock: home.clock.t,
    policyHash,
    keys: { content: keyOf(keys.content.active), principal: keyOf(keys.principal.active), request: keyOf(keys.request.active) },
    planHandle,
    holds: { run, pending, plan },
    // The journal file's bytes in base64, in lines of 96 characters.
    journal: readFileSync(join(home.dir, JOURNAL_FILE)).toString('base64').match(/.{1,96}/g),
  };
  writeFileSync(OUT, `${JSON.stringify(fixture, null, 2)}\n`);
} finally {
  await rm(home.root, { recursive: true, force: true });
}
