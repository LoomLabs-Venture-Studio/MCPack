#!/usr/bin/env node
/**
 * What a release tag may stage on npm (Phase 22, piece 22-3): the first check
 * of `.github/workflows/release.yml`, before anything is installed.
 *
 * It stops (exit 1, one line on stderr) unless all of this holds:
 * - `GITHUB_REF` is `refs/tags/v<version>`, with a version such as `2.0.0`, or
 *   a pre-release such as `2.0.0-rc.1` (`alpha`, `beta` or `rc`);
 * - the commit checked out is on `origin/main`;
 * - `@llvs/mcpack` and `@llvs/mcpack-oidc` have exactly that version.
 *   `@llvs/mcpack-embeddings` has its own numbers, always final ones;
 * - a final version isn't lower than what npm serves as `latest`;
 * - npm doesn't have every version already.
 *
 * On stdout it prints what the next steps need, as lines for `$GITHUB_OUTPUT`:
 * - `version` and `prerelease`;
 * - `dist_tag`: `latest`, or `next` for a pre-release, so that a pre-release
 *   never reaches a user who didn't ask for one;
 * - `files`: the tarballs to stage, by the names `npm pack` gives them. A
 *   package whose version npm has already is left out: it can't be replaced.
 *   The embeddings adapter is left out of a pre-release: npm doesn't install
 *   it beside one, because its peer range `^2.0.0` accepts no pre-release.
 *
 * What it leaves out, and why, is on stderr and in `$GITHUB_STEP_SUMMARY`, the
 * run's page.
 *
 * Every value printed is made of characters it has checked. npm doesn't show
 * staged versions to it: a version staged and not yet approved is refused by
 * npm itself, at the upload.
 *
 * It reads npm without signing in and changes nothing. Node built-ins only.
 *
 * Usage: node scripts/release-tag.mjs [--registry <url>]
 */
import { spawnSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

const PACKAGES = [
  { name: '@llvs/mcpack', folder: '.', ownVersion: false },
  { name: '@llvs/mcpack-oidc', folder: 'packages/mcpack-oidc', ownVersion: false },
  { name: '@llvs/mcpack-embeddings', folder: 'packages/mcpack-embeddings', ownVersion: true },
];

const NUMBER = '(0|[1-9]\\d{0,8})';
const VERSION = new RegExp(`^${NUMBER}\\.${NUMBER}\\.${NUMBER}(-(?:alpha|beta|rc)\\.${NUMBER})?$`);

const isPrerelease = (version) => version.includes('-');
const say = (text) => process.stderr.write(`release tag: ${text}\n`);

function leaveOut(what, why) {
  say(`${what} is left out: ${why}`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `- \`${what}\` is left out: ${why}\n`);
}

/** True when `a`'s three numbers are lower than `b`'s; what follows a `-` isn't compared. */
function lower(a, b) {
  const [x, y] = [a, b].map((version) => version.split('-')[0].split('.').map(Number));
  const at = [0, 1, 2].find((i) => x[i] !== y[i]);
  return at !== undefined && x[at] < y[at];
}

function taggedVersion(ref) {
  const version = /^refs\/tags\/v(.*)$/s.exec(ref ?? '')?.[1];
  if (version === undefined || !VERSION.test(version)) {
    throw new Error(`${JSON.stringify(ref ?? '')} is not a release tag: it must be v<version>, such as v2.0.0 or v2.0.0-rc.1`);
  }
  return version;
}

function checkOnMain() {
  const { status, stderr } = spawnSync('git', ['merge-base', '--is-ancestor', 'HEAD', 'refs/remotes/origin/main'], { encoding: 'utf8' });
  if (status === 1) throw new Error('the tagged commit is not on main');
  if (status !== 0) throw new Error(`git could not tell whether the tagged commit is on main: ${stderr}`);
}

/** What npm serves of a package: its versions, and the one `latest` names. */
async function onNpm(name, registry) {
  const url = new URL(name.replace('/', '%2f'), registry);
  const answer = await fetch(url, {
    headers: { accept: 'application/vnd.npm.install-v1+json' },
    signal: AbortSignal.timeout(30_000),
  }).catch((error) => {
    throw new Error(`${url} did not answer: ${error.cause?.message ?? error.message}`);
  });
  if (answer.status === 404) return { versions: [], latest: undefined };
  if (!answer.ok) throw new Error(`${url} answered ${answer.status}`);
  const body = await answer.json();
  return { versions: Object.keys(body.versions), latest: body['dist-tags'].latest };
}

async function main() {
  const { values } = parseArgs({ options: { registry: { type: 'string', default: 'https://registry.npmjs.org/' } } });
  const version = taggedVersion(process.env.GITHUB_REF);
  const prerelease = isPrerelease(version);
  checkOnMain();

  const files = [];
  for (const { name, folder, ownVersion } of PACKAGES) {
    const own = JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8')).version;
    if (!ownVersion && own !== version) throw new Error(`the tag is v${version}, but ${name} is ${own}`);
    if (ownVersion && prerelease) {
      leaveOut(name, 'it is not part of a pre-release');
      continue;
    }
    if (!VERSION.test(own) || isPrerelease(own) !== prerelease) throw new Error(`${name} is ${own}, which is not a final version`);
    const { versions, latest } = await onNpm(name, values.registry);
    if (versions.includes(own)) {
      leaveOut(`${name} ${own}`, "npm has it already, and a version can't be replaced. If the package has changed, it needs a new number");
      continue;
    }
    if (!prerelease && latest !== undefined && lower(own, latest)) {
      throw new Error(`${name} ${own} is lower than ${latest}, which npm serves as latest`);
    }
    files.push(`${name.slice(1).replace('/', '-')}-${own}.tgz`);
  }
  if (files.length === 0) throw new Error('npm has every version already, so there is nothing to stage');

  const dist_tag = prerelease ? 'next' : 'latest';
  say(`to stage as ${dist_tag}: ${files.join(', ')}`);
  for (const [key, value] of Object.entries({ version, prerelease, dist_tag, files: files.join(' ') })) {
    process.stdout.write(`${key}=${value}\n`);
  }
}

try {
  await main();
} catch (error) {
  say(`stopped. ${error.message}`);
  process.exitCode = 1;
}
