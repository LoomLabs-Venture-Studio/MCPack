/**
 * The configuration fingerprint (ADR-001 §4.7 item 10, red team RT-12;
 * 19-FORMAT-DRAFT §5.4 step 6; carry C3).
 *
 * Copies of one deployment run side by side only when they would decide the
 * same way. Each copy's `writer` record (19-07) carries its configuration
 * generation and this fingerprint; a copy with the journal's generation but
 * another fingerprint refuses to start. The fingerprint is `sha384:<hex>`
 * over the canonical JSON of {@link fingerprintInput}:
 *
 * - the generation, the policy hash and the active hash method;
 * - for every key purpose (`request`, `requestState`, `content`, `webhook`,
 *   `principal`), each key ID with its key check value: a one-way value, never
 *   the key, so the same IDs over other key bytes give another fingerprint;
 * - the approver rules: approver and dead-letter roles, the caller-status
 *   hook and its timeout, the developer approver;
 * - digests of the role-mapping configuration (roles, `allowAll`,
 *   `defaultRole`, the mapping rules) and of the identity configuration
 *   (trusted issuers, audiences, claim mapping and tenant namespaces);
 * - the upstream route (the command, its arguments, the names and, from
 *   `fingerprint: 2`, the values of the variables it is given, and each
 *   secret file's name, path and keyed digest of its bytes) as an
 *   `hmac-sha384` under the active content key: arguments, values and files
 *   may carry secrets, so they never enter an unkeyed hash and no value is
 *   held. Every copy holds the same keys, so copies still compare equal; a
 *   content-key switch (every copy stopped) changes the fingerprint, and so
 *   does a rotated credential. Without deployment keys only the upstream
 *   label (`'local'`, `'wrap'` or the upstream ID) counts;
 * - the deployment ID and the evidence profile;
 * - from `fingerprint: 2` (21A-03; contracts draft §1.7, A-27, A-32): the
 *   mode, the digest of `config.enforce`, and the evidence member: the sink's
 *   name and `destination` (and, for MCPack's own file sink, its directory),
 *   the checkpoint store's `destination`, whether it was declared and its
 *   `location`, the effective D9 limits and the effective durable wait;
 * - the code-hook versions (and the risk engine's own name and version);
 * - the manifest hash.
 *
 * Code (a role-mapping function, a resolver, a verifier) can't be hashed: it
 * counts as `'code'`, and its version in the manifest's `hooks` is what
 * changes the fingerprint. A verifier's key locations count through the
 * issuer URL its discovery starts from.
 *
 * @since v2.0 (Phase 19)
 */
import { CALLER_STATUS_TIMEOUT_MS } from '../approvals/caller-status.js';
import { canonicalise } from '../canonical.js';
import { DEFAULT_HASH_ALG, keyedDigest } from '../crypto/digest.js';
import type { Digest, HashAlg, KeyedDigest } from '../crypto/digest.js';
import type { IdentitySnapshot } from '../identity/config.js';
import { parseKeyedDigest } from '../journal/format.js';
import { keyCheckValue, retiredRing } from '../keys/provider.js';
import type { DeploymentKeys, LoadedKey, LoadedKeyRing } from '../keys/provider.js';
import type { Assembled } from '../serve.js';
import { serverIdOf } from '../upstream-names.js';
import { sha384Hex } from './manifest.js';
import type { HttpRoute, StdioRoute, ToolSource } from './manifest.js';

/**
 * The key purposes the fingerprint covers, in order. A purpose without a
 * loaded ring is named as `null`; every deployment with keys has all five
 * since 19-05 made `principal` required.
 *
 * @since v2.0 (Phase 19)
 */
export const FINGERPRINT_KEY_PURPOSES = ['request', 'requestState', 'content', 'webhook', 'principal'] as const;

/** The domain label of the keyed route digest. */
const ROUTE_LABEL = 'mcpack-fingerprint-route-v1';

/** The domain label of a secret file's keyed digest (21A-13a reads the files; draft §1.3). @since v2.0 (Phase 21) */
export const SECRET_FILE_LABEL = 'mcpack-secret-file-v1';

/** The domain label of an HTTP upstream's CA file's keyed digest (21B contracts §5.4). @since v2.0 (Phase 21) */
export const UPSTREAM_CA_LABEL = 'mcpack-upstream-ca-v1';

