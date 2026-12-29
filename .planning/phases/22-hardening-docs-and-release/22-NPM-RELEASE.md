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
| Done on 2026-12-28, after your yes | The lead | A: two GitHub rules |
| **Release day**, before the trial | You | B: reserve the name `@llvs/mcpack-oidc` |
| **Release day**, after B | You | C: tell npm to trust the workflow, for each package |
| After 2.0.0 is out | You | D: close the old way in |

**Why B and C wait for release day:** npm drops a trusted publisher that hasn't published within 48 hours. npm doesn't say whether a staged package counts or only an approved one, so do C, the trial (section 5), the tag and the approval within 48 hours.

### A. Two GitHub rules (set on 2026-12-28)

The checks in `release.yml` hold only for a tag on a commit that has that file as `main` does. Somebody who can push could push a changed copy, on a tag or on a branch, and it would get the identity at npm. The two rules:

1. **Settings, Rules, Rulesets:** `release tags`, Active, target `v*`, with Restrict creations, updates and deletions. Bypass list: Repository admin. Only an admin can make, move or delete a release tag.
2. **Settings, Environments:** `npm`, under Deployment branches and tags the **tag** rule `v*`. No reviewers and no secrets. A run of a branch doesn't get the identity.

**Whom they stop: somebody who can push and isn't an admin. Today that is nobody.** Both accounts with access are admins, and an admin passes both rules. What stops an admin, or somebody who has taken over an admin's account, is your approval on npm and the comparison before it. `main` takes direct pushes too, so "a commit of `main`" doesn't mean that anybody reviewed it.

