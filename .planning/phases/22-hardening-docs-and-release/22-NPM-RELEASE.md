# Releasing to npm: setup, release day, and what to do when a step fails

For steps 9 to 11 of `22-PLAN.md` section 7. **You** is the person who owns the npm account. **The lead** is the agent that runs the release.

From npm's and GitHub's documentation as read on 2026-12-28, and from the code of npm 11.21.3. The job's own steps ran in containers against a stand-in for npm. **Nothing here has run against npm itself yet.**

## 1. How a release goes

1. The lead pushes the tag `v2.0.0` on a commit of `main`.
2. GitHub checks the tag, builds the three packages, tries them out, and uploads them to npm's staging area (`.github/workflows/release.yml`).
3. Nobody can install them yet. You compare them and approve them on npmjs.com with your second factor. Only then are they public.

No password or token is kept in GitHub. The upload job proves with a short-lived identity that it is this workflow in this repository.

## 2. One-time setup

| When | Who | What |
|---|---|---|
| Any day before | The lead, after your yes | A: two GitHub rules |
| **Release day**, before the tag | You | B: reserve the name `@llvs/mcpack-oidc` |
| **Release day**, after B | You | C: tell npm to trust the workflow, for each package |
| After 2.0.0 is out | You | D: close the old way in |

**Why B and C wait for release day:** npm drops a trusted publisher that hasn't published within 48 hours. npm doesn't say whether a staged package counts or only an approved one, so do C, the tag and the approval within 48 hours.

### A. Two GitHub rules (needs your yes: they are new settings)

The checks in `release.yml` hold only for a tag on a commit that has that file as `main` does. Somebody who can push to the repository could tag a commit with a changed copy. They still couldn't publish without your approval on npm, but these rules stop them earlier.

1. **Settings, Rules, Rulesets, New ruleset, New tag ruleset.** Name `release tags`, enforcement Active, bypass list: Repository admin, target `v*`. Tick Restrict creations, Restrict updates and Restrict deletions.
2. **Settings, Environments, New environment**, named `npm`. Under Deployment branches and tags choose Selected branches and tags, and add the **tag** rule `v*`. No reviewers and no secrets.

If the environment doesn't exist, GitHub creates it without any rule at the first release.

### B. Reserve `@llvs/mcpack-oidc`

npm can trust a workflow only for a package that exists, and this one doesn't. On a computer with Node.js 22.14 or later, in a new empty folder:

```bash
cat > package.json <<'JSON'
{
  "name": "@llvs/mcpack-oidc",
  "version": "0.0.0",
  "description": "Placeholder. The first release is 2.0.0.",
  "license": "MIT",
  "repository": { "type": "git", "url": "git+https://github.com/LoomLabs-Venture-Studio/MCPack.git" }
}
JSON
npx npm@11.21.3 login
npx npm@11.21.3 stage publish --access public
```

npm then shows a public version `0.0.0-stage` with a text of its own, which stays in the version list. Your `0.0.0` waits in the staging area. **Don't approve it.** After C, open Staged Packages on npmjs.com and reject it.

### C. Trust the workflow

On npmjs.com, for each of `@llvs/mcpack`, `@llvs/mcpack-oidc` and `@llvs/mcpack-embeddings`: open the package, Settings, Trusted publishing, and choose GitHub Actions. Capital letters count.

| Field | Value |
|---|---|
| Organization or user | `LoomLabs-Venture-Studio` |
| Repository | `MCPack` |
| Workflow filename | `release.yml` |
| Environment name | `npm` |
| Allowed actions | Leave `npm publish` and `npm dist-tag` **off**. Staging is always allowed |

**"Allowed actions" matters most:** with `npm publish` off, nothing GitHub runs can make a version public.

npm doesn't check these values when you save; a mistake shows only when the upload fails. An entry can't be changed, only deleted and made again.

The same from the terminal, which avoids typing mistakes:

```bash
for package in @llvs/mcpack @llvs/mcpack-oidc @llvs/mcpack-embeddings; do
  npx npm@11.21.3 trust github "$package" --repo LoomLabs-Venture-Studio/MCPack --file release.yml --env npm --allow-stage-publish
done
```

### D. Close the old way in

For each package: Settings, Publishing access, "Require two-factor authentication and disallow tokens". The workflow isn't affected, and you can still publish a 1.1.x fix by hand with your second factor.

## 3. Release day

1. **The lead** checks that CI is green on the commit of `main`, then pushes the one tag:
   `git tag v2.0.0 <commit> && git push origin v2.0.0` (never `--tags`).
2. **GitHub** runs "Release": a build, the same rehearsal as the "Release check" of a pull request (under 2 minutes there), and the upload. Its summary lists each package with a **SHASUM**.
3. **The lead** builds the same commit elsewhere and compares it with what GitHub built:

   ```bash
   npm ci --ignore-scripts
   npm install --prefix packages/mcpack-embeddings --ignore-scripts --no-package-lock --legacy-peer-deps
   mkdir local
   for folder in . packages/mcpack-oidc packages/mcpack-embeddings; do
     node_modules/.bin/tsc -p "$folder"
     npm pack "./$folder" --ignore-scripts --pack-destination local
   done
   gh run download <run id> --name release --dir release
   node scripts/release-check.mjs --from release --same-as local --release 2.0.0
   shasum release/*.tgz
   ```

   It gives you the three SHASUMs from its own computer.