/** The domain label of the upstream binding ({@link upstreamBinding}; 21B draft §5.5). @since v2.0 (Phase 21) */
export const UPSTREAM_BINDING_LABEL = 'mcpack-upstream-binding-v1';

/**
 * What the fingerprint reads from an assembly.
 *
 * @since v2.0 (Phase 19)
 */
export type FingerprintSource = Pick<
  Assembled,
  'config' | 'roles' | 'identity' | 'manifest' | 'policyHash' | 'developer' | 'rulebook' | 'riskEngine' | 'toolSources'
>;

/**
 * The evidence member of `fingerprint: 2` (draft §1.7, A-27, A-32): what copies of one generation share, a sink
 * cursor and one checkpoint chain. All of it as configured and read once at startup.
 *
 * @since v2.0 (Phase 21)
 */
export interface EvidenceFingerprint {
  readonly sink: {
    readonly name: string;
    readonly destination: string;
    /** MCPack's own file sink's resolved directory; null for any other sink. */
    readonly directory: string | null;
  };
  readonly checkpoints: {
    /** The store's `destination`; null without a store. */
    readonly destination: string | null;
    /** Whether `config.evidence.sink` was given (the default file sink is not declared). */
    readonly declared: boolean;
    readonly location: 'local' | 'remote' | null;
  };
  /** The effective D9 limits: the buffer's limit and the free-space reserve, in bytes. */
  readonly d9: { readonly bufferLimitBytes: number; readonly reserveFreeBytes: number };
  /** The effective `journal.durableWaitTimeoutMs`. */
  readonly durableWaitTimeoutMs: number;
}

/**
 * A secret file the upstream is given (21A-13a reads them): its name and path, and its bytes, which are digested
 * under the content key and never kept.
 *
 * @since v2.0 (Phase 21)
 */
export interface SecretFileInput {
  readonly name: string;
  readonly path: string;
  readonly bytes: Uint8Array;
}

/**
 * What one tool server was given at startup besides its route (21D): the very values that are sent to it, so that the
 * fingerprint and the binding are made from what the server gets. Only ever hashed keyed, then dropped.
 *
 * @since v2.0 (Phase 21)
 */
export interface ServerValues {
  /** The environment a stdio server was started with, name to value, `PATH` first; no secret file's value. */
  readonly forwardedEnv?: Readonly<Record<string, string>>;
  readonly secretFiles?: readonly SecretFileInput[];
  /** An HTTP upstream's CA file's bytes, when `caFile` is given. */
  readonly upstreamCa?: Uint8Array;
}

/**
 * Inputs that aren't on the assembly: the active hash method (default `sha384`, until the journal's hash-setting
 * history exists); from `fingerprint: 2`, the evidence member (null without a journal) and each tool server's values, by
 * its ID: a secret is looked up among its own server's only, since two servers may both have an `Authorization`.
 *
 * @since v2.0 (Phase 19)
 */
export interface FingerprintOptions {
  readonly hashAlg?: HashAlg;
  readonly evidence?: EvidenceFingerprint | null;
  readonly servers?: ReadonlyMap<string, ServerValues>;
}

const NO_VALUES: ServerValues = Object.freeze({});
const valuesOf = (source: ToolSource, options: FingerprintOptions): ServerValues => options.servers?.get(source.upstream) ?? NO_VALUES;

/** One key as the fingerprint names it: the ID and the check value, never the bytes. */
function keyRef(key: LoadedKey): { readonly id: string; readonly check: string } {
  return { id: key.id, check: keyCheckValue(key.key) };
}

function keyRefs(keys: DeploymentKeys): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const purpose of FINGERPRINT_KEY_PURPOSES) {
    const ring = (keys as unknown as Partial<Record<string, LoadedKeyRing>>)[purpose];
    out[purpose] =
      ring === undefined
        ? null
        : { active: keyRef(ring.active), retired: ring.retired.map(keyRef).sort((a, b) => (a.id < b.id ? -1 : 1)) };
  }
  return out;
}

