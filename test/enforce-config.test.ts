/**
 * 21A-09a: the mode as a configuration choice (contracts draft §0.3, S1, A-25), `config.enforce`'s shape and bounds
 * (§1.2), the enforce check's stub registry and its internal seam (§1.10), admission in both modes (§2.9, A-7), and the
 * rule that no public option, environment variable or flag lets a same-user deployment enforce (Q2 (a)).
 */
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createBuildBackend } from '../src/backend.js';
import { CHECK_IDS, runEnforceCheck } from '../src/enforce/check.js';
import type { EnforceCheckId } from '../src/enforce/check.js';
import { enforceFailText } from '../src/enforce/report.js';
import { CONFIG_MODE_REFUSAL, ENFORCE_LIMITS, modeOf, readEnforceConfig } from '../src/enforce/config.js';
import { createMCPackProxy, startProxy } from '../src/proxy.js';
import { createMCPackServer } from '../src/build.js';
import { mcpack } from '../src/wrap.js';
import { Server } from '@modelcontextprotocol/server';
import { assemble, servingSurface } from '../src/serve.js';
import { createMemoryStateStore } from '../src/state/memory-store.js';
import type { StateStore } from '../src/state/store.js';
import { createTestMemoryStateStore } from '../src/state/test-only.js';
import type { MCPackConfig, MCPackProxyConfig } from '../src/types.js';
import type { EnforceIo } from '../src/enforce/io.js';
import { HEALTHY_IO, degraded, enforceFixture, enforcing } from './support/enforce.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const TOOLS = [{ name: 'list_payments', description: 'List payments', inputSchema: { type: 'object' as const } }];
const input = () => ({ ...createBuildBackend(TOOLS.map((tool) => ({ ...tool, handler: () => 'ok' }))), serverInfo: { name: 'enf', version: '1.0.0' } });
const reading = (value: unknown) => () => readEnforceConfig(value);
const withLauncher = (over: Record<string, unknown>) => ({ ...enforceFixture(), launcher: { ...enforceFixture().launcher, ...over } });
const withEnv = (env: Record<string, string>) => withLauncher({ env });
const startupError = (config: MCPackConfig, extra: object = {}): string | undefined => {
  try {
    assemble(config, { ...input(), store: createTestMemoryStateStore(), ...extra }).handle.destroy();
  } catch (error: unknown) {
    return (error as Error).message;
  }
  return undefined;
};

describe('EN-9a: the mode is derived from config.enforce and nothing else (S1)', () => {
  it('config.enforce given is enforce; not given is watch; there is no third state', () => {
    expect(modeOf({})).toBe('watch');
    expect(modeOf({ enforce: undefined })).toBe('watch');
    expect(modeOf({ enforce: enforceFixture() })).toBe('enforce');
    const watch = assemble({ allowAll: true }, input());
    expect(watch.mode).toBe('watch');
    watch.handle.destroy();
    const [config, withSeam] = enforcing({ allowAll: true }, input());
    const enforce = assemble(config, withSeam);
    expect(enforce.mode).toBe('enforce');
    enforce.handle.destroy();
  });

  it('config.enforce: null or false is a malformed config.enforce, never watch by accident', () => {
    for (const value of [null, false, 0, '', 'on', []]) {
      expect(startupError({ allowAll: true, enforce: value } as unknown as MCPackConfig)).toMatch(/config\.enforce must be an object/);
    }
  });

  it('config.mode, whatever its value, is refused with the fixed text (A-25), in all three modes of use', async () => {
    for (const mode of ['enforce', 'watch', 'audit', undefined, null, 1]) {
      expect(startupError({ allowAll: true, mode } as unknown as MCPackConfig)).toBe(CONFIG_MODE_REFUSAL);
    }
    expect(CONFIG_MODE_REFUSAL).toBe(
      'MCPack: config.mode is gone in 2.0: give config.enforce to enforce; without it, MCPack runs in watch mode. See docs/enforce-mode.md.',
    );
    const tool = { name: 'ping', description: 'Ping', inputSchema: { type: 'object' as const }, handler: () => 'pong' };
    await expect(createMCPackServer({ name: 'n', version: '1', allowAll: true, mode: 'enforce', tools: [tool] } as unknown as Parameters<typeof createMCPackServer>[0])).rejects.toThrow(CONFIG_MODE_REFUSAL);
    const wrapped = new Server({ name: 'test-server', version: '1.0.0' }, { capabilities: { tools: {} } });
    wrapped.setRequestHandler('tools/list', async () => ({ tools: [{ name: 'ping', inputSchema: { type: 'object' } }] as never }));
    wrapped.setRequestHandler('tools/call', async () => ({ content: [{ type: 'text', text: 'pong' }] }));
    await expect(mcpack(wrapped, { allowAll: true, mode: 'watch' } as unknown as Parameters<typeof mcpack>[1])).rejects.toThrow(CONFIG_MODE_REFUSAL);
    await expect(
      createMCPackProxy({ allowAll: true, mode: 'watch', upstreams: [{ id: 'u', command: '/nonexistent/mcpack-test' }] } as unknown as Parameters<typeof createMCPackProxy>[0]),
    ).rejects.toThrow(CONFIG_MODE_REFUSAL);
  });
});

