/**
 * One measured latency run in its own process, spawned by `latency-v2.ts`
 * (never run by hand). It reads one `RunSpec` as JSON on stdin, builds
 * exactly that one variant, runs the closed loop (warm-up, then measured
 * calls), asserts the era, prints one `ChildResult` JSON line on stdout and
 * exits. No other variant is ever built in this process.
 *
 * MCPack variants get the parent's issuer URL and a token the parent minted;
 * the child makes its own OIDC verifier against that issuer and warms its
 * key set once before the run, so no key set fetch falls inside the loop.
 *
 * Exit codes: 0 done, 1 any failure, ERA_EXIT_CODE an era failure.
 *
 * @since v2.0 (Phase 17, plan 17-15)
 */

import { createOidcVerifier } from '../../packages/mcpack-oidc/src/index.js';
import {
  ENDPOINT,
  ERA_EXIT_CODE,
  EraError,
  PROTOCOL,
  buildVariant,
  closedLoop,
  needsIdentity,
  runConditions,
} from './latency-variants.js';
import type { ChildResult, IdentitySetup, RunSpec } from './latency-variants.js';

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

async function runOne(): Promise<ChildResult> {
  const spec = JSON.parse(await readStdin()) as RunSpec;
  let identity: IdentitySetup | undefined;
  if (needsIdentity(spec.variant)) {
    if (!spec.identity) throw new Error(`latency-v2-run: variant ${spec.variant} sent without an identity`);
    const verifier = await createOidcVerifier({
      issuers: [{ issuer: spec.identity.issuerUrl, audiences: [ENDPOINT] }],
      allowInsecureLocalhost: true,
      // One key set fetch for the whole run: no refetch inside the measured loop.
      maxKeyAgeMs: 86_400_000,
    });
    await verifier.verifyAccessToken(spec.identity.token);
    identity = { issuerUrl: spec.identity.issuerUrl, verifier, token: spec.identity.token };
  }

  const harness = await buildVariant(spec, identity);
  try {
    if (harness.protocol !== PROTOCOL) {
      throw new EraError(`latency-v2-run: negotiated ${harness.protocol}, not ${PROTOCOL}; aborting the whole report (F-7)`);
    }
    const conditions = runConditions();
    const result = await closedLoop((i) => harness.call(i), spec.conc, spec.warm, spec.measured);
    return {
      workload: spec.workload,
      layer: spec.layer,
      variant: spec.variant,
      conc: spec.conc,
      rep: spec.rep,
      protocol: harness.protocol,
      ...result,
      conditions,
      jwksFetches: identity ? identity.verifier.fetchCounts().jwks : null,
    };
  } finally {
    await harness.close();
  }
}

runOne().then(
  (result) => {
    process.stdout.write(`${JSON.stringify(result)}\n`, () => process.exit(0));
  },
  (error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`, () =>
      process.exit(error instanceof EraError ? ERA_EXIT_CODE : 1),
    );
  },
);
