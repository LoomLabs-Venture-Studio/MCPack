/**
 * What enforce mode checks of a remote tool server (Phase 21B contracts §5.1, §5.3), so that a server an agent could
 * call without the gate isn't taken for a protected one: the login test at startup, the address rule on every
 * connection, and the two operator lines of §7.6 that go with them. Watch mode uses none of it.
 *
 * This file never holds the credential: the login test's requests are made from the configuration's header names and
 * schemes alone.
 *
 * @since v2.0 (Phase 21)
 */
import { randomBytes } from 'node:crypto';
import { BlockList, isIP } from 'node:net';
import type { Socket } from 'node:net';
import { networkInterfaces } from 'node:os';
import type { SecureContext } from 'node:tls';
import type { JSONRPCMessage } from '@modelcontextprotocol/server';
import type { HttpUpstream } from './http-upstream.js';
import { UpstreamHttpTransport, UpstreamUnknownError } from './transport/upstream-http.js';

/** The first line of §7.6: printed at every start in enforce mode, before anything is sent to the server. */
export function remoteServerLine(id: string): string {
  return `MCPack: upstream ${JSON.stringify(id)} is a remote server: MCPack can't see what code it runs, or whether an agent can call it without the gate. See docs/enforce-mode.md.`;
}

/** The two requests of the login test, in order, by what a server that lets one in didn't refuse. */
const REQUESTS = ['without a credential', 'with a wrong credential'] as const;

/** One of them in all, its connection included (§2.6): then it counts as one that got no answer. */
export const LOGIN_REQUEST_MS = 10_000;

/** An address without its zone, and its family. `BlockList.check` answers false for what is no address, so this throws. */
function parsed(address: string | undefined): [string, 'ipv4' | 'ipv6'] {
  const bare = (address ?? '').replace(/%.*$/s, '');
  const family = isIP(bare);
  if (family === 0) throw new Error('MCPack: the connection has no address.');
  return [bare, family === 6 ? 'ipv6' : 'ipv4'];
}

/**
 * Whether a connection leads to this machine (§5.3): its remote address is a loopback address, unspecified, the
 * socket's own local address, or an address of a network interface, read now; or its local address is a loopback
 * address, which the system gives only to a connection that stays here, also to an address that Node doesn't list.
 * `BlockList` compares an IPv4 address written as IPv6 (`::ffff:127.0.0.1`) as IPv4. It judges the address the socket is
 * connected to, never a name. Throws when there is no address to judge: `allowPeer`'s caller then ends the exchange with
 * nothing written.
 */
export function isOnThisMachine({ remoteAddress, localAddress }: Pick<Socket, 'remoteAddress' | 'localAddress'>): boolean {
  const [remote, local] = [parsed(remoteAddress), parsed(localAddress)];
  const own = new BlockList();
  own.addSubnet('127.0.0.0', 8, 'ipv4');
  own.addAddress('::1', 'ipv6');
  if (own.check(...local)) return true;
  own.addAddress(...local);
  for (const address of ['0.0.0.0', '::']) own.addAddress(...parsed(address));
  for (const addresses of Object.values(networkInterfaces())) for (const { address } of addresses ?? []) own.addAddress(...parsed(address));
  return own.check(...remote);
}

export interface LoginGuardOptions {
  /** As the real sessions': the TLS context, the name and version the client sends, the protocol versions (the first is offered). */
  readonly secureContext: SecureContext;
  readonly identity: { readonly name: string; readonly version: string };
  readonly protocolVersions: readonly [string, ...string[]];
  /** The operator log. */
  readonly log: (line: string) => void;
  /** Where the server's entry is in the configuration, for a refusal; default `config.upstreams[0]`. */
  readonly entry?: string;
}

/** The login test and the address rule for one upstream: one for all its sessions. Made once per start, in enforce mode only. */
export class LoginGuard {
  readonly #upstream: HttpUpstream;
  readonly #options: LoginGuardOptions;
  /** The request that wasn't refused, or that got no answer; undefined once the server has refused both. */
  #open: (typeof REQUESTS)[number] | undefined = REQUESTS[0];
  /** The first request that wasn't refused on this machine; undefined once both were refused here, not elsewhere. */
  #openHere: (typeof REQUESTS)[number] | undefined = REQUESTS[0];
  /** The address rule ended a connection. */
  #blocked = false;
  #warned = false;
  #stopped = false;
  #testing: UpstreamHttpTransport | undefined;

  constructor(upstream: HttpUpstream, options: LoginGuardOptions) {
    this.#upstream = upstream;
    this.#options = options;
  }

