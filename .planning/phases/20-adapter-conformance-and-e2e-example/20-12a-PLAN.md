---
phase: 20-adapter-conformance-and-e2e-example
plan: 12a
type: execute
wave: 3
depends_on: []
files_modified:
  - src/manifest/manifest.ts
  - src/manifest/pins.ts
  - src/manifest/cli.ts
  - src/journal/tool.ts
  - src/index.ts
  - CHANGELOG.md
  - docs/manifest.md
  - test/manifest.test.ts
  - test/cli-mcpack.test.ts
autonomous: true
board_checkpoint: "Stop if the command forms, output, exit codes or the helper's signature and refusals of draft §5.2 can't be built as signed, or if the pins it prints would differ from what startup computes for the same tools."
requirements:
  - REQ-v2-e2e-example
must_haves:
  truths:
    - "manifestToolPins(tools, upstream) and ManifestToolEntry are exported from the main entry; the output is sorted by name and is manifestToolEntry's computation, entry for entry (§5.2)"
    - "manifestToolPins throws MCPack: …, naming the tool by index, for each refusal §5.2 lists"
    - "mcpack manifest pins --upstream <id> [--env NAME]... [--timeout-ms N] [--json] -- <command> lists a stdio command's tools over every page, as proxy mode starts it, prints the tools array and stops the command"
    - "mcpack manifest pins --tools <file> --upstream <local|wrap|id> [--json] pins a tools/list-shaped JSON array"
    - "Exit codes 0, 2, 3, 4 as §5.2's table; a manifest made from the output starts (D-20-23 (6))"
---

<objective>
Q3's B: tool pins without copying them out of a refusal (research finding B). Builds the signed draft (f011bf3) §5.2; D-20-23 (6) (`manifest pins` can inspect only a stdio upstream, so build and wrap mode need a code helper).

The outline's 20-12 is split here (pins) and 20-12b (`keys init`, `readFileSinkRecords`, the §3.5 sink script): together they would touch about nine source files.
</objective>

<context>
@.planning/phases/20-adapter-conformance-and-e2e-example/20-CONTRACTS-DRAFT.md (§5.2)
@.planning/phases/19-sealed-policy-shared-journal-evidence/19-FORMAT-DRAFT.md (§5, §6.1 the manifest; §9 exit codes)
@.planning/phases/20-adapter-conformance-and-e2e-example/20-RESEARCH.md (§3.3 finding B)

Line references are to `feat/20-conformance-e2e` at 576920b; rebase first.

**Shell rule.** Begin every command with `. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && `. Commit per task as `feat(20-12a): ...` / `test(20-12a): ...`.

**Timeouts.** The `--timeout-ms` test uses a small value (it is the subject). Tests that start an upstream get a test timeout of at least 30 s.

**Test first.** Commit failing first: a round trip (pins of `test/support/proxy-sdk-upstream.mjs` pasted into a manifest; startup passes).

**Latency.** Nothing here is on the call path.

**Merge order.**
- `src/index.ts`: after 20-05a, before 20-12b and 20-14b.
- `src/journal/tool.ts`: before 20-12b (which adds the `keys` group).
</context>

<tasks>

<task type="auto">
  <name>Task 1: manifestToolPins</name>
  <files>src/manifest/manifest.ts, src/index.ts, CHANGELOG.md, test/manifest.test.ts</files>
  <read_first>
    - Draft §5.2 "Code helper"
    - `src/manifest/manifest.ts:119-125` (`ManifestToolEntry`), `:525-560` (`manifestToolEntry`), `:397` (how `loadManifest` reads entries)
    - `src/gate.ts:136-144` (`assertNoReservedToolNames`), `src/rulebook/validate.ts:101-109` (prototype names)
  </read_first>
  <action>
    1. `manifestToolPins(tools, upstream)` in `manifest.ts`, built on `manifestToolEntry`, returning a frozen array sorted by name (code-unit order, as the manifest sorts).
    2. Validation first, naming the tool by index (`tools[3]`), never echoing a value beyond the index: each refusal in §5.2's list. `upstream` must be `local`, `wrap` or a valid upstream ID (the manifest's rule).
    3. Export `manifestToolPins` and the type `ManifestToolEntry` from `src/index.ts`. CHANGELOG: additive.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npm run typecheck && npm run typecheck:test && npx vitest run test/manifest.test.ts test/build.test.ts test/wrap.test.ts</automated>
  </verify>
  <acceptance_criteria>
    - For build mode (`local`) and wrap mode (`wrap`, over every page): a manifest made from `manifestToolPins` starts, and its pins equal the ones startup computes.
    - Each §5.2 refusal has a test; a sentinel in a bad tool's description or schema never appears in the message.
    - Unknown members of a tool are ignored; the SDK's `Tool` type is accepted without a cast.
  </acceptance_criteria>
  <done>Build and wrap mode can compute their pins in code.</done>
