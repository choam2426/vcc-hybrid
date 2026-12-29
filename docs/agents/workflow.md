# Development workflow

## Start a change

Use [GitHub Issues](https://github.com/choam2426/vcc-hybrid/issues) in `choam2426/vcc-hybrid`. Read the report and acceptance criteria before changing code. Use an issue for user-reported bugs and new features; prefer one for behavior changes and refactors. If a required issue is missing, ask before creating it.

Use a short-lived branch from `main`, for example `fix/10-writer-tools` or `chore/development-workflow`. Keep concurrent changes in separate working trees. Write commit and PR titles in English describing the change.

Use a PR for product code, tests and CI. Prefer a PR for usage and design documentation. Maintainers may commit a correction that leaves the meaning unchanged or a release-only version bump directly to `main`. Neither exception authorizes an agent to push to `main`.

## Verify and review

For code, test or CI changes, follow the [setup and local checks](../../CONTRIBUTING.md#run-the-checks) in the working tree you are using. During development, run the relevant test file, for example `node --test test/files.test.mjs` for file summaries. Run the full sequence on the final PR candidate. For documentation alone, check the links, commands and claims against their sources. [CI](../../.github/workflows/ci.yml) runs the full sequence on PRs to `main`, including documentation changes.

Review the final diff against the issue or agreed scope. For changes to recorded facts, check both false positives and omissions. For writer changes, distinguish user decisions from extension notices and check what happens when a write fails. For performance claims, account for extra model calls as well as time saved. Agree on scope and cost before running real-model tests or benchmarks.

## Finish a task

Prepare an English PR title and description covering user impact, related issues, verification and remaining limits. Use a non-closing reference such as `Refs #10` unless issue closure was requested.

For a standalone PR task, a request to **finish** (마무리해) includes these steps once review and local checks pass:

1. Check the proposed commits against the current remote base and branch. Stop if the push would include unrelated changes or overwrite remote work.
2. Confirm that `origin` points to `choam2426/vcc-hybrid`. Push the verified work branch and open or update its PR against `main`.
3. Check the `verify` job for the current PR revision. Report the PR URL and result. A missing, pending, skipped or failed check is not a pass.

An implementation request alone stops at local preparation. A push-only request does not include opening a PR. For a direct-commit exception, ask before any remote action. Merging, writing to issues, deleting branches or worktrees, changing repository settings, tagging and publishing each require explicit authorization.

## Merge and release

After CI passes, maintainers may squash-merge their own PRs without a second approval. A maintainer reviews external PRs before merging. Keep `main` releasable. Report a merged fix as merged, not published.

Group routine changes into releases; prepare an urgent fix separately when warranted. Before release, verify the candidate with the full local checks and reconcile the version in `package.json`, `package-lock.json` and `CITATION.cff`. Use the [release notes template](../../.github/release-notes-template.md) to summarize changes since the previous release, compatibility steps and checks actually run. After an authorized npm publication, verify the published version before announcing availability in GitHub Releases or replying to reporters.
