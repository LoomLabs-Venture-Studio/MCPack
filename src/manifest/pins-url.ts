/**
 * `mcpack manifest pins --url` (21B contracts §7.1): the pins of a remote server's tools. The URL, the headers and the
 * files are judged by proxy mode's own functions (`http-upstream.ts`), and the list is read over its own transport
 * (`listHttpTools`), so there is one set of rules. No message repeats what was typed, except a file's path (§1.4).
 *
 * @since v2.0 (Phase 21)
 */
import { listHttpTools, HttpListError } from '../http-backend.js';
import { loadClientClass } from '../backend.js';
import {
  HEADERS_MAX,
  SECRET_HEADERS_MAX,
  bare,
  checkHeaderName,
  isPath,
  readHttpUpstreamFiles,
  readPlainHeader,
  readSecretHeader,
  readUrl,
} from '../http-upstream.js';
import type { HttpUpstream, HttpUpstreamFiles } from '../http-upstream.js';
import { manifestToolPins } from './manifest.js';
import type { PinsOutcome } from './pins.js';

/** The longest silence an exchange may have: `--timeout-ms` limits the whole run, so this never ends one first. */
const PINS_IDLE_MS = 3_600_000;

const PEER_MISSING =
  'manifest pins --url needs the optional peer dependency @modelcontextprotocol/client. Install it with: npm install @modelcontextprotocol/client';

/** The command line's values for this form, as typed. */
export interface UrlPinsArgs {
  readonly upstream: string;
  readonly url: string;
  readonly bearer?: string;
  readonly secretHeaders: readonly string[];
  readonly headers: readonly string[];
  readonly caFile?: string;
}

/** A shared check's refusal, naming the option where the configuration's refusal names its entry. */
function named<T>(at: string, check: () => T): T {
  try {
    return check();
  } catch (error: unknown) {
    const text = (error as Error).message
      // `checkHeaderName` names the option itself: its own words for the entry give way to `at`.
      .replace(/^MCPack: --[a-z-]+ (entry \d+ |(?=can't ))/, `${at} `)
      .replace(/^MCPack: /, '')
      .replace('name it in secretHeaders', 'name its file with --secret-header or --bearer')
      .replace('name it in secretHeaders', 'name its file with --secret-header or --bearer');
    throw new Error(text);
  }
}

/** `<Name>=<rest>`, split at the first `=`; `undefined` without one. */
function assignment(typed: string): { name: string; rest: string } | undefined {
  const at = typed.indexOf('=');
  return at < 0 ? undefined : { name: typed.slice(0, at), rest: typed.slice(at + 1) };
}

/**
 * The entry proxy mode would validate, from the options; or the first usage error. Reads no file and sends nothing.
 */
export function urlUpstream(args: UrlPinsArgs): { readonly upstream: HttpUpstream } | { readonly problem: string } {
  try {
    const url = named('--url', () => readUrl(args.url, 'MCPack: --url'));
    const given = new Set<string>();
    const secretHeaders: HttpUpstream['secretHeaders'][number][] = [];
    const headers: HttpUpstream['headers'][number][] = [];

    /** One secret header, named `at` in a refusal; `file` and `scheme` are what was typed. */
    const secret = (at: string, name: string, file: string, scheme: string | undefined, index: number): void => {
      named(at, () => checkHeaderName(name, index, '--secret-header', given));
      secretHeaders.push(named(at, () => readSecretHeader(name, scheme === undefined ? { file } : { file, scheme }, `MCPack: ${at}`)));
    };
    if (args.bearer !== undefined) secret('--bearer', 'Authorization', args.bearer, 'Bearer', 1);
    args.secretHeaders.forEach((typed, i) => {
      const at = `--secret-header (number ${i + 1})`;
      if (secretHeaders.length >= SECRET_HEADERS_MAX) {
        throw new Error(`${at} is one too many: at most ${SECRET_HEADERS_MAX} secret headers, --bearer included.`);
      }
      const parts = assignment(typed);
      if (parts === undefined) throw new Error(`${at} must be <Name>[:<scheme>]=<file>.`);
      const colon = parts.name.indexOf(':');
      const name = colon < 0 ? parts.name : parts.name.slice(0, colon);
      secret(at, name, parts.rest, colon < 0 ? undefined : parts.name.slice(colon + 1), i + 1);
    });
    args.headers.forEach((typed, i) => {
      const at = `--header (number ${i + 1})`;
      if (i >= HEADERS_MAX) throw new Error(`${at} is one too many: at most ${HEADERS_MAX} --header options.`);
      const parts = assignment(typed);
      if (parts === undefined) throw new Error(`${at} must be <Name>=<value>.`);
      named(at, () => checkHeaderName(parts.name, i + 1, '--header', given));
      headers.push(named(at, () => readPlainHeader(parts.name, parts.rest, `MCPack: ${at}`)));
    });
    if (args.caFile !== undefined && !isPath(args.caFile)) {
      throw new Error('--ca must be an absolute path of at most 4,096 bytes, without NUL or a lone surrogate.');
    }
    if (secretHeaders.length > 0 && process.platform === 'win32') {
      throw new Error("--bearer and --secret-header are POSIX only; on Windows a file's mode and owner don't say who can read it.");
    }
    return {
      upstream: bare({
        id: args.upstream,
        transport: 'http' as const,
        url,
        headers: Object.freeze(headers),
        secretHeaders: Object.freeze(secretHeaders),
        ...(args.caFile === undefined ? {} : { caFile: args.caFile }),
        idleTimeoutMs: PINS_IDLE_MS,
      }),
    };
  } catch (error: unknown) {
    return { problem: (error as Error).message };
  }
}

/**
 * Read the files, list the server's tools and pin them. `io`: a file, the connection, the certificate, a redirect, an
 * HTTP status or the time limit; `invalid`: what the server answered can't be pinned.
 */
export async function pinsFromUrl(
  upstream: HttpUpstream,
  timeoutMs: number,
  importClient?: () => Promise<unknown>,
): Promise<PinsOutcome> {
  const message = (error: unknown): string => (error as Error).message.replace(/^MCPack: /, '');
  let clientClass;
  try {
    clientClass = await loadClientClass(importClient, PEER_MISSING);
  } catch {
    return { status: 'io', message: PEER_MISSING };
  }
  let files: HttpUpstreamFiles;
  try {
    files = readHttpUpstreamFiles(upstream);
  } catch (error: unknown) {
    return { status: 'io', message: message(error) };
  }
  try {
    const tools = await listHttpTools(upstream, files, { identity: { name: 'mcpack-proxy', version: '0.0.0' }, timeoutMs, clientClass });
    try {
      return { status: 'ok', upstream: upstream.id, tools: manifestToolPins(tools, upstream.id) };
    } catch (error: unknown) {
      return { status: 'invalid', message: `the upstream's tools can't be pinned: ${message(error)}` };
    }
  } catch (error: unknown) {
    if (!(error instanceof HttpListError)) throw error;
    return { status: error.status, message: message(error) };
  } finally {
    for (const read of files.secretHeaders) read.bytes.fill(0);
    files.caBytes?.fill(0);
  }
}