describe('EN-9b: config.enforce is read once, in both modes, and every bound of draft §1.2 is held', () => {
  it('a valid one is read into a frozen copy (the declaration statements as given)', () => {
    const read = readEnforceConfig(enforceFixture())!;
    expect(read.launcher.wrapper).toBe('/opt/mcpack-test/launch');
    expect(Object.isFrozen(read) && Object.isFrozen(read.launcher) && Object.isFrozen(read.launcher.command) && Object.isFrozen(read.launcher.env)).toBe(true);
    expect(read.declaration).toMatchObject({ noAgentRunsAsGateUser: true });
    expect(readEnforceConfig(undefined)).toBeUndefined();
  });

  it('every bound is checked in both modes (watch with no seam refuses the same)', () => {
    const bad = { ...enforceFixture(), launcher: { ...enforceFixture().launcher, cwd: 'relative' } };
    expect(startupError({ allowAll: true, enforce: bad } as MCPackConfig)).toMatch(/^MCPack: config\.enforce\.launcher\.cwd must be an absolute path/);
    const [config, withSeam] = enforcing({ allowAll: true, enforce: bad }, input());
    expect(() => assemble(config, withSeam)).toThrow(/^MCPack: config\.enforce\.launcher\.cwd must be an absolute path/);
  });

  it('unknown keys are refused, at the top, in launcher and in declaration', () => {
    expect(reading({ ...enforceFixture(), extra: 1 })).toThrow(/config\.enforce has the unknown key "extra"/);
    expect(reading(withLauncher({ shell: '/bin/sh' }))).toThrow(/config\.enforce\.launcher has the unknown key "shell"/);
    expect(reading({ ...enforceFixture(), declaration: { ...enforceFixture().declaration, looksFine: true } })).toThrow(/config\.enforce\.declaration has the unknown key "looksFine"/);
  });

  it('launcher is required, and so are wrapper, cwd, command and env', () => {
    const { declaration } = enforceFixture();
    expect(reading({ declaration })).toThrow(/config\.enforce\.launcher is required/);
    for (const key of ['wrapper', 'cwd', 'command', 'env']) {
      const launcher: Record<string, unknown> = { ...enforceFixture().launcher };
      delete launcher[key];
      expect(reading({ launcher, declaration })).toThrow(new RegExp(`config\\.enforce\\.launcher\\.${key}`));
    }
  });

  it('command: 1 to 64 elements of 1 to 4,096 bytes', () => {
    expect(reading(withLauncher({ command: ['/n'] }))).not.toThrow();
    expect(reading(withLauncher({ command: Array.from({ length: 64 }, () => 'x') }))).not.toThrow();
    expect(reading(withLauncher({ command: [] }))).toThrow(/command must have 1 to 64 elements, but it has 0/);
    expect(reading(withLauncher({ command: Array.from({ length: 65 }, () => 'x') }))).toThrow(/command must have 1 to 64 elements, but it has 65/);
    expect(reading(withLauncher({ command: ['x'.repeat(4_096)] }))).not.toThrow();
    expect(reading(withLauncher({ command: ['x'.repeat(4_097)] }))).toThrow(/command\[0\] must be 1 to 4096 bytes, but it is 4097/);
    expect(reading(withLauncher({ command: [''] }))).toThrow(/command\[0\] must be 1 to 4096 bytes, but it is 0/);
    // Bytes, not characters: 2,049 two-byte characters are 4,098 bytes.
    expect(reading(withLauncher({ command: ['é'.repeat(2_049)] }))).toThrow(/but it is 4098/);
    expect(reading(withLauncher({ command: ['é'.repeat(2_048)] }))).not.toThrow();
    expect(reading(withLauncher({ command: [7] }))).toThrow(/command\[0\] must be a string/);
    expect(reading(withLauncher({ command: 'node' }))).toThrow(/command must be an array/);
  });

  it('env: at most 64 names, [A-Za-z_][A-Za-z0-9_]{0,127}, values at most 4,096 bytes, 64 KiB in all', () => {
    const names = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, index) => [`V${index}`, 'x']));
    expect(reading(withEnv(names(64)))).not.toThrow();
    expect(reading(withEnv(names(65)))).toThrow(/env must have at most 64 names, but it has 65/);
    expect(reading(withEnv({ ['A'.repeat(128)]: 'x' }))).not.toThrow();
    expect(reading(withEnv({ ['A'.repeat(129)]: 'x' }))).toThrow(/is not \[A-Za-z_\]/);
    for (const name of ['1A', 'A-B', 'A B', '', 'É', 'A=']) expect(reading(withEnv({ [name]: 'x' }))).toThrow(/is not \[A-Za-z_\]/);
    expect(reading(withEnv({ A: 'x'.repeat(4_096) }))).not.toThrow();
    expect(reading(withEnv({ A: 'x'.repeat(4_097) }))).toThrow(/env\.A must be 0 to 4096 bytes, but it is 4097/);
    expect(reading(withEnv({ A: '' }))).not.toThrow();
    expect(reading(withEnv({ A: 5 as unknown as string }))).toThrow(/env\.A must be a string/);
    expect(reading(withLauncher({ env: [] }))).toThrow(/env must be an object/);
    // 64 KiB in all, names and values: 15 values of 4,096 bytes, and one that reaches the limit exactly.
    const big = (last: number): Record<string, string> => {
      const env: Record<string, string> = {};
      for (let index = 0; index < 15; index++) env[`B${String(index).padStart(2, '0')}`] = 'x'.repeat(4_096);
      const used = Object.entries(env).reduce((sum, [name, value]) => sum + name.length + value.length, 0);
      env.Z = 'x'.repeat(65_536 - used - 1 + last);
      return env;
    };
    expect(reading(withEnv(big(0)))).not.toThrow();
    expect(reading(withEnv(big(1)))).toThrow(/env must hold at most 65536 bytes of names and values in all, but it holds 65537/);
  });

  it('every path is absolute and within 4,096 bytes: wrapper, serviceFile, cwd, paths, upstreamCode', () => {
    for (const key of ['wrapper', 'serviceFile', 'cwd']) {
      expect(reading(withLauncher({ [key]: 'relative/x' }))).toThrow(new RegExp(`launcher\\.${key} must be an absolute path`));
      expect(reading(withLauncher({ [key]: `/${'a'.repeat(4_095)}` }))).not.toThrow();
      expect(reading(withLauncher({ [key]: `/${'a'.repeat(4_096)}` }))).toThrow(/must be 1 to 4096 bytes, but it is 4097/);
    }
    expect(reading({ ...enforceFixture(), paths: ['/ok', './no'] })).toThrow(/paths\[1\] must be an absolute path/);
    // A relative path is shown, cut after 64 characters (21A-13a: the branch 21A-11 left).
    expect(reading(withLauncher({ cwd: 'relative/x' }))).toThrow('must be an absolute path, but it is "relative/x".');
    expect(reading(withLauncher({ cwd: `r${'b'.repeat(69)}` }))).toThrow(`must be an absolute path, but it is "r${'b'.repeat(63)}…".`);
    expect(reading({ ...enforceFixture(), upstreamCode: ['/ok', 'no'] })).toThrow(/upstreamCode\[1\] must be an absolute path/);
  });

  it('paths: at most 64; upstreamCode: 1 to 64', () => {
    const list = (count: number) => Array.from({ length: count }, (_, index) => `/p${index}`);
    expect(reading({ ...enforceFixture(), paths: list(64) })).not.toThrow();
    expect(reading({ ...enforceFixture(), paths: list(65) })).toThrow(/paths must have 0 to 64 elements, but it has 65/);
    expect(reading({ ...enforceFixture(), upstreamCode: list(64) })).not.toThrow();
    expect(reading({ ...enforceFixture(), upstreamCode: list(65) })).toThrow(/upstreamCode must have 1 to 64 elements, but it has 65/);
    expect(reading({ ...enforceFixture(), upstreamCode: [] })).toThrow(/upstreamCode must have 1 to 64 elements, but it has 0/);
    expect(ENFORCE_LIMITS).toMatchObject({ commandElements: 64, stringBytes: 4_096, envNames: 64, envBytes: 65_536, paths: 64, upstreamCode: 64 });
  });

  it('no lone surrogate and no NUL, in any string it reads', () => {
    expect(reading(withLauncher({ wrapper: '/opt/\ud800' }))).toThrow(/wrapper must not contain a lone surrogate/);
    expect(reading(withLauncher({ wrapper: '/opt/\u0000x' }))).toThrow(/wrapper must not contain a NUL/);
    expect(reading(withLauncher({ command: ['/n', 'a\u0000'] }))).toThrow(/command\[1\] must not contain a NUL/);
    expect(reading(withLauncher({ command: ['/n', '\udc00'] }))).toThrow(/command\[1\] must not contain a lone surrogate/);
    expect(reading(withEnv({ A: 'v\ud83d' }))).toThrow(/env\.A must not contain a lone surrogate/);
    expect(reading(withEnv({ A: 'v\u0000' }))).toThrow(/env\.A must not contain a NUL/);
    expect(reading({ ...enforceFixture(), paths: ['/a\u0000'] })).toThrow(/paths\[0\] must not contain a NUL/);
    expect(reading(withLauncher({ command: ['/n', 'ok 😀'] }))).not.toThrow();
  });

  it('declaration: known names and booleans only; a statement that is not true is the check\'s failure, not a config error', () => {
    const base = enforceFixture();
    expect(reading({ ...base, declaration: { ...base.declaration, noAgentRunsAsGateUser: false } })).not.toThrow();
    expect(readEnforceConfig({ ...base, declaration: { ...base.declaration, noAgentRunsAsGateUser: false } })!.declaration!.noAgentRunsAsGateUser).toBe(false);
    expect(reading({ launcher: base.launcher })).not.toThrow();
    expect(reading({ ...base, declaration: { ...base.declaration, noAgentRunsAsGateUser: 'yes' } })).toThrow(/declaration\.noAgentRunsAsGateUser must be true/);
    expect(reading({ ...base, declaration: { ...base.declaration, windowsSideTrusted: true } })).not.toThrow();
    expect(reading({ ...base, declaration: { ...base.declaration, windowsSideTrusted: false } })).toThrow(/windowsSideTrusted is only ever true/);
    expect(reading({ ...base, declaration: 'all' })).toThrow(/declaration must be an object/);
  });

  it('reads each own value once (a getter is not read twice) and ignores inherited keys', () => {
    let reads = 0;
    const launcher = { ...enforceFixture().launcher };
    Object.defineProperty(launcher, 'wrapper', { enumerable: true, get: () => (++reads === 1 ? '/opt/a' : 'relative') });
    expect(readEnforceConfig({ launcher, declaration: enforceFixture().declaration })!.launcher.wrapper).toBe('/opt/a');
    expect(reads).toBe(1);
    const inherited = Object.create({ launcher: enforceFixture().launcher });
    expect(reading(inherited)).toThrow(/config\.enforce\.launcher is required/);
  });
});

