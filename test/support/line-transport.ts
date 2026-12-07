import { PassThrough } from 'node:stream';
import type { Readable, Writable } from 'node:stream';

// ─── Line client transport ─────────────────────────────────────────────────────

/**
 * Client side of newline-delimited JSON-RPC over two streams, as a stdio client
 * speaks it. Both the SDK 2.x `Client` and the SDK 1.x `Client` accept it as their
 * `Transport`, so tests drive MCPack's stdio transport in process (no child process,
 * so coverage counts). Test-only; MCPack's own reader is `MCPackStdioTransport`.
 *
 * @since v2.0 (Phase 17)
 */
export class LineClientTransport {
  onmessage?: (message: any, extra?: unknown) => void;
  onclose?: () => void;
  onerror?: (error: Error) => void;
  private pending = '';
  private closed = false;

  constructor(
    private readonly input: Readable,
    private readonly output: Writable,
  ) {}

  async start(): Promise<void> {
    this.input.setEncoding('utf8');
    this.input.on('data', (text: string) => {
      const lines = (this.pending + text).split('\n');
      this.pending = lines.pop() ?? '';
      for (const line of lines) {
        try {
          this.onmessage?.(JSON.parse(line));
        } catch (error) {
          this.onerror?.(error as Error);
        }
      }
    });
    this.input.on('end', () => void this.close());
  }

  async send(message: unknown): Promise<void> {
    this.output.write(JSON.stringify(message) + '\n');
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.output.end();
    this.onclose?.();
  }
}

/**
 * Two `PassThrough` pipes and a client on their far ends: give `serverInput` and
 * `serverOutput` to the server transport, and `client` to an SDK `Client`.
 *
 * @since v2.0 (Phase 17)
 */
export function createStdioPair(): { serverInput: PassThrough; serverOutput: PassThrough; client: LineClientTransport } {
  const serverInput = new PassThrough();
  const serverOutput = new PassThrough();
  return { serverInput, serverOutput, client: new LineClientTransport(serverOutput, serverInput) };
}