/** Approver and dead-letter roles from the rulebook, the caller-status hook and the developer approver. */
function approverRules(source: FingerprintSource): unknown {
  const rulebook = source.rulebook;
  const developer = source.developer;
  const tools: Record<string, unknown> = {};
  if (rulebook !== undefined) {
    for (const [name, rule] of Object.entries(rulebook.tools)) {
      if (rule.hold === undefined && rule.deadLetter === undefined) continue;
      tools[name] = {
        hold: rule.hold === undefined ? null : { approverRole: rule.hold.approverRole, alsoApprovedBy: rule.hold.alsoApprovedBy },
        deadLetter:
          rule.deadLetter === undefined ? null : { role: rule.deadLetter.role, overrideRole: rule.deadLetter.overrideRole ?? null },
      };
    }
  }
  return {
    rulebook:
      rulebook === undefined
        ? null
        : {
            planApproverRole: rulebook.planApproverRole,
            planCaps: Object.fromEntries(Object.entries(rulebook.planCaps).map(([role, caps]) => [role, caps.planApproverRole ?? null])),
            tools,
          },
    callerStatus: source.config.callerStatus === undefined ? null : { timeoutMs: CALLER_STATUS_TIMEOUT_MS },
    developerApprover:
      developer === undefined
        ? null
        : {
            issuer: developer.principal.issuer,
            subject: developer.principal.subject,
            tenant: developer.principal.tenant ?? null,
            userKey: developer.principal.userKey,
            role: developer.role,
            tokenFile: developer.tokenFile,
          },
  };
}

/** The role-mapping configuration: the role snapshot, `allowAll`, `defaultRole` and the mapping (rules, or `'code'`). */
function roleMappingConfig(source: FingerprintSource): unknown {
  const mapping = source.config.roleMapping;
  return {
    roles: source.roles ?? null,
    allowAll: source.config.allowAll === true,
    defaultRole: source.config.defaultRole ?? null,
    mapping: mapping === undefined ? null : typeof mapping === 'function' ? 'code' : (JSON.parse(JSON.stringify(mapping)) as unknown),
  };
}

/** The identity configuration as data: issuers (sorted), audiences, the static principal; code as `'code'`. */
function identityConfig(identity: IdentitySnapshot): unknown {
  const issuers = [...identity.issuers.values()]
    .map((issuer) => ({
      issuer: issuer.issuer,
      namespace: issuer.namespace,
      tenant: issuer.tenant,
      person: 'claim' in issuer.person ? { claim: issuer.person.claim } : { resolver: 'code', version: issuer.person.version },
      publicSubjects: issuer.publicSubjects,
      claims: [...issuer.claims].sort(),
    }))
    .sort((a, b) => (a.issuer < b.issuer ? -1 : 1));
  return {
    issuers,
    resources: { mcp: identity.resources.mcp ?? null, approver: identity.resources.approver ?? null },
    verifier: identity.verifier === undefined ? null : 'code',
    resolver: identity.resolver === undefined ? null : 'code',
    static: identity.static === undefined ? null : { ...identity.static },
    authorizationServers: identity.authorizationServers,
  };
}

const isHttp = (route: StdioRoute | HttpRoute): route is HttpRoute => Object.hasOwn(route, 'transport');

const byName = (a: { readonly name: string }, b: { readonly name: string }): number => (a.name < b.name ? -1 : 1);
const byUpstream = (a: ToolSource, b: ToolSource): number => (a.upstream < b.upstream ? -1 : 1);

const plainHeaders = (route: HttpRoute): readonly { readonly name: string; readonly value: string }[] =>
  route.headers.map(({ name, value }) => ({ name: name.toLowerCase(), value })).sort(byName);

/** Each secret header with its file's bytes. Header names are unique, so each has one file of its own name. */
function secretParts(route: HttpRoute, values: ServerValues): readonly { readonly name: string; readonly scheme: string | null; readonly path: string; readonly bytes: Uint8Array }[] {
  return route.secretHeaders
    .map((header) => {
      const file = (values.secretFiles ?? []).find((read) => read.name === header.name);
      if (file === undefined) throw new Error('MCPack: internal: a secret header without its file.');
      const scheme = Object.hasOwn(header, 'scheme') ? header.scheme! : null;
      return { name: header.name.toLowerCase(), scheme, path: header.path, bytes: file.bytes };
    })
    .sort(byName);
}