</task>

<task type="auto">
  <name>Task 2: mcpack manifest pins</name>
  <files>src/manifest/pins.ts, src/manifest/cli.ts, src/journal/tool.ts, docs/manifest.md, test/cli-mcpack.test.ts</files>
  <read_first>
    - Draft §5.2 "CLI"
    - `src/journal/tool.ts:98` (`MCPACK_EXIT`), `:103-` (`MCPACK_USAGE`), `:270-296` (`COMMANDS`, `GROUPS`), `:330-385` (the parser: one value per option, one operand per command)
    - `src/transport/upstream-stdio.ts` (`UpstreamStdioTransport`, `UpstreamStartError`, the env rule D-18-30) and `src/proxy.ts` (how proxy mode starts it)
    - `src/backend.ts:395-430` (`listAllTools`; a page-1 failure returns `[]`, which pins must not do)
  </read_first>
  <action>
    1. `src/manifest/pins.ts`: start the command exactly as proxy mode does (`PATH` plus each `--env` variable), connect an SDK client, list every page of `tools/list` with the same page limit, and stop the command with the same close sequence. A JSON-RPC error or a malformed list on any page is exit 3; no fallback to `[]`. Not starting, or no answer within `--timeout-ms` (default 30,000; a whole number 1–600,000), is exit 4. The range isn't signed: record it in the summary as a deviation (accepted by the CTO, plan check n4); 20-15b records it in v1.
    2. `--tools <file>`: read a JSON array; a file that can't be read is exit 4; not JSON or not an array is exit 3.
    3. **The parser.** Extend it without loosening other commands: `--env` may repeat for this command only; `--` ends the options and everything after it is the command and its arguments (this command only); `manifest pins` has no operand. Every other command keeps "given more than once" and "one operand".
    4. Output: plain, a JSON array sorted by name, one entry per line, ready to paste; `--json`, `{ "upstream": "<id>", "tools": [...] }`. Update `MCPACK_USAGE` and `GROUPS` (`manifest`: hash, check or pins).
    5. `docs/manifest.md`: both forms, with the build- and wrap-mode helper.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npm run typecheck && npm run typecheck:test && npm run build && npx vitest run test/cli-mcpack.test.ts test/manifest.test.ts && npm run test:coverage && npm run check:invisible</automated>
  </verify>
  <acceptance_criteria>
    - Against `test/support/proxy-sdk-upstream.mjs`: exit 0; the printed array pasted into a manifest makes `createMCPackProxy` start.
    - A paged upstream (a test upstream with three pages) gives all tools.
    - Exit 3 for an upstream answering `tools/list` with an error, a schema that isn't JSON, a duplicate name; exit 4 for a missing command and for a command that never answers (`--timeout-ms 500`); exit 2 for a repeated `--upstream`, a missing `--`, both forms at once.
    - The upstream process is gone after each run (no orphan: check its pid).
    - Other commands' parsing is unchanged (their existing tests pass).
  </acceptance_criteria>
  <done>A proxy deployment can generate its pins from the command it fronts.</done>
</task>

</tasks>

<threat_model>
| Threat ID | Category | Component | Disposition | Mitigation |
|---|---|---|---|---|
| T-20-12a-01 | Info disclosure | The command's environment leaks into the upstream | mitigate | `PATH` plus listed `--env` only, as proxy mode (D-18-30) |
| T-20-12a-02 | Tampering | Pins that differ from startup's let a changed tool through | mitigate | One computation (`manifestToolEntry`); the round-trip test |
| T-20-12a-03 | Denial of service | An upstream that never answers or never exits | mitigate | `--timeout-ms`; the proxy close sequence ending in `SIGKILL` |
</threat_model>

<success_criteria>
Q3's B is built; the example (20-13a) generates its manifest's pins with it.
</success_criteria>

<output>
After completion, create `.planning/phases/20-adapter-conformance-and-e2e-example/20-12a-SUMMARY.md`.
</output>
