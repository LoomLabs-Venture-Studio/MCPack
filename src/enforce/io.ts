/**
 * The enforce check's test seam (21A-09a; contracts draft §1.10). [INTERNAL]
 *
 * It rides the same internal input as `journalIo` and `evidenceIo`: `assemble`'s second argument, which only MCPack's
 * own tests build. The package exports map exposes only `.` and `./conformance`, `src/index.ts` re-exports nothing from
 * this module, and `createMCPackServer`, `mcpack` and `createMCPackProxy` build their input themselves, without it. There
 * is no option, environment variable or flag that reaches it: "No public option enforces as the same user" (Q2 (a)).
 *
 * Each check plan adds the members its own reads need (the operating-system reads of §1.10) and deletes its stub.
 *
 * @since v2.0 (Phase 21)
 */
export interface EnforceIo {
  /**
   * The checks no plan has built yet fail closed (a stub that reports `not built`); with this set they pass, so MCPack's
   * own tests can enforce. 21A-15 deletes this member and asserts no stub is left.
   */
  readonly unbuiltChecksPass?: boolean;
}
