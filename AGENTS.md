# DisQord

Discord bot that answers in a channel by relaying the conversation to an LLM through OpenRouter.

Read [docs/progress.md](docs/progress.md) first for the active backlog.
The command list and environment variables are in [README.md](README.md), management API operations in [docs/admin-api.md](docs/admin-api.md), and per-feature designs in `docs/changes/<name>/design.md`.

## Commands

```bash
mise run setup     # bun install and create .env; in a linked worktree, copy the main worktree's .env and database
bun dev            # watch mode
bun start          # production start
bun run test       # typecheck, then the test suite
bun run lint       # biome check
bun run format     # biome format --write
bun run lint:md    # markdownlint-cli2
bun run preview    # render the bot's UI to PNG under .preview/
bun run e2e        # drive the real bot through Discord with a tester bot (not in CI)
bun scripts/admin.ts message <link>  # a deployed bot's conversation and logs around a message
bun scripts/admin.ts channel <id> --since <ISO>  # a channel's messages and the logs since a time
bun scripts/admin.ts reports [--since <ISO>]  # the replies users reported
bun scripts/admin.ts report <id>  # a reported reply and the messages around it
bun scripts/reply-gate-eval.ts [--runs N] [--split train|test|all] [model ...]  # judge the hand-written reply-gate cases with decision models (paid)
bun scripts/reaction-gate-eval.ts [--runs N] [--split train|test|all] [--per-case]  # judge the hand-written reaction-only cases with the decision model (paid)
bun scripts/tool-choice-eval.ts [--runs N] [--split train|test|all] [model ...]  # which client tools the first response calls, through the real chat path (paid)
```

- The three evals keep their cases in a fixed train and test split, and print the test split as totals only. Whoever changes a gate question, a threshold, or a tool description reads the train cases one by one but only the test totals, and keeps a change only when both improve beyond the run-to-run spread; the procedure and the pass criteria are in [docs/evals.md](docs/evals.md).

- `bun test` runs bun's built-in runner and skips the typecheck. `bun run test` is the one that does both.
- `bun run preview` renders what `embedBuilder` / `statusMessage` / `buttonBuilder` / `chatContainerBuilder` actually produce, so a UI change can be reviewed by reading the PNGs instead of by starting the bot. `scripts/` is in `tsconfig.json`'s `include`, so `bun run typecheck` fails when a preview fixture imports a symbol a UI module no longer exports.

## Conventions that differ from defaults

- File names are camelCase (`chatService.ts`), classes PascalCase, interfaces are `I` + PascalCase (`IChatService`), constants UPPER_SNAKE_CASE.
- Data access goes through a repository, business logic through a service, and dependencies are passed by constructor injection.
- Give functions explicit return types, use `import type` for type-only imports, and do not use `any`.
- Biome owns formatting and import order. Do not hand-tune either.
- Replies longer than a Discord message must go through `splitTextIntoMessages` in `src/utils/chatContainerBuilder.ts` rather than a new length check.

## Generated files

`bun scripts/generate-readme.ts` fills the `<!-- AUTO:*:START/END -->` sections of README.md, this file, `.env.example`, and docs/progress.md from `src/bot/commands/` and `src/config/envVars.ts`.
The pre-commit hook runs it and stages the results, so edit the source instead of the generated block.

Deleting an AUTO marker breaks every commit in the repository: the generator throws `Marker not found` and the hook fails before anything else runs.

Two open PRs that both change `docs/changes/` frontmatter can conflict in `docs/progress.md` once one of them merges, and GitHub starts no `pull_request` workflow for a PR while it conflicts, so its new head commit gets no checks rather than failing ones.
Merge `origin/main`, take its `docs/progress.md`, and rerun `bun scripts/generate-readme.ts`.

## docs/changes (per-feature design docs)

