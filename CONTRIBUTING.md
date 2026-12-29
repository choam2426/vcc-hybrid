# Contributing to vcc-hybrid

For a bug report or a new feature, start with a [GitHub issue](https://github.com/choam2426/vcc-hybrid/issues). For a bug, include the Pi and vcc-hybrid versions, what you expected, and the smallest example that shows what happened instead. Use invented messages and tool results rather than posting a private session.

## Run the checks

Use the Node version in [mise.toml](mise.toml). If you use [mise](https://mise.jdx.dev/), run `mise install node` with mise active in your shell. Only Node and its bundled npm are needed for these checks.

From the repository root in a fresh checkout:

```sh
npm ci
npm run typecheck
npm test
node test/e2e/live-request.mjs
```

The last command is separate from `npm test`. It runs Pi against a local mock endpoint. Look for three `ok` lines: manual compaction, compaction during a run, and an index written ahead of compaction. None of these checks need provider credentials or saved conversations.

To try just the mock scenarios with another CLI, set `PI_CLI_PATH` to that installation's `dist/cli.js` and repeat the last command. This does not switch the packages used for type checking or unit tests. The [verification notes](docs/method.md#verification) distinguish these checks from real-model runs and benchmark replay.

### Reproduce the PR check

From the repository root, run:

```sh
npm run verify:pi
```

The [compatibility check](scripts/verify-pi.mjs) asks npm for every stable release of `@earendil-works/pi-coding-agent` from 1.10.0 onward, including patches. New releases enter the next run automatically. Prereleases are excluded. A failed lookup, a missing baseline release or a failure on any version fails the `verify` job.

For each version, the command runs `npm ci` and, if needed, installs all four Pi packages at that version without saving changes. It prints and checks their versions and the local CLI version, then runs the type check, unit tests and three mock scenarios. It overrides `PI_CLI_PATH` for this run. Use a separate checkout if another process needs `node_modules`: the command replaces it for each version and checks the pinned development version last. If interrupted, run `npm ci` to restore the pinned packages.

## Send a change

Branch from `main` and open a pull request against `main`. Link the issue if there is one. For a fix, show how to reproduce the failure and how you checked that the fix preserves the corresponding successful case. For example, a failed edit should not count as a change, but it should not erase an earlier successful edit either.

Describe what changes for users, any limits or compatibility concerns, and the checks you ran. Keep the [English](README.md) and [Korean](README.ko.md) usage instructions consistent when commands or settings change.

A maintainer reviews external contributions. PRs are squash-merged after [CI](.github/workflows/ci.yml) passes. A merged change reaches npm users in a separate [release](https://github.com/choam2426/vcc-hybrid/releases).
