---
name: release
description: Run the DisQord release process. Use when cutting a new version (e.g. `/release 1.5.0`) — bumps the version, generates a versioned CHANGELOG.md, prunes released change docs, commits, tags, pushes, and publishes a GitHub release whose notes are that version's CHANGELOG section.
---

# Release Workflow

Create a new release for DisQord version v<version>.

Procedures specific to the deployment live in `.ops/README.md` at the repository root, which the operator links in and git ignores (AGENTS.md, Release).
In a linked worktree, run `mise run setup` before anything else: it installs the dependencies the checks need and links `.ops`, which otherwise exists only in the main worktree.
Read `.ops/README.md` before starting; when it can be read, follow its steps before publishing (before Step 6) and its rollout check (Step 7.3).
When it cannot be read, follow this file alone, including the preparation at the start of Step 6, and say in the final report that the deployment's procedures could not be read.

## Pre-flight Checks

1. Confirm the working tree is clean (`git status`) and that `HEAD` is the fetched `origin/main`: after `git fetch origin`, `git rev-parse HEAD origin/main` prints the same commit twice. If not, stop and bring the checkout to `origin/main` first.
2. Confirm lint passes: `bun run lint`
3. Confirm typecheck and the test suite pass: `bun run test`
4. Run the default end-to-end scenarios once against the real bot: `bun run e2e`. Skip them when the bot's behaviour has not changed since the previous release, that is, when `git diff "$(git describe --tags --abbrev=0)" HEAD -- src package.json bun.lock mise.toml` prints nothing or only changes to comments, types, development dependencies, or tools other than bun; when that is not clear from the diff, run them. `Dockerfile` is not in the list because the run starts the bot with the local bun, so it cannot show the effect of an image change. When they are skipped, say so and why in the final report. A failure caused by the model or the network (a 429 from a free model, for example) is not a release blocker by itself; rerun, and report what failed.
5. List the open manual checks of implemented-but-unreleased work, which lives in `status: in-progress` designs: `grep -l '^status: in-progress' docs/changes/*/design.md | xargs -r grep -n -- '- \[ \] 手動確認'`. A `planned` or `investigating` design's manual checks belong to work that is not in this release. If any exist, stop and ask the user to do them (each task says how; `bun run e2e stop` covers the stop button). Tick the task and move the design to `status: implemented` once its other tasks are done. A check the user waives stays unticked: write in the design that it was skipped and why, and count it as done for the status. Merge the tick or that note, with the status change, through a `[docs]` PR before Step 1, because Step 3 deletes an implemented folder and an uncommitted edit never reaches history. After it merges, bring the checkout to the new `origin/main` and run the checks again from 1. Do not release past an open manual check unless the user says to.

## Step 1: Update package.json

Edit `package.json` to set `"version": "<version>"`.

## Step 2: Update CHANGELOG.md

Generate CHANGELOG.md before creating the tag, and assign the unreleased commits to the target version explicitly:

```bash
mise exec -- git-cliff --tag v<version> --output CHANGELOG.md
```

`mise exec` を通すのは、シェルの PATH に別の backend や版の git-cliff が残っていても `mise.toml` で固定した版を使うため。

Confirm the first release heading is `## [<version>]` rather than `## [Unreleased]`.

Validate that the target version has exactly one valid section using the same parser as the startup announcement; stop if this command fails:

```bash
bun scripts/checkReleaseNotes.ts <version>
```

## Step 3: Prune released change docs

Delete every `docs/changes/<name>/` folder whose `design.md` has `status: implemented`, rewriting the links other documents make into those folders to permalinks at the current commit:

```bash
bun scripts/prune-released-changes.ts
```

The permalinks point at HEAD, so the script refuses to run when a folder to delete holds a file HEAD does not have (untracked, ignored, or only staged). Uncommitted edits to files already in HEAD are accepted: the link then shows the committed version.
It rewrites Markdown anywhere in the repository except `CHANGELOG.md`, which git-cliff regenerates.
If a line still names a folder to delete in a form it does not rewrite, it lists those lines and stops without changing anything; replace them with a permalink by hand and rerun.
If a design to delete still marks an open decision with 要判断, it lists those lines and stops without changing anything; move each decision into a design that stays (a new `investigating` design when none fits) or settle it with the user, then rerun.
`docs/progress.md` is generated from the remaining folders' frontmatter, so do not edit it by hand.
Step 5 commits with `LEFTHOOK=0`, which skips the pre-commit generator, so regenerate it explicitly:

```bash
bun run generate:readme
```

## Step 4: Format and Validate Markdown

Format Markdown, then confirm no Markdown lint errors remain:

```bash
bun run format:md
bun run lint:md
```

## Step 5: Commit and Tag

リリースコミットは `origin/main` の先頭に直接積む（この手順に限り意図的）。main の checkout でも、detached の worktree でもよい。
main の checkout では pre-commit のブランチガードが直コミットを止めるので `LEFTHOOK=0` で明示的にバイパスする。
対象は `package.json` / `CHANGELOG.md` / `docs/progress.md`、`docs/changes/` 配下の削除、Step 3 のスクリプトがリンクを書き換えた Markdown に限定する。
pre-flight で作業ツリーがクリーンなことを確かめているので、`git add -u` で追跡済みファイルの変更と削除をまとめて入れれば、この範囲に収まる。コミット前に `git status` で想定外のファイルが無いことを確かめる。
lint / typecheck / test は pre-flight で完了しているため、リリースコミットでは再実行しない。

```bash
git add -u
LEFTHOOK=0 git commit -m "[release] bump version to v<version>"
git tag v<version>
git push --atomic origin HEAD:refs/heads/main refs/tags/v<version>
```

## Step 6: Create GitHub Release

Create the GitHub Release from the pushed tag, using this version's CHANGELOG section as its notes.
`--strip header` keeps the footer, whose link definition makes the version heading link to the compare view.
Publishing can start the production rollout at once (README's 本番へのデプロイ section), so the commands are chained: if git-cliff fails or the notes lack this version's heading, nothing is published.

Work the new version needs before it starts (a new or changed environment variable or default in `src/config/envVars.ts`, a change to the volume or the deployment's definition) is done before publishing.
When `.ops/README.md` was read, its steps before publishing say how.
Otherwise ask the user which version the deployment runs, collect such work from `git log v<running version>..HEAD` and the pull requests it lists, show it to the user, and do not publish until the user answers that it is done.
This skill does not know the deployment's settings, so the list is a set of candidates, not a complete one.

```bash
notes=$(mktemp) &&
  mise exec -- git-cliff --latest --strip header --output "$notes" &&
  grep -q '^## \[<version>\]' "$notes" &&
  gh release create v<version> --title "v<version>" --notes-file "$notes" --verify-tag
```

`--verify-tag` must remain enabled so the command fails instead of creating a tag from another revision.

## Step 7: Verify

1. Confirm the release is published: `gh release view v<version>`
2. Confirm that the image publish run for this release succeeded. Find the release-triggered run for the release commit (a manual run of the same commit adds only the SHA tag) with `gh run list --workflow publish-image.yml --event release --commit "$(git rev-parse "v<version>^{commit}")" --json databaseId,status,conclusion` (it can take a few seconds to appear after publishing; an empty list means it has not started yet, not that it succeeded), then wait for it with `gh run watch <databaseId> --exit-status`. If only the `attest` job failed, re-run the failed jobs; the image is already pushed. If `publish` failed, check whether `ghcr.io/atefandrus/disqord:v<version>` exists before acting, because a run can fail after an earlier run already pushed it (a full re-run stops at the existing-tag check): `docker manifest inspect ghcr.io/atefandrus/disqord:v<version>`. If the tag exists, the deployment can pick it up; do not publish again. If it does not, production stays on the previous version, because there is no image to switch to; fix the cause and re-run the workflow.
3. The rollout. When `.ops/README.md` was read, follow its check after publishing. Otherwise do not check it, and report "イメージは公開した。デプロイ先での切り替わりは確認していない": without the deployment's procedure the agent cannot tell whether `ADMIN_API_BASE_URL` in `.env` names that deployment, and `/health`'s `version` is the value in `package.json`, so it alone does not show which image is running.
4. Report the release URL to the user