- One folder per change, `docs/changes/<kebab-case-name>/design.md`, copied from [TEMPLATE.md](docs/changes/TEMPLATE.md). The template owns the frontmatter schema and the section list; the title heading is the Japanese feature name.
- Work to be picked up later is written here, not opened as a GitHub Issue: the backlog lives in these folders, and the Issue templates under `.github/ISSUE_TEMPLATE/` are for reports from outside.
- `status` moves `investigating` (design under discussion) → `planned` (design settled) → `in-progress` (implementation started) → `implemented` (merged to main). The PR that completes the implementation sets `implemented` itself, so the value is in place when it merges. A design whose implementation is complete but still has an open `手動確認` task stays `in-progress`; `/release` sets it to `implemented` once the user has done the checks. `/release` deletes only `implemented` folders, so a finished design left at `in-progress` stays in the backlog after the release.
- The backlog in docs/progress.md is generated from that frontmatter and lists every unreleased folder, so a change that is implemented but not yet released still appears there.
- The folder is the unit of backlog item, release, and deletion, so split by release unit rather than by document size. Sub-features that ship together stay in one folder, separated by `---` in the Design section, or move to `design.<subfeature>.md` with `design.md` as the index when they are large and share a core. Split a sub-feature into its own folder only when it will ship separately.
- Delete the folder at release, as the last item in Tasks. Git history is the archive.

## Testing

- `bun:test`, with tests under `tests/`.
- Replace `fetch` globally with `mock()`, open SQLite as `:memory:`, implement repository and service interfaces with `mock()`, and assert console output with `spyOn()`.
- A service that reads the current time takes it as a `now: () => number` constructor argument defaulting to `Date.now`, as `ConversationWindowService` and `DiscordInfoService` do, and a test that dates its fixtures from a fixed time passes that time in. A service that reads `Date.now()` directly makes such a test start failing once the fixed date has passed.
- `src/config/index.ts` loads `.env` when it is imported, so locally every test runs with your `.env` while CI has none, and `bun test` sets `NODE_ENV=test`, which the config schema rejects. A test that calls `loadConfig()` sets every variable it depends on, `NODE_ENV` included. Move `.env` aside and run `bun run test` to reproduce CI.

### End-to-end (`bun run e2e`)

- A second bot account posts into a dedicated channel over REST and the replies are read back over REST. Nothing else may use that channel during a run: reply pages carry no reference to their trigger, so replies are attributed by author and position. It starts the bot itself, so stop any running dev bot first or pass `--no-spawn`. It needs `E2E_TESTER_BOT_TOKEN`, `E2E_TESTER_BOT_ID`, and `E2E_CHANNEL_ID` in `.env`, and the tester bot needs the Message Content intent.
  Prepare a linked worktree with `mise run setup`; it copies the database with the `sqlite3` command and leaves an existing `.env` or `data/disqord.db` as it is. Except with `--no-spawn`, the run stops before starting the bot when the database is missing or holds no settings for the guild under test.
  To use another database, change `DATABASE_PATH` in `.env`: mise's `env_file` setting loads `.env` over the shell's environment, so `DATABASE_PATH=... bun run e2e` has no effect when mise's shim or `mise exec` starts bun.
- The guild under test must have the 応答 → LLM 詳細表示 setting in the `/config` panel on: the usage footer is how the script recognises a finished reply, and without it every scenario times out.
- The `/config` settings the scenarios need can be switched without a Discord client: they are columns of `guild_settings` in the bot's `DATABASE_PATH`, whose names `sqlite3 "${DATABASE_PATH:-data/disqord.db}" "select name from pragma_table_info('guild_settings')"` lists (the table and its migrations are in `src/db/schema.ts`; read the names there rather than guessing them from the panel's labels), and `SettingsService` reads them from the database on every request, so updating the row in the database of the bot that serves the run takes effect, for example `sqlite3 "${DATABASE_PATH:-data/disqord.db}" "update guild_settings set web_search_enabled=0 where guild_id='<guild of E2E_CHANNEL_ID>'"`. Afterwards leave each setting as the bullet for its scenario says. This is how a code path that depends on a setting, such as the no-search path, is exercised end to end.
- It runs on the model the development guild selected with `/model <model>`.
  Use `z-ai/glm-5.3-flash` by default: it takes text, tools, and images, and returns reasoning text. It has no PDF input of its own, but the bot sends PDFs to the model with OpenRouter's file parser, which hands such a model the extracted text.
  `reasoning` passed on it on 2026-10-10; the other named scenarios have not been run on it.
  When a scenario fails on it without a code fault, rerun on `anthropic/claude-haiku-5.5`, on which the default scenarios and every named scenario that existed on 2026-10-10 passed then, except `reasoning` (it returns no reasoning text) and the unmeasured `stop` and `shutdown`.
  Avoid `meta/muse-ember-1.1` except to exercise the resend without reasoning items in `toolLoop.ts`: on 2026-12-19 it left one of six `tweet` runs without a reply, for a reason not found, and showed no reasoning text. Only some of its endpoints take files, so `view-attachment` takes that resend on the runs whose first turn another endpoint answered, and the bot then logs `resending without reasoning items`.
  `google/gemini-3.5-flash-lite` fails instructions often enough to fail a scenario without a code fault; on 2026-09-27 it answered `long` with only the code block and passed on the rerun.
  Avoid `:free` models, whose upstream 429s fail the run for reasons unrelated to the code.
  Each PASS line prints the model that actually answered and its cost, and the run ends with a `COST` line; `scripts/e2e/cost.ts` says what each figure covers.
