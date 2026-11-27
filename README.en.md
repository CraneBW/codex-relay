# Codex Relay

[中文](README.md)

Codex Relay is an Antigravity plugin that lets the Antigravity agent delegate coding work to the Codex CLI and discuss plans with Astra Max, while you keep talking only to Antigravity. Describe a goal, add information, ask for progress or stop a task in the Antigravity conversation. Antigravity picks the model, invites Astra Max when a second opinion helps, handles blockers and reports the verified result back in the same conversation. Codex runs in the current workspace. When Codex delivers or gets stuck, the plugin wakes the conversation that dispatched the task, so you can keep chatting, switch projects or close the task panel in the meantime.

## Demo on macOS

In an Antigravity conversation, the bug "the cart total ignores item quantity" is handed to Codex. Codex changes one line of `pricing.py` so the total adds price × quantity. Before the fix one test fails; afterwards all three pass. The side panel shows the commands Codex ran, their output and exit codes, and the result returns to the original conversation for acceptance.

<p>
  <img src="docs/demo/01-cover.png" width="400" alt="Codex Relay cover: cart fix with three passing tests">
  <img src="docs/demo/02-dispatch.png" width="400" alt="Antigravity receives the fix request and dispatches it to Codex">
</p>
<p>
  <img src="docs/demo/03-tests.png" width="400" alt="Side panel showing three passing tests and exit code 0">
  <img src="docs/demo/04-completion.png" width="400" alt="Original conversation showing the code change and test verification">
</p>

## Installation

Works on Linux and macOS. Requires the Antigravity desktop app, a signed-in Codex CLI and Node.js 22.13 or later. On macOS the plugin also looks for Node.js and Codex in `/opt/homebrew/bin` and `/usr/local/bin`. Release archives (`codex-relay-v<version>.tar.gz`, with a `.sha256` checksum) contain the prebuilt MCP server and panel. Extract the archive, enter the `codex-relay` directory and run

```sh
node scripts/install.mjs
```

The installer copies the plugin to `~/.gemini/config/plugins/codex-relay/` and enables the `codex-relay/events` sidecar. It backs up an existing `config.json` in the same directory before changing it. Upgrades remove files that the new release dropped if you did not modify them, and stop with the exact path when they find a local change. The installer verifies sources and build outputs by content against the build manifest, so changed timestamps do not require a rebuild. If the contents differ, run `npm run build`, or pass `--allow-stale-dist` when you deliberately want to keep the old outputs.

