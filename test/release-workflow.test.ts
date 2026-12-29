/**
 * The publishing job (22-3): `.github/workflows/release.yml` and
 * `scripts/release-tag.mjs`.
 *
 * - `problems()` reads the workflow and names each rule it breaks. The real
 *   file breaks none, and each change in the table below, which takes one rule
 *   out, is named. It knows the plain YAML that file is written in, and only
 *   the parts its rules name: most of `with:`, `env:`, `outputs:` and the shell
 *   text passes it unread. So the file's SHA-256 is pinned as well, and every
 *   change fails until somebody has read the whole file again (see `AS_READ`).
 * - The job's own shell steps run here with a stand-in `npm`.
 * - The tag check runs in a made-up repository, against a made-up npm on
 *   loopback. Nothing here reaches npm.
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const WORKFLOW = readFileSync(join(ROOT, '.github/workflows/release.yml'), 'utf8');

// Each case starts git, Node or bash: room for a slow runner.
vi.setConfig({ testTimeout: 60_000 });

const dirs: string[] = [];
const servers: Server[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  for (const server of servers.splice(0)) server.close();
});
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mcpack-release-workflow-'));
  dirs.push(dir);
  return dir;
}
function write(root: string, files: Record<string, string>): void {
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), content);
  }
}

// ─── Reading the workflow ────────────────────────────────────────────────────

/** The lines from `key:` at this indent to the next line that isn't deeper. */
function block(text: string, key: string, indent = 0): string {
  const lines = text.split('\n');
  const start = lines.findIndex((line) => line.startsWith(`${' '.repeat(indent)}${key}:`));
  if (start < 0) return '';
  const end = lines.findIndex((line, i) => i > start && line.trim() !== '' && !line.startsWith(' '.repeat(indent + 1)));
  return lines.slice(start, end < 0 ? undefined : end).join('\n').trimEnd();
}
const keysAt = (text: string, indent: number): string => [...text.matchAll(new RegExp(`^ {${indent}}([^\\s:#-][^:]*):`, 'gm'))].map((m) => m[1]).join(' ');

interface Step {
  name: string;
  text: string;
  /** The shell text, without its indent. */
  run: string;
}
function stepsOf(job: string): Step[] {
  return block(job, 'steps', 4)
    .split(/^ {6}- /m)
    .slice(1)
    .map((body) => {
      const text = `        ${body}`;
      const run = block(text, 'run', 8).replace(/^ {8}run: (\|\n)?/, '').replace(/^ {10}/gm, '');
      return { name: /^ {8}name: (.*)$/m.exec(text)?.[1] ?? '', text, run };
    });
}
const jobOf = (text: string, name: string): string => block(block(text, 'jobs'), name, 2);

const ON = `on:
  push:
    tags:
      - 'v[0-9]+.[0-9]+.[0-9]+'
      - 'v[0-9]+.[0-9]+.[0-9]+-*'`;

const JOBS = {
  build: {
    keys: 'name runs-on timeout-minutes permissions outputs steps',
    permissions: 'contents: read',
    needs: '',
    steps: [
      'Check out',
      'Set up Node',
      'Check the tag, the commit and the versions',
      'Release guard',
      'Install without scripts',
      'Build and pack',
      'Hand over the tarballs',
    ],
  },
  rehearse: {
    keys: 'name needs runs-on timeout-minutes permissions steps',
    permissions: 'contents: read',
    needs: 'needs: build',
    steps: ['Check out', 'Set up Node', 'Set up Python', 'Install the docs tools', 'Get the tarballs', 'Rehearse'],
  },
  stage: {
    keys: 'name needs runs-on timeout-minutes environment permissions steps',
    permissions: 'id-token: write',
    needs: 'needs: [build, rehearse]',
    steps: ['Get the tarballs', "Compare them with the build job's checksums", 'Get Node and its npm', 'Stage'],
  },
} as const;