- Before merging a PR, run only the scenarios that execute code the PR changes, and put the result in the PR body.
  Decide from the diff: follow each changed function up through its callers, and check whether a scenario reaches it, through its message or a job it registers, under the settings that scenario needs. Code that runs when the bot starts is reached by every run that starts the bot, so `chat` alone is enough for it. A scenario whose own code changed is run itself. A PR that only updates dependencies or bun changes no code of this repository, so it runs none; the next release runs the defaults when the update reaches the bot, and code that only a named scenario reaches stays unchecked by e2e.
  The defaults cover a mention and its streamed reply (`chat`), X post expansion (`tweet`), a reply split over pages (`long`), and attachments (`image`, `pdf`); the bullets below name the scenarios for the other paths. This rule takes precedence over the wording of those bullets: where one says to run scenarios for a change, with the defaults or other scenarios in addition, run only those of them that reach the change. A pair that a bullet says must be named in the same run, such as `history-set` and `history-recall`, is still run whole.
  When none does, as with a slash command's handler, a panel opened or pressed by a user, or an error path no scenario triggers, run none and give that reason in one line in the PR body.
- For a release, the `/release` skill's pre-flight runs the default scenarios once, or skips them when the bot's behaviour has not changed since the previous release; the check is written there.
- `bun run e2e bot-reply-embed bot-reply-v2 bot-reply-tweet` runs only when named.
  Enable 会話履歴 and LLM 詳細表示, and enable ツイート展開 for `bot-reply-tweet`.
  Run these three scenarios in addition to the defaults before merging a PR that changes external Bot reply quotes or reply-target X expansion, and turn 会話履歴 off afterwards.
- The default `tweet` scenario and the three scenarios above require the spawned child's outgoing LLM input observations as well as the model's reply; missing observations fail, and `--no-spawn` cannot run these scenarios.
  `tweet` also requires ツイート展開 and LLM 詳細表示.
  On failure, inspect `.e2e-failures/*.input.json` together with the reply-components JSON.
  Fixture construction, input assertions, and tester-history handling are defined in [scenarios.ts](scripts/e2e/scenarios.ts), [input.ts](scripts/e2e/input.ts), [preload.ts](scripts/e2e/preload.ts), and [their tests](tests/unit/scripts/e2eInput.test.ts).
