/**
 * A build of "the next MCPack" for 22-14's and 22-23's tests: this checkout's
 * `dist/` with the journal format raised by one. It writes that format and
 * reads it and every one this checkout reads, so it stands for the newer copy
 * at the next format change, where this checkout is the older one. Build
 * first: it copies `dist/` as it is.
 *
 * By default nothing else differs: it starts beside an older copy as if the
 * handover didn't exist. With `takesOver` it follows the rules for the newer
 * version (ADR-001 §4.7, amendment of 2026-12-28): {@link TAKE_OVER} is those
 * rules as code, and the only code there is of them until a version needs it.
 *
 * Test-only; never imported from `src/`.
 * @since v2.0 (Phase 22)
 */
import { cpSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { FORMAT_VERSION, READ_FORMATS } from '../../src/journal/format.js';
import { DIST, REPO } from './copy-runner.js';

/** The format {@link newerBuildDist} writes. */
export const NEWER_FORMAT = FORMAT_VERSION + 1;

/** `journal/take-over.js` of the build. A test names a step at which the process kills itself (`TAKE_OVER_STEPS`). */
const TAKE_OVER = String.raw`
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { FORMAT_VERSION, HEADER_BYTES } from './format.js';
const { deadlineMs = 60000, dieAt } = globalThis.mcpackTakeOver ?? {};
const pause = () => new Promise((go) => setTimeout(go, 50 + Math.random() * 100));
const step = (name) => { if (dieAt === name) process.kill(process.pid, 'SIGKILL'); };
/** No whole batch of this version's format is there. A torn one doesn't count: an older copy may cut it off and go on. */
const older = (journal) => {
  if (!existsSync(journal)) return true;
  const raw = readFileSync(journal);
  for (let at = 0, next; at + HEADER_BYTES <= raw.length && (next = at + HEADER_BYTES + raw.readUInt32LE(at + 24)) <= raw.length; at = next) {
    if (raw.readUInt16LE(at + 4) === FORMAT_VERSION) return false;
  }
  return true;
};
/** The other processes that hold the file's lock (Linux), or have it open (macOS): what no lock call tells. */
const holders = (file) => {
  const ino = statSync(file).ino;
  const pids = process.platform === 'linux'
    ? readFileSync('/proc/locks', 'utf8').split('\n').map((line) => line.trim().split(/\s+/)).filter((f) => f[1] === 'POSIX' && f[5]?.endsWith(':' + ino)).map((f) => f[4])
    : execFileSync('/usr/sbin/lsof', ['-t', '--', file], { encoding: 'utf8' }).split('\n').filter(Boolean);
  return [...new Set(pids)].filter((pid) => Number(pid) !== process.pid);
};
/** Null when the journal is in this version's format already: an ordinary start. Otherwise alone, until finish(). */
export async function takeOver(locks, journal) {
  const end = performance.now() + deadlineMs;
  while (older(journal)) {
    if (!locks.tryExclusive('handover')) {
      // An older copy's look, or another newer copy: read the journal's format again.
      if (performance.now() > end) throw new Error('MCPack: another copy is still taking this journal over.');
      await pause();
      continue;
    }
    if (!older(journal)) {
      locks.release('handover');
      break;
    }
    step('handover');
    while (!locks.tryExclusive('presence')) {
      if (performance.now() > end) {
        throw new Error('MCPack: older copies of MCPack still run on this journal (pid ' + holders(locks.dir + '/presence.lock').join(', ') + '). Stop them, then start this version again.');
      }
      await pause();
    }
    await locks.selfCheck();
    step('presence');
    return {
      // The first batch of the new format is on the disk: from here an older copy that starts refuses by itself.
      async finish() {
        step('written');
        locks.release('presence');
        while (!locks.tryShared('presence')) await pause();
        step('shared');
        locks.release('handover');
      },
    };
  }
  return null;
}
`;

/** `text` with `from`, which it holds exactly once, replaced by `to`. */
function replaced(text: string, from: string, to: string): string {
  if (text.split(from).length !== 2) throw new Error(`newer-build: the built file doesn't hold "${from}" exactly once (build first?)`);
  return text.replace(from, to);
}

/** Makes the build under `root` and returns its `dist/` as a `file:` URL ending in `/`, for `StartOptions.dist`. */
export function newerBuildDist(root: string, options: { readonly takesOver?: boolean } = {}): string {
  const dir = join(root, 'newer-build');
  cpSync(DIST, join(dir, 'dist'), { recursive: true });
  cpSync(join(REPO, 'package.json'), join(dir, 'package.json'));
  symlinkSync(join(REPO, 'node_modules'), join(dir, 'node_modules'));
  const edit = (path: string, change: (text: string) => string): void => {
    const file = join(dir, 'dist', path);
    writeFileSync(file, change(readFileSync(file, 'utf8')));
  };
  const list = (formats: readonly number[]): string => `READ_FORMATS = Object.freeze([${formats.join(', ')}])`;
  edit('journal/format.js', (text) =>
    replaced(replaced(text, `FORMAT_VERSION = ${FORMAT_VERSION};`, `FORMAT_VERSION = ${NEWER_FORMAT};`), list(READ_FORMATS), list([...READ_FORMATS, NEWER_FORMAT])),
  );
  if (options.takesOver === true) {
    writeFileSync(join(dir, 'dist', 'journal', 'take-over.js'), TAKE_OVER);
    // The self-check is right under an exclusive hold too: its child must be refused all the same.
    edit('journal/locks.js', (text) => replaced(text, "if (connections.get('presence')?.mode !== 'shared') {", "if ((connections.get('presence')?.mode ?? null) === null) {"));
    edit('serve.js', (text) => {
      const start = replaced(
        text,
        `    if (await handoverHeld(locks, io.handover?.confirmMs))
        throw new Error(HANDOVER_START_REFUSAL);
    await takePresence(locks, io.presenceWaitMs);
    await locks.selfCheck?.();
`,
        `    const taking = await (await import('./journal/take-over.js')).takeOver(locks, join(dir, JOURNAL_FILE));
    if (taking === null) {
        // Another newer copy took it over: wait until it has let go, so that its hold isn't taken for a still newer one's.
        if (await handoverHeld(locks, 10_000))
            throw new Error(HANDOVER_START_REFUSAL);
        await takePresence(locks, io.presenceWaitMs);
        await locks.selfCheck?.();
    }
`,
      );
      return replaced(start, '    slot.store = store;\n', '    slot.store = store;\n    await taking?.finish();\n');
    });
  }
  return pathToFileURL(join(dir, 'dist')).href + '/';
}