  /**
   * The address rule (§2.1 step 2), asked for every connection of every real session, the first and the later ones, once
   * its certificate is trusted and before anything is written: unless the login test passed on this machine, none may
   * lead here. A pass elsewhere says nothing about a server here: the name may lead to another one by now.
   */
  readonly allowPeer = (socket: Socket): boolean => {
    if (this.#openHere === undefined || !isOnThisMachine(socket)) return true;
    this.#blocked = true;
    return false;
  };

  /**
   * The login test: two `initialize` requests, one after the other, with the plain headers; the first without the
   * secret headers, the second with a random value in each. A server that answers 401 or 403 to both passes. The first
   * that isn't refused, or gets no answer within {@link LOGIN_REQUEST_MS}, ends the test: on this machine it refuses the
   * start, elsewhere it prints the operator line. Without `secretHeaders` nothing is sent, and the server counts as one
   * that didn't refuse.
   */
  async test(): Promise<void> {
    if (this.#upstream.secretHeaders.length === 0) return;
    let openHere: (typeof REQUESTS)[number] | undefined;
    for (const request of REQUESTS) {
      this.#open = request;
      const { refused, here } = await this.#knock(request);
      if (this.#stopped) throw new Error('MCPack: the login test was stopped.');
      if (refused) {
        // The two may lead to different machines.
        if (here !== true) openHere ??= request;
        continue;
      }
      if (here === true) throw this.#refusal();
      // Without a connection there was no address to judge: the real session's decides.
      if (here === false) this.#warn();
      return;
    }
    this.#open = undefined;
    this.#openHere = openHere;
  }

  /** Once the real session has opened: the operator line for a server that didn't refuse, if it isn't printed yet. */
  opened(): void {
    if (this.#open !== undefined) this.#warn();
  }

  /** The start is refused: ends a login request under way, without waiting for it. */
  stop(): void {
    this.#stopped = true;
    void this.#testing?.endSession();
  }

  /** The refusal when the address rule ended a connection of the start, whatever that made fail; else undefined. */
  refusal(): Error | undefined {
    return this.#blocked ? this.#refusal() : undefined;
  }

  #warn(): void {
    if (this.#warned) return;
    this.#warned = true;
    this.#options.log(
      `MCPack: upstream ${JSON.stringify(this.#upstream.id)} didn't refuse a request ${this.#open}: an agent that can reach it may be able to go around the gate. See docs/enforce-mode.md.`,
    );
  }

  #refusal(): Error {
    const why =
      this.#upstream.secretHeaders.length === 0
        ? `${this.#options.entry ?? 'config.upstreams[0]'}.secretHeaders isn't given`
        : `didn't refuse a request ${this.#open ?? this.#openHere} (it must answer HTTP 401 or 403)`;
    return new Error(
      `MCPack: upstream ${JSON.stringify(this.#upstream.id)} runs on this machine and ${why}: any local user, an agent included, could call it without the gate. See docs/enforce-mode.md.`,
    );
  }

  /** One login request on a transport of its own, and the `DELETE` for a session it opened. */
  async #knock(request: (typeof REQUESTS)[number]): Promise<{ refused: boolean; here: boolean | undefined }> {
    const { url, headers, secretHeaders, idleTimeoutMs } = this.#upstream;
    const { secureContext, identity, protocolVersions } = this.#options;
    const [protocolVersion] = protocolVersions;
    let here: boolean | undefined;
    const transport = new UpstreamHttpTransport({
      url,
      headers,
      secretHeaders:
        request === REQUESTS[0] ? [] : secretHeaders.map(({ name, scheme }) => ({ name, scheme, value: randomBytes(32).toString('hex') })),
      // Not the IDs of the real sessions: the one it gets would stay among them, and an answer that contains it would be
      // withheld. A session opened without the credential has nothing to protect.
      shared: { secureContext },
      idleTimeoutMs,
      // Only judged here: the login test is what may be sent to this machine. The `DELETE` has a connection of its own,
      // which may lead elsewhere: that takes back nothing.
      allowPeer: (socket) => {
        here = isOnThisMachine(socket) || here === true;
        return true;
      },
    });
    this.#testing = transport;
    // The `DELETE` names the offered version, or a newer one that the server answered. A server at 2025-03-26 doesn't
    // read that header: it came with 2025-06-18.
    let agreed = protocolVersion;
    transport.onmessage = (message) => {
      const answered = (message as { result?: { protocolVersion?: unknown } | null }).result?.protocolVersion;
      agreed = protocolVersions.find((version) => version === answered && version > protocolVersion) ?? agreed;
    };
    await transport.start();
    const limit = setTimeout(() => void transport.close(), LOGIN_REQUEST_MS);
    const initialize: JSONRPCMessage = { jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion, capabilities: {}, clientInfo: { ...identity } } };
    const status = await transport.send(initialize).then(
      () => 200,
      (error: unknown) => (error instanceof UpstreamUnknownError ? error.status : undefined),
    );
    clearTimeout(limit);
    transport.setProtocolVersion(agreed);
    await transport.endSession();
    return { refused: status === 401 || status === 403, here };
  }
}