- `bun run e2e search` runs only when named: it needs the 機能 → Web 検索 setting enabled in the `/config` panel in the guild under test (turn it off afterwards) and pays for each search. Run it, in addition to the default scenarios, before merging a PR that changes web search: `src/llm/tools/webSearch.ts`, how `openrouter.ts` or `toolLoop.ts` handle server tools, or how search results are shown. It stays out of the default run because the default run cannot switch the guild setting and every default run would pay for searches. It checks the date of a fixed past release, so a model that already knows the date still passes. It also looks for the result links under the answer, because `Searches: N` in the footer counts billed searches, which says nothing about their results; that check matches text, so it catches links missing from the reply rather than proving the bot appended them. `google/gemini-3.5-flash-lite` sometimes gets the year wrong even after searching.
- `bun run e2e history-set history-recall history-window read-earlier view-attachment view-image` runs only when named, and `history-set` and `history-recall` must be named in the same run. The history scenarios need the 機能 → 会話履歴 setting enabled in the `/config` panel in the guild under test (turn it off afterwards). `history-set` posts a passphrase and `history-recall` asks for it back through the Discord window, `history-window` checks that an unmentioned tester message is included, `read-earlier` checks an older message through the client tool, and `view-attachment` and `view-image` check that a previously posted PDF and image are opened through the client tool. `view-image` also fails on a model that silently drops images returned by a tool; the scenario's comment in `scripts/e2e/scenarios.ts` lists the models observed either way. Run the named scenarios, in addition to the default scenarios, before merging a PR that changes history reading or eligibility (`src/services/conversationWindow.ts`, `src/services/messageEligibility.ts`, `src/services/replyRecordService.ts`, `src/llm/tools/readEarlierMessages.ts`, `src/llm/tools/viewAttachment.ts`, or the history paths in `chatService.ts` and `messageCreate.ts`).
- `bun run e2e history-tweet` runs only when named and needs 会話履歴, ツイート展開, and LLM 詳細表示 enabled in the guild under test, with a model that supports tools (turn 会話履歴 off afterwards).
  The tester posts an X URL without mentioning the bot, asks in a separate message for a summary, and checks that `read_x_post` was called and that the reply quotes the post's text.
  It requires the spawned bot's logs to verify the call, so `--no-spawn` cannot run it.
  A rerun in the same channel can fail without a code fault: the previous run's reply quoting the post is still in the conversation window, so the model can answer from it without calling the tool.
  Run it before merging a PR that changes `read_x_post`, its response state or availability in `chatService.ts`, shown-message text in `conversationWindow.ts`, or single-post fetching in `tweetService.ts`, together with the default scenarios, `bot-reply-tweet`, and the named history scenarios above.