4. **You** open npmjs.com, your account, **Staged Packages**. For each package compare the name, the version, the tag (`latest`) and the SHASUM with the lead's list. All the same: **Approve**, with your second factor, in the order core, OIDC, embeddings. If npm offers "Add to batch", you can approve the three at once. Anything different: **don't approve**, tell the lead.
5. **The lead** goes on with step 11 of the plan (what npm serves).

Approve is greyed out while npm still checks a file: wait a little and reload. An approved version is final: it can't be replaced, only followed by a newer one.

## 4. The same tag a second time

Use **Re-run failed jobs** on the run's page. It uses the same commit and the tarballs already built.

- A package that npm already has in staging is refused by npm: nothing is replaced. The job goes on with the others and ends red, and the summary says which one was staged now.
- A new run of the tag (all jobs) leaves out what is already public. If everything is, it stops before it builds.
- "Re-run all jobs" is untried: it may stop because the tarballs' artifact exists.

## 5. Pre-releases

A tag such as `v2.0.0-rc.1` (`alpha`, `beta` or `rc`) stages core and the OIDC package under the tag `next`, so `npm install @llvs/mcpack` never gets them. The embeddings adapter is left out: npm doesn't install it beside a pre-release. The release guard holds for pre-releases too, so none can go out before `sameUserCheckReady` is set.

**Recommended: one trial with `v2.0.0-rc.1`** after step 7 of the plan, on release day or the day before, then reject both files. B and C come before it. It costs a small pull request for the version numbers. Without it, a mistake in `release.yml` itself shows only at `v2.0.0`, and the tag has to be moved.

1.1.x fixes don't use this job: their commits aren't on `main`. They are published by hand with `--tag v1`, as before.

## 6. When a step fails

Until you approve, nothing is public, so every failure up to there is safe.

| What you see | What it means, and what to do |
|---|---|
| "Check the tag" is red | The log says which: not on `main`, another version, or lower than `latest`. Nothing was built. Delete the tag, fix, tag again |
| "Release guard" is red | A switch in `package.json` isn't `true`. It is a decision of the board, not a fault |
| "Rehearse" is red | The packages or the docs aren't ready; the `FAIL` lines say what. If only a download failed: Re-run failed jobs. If not: fix on `main` and move the tag, since nothing was staged |
| "not allowed to deploy to npm" | Rule A2 doesn't list the tag rule `v*` |
| "Stage" is red with `ENEEDAUTH` | npm didn't accept the identity for that package: a wrong value in C, or 48 hours passed. Delete the entry, make it again, Re-run failed jobs |
| "Stage" is red with a message on `repository` or provenance | `repository.url` in that `package.json` isn't exactly this repository. Fix on `main`, reject what was staged, move the tag |
| "Stage" is red with `fulcio` or `rekor` in the message | The public signing service didn't answer. Nothing is uploaded without its proof of origin. Later: Re-run failed jobs |
| Something staged is wrong | Reject it on npmjs.com. By npm's docs the version can then be staged again |
| Core is approved, an adapter fails | Core works without it. Fix the adapter, then Re-run failed jobs; hold step 12 until it is out |
| An approved version is bad | It can't be taken back. Move `latest` back and deprecate it (section 7 of the plan), then release the next number |

**If two versions wait at once,** approve the lower one first or reject it: each approval moves `latest` to that version.

## 7. Who makes the first upload of `mcpack-oidc`

**Recommendation: you, with the empty placeholder of B, and GitHub makes the first real one.** The upload has to come from somebody signed in to npm: the job can't create a package.

- **Placeholder first (recommended).** Every version with code in it is built by GitHub and carries npm's proof of origin, the same as the other two. It costs two commands and one rejection. The version `0.0.0-stage` stays visible for good.
- **You stage the real 2.0.0 by hand.** One step less, but the first version of the package that checks sign-in tokens would be the only one without proof of where it was built.
- **A stored npm token in GitHub.** It could create the package, and it is what this setup avoids.

If you say nothing: the first.

## 8. Where this differs from the plan

- **Node, not only npm, has a floor:** staging needs Node 22.14 or later; the build runs on 22.13.0, our floor. The upload job uses Node 24.24.0, checked against a fixed checksum. It brings npm 11.21.3, so the job installs nothing.
- **The job can't stage a package that doesn't exist.** The plan had it stage all three.
- **Downloading a staged file needs a signed-in npm account,** so the lead can't do it (step 9). Instead the lead checks the files GitHub built, and you compare the SHASUM on npmjs.com.
- **A rejected version can be staged again,** by npm's docs. The plan kept the next patch number ready.
- **GitHub now prefers a lock file for actions over pinning by commit.** The five actions here are GitHub's own and use no others, so pinning covers the same.
