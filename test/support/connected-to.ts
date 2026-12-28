/** Where a test's TLS connections seem to lead (21B contracts §5.3): the fault server is always on this machine. */
import { TLSSocket } from 'node:tls';

/** An address of another machine. */
export const ELSEWHERE = '203.0.113.7';

/**
 * The address every TLS connection reports as its server's, until `undefined` is given: then its real one again. Its own
 * is no loopback address meanwhile. A file that uses it calls `connectedTo(undefined)` after each test.
 */
export function connectedTo(address: string | undefined): void {
  const reported = { remoteAddress: address, localAddress: '198.51.100.9' };
  for (const [name, value] of Object.entries(reported)) {
    if (address === undefined) delete (TLSSocket.prototype as unknown as Record<string, unknown>)[name];
    else Object.defineProperty(TLSSocket.prototype, name, { get: () => value, configurable: true });
  }
}