/** The HTTP form of the route (21B contracts §5.4): names in lower case, both lists sorted by name. */
function httpRouteConfig(upstream: string, route: HttpRoute, keys: DeploymentKeys, values: ServerValues): unknown {
  const ca = Object.hasOwn(route, 'caFile') ? route.caFile! : undefined;
  if (ca !== undefined && values.upstreamCa === undefined) throw new Error('MCPack: internal: a CA file without its bytes.');
  return {
    upstream,
    transport: 'http',
    url: route.url,
    headers: plainHeaders(route),
    secretHeaders: secretParts(route, values).map(({ name, scheme, path, bytes }) => ({
      name,
      scheme,
      file: path,
      digest: keyedDigest(keys.content, SECRET_FILE_LABEL, bytes),
    })),
    ca: ca === undefined ? null : { path: ca, digest: keyedDigest(keys.content, UPSTREAM_CA_LABEL, values.upstreamCa!) },
    idleTimeoutMs: route.idleTimeoutMs,
  };
}

/**
 * The upstream route: where calls go, the names of the variables the upstream is given and, as it was started, their
 * values (`PATH` first in the environment `upstreamEnv` built), and each secret file's name, path and keyed digest
 * (draft §1.7). Hashed only keyed, so no value is held.
 */
function routeConfig(source: ToolSource, keys: DeploymentKeys, values: ServerValues): unknown {
  const route = source.route;
  if (route === undefined) return { upstream: source.upstream };
  if (isHttp(route)) return httpRouteConfig(source.upstream, route, keys, values);
  const files = [...(values.secretFiles ?? [])]
    .map((file) => ({ name: file.name, path: file.path, digest: keyedDigest(keys.content, SECRET_FILE_LABEL, file.bytes) }))
    .sort((a, b) => (a.name < b.name ? -1 : 1));
  return {
    upstream: source.upstream,
    transport: 'stdio',
    command: route.command,
    args: route.args,
    env: route.env,
    cwd: Object.hasOwn(route, 'cwd') ? route.cwd : null,
    environment: values.forwardedEnv ?? {},
    secretFiles: files,
  };
}

/**
 * The route as the fingerprint holds it: an `hmac-sha384` of the canonical
 * route under the active content key; without keys, the upstream label alone.
 * One source keeps its own form, and so its value (docs/contracts.md §13.5);
 * several are the list of theirs, sorted by ID.
 */
function routesRef(sources: readonly ToolSource[], keys: DeploymentKeys | undefined, options: FingerprintOptions): unknown {
  const forms = [...sources].sort(byUpstream).map((source) => (keys === undefined ? { upstream: source.upstream } : routeConfig(source, keys, valuesOf(source, options))));
  const form = forms.length === 1 ? forms[0] : forms;
  return keys === undefined ? form : keyedDigest(keys.content, ROUTE_LABEL, Buffer.from(canonicalise(form), 'utf8'));
}

/** A stored call hold, plan hold or plan as the binding reads it: the tools it names and what it was bound to. */
export type BoundItem = { readonly binding?: KeyedDigest | null } & (
  | { readonly tool: string }
  | { readonly planScope: { readonly tools: readonly string[] } }
  | { readonly tools: readonly string[] }
);

/** An item against this copy's servers. Only `same` may be used. */
export type Compared = 'same' | 'changed' | 'unbound';

/**
 * What decides where a call goes and as whom, bound to every call hold, plan hold and plan (21B draft §5.5; A-21B-7):
 * an approval given for one tool server or account never acts on another. An item is bound to the servers of the tools it
 * names, each with its ID, and to no other (21D): what changes for one server leaves the others' items alone. Kept in the
 * journal's records only: never in evidence, a statement, an event, a view, a refusal or a log line.
 *
 * @since v2.0 (Phase 21)
 */
export interface UpstreamBinding {
  /** What a new hold or plan that names `tools` stores, under the active content key; null when they are own tools alone, and in build and wrap mode. */
  of(tools: readonly string[]): KeyedDigest | null;
  /**
   * The one question whether a stored item is still for the servers it was made for. `same`: what it stores is this
   * copy's binding of its tools, under the content key it names. `unbound` (proxy mode only): it has no binding, so an
   * earlier development build wrote it. `changed`: anything else, a key this copy doesn't have, a server that isn't
   * configured and an own tool that isn't served included.
   *
   * With `plan`, the plan a held call was made under, the call is judged through it too. Its own binding covers its own
   * server alone, but the approver answered it as a step of that plan, and the plan ends when any server it names
   * changes. A call that outlived it would stay among the waiting ones until somebody approved it, for nothing.
   */
  compare(item: BoundItem, plan?: BoundItem): Compared;
}

