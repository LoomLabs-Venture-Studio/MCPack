/**
 * What stands behind a proxy gate (Phase 21D): one or more tool sources, started, called and stopped as one. A source is
 * a tool server that MCPack starts itself, one it reaches by URL, or the operator's own tools (`proxy.ts` makes all
 * three). Each tool follows the rules of its source, not of the gate: what a call is given, what counts as an answer and
 * what a failure says are the source's `backend`'s. This seam is MCPack's own and isn't exported: a source's code runs in
 * the gate and is trusted with everything the gate has.
 *
 * @since v2.0 (Phase 21)
 */
import { ProtocolError } from '@modelcontextprotocol/server';
import { ToolListPageError } from './backend.js';
import type { ClientBackend, ToolBackend } from './backend.js';
import type { UpstreamMetrics } from './http-monitor.js';
import type { ServerInput } from './serve.js';

/** A configured tool server. `read`, `start` and `clear` are each called once at most, in that order. */
export interface Source {
  readonly id: string;
  /** Reads its credential files. Nothing has started yet. */
  readonly read: () => void;
  /**
   * Starts it, or connects to it. Rejects with a refusal for the operator, without a credential in it, once nothing of
   * the source runs any more.
   */
  readonly start: (log: (line: string) => void) => Promise<RunningSource>;
  /** Zeroes and drops what `read` got. */
  readonly clear: () => void;
}

/** A source that has started: what it lists, how it is called and how it is closed (`backend`), as `assemble` takes them. */
export interface RunningSource extends ClientBackend {
  /** Its ID, its route and the very values it was given: for the pins, the fingerprint and the binding. Own tools: `local` alone. */
  readonly server: ServerInput;
  /** Its entry in `handle.metrics().upstreams`. None for own tools. */
  readonly metrics?: () => UpstreamMetrics;
  /** Whether it is known to take no more calls. */
  readonly gone: () => boolean;
  /** Told once, when the gate serves. `stopping` says whether the gate has begun to stop. */
  readonly serving: (stopping: () => boolean) => void;
}

interface Failure {
  readonly id: string;
  readonly error: unknown;
}

/** One failure's words, with the source's ID and without anything a server wrote. */
function failureText({ id, error }: Failure): string {
  const upstream = `upstream ${JSON.stringify(id)}`;
  if (error instanceof ToolListPageError) {
    const { page, cause } = error;
    const what = ProtocolError.isInstance(cause) ? `JSON-RPC error ${Number((cause as { code?: unknown }).code)}` : 'no usable answer';
    return `MCPack: ${upstream}: tools/list page ${page} failed (${what}).`;
  }
  const message = error instanceof Error ? error.message : '';
  // Every refusal of MCPack's names its server. Another error's words could hold anything.
  return message.startsWith('MCPack: ') && message.includes(upstream) ? message : `MCPack: ${upstream} could not be used.`;
}

/**
 * The one refusal for all `failures`, which are in the list's order. A gate with a single source refuses with that one's
 * own error, but for a later page of its tool list: that error repeats the server's words.
 */
function refusal(failures: readonly Failure[], sources: number): unknown {
  if (sources === 1 && !(failures[0]!.error instanceof ToolListPageError)) return failures[0]!.error;
  const texts = failures.map(failureText);
  return new Error(texts.length === 1 ? texts[0] : [`MCPack: ${texts.length} of ${sources} tool servers can't be used:`, ...texts].join('\n'));
}

/** Every source's credential files, each once, before any source starts. */
export function readSources(sources: readonly Source[]): void {
  const failures: Failure[] = [];
  for (const { id, read } of sources) {
    try {
      read();
    } catch (error: unknown) {
      failures.push({ id, error });
    }
  }
  if (failures.length > 0) throw refusal(failures, sources.length);
}

/**
 * The operator lines of sources that start at the same time, in the list's order: a source's lines wait until every source
 * before it has started or failed. After that nothing waits.
 */
function linesInOrder(count: number, log: (line: string) => void) {
  const kept = Array.from({ length: count }, (): string[] => []);
  const ended = new Set<number>();
  /** The first source that is still starting. */
  let first = 0;
  return {
    of: (index: number) => (line: string): void => void (index <= first ? log(line) : kept[index]!.push(line)),
    ended: (index: number): void => {
      ended.add(index);
      while (ended.has(first)) {
        first++;
        for (const line of kept[first]?.splice(0) ?? []) {
          try {
            log(line);
          } catch {
            // A log that fails must not make a server that has started look like one that hasn't.
          }
        }
      }
    },
  };
}

/**
 * Starts every source at the same time and waits for each. If one fails, or has gone again while others still started,
 * every source that did start is stopped, all at the same time, and the refusal comes once all of them have ended. It
 * names every source that failed.
 */
export async function startSources(sources: readonly Source[], log: (line: string) => void): Promise<readonly RunningSource[]> {
  const lines = linesInOrder(sources.length, log);
  const starts = await Promise.allSettled(sources.map(async ({ start }, index) => start(lines.of(index)).finally(() => lines.ended(index))));
  const running = starts.flatMap((start) => (start.status === 'fulfilled' ? [start.value] : []));
  const failures = starts.flatMap((start, index): Failure[] => {
    const { id } = sources[index]!;
    if (start.status === 'rejected') return [{ id, error: start.reason }];
    return start.value.gone() ? [{ id, error: new Error(`MCPack: upstream ${JSON.stringify(id)} started, but stopped before the gate could serve.`) }] : [];
  });
  if (failures.length === 0) return running;
  // The refusal is what the operator needs, also if a server could not be stopped cleanly.
  await stopSources(running).catch(() => undefined);
  throw refusal(failures, sources.length);
}

/** Stops them all at the same time, and waits for each, whatever becomes of the others. */
async function stopSources(running: readonly RunningSource[]): Promise<void> {
  const stops = await Promise.allSettled(running.map(async ({ backend }) => backend.close?.()));
  for (const stop of stops) if (stop.status === 'rejected') throw stop.reason;
}

/**
 * The sources as the one backend the gate has. A call goes to the source that listed its tool at startup: the name is
 * looked up, never taken apart.
 */
export function backendOf(running: readonly RunningSource[]): Required<ToolBackend> {
  const owners = new Map(running.flatMap(({ backend, toolDefinitions }) => toolDefinitions.map(({ name }) => [name, backend] as const)));
  let closing: Promise<void> | undefined;
  return Object.freeze({
    call: async (...call: Parameters<ToolBackend['call']>) => {
      const owner = owners.get(call[0]);
      // The gate only forwards names of its snapshot, which is made of these same lists.
      if (owner === undefined) throw new Error('MCPack: internal: a tool that no source lists.');
      return owner.call(...call);
    },
    close: () => (closing ??= stopSources(running)),
  });
}
