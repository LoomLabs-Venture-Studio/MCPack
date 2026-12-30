# Tool Usage Analytics

MCPack reports four event types — `search`, `call`, `denial`, `miss` — through the operator-only `MCPackHandle.getAnalytics()` method. Use the snapshot to spot dead tools (visible to a role but never called), hot tools (top-5 by call count), and under-served queries (search-misses).

Since 2.0, calls and denials are read from MCPack's evidence records, the record every decision leaves: `getAnalytics()` is a view over them. A roles-only deployment without a journal keeps no evidence records (it runs as 1.1 did; see [evidence](evidence.md)), so there calls and denials are counted at the decision itself, with the same meaning. Searches and misses are not decisions, so they have no record; they are kept in memory by the copy that served them, and query text never reaches evidence. The API and its shape are v1.1's; what a call and a denial are changed, as described below and in the CHANGELOG's 2.0 upgrade notes.

> **Architectural invariant — never on the wire.** `getAnalytics()` lives on the returned server handle, NOT as a callable MCP tool. There is no JSON-RPC surface, no `tools/list` entry, no `tools/call` route. Agents that try `tools/call` with name `getAnalytics` receive the standard opaque-denial `"Unknown tool: getAnalytics"`. This is Phase 9 Gate 5; verified by `grep -E "setRequestHandler.*[Aa]nalytics" src/` returning zero matches.

## Why server-handle analytics (vs MCP wire)

Analytics surface is operator-only. Co-founders, partners, and other agents must NEVER be able to enumerate the call/denial history of other roles, learn the names of tools their role can't see, or use analytics as a side channel around RBAC. Putting `getAnalytics()` on the host-process handle (rather than `tools/list`) reduces the attack surface to "code with a reference to the handle" — the same trust boundary as your MCP server's transport setup, your DB credentials, and your env vars.

The PRD requirement REQ-v11-analytics-rbac-integrity is therefore implemented as an architectural ban, not a runtime check. There is no `analytics_get` tool; there is no `tools/call` dispatch entry; there is no JSON-RPC method handler.

## The `getAnalytics(options?)` API

```ts
interface MCPackHandle {
  getAnalytics(options?: { role?: string }): AnalyticsSnapshot;
  // ... other handle methods
}
```

**Operator-unscoped (no `options`):** returns the full event log including events from every role. Use for diagnostic sweeps ("which tools is role X being denied?").

```ts
const snap = handle.getAnalytics();
console.log(snap.summary.byRole);  // every role that has events
```

**Role-scoped (`options.role` provided):** returns a snapshot filtered to events that role is allowed to see. Out-of-role events are dropped entirely (no string redaction; entire events are removed per DEC-v11-09-02).

```ts
const cofounderView = handle.getAnalytics({ role: 'cofounder' });
console.log(cofounderView.summary.byRole.cofounder.deadTools);
```

## `AnalyticsSnapshot` shape

```ts
interface AnalyticsSnapshot {
  searches: Array<{ query: string; role: string; tools: string[]; ts: number }>;
  calls:    Array<{ tool: string;  role: string; ts: number }>;
  denials:  Array<{ tool: string;  role: string; ts: number }>;
  misses:   Array<{ query: string; role: string; ts: number }>;
  summary: {
    byRole: Record<string, AnalyticsByRoleSummary>;
  };
}

interface AnalyticsByRoleSummary {
  searchCount: number;
  callCount: number;
  denialCount: number;
  missCount: number;
  topTools: string[];   // up to 5 tool names, ordered by call count desc
  deadTools: string[];  // tools visible to the role minus tools with ≥1 call event (by any role)
}
```