- `bun run e2e message-ref` runs only when named and needs the 機能 → 会話履歴 setting enabled in the `/config` panel in the guild under test (turn it off afterwards). It posts an unmentioned fixture, asks for the message by its number, and checks that the reply shows a `[<author> の発言](https://discord.com/channels/...)` masked link (`[発言](...)` when the sentence already names the author) and no `m<N>` number, then reads the channel over REST to check that the link points at that fixture, since an earlier run's reply in the window holds a link of the same shape. It also fails when the model omits the number or writes it without brackets, which is the system instruction rather than the rewrite. Run it before merging a PR that changes how message numbers become links (`src/utils/messageRefLinks.ts`, `describeMessageRef` in `conversationWindow.ts`, or the instruction in `buildConversationSafetyMessage()`).
- `bun run e2e reasoning` runs only when named and needs the 応答 → 推論表示 setting in the `/config` panel and the 機能 → 会話履歴 setting enabled in the `/config` panel in the guild under test (turn them off afterwards). It makes the model call `read_earlier_messages` so that the next turn sends the reasoning items back, then checks that the first page carries the reasoning TextDisplay (found by its component id) above the answer. A model that returns only encrypted reasoning fails the check without a code fault, so run it on one that returns reasoning text, such as `z-ai/glm-5.3-flash`; the scenario's comment lists the models observed. Run it before merging a PR that changes how reasoning is requested, received, resent, or shown.
- `bun run e2e poll-create poll-recall` runs only when named, both in the same run, and needs the 機能 → 会話履歴 and 機能 → Discord 操作 settings enabled in the `/config` panel in the guild under test (turn them off afterwards). `poll-create` has the bot make a poll whose answers the model picks and keeps out of its reply, and `poll-recall` asks for the answers back, then reads the poll over REST and checks that every answer appears in the reply. Vote counts are not checked, because a bot cannot vote and Discord may omit the counts of an open poll; unit tests cover them. Run the pair before merging a PR that changes how polls or poll-closed notices reach the model (`formatPoll` and `formatPollResultNotice` in `src/utils/discordMessageNormalizer.ts`, or their eligibility in `src/services/messageEligibility.ts`).
- `bun run e2e shutdown` runs only when named, alone, and never with `--no-spawn`: it sends SIGTERM to the bot it started once the reply is streaming, and checks that the last page ends with the `🛑 Stopped by restart` footer. Run it before merging a PR that changes how the bot shuts down (`shutdown()` in `src/index.ts`, `cancelAll` in `chatService.ts`, or `src/utils/inFlight.ts`).
- `bun run e2e separator` runs only when named: it passes only when the model writes a `---` line exactly as asked, so it fails without a code fault. The conversion of `---` into a Separator is covered by unit tests in `chatContainerBuilder.test.ts` and `messageCreate.test.ts`.
- `bun run e2e sticker custom-emoji` runs only when named and requires LLM 詳細表示, an available guild sticker for `sticker`, and an available, static guild emoji with no role restrictions for `custom-emoji`. Run both before merging changes to expression handling. The scenarios use the first eligible sticker and emoji in Discord's REST lists and check the sticker name and the rendered emoji markup in the replies.
- `bun run e2e no-table` runs only when named: it asks for a comparison table and fails if the reply contains a Markdown table, so it measures whether the model follows the formatting instruction rather than a code path. Run it before merging a PR that changes the Discord formatting system message in `chatService.ts`.
- `bun run e2e discord-info` runs only when named and needs the 機能 → 会話履歴 setting enabled in the `/config` panel in the guild under test (turn it off afterwards); the scenario reads the setting from the bot's `DATABASE_PATH` and stops with the reason when it is off. The tester bot posts and pins a fixture holding a passphrase, pushes it out of the conversation window with filler, asks for the channel name and the passphrase, and checks both and that `list_pins` was called; cleanup unpins the fixture and deletes it and Discord's pin notice, so the tester bot needs Pin Messages. Run it before merging a PR that changes `list_pins`, `get_channel_info`, `list_events`, `src/services/discordInfoService.ts`, or the read re-authorization in `authorizeDiscordRead` / `reauthorizeConversationAccess`.
- `bun run e2e reaction-only-answer reaction-only` runs only when named, both in the same run, and needs the 機能 → Discord 操作 and 機能 → 会話履歴 settings enabled in the guild under test (turn them off afterwards). `reaction-only-answer` gets an answer from the bot, because the gate is asked only when the conversation holds a message of the bot's. The tester then thanks the bot, and the scenario ends at the bot's `Reaction-only reply` log line, then checks over REST that the bot reacted to the message and posted no page, so `--no-spawn` cannot run it. The decision model makes the choice, so the guild's model does not matter, but a free-only guild never reaches it. No footer exists to read, so its cost shows as unknown and appears only in the run's usage delta. Run it before merging a PR that changes `src/services/reactionGateService.ts`, `src/services/reactionEmoji.ts`, or how a reaction-only reply ends in `messageCreate.ts`, together with the default scenarios and `shutdown`.
- `bun run e2e discord-tools` runs only when named and needs the 機能 → Discord 操作 setting enabled in the guild under test (turn it off afterwards). It asks for a reaction, poll, public thread, pin, and external scheduled event, verifies the resulting Discord state over REST, then deletes the thread, removes the pin, and deletes the event with the bot's own token (`DISCORD_TOKEN`), so the tester bot needs no Manage Events. Both bots need the permissions listed in README's Discord への招待 section (the tools act only when the bot and the requesting member both hold them), and the tester bot also needs Manage Threads for the cleanup. A bot's own role is managed by Discord, so add permissions by re-authorizing with an OAuth2 URL Generator link rather than by editing the role.
- `bun run e2e cron` runs only when named and needs the 機能 → 定期実行 setting enabled in the `/config` panel in the guild under test (turn it off afterwards) and a tester bot that holds Manage Server or the admin role set in the `/config` panel; the scenario reads both from the bot's `DATABASE_PATH` and Discord's REST API before posting, and stops with the reason when either is missing. It asks the bot to propose a job and checks that a confirmation card with a 登録する button arrives as a reply, then inserts a one-off job due in a minute into the database and waits for the post headed `定期実行「<name>」`, and finally deletes that job and the proposal. Approval is not covered, because a bot cannot press a button. Run it before merging a PR that changes scheduled jobs (`src/services/cronService.ts`, `src/services/cronSchedule.ts`, `src/services/cronToolContext.ts`, `src/db/repositories/cronRepository.ts`, `src/llm/tools/proposeCronJob.ts`, or the `/cron` panel).
- `bun run e2e cron-search` runs only when named and needs both 機能 → 定期実行 and 機能 → Web 検索 enabled in the `/config` panel (turn them off afterwards), plus the tester bot permissions required by `cron`. It inserts a one-off job with `web_search = 1`, waits for its post, checks for `-# 検索結果`, and deletes the job. Run it before merging a PR that changes scheduled Web search.
- `bun run e2e byok-invalid-key` runs only when named and requires `ENCRYPTION_KEY` to match the spawned bot and the tester bot to have no existing user connection.
  It encrypts an invalid user credential into the bot's database, mentions the bot, requires an authentication error with `/account` guidance, and deletes the inserted row in cleanup.
  Run it before merging a PR that changes API key resolution or connected-key errors, together with the default scenarios; a successful generated answer fails this scenario.