const COMPARE = '(cd release && sha256sum --check --strict <<< "$SUMS")';
const STAGE =
  'npm stage publish "./release/$file" --tag "$DIST_TAG" --access public --provenance --ignore-scripts --registry https://registry.npmjs.org/;';

/** Each rule the workflow breaks, by name. */
function problems(file: string): string[] {
  const text = file.replace(/^\s*#.*\n/gm, '');
  const out: string[] = [];
  const rule = (ok: boolean, name: string): void => void (ok || out.push(name));

  rule(block(text, 'on') === ON, 'trigger');
  rule(keysAt(text, 0) === 'name on permissions concurrency defaults jobs', 'keys');
  rule(block(text, 'permissions') === 'permissions: {}', 'permissions');
  rule(block(text, 'concurrency') === 'concurrency:\n  group: release\n  cancel-in-progress: false', 'one at a time');
  rule(block(text, 'defaults') === 'defaults:\n  run:\n    shell: bash', 'shell');
  rule(keysAt(block(text, 'jobs'), 2) === Object.keys(JOBS).join(' '), 'jobs');
  for (const [name, want] of Object.entries(JOBS)) {
    const job = jobOf(text, name);
    rule(keysAt(job, 4) === want.keys, `${name}: keys`);
    rule(block(job, 'permissions', 4) === `    permissions:\n      ${want.permissions}`, `${name}: permissions`);
    rule(block(job, 'needs', 4).trim() === want.needs, `${name}: needs`);
    rule(block(job, 'runs-on', 4) === '    runs-on: ubuntu-24.04', `${name}: GitHub's own runner`);
    rule(stepsOf(job).map((s) => s.name).join() === want.steps.join(), `${name}: steps`);
    for (const { name: step, text: body, run } of stepsOf(job)) {
      const keys = keysAt(body, 8);
      rule(/^name( id)?( env)? run$|^name uses( with)?$/.test(keys), `${step}: keys`);
      rule(!run.includes('${{'), 'an expression in a shell');
      rule(!/\$[A-Za-z_{]/.test(run.replace(/'[^'\n]*'|"[^"\n]*"/g, '')), 'an unquoted variable');
      if (step === 'Check out') rule(body.includes('persist-credentials: false'), 'checkout keeps its token');
    }
  }

  for (const [, action] of text.matchAll(/\buses: *(.*)$/gm)) rule(/^actions\/[\w-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/.test(action!), 'action not pinned');
  for (const [, expression] of text.matchAll(/\$\{\{(.*?)\}\}/gs)) {
    rule(/^ (steps\.(tag|pack)|needs\.build)\.outputs\.\w+ $/.test(expression!), 'an expression from elsewhere');
  }
  rule(!/secret|token(?!: write)|_auth|password/i.test(text), 'a stored token');
  rule(!/\bgit (push|tag)\b|\bgh \b|api\.github|--force\b|--otp/.test(text), 'more than staging');

  const runs = (name: string): string => stepsOf(jobOf(text, name)).map((s) => s.run).join('\n');
  const npm = (shell: string): string => [...shell.matchAll(/\bnpm ([a-z]+(?: [a-z]+)?)/g)].map((m) => m[1]).join();
  rule(npm(runs('build')) === 'ci,install,pack' && npm(runs('rehearse')) === '', 'npm commands before the upload');
  for (const line of runs('build').split('\n').filter((l) => /\bnpm (ci|install|pack)\b/.test(l))) rule(line.includes('--ignore-scripts'), 'a script runs in the build');
  rule(/^node scripts\/release-tag\.mjs >> "\$GITHUB_OUTPUT"$/m.test(runs('build')), 'tag check');
  rule(/^node scripts\/release-guard\.mjs$/m.test(runs('build')), 'release guard');
  rule(runs('rehearse').includes(COMPARE), 'rehearse: checksums');
  rule(/^node scripts\/release-check\.mjs "\$\{what\[@\]\}" --sdk both --docs$/m.test(runs('rehearse')), 'rehearsal');
  rule(runs('rehearse').includes('what=(--from release --release "$VERSION")\nif [ "$PRERELEASE" = true ]; then\n'), 'release mode');

  const stage = stepsOf(jobOf(text, 'stage'));
  rule(npm(runs('stage')) === 'stage publish' && runs('stage').includes(STAGE), 'stage: only npm stage publish, on a tarball');
  rule(!/\b(node|npx|yarn|pnpm|corepack|eval|exec|source|sh|bash|python3?)\b(?![.-])/.test(runs('stage')), 'stage: runs other code');
  rule(stage[1]?.run === `${COMPARE.slice(1, -1)}\n`.trim(), 'stage: checksums');
  rule(stage[1]?.text.includes('SUMS: ${{ needs.build.outputs.sums }}') === true, 'stage: checksums of the build job');
  const node = stage[2]?.run ?? '';
  const compared = node.indexOf('sha256sum --check --strict <<< "$NODE_SHA256  node.tar.xz"');
  rule(/NODE_SHA256: [0-9a-f]{64}$/m.test(stage[2]?.text ?? '') && compared > 0 && compared < node.indexOf('tar -xJf'), "stage: Node's checksum");
  return [...new Set(out)];
}

/**
 * The SHA-256 of `release.yml` as it was last read in full. Before you change
 * it, read the whole file again, not only the change, and answer:
 * - Can a release start, or reach `stage`, without the tag check, the release
 *   guard and the rehearsal? Look for `exit 0` and `set +e`, `ref:`,
 *   `repository:` and `run-id:`, and outputs that are fixed values.
 * - Does `build` run code of a dependency, of a download or of a cache, or
 *   touch a tarball between the pack and the checksums?
 * - Does `stage` run or load anything but npm's upload? Look for a variable
 *   such as `NODE_OPTIONS` or `BASH_ENV`, a program from the artifact, and
 *   another host. Could its identity be sent anywhere?
 * - Is each action's commit the one of the tag in its comment, by the action's
 *   own repository, and Node's checksum the one nodejs.org gives?
 * - Is the tag on npm `latest` for a final version alone?
 * - Are the workflow's name and the environment's still what npm trusts?
 */
const AS_READ = 'c5d30cf32842fbaed44d67fe17b13682f98e8c071851c9140b521f9d2d969830';

describe('release.yml: its rules', () => {
  it('is the file that was last read in full', () => {
    expect(sha256(WORKFLOW), 'release.yml has changed: read AS_READ in this test before you change the hash').toBe(AS_READ);
  });

  it('breaks none', () => {
    expect(problems(WORKFLOW)).toEqual([]);
  });

  /** What is taken out or put in, and the rule that must notice. */
  const CHANGES: [what: string, from: string | RegExp, to: string, rule: string][] = [
    ['a run by hand', 'on:\n  push:', 'on:\n  workflow_dispatch:\n  push:', 'trigger'],
    ['a push of a branch', '  push:\n    tags:', '  push:\n    branches: [main]\n    tags:', 'trigger'],
    ['any tag', "- 'v[0-9]+.[0-9]+.[0-9]+'", "- '*'", 'trigger'],
    ['no tag check', 'run: node scripts/release-tag.mjs >> "$GITHUB_OUTPUT"', 'run: echo version=2.0.0 >> "$GITHUB_OUTPUT"', 'tag check'],
    ['no release guard', 'run: node scripts/release-guard.mjs', 'run: echo', 'release guard'],
    ['a guard that may fail', 'run: node scripts/release-guard.mjs', 'continue-on-error: true\n        run: node scripts/release-guard.mjs', 'Release guard: keys'],
    ['a tag check that may fail', 'release-tag.mjs >> "$GITHUB_OUTPUT"', 'release-tag.mjs >> "$GITHUB_OUTPUT" || true', 'tag check'],
    ['a stored token', "          DIST_TAG: ", "          NODE_AUTH_TOKEN: ${{ secrets.NPM_TOKEN }}\n          DIST_TAG: ", 'a stored token'],
    ['the default permissions', 'permissions: {}\n', '', 'permissions'],
    ['more for the build', '      contents: read\n    outputs:', '      contents: write\n    outputs:', 'build: permissions'],
    ['an identity for the build', '      contents: read\n    outputs:', '      contents: read\n      id-token: write\n    outputs:', 'build: permissions'],
    ['an identity for the rehearsal', /(needs: build\n[^]*?contents: read\n)/, '$1      id-token: write\n', 'rehearse: permissions'],
    ['more for the upload', '      id-token: write\n', '      id-token: write\n      contents: write\n', 'stage: permissions'],
    ['no environment', '    environment: npm\n', '', 'stage: keys'],
    ['an upload without the rehearsal', 'needs: [build, rehearse]', 'needs: [build]', 'stage: needs'],
    ['an upload after a failed rehearsal', '    environment: npm\n', '    environment: npm\n    if: always()\n', 'stage: keys'],
    ['install scripts', 'npm ci --ignore-scripts', 'npm ci', 'a script runs in the build'],
    ['an install beside the identity', '          read -ra files', '          npm install --global npm\n          read -ra files', 'stage: only npm stage publish, on a tarball'],
    ['our code beside the identity', '          read -ra files', '          node release/x.mjs\n          read -ra files', 'stage: runs other code'],
    ['a download run beside the identity', '          tar -xJf node.tar.xz', '          curl https://example.com | sh\n          tar -xJf node.tar.xz', 'stage: runs other code'],
    ['a checkout beside the identity', /(id-token: write\n    steps:\n)/, '$1      - name: Check out\n        uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1\n', 'stage: steps'],
    ['an upload from a folder', '"./release/$file"', '"./release"', 'stage: only npm stage publish, on a tarball'],
    ['no comparison', 'run: cd release && sha256sum --check --strict <<< "$SUMS"', 'run: ls release', 'stage: checksums'],
    ['sums from the tarballs themselves', /(checksums\n        env:\n          SUMS: ).*/, '$1${{ steps.pack.outputs.sums }}', 'stage: checksums of the build job'],
    ["Node without its checksum", '          sha256sum --check --strict <<< "$NODE_SHA256  node.tar.xz"\n', '', "stage: Node's checksum"],
    ['an action by its tag', /actions\/upload-artifact@.*/, 'actions/upload-artifact@v7', 'action not pinned'],
    ["another owner's action", 'uses: actions/setup-python@', 'uses: someone/setup-python@', 'action not pinned'],
    ['the tag in a shell', 'run: node scripts/release-guard.mjs', 'run: node scripts/release-guard.mjs ${{ github.ref_name }}', 'an expression in a shell'],
    ['a commit message in a variable', 'DIST_TAG: ${{ needs.build.outputs.dist_tag }}', 'DIST_TAG: ${{ github.event.head_commit.message }}', 'an expression from elsewhere'],
    ['an unquoted variable', '"$DIST_TAG" --access', '$DIST_TAG --access', 'an unquoted variable'],
    ['a public release', 'npm stage publish', 'npm publish', 'stage: only npm stage publish, on a tarball'],
    ['an approval', '          exit "$failed"', '          npm stage approve "$id"\n          exit "$failed"', 'stage: only npm stage publish, on a tarball'],
    ['a GitHub release', '          exit "$failed"', '          gh release create x\n          exit "$failed"', 'more than staging'],
    ['no provenance', ' --provenance', '', 'stage: only npm stage publish, on a tarball'],
    ['another registry', 'https://registry.npmjs.org/;', 'https://registry.example/;', 'stage: only npm stage publish, on a tarball'],
    ['two at once', 'cancel-in-progress: false', 'cancel-in-progress: true', 'one at a time'],
    ['a pre-release as latest', '--tag "$DIST_TAG"', '--tag latest', 'stage: only npm stage publish, on a tarball'],
    ['a release checked as a pre-release', ' --release "$VERSION"', '', 'release mode'],
    ['no rehearsal', /node scripts\/release-check\.mjs.*/, 'echo', 'rehearsal'],
    ['a rehearsal that may fail', '"${what[@]}" --sdk both --docs', '"${what[@]}" --sdk both --docs || true', 'rehearsal'],
    ['a kept checkout token', '          persist-credentials: false\n\n      - name: Set up Node', '\n      - name: Set up Node', 'checkout keeps its token'],
    ['a fourth job', 'jobs:\n', 'jobs:\n  more:\n    runs-on: ubuntu-24.04\n', 'jobs'],
  ];
  it.each(CHANGES)('names %s', (_what, from, to, rule) => {
    const changed = WORKFLOW.replace(from, to);
    expect(changed).not.toBe(WORKFLOW);
    expect(problems(changed)).toContain(rule);
  });

  it('is the only workflow that can ask for an identity or stage a package', () => {
    const others = readdirSync(join(ROOT, '.github/workflows')).filter((name) => name !== 'release.yml');
    expect(others).toContain('ci.yml');
    for (const name of others) {
      expect(readFileSync(join(ROOT, '.github/workflows', name), 'utf8'), name).not.toMatch(/id-token|npm (stage|publish)|write-all/);
    }
  });
});

// ─── The jobs' own shell ─────────────────────────────────────────────────────

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

/** Run a step of the last two jobs in `cwd`, with a stand-in `npm` and `node` that log their arguments and fail for `fails`. */
function runStep(name: string, cwd: string, env: Record<string, string>, fails = 'nothing'): { status: number | null; calls: string[]; summary: string } {
  const bin = tempDir();
  const standIn = `#!/bin/bash\necho "$*" >> '${bin}/calls'\n[[ "$*" != *${fails}* ]]\n`;
  write(bin, { npm: standIn, node: standIn });
  // The runner's sha256sum knows --strict; macOS's doesn't, and its shasum does.
  if (process.platform === 'darwin') write(bin, { sha256sum: '#!/bin/bash\nexec shasum -a 256 "$@"\n' });
  for (const file of ['npm', 'node', 'sha256sum']) if (existsSync(join(bin, file))) chmodSync(join(bin, file), 0o755);
  const { run } = ['rehearse', 'stage'].flatMap((job) => stepsOf(jobOf(WORKFLOW, job))).find((s) => s.name === name)!;
  // As GitHub runs `shell: bash`.
  const { status } = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', run], {
    cwd,
    encoding: 'utf8',
    env: { PATH: `${bin}:${process.env['PATH']}`, GITHUB_STEP_SUMMARY: join(bin, 'summary'), ...env },
  });
  const read = (file: string): string => (existsSync(join(bin, file)) ? readFileSync(join(bin, file), 'utf8') : '');
  return { status, calls: read('calls').split('\n').filter(Boolean), summary: read('summary') };
}

describe('release.yml: what the jobs run', () => {
  const COMPARE_STEP = "Compare them with the build job's checksums";
  const SUMS = `${sha256('core')}  a-2.0.0.tgz\n${sha256('oidc')}  b-2.0.0.tgz`;
  function tarballs(files: Record<string, string> = { 'a-2.0.0.tgz': 'core', 'b-2.0.0.tgz': 'oidc' }): string {
    const root = tempDir();
    write(join(root, 'release'), files);
    return root;
  }

  it('goes on with the tarballs the build job packed', () => {
    expect(runStep(COMPARE_STEP, tarballs(), { SUMS }).status).toBe(0);
  });

  it.each([
    ['a changed tarball', { 'a-2.0.0.tgz': 'core', 'b-2.0.0.tgz': 'other' }, SUMS],
    ['a missing tarball', { 'a-2.0.0.tgz': 'core' }, SUMS],
    ['no checksums', undefined, ''],
    ['a checksum line cut short', undefined, SUMS.slice(0, -70)],
  ])('stops at %s', (_what, files, sums) => {
    expect(runStep(COMPARE_STEP, tarballs(files), { SUMS: sums }).status).not.toBe(0);
  });

  it('rehearses a final version as a release, with all three packages', () => {
    const { status, calls } = runStep('Rehearse', tarballs(), { SUMS, VERSION: '2.0.0', PRERELEASE: 'false' });
    expect(calls).toEqual(['scripts/release-check.mjs --from release --release 2.0.0 --sdk both --docs']);
    expect(status).toBe(0);
  });

  it('rehearses a pre-release with core and the OIDC package alone', () => {
    const { calls } = runStep('Rehearse', tarballs(), { SUMS, VERSION: '2.0.0-rc.1', PRERELEASE: 'true' });
    expect(calls).toEqual([
      'scripts/release-check.mjs --core release/llvs-mcpack-2.0.0-rc.1.tgz --oidc release/llvs-mcpack-oidc-2.0.0-rc.1.tgz --embeddings none --sdk both --docs',
    ]);
  });

  it('rehearses nothing but the tarballs the build job packed', () => {
    const { status, calls } = runStep('Rehearse', tarballs({ 'a-2.0.0.tgz': 'core', 'b-2.0.0.tgz': 'other' }), { SUMS, VERSION: '2.0.0', PRERELEASE: 'false' });
    expect(calls).toEqual([]);
    expect(status).not.toBe(0);
  });

  it('ends red when the rehearsal fails', () => {
    expect(runStep('Rehearse', tarballs(), { SUMS, VERSION: '2.0.0', PRERELEASE: 'false' }, 'release-check').status).toBe(1);
  });

  it('stages each named tarball, and no other file it was handed', () => {
    const root = tarballs({ 'a-2.0.0.tgz': 'core', 'b-2.0.0.tgz': 'oidc', 'c-1.2.0.tgz': 'on npm already' });
    const { status, calls, summary } = runStep('Stage', root, { SUMS, FILES: 'a-2.0.0.tgz b-2.0.0.tgz', DIST_TAG: 'latest' });
    expect(status).toBe(0);
    const flags = '--tag latest --access public --provenance --ignore-scripts --registry https://registry.npmjs.org/';
    expect(calls).toEqual([`stage publish ./release/a-2.0.0.tgz ${flags}`, `stage publish ./release/b-2.0.0.tgz ${flags}`]);
    const sha1 = createHash('sha1').update('core').digest('hex');
    expect(summary).toContain(`- \`a-2.0.0.tgz\` (latest): staged, waiting for approval. SHASUM \`${sha1}\``);
  });

  it.each([
    ['no name', ''],
    ['a tarball that has no checksum', 'a-2.0.0.tgz c-1.2.0.tgz'],
    ['the end of a name that has one', 'a-2.0.0.tgz 2.0.0.tgz'],
    ['a pattern', '*'],
  ])('stages nothing when it is given %s', (_what, FILES) => {
    const root = tarballs({ 'a-2.0.0.tgz': 'core', 'b-2.0.0.tgz': 'oidc', 'c-1.2.0.tgz': 'other', '2.0.0.tgz': 'other' });
    const { status, calls } = runStep('Stage', root, { SUMS, FILES, DIST_TAG: 'latest' });
    expect(calls).toEqual([]);
    expect(status).toBe(1);
  });

  it('on a second run stages what is missing, and still ends red', () => {
    const { status, calls, summary } = runStep('Stage', tarballs(), { SUMS, FILES: 'a-2.0.0.tgz b-2.0.0.tgz', DIST_TAG: 'latest' }, 'a-2.0.0');
    expect(status).toBe(1);
    expect(calls).toHaveLength(2);
    expect(summary).toMatch(/`a-2\.0\.0\.tgz` \(latest\): NOT staged[^]*`b-2\.0\.0\.tgz` \(latest\): staged/);
  });
});

describe('the guide and section 7 of the plan', () => {
  const PLANNING = join(ROOT, '.planning/phases/22-hardening-docs-and-release');
  const guide = readFileSync(join(PLANNING, '22-NPM-RELEASE.md'), 'utf8');
  const plan = readFileSync(join(PLANNING, '22-PLAN.md'), 'utf8').split(/^## /m).find((part) => part.startsWith('7. '))!;

  // 1.1.2 is a security patch: a rollback to 1.1.1 would undo it.
  it.each([['guide', guide], ['plan', plan]])('%s: a rollback goes to 1.1.2, not to an older version', (_name, text) => {
    expect(text).toContain('dist-tag add @llvs/mcpack@1.1.2 latest');
    expect(text).not.toContain('1.1.1');
  });

  it("the guide stages the placeholder under a tag of its own, so that it can't take `latest`", () => {
    expect(guide.match(/npm@\S+ stage publish.*/g)).toEqual(['npm@11.21.3 stage publish --access public --tag placeholder']);
  });
});

// ─── The tag check ───────────────────────────────────────────────────────────

const CORE = '@llvs/mcpack';
const OIDC = '@llvs/mcpack-oidc';
const EMBEDDINGS = '@llvs/mcpack-embeddings';

interface Case {
  ref?: string;
  versions?: { core?: string; oidc?: string; embeddings?: string };
  /** What npm serves: versions, the last of which is `latest`. */
  npm?: Record<string, string[]>;
  /** Tag a commit that never reached main. */
  offMain?: boolean;
  noMain?: boolean;
  npmStatus?: number;
}

async function checkTag({ ref = 'refs/tags/v2.0.0', versions = {}, npm = {}, offMain, noMain, npmStatus }: Case): Promise<{ status: number | null; out: string; err: string; summary: string }> {
  const repo = tempDir();
  const git = (...args: string[]): void =>
    void execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, stdio: 'ignore' });
  write(repo, {
    'package.json': JSON.stringify({ version: versions.core ?? '2.0.0' }),
    'packages/mcpack-oidc/package.json': JSON.stringify({ version: versions.oidc ?? '2.0.0' }),
    'packages/mcpack-embeddings/package.json': JSON.stringify({ version: versions.embeddings ?? '1.2.0' }),
  });
  git('init', '-q', '-b', 'main');
  git('add', '.');
  git('commit', '-qm', 'one');
  if (!noMain) git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  if (offMain) git('commit', '-qm', 'two', '--allow-empty');

  const served: Record<string, string[]> = { [CORE]: ['1.0.0', '1.1.2'], [EMBEDDINGS]: ['1.1.0'], ...npm };
  const server = createServer((request, response) => {
    const list = served[decodeURIComponent(request.url!.slice(1))];
    response.writeHead(npmStatus ?? (list ? 200 : 404), { 'content-type': 'application/json' });
    response.end(JSON.stringify(list ? { versions: Object.fromEntries(list.map((v) => [v, {}])), 'dist-tags': { latest: list.at(-1) } } : { error: 'Not found' }));
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const registry = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  const summary = join(repo, 'summary');
  writeFileSync(summary, '');
  const env = { ...process.env, GITHUB_REF: ref, GITHUB_STEP_SUMMARY: summary };
  const child = spawn(process.execPath, [join(ROOT, 'scripts/release-tag.mjs'), '--registry', registry], { cwd: repo, env });
  let out = '';
  let err = '';
  child.stdout.on('data', (d: Buffer) => (out += d));
  child.stderr.on('data', (d: Buffer) => (err += d));
  const status = await new Promise<number | null>((done) => child.on('close', done));
  return { status, out, err, summary: readFileSync(summary, 'utf8') };
}

const outputs = (version: string, prerelease: boolean, tag: string, files: string): string => `version=${version}\nprerelease=${prerelease}\ndist_tag=${tag}\nfiles=${files}\n`;

describe('release-tag: what a tag may stage', () => {
  it('stages the three packages of a final release as latest', async () => {
    const run = await checkTag({});
    expect(run.out).toBe(outputs('2.0.0', false, 'latest', 'llvs-mcpack-2.0.0.tgz llvs-mcpack-oidc-2.0.0.tgz llvs-mcpack-embeddings-1.2.0.tgz'));
    expect(run.status).toBe(0);
  });

  it('stages a pre-release as next, without the adapter', async () => {
    const run = await checkTag({ ref: 'refs/tags/v2.0.0-rc.1', versions: { core: '2.0.0-rc.1', oidc: '2.0.0-rc.1' } });
    expect(run.out).toBe(outputs('2.0.0-rc.1', true, 'next', 'llvs-mcpack-2.0.0-rc.1.tgz llvs-mcpack-oidc-2.0.0-rc.1.tgz'));
    expect(run.err).toContain(`${EMBEDDINGS} is left out: it is not part of a pre-release`);
    expect(run.summary).toBe(`- \`${EMBEDDINGS}\` is left out: it is not part of a pre-release\n`);
  });

  it('leaves out what npm has already', async () => {
    const adapter = await checkTag({ npm: { [EMBEDDINGS]: ['1.1.0', '1.2.0'] } });
    expect(adapter.out).toContain('files=llvs-mcpack-2.0.0.tgz llvs-mcpack-oidc-2.0.0.tgz\n');
    expect(adapter.summary).toMatch(/^- `@llvs\/mcpack-embeddings 1\.2\.0` is left out: npm has it already, [^\n]*it needs a new number\n$/);
    const second = await checkTag({ npm: { [CORE]: ['1.1.2', '2.0.0'], [EMBEDDINGS]: ['1.2.0'] } });
    expect(second.out).toContain('files=llvs-mcpack-oidc-2.0.0.tgz\n');
  });

  it("takes npm's placeholder for a new package as no release", async () => {
    expect((await checkTag({ npm: { [OIDC]: ['0.0.0-stage'] } })).out).toContain('llvs-mcpack-oidc-2.0.0.tgz');
  });

  it.each<[string, Case, string]>([
    ['a commit that is not on main', { offMain: true }, 'the tagged commit is not on main'],
    ['a repository without main', { noMain: true }, 'git could not tell'],
    ['a tag that is not the version', { ref: 'refs/tags/v2.0.1' }, 'the tag is v2.0.1, but @llvs/mcpack is 2.0.0'],
    ['an OIDC package of another version', { versions: { oidc: '2.0.0-dev.0' } }, 'the tag is v2.0.0, but @llvs/mcpack-oidc is 2.0.0-dev.0'],
    ['an adapter that is a pre-release', { versions: { embeddings: '1.2.0-rc.1' } }, '@llvs/mcpack-embeddings is 1.2.0-rc.1, which is not a final version'],
    ['an adapter version that is none', { versions: { embeddings: '1.2.0; id' } }, 'is not a final version'],
    ['a version npm has', { npm: { [CORE]: ['2.0.0'], [OIDC]: ['2.0.0'], [EMBEDDINGS]: ['1.2.0'] } }, 'npm has every version already'],
    ['a version below latest', { npm: { [CORE]: ['1.1.2', '2.1.0'] } }, '@llvs/mcpack 2.0.0 is lower than 2.1.0'],
    ['an npm that fails', { npmStatus: 503 }, 'answered 503'],
  ])('stops at %s', async (_what, given, message) => {
    const run = await checkTag(given);
    expect(run.err).toContain(message);
    expect(run.out).toBe('');
    expect(run.status).toBe(1);
  });

  it.each(['refs/heads/v2.0.0', 'refs/tags/2.0.0', 'refs/tags/v2.0', 'refs/tags/v02.0.0', 'refs/tags/v2.0.0-dev.0', 'refs/tags/v2.0.0+a', 'refs/tags/v2.0.0-$(id)', 'refs/tags/v2.0.0\nfiles=x.tgz', ''])(
    'refuses the ref %j',
    async (ref) => {
      const run = await checkTag({ ref });
      expect(run.err).toContain('is not a release tag');
      expect(run.out).toBe('');
      expect(run.status).toBe(1);
    },
  );
});