describe('EN-13c-8: config.enforce.declaredPrograms (board decision of 2026-12-16): its shape, its bounds, and the upstreams it names', () => {
  const PERL = { upstream: 'billing', program: '/usr/bin/perl5.38.2', code: ['/opt/billing/server.pl', '/opt/billing/lib'] };
  const declaring = (declaredPrograms: unknown) => ({ ...enforceFixture(), declaredPrograms });
  const entry = (over: Record<string, unknown>) => declaring([{ ...PERL, ...over }]);
  const at = 'config.enforce.declaredPrograms';

  it('a valid one is read into frozen copies; a config.enforce without it reads exactly as before', () => {
    const read = readEnforceConfig(declaring([PERL]))!;
    expect(read.declaredPrograms).toEqual([PERL]);
    expect(Object.isFrozen(read.declaredPrograms) && Object.isFrozen(read.declaredPrograms![0]) && Object.isFrozen(read.declaredPrograms![0]!.code)).toBe(true);
    expect(readEnforceConfig(declaring([]))!.declaredPrograms).toEqual([]);
    expect(Object.hasOwn(readEnforceConfig(enforceFixture())!, 'declaredPrograms')).toBe(false);
    expect(ENFORCE_LIMITS).toMatchObject({ declaredPrograms: 64, declaredProgramCode: 16 });
  });

  it('an entry has exactly upstream, program and code: an unknown key, a missing one or a value that isn\'t an object is refused', () => {
    expect(reading(entry({ args: ['-w'] }))).toThrow(`MCPack: ${at}[0] has the unknown key "args"; it accepts "upstream", "program", "code".`);
    expect(reading(declaring([{ program: PERL.program, code: PERL.code }]))).toThrow(`MCPack: ${at}[0].upstream must be a string, but it is undefined.`);
    expect(reading(declaring([{ upstream: 'billing', code: PERL.code }]))).toThrow(`MCPack: ${at}[0].program must be a string, but it is undefined.`);
    expect(reading(declaring([{ upstream: 'billing', program: PERL.program }]))).toThrow(`MCPack: ${at}[0].code must be an array, but it is undefined.`);
    expect(reading(declaring(['billing']))).toThrow(/^MCPack: config\.enforce\.declaredPrograms\[0\] must be an object, but it is /);
    expect(reading(declaring({ billing: PERL }))).toThrow(/^MCPack: config\.enforce\.declaredPrograms must be an array, but it is /);
    // Its key in config.enforce's own list.
    expect(reading({ ...enforceFixture(), declaredProgram: [] })).toThrow('it accepts "launcher", "paths", "upstreamCode", "declaredPrograms", "declaration".');
  });

  it('at most 64 entries, each with 1 to 16 code paths', () => {
    const entries = (count: number) => Array.from({ length: count }, (_, index) => ({ ...PERL, upstream: `u${index}` }));
    const paths = (count: number) => Array.from({ length: count }, (_, index) => `/opt/c${index}`);
    expect(reading(declaring(entries(64)))).not.toThrow();
    expect(reading(declaring(entries(65)))).toThrow(`MCPack: ${at} must have 0 to 64 elements, but it has 65.`);
    expect(reading(entry({ code: paths(16) }))).not.toThrow();
    expect(reading(entry({ code: paths(17) }))).toThrow(`MCPack: ${at}[0].code must have 1 to 16 elements, but it has 17.`);
    expect(reading(entry({ code: [] }))).toThrow(`MCPack: ${at}[0].code must have 1 to 16 elements, but it has 0.`);
  });

  it('program and code follow readPaths\' rules: absolute, 1 to 4,096 bytes, no lone surrogate, no NUL; upstream is a string within the bounds', () => {
    expect(reading(entry({ program: 'perl' }))).toThrow(`MCPack: ${at}[0].program must be an absolute path, but it is "perl".`);
    expect(reading(entry({ program: `/${'a'.repeat(4_096)}` }))).toThrow(`MCPack: ${at}[0].program must be 1 to 4096 bytes, but it is 4097.`);
    expect(reading(entry({ program: '/usr/bin/\ud800' }))).toThrow(`MCPack: ${at}[0].program must not contain a lone surrogate.`);
    expect(reading(entry({ program: '/usr/bin/perl\u0000' }))).toThrow(`MCPack: ${at}[0].program must not contain a NUL character.`);
    expect(reading(entry({ code: ['/opt/billing', 'lib'] }))).toThrow(`MCPack: ${at}[0].code[1] must be an absolute path, but it is "lib".`);
    expect(reading(entry({ code: ['/opt/\udc00'] }))).toThrow(`MCPack: ${at}[0].code[0] must not contain a lone surrogate.`);
    expect(reading(entry({ code: ['/opt/a\u0000'] }))).toThrow(`MCPack: ${at}[0].code[0] must not contain a NUL character.`);
    expect(reading(entry({ code: [7] }))).toThrow(`MCPack: ${at}[0].code[0] must be a string, but it is `);
    expect(reading(entry({ upstream: '' }))).toThrow(`MCPack: ${at}[0].upstream must be 1 to 4096 bytes, but it is 0.`);
    expect(reading(entry({ upstream: 'x'.repeat(4_097) }))).toThrow(`MCPack: ${at}[0].upstream must be 1 to 4096 bytes, but it is 4097.`);
    expect(reading(entry({ upstream: 'b\ud800' }))).toThrow(`MCPack: ${at}[0].upstream must not contain a lone surrogate.`);
    expect(reading(entry({ upstream: 7 }))).toThrow(`MCPack: ${at}[0].upstream must be a string, but it is `);
  });

  it('a duplicate upstream is a startup configuration error, with its exact message', () => {
    const twice = declaring([PERL, { ...PERL, program: '/usr/bin/perl5.36.0' }]);
    const message = `MCPack: ${at}[1].upstream names the upstream "billing" again; each upstream is declared at most once.`;
    expect(reading(twice)).toThrow(message);
    expect(startupError({ allowAll: true, enforce: twice } as MCPackConfig, { enforceIo: HEALTHY_IO })).toBe(message);
  });

  it('declaredPrograms without config.upstreams is a startup configuration error in every mode of use, with its exact message', async () => {
    const message = `MCPack: ${at} is given, but config.upstreams isn't: only a proxy upstream's program can be declared.`;
    for (const declaredPrograms of [[PERL], []]) {
      const enforce = declaring(declaredPrograms) as MCPackConfig['enforce'];
      expect(startupError({ allowAll: true, enforce }, { enforceIo: HEALTHY_IO })).toBe(message);
      await expect(startProxy({ allowAll: true, enforce } as unknown as MCPackProxyConfig, { enforceIo: HEALTHY_IO })).rejects.toThrow(message);
    }
    const wrapped = new Server({ name: 'test-server', version: '1.0.0' }, { capabilities: { tools: {} } });
    wrapped.setRequestHandler('tools/list', async () => ({ tools: [{ name: 'ping', inputSchema: { type: 'object' } }] as never }));
    await expect(mcpack(wrapped, { allowAll: true, enforce: declaring([PERL]) } as unknown as Parameters<typeof mcpack>[1])).rejects.toThrow(message);
    const tool = { name: 'ping', description: 'Ping', inputSchema: { type: 'object' as const }, handler: () => 'pong' };
    await expect(createMCPackServer({ name: 'n', version: '1', allowAll: true, enforce: declaring([PERL]), tools: [tool] } as unknown as Parameters<typeof createMCPackServer>[0])).rejects.toThrow(message);
  });

  it('an upstream that names no config.upstreams entry is a startup configuration error, before the upstream starts, with its exact message', async () => {
    const upstreams = [{ id: 'files', transport: 'stdio' as const, command: '/nonexistent/mcpack-test-upstream' }];
    const proxy = (declaredPrograms: unknown) => startProxy({ allowAll: true, enforce: declaring(declaredPrograms), upstreams } as unknown as MCPackProxyConfig, { enforceIo: HEALTHY_IO });
    await expect(proxy([PERL])).rejects.toThrow(`MCPack: ${at}[0].upstream names "billing", which is no config.upstreams entry's id.`);
    await expect(proxy([{ ...PERL, upstream: 'files' }, { ...PERL, upstream: 'File' }])).rejects.toThrow(
      `MCPack: ${at}[1].upstream names "File", which is no config.upstreams entry's id.`,
    );
    // A long name is cut after 64 characters, as a relative path is.
    await expect(proxy([{ ...PERL, upstream: 'n'.repeat(70) }])).rejects.toThrow(`names "${'n'.repeat(64)}…", which is no config.upstreams entry's id.`);
    // `upstreams` that isn't a list of entries with an `id` names nothing (readUpstreams then refuses its shape).
    const odd = (value: unknown) => startProxy({ allowAll: true, enforce: declaring([PERL]), upstreams: value } as unknown as MCPackProxyConfig, { enforceIo: HEALTHY_IO });
    await expect(odd({ id: 'billing' })).rejects.toThrow(`MCPack: ${at}[0].upstream names "billing", which is no config.upstreams entry's id.`);
    await expect(odd([7, { id: 7 }])).rejects.toThrow(`MCPack: ${at}[0].upstream names "billing", which is no config.upstreams entry's id.`);
  });
});

