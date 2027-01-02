/** The busy test's deployment as the run sees it: its folder, its copies, their callers and the approver. */
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createWriteStream, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { createApproverClient } from '../../../src/approver/client.js';
import type { ApproverClient } from '../../../src/approver/client.js';
import { JOURNAL_FILE } from '../../../src/journal/file-store.js';
import { KEY_PURPOSES } from '../../../src/keys/provider.js';
import { loadManifest, manifestToolEntry } from '../../../src/manifest/manifest.js';
import { LineClientTransport } from '../../support/line-transport.js';
import type { Caller } from './load.js';
import { RULEBOOK, UPSTREAM_ID, clock } from './rules.js';
import { TOOLS } from './tool-server.mjs';

/** How the gate reaches the tool server: the entry of `config.upstreams`, the folder of the server's code, and how to stop it. */
export interface Link {
  readonly upstream: object;
  readonly code: string;
  /** This link loses answers, so a run must have met that. */
  readonly drops?: true;
  stop(): Promise<void>;
}
export interface CopyConfig {
  readonly upstream: object;
  readonly upstreamCode: string;
  readonly keys: string;
  readonly token: string;
  readonly journal: string;
  readonly manifest: { readonly file: string; readonly hash: string };
  readonly plant?: string;
}
export type CopyMessage =
  | { readonly kind: 'ready' }
  /** `unsent`: records of evidence that the sink hasn't acknowledged. `live`: memory in use after a collection, when asked for. */
  | { readonly kind: 'sample'; readonly rss: number; readonly compactions: number; readonly unsent: number; readonly live?: number }
  /** For this long, on `clock`, the copy had no time for anything new. */
  | { readonly kind: 'stall'; readonly from: number; readonly to: number };
/** One look at a copy: when, and its memory. */
export interface MemorySample {
  readonly copy: number;
  readonly at: number;
  readonly rss: number;
}
export interface Stall {
  readonly copy: number;
  readonly from: number;
  readonly to: number;
}

/** What the run changes on the wire for the self-test: a message that is not returned is never answered. */
export type WireFault = (message: unknown) => unknown;

export interface Deployment {
  readonly callers: readonly Caller[];
  readonly approver: ApproverClient;
  readonly drops: boolean;
  readonly folders: { readonly arrived: string; readonly journal: string; readonly evidence: string };
  readonly memory: readonly MemorySample[];
  readonly stalls: readonly Stall[];
  /** The size of the journal's file, read four times a second. */
  readonly journal: readonly { readonly at: number; readonly size: number }[];
  compactions(): number;
  /** The most records of evidence that a copy still has to send. */
  unsent(): number;
  /** Each copy's memory in use, after a collection. */
  measure(): Promise<readonly number[]>;
  /** The `leak` fault: the first copy takes 320 MiB and keeps it. */
  leak(): void;
  stop(): Promise<void>;
}

/** Long enough for a start and for a stop that still has to send its evidence. */
const PHASE_MS = 180_000;

const exited = (child: ChildProcess, ms: number): Promise<number | null> =>
  new Promise((resolve, reject) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve(child.exitCode);
    const timer = setTimeout(() => (child.kill('SIGKILL'), reject(new Error('a copy did not stop in time'))), ms);
    child.once('exit', (code) => (clearTimeout(timer), resolve(code)));
  });