If the environment is ever deleted, GitHub makes it again without any rule at the next release.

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
npx npm@11.21.3 stage publish --access public --tag placeholder
```

npm then shows a public version `0.0.0-stage` with a text of its own. It stays in the version list for good, by a user's account, not npm's docs. Your `0.0.0` waits in the staging area. **Don't approve it.** After C, open Staged Packages on npmjs.com and reject it. (`--tag placeholder` is there so that an approval by mistake, later, can't take `latest` from 2.0.0.)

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

The trial of section 5 comes first.

1. **The lead** checks that CI is green on the commit of `main` and that the commit is the audited one (section 5, step 6), then pushes the one tag:
   `git tag v2.0.0 <commit> && git push origin v2.0.0` (never `--tags`).
2. **GitHub** runs "Release": a build, the same rehearsal as the "Release check" of a pull request (under 2 minutes there), and the upload. The run's page lists each package with a **SHASUM**, and what was left out and why. An adapter that changed without a new number is one of those.
3. **The lead** builds the same commit in a fresh clone and compares it with what GitHub built:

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

   It gives you the three SHASUMs from its own computer. A pass means that GitHub and the lead made the same files, with the same modes, from the same commit and lock file, and that npm unpacks those files and no others: the check writes each archive again from the files it read, as `npm pack` does, and refuses it if any byte of the unzipped archive differs. It knows how npm 10.9.2 (GitHub's build), 10.9.9 and 11.21.3 write; if another npm writes differently, it fails, and the check has to be changed first. A pass doesn't mean that the source, the compiler or a locked package is good: a fault there is in both builds.
4. **You** open npmjs.com, your account, **Staged Packages**. For each package compare the name, the version, the tag (`latest`) and the SHASUM with the lead's list. Then look at npm's own record of each:

   ```bash
   npx npm@11.21.3 login
   npx npm@11.21.3 stage list
   npx npm@11.21.3 stage view <id> --json
   ```

   **The SHASUM proves that npm holds the file the lead compared, and no more.** npm keeps each package's dependencies, commands and scripts in a record of its own, sent beside the file, and an install takes the dependencies from the record. Only the upload job sends it, so a false one means that somebody got into that job. If `stage view` lists dependencies, core and OIDC must have none, and embeddings only `@huggingface/transformers`. npm's docs don't say whether it lists them; if it doesn't, step 5 is the first look at them, after your approval.

   All as expected: **Approve**, with your second factor, in the order core, OIDC, embeddings. If npm offers "Add to batch", you can approve the three at once. Anything different: **don't approve**, tell the lead.
5. **The lead** goes on at once with step 11 of the plan, in the folder of step 3. This compares what npm serves with the local build, and npm's record with each `package.json`:
   `node scripts/release-check.mjs --core 2.0.0 --oidc 2.0.0 --embeddings 1.2.0 --same-as local --release 2.0.0`
   If it fails: "An approved version is bad" in section 6.

Approve is greyed out while npm still checks a file: wait a little and reload. An approved version is final: it can't be replaced, only followed by a newer one.

## 4. The same tag a second time

Use **Re-run failed jobs** on the run's page. It uses the same commit and the tarballs already built, so it never picks up a fix.

- A package that npm already has in staging is refused by npm: nothing is replaced. The job goes on with the others and ends red, and the summary says which one was staged now.
- A new run of the tag (all jobs) leaves out what is already public. If everything is, it stops before it builds.
- Cancel a run before you move or delete its tag, and don't re-run it afterwards. The upload job doesn't look at the tag again, so it would stage the old files, and npm would then refuse the right ones.
- A second tag waits for the first run. A third cancels the one that waits.
- "Re-run all jobs" is untried: it may stop because the tarballs' artifact exists.

## 5. Pre-releases

A tag such as `v2.0.0-rc.1` (`alpha`, `beta` or `rc`) stages core and the OIDC package under the tag `next`, so `npm install @llvs/mcpack` never gets them. The embeddings adapter is left out: npm doesn't install it beside a pre-release, and the "Release check" of a pull request doesn't try to. The release guard holds for pre-releases too, so none can go out before `sameUserCheckReady` is set.

**The trial with `v2.0.0-rc.1`** (you said yes on 2026-12-28) comes between steps 8 and 9 of the plan, after B and C. Before step 8 the release guard, or the check that the commit is on `main`, would stop it. From step 8 to the tag `v2.0.0`, nothing else is merged into `main`.

1. **The lead** notes the audited commit: the merge of step 8, called `<audited>` here.
2. A pull request sets the versions, in three files, and is merged:

   ```bash
   npm version 2.0.0-rc.1 --no-git-tag-version
   (cd packages/mcpack-oidc && npm version 2.0.0-rc.1 --no-git-tag-version)
   ```

3. **The lead** pushes the tag `v2.0.0-rc.1` on that merge. GitHub stages core and the OIDC package as `next`.
4. **The lead** builds that commit in a fresh clone and downloads GitHub's files, as in section 3, step 3. The last two commands are:

   ```bash
   node scripts/release-check.mjs --core release/llvs-mcpack-2.0.0-rc.1.tgz --oidc release/llvs-mcpack-oidc-2.0.0-rc.1.tgz --embeddings none --same-as local
   shasum release/*.tgz
   ```

5. **You** compare both packages as in section 3, step 4 (the tag is `next`), and then **reject** both.
6. A second pull request sets the versions back, with the same two commands and `2.0.0`, and is merged. Nothing else may differ from what was audited. This must print nothing and exit 0; the commit it names is the one to tag `v2.0.0`:
   `git diff --exit-code <audited> <commit>`
   If it prints anything, that change wasn't audited: take it out, or go back to step 2 of the plan.

**The trial doesn't show** that npm accepts the embeddings adapter from the workflow, and it doesn't run the checks that only a final version gets (dates, "in progress" notes). Both run first at `v2.0.0`; step 2 of the plan has run the second on the candidate.

**1.1.x fixes** don't use this job: their commits aren't on `main`. They are published by hand: as `latest` until you have approved 2.0.0, as 1.1.2 was, and from then on with `--tag v1`, unless `latest` had to be moved back to 1.1.x. Before 2.0.0, `--tag v1` would keep a fix from the users who need it.

## 6. When a step fails

**One rule for every failed release. Before your first approval, the tag moves; after it, the next number.**

- **Nothing approved yet:** nothing is public, so every failure up to here is safe. Cancel the run, reject what is staged, fix on `main` (a fix under `src/` goes back to step 2 of the plan), then move the tag:

  ```bash
  gh run cancel <run id>
  git push origin --delete v2.0.0 && git tag -d v2.0.0
  git tag v2.0.0 <new commit> && git push origin v2.0.0
  ```

- **One package or more approved:** the tag stays where it is. The fix is released as the next number, `v2.0.1`, for core and the OIDC package together.

| What you see | What it means, and what to do |
|---|---|
| "Check the tag" is red | The log says which: not on `main`, another version, or lower than `latest`. Nothing was built. The rule above |
| "Release guard" is red | A switch in `package.json` isn't `true`. It is a decision of the board, not a fault |
| "Rehearse" is red | The packages or the docs aren't ready; the `FAIL` lines say what. If only a download failed: Re-run failed jobs. If not: the rule above |
| "not allowed to deploy to npm" | Rule A2 doesn't list the tag rule `v*` |
| "Stage" is red with `ENEEDAUTH` | npm didn't accept the identity for that package: a wrong value in C, or 48 hours passed. Delete the entry, make it again, Re-run failed jobs |
| "Stage" is red with a message on `repository` or provenance | `repository.url` in that `package.json` isn't exactly this repository. The rule above |
| "Stage" is red with `fulcio` or `rekor` in the message | The public signing service didn't answer. Nothing is uploaded without its proof of origin. Later: Re-run failed jobs |
| "Stage" is red with "no tarball to stage" or "not one of the build job's tarballs" | The build job handed over names that don't match its files. Nothing was uploaded. It is a fault in `release.yml` or `release-tag.mjs`: the rule above |
| Something staged is wrong | The rule above. By npm's docs a rejected version can be staged again |
| Core is approved, an adapter's **upload** failed | Core works without it. Re-run failed jobs, compare, approve. Hold step 12 until it is out |
| Core is approved, an adapter **itself** is wrong | Reject the adapter. A re-run would stage the same files again. Fix it on `main` and release `v2.0.1`. Hold step 12 until it is out |
| An approved version is bad | It can't be taken back. **You** move `latest` back to the last good version, as below, then the fix goes out as the next number |

**Moving `latest` back.** The last good version of core is **1.1.2** today, or a newer 1.1.x if there is one by then. Never an older one: 1.1.2 is a security patch.

```bash
npx npm@11.21.3 login
npx npm@11.21.3 dist-tag add @llvs/mcpack@1.1.2 latest
npx npm@11.21.3 deprecate @llvs/mcpack@2.0.0 "<reason>. Use 1.1.2 until 2.0.1 is out."
npx npm@11.21.3 view @llvs/mcpack dist-tags
```

The last command must show `latest: '1.1.2'`. Whoever has 2.0.0 installed keeps it. `mcpack-embeddings` 1.2.0 works beside 1.1.x too, so leave it unless it is the bad one; its last good version is 1.1.0. `mcpack-oidc` has no earlier good version: deprecate it only.

**If two versions wait at once,** approve the lower one first or reject it: each approval moves `latest` to that version.

## 7. Who makes the first upload of `mcpack-oidc`

**Recommendation: you, with the empty placeholder of B, and GitHub makes the first real one.** The upload has to come from somebody signed in to npm: the job can't create a package.

- **Placeholder first (recommended).** Every version with code in it is built by GitHub and carries npm's proof of origin, the same as the other two. It costs two commands and one rejection. The version `0.0.0-stage` stays visible for good, by a user's account.
- **You stage the real 2.0.0 by hand.** One step less, but the first version of the package that checks sign-in tokens would be the only one without proof of where it was built.
- **A stored npm token in GitHub.** It could create the package, and it is what this setup avoids.

If you say nothing: the first.

## 8. Where this differs from the plan

- **Node, not only npm, has a floor:** staging needs Node 22.14 or later; the build runs on 22.13.0, our floor. The upload job uses Node 24.24.0, checked against a fixed checksum. It brings npm 11.21.3, so the job installs nothing.
- **The job can't stage a package that doesn't exist.** The plan had it stage all three.
- **Downloading a staged file needs a signed-in npm account,** so the lead can't do it (step 9). Instead the lead checks the files GitHub built, and you compare the SHASUM on npmjs.com.
- **A rejected version can be staged again,** by npm's docs, so a release that fails before the first approval keeps its number.
- **GitHub now prefers a lock file for actions over pinning by commit.** The five actions here are GitHub's own and use no others, so pinning covers the same.