describe('EN-9c: the check\'s registry: every check built, and none a stub (21A-15)', () => {
  // 21A-11: a machine whose account reads all fail (the other checks keep HEALTHY_IO's answers), so the account checks fail closed whatever this machine is.
  const BLIND: EnforceIo = { ...HEALTHY_IO, platform: 'unsupported', userIds: () => 'unreadable', groupIds: () => 'unreadable', groupNames: () => 'unreadable' };
  const DECLARED = { enforce: readEnforceConfig(enforceFixture()), developerApprover: undefined };
  // 21A-11, 21A-12a, 21A-13a, 21A-13b and 21A-14 built the checks: no stub is left. HEALTHY_IO answers every check's reads, so the exact
  // texts below don't depend on this machine (test/enforce-accounts.test.ts, enforce-paths.test.ts, enforce-launcher.test.ts,
  // enforce-upstream.test.ts and enforce-sudo.test.ts judge them).
  it('every ID in §1.4\'s order, each one built: no `not built`', () => {
    expect(CHECK_IDS).toEqual(['root', 'privileges', 'ancestor_user', 'owner', 'mode', 'secrets', 'launcher', 'upstream', 'sudo', 'wsl', 'developer_approver', 'declaration']);
    const closed = runEnforceCheck({ enforce: undefined, developerApprover: {} }, BLIND);
    expect(closed.map((result) => result.id)).toEqual([...CHECK_IDS]);
    // `owner`, `mode` and `sudo` pass on HEALTHY_IO's answers, `secrets` as there is no key or credential, `upstream` as this isn't a proxy deployment; every other check fails (`launcher` as
    // config.enforce isn't given).
    expect(closed.filter((result) => result.status === 'pass').map((result) => result.id)).toEqual(['owner', 'mode', 'secrets', 'upstream', 'sudo']);
    expect(closed.filter((result) => /not built/.test(result.detail))).toEqual([]);
    expect(enforceFailText(closed)).toMatch(/^MCPack: config\.enforce is given, but the separate-OS-user check failed: root \(.+\); privileges \(.+\); ancestor_user \(.+\); launcher \(config\.enforce isn't given\); wsl/);
    const open = runEnforceCheck(DECLARED, HEALTHY_IO);
    expect(open.every((result) => result.status === 'pass')).toBe(true);
    expect(enforceFailText(open)).toBeUndefined();
  });

  it('a deployment with config.enforce and no seam fails startup with the report text; with the seam it starts', () => {
    const config = { allowAll: true, enforce: enforceFixture() };
    expect(startupError(config, { enforceIo: HEALTHY_IO })).toBe(enforceFailText(runEnforceCheck({ ...DECLARED, config }, HEALTHY_IO)));
    // No seam at all: the launcher check finds this process wasn't started as declared, whatever this machine is.
    expect(startupError(config)).toMatch(/the separate-OS-user check failed: .*launcher \(the working directory isn't config\.enforce\.launcher\.cwd\)/);
    expect(startupError(config, { enforceIo: HEALTHY_IO })).toBeUndefined();
    expect(startupError(config, { enforceIo: {} })).toMatch(/the separate-OS-user check failed/);
  });

  it('N11 (a): a deployment with neither rulebook, manifest nor risk engine runs the check only when config.enforce is given', () => {
    expect(startupError({ allowAll: true })).toBeUndefined();
    expect(startupError({ allowAll: true, enforce: enforceFixture() })).toMatch(/the separate-OS-user check failed/);
    expect(startupError({ allowAll: true, enforce: enforceFixture() }, { enforceIo: HEALTHY_IO })).toBeUndefined();
  });

  it('the check runs before anything is built: a refusal names no later problem', () => {
    // Several later refusals at once (no tools named, a bad role): the check's is the one that comes.
    const config = { roles: { r: { tools: ['nope'] } }, enforce: enforceFixture() } as MCPackConfig;
    expect(startupError(config)).toMatch(/the separate-OS-user check failed/);
  });
});

describe('EN-9d: admission is the same in both modes, so watch can\'t weaken it (§2.9, A-7)', () => {
  const durable: StateStore = { ...createMemoryStateStore(), durability: 'durable', sharing: 'host' };
  const modes: ReadonlyArray<[string, (config: MCPackConfig) => MCPackConfig, object]> = [
    ['watch', (config) => config, {}],
    ['enforce', (config) => ({ ...config, enforce: enforceFixture() }), { enforceIo: HEALTHY_IO }],
  ];

  it.each(modes)('%s: a gated deployment (a rulebook or a risk engine) with no journal and no injected store is refused', (_mode, make, extra) => {
    const engine = { name: 'e', version: '1', evaluateCall: () => ({}) } as never;
    const run = (config: MCPackConfig, more: object) => {
      try {
        assemble(make(config), { ...input(), ...extra, ...more }).handle.destroy();
      } catch (error: unknown) {
        return (error as Error).message;
      }
      return undefined;
    };
    expect(run({ allowAll: true }, { rulebook: { version: 1, tools: {} } })).toMatch(/config\.journal\.dir is required/);
    expect(run({ allowAll: true, riskEngine: engine }, {})).toMatch(/config\.journal\.dir is required/);
    expect(run({ allowAll: true, riskEngine: engine }, { store: createMemoryStateStore() })).toMatch(/in-memory state store is for tests only/);
    expect(run({ allowAll: true }, { rulebook: { version: 1, tools: {} }, store: durable })).toBeUndefined();
  });

  it.each(modes)('%s: an inline rulebook is refused unless the store is MCPack\'s test store; a risk engine needs a manifest', (_mode, make, extra) => {
    const rulebook = { version: 1, tools: {} };
    const fails = (config: MCPackConfig, store: StateStore | undefined): string | undefined => {
      try {
        assemble(make(config), { ...input(), ...extra, ...(store === undefined ? {} : { store }) }).handle.destroy();
      } catch (error: unknown) {
        return (error as Error).message;
      }
      return undefined;
    };
    expect(fails({ allowAll: true, rulebook } as MCPackConfig, durable)).toMatch(/config\.rulebook is inline, but a gate needs a sealed rulebook, in watch and enforce mode/);
    const engine = { name: 'e', version: '1', evaluateCall: () => ({}) } as never;
    expect(fails({ allowAll: true, riskEngine: engine }, durable)).toMatch(/needs a sealed|manifest/);
  });

  it.each(modes)('%s: a rulebook must cover every tool (and needs keys)', (_mode, make, extra) => {
    let message: string | undefined;
    try {
      assemble(make({ allowAll: true, rulebook: { version: 1, tools: {} } } as MCPackConfig), { ...input(), ...extra, store: createTestMemoryStateStore() });
    } catch (error: unknown) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/has no entry for "list_payments"|has no entry for/);
  });
});

describe('EN-9e: the static principal over HTTP is refused in every mode, gated or not (A-13)', () => {
  const STATIC = { issuer: 'static', subject: 'operator', clientId: 'cli', tenant: 'local', userKey: JSON.stringify(['static', 'operator']), role: 'admin' };
  const gatedRulebook = { rulebook: { version: 1, tools: {} } };

  it.each([
    ['ungated watch', {}, {}],
    ['ungated enforce', { enforce: enforceFixture() }, { enforceIo: HEALTHY_IO }],
    ['gated watch', {}, gatedRulebook],
    ['gated enforce', { enforce: enforceFixture() }, { ...gatedRulebook, enforceIo: HEALTHY_IO }],
  ])('%s: it is refused', async (_label, mode, extra) => {
    const config = { roles: { admin: { tools: '*' } }, identity: { static: STATIC }, ...mode } as unknown as MCPackConfig;
    // A gated deployment needs a store the guard accepts, and its rulebook an entry per tool: the guard-only rulebook
    // (input.rulebook) leaves config.rulebook out, which is all this needs.
    const assembled = assemble(config, { ...input(), store: createTestMemoryStateStore(), ...extra });
    try {
      await expect(servingSurface(assembled).createHttpListener()).rejects.toThrow(
        'MCPack: the static principal is never run over HTTP, in any mode. Configure identity.verifier',
      );
    } finally {
      assembled.handle.destroy();
    }
  });
});

describe('EN-9f: nothing public reaches the seam (Q2 (a); the board checkpoint)', () => {
  const src = join(ROOT, 'src');
  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      return statSync(path).isDirectory() ? walk(path) : path.endsWith('.ts') ? [path] : [];
    });

  it('the seam\'s names appear only in src/enforce/ and the internal input of src/serve.ts', () => {
    const users = walk(src)
      .filter((file) => /enforceIo|EnforceIo/.test(readFileSync(file, 'utf8')))
      .map((file) => file.slice(ROOT.length));
    expect(users.filter((file) => !file.startsWith('src/enforce/'))).toEqual(['src/serve.ts']);
    expect(users).toEqual(expect.arrayContaining(['src/enforce/check.ts', 'src/enforce/io.ts']));
    // In serve.ts: the type import, the input member and its one use; nowhere in a config reader or a public type.
    const lines = readFileSync(join(src, 'serve.ts'), 'utf8').split('\n').filter((line) => /enforceIo|EnforceIo/.test(line));
    expect(lines.length).toBeLessThanOrEqual(4);
    for (const file of ['src/types.ts', 'src/index.ts', 'src/build.ts', 'src/wrap.ts', 'src/proxy.ts']) {
      expect(readFileSync(join(ROOT, file), 'utf8'), file).not.toMatch(/enforceIo|EnforceIo|HEALTHY_IO/);
    }
  });

  it('the operator command\'s read seam (`checkReads`, 21A-15) is in tool.ts and the command only; the bin passes none, and no public entry reaches either', () => {
    const users = walk(src)
      .filter((file) => /checkReads/.test(readFileSync(file, 'utf8')))
      .map((file) => file.slice(ROOT.length));
    expect(users).toEqual(['src/journal/tool.ts']);
    expect(readFileSync(join(src, 'bin', 'mcpack.ts'), 'utf8')).not.toMatch(/checkReads/);
    for (const file of ['src/index.ts', 'src/types.ts']) expect(readFileSync(join(ROOT, file), 'utf8'), file).not.toMatch(/journal\/tool/);
    for (const file of walk(join(src, 'conformance'))) expect(readFileSync(file, 'utf8')).not.toMatch(/journal\/tool|checkReads/);
  });

  it('index.ts exports nothing from src/enforce/ except the EnforceConfig type, and the exports map is `.` and `./conformance`', () => {
    const index = readFileSync(join(src, 'index.ts'), 'utf8');
    expect(index).not.toMatch(/from '\.\/enforce\//);
    expect(index).toMatch(/\bEnforceConfig,/);
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { exports: Record<string, unknown> };
    expect(Object.keys(pkg.exports)).toEqual(['.', './conformance']);
    // The conformance suite doesn't touch the seam either.
    for (const file of walk(join(src, 'conformance'))) expect(readFileSync(file, 'utf8')).not.toMatch(/enforce\/|enforceIo/);
  });

  it('no environment variable or process flag is read by src/enforce/: only the launcher check copies the whole of each, to compare', () => {
    // §1.4 row `launcher` compares process.env and the command line with config.enforce.launcher (21A-13a): its one read
    // of each, as a whole value, is the only use under src/enforce/. No single variable or flag is read anywhere.
    const LAUNCHER = join(src, 'enforce', 'checks', 'launcher.ts');
    const WHOLE = ['Object.entries(process.env)', '[...process.execArgv]', '[...process.argv]'];
    for (const file of walk(join(src, 'enforce'))) {
      let text = readFileSync(file, 'utf8');
      if (file === LAUNCHER) {
        for (const read of WHOLE) {
          expect(text.split(read), read).toHaveLength(2);
          text = text.replace(read, '');
        }
      }
      expect(text, file).not.toMatch(/process\.env|process\.argv|process\.execArgv|getBuiltinModule/);
    }
  });

  it('no public configuration key reaches it: config.enforce refuses the seam\'s name, and so does the top level', () => {
    // The shortcut 21A-15 deleted, by its old name (built here, so no source or test names it).
    const OLD = ['unbuilt', 'ChecksPass'].join('');
    expect(reading({ ...enforceFixture(), [OLD]: true })).toThrow(new RegExp(`unknown key "${OLD}"`));
    expect(reading({ ...enforceFixture(), enforceIo: { [OLD]: true } })).toThrow(/unknown key "enforceIo"/);
    expect(startupError({ allowAll: true, enforceIo: { [OLD]: true } } as unknown as MCPackConfig)).toMatch(/unknown key "enforceIo"/);
    expect(startupError({ allowAll: true, enforce: { ...enforceFixture(), [OLD]: true } } as unknown as MCPackConfig, {})).toMatch(new RegExp(`unknown key "${OLD}"`));
  });

  it('the public entry points never enforce on a same-user run: config.enforce through createMCPackServer fails closed', async () => {
    const tool = { name: 'ping', description: 'Ping', inputSchema: { type: 'object' as const }, handler: () => 'pong' };
    await expect(createMCPackServer({ name: 'n', version: '1', allowAll: true, enforce: enforceFixture(), tools: [tool] })).rejects.toThrow(
      /the separate-OS-user check failed/,
    );
  });

  it('the built package: no seam member in the public d.ts or the package\'s exports (needs a build)', () => {
    const dist = join(ROOT, 'dist');
    let built: string;
    try {
      built = readFileSync(join(dist, 'index.d.ts'), 'utf8');
    } catch {
      return;
    }
    expect(built).not.toMatch(/enforceIo|EnforceIo|checkReads/);
    const exported = execFileSync(process.execPath, ['--input-type=module', '-e', `import('${join(dist, 'index.js')}').then((m) => console.log(JSON.stringify(Object.keys(m))))`], { encoding: 'utf8' });
    expect((JSON.parse(exported) as string[]).filter((name) => /enforce|seam|test|unbuilt/i.test(name))).toEqual([]);
  });
});

const KEY_FIELDS = Object.fromEntries(['request', 'requestState', 'content', 'webhook', 'principal'].map((purpose) => [purpose, { active: { id: purpose, key: randomBytes(32) } }]));

describe('EN-15: no check is a stub: each fails on its own degraded read, in enforce mode and in the report (21A-15)', () => {
  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      return statSync(path).isDirectory() ? walk(path) : path.endsWith('.ts') ? [path] : [];
    });
  // One case for each of the 12 CHECK_IDS, named here so that a thirteenth or a stubbed one can't pass unseen. `config` is what the check
  // judges when it isn't a read.
  const declared = enforceFixture();
  const CASES: readonly (readonly [
    EnforceCheckId,
    {
      readonly io: EnforceIo;
      readonly config?: Record<string, unknown>;
      readonly enforce?: ReturnType<typeof enforceFixture>;
      /** Checks that fail with it because they read the same thing (`root`'s IDs are `ancestor_user`'s). */
      readonly also?: readonly EnforceCheckId[];
    },
  ])[] = [
    ['root', { io: degraded('root'), also: ['ancestor_user'] }],
    ['privileges', { io: degraded('privileges') }],
    ['ancestor_user', { io: degraded('ancestor_user') }],
    ['owner', { io: degraded('owner') }],
    ['mode', { io: degraded('mode') }],
    // The keys themselves, in the configuration.
    ['secrets', { io: HEALTHY_IO, config: { keys: KEY_FIELDS } }],
    ['launcher', { io: degraded('launcher') }],
    // A proxy deployment whose config.enforce names no upstreamCode.
    ['upstream', { io: HEALTHY_IO, config: { upstreams: [{ id: 'up', transport: 'stdio', command: '/usr/bin/node' }] }, enforce: { launcher: declared.launcher, declaration: declared.declaration } }],
    ['sudo', { io: degraded('sudo') }],
    ['wsl', { io: degraded('wsl') }],
    ['developer_approver', { io: HEALTHY_IO, config: { developerApprover: { principal: 'dev', tokenFile: '/nowhere' } } }],
    ['declaration', { io: HEALTHY_IO, enforce: { ...declared, declaration: { ...declared.declaration, noAgentRunsAsGateUser: false } as never } }],
  ];

  it('the cases are exactly the registry: the 12 IDs, each named once', () => {
    expect(CASES.map(([id]) => id)).toEqual([...CHECK_IDS]);
    expect(CHECK_IDS).toHaveLength(12);
  });

  it('no source under src/enforce/ holds a stub: no `not built`, no unbuilt-check wording', () => {
    for (const file of walk(join(ROOT, 'src', 'enforce'))) {
      expect(readFileSync(file, 'utf8'), file).not.toMatch(/not built|unbuilt|\bstub\b/i);
    }
  });

  it.each(CASES)('%s: healthy passes; its one degraded read or setting fails it and no other check', (id, scenario) => {
    const healthy = runEnforceCheck({ enforce: readEnforceConfig(declared), developerApprover: undefined, config: {} }, HEALTHY_IO);
    expect(healthy.find((result) => result.id === id)!.status).toBe('pass');
    const config = scenario.config ?? {};
    const results = runEnforceCheck(
      { enforce: readEnforceConfig(scenario.enforce ?? declared), developerApprover: config.developerApprover, config },
      scenario.io,
    );
    expect(results.filter((result) => result.status === 'fail').map((result) => result.id)).toEqual([id, ...(scenario.also ?? [])]);
    expect(results.find((result) => result.id === id)!.detail).not.toMatch(/not built/);
  });

  it.each(CASES)('%s: in enforce mode it refuses startup, naming the check', async (id, scenario) => {
    const config = { allowAll: true, ...(scenario.config ?? {}), enforce: scenario.enforce ?? declared };
    const named = new RegExp(`the separate-OS-user check failed: .*\\b${id} \\(`);
    // `upstreams` belongs to proxy mode, which judges it before it starts anything.
    if (id === 'upstream') await expect(startProxy(config as never, { enforceIo: scenario.io })).rejects.toThrow(named);
    else expect(startupError(config as MCPackConfig, { enforceIo: scenario.io })).toMatch(named);
  });
});