`tool` is a tool's name, or, for a name the gate doesn't serve, its keyed hash (see [`denial` events](#denial-events)). `ts` is milliseconds since the epoch: for calls and denials, the evidence record's gate time; for searches and misses, `Date.now()` at the search.

The empty-string role `""` represents "undefined role" — a caller that has no role (for example under `allowAll: true`) is recorded with `role: null` in evidence and `""` here. (v1.1's `SessionRegistry` is removed in 2.0; roles come from the caller, not from a session.) Empty-string roles are excluded from `summary.byRole` keys (WR-04 fix), so role-scoped consumers don't have to special-case them.

`summary.byRole` is an object with no prototype (since 1.1.1), so every role name, including `__proto__`, is an ordinary own key. Check for a role with `Object.hasOwn(byRole, role)` or `role in byRole`; `byRole.hasOwnProperty(role)` is not available on it.

## Where the events come from

| Event | Source | Scope |
|---|---|---|
| `call` | a `completed` evidence record with outcome `allow` and without `call.not_sent` | every copy of the deployment (see below) |
| `denial` | a `denied` evidence record that names a tool (exceptions below) | every copy of the deployment (see below) |
| `search`, `miss` | the engine, at `search_tools` | the copy that served the search |

The gate takes the evidence records it commits into the view once the store reports them written (or when a record that missed its durable wait lands after all). Nothing is written for analytics: no extra record, no I/O on a call's path.

**Across copies.** With several copies of a deployment on one journal, a copy counts the records it writes itself and the records the other copies write, as it reads them while catching up (D-19-33): before each batch it writes, and on every fresh read (the approval queue and the quota checks make them). So its calls and denials cover the whole deployment from the copy's own start, as of its last catch-up; `getAnalytics()` doesn't catch up by itself, so a copy that has served nothing for a while can lag. Records written before a copy started aren't counted, as in 1.1, where a restart started from zero. Searches and misses stay per copy.

An event carries only `tool`, `role` and `ts`. The evidence record's other fields (the caller's pseudonym, the argument hash, facts, arguments, decision, plan and hold IDs) never reach the snapshot.

## The four event types

### `search` events

Fire on every `search_tools` call that runs a ranked `query`. No event is recorded when the arguments are invalid (the call gets the `search_tools: invalid arguments.` error) or when the call re-fetches schemas by name with `tools` instead of `query`. Record `{ query, role, tools, ts }` where:

- `query`: the caller-provided query string, kept as sent (no truncation: WR-06).
- `role`: the caller's role at call time, or `""` if undefined.
- `tools`: the array of tool names returned to the caller (post role-filter, post limit). Snapshot-aliased on read — `record()` copies the array (WR-03 fix).
- `ts`: `Date.now()` at emission.

### `call` events

One per **completed allowed call**: a `completed` evidence record with outcome `allow`, in both modes, direct or through `call_tool`, and for a held call run on approval (with the role of the caller who asked). Record `{ tool, role, ts }`.

In [watch mode](watch-mode.md) a forwarded call is a `call` event whatever its `wouldBe` says: analytics counts what happened, and `wouldBe` is in the evidence record. Refusals are `denial` events as in enforce mode.

A call is an allowed, completed call whether or not the tool reported an error, with or without a journal. **This reverses 1.1's WR-02 behaviour: a handler that returns `{ isError: true }` now counts as a call**, and so does one that throws (1.1 counted only results without `isError`). A `completed` record now carries `toolError: true` when the tool's own result was an error ([evidence](evidence.md#what-20-added-to-a-calls-record)), but analytics doesn't read it: it can't tell a tool's error from its success. WR-02's other rule is unchanged: a call that answers `isError` doesn't mark its tool's schema delivered in a session. A call of a tool with `sideEffects: 'none'` that fails is recorded as failed (outcome `deny`) and is no call; neither is a call that never completed (refused, held and not yet run, or uncertain). A call that was never sent to its tool server (proxy mode; `call.not_sent` on its record) is no call either, though its record is `completed` with outcome `allow` for a tool without a rulebook entry, in watch mode and on approval.

### `denial` events

One per **refused call of a named tool**: a `denied` evidence record. Record `{ tool, role, ts }`. That covers a tool the caller's role can't see and a name the gate doesn't serve, which get `"Unknown tool: {name}"` (opaque denial; restricted tools are invisible), and every other refusal of a call: a plan check, a quota, a hard rule, the argument checks, the risk engine, hold admission, the clock alarm and the journal.

**The tool as recorded.** A name the gate doesn't serve (an unknown name, a reserved name sent through `call_tool`, a tool registered after wrapping), or a name over 128 bytes, is never written to evidence: the record keeps its keyed hash under the deployment's content key, `hmac-sha384:<content key ID>:<hex>`, and so does the denial. The hash can't be turned back into the name, and without the content key a guess can't be checked against it. Without `config.keys` the key is random per process, so the same name hashes differently after a restart. A known tool's name is shown as it is.

**Recorded, but not a denial:**

- a check-back, a call with `hold_id` asking about a held call (recorded as `denied` with rule `hold.check_back`; nothing ran);
- a malformed `call_tool` (rule `call_tool.shape`; it names no tool);
- a message the raw-input scan refused before it was parsed (no tool);
- a refused `declare_intent` (a `plan` record with outcome `deny`), and an approval attempt on an unknown hold (an `approval` record with `tool: ""`).

A request without a usable principal is refused as before but leaves no record, since there is no caller, so it is no denial either (1.1 counted it with role `""`).

For **role-scoped** `getAnalytics({ role })` queries: a denial event is included in the snapshot's `denialCount` only when `event.role === options.role` (denials authored BY this role, not denials AGAINST tools this role can see). This avoids leaking the names of restricted tools the role attempted to access. WR-01 fix: previously `denialCount` was always 0 for non-wildcard roles because the privacy filter excluded denials by definition.

For **operator-unscoped** queries: every denial event appears in `denials[]` and contributes to `summary.byRole[event.role].denialCount`.

### `miss` events

Fire on every ranked `search_tools` query (as for `search` events) whose ranked-and-filtered results are empty. Record `{ query, role, ts }`. A `miss` event coexists with a `search` event for the same call (the search event records `tools: []`).

Use `summary.byRole[role].missCount` to spot under-served query patterns — common queries that consistently return zero results indicate a gap in tool surface or in role config.

## Operator-unscoped vs role-scoped — privacy semantics

REQ-v11-analytics-privacy: a role-scoped query MUST NOT expose tools outside that role's allowed set.

The implementation is an event-exclusion filter, not string redaction. A role-scoped `getAnalytics({ role })` call:

1. Drops `call`/`denial` events whose `tool` is not in the role's currently-allowed set (computed via `isToolAllowed(tool, role, rolesConfig)`, the same helper Phase 8 hybrid-ranking uses).
2. Drops `search`/`miss` events authored by other roles (`event.role !== options.role`).
3. Recomputes `summary.byRole[role]` over the filtered event arrays.

Filtering uses **current** role-config state, not historical: a denial of tool Y is kept in the role-scoped `denials` array whenever Y is in the role's allowed set now, even if it was recorded BEFORE the role gained Y, and it is dropped whenever Y is not allowed now (DEC-v11-09-02 edge case 5). This is intentional — the filter answers "what can this role see right now" rather than "what did this role's permissions look like at event time".

A hashed name is never in a role's allowed set, so a role-scoped snapshot shows those denials only to a `'*'` role.

Operator-unscoped queries are unfiltered. Treat the operator-unscoped snapshot as a sensitive artifact: it contains tool names, queries, and the full denial pattern across every role.

## Dead-tool detection

`summary.byRole[role].deadTools` lists tools the role can SEE that have zero `call` events in the view (DEC-v11-09-03). A call counts whichever role made it: a tool another role called is not dead for this role either. Computed as:

```
deadTools = resolveRoleAccess(role, rolesConfig, index).map(e => e.name)
            ∖ tools-with-≥1-call-event (by any role)
```

Search-emitted tools without a `call` event REMAIN in `deadTools` (Pitfall 5 — being returned by `search_tools` doesn't promote a tool out of dead-tool status; only an actual `tools/call` does).

Use dead-tool reports to trim role configs:

```ts
const cofounderDead = handle.getAnalytics({ role: 'cofounder' }).summary.byRole.cofounder.deadTools;
if (cofounderDead.length > 0) {
  console.warn('cofounder role has unused tool grants:', cofounderDead);
}
```

## RBAC integrity invariant

`getAnalytics()` is unreachable via the MCP wire. Verified across both wrap and build modes by Phase 9's Pr5 invariant tests (`tools/call getAnalytics → "Unknown tool: getAnalytics"`):

- `getAnalytics` does not appear in `tools/list` — `tools/list` returns exactly MCPack's three standard tools, `search_tools`, `declare_intent` and `call_tool`.
- `tools/call` with name `getAnalytics`, directly or through `call_tool`, routes to the unknown-tool handler — same opaque-denial path as any other unknown name.
- The host-process method on `MCPackHandle` is the only entry point. Code that holds the handle reference can call it; code that only has the MCP wire cannot.

## In memory; empty after a restart

Per REQ-v11-analytics-storage, the events themselves are kept in memory by the engine: nothing is written for analytics, and a copy's view starts empty when it starts. Calls and denials are read from evidence records as they are written or read (in a roles-only deployment without a journal, taken at the decision), not from the journal's history, so a restarted copy counts from its restart. `handle.destroy()` does not clear the events: it clears the session handles (and releases a wrapped server), and `getAnalytics()` still returns them afterwards.

The evidence records are the durable record of every decision: with a journal they are kept on disk (see [the journal](journal.md)). The snapshot is a summary over a bounded window of them. To keep analytics beyond that window, consume the snapshot and forward it to your own observability pipeline:

```ts
setInterval(() => {
  const snap = handle.getAnalytics();
  myMetricsClient.publish(serializeForExport(snap));
}, 60_000);
```

## Bounded retention

Two bounds of `10000` events each: the last 10,000 calls and denials together, and the last 10,000 searches and misses together (1.1 kept 10,000 events of the four kinds combined). On overflow, the oldest event of that pair of kinds is dropped: calls and denials in O(1); searches and misses via `Array.shift` (amortized — documented as IN-02).

Calls and denials keep a bounded tool name: a name is at most 128 bytes, and any other is its hash. A search's query text is kept as sent (WR-06).

The limits are not configurable. Earlier versions of this page showed an `analytics: { maxEvents }` config key, which MCPack never read; since 2.0, unknown config keys are refused at setup, so a config carrying `analytics` fails to start. Remove the key.

For most deployments 10,000 is the right floor — large enough to capture an hour of moderate traffic, small enough to bound process memory.
