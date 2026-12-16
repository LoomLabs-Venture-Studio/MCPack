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

  // 21A-12a: the path checks' reads (`owner`, `mode`; draft §1.4, §1.10). A member left out reads the operating system
  // (`src/enforce/walk.ts`, `src/enforce/acl-macos.ts`, `src/enforce/paths.ts`).
  /** `lstat` of one path: its type, owner, mode, device and inode, or the error's code. */
  readonly lstat?: import('./walk.js').PathIo['lstat'];
  /** `readlink` of one link: its target, or the error's code. */
  readonly readlink?: import('./walk.js').PathIo['readlink'];
  /** A directory's entry names, or the error's code (a name that isn't UTF-8: `EILSEQ`). */
  readonly readdir?: import('./walk.js').PathIo['readdir'];
  /** macOS: each path's ACL entry lines as `/bin/ls -lde` prints them, or `'unreadable'`. */
  readonly macAcls?: import('./walk.js').PathIo['macAcls'];
  /** `/proc/self/mountinfo`'s text, or the error's code (judged on WSL only). */
  readonly mountinfo?: import('./walk.js').PathIo['mountinfo'];
  /** The process's facts the walk reads: platform, WSL's marks, user ID, `execPath`, working and package directories. */
  readonly pathFacts?: import('./paths.js').PathCheckIo['pathFacts'];
}