Open an Antigravity project and say something like "fix the login tests and tell me when they pass". Open the panel from **+ → Plugins → Codex tasks** in the side pane, or ask "open the Codex task panel". If the app was already running before installation and has not discovered the new sidecar, restart the desktop app; it starts and stops the sidecar. [Plugin docs](https://antigravity.google/docs/build-plugins/) · [Sidecar docs](https://antigravity.google/docs/sidecars)

## How tasks flow

- Antigravity picks a default model and reasoning effort per task: `simple` (`gpt-6-luna` / `low`) for small edits, `browser` (`gpt-6.1-terra` / `medium`) for real clicking, form filling or screenshot checks, `standard` (`gpt-6.2-sol` / `high`) for regular development and debugging (the default), `hard` (Sol / `xhigh`) for difficult work and `exceptional` (Sol / `max`) when mistakes are very costly. Pure front-end code changes use the tier that matches their difficulty.
- `relay_dispatch` accepts explicit `model` and `effort`; omitted values come from the difficulty. When resuming a coding task, a given `difficulty` resets omitted values to its defaults, while omitting `difficulty` keeps the previous values. For maximum capability, pass `model: 'gpt-6.2-astra'` with `effort: 'max'`. Terra supports `ultra`; Luna, Sol and Astra go up to `max`.
- Read-only tasks in the same directory run concurrently, including Astra Max discussions. Write tasks run concurrently when their directories do not contain each other. Shared-workspace writes in the same or nested directories queue, and the panel identifies the lock owner.
- Use `relay_dispatch(mode: 'write', worktree: true)` to run concurrent writes in independent Git worktrees created from HEAD at startup. The review view shows the diff against that starting commit. By default, `accept` adds a single integration commit to the original checkout and removes the task worktree. Merge conflicts and local changes that would be overwritten keep the task in review for Antigravity to resolve. Use `accept(mergeStrategy: 'skip')` to accept without merging and keep the worktree until retention pruning. Automatic merging requires Git 2.38 or newer.
- The sidecar runs at most 4 Codex processes at once by default; set `CODEX_RELAY_MAX_CONCURRENT` to change it. Tasks waiting for a slot report `waitInfo.kind: 'concurrency'` with the occupying tasks in `blockers`.
- `relay_dispatch` and `relay_discuss` can form a dependency graph within one conversation using `graphId`, `graphTitle` and `nodeLabel`. Dispatch independent nodes first, then reference them in a downstream task's `dependsOn` by UUID or `requestKey`. Once every upstream is accepted, the downstream is scheduled and receives the upstream conclusions, evidence and acceptance notes (up to 1200, 1600 and 1000 characters each, 12000 in total); discussion upstreams also pass their disagreements and any subagent handover note.
- `relay_control(action: 'cancel')` cancels only the given task by default. With `cascade: true` it also cancels queued direct and indirect downstreams in the same conversation and records why.
- Antigravity can invite **Astra Max** to discuss experiments, results and plans, or you can ask for it directly. Before each discussion, Antigravity checks whether the question is framed too narrowly or the criteria are too strict, and writes its position, evidence and the premises it wants challenged. Discussions always use `gpt-6.2-astra` / `max` with read-only permissions. Antigravity reviews the alternatives itself before writing the conclusion. Messages and conclusions are stored in SQLite and the panel can load earlier messages.
- The task list, dependency graph and detail header show the current model, effort and session permission. Details include the goal, directory, current step and the last 5 commands with status, exit code and output.
- A failed command is recorded as progress. Antigravity is woken when Codex reports that it cannot proceed, asks for help, or the turn ends abnormally. It can send Codex a new lead or take over the workspace, fix the problem and hand the task back to the same Codex session.
- A timeout marks the task `blocked`, keeps recent output, releases its lock and slot, and notifies Antigravity.
- Quitting the app saves progress and stops execution. On restart the original Codex session is resumed, the steps completed before the exit are checked, and the remaining work is scheduled.

## Panel filters

`relay_board` opens the panel. `relay_board_changes` accepts `filter` (`all`, `active`, `attention`, `done`), a case-insensitive `query` whose whitespace-separated words must all match the task id, title, node, graph, model and effort, directory, permission or status, and `workspace` to match a directory and its subdirectories. `filteredTotal` is the match count before paging, `total` the full task count and `workspaces` the sorted list of task directories. `includeGraphs: false` skips the full graphs while `hasGraphs` still tells whether any exist.

## Usage, review, and dispatch in the panel

- **Usage statistics.** The task header shows recorded duration and total tokens. Open Details (or Details and process for discussions) for input, cache hits and writes, output, reasoning tokens, and per-model usage and duration. The context-window percentage divides cumulative tokens by the latest reported window capacity. The toolbar's Statistics dialog reads `board.stats.global` and `board.stats.filtered` to show model usage and duration, and task counts by difficulty, across all matching pages. The dependency graph header shows totals for the selected group.
- **Diff viewer.** The Overview of a task in review or done shows the number of changed files and added and deleted lines. Open the Diff tab to jump to a file, expand or collapse its highlighted patch, copy it, or open it in a separate reader. The panel displays a warning when `diffTruncated` is set. It retains up to 131,072 characters of patch text.
- **Independent Worktrees.** A badge in the list, task header and graph identifies tasks with `worktree: true`. Details show the branch, path, base commit and merge status. On a merge error, the Overview shows the issue and any affected files so Antigravity can resolve it and retry acceptance. Worktrees live in `worktrees/` under the data directory configured by `CODEX_RELAY_DATA`.
- **Timeout diagnostics.** The Overview of a blocked task shows whether it hit the RPC inactivity, command output inactivity, or total turn timeout, along with the threshold and retained output. Dispatch and `resume` accept `idleTimeoutMs`, `commandTimeoutMs` and `timeoutMs` in milliseconds. The first two default to `CODEX_RELAY_TURN_IDLE_MS` (30 minutes) and `CODEX_RELAY_COMMAND_IDLE_MS` (10 minutes). Set either to `0` to disable that watchdog. `timeoutMs` is a positive integer and carries over on resume when omitted. New tasks have no total timeout by default.
- **Task templates.** Open Templates in the toolbar and paste a dispatch phrase into the conversation, such as “Use the code-review template to review src/.” The built-ins are `fix-tests`, `add-tests`, `code-review` and `bugfix`. Use `relay_templates` to list presets and `relay_dispatch(template, target)` to select one and optionally set its scope. Add or override presets in `~/.gemini/config/codex-relay-templates.json`. A non-empty `CODEX_RELAY_TEMPLATES` environment variable takes precedence and accepts a JSON array or an object keyed by template ID. New presets require `name` and `goal` and can set `description`, `promptHint`, `mode`, `difficulty` and `worktree`.

## Delegated multi-round discussions

1. The main conversation registers a discussion with `relay_discuss(delegate: 'subagent', ...)` and hands its id and convergence criteria to a direct `self` subagent, which must not spawn further subagents. Alternatively, bind a known direct subagent with `delegateOrigin`.
2. The subagent `claim`s the discussion, works with Astra Max to test whether the premises are too strict, and waits for notifications. It may only read and resume the task bound to it, and may never `accept` or `cancel`.
3. When the discussion converges, the subagent calls `handover` with a note on consensus, evidence, disagreements, overly strict premises and new perspectives. The main conversation can take control back at any time; two failed notifications to the subagent also return control to it.
4. The main conversation reviews the discussion and the handover note, reconsiders its own goals and constraints, and writes the final conclusion with `accept`, which releases downstream tasks.

Discussion details return the latest 8 messages by default; `discussionLimit` (1–100) and `discussionOffset` page through earlier ones.

## Session permissions

| Preset | Sandbox | Approval | When to use |
| --- | --- | --- | --- |
| `default` | `read-only` for `read`, `workspace-write` for `write` | `on-request` | Everyday tasks; used when permission is omitted |
| `auto` | Same as `default` | `never` | The user allowed running without approvals and the sandbox suffices |
| `full` | `danger-full-access` | `never` | The user explicitly asked for full access, or authorized work outside the workspace or network access |

`sandbox` and `approvalPolicy` can be overridden independently. `mode: read` only allows `read-only` and never `full`. On `resume`, a given `permission` resets omitted settings to that preset; omitting it keeps each previous setting. Retrying a `requestKey` must use its original permissions. When Codex requests an approval beyond the current authorization, Antigravity marks the task `waiting_user` and asks you first; it never silently escalates to `full`. `permission: custom` means the combination differs from the three presets.

## Local data and notifications

`tasks.sqlite` lives in the sidecar's persistent data directory, usually `~/.gemini/antigravity/sidecar_data/codex-relay/events/data/`. It stores tasks, originating conversation ids, Codex session ids, queues, state, recent activity and pending notifications. Codex manages its own session history.

State changes that need Antigravity are committed together with their notification. The sidecar delivers notifications through `agentapi send-message`, serially per conversation and up to 4 conversations in parallel, retrying with backoff up to 12 times by default (`CODEX_RELAY_NOTICE_MAX_ATTEMPTS`). After the limit the task's `delivery` becomes `failed` and the error is kept. Receivers check the event id and the current task state, so a rare duplicate delivery after a crash is harmless.

Finished tasks (`done` or `cancelled`) older than the retention period are removed together with their discussion messages and notifications when the sidecar starts and every 6 hours afterwards. The default is 30 days; set `CODEX_RELAY_RETENTION_DAYS`, or `0` to keep everything. Finished upstreams that unfinished downstreams still depend on are kept.

The panel uses Antigravity's MCP Apps side pane. The workspace and conversation are injected by a host hook, and the sidecar talks to the MCP server over a Unix socket accessible only to the current user.

## Building from source

```sh
npm ci
npm run build
```

The MCP server and panel are built into `dist/`. The sidecar and Codex protocol handling live in `sidecars/events/` and `src/`. The rules Antigravity follows for blockers, acceptance and questions are in `rules/AGENTS.md`; `/codex-playbook` shows the bundled (Chinese) prompt templates.

`npm run doctor` checks Node.js, the Codex CLI, `agentapi`, the build manifest, the sidecar socket and lock, and SQLite readability, size, table row counts and prunable finished tasks. `npm run doctor -- --fix` safely repairs what it can: it rebuilds `dist/` when the manifest is stale and development dependencies are installed, and, while the sidecar is not running, removes a leftover socket file and prunes expired finished tasks before compacting the database. It never touches data while the sidecar holds its lock.

`npm test` runs the unit tests and all simulated regressions with temporary directories and a fake Codex process. The unit tests cover the scheduler (write locks, concurrency, dependency graphs, state machine, discussion rules, recovery), the store (persistence, wait reasons, filters, retention), model and permission resolution, doctor repairs, installation and packaging. `python3 -B tests/probe.py` and `python3 -B tests/discussion.py` call the real coding model or Astra Max with your local Codex account.

## Continuous integration and releases

Every push to `main` and every pull request runs on GitHub Actions across Linux and macOS with Node.js 22.13 and 24: it verifies that the committed `dist/` matches the sources (`npm run check:dist`), rebuilds and checks the outputs are unchanged, runs `npm test` and produces a release archive.

Pushing a `v*` tag runs the tests, then `npm run package -- --tag <tag>` to create `codex-relay-v<version>.tar.gz` and its `.sha256` file, and publishes a GitHub Release. The tag must match the version in `package.json` and `plugin.json`. Run `npm run package` locally to create the same archive under `release/`.