export async function deploy(root: string, link: (folder: string, plant?: string) => Promise<Link>, options: { readonly copies: number; readonly plant?: string; readonly wire?: WireFault }): Promise<Deployment> {
  const [arrived, journal] = [join(root, 'arrived'), join(root, 'journal')];
  mkdirSync(arrived, { recursive: true, mode: 0o700 });
  const write = (name: string, text: string): string => (writeFileSync(join(root, name), text, { mode: 0o600 }), join(root, name));
  const token = randomBytes(32).toString('base64url');
  const manifest = write('manifest.json', JSON.stringify({
    mcpackManifest: 1,
    deployment: { id: 'busy', generation: 1 },
    // The arguments are in the records, so that the judge finds each call by the name its caller gave it.
    evidence: { profile: 'raw' },
    rulebook: RULEBOOK,
    tools: TOOLS.map((tool) => manifestToolEntry(tool as never, UPSTREAM_ID)),
  }));
  const keys = write('keys.json', JSON.stringify(Object.fromEntries(KEY_PURPOSES.map((purpose) => [purpose, { active: { id: `busy-${purpose}`, key: randomBytes(32).toString('base64url') } }]))));
  const server = await link(arrived, options.plant);
  const config: CopyConfig = { upstream: server.upstream, upstreamCode: server.code, keys, token: write('token', token), journal, manifest: { file: manifest, hash: loadManifest(manifest).hash }, ...(options.plant === undefined ? {} : { plant: options.plant }) };

  const memory: MemorySample[] = [];
  const stalls: Stall[] = [];
  const compactions: number[] = [];
  const unsent: number[] = [];
  const measured: ((live: number) => void)[] = [];
  const children: ChildProcess[] = [];
  const callers: Caller[] = [];
  let stopping = false;
  for (let copy = 0; copy < options.copies; copy += 1) {
    const child = spawn(process.execPath, ['--expose-gc', '--disable-warning=ExperimentalWarning', '--import', 'tsx', fileURLToPath(new URL('./copy.ts', import.meta.url)), JSON.stringify(config)], { stdio: ['pipe', 'pipe', 'pipe', 'ipc'] });
    children.push(child);
    let stderr = '';
    child.stderr!.on('data', (chunk: Buffer) => (stderr = (stderr + String(chunk)).slice(-4_000)));
    child.stderr!.pipe(createWriteStream(join(root, `copy-${copy}.stderr`), { mode: 0o600 }));
    // A caller may still ask while a copy stops: it gets no answer, which is what it is told.
    child.stdin!.on('error', () => undefined);
    await new Promise<void>((resolve, reject) => {
      child.on('message', (message: CopyMessage) => {
        if (message.kind === 'ready') return resolve();
        if (message.kind === 'stall') return void stalls.push({ copy, from: message.from, to: message.to });
        memory.push({ copy, at: clock(), rss: message.rss });
        [compactions[copy], unsent[copy]] = [message.compactions, message.unsent];
        if (message.live !== undefined) measured[copy]!(message.live);
      });
      child.once('exit', (code, signal) => {
        reject(new Error(`copy ${copy} stopped while it started (${signal ?? code}):\n${stderr}`));
        measured[copy]?.(0);
        if (!stopping) console.error(`copy ${copy} stopped by itself (${signal ?? code})`);
      });
    });
    const transport = new LineClientTransport(child.stdout as Readable, child.stdin as Writable);
    const client = new Client({ name: `busy-caller-${copy}`, version: '1.0.0' });
    await client.connect(transport as never);
    const wire = options.wire;
    if (wire !== undefined) {
      const inner = transport.onmessage!;
      transport.onmessage = (message) => {
        const passed = wire(message);
        if (passed !== undefined) inner(passed);
      };
    }
    callers.push(async (name, args, timeout) => {
      const { content, isError } = (await client.callTool({ name, arguments: args }, { timeout })) as { content: { text?: string }[]; isError?: boolean };
      return { text: content[0]?.text ?? '', isError: isError === true };
    });
  }
  const sizes: { at: number; size: number }[] = [];
  const look = (): void => void sizes.push({ at: clock(), size: statSync(join(journal, JOURNAL_FILE), { throwIfNoEntry: false })?.size ?? 0 });
  const watching = setInterval(look, 250);
  return {
    callers,
    approver: createApproverClient({ journal, token }),
    drops: server.drops === true,
    folders: { arrived, journal, evidence: join(journal, 'evidence') },
    memory,
    stalls,
    journal: sizes,
    compactions: () => compactions.reduce((sum, n) => sum + (n ?? 0), 0),
    unsent: () => Math.max(...unsent),
    measure: () => Promise.all(children.map((child, copy) => new Promise<number>((done) => ((measured[copy] = done), child.connected ? child.send('measure') : done(0))))),
    leak: () => void children[0]!.send('leak'),
    stop: async () => {
      stopping = true;
      look();
      clearInterval(watching);
      for (const child of children) if (child.connected) child.send('stop');
      const codes = await Promise.all(children.map((child) => exited(child, PHASE_MS)));
      await server.stop();
      if (codes.some((code) => code !== 0)) throw new Error(`a copy stopped with ${codes.join(', ')}`);
    },
  };
}
