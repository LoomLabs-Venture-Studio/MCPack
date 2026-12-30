/**
 * What an operator learns about a tool server that MCPack started (21D; docs/contracts.md §13.1): its entry in
 * `handle.metrics().upstreams`, and one line when it has gone. Nothing here holds its command, its environment or any
 * of its words.
 *
 * @since v2.0 (Phase 21)
 */
import type { CallToolResult } from '@modelcontextprotocol/server';
import { isNoAnswer, isNotSent } from './backend.js';
import type { UpstreamMetrics } from './http-monitor.js';

export class StdioMonitor {
  readonly #counts = { answered: 0, notSent: 0, unknown: 0 };
  readonly #name: string;
  readonly #log: (line: string) => void;
  #gone: 'exited' | 'no longer takes calls' | undefined;
  /** Set once the gate serves: before that, a server that goes is a refused start. */
  #serving: { readonly tools: number; readonly stopping: () => boolean } | undefined;

  constructor(id: string, log: (line: string) => void) {
    this.#name = `MCPack: upstream ${JSON.stringify(id)}`;
    this.#log = log;
  }

  /** The gate serves this server's `tools`. `stopping` says whether it has begun to stop: a server that goes then is no news. */
  serving(tools: number, stopping: () => boolean): void {
    this.#serving = { tools, stopping };
    this.#say();
  }

  /** For the transport's `onGone`, which tells it once. */
  readonly onGone = (exited: boolean): void => {
    this.#gone = exited ? 'exited' : 'no longer takes calls';
    this.#say();
  };

  /** Counts one `tools/call` by what the gate records of it, so the two agree. */
  counted(result: CallToolResult): CallToolResult {
    this.#counts[isNotSent(result) !== undefined ? 'notSent' : isNoAnswer(result) ? 'unknown' : 'answered']++;
    return result;
  }

  metrics(): UpstreamMetrics {
    const { answered, notSent, unknown } = this.#counts;
    return { transport: 'stdio', state: this.#gone === undefined ? 'serving' : 'exited', answered, refused: 0, notSent, unknown, sessions: 0, withheld: 0 };
  }

  #say(): void {
    if (this.#gone === undefined || this.#serving === undefined || this.#serving.stopping()) return;
    const { tools } = this.#serving;
    try {
      this.#log(`${this.#name} ${this.#gone}; its ${tools === 1 ? '1 tool is' : `${tools} tools are`} answered as not sent until a restart.`);
    } catch {
      // A log that fails changes no call.
    }
  }
}
