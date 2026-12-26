# Codex Relay

[中文](README.md)

Codex Relay is an Antigravity plugin that lets the Antigravity agent delegate coding work to the Codex CLI and discuss plans with Astra, while you keep talking only to Antigravity. Describe a goal, add information, ask for progress or stop a task in the Antigravity conversation. Antigravity picks the model, invites Astra when a second opinion helps, handles blockers and reports the verified result back in the same conversation. Codex runs in the selected workspace on the execution host. When Codex delivers or gets stuck, the plugin wakes the conversation that dispatched the task, so you can keep chatting, switch projects or close the task panel in the meantime.

**0.6.0** shares 64 execution slots and one worktree directory per local user. New tasks and discussions start without inherited conversation history, personal memory, skills or AGENTS.md. Include any required context in the task. Follow-ups keep that task’s own history. Set the same `channel` on related tasks to enable `relay_peer`. Inspect a task’s transcript with `relay messages ID --all`.

**0.5.0** separates execution from conversation delivery. With a managed worker, closing Antigravity or DSH leaves the job running. Pending events wait for the original route. After an execution failure, reconcile the previous turn and its effects before requesting any remaining work.

[Service lifecycle](docs/resilience.md) · [Upgrade](docs/release.md) · [Playbook](skills/codex-playbook/SKILL.md) · [Gemini desktop](integrations/gemini/README.md) · [Web extension v1](docs/gemini-web.md) · [Benchmarks](docs/relay-efficiency.md) · [Incident tests](docs/relay-incidents.md)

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

The installer verifies every runtime entry point, stages the complete build and switches the plugin at `~/.gemini/config/plugins/codex-relay/` while the sidecar is stopped. It enables `codex-relay/events`, backs up `config.json` before editing it and preserves unmanaged files. A local edit to a managed file stops the upgrade. The receipt identifies the version, build ID and, for a clean packaged build, the source commit. If activation is pending, open the project or restart its sidecar and compare `relay_health` with the installed receipt. Use `node scripts/install.mjs --rollback` to restore the previous plugin payload.