- A failed scenario saves the reply's pages, components included, under `.e2e-failures/` and prints the path. The one-line `reply:` summary flattens component boundaries, so read the saved file to tell what the model wrote from how the bot rendered it.
- It is deliberately not in CI: it needs two bot tokens and an LLM key in Actions, costs money per run, and fails as often from the network or the model as from the code.
- Do not automate a user account (Playwright against the web client, self-bots). Discord forbids it and terminates accounts for it. A bot can do everything except click a component.
- The bot answers another bot only when its ID equals `E2E_TESTER_BOT_ID` and the message mentions the bot with non-empty text, and the config loader drops that setting when `NODE_ENV=production`.

### Manual checks

- What only a human can do (clicking a button in a real client, judging how something looks) never blocks a merge. Record it in the design's Tasks as `- [ ] 手動確認: ...`, keep the design's `status` at `in-progress`, and carry on.
- A change with no design folder that still leaves a manual check gets a new `docs/changes/<kebab-name>/design.md` whose Tasks hold that check (`status: in-progress`). `/release` finds manual checks only under `docs/changes/`, so a check written only in a PR body is never listed.
- Manual checks gate the release instead: `/release` lists every open `手動確認` task in an `in-progress` design and stops until the user has done them. Production runs the image that `publish-image.yml` pushes for a published Release (README's 本番へのデプロイ section), so a merge alone never reaches production. Publishing a Release by hand, outside `/release`, can deploy it too; whoever does so owns checking the open `手動確認` tasks first.
- When an agent prepares a manual check, it starts the development bot with `bun --preload ./scripts/e2e/preload.ts ./src/index.ts` instead of `bun dev`: the preload prints each model request's messages as an `[e2e-input]` line, so the agent can report what reached the model and any error while the user judges the result.
- Make the check one action for the user. `bun run e2e stop` posts a long request and waits up to ten minutes for someone to press 停止, then verifies the stopped state itself.

## Git

- Commit subjects are English, in the form `[type] short description`.
- PR titles and bodies are Japanese, and the title carries the same `[type]` prefix. Squash merge turns the PR title into the commit subject, and `cliff.toml` lists no catch-all parser, so a subject without a prefix matches no CHANGELOG group.
- `[feat]` → Added, `[fix]` → Fixed, `[perf]` → Performance, and Renovate's `build(deps...)` → Dependencies. `[docs]`, `[refactor]`, `[test]`, `[chore]`, and `[release]` are skipped, because the CHANGELOG is the release notes users read and those changes mean nothing to them. `cliff.toml` is the source of truth.
- Direct commits to `main` are blocked by lefthook (`00_guard-branch`). Work on a branch and open a PR.

## Bot invitations

When a change needs a bot re-authorized, hand the user the full invite URL for each bot rather than the steps. The template and the permission values are in README's Discord への招待 section. A deployment keeps its own client IDs outside the repository.

When a permission is added, update the values in README and recompute them from the permission bits rather than by hand.

## Release

Run the `/release` skill with the target version, for example `/release 1.5.0`.
It owns the whole procedure, including the one intentional `LEFTHOOK=0` commit on `main`.
A GitHub Release's notes are that version's CHANGELOG section from git-cliff, so the notes and CHANGELOG.md say the same thing, grouped by the `[type]` prefix. They therefore carry CHANGELOG's filtering: only the types listed under Git appear, and there is no contributor attribution. GitHub's generated notes, as this repository had them (no labels, no `.github/release.yml`), listed every merged PR in merge order with no grouping. The workflow does not curate notes by hand. The bot shows the same sections in Discord itself: `/release-note` reads them from the bundled CHANGELOG.md, and after an upgrade the first startup posts every newer section to each guild's リリース通知先 channel set in the `/config` panel.
The group order in `cliff.toml` comes from the `<!-- n -->` prefix on each group name, which the template strips.

Procedures specific to a deployment (steps before publishing, the rollout check after it, matching restarts against the host's records) are not kept in this repository.
The operator puts them in `.ops` at the checkout root, which `.gitignore` and `.dockerignore` exclude, with `.ops/README.md` as the entry point; the release and production-investigation skills follow it when it can be read and otherwise follow their general steps and say so in the report.
This repository is public: in Issues, PRs, commits, release notes, and every other public text, do not name the operator's environment or its layout (cluster, namespace, private repository, network, host), and do not write values measured in operation (counts, ratios, sizes, durations). Write a design's reasons without the values. Chat replies are exempt until they are copied somewhere public. CHANGELOG lines built from past commit subjects and the git history are not rewritten.

## Gotchas

- `mise.toml` pins bun and is the source of truth. Both `FROM oven/bun` tags in the `Dockerfile` (`-slim` for the install stage, `-distroless` for the runtime) and `bun.lock`'s `bun-types` must be the same exact patch, or CI's drift check fails. Neither side may use a floating spec: `1.3` in mise resolves to the newest 1.3.x with no file edit, and a tag such as `1.3-slim` can move when only its digest changes.
- `biome.json`'s `$schema` must match the exact `@biomejs/biome` version in `package.json`. Biome reports the mismatch as info and exits 0, so CI promotes it to a failure.
- SQLite runs in WAL mode.
- CI's `lock-age` job warns, without failing, about any version a PR adds to `bun.lock` (transitive ones included) that was published under three days ago. Renovate's cooldown covers only the direct dependency it picks, so the warning is where a fresh transitive version shows up. Read it before merging any PR that changes `bun.lock`; the `renovate-pr` skill's merge procedure includes this step.
- Dependencies update through Renovate (`renovate.json5`); there is no `dependabot.yml`. Dependabot security updates are off, so vulnerability PRs come from Renovate as well. GitHub raises no alert for SHA-pinned actions, so those move on version updates rather than alerts.
- Nothing updates a transitive dependency on its own: Renovate pins direct dependencies and has lock file maintenance off, and GitHub's dependency graph holds only `package.json`'s direct dependencies, so neither Dependabot alerts nor Renovate see a vulnerable version in `bun.lock`. CI's `docker-build` job scans the built image with trivy and warns, without failing, about every vulnerability that has a fix. When it names a package under `node_modules`, raise it through `overrides` in `package.json`, within the major its dependents accept (Renovate does not propose majors for overrides), and drop an override once the dependents resolve to that version without it.
- The runtime image is distroless and has no shell or coreutils: in the release stage a shell-form `RUN` fails and an exec-form `RUN` can call only `bun`, `HEALTHCHECK` must stay in exec form, and a production Pod cannot be entered with `kubectl exec ... sh`; use `kubectl debug` with an ephemeral container instead.
- OpenRouter's guide pages and its OpenAPI definition disagree in places, and the definition is the one that matches the live API. Take field names, enums, and defaults from `https://openrouter.ai/openapi.json`; use the guide pages for semantics. Observed 2026-09-18: the server-tools guide reports consumption under `usage.server_tool_use` while `ChatUsage` defines `server_tool_use_details` (the API returns the latter), `max_tool_calls` is documented as a top-level Chat Completions field but is absent from `ChatRequest`, and the `tools` / `max_tool_calls` parameters the advisor guide lists do not exist in `AdvisorServerToolConfig`.
- `https://openrouter.ai/docs/llms.txt` indexes the doc pages. Resolve a page URL there rather than guessing one.
- Pick OpenRouter models for a live check from `GET https://openrouter.ai/api/v1/models`, not from memory: read `description`, `architecture.input_modalities`, and `supported_parameters`, and take each provider's current general-purpose model. Model ids recalled from training are usually a generation or more old, and filtering by price alone returns coding-agent or preview variants.
<!-- AUTO:DEFAULT_MODEL:START -->
- Default model: `google/gemma-4-26b-a4b-it:free`
<!-- AUTO:DEFAULT_MODEL:END -->
