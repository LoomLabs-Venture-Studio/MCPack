# Contributing

## Security problems

Don't report a vulnerability in an issue or a pull request. Follow the
[security policy](SECURITY.md).

## Build and test

You need Node.js 22.13 or later (`.nvmrc` has the version).

```bash
npm ci
npm run build
npm run typecheck
npm run typecheck:test
npm test
npm run check:invisible
```

- The multi-process suites run the built files, so build first: `npm run test:multi`.
- The fuzzers: `npm run fuzz` runs the cases a pull request runs. A finding prints its seed and case,
  and the command that runs that case again. If the fault is in a released version, report it
  privately (above). `test/fuzz/run.ts` says how to save a case, `npm run fuzz:self-test` checks that
  planted faults are found. CI runs seed 1 only: its logs are public, and a seed and a case number are
  enough to replay a fault before it is fixed. Run other seeds on your own machine:
  `npm run fuzz -- --seed 7 --minutes 20`.
- CI runs on Linux, with some jobs on macOS as well. Some tests are known to fail on macOS.
- The OIDC adapter: `npm --prefix packages/mcpack-oidc test` (also `typecheck` and
  `typecheck:test`).
- `docs/docs.md` is a copy of `README.md`. Change both together.

## Pull requests

- Branch from `main`, one change per pull request.
- Commit messages: `type(scope): description`.
- Put the docs and a `CHANGELOG.md` line in the same pull request as the code.

## Publishing rule

This repository is public. Everything committed to it, including the planning files in
`.planning/`, can be read by anyone.

- Design reviews of unbuilt work may be public.
- A known, unfixed hole in a released version stays out of `.planning/` and other public files
  until patched.
- Deployment material (real rulebooks, manifests, keys, custom risk engines and detectors)
  never enters the repository.