Open an Antigravity project and say something like "fix the login tests and tell me when they pass". Open the panel from **+ → Plugins → Codex tasks** in the side pane, or ask "open the Codex task panel". If the app was already running before installation and has not discovered the new sidecar, reopen the desktop app. Its sidecar manages conversation delivery. A managed worker uses launchd or user systemd. [Plugin docs](https://antigravity.google/docs/build-plugins/) · [Sidecar docs](https://antigravity.google/docs/sidecars)

In a write-capable DSH conversation, explicitly authorized write tasks can use `permission: 'full'` on dispatch or resume. Use `permission: 'default'` on resume to restore the default sandbox and approvals. Read-only conversations and tasks retain their read-only scope.

## Terminal and Gemini

Use `relay run --raw "task"` for one-shot output, `relay dispatch --id-only --key check "task"` for a background job, `relay watch ID` for progress and `relay reply ID --raw` for the full text. `relay events --follow --json` streams pending receipts. Use `relay ps` and `relay worktrees --check` for local inventory. See the [integration guide](docs/entrypoints.md) for CLI, Node.js, MCP stdio and loopback Streamable HTTP. Each host binds a project and a stable conversation ID, then routes receipts back to that conversation.

Run `node scripts/install-cli.mjs` in the permanent release directory. It installs a per-user service and `~/.local/bin/relay` on macOS or Linux. Use Node.js 22.13+ and a signed-in Codex CLI. Use `--bin` or `--codex` for alternate paths. The local CLI inbox is separate from GUI hosts and scoped to the physical project directory. Keep the same working directory or supply `-C /path/to/project` on each call.

From a Gemini conversation with local terminal access, run `relay gemini "check the build"` in the selected project. Read-only is the default. Use `--write` for authorized changes. The command waits up to 300 seconds, opens the current review or acknowledges a blocker, and returns evidence and event-bound actions. Gemini checks the work and decides whether to accept, send a follow-up or ask the user. Follow every `readPages` key through a null `nextOffset`. Only `done` confirms acceptance. Results return through the calling terminal. After disconnection or timeout use `relay inbox` and `relay gemini --watch ID`. A closed chat cannot be woken through the terminal.

For automatic delivery in Gemini Desktop on Arch, select the project and request dispatch. The shared MCP tools use a `gw-` key for Relay and `arch_media` for direct removable-media access. On macOS, connect the local Tasks folder and enable the `arch-relay-sd` Gemini skill. Its `rm-` file queue forwards requests to registered Arch projects. The offline profile uses Sol and defaults to read-only. The 8-second checks only wake a conversation on a new blocked or review event. The web integration ships a v1 adapter and a read-only development example. A separate browser extension supplies transport and conversation binding, using `rw-` keys.

Use `relay read ID --key REPLY_KEY --offset 0` for full replies and patches. Use `relay files ID --key FILES_KEY --offset 0` for file lists or `--all` to stream file pages as JSONL. Follow `nextOffset` until null. If `reconciliation` is present, check previous effects and the original turn via `relay recover ID --wait` before requesting only the remaining steps.

For interactive use, start with `relay dispatch --wait "goal"`, then `relay reply ID`, `relay reply ID --wait "follow-up"`, `relay review ID --diff` and `relay accept ID --notice EVENT "verification evidence"`. See `relay --help` for templates, dependencies, discussions and control commands.

For longer text, use `relay dispatch --key inspect-1 --wait - < task.txt` or `relay accept ID --notice EVENT - < review.txt`. The dash reads UTF-8 from standard input through EOF before checking length. Close the pipe when the caller finishes writing. Reuse the same dispatch key if the terminal disconnects.

## Codex desktop

Pass an absolute `cwd` for an additional mounted folder or an existing Git checkout registered under `$CODEX_HOME/worktrees/<id>/<project>` with a repository inside the mounted project. Subdirectory mounts keep their relative scope. Omit `worktree` for existing checkouts. Setting it to true creates a new copy.

Both desktop installers also update the bundled `codex-playbook` skill. Reload a host that has cached older tools. Compare running and installed build IDs with `relay_health` and check the active skill via `skills/list`.


Local project chats in both desktop clients support dispatch, read-only Astra discussions, waiting, review, follow-up, acceptance and the task panel. Review the Codex Relay hooks in Settings or run `/hooks` after installing or upgrading. Use `model: 'gpt-6.3-astra'` for Astra dispatch. New discussions prefer Astra 6.3 with `effort: 'max'`. Use the same task ID to follow up, optionally changing the effort. Plan mode permits only local read-only tasks.

### Official macOS app

Extract the archive to a persistent directory and supply the paths to the app and its bundled CLI.

```sh
app=/Applications/ChatGPT.app
node scripts/install-codex-desktop.mjs --panel --macos-app "$app" \
  --codex "$app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex"
```

The installer registers a per-profile LaunchAgent. With a normal launch, use `relay_wait(id)` for an immediate dependency. Hooks deliver receipts as the conversation continues. For automatic wake-up while idle, quit the desktop app after active work finishes and start it through `~/Applications/Codex Relay.app`. The launcher scopes the shared App Server configuration to that launch and leaves the official bundle intact.

### ChatGPT Community for Linux

Extract the release to a persistent directory. Install the local plugin with the Codex executable bundled by the desktop application. The installer uses the current `CODEX_HOME` and runs a separate user systemd worker for that profile.

```sh
node scripts/install-codex-desktop.mjs --codex /opt/codex-desktop/resources/codex --panel --community
```

Review and enable the Relay hooks in the desktop Codex settings or through the CLI's `/hooks` command. In a local Codex project conversation, ask to dispatch work to Codex CLI. Use a configured SSH alias and an absolute target path for remote jobs. Resume with the original task ID. Ask to open the task panel to call `relay_board` on desktop versions with MCP Apps support.

Launch Community from the application menu. Relay connects to the same App Server as the desktop over a user-private Unix socket. Completion and blockers enter the original conversation as tool output, starting a turn if idle or joining its current turn if busy. If the current turn needs a particular result, `relay_wait(id)` can wait up to 18 seconds for an event. Notifications wait while the desktop is closed and resume when it reopens.

## Local and SSH dispatch

Omit `host` to run locally in the current project. For SSH, give `relay_dispatch` a `host` alias from the dispatcher's SSH config and an absolute `cwd` on the destination. Configure each direction separately. The destination needs a signed-in Codex CLI and a noninteractive SSH connection. Results return to the dispatching Antigravity conversation and identify the host and artifact path.

New tasks appear in the destination's native Codex list as `反重力派出_MM_DD_HH_topic`, using the dispatcher's local time and the task title. `resume` uses the original task ID to append work to the same host and Codex thread, including after acceptance. For both local and SSH interruptions, use `resumeIntent: 'recover'` to reconcile the original turn. To run an additional instruction on the same thread, use `resumeIntent: 'followup'` with the instruction in `note`. Shared writes acquire a lease on the execution machine for its Unix user and canonical directory, including overlapping subdirectories. Local and SSH dispatches through multiple aliases coordinate there. The write target requires Node.js 22.13 or later. Drain shared writes dispatched by older workers before upgrading both ends.

## DeepSeek Harness (DSH)

In DSH Web, ask to dispatch a task to Codex from the current project. Relay returns a task ID immediately and wakes the original DSH conversation on completion or a blocker. A busy conversation receives the notice at its next model step. Use `relay_inspect` to review the result and `relay_control` to accept, cancel, or resume it. New tasks appear in the target Codex CLI with a title beginning with `DSH派出_`. Follow-ups keep the original Codex session.

Extract the Relay release on the target machine and install it into the DSH Web profile. Replace the example with the path to the extracted `codex-relay` directory.

```sh
dsh plugin --profile web add link:/absolute/path/to/codex-relay
dsh web
```

Click **Codex 任务** at the bottom of the sidebar or in a project conversation header to open the same read-only dashboard used in Antigravity. It shows task progress, deliverables, diffs, dependency graphs, and statistics. The plugin injects its usage guidance into DSH automatically. Dispatch, resume, and review from the originating conversation. DSH needs a logged-in Codex CLI. Tasks default to the conversation working directory. For SSH, provide a configured alias and an absolute target path. If you previously loaded Relay by absolute module path, remove the old `codex-relay` insertion from the Web profile's `cordis.patch.yml` after installing the package. With the managed worker active, DSH can exit while execution continues. The original conversation receives pending notices after reconnection.

To continue in another conversation, ask it to show previously dispatched tasks. If Relay finds multiple sources, select the named source. You can also explicitly take over specific tasks. Pending results and future notices follow the new owning conversation.

The DSH queue lives under `$DSH_HOME/codex-relay` by default. Set the plugin's `config.stateDir` to distinct absolute directories for DSH processes that need independent queues. DSH supports coding dispatch and review. Use a discussion-capable host to start an Astra discussion.

## Astra 6.3 persistent mode

Ask for “Astra 6.3 persistent mode” in a task or a read-only discussion. In the panel, open **模板** (Templates) and check the Astra 6.3 option to include persistent mode in the copied prompt. Send it in the original conversation. The checkbox resets when you reopen the dialog. Search for `persistent` or `持续模式` to find these tasks.

- Set `effort: 'persistent'` on dispatch, discussion or resume. Relay selects `gpt-6.3-astra` over the difficulty, template or previous model. An explicit incompatible model is rejected.
- Follow-ups keep the same thread. Omit both effort and difficulty to keep the selection, or set `effort: 'max'` to exit persistent mode. Requesting persistent mode in a 6.2 discussion upgrades that thread to 6.3.
- New tasks still default to Sol at `high` and new discussions to Astra 6.3 at `max`. This native Codex effort leaves permissions, timeouts and review unchanged. Native `/goal` remains a separate option via `goalMode: true`.

## Reading full results

Limits are in UTF-16 code units. Dispatch accepts 24,000 and ordinary control notes 10,000. The first discussion question, position and materials allow 6,000, 7,000 and 10,000 respectively. A single discussion follow-up, handover or acceptance note allows 64,000. Batch acceptance allows up to 10 items of 3,500 each.

For more than 128 changes, `changedFilesPreview` marks a partial list. Use separate `relay_inspect` calls with the original id, `filesKey` and `filesOffset=0`. Keep that key and follow `nextOffset` until null. Check `changedFilesTotal` or navigate the list in the dashboard.

Execution and discussion replies are retained in full. Read result.replyFile or use relay_inspect with the task ID, result.replyKey and replyOffset=0. Continue with nextOffset until null. Use diffReplyKey or worktreeReviewDelta.diffReplyKey for patches. Reopen the task if the patch changes. Legacy truncated patches require checking the original workspace.

Long dependencies and native goals that exceed their inline budget are staged in private temporary files on the execution host. Read the entire file before proceeding. Report a blocker if it is unavailable.

## How tasks flow

- Pass `goalMode: true` when the user requests Codex `/goal`. Put the objective and verification criteria in `goal`. Relay creates the native goal on the execution host, follows automatic turns, and returns the result to the owning conversation for acceptance. Follow-ups reuse the native session. When the objective, marker and dependencies exceed the native 4,000-unit budget, Relay provides the full material in a private execution-host file.

- CLI workers receive the task goal, constraints, verification criteria and relevant evidence. A follow-up reuses the session and sends the new request. Verification criteria supplied by task templates still reach the worker.
- The owning conversation reviews results and handles blockers. Notices contain the task, current event, review entry point and remote location. Details are available on demand. Relay loads the discussion review guide when the owning conversation begins review, strips marked host instructions from forwarded task text and disables the Relay Desktop host plugin in local and SSH worker processes.
- Upgrades preserve native session IDs and existing transcripts, including earlier hook output. The worker delivers its result under the current task instructions and the owning conversation handles acceptance.
- Antigravity picks a default model and reasoning effort per task: `simple` (`gpt-6-luna` / `low`) for small edits, `browser` (`gpt-6.1-terra` / `medium`) for real clicking, form filling or screenshot checks, `standard` (`gpt-6.2-sol` / `high`) for regular development and debugging (the default), `hard` (Sol / `xhigh`) for difficult work and `exceptional` (Sol / `max`) when mistakes are very costly. Pure front-end code changes use the tier that matches their difficulty.
- `relay_dispatch` accepts explicit `model` and `effort`. Difficulty supplies the defaults, except that persistent mode selects Astra 6.3. When resuming a coding task, a given `difficulty` resets omitted values to its defaults, while omitting `difficulty` keeps the previous values. Select `model: 'gpt-6.3-astra'` on a host whose Codex CLI supports it. Available efforts are `low`, `medium`, `high`, `xhigh`, `max`, `ultra` and `persistent`. Relay also supports `gpt-6.2-astra`. Terra goes up to `ultra`. Luna, Sol and Astra 6.2 go up to `max`.
- Read-only tasks in the same directory run concurrently, including Astra discussions. Write tasks run concurrently when their directories do not contain each other. Shared-workspace writes in the same or nested directories queue, and the panel identifies the lock owner.
- Use `relay_dispatch(mode: 'write', worktree: true)` to run concurrent writes in independent Git worktrees created from HEAD at startup. The review view shows the diff against that starting commit. By default, `accept` adds a single integration commit to the dispatch branch and archives the task checkout until retention expires. If the checkout contains ignored files or versions that exist only in its index, Relay keeps it at its original path. Inspect the task for the retained location. Merge conflicts and local changes that would be overwritten keep the task in review for Antigravity to resolve. Use `accept(mergeStrategy: 'skip')` to accept without merging and keep the worktree until retention pruning. Automatic merging requires Git 2.38 or newer. The delivery records the reviewed Git tree and the target branch. A change to either requires attention before merging. Pass `waitForMerge: false` and inspect the task to follow a long merge.
- Workers running under the same user on a machine share a ceiling of 64 active tasks. Set `CODEX_RELAY_MAX_CONCURRENT` for a lower per-worker cap. A task waiting for a slot reports `concurrency` in `waitInfo.kind`.
- `relay_dispatch` and `relay_discuss` can form a dependency graph within one conversation using `graphId`, `graphTitle` and `nodeLabel`. Dispatch independent nodes first, then reference them in a downstream task's `dependsOn` by UUID or `requestKey`. Once every upstream is accepted, the downstream is scheduled and receives the upstream conclusions, evidence and acceptance notes (up to 1200, 1600 and 1000 characters each, 12000 in total); discussion upstreams also pass their disagreements and any subagent handover note.
- `relay_control(action: 'cancel')` cancels only the given task by default. With `cascade: true` it also cancels queued direct and indirect downstreams in the same conversation and records why.
- Use `relay_discuss` with a question, an initial position and relevant materials. New discussions default to **Astra 6.3 at `max`**, the preferred effort. Set `effort` on the first round or on `relay_control(action: 'resume', ...)` to change it. Follow-ups keep the previous model and effort when omitted. Existing 6.2 discussions can switch to `model: 'gpt-6.3-astra'` in the same thread. All discussions are read-only. The original conversation reviews the result after handover.
- Relay stores each complete Astra answer and accepts up to 64,000 characters for a single discussion follow-up, handover or acceptance note. Replies over 4,000 characters also get a private Markdown file under `discussion-replies/` in the dispatching host’s data directory. These copies expire with their task. The project stays read-only.
- For replies over 8,000 characters, normal receipts mark previews with `result.previewOnly`. Read `result.replyFile` before reviewing. If it is unavailable, pass the task ID, `replyKey` and `replyOffset: 0` to `relay_inspect`. Keep that key and use each returned `nextOffset` until null. Pages contain up to 3,000 UTF-16 units. For an earlier round, use its reply’s `messageKey`. The board and explicit `include: ["discussion"]` retain the full text.
- To recover a reply clipped by an older release, run `python3 scripts/export-discussion.py <native-thread-id-or-JSONL-path> -o answer.md` on the execution host. This reads only the specified Codex session log and requires a new output file.
- The task list, dependency graph and detail header show the current model, effort and session permission. Details include the goal, directory, current step and the last 5 commands with status, exit code and output.
- A failed command is recorded as progress. Antigravity is woken when Codex reports that it cannot proceed, asks for help, or the turn ends abnormally. It can send Codex a new lead or take over the workspace, fix the problem and hand the task back to the same Codex session.
- A timeout marks the task `blocked`, keeps recent output, releases its lock and slot, and notifies Antigravity.
- Managed execution continues after the app exits. Pending notices wait for the original route. In inline mode the worker shares the host lifetime. If the worker, machine or SSH connection fails, inspect the original session and its effects before any follow-up. Respect `reconciliation` and pending write leases.

## Panel filters

`relay_board` opens the panel. `relay_board_changes` accepts `filter` (`all`, `active`, `attention`, `done`), a case-insensitive `query` whose whitespace-separated words must all match the task id, title, node, graph, model and effort, directory, permission or status, and `workspace` to match a directory and its subdirectories. `filteredTotal` is the match count before paging, `total` the full task count and `workspaces` the sorted list of task directories. `includeGraphs: false` skips the full graphs while `hasGraphs` still tells whether any exist.

## Usage, review, and dispatch in the panel

- **Usage statistics.** The task header shows recorded duration and total tokens. Open Details (or Details and process for discussions) for input, cache hits and writes, output, reasoning tokens, and per-model usage and duration. The context-window percentage divides cumulative tokens by the latest reported window capacity. The toolbar's Statistics dialog reads `board.stats.global` and `board.stats.filtered` to show model usage and duration, and task counts by difficulty, across all matching pages. The dependency graph header shows totals for the selected group.
- **Diff viewer.** The Overview of a task in review or done shows the number of changed files and added and deleted lines. Open the Diff tab to jump to a file, expand or collapse its highlighted patch, copy it, or open it in a separate reader. The panel displays a warning when `diffTruncated` is set. It retains up to 131,072 characters of patch text.
- **Independent Worktrees.** A badge in the list, task header and graph identifies tasks with `worktree: true`. Details show the branch, path, base commit and merge status. On a merge error, the Overview shows the issue and any affected files so Antigravity can resolve it and retry acceptance. New worktrees live in `~/.local/state/codex-relay-hub/worktrees/`. Existing worktrees stay in place.
- **Timeout diagnostics.** The Overview of a blocked task shows whether it hit the RPC inactivity, command output inactivity, or total turn timeout, along with the threshold and retained output. Dispatch and `resume` accept `idleTimeoutMs`, `commandTimeoutMs` and `timeoutMs` in milliseconds. The first two default to `CODEX_RELAY_TURN_IDLE_MS` (30 minutes) and `CODEX_RELAY_COMMAND_IDLE_MS` (10 minutes). Set either to `0` to disable that watchdog. `timeoutMs` is a positive integer and carries over on resume when omitted. New tasks have no total timeout by default.
- **Task templates.** Open Templates in the toolbar and paste a dispatch phrase into the conversation, such as “Use the code-review template to review src/.” The built-ins are `fix-tests`, `add-tests`, `code-review` and `bugfix`. Use `relay_templates` to list presets and `relay_dispatch(template, target)` to select one and optionally set its scope. Add or override presets in `~/.gemini/config/codex-relay-templates.json`. A non-empty `CODEX_RELAY_TEMPLATES` environment variable takes precedence and accepts a JSON array of objects with `id`, or an object keyed by ID. Reuse an ID to override its built-in fields. New presets require `name` and `goal` and can set `title`, `description`, `promptHint`, dispatch defaults, and string arrays for `aliases` and `acceptanceCriteria`.

## Delegated discussions and review

Register an issue with `relay_discuss(delegate: 'subagent')` and give a direct child the task ID, goal, relevant evidence and constraints. The child claims the task, works with Astra, and calls `handover` with findings, evidence and remaining disagreements. Relay notifies the original conversation.

The original conversation begins review by calling `relay_inspect(id, review: true)`. Relay reads the review prompt at that point. The default lives in `src/discussion-review.md` and `~/.gemini/config/codex-relay-review.md` overrides it. Use `accept` to record an independent conclusion, or `resume` to pass a concrete question and necessary evidence to the same Astra thread. Pass `delegate: 'subagent'` to wait for a direct child to claim the follow-up.

## Session permissions

| Preset | Sandbox | Approval | When to use |
| --- | --- | --- | --- |
| `default` | `read-only` for `read`, `workspace-write` for `write` | `on-request` | Everyday tasks; used when permission is omitted |
| `auto` | Same as `default` | `never` | The user allowed running without approvals and the sandbox suffices |
| `full` | `danger-full-access` | `never` | The user explicitly authorized removing sandbox and approval restrictions |

Local and SSH tasks allow network access by default on dispatch and resume. Read-only tasks retain their file write restrictions. Workspace-write tasks retain the execution host's configured writable scope. `sandbox` and `approvalPolicy` can be overridden independently. `mode: read` only allows `read-only` and never `full`. On `resume`, a given `permission` resets omitted settings to that preset. Omitting it keeps each previous setting. Retrying a `requestKey` must use its original permissions. When Codex requests an approval beyond the current authorization, Antigravity marks the task `waiting_user` and asks you first. `permission: custom` means the combination differs from the three presets.

## Local data and notifications

`tasks.sqlite` lives in the sidecar's persistent data directory, usually `~/.gemini/antigravity/sidecar_data/codex-relay/events/data/`. It stores tasks, originating conversation ids, Codex session ids, queues, state, recent activity and pending notifications. Codex manages its own session history.

On Linux, Antigravity Desktop and its SSH backend can share one task queue. Relay records the responsible conversation and backend when dispatching. Notifications wait for that backend if it is offline. Explicit adoption transfers both the conversation and its backend. On startup after an upgrade, Relay repairs old addresses it can identify from the installation while retaining recipients and event IDs. For missing or unidentified routes, the responsible conversation can repair the address within the same backend type by starting review or acknowledging the current blocker.

State changes that need Antigravity are committed together with their notification. With `notifyGroup` omitted or set to `null`, each task is delivered and reviewed independently as its result arrives. Tasks with the same explicit group in one conversation batch results that are ready within a short window. Later results follow in subsequent messages. The sidecar sends up to four messages concurrently, with up to two per conversation. Delivery retries use backoff and allow up to 12 attempts by default (`CODEX_RELAY_NOTICE_MAX_ATTEMPTS`). After the limit the task's `delivery` becomes `failed` and the error is kept. Receivers check the event id and the current task state, so a rare duplicate delivery after a crash is harmless.

The owning conversation opens review with `relay_inspect(id, review: true, expectedNotice)` for coding tasks. The default response contains the result, evidence, changed paths, and latest command status. Use `include` to request `goal`, `diff`, `activity`, `discussion`, or `["full"]` for all details. Acceptance requires the same event ID and a note describing the checks performed. Resume carries the prior group by default and accepts `notifyGroup: null` for direct delivery.

Conversation dispatch receipts include the task ID, execution location, native session name, and effective permissions. Completed acceptance receipts include the task status and any worktree merge details. Use `relay_inspect` to read the evidence or activity for the original task.

Use `relay_inspect(items)` to open review for a group. After checking each result, send up to ten decisions in one `relay_control(action: 'accept', items)` call with each task's `id`, `expectedNotice`, and `note`. Each item returns its own status or error. Worktree merges run in the background, and acceptance completes when the status reaches `done`.

An open result has a 15-minute processing deadline, configurable with `CODEX_RELAY_HANDOFF_LEASE_MS`. Repeating the explicit review or acknowledgement renews it. A host error, an idle conversation, or an expired deadline triggers a reminder for the same event. The deadline survives a restart, and reported quota reset times delay delivery. When the user wants to review personally, pass `waitForUser: true` with `review: true` and the current `expectedNotice` to pause reminders. Accept the original event after confirmation, or pass `waitForUser: false` to resume active review.

After switching Antigravity accounts, open a new conversation in the project connected to the same Relay and say “Show the tasks I dispatched before”. If Relay identifies a unique source conversation, it transfers all of its unfinished tasks. If Relay asks you to choose a source, reply `Take over "Title"` using the displayed task title. Running tasks continue in their existing Codex sessions, and pending results go to the new conversation using their original event IDs. Finished tasks appear in the history. You can also explicitly select one task for transfer with `relay_adopt(id)`. Board browsing and ordinary status checks are read-only.

Finished tasks (`done` or `cancelled`) older than the retention period are removed together with their discussion messages and notifications when the sidecar starts and every 6 hours afterwards. The default is 30 days; set `CODEX_RELAY_RETENTION_DAYS`, or `0` to keep everything. Finished upstreams that unfinished downstreams still depend on are kept. Tasks awaiting a write or merge lease release are kept. Merged checkouts and their records are protected until archival succeeds. Archived and explicitly skipped checkouts still follow the retention policy.

The panel uses Antigravity's MCP Apps side pane. The workspace and conversation are injected by a host hook, and the sidecar talks to the MCP server over a Unix socket accessible only to the current user.

### Backup and restore

Run these commands in the installation or source directory. Supply the sidecar’s actual data directory and fresh destination paths.

```sh
npm run backup -- --data /path/to/relay-data --out /path/to/new-backup
npm run restore -- --from /path/to/new-backup --to /path/to/new-data --dry-run
```

Omit `--dry-run` to publish the verified database and retained worktrees to the new directory. This also restores retained acceptance archives, their index entries and files written after acceptance. Restored worktrees use private repositories. Inspect the saved target branch, reviewed objects and interrupted operation before manually applying a pending result to the original repository and accepting it with `mergeStrategy: "skip"`. Check the inventory of active tasks, unmerged files and thread references. Codex retains its history on each execution machine. Use `--check-history local` or `--check-history <ssh-alias>` to verify those references. Stop the original sidecar before dispatching from the restored directory.

## Building from source

```sh
npm ci
npm run build
```

The MCP server and panel are built into `dist/`. The sidecar and Codex protocol handling live in `sidecars/events/` and `src/`. The rules Antigravity follows for blockers, acceptance and questions are in `rules/AGENTS.md`; `/codex-playbook` shows the bundled (Chinese) prompt templates.

`npm run doctor` checks Node.js, the Codex CLI, `agentapi`, the build manifest, the sidecar socket and lock, and SQLite readability, size, table row counts and prunable finished tasks. `npm run doctor -- --fix` safely repairs what it can: it rebuilds `dist/` when the manifest is stale and development dependencies are installed, and, while the sidecar is not running, removes a leftover socket file and prunes expired finished tasks before compacting the database. It never touches data while the sidecar holds its lock.

`npm test` runs unit tests, simulated regressions and Gemini adapter tests with temporary directories and a fake Codex process. The unit tests cover the scheduler (write locks, concurrency, dependency graphs, state machine, discussion rules, recovery), the store (persistence, wait reasons, filters, retention), model and permission resolution, doctor repairs, installation and packaging. `python3 -B tests/probe.py` and `python3 -B tests/discussion.py` call the real coding model or Astra with your local Codex account.

## Continuous integration and releases

Every push to `main` and every pull request runs on GitHub Actions across Linux and macOS with Node.js 22.13 and 24: it verifies that the committed `dist/` matches the sources (`npm run check:dist`), rebuilds and checks the outputs are unchanged, runs `npm test` and produces a release archive.

Pushing a `v*` tag runs the four Linux/macOS and Node.js test combinations for that commit, then `npm run package -- --tag <tag>` to create `codex-relay-v<version>.tar.gz` and its `.sha256` file, and publishes a GitHub Release. The tag must match the version in `package.json` and `plugin.json`. Run `npm run package` locally to create the same archive under `release/`.