/** An item by itself, then through its plan. */
const comparing = (one: (item: BoundItem) => Compared): UpstreamBinding['compare'] => (item, plan) => {
  const own = one(item);
  return own === 'same' && plan !== undefined ? one(plan) : own;
};

/** Build and wrap mode, and a deployment without keys: no upstream of its own to bind to. An item without the member counts as `null`. */
export const NO_UPSTREAM_BINDING: UpstreamBinding = Object.freeze({
  of: () => null,
  compare: comparing((item) => ((item.binding ?? null) === null ? 'same' : 'changed')),
});

const toolsOf = (item: BoundItem): readonly string[] => ('planScope' in item ? item.planScope.tools : 'tools' in item ? item.tools : [item.tool]);

/** The value a secret file gives the upstream, as `src/proxy.ts` reads it: the bytes without their one trailing `\n` or `\r\n`. A view, not a copy. */
function secretValueBytes(bytes: Uint8Array): Uint8Array {
  if (bytes.at(-1) !== 0x0a) return bytes;
  return bytes.subarray(0, bytes.length - (bytes.at(-2) === 0x0d ? 2 : 1));
}

/**
 * The settings the binding covers, one form per transport: the route's own values without file paths, each secret as a
 * digest, under `ring`'s active key, of the value MCPack uses. For stdio everything counts, because MCPack can't tell
 * which argument or variable names the account.
 */
function bindingInput(route: NonNullable<ToolSource['route']>, ring: LoadedKeyRing, values: ServerValues): unknown {
  if (isHttp(route)) {
    // Without file paths, the CA file and the idle time: none of them decides where a call goes or as whom.
    return {
      v: 1,
      transport: 'http',
      url: route.url,
      headers: plainHeaders(route),
      secretHeaders: secretParts(route, values).map(({ name, scheme, bytes }) => ({
        name,
        scheme,
        digest: keyedDigest(ring, SECRET_FILE_LABEL, secretValueBytes(bytes)),
      })),
    };
  }
  return {
    v: 1,
    transport: 'stdio',
    command: route.command,
    args: route.args,
    env: route.env,
    cwd: Object.hasOwn(route, 'cwd') ? route.cwd : null,
    environment: values.forwardedEnv ?? {},
    secretFiles: (values.secretFiles ?? [])
      .map((file) => ({ name: file.name, digest: keyedDigest(ring, SECRET_FILE_LABEL, secretValueBytes(file.bytes)) }))
      .sort((a, b) => (a.name < b.name ? -1 : 1)),
  };
}

/**
 * This copy's binding, made once at startup, when the keys are loaded and before the secret files' bytes are zeroed: for
 * every loaded content key, active and retired, one inner digest for each server of `sources`, over its address and its
 * credential. So a content-key change alone changes no item's binding.
 *
 * An item's binding is the outer digest, under the same key, of `{ v: 2, upstreams: [{ id, binding }] }`, sorted by ID, of
 * the servers its tools' names say (`serverIdOf`). The IDs are in it so that an item says whose binding it has; with the
 * list sorted by ID, a swap of two servers' addresses differs without them too. `served` are the names of the tools this
 * copy serves: those without a server's ID are its own tools.
 *
 * @since v2.0 (Phase 21)
 */
export function upstreamBinding(sources: readonly ToolSource[], served: Iterable<string>, keys: DeploymentKeys, options: FingerprintOptions): UpstreamBinding {
  const servers = sources.flatMap(({ upstream, route }) => (route === undefined ? [] : [{ upstream, route }]));
  if (servers.length === 0) return NO_UPSTREAM_BINDING;
  const { content } = keys;
  const digest = (ring: LoadedKeyRing, value: unknown): KeyedDigest => keyedDigest(ring, UPSTREAM_BINDING_LABEL, Buffer.from(canonicalise(value), 'utf8'));
  /** By content key ID: the key, and each server's inner digest under it. */
  const under = new Map(
    [content, ...content.retired.map((key) => retiredRing(content, key.id)!)].map((ring) => [
      ring.active.id,
      { ring, inner: new Map(servers.map((source) => [source.upstream, digest(ring, bindingInput(source.route, ring, valuesOf(source, options)))])) },
    ]),
  );
  const own = new Set([...served].filter((name) => serverIdOf(name) === undefined));
  /** The binding of `tools` under a loaded key; null for own tools alone; undefined when one of them has no source here, which is never left out. */
  const bindingOf = (tools: readonly string[], keyId: string): KeyedDigest | null | undefined => {
    const { ring, inner } = under.get(keyId)!;
    const upstreams = new Map<string, KeyedDigest>();
    for (const tool of tools) {
      const id = serverIdOf(tool);
      const binding = id === undefined ? undefined : inner.get(id);
      if (id === undefined ? !own.has(tool) : binding === undefined) return undefined;
      if (id !== undefined) upstreams.set(id, binding!);
    }
    if (upstreams.size === 0) return null;
    return digest(ring, { v: 2, upstreams: [...upstreams].sort(([a], [b]) => (a < b ? -1 : 1)).map(([id, binding]) => ({ id, binding })) });
  };
  return Object.freeze({
    of: (tools: readonly string[]) => {
      const binding = bindingOf(tools, content.active.id);
      if (binding === undefined) throw new Error('MCPack: internal: a tool whose server is not configured.');
      return binding;
    },
    compare: comparing((item) => {
      if (item.binding === undefined) return 'unbound';
      // The key the stored value names, a retired one too. A stored null names none: only own tools alone match it.
      const keyId = item.binding === null ? content.active.id : parseKeyedDigest(item.binding)?.keyId;
      return keyId !== undefined && under.has(keyId) && bindingOf(toolsOf(item), keyId) === item.binding ? 'same' : 'changed';
    }),
  });
}

/**
 * What {@link configFingerprint} hashes, as one JSON value. It holds key IDs
 * and check values, never key bytes; the upstream route only as a keyed
 * digest; code appears as `'code'` with its version. Exposed for tests and
 * for diagnosing a fingerprint mismatch.
 *
 * @since v2.0 (Phase 19)
 */
export function fingerprintInput(
  source: FingerprintSource,
  keys: DeploymentKeys | undefined,
  options: FingerprintOptions = {},
): Readonly<Record<string, unknown>> {
  const sealed = source.manifest?.manifest;
  return Object.freeze({
    fingerprint: 2,
    // The gate's mode and the digest of `config.enforce`'s canonical JSON (draft §1.7; 21A-09a). No secret is in it.
    mode: source.config.enforce === undefined ? 'watch' : 'enforce',
    enforce: source.config.enforce === undefined ? null : sha384Hex(canonicalise(source.config.enforce)),
    generation: sealed?.deployment.generation ?? null,
    policyHash: source.policyHash ?? null,
    hashAlg: options.hashAlg ?? DEFAULT_HASH_ALG,
    keys: keys === undefined ? null : keyRefs(keys),
    approvers: approverRules(source),
    roleMapping: sha384Hex(canonicalise(roleMappingConfig(source))),
    identity: sha384Hex(canonicalise(identityConfig(source.identity))),
    routes: routesRef(source.toolSources, keys, options),
    deployment: sealed?.deployment.id ?? null,
    evidence: options.evidence ?? null,
    evidenceProfile: sealed?.evidence.profile ?? 'facts',
    hooks: sealed?.hooks ?? {},
    engine: source.riskEngine === undefined ? null : { name: source.riskEngine.name, version: source.riskEngine.version },
    manifest: source.manifest?.hash ?? null,
  });
}

/**
 * The configuration fingerprint: `sha384:<hex>` over the canonical JSON of
 * {@link fingerprintInput}. `keys` are the loaded deployment keys, or
 * undefined for a deployment without keys.
 *
 * @since v2.0 (Phase 19)
 */
export function configFingerprint(
  source: FingerprintSource,
  keys: DeploymentKeys | undefined,
  options: FingerprintOptions = {},
): Digest {
  return sha384Hex(canonicalise(fingerprintInput(source, keys, options)));
}
