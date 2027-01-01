# Changelog

What changed in each release of agent-fab (called pi-fab up to 0.6.1). pi shows the entries newer than your installed version after `pi update --extensions`.

## [Unreleased]

## [0.21.0] - 2027-01-01

Each run can work in a box of its own, a container without your files, with only the hosts you name and without your keys. This takes the place of `srt`.

- Removed: the `srt` sandbox (`"sandbox": "srt"`) and `sandboxRead`. A `.board/config.json` that still has one of them is refused with a message: set `"sandbox"` to `"openshell"` or `"none"`, stop the daemon and start it again. Runs that began under `srt` can only be discarded; commit what is left in their worktree and merge `run/<id>` by hand before. When none is open any more, delete `.board/sandboxes/`: it can hold copies of your pi settings and login
- Added: `"sandbox": "openshell"` on macOS runs the agents and command stages of a run from start to merge in a box. It is a container that [OpenShell](https://github.com/ai-openshell/openshell) 0.1.12 starts and watches, on Docker in a Colima profile that only agent-fab uses. Install Colima, Docker's command and OpenShell, then run `agent-fab sandbox setup` once; `sandbox status`, `stop` and `remove` check, stop and delete it. `"none"` stays the default and needs none of this. See `docs/sandbox.md`
- Added: no folder of the Mac is in a box. The repo goes in as a clone, and only the commits of `run/<id>` come out, checked by git, with the content of new Git LFS files. A merge or discard deletes the box. All boxes share the Linux kernel of one VM; `docs/sandbox.md` says what that means
- Added: pi, opencode and Claude Code work in a box with copies of your settings, extensions, plugins and skills. API keys and logins that agent-fab recognizes stay outside: the box has placeholders, and OpenShell puts the real key into requests to its own hosts only. What cannot go in is named in the run's log. Claude Code needs `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY` in the daemon's environment
- Added: a box reaches only `sandboxHosts`, the model servers in your agents' settings (one on this Mac too, with exactly its port) and nothing else; the run's log names each refused host. `sandboxMemory` (default `"2g"`) and `sandboxCpus` (default `2`) limit a box, `.board/sandbox/setup.sh` installs what a repo needs in it
- Added: a run survives when the box, Docker, its VM or OpenShell's gateway goes away. The stage gets no result, the run goes on once by itself with its files and the agent's session, and otherwise waits for `r`. A box that cannot be used at all fails the run at once and says what to do
- Added: `agent-fab shell <run>` (`S` on the board) opens a shell in a run's box, and `agent-fab files <run> [folder]` copies its current files into a new folder on the host
- Changed: `sandboxHosts` cannot be `["*"]` with `openshell`, a host without a port means 443 and 80, and `sandboxEnv` refuses names agent-fab sets itself (such as `PATH`, `HOME`, `GIT_AUTHOR_*`) and logins such as `GH_TOKEN` and `SSH_AUTH_SOCK`
- Not yet: a run in a box cannot be delivered as a pull or merge request (`p`, `pull_request=true`); merge it with `m`. Linux is not supported
- Changed: when pi exits during a stage, the error has what it said last
- Changed: the code review of `thorough-ticket` also weighs what a change costs: it asks whether something people wait for became clearly slower, and in later rounds sends back a fix that is much slower or much more code than its problem needs

## [0.20.0] - 2026-12-26

- Fixed: `.board/config.json` `sandboxRead` refuses the main checkout as a whole, a folder that contains it and its `.board` folder (a single file or folder in the main checkout stays allowed), also when a path is written in another letter case on macOS such as `~/.SSH`; a run whose attached update or delivery uses opencode says in its log that opencode reaches every server on this machine; and `docs/getting-started.md` and `docs/sandbox.md` describe the listed and model hosts, opencode's local binding and what `sandboxRead` refuses
- Added: `docs/claude-code.md` describes how Claude Code controls the board through the `agent-fab` command without a plugin: a text to copy into a repo's `CLAUDE.md` with the commands that only show something and those that change something, `--dry-run` before `--yes`, an example of permission rules that lets the showing commands through and asks for the others, why not to allow `agent-fab` as a whole, and what is missing compared with the plugins (the status line and the message about a new question)
- Added: a message the person sends a running agent (steer or follow-up, from the watch view, `agent-fab steer`, `board_steer`) is kept with the stage that got it, in full and in order, also after a restart, and shown at that stage in the run's details and `agent-fab log`. Every later agent stage gets the messages in its context with the name of the stage that got them, as messages from the person that count more than the ticket where they differ, in new sessions and continued threads alike; an agent that got a message itself is not given it again in the same session, but a new session gets it if the session is lost. Messages no agent received and agent-fab's own steers (time budget used up, stop requested) are not kept as messages from the person
- Added: Claude Code runs stages as a built-in agent next to pi and opencode (`agent=claude` on a node or graph, `agent-fab --agent claude`, `{ "agent": "claude" }` in `.board/config.json`, `agent-fab init`, `agent-fab check` and the model check), through the separately installed ACP adapter `@agentclientprotocol/claude-agent-acp` (command `claude-agent-acp`, another with `AGENT_FAB_CLAUDE`). Models are `default`, `opus`, `fable`, `sonnet` and `haiku` (`opus` works with `provider="anthropic"` too, and an unknown model lists the offered ones). agent-fab sets the permission mode to `auto`, or `acceptEdits` where `auto` is not offered, never `bypassPermissions`, and names it in the run's log; remaining permission requests appear as questions on the board. Threads continue after a restart, steering and cancelling work, and `docs/claude-code.md` describes installation, login, models, permissions, and that runs use subscription limits or cost money with an API key. See `docs/claude-code.md`
- Fixed: `agent-fab --help` lists `--version` and `-v`; `sandboxRead` also refuses the logins of `gh` and `glab` under `XDG_CONFIG_HOME` and glab's `~/Library/Application Support/glab-cli` on macOS; and a run that ends at a visit limit names the error of that node's last failed visit, not only the loop message
- Added: a bare `localhost` in `.board/config.json` `sandboxHosts` lets a run's tests start a server on this machine and ask it; the run's log says once that the run reaches every server on this machine, and `docs/sandbox.md` has an example for a Node project whose tests start a server. Tests that cannot work inside a sandbox, such as those that start srt themselves, skip there and say so. `test/pi-rpc.test.ts` checks its child process by pid instead of `pgrep`, and `research-ticket` tests with a made-up host accept the sandbox proxy's refusal. See `docs/sandbox.md`
- Added: `.board/config.json` `sandboxHosts` names hosts every process of a sandboxed run may reach, agents and command stages, in addition to the model hosts of an agent: entries are `host`, `host:port` or `*.example.com`, and `["*"]` allows every host (the run's log and the board's header say so). Anything that is not a host (a URL, a path, an empty name) is refused when the daemon starts, naming the entry; a provider that cannot enforce the setting keeps the run from starting and says so, while with `none` the setting has no effect. `check-research.sh` no longer takes a host refused by the sandbox for a page that exists and says it cannot check whether the host exists. `docs/sandbox.md` has npm/PyPI and cloud-model examples and says an allowed host can still receive data. See `docs/sandbox.md`
- Added: `"sandbox": "srt"` runs a repo's agents and command stages under Anthropic's Sandbox Runtime (`@anthropic-ai/sandbox-runtime` 0.0.84 or newer; `AGENT_FAB_SRT` names another command). srt is macOS only for now; on Linux it says it is not supported yet. Each process has its own settings file next to a private `HOME` and short `TMPDIR`; only its worktree, private directories and named `.git` paths are writable, while the person's home, main checkout (also of a linked worktree), other runs' worktrees and private directories, settings files and `/tmp/claude` are closed, and `sandboxRead`, agent backends, home-installed tools and npm dependency trees stay readable without reopening closed paths. Unix sockets work only in the run's `TMPDIR`, agents commit as `agent-fab <agent-fab@localhost>`, git for sandboxed runs works inside the sandbox with hooks and filters checked, `mergedRunDiff` disables diff programs, and private directories are removed after merge or discard. Cancelling, timeouts, merge/discard and daemon shutdown stop the sandbox's processes without touching other processes of the run (each spawned process has its own marker; detached and reparented descendants through a marker; a process that hides with its own session and emptied environment may survive inside the sandbox's rules and does not block stopping or cancelling), delivering a sandboxed run as PR/MR is refused as not available yet while passes still deliver, and missing or old srt stops runs with what to install. `.board/config.json` chooses the provider per repo and each run records it. See `docs/sandbox.md`.
- Changed: repos with their own copies of `resolve.sh`, `pr-create.sh`, `check-audit.sh` and `check-research.sh` need `mktemp` with a template to work in a sandbox on macOS: `mktemp` without a template ignores `TMPDIR` and goes to `/var/folders`, which a sandbox closes. agent-fab's bundled scripts use `mktemp "${TMPDIR:-/tmp}/agent-fab.XXXXXX"`
- Added: under srt, the run's log names each refused host and port once per stage, for agents and for command stages, so the person knows what to allow; srt's own `[SandboxDebug]` lines are kept out of the stage's output, what an agent gets to read and the log, while all other standard error stays as it is (also when a line arrives in pieces). `docs/sandbox.md` says where to look when a run does not reach a host.
- Added: under srt, opencode and pi reach the model servers of the person's own settings without further configuration: base URLs of providers in opencode's and pi's settings with their ports, loopback servers through `allowLocalPorts`, fixed hosts for opencode's models and the GitHub Copilot login, and `NO_PROXY` set inside srt for servers in the local network. Command stages and git reach no host, also while an agent of the same run works; rules are per process with a settings file each, removed when the process ends, and only the person's settings count, never a file in the worktree. opencode gets `allowLocalBinding` because it does not start without it, which lets it reach every server on this machine; the run's log and `docs/sandbox.md` say so.
- Added: agent-fab shows which version it is in the board's header and with `agent-fab --version` / `-v` (without a repo or starting a daemon), and `agent-fab status` / `status --json` show the version number and the commit for each daemon. A package built from a checkout carries its commit (`0.19.1 (af1455b)`, `+` when tracked files had changes; a clean commit tagged `v0.19.1` is the release and shows only the number); from the sources the commit is the checked-out one, and without git it is left out. The board and the commands that need the daemon refuse a daemon of the same version with another commit when both are built packages, naming both; without a commit or from the sources only the numbers count. `stop` and `status` work with any version or commit (see `docs/board.md` and `docs/command-line.md`)
- Added: every agent stage records the model the session really used, as `provider/model` (also the agent's default when the workflow names none, a changed model between stages, and a session resumed after a restart), from opencode's `model` option `currentValue` and pi's `get_state`; an agent that does not tell its model keeps the old behavior and shows nothing. The run's line shows the latest model, each stage's details and the run log show it, the run log names it at the start of the stage, and `agent-fab status --json`, `agent-fab log --json`, `board_status` and `board_log` include it. Resuming, returning or retrying a run never turns a recorded default into a fixed model; see `docs/opencode.md`
- Removed: the old pi-fab command `pi-fab`; use `agent-fab`. The package installs only `agent-fab`
- Removed: the `PI_FAB_*` variables and the marker `PI_FAB=1`, which agent-fab no longer reads or sets; use `AGENT_FAB_*` and `AGENT_FAB=1` (when a `PI_FAB_*` variable is set at start, agent-fab names its replacement once on stderr). `PI_FAB_DAEMON` and `PI_FAB_CONTROL` have no replacement, like `AGENT_FAB_DAEMON` and `AGENT_FAB_CONTROL`
- Removed: workflow files ending in `.fabro` are no longer loaded; rename them to `.dot`. The board and `agent-fab check` name leftover `.fabro` files in `.board/workflows/` and its `lib/` and say to rename them
- Removed: `sessionFile` in the saved threads of a run; run files that only have it still load, and resuming them starts a new session with the summary (`resume` is the resume token)
- Fixed: the notes dialog for returning a run fits the screen and scrolls with the cursor, always showing the cursor and the keys, also after pasting many lines or very large text and after making the terminal smaller; when a return is refused after sending, the dialog comes back with the notes and the reason. `w` on a merged or done ticket and in the view of its run shows the saved log read-only with the same look and scroll keys, without the field for messages, joins append entries like the live log before limiting it, and says so when there is none; on start the daemon deletes logs of merged and delivered runs that ended more than 30 days ago and logs without a run file, never those of runs still on the board
- Added: `R` on the board, `agent-fab return <run> "<notes>"` and the `board_return` tool send a finished run (succeeded or failed) back with notes on what should be better. Changes made in the worktree by hand are committed first, the notes become a stage of their own, and the agent continues in the same worktree and session at the first agent stage (or the one graph attribute `return_to` names, checked by `agent-fab check`); checks and reviews run again, also for the bundled ticket workflows. Runs can be returned more than once, with versions keeping their versions and getting a fresh time budget; time, tokens and cost go on counting without the time waited for you. Active runs, runs delivered as a PR/MR and runs without a worktree cannot be returned
- Added: every run writes its log to `.board/runs/<id>.log.jsonl` (one entry per line, in batches while it runs), so after a restart the log view shows the saved log and a resumed run continues it; the file stays below about 10 MB by dropping the oldest part, is kept when a run is merged or delivered and deleted when discarded, and a cut-off last line is skipped when reading. A failed log write is logged once and does not end the run
- Fixed: the live log of a run stays bounded in the daemon's memory and on the socket of a board that watches it: a command's output continues in a new entry at a line break after about 16 KB, and a run's log keeps the newest 2 MB, dropping the oldest entries first. The log looks the same on the board (agent text stays whole so Markdown renders), and the output later stages and `agent-fab log` get is unchanged
- Added: a run that failed on a model error (quota, rate limit, expired login, network) can be resumed with `r` at the failed stage, keeping the work of earlier stages; the run state records the model error, and the line, details and error say it can be resumed. Runs that failed for another reason still cannot; model errors in a delivery or update are still retried with `p` or `u`
- Changed: the autopilot retries a run that failed on a model error instead of halting: it waits 5, 15, 30 and then every 60 minutes and resumes the run until its deadline, when it halts with the provider's error. Resuming a pass at a run that failed on a model error continues the run; the pass shows the error and the next try while it waits. A resumed attempt of a thread stage keeps what happened before it, such as the output of red checks
- Added: look at runs from the shell: `agent-fab log <run>` shows a run's stages and last output, `agent-fab diff <run>` gives its changes as a patch, and `agent-fab watch` shows the runs after every change
- Added: `agent-fab status` takes `--json`, and `--all` for every board on this machine (`watch` too). See docs/command-line.md
- Added: act on runs from the shell: `agent-fab merge`, `update`, `deliver`, `discard`, `cancel`, `resume`, `answer` and `steer`, `agent-fab new` for a ticket, and `agent-fab auto-stop`, `auto-resume`, `auto-merge`, `auto-deliver` and `auto-discard` for a pass. They ask first; without a terminal they need `--yes`. `--dry-run` shows the question
- Added: the pi extension and the opencode plugin ask before the model runs an `agent-fab` command in the shell that would act without a question (`start`, `auto`, `stop`, or anything with `--yes`), and block it where nobody can be asked
- Changed: the pi extension and the opencode plugin reach agent-fab only through its command, not through its sources any more. The tools, their questions, the status line and `/board` stay as they are; each session has one more process for the status line (about 100 MB), and opencode needs `node` on its `PATH`
- Changed: when what pi or opencode asked about changed before the yes (the run waits with a newer question), they ask again instead of failing
- Fixed: an answer given in opencode's `/board` no longer goes to a newer question of the run that came up while the dialog was open
- Removed: the mode without a daemon (`--no-daemon`, `AGENT_FAB_DAEMON=0` and `AGENT_FAB_CONTROL=0`): runs of a repo always live in its daemon, which `agent-fab` starts by itself. `--no-daemon` now ends with a usage error, and the two variables only say once that they no longer have an effect. Use `agent-fab` (or `agent-fab --demo` for simulated runs in the board's own process)
- Fixed: `D` on the board and `board_diff` show git's own diff when git is set up with an external diff program (`diff.external`)
- Fixed: the autopilot no longer runs a ticket that is not `ready-for-agent` once the ticket that blocked it is merged
- Fixed: a crash while a run is saved no longer loses it: run and autopilot files are written to a temporary file and renamed. A broken run file stays on disk, is named in the daemon log, and the board names it when it opens; a failed save is logged once per run until a save succeeds again
- Fixed: agent-fab's checkpoints, version tags and the final commit before a merge run no git hook, neither from `.git/hooks` nor from `core.hooksPath` (a `post-commit` hook no longer runs during a checkpoint); commits by the person or the agent and the merge into the checked-out branch still run them

## [0.19.1] - 2026-12-18

- Fixed: the list scrolls only when the selected line goes past the top or the bottom of the screen; going back up no longer drags the list along

## [0.19.0] - 2026-12-18

- Changed: agent-fab needs Node ≥ 26.4 (Node 26 is the LTS line since October). The board runs on the same Node, through Node's FFI, instead of on a Bun of its own: about 100 MB less to install, and no Bun packages or warnings about them. `AGENT_FAB_BUN` is gone. On Node below 26.4 `agent-fab` says so and stops

## [0.18.2] - 2026-12-17

- Fixed: installing agent-fab no longer makes npm warn about the blocked install script of `bun`: Bun now comes without one

## [0.18.1] - 2026-12-17

- Fixed: `npm test` and `npm publish` in a checkout no longer fail when npm blocks the install script of `bun`, as newer versions do. The board never needed it: the warning about it when you install agent-fab can be ignored

## [0.18.0] - 2026-12-17

- Changed: the board is drawn with [OpenTUI](https://opentui.com) instead of pi-tui. It has the same views and functions; what works differently is below. It runs as a process of its own on Bun, which comes with agent-fab (the `bun` package; about 160 MB more to install); the daemon, the runs and the autopilot stay on Node. `AGENT_FAB_BUN` names another Bun. Installing warns about the engine of `@opentui/core` on Node below 26.4: that is for running it in Node, which agent-fab does not
- Changed: `⏎` on a running run opens its live log; `o` shows the details of any run
- Added: `v` puts the details beside the list: the path a run took with its live log, question or result below it, the ticket, or the autopilot's pass or plan
- Added: diffs with syntax colours, side by side (`v`: unified), `n`/`p` for the next and previous file
- Added: agent text in the live log shows as Markdown
- Added: the mouse: click to select and open, wheel to scroll; marked text goes to the clipboard. `AGENT_FAB_MOUSE=0` turns it off
- Added: `*` checks every ticket of a feature the autopilot could run, also more than the 10 of a pass without checks, and with tickets checked its plan shows above the keys
- Fixed: pasted text only goes into text fields, never to the board's keys

## [0.17.1] - 2026-12-16

- Added: the workflow `audit-ticket` for the last ticket of a feature with a `spec.md`: do all its tickets together do what the spec promises? An agent tries every point of the spec on the running program and writes `audit.md` with a verdict and its proof, and a ticket for each gap. A script checks that no point is left out, a review tries to prove the verdicts wrong. No code changes. If something was missing, the run also writes the ticket for the next audit
- Fixed: a review's finished verdict was thrown away, and the review repeated, when the model forgot the last closing bracket of its answer. It is added now; an answer that was cut off is still asked for again. When the answer has another mistake, the model is told which

## [0.17.0] - 2026-12-16

- Added: the workflow `research-ticket` for a ticket that asks a question instead of building something. An agent researches in the repo and on the web and writes a document with a source for every statement the answer rests on (`docs/research/`), a script checks that the sources exist, and a review opens them and compares. No code changes. Tickets blocked by it find the document in their worktree
- Added: the board from the shell, for scripts and cron: `agent-fab tickets`, `agent-fab start <ticket>` and `agent-fab auto <feature>`. With `--wait` they return when the run or the pass has ended, and the exit code says how; `--json` gives the result as JSON. See docs/command-line.md, also for starting the autopilot at a fixed time
- Changed: the tools in pi and opencode wait up to two minutes for a ticket or an autopilot pass to start, instead of 15 or 30 seconds: agent-fab may check the model again first

## [0.16.6] - 2026-12-16

- Changed: the code review of `thorough-ticket` names everything that does damage in the first round instead of noting some of it as unimportant, and leaves far-fetched input alone. In later rounds both reviews look at what changed since, not at everything again
- Fixed: a new session, such as a later review's, saw only the first 300 characters of what an earlier stage had noted (`review_notes` and other `context_updates`), often not even the second point of a list; now it is 4000
- Fixed: a review that tried how the tests react to broken code did so in the run's worktree; an interruption at that moment could have left the broken code there. The reviews and the audit of all workflows now use a copy outside it

## [0.16.5] - 2026-12-16

- Changed: the two reviews of `thorough-ticket` share the work. The first checks the acceptance criteria and their tests, the second the code (bugs, security, design), and it runs the program like a hostile user to break it. Both always run, and `implement` gets the findings of both in one go; so far the second one ran only once the first had approved. A copy in `.board/workflows` stays as it is
- Added: `internal.label.NODE` in a workflow's conditions: the label a stage chose last, for an edge further on
- Added: the README shows `thorough-ticket` as a drawing, too
- Fixed: when several stages answered since an agent's last turn, it got only the last answer, and a long one without its end, where a review's notes are. After a second interruption of the same stage, it got none of the answers again

## [0.16.4] - 2026-12-16

- Added: the README shows the workflows `implement-ticket` and `versions-ticket` as drawings

## [0.16.3] - 2026-12-16

- Added: the plan of an autopilot pass names the ready tickets it leaves out because of its limit, also in pi and opencode
- Changed: the dialog that starts the autopilot on the board shows the limits and the branch first, then a line per ticket with its workflow. A long list scrolls (`↑`/`↓`, `j`/`k`), and the keys stay in sight; they were cut off when the list was longer than the window. There `j` moves down, and only `y` starts the pass

## [0.16.2] - 2026-12-16

- Added: done tickets in the list (`t`) show when their run started, how long it worked, its tokens and cost, and its id, also those done before this version. Their `✓ n done` line shows the mean time and the sums
- Changed: ELAPSED, the details of a run and the mean time of an autopilot pass leave out the time a run lay interrupted or cancelled before it was resumed

## [0.16.1] - 2026-12-16

- Added: `agent-fab init` asks in a Python project whether the checks run `ruff`, and adds `ruff check --select E9,F .` to the new `.board/check.sh`: real errors only (syntax, unknown names, unused imports and variables), no style rules. A project with its own ruff settings gets `ruff check .` instead. The default is yes if ruff is installed, and `init` says how many places it reports in the code there is. An existing `check.sh` stays as it is

## [0.16.0] - 2026-12-16

- Added: a ticket can name its workflow with a line `Workflow: quick-ticket`. `s`, the autopilot and `board_start_ticket` go by it, `board_create_ticket` writes it, and the autopilot's plan shows it. Without the line a ticket runs `implement-ticket` as before
- Added: the workflow `quick-ticket` for small tickets: implement, checks with fix loop, resolve, no review
- Added: the workflow `thorough-ticket` for tickets where a mistake is expensive: two independent reviews, both against the acceptance criteria
- Added: the workflow `versions-ticket`, which builds a ticket version by version within a time budget and resolves it once an audit finds every acceptance criterion met
- Added: `internal.stage_changed` for conditions: true if the previous stage changed files
- Changed: the autopilot halts at a run that ended without resolving its ticket, instead of merging it as done
- Changed: the agent stages of `implement-ticket` and of the update (`u`) have a timeout: 60 minutes to implement, 30 to fix, resolve conflicts or review. Time in which a question waits for you does not count
- Changed: the demo starts its tickets with different workflows, and one of its agents asks a question
- Removed: `N` and the eight workflows without a ticket (`quick`, `bugfix`, `feature`, `create-plan`, `create-plan-from-task`, `implement-plan`, `versions`, `goal`): every run has a ticket now. Instead of `quick` there is `quick-ticket`, instead of `versions` and `goal` `versions-ticket`, and instead of a plan you cut tickets in the chat (see "From spec to code" in docs/backlog.md). Copies in `.board/workflows/` stay where they are but can no longer be started, unless they read `{{ inputs.ticket }}`. Finish interrupted runs of the bundled ones before you update: without their file they can only be merged or discarded, not resumed, updated (`u`) or delivered (`p`)
- Fixed: a review that changed files itself was approved without another check. `implement-ticket` and the update now run the checks and the review again. Repos with their own copy from `agent-fab init` keep the old flow until they take over the new file
- Fixed: a ticket run whose last stage could not set the ticket to resolved ended as successful; it now fails
- Fixed: a review that ends without a verdict is repeated instead of sending the run back to implement
- Fixed: an agent that does not react when its timeout cancels it no longer blocks the run, its work so far is committed, and a timeout during a correction of the routing JSON no longer cancels the run

## [0.15.1] - 2026-12-15

- Changed: the README shows the list with an autopilot pass instead of the old demo video, which still had the kanban board, and the package page no longer links the video. The program is the same as in 0.15.0

## [0.15.0] - 2026-12-15

- Added: the list shows what each ticket's run used: TOKENS (from 100 columns) and COST (from 110 columns, only if some run has a cost), also for the tickets an autopilot pass merged, and their sum on the pass's head line (`1.7M tok · $1.23`). Passes from before get the numbers from their saved runs when the daemon starts
- Added: `⏎` on a merged (`◆`) or done (`✓`) ticket in the list shows the path its run took, with the agent's answers, after the run left the board. There `i` shows the ticket and `D` what the run changed. `i` works in the details of a run on the board, too
- Added: the line below the list shows a selected run's changed lines (`+120 -8`), its last version and its remaining time budget (`v2 · ⏱12m`), which only the kanban board's cards did
- Changed: a running ticket no longer shows `0 tok` while its agent has not reported any tokens yet
- Removed: the kanban board behind `v`. The list has been the main view since 0.11.0; `v` does nothing now
- Fixed: a run's tokens and cost started over at 0 when it was resumed, updated (`u`) or delivered as a PR/MR; they now go on from what it had used
- Fixed: after an autopilot pass was discarded, the list kept its START and ELAPSED on the tickets it had merged, which are open again
- Fixed: an open autopilot pass was missing in the list while its tickets were not in the checkout, e.g. after switching to another branch
- Fixed: a ticket created with `n` in a feature folded by hand stayed hidden, and the selection went to another line

## [0.14.0] - 2026-12-14

- Added: the list has a title: "AGENT-FAB" in block letters, three lines high, with the run counts beside it and the repo and the search below. It shows on terminals of at least 72 × 24; smaller ones keep the two-line header

## [0.13.0] - 2026-12-14

- Added: zebra lines in the board's list. Every other ticket or run line has a slightly lighter background, and the selected line a lighter one still, so the eye stays on a line across the wide table. `"zebra": false` in `.board/config.json` turns both off, for light terminal themes

## [0.12.3] - 2026-12-14

- Changed: a running pass's head line in the list shows how long it may still start tickets (`7h 59m left`, or `time up` while its last ticket finishes) instead of the time it ends (`until 05:48`), which did not say which day. That time moved to the detail line of the pass

## [0.12.2] - 2026-12-14

- Added: an autopilot pass keeps when each ticket's run started and ended, so the list shows START and ELAPSED for the tickets it merged (`◆`, and `✓` once taken over, while the board shows that pass) after their runs left the board, the feature's head line the mean time of its merged tickets (`⌀ 6m 12s`), and `board_status` and `agent-fab status` how long each ticket took. Passes from before this release have no times

## [0.12.1] - 2026-12-14

- Changed: the list is a table: a head line names the columns (START, NO, TICKET, STATUS, ELAPSED, RUN), and START says when a ticket's run started. Below the lines, one line tells what the selected line holds beyond its columns (a ticket's full title, what it waits for, its criteria and path; a run's stage, branch, agent, tokens, its question or error; a pass's branch and chosen tickets), and one more tells what happened last (a run starting a stage, asking or ending; a pass starting or ending). Messages stand there for a while, so the keys stay in sight. The autopilot badge in the header is gone from the list: the pass is on its feature's head line
- Fixed: `s` on a ticket a running autopilot pass takes in turn (`›` next, `·` planned) opened the new run dialog; a run of its own would have made the pass skip the ticket and the ones after it, and its branch would conflict with the pass's. Now `s`, `space` and `board_start_ticket` refuse it and say to stop the pass first

## [0.12.0] - 2026-12-14

- Added: check tickets in the list with `space` and `s` starts the autopilot over just those, by number, with their count as the limit; `esc` clears the checks. Only tickets a pass could run can be checked: ready-for-agent, committed, without a run of their own and not merged in an open pass; `space` on another one says why. A checked ticket waiting for one that is not checked says so, as the pass would skip it. In pi and opencode, `board_auto_start` takes `tickets` for the same
- Changed: `space` on a ticket's line checks it; it folds a feature only on the feature's head line

## [0.11.0] - 2026-12-14

- Changed: the board opens as a list: one block per feature, a line per ticket with its run on the same line, and the feature's autopilot pass on its head line. Keys act on the selected line and the footer names what they act on (`d discard #0da007` on a ticket's line, `d discard pass and #0da007` on the feature's). `tab` goes to the next line that waits for you, `space` folds a feature, `s` on a feature's line starts the autopilot over it. Parallel runs within a feature usually conflict once the first is merged, so working through a feature line by line fits most work better than columns
- Changed: `d` on a stopped autopilot pass whose run is still there discards the run and the pass together, after a confirmation that names both; before, the run had to be discarded first on its own
- Deprecated: the kanban board is behind `v` for now and gets no new features; it will be removed in a later release

## [0.10.5] - 2026-12-14

- Changed: an open autopilot pass that merged no ticket no longer stands in the way of a new one: the new pass discards it, and its plan says so. Stopping a pass with `x` to start again with another limit no longer needs the pass discarded by hand; its cancelled run must still be discarded first, as it may hold work

## [0.10.4] - 2026-12-14

- Changed: an open autopilot pass is a card on top of the backlog, above the open tickets: its state, how many tickets it merged, why it ended and `[A] watch` or `[A] take over`; a new pass waits until it is taken over
- Fixed: a board column with more cards than fit no longer writes `↓ n more` over the bottom line of the last card it shows

## [0.10.3] - 2026-12-14

- Changed: a new autopilot pass starts only once the last one is taken over (merged or delivered) or discarded: two collection branches made from the same branch could conflict where both change the same files, found only when the second is taken over. `A` and `board_auto_start` say which pass is open and what to do with it

## [0.10.2] - 2026-12-14

- Changed: tickets an autopilot pass merged, not taken over yet, move out of the open ones in the backlog: below a line `── autopilot <pass> ──` above the done tickets, on flat cards with `◆ merged`, counted apart in the header (`Backlog 23 ◆2 ✓0`)

## [0.10.1] - 2026-12-14

- Fixed: a ticket the autopilot merged into its collection branch is still ready-for-agent in the checkout until the pass is taken over, so the board offered to start it again, and a new pass or `board_start_ticket` would have built it twice. Its card now shows `◆ autopilot <pass> · merged` without `[s]tart`, and starting it is refused with the pass named, as is a ticket waiting in a delivered pass's open request

## [0.10.0] - 2026-12-14

- Changed: `m` (and `board_merge`) merges a run into its base branch also when another branch is checked out in the repo, with the same merge commit and without touching the checkout; before, it refused. A base checked out in another worktree is still refused
- Added: the ticket autopilot in the daemon: a pass runs one feature's ready tickets one after another on a collection branch `auto/<feature>-<date>`, merges each that succeeded there, halts at the first failure, and ends after a number of tickets or hours (socket requests `auto_preview`, `auto_start`, `auto_stop`, `auto_resume`, `auto_merge`, `auto_discard`, `auto_list`). (see `docs/autopilot.md`)
- Added: the autopilot tools `board_auto_start` (shows the planned tickets and asks first), `board_auto_stop`, `board_auto_resume`, `board_auto_merge` (merge the collection branch into the branch it was made from) and `board_auto_discard` in pi and opencode; `board_status`, `/board` and `agent-fab status` show the passes. On macOS the daemon keeps the Mac awake while a pass runs (`caffeinate -i`, off with `AGENT_FAB_CAFFEINATE=0`)
- Added: `A` on the board starts an autopilot pass over the selected ticket's feature after showing its plan, or opens the overview of the passes, where `x`, `r`, `m` and `d` stop, resume, merge and discard one; the header shows the open pass. The daemon sends the passes with the board's updates
- Added: deliver an autopilot pass as a pull/merge request instead of merging it locally: `p` in the board's overview or `board_auto_deliver` pushes the collection branch and opens a request into its branch with the tickets as description (the delivery's `pr-create.sh`, which takes the body from `AGENT_FAB_PR_BODY`). While the request is open, new passes skip its tickets

## [0.9.0] - 2026-12-14

- Added: an agent per repo: `agent` in `.board/config.json` (e.g. `{ "agent": "opencode" }`) picks the agent of nodes without their own, after `--agent` and `AGENT_FAB_AGENT`, before pi. `agent-fab init` asks for it and writes the file; the daemon reads it when it starts, `agent-fab status` shows the daemon's agent, and the board warns when the running daemon kept another one. An unknown agent or a broken `config.json` stops the board with a message

## [0.8.5] - 2026-12-14

- Added: the board tools `board_update`, `board_resume`, `board_steer` and `board_deliver` in pi and opencode: bring a finished run up to date with its base branch, resume an interrupted or cancelled run, send a running agent a message (now or as a follow-up), and deliver a finished run as a pull/merge request, as `u`, `r`, the watch view and `p` on the board. Each refuses what the board refuses and asks you first; `board_merge` and `board_cancel` now point to `board_update` and `board_resume`

## [0.8.4] - 2026-12-14

- Fixed: pi 1.10 no longer warns on every command that agent-fab declares host-provided packages as dependencies. `@earendil-works/pi-tui` and `typebox` are now peer dependencies with the range `"*"`: in pi the extension uses pi's own copies, and `npm install -g agent-fab` and opencode still install them for the CLI and the opencode plugin (npm 7 and later install peer dependencies; with `--legacy-peer-deps` or yarn 1 install them yourself)

## [0.8.3] - 2026-12-14

- Added: the board tools `board_merge`, `board_discard` and `board_cancel` in pi and opencode: merge a finished run, discard it (or finish a delivered one) and cancel an active one, as `m`, `d` and `x` on the board, also while no board is open. Each asks you first and shows what happens (branch or version merged, ±lines, worktree and branch removed); a run whose base branch moved is not merged but sent to the board's update. The control protocol's run list carries the run's branch, base branch, worktree and last published version
- Added: the board tools `board_diff` and `board_log` in pi and opencode: a run's changes against its base branch (or only their size), and how it went (every stage with outcome, duration, model and route, time and cost, the last agent response and command output), as `D` and the run detail on the board. They only read and ask nothing
- Changed: `board_status` shows per run its changes, whether its base branch moved or is up to date, why it cannot be merged yet and whether its worktree is gone, and for one run its branch and worktree
- Docs: the pi extension updates with `pi update --extensions`; `pi update` alone skips extensions in current pi versions

## [0.8.2] - 2026-12-14

- Fixed: the package no longer ships build output of removed sources (`dist/bin/pi-fab.js` from before the rename): `npm run build` empties `dist/` first
- Internal: `npm run lint` checks the sources with Biome (floating promises, unused imports and variables, `let` without a type), also in CI; no formatter
- Internal: `npm run coverage` runs the tests with Node's coverage report for the sources (`src/`, `bin/`, `extension/`, `opencode-plugin/`), the processes the tests start included
- Internal: tests for the board actions a daemon's board sends over the socket (steer, stop, cancel, resume, update, deliver, merge, discard, diff) and for the watch view's rendering

## [0.8.1] - 2026-12-13

- Added: **imports** as in Fabro: `implement [import="implement-plan.dot"]` copies another workflow in when the workflow loads (nodes `implement.verify` …), with no boundary at run time. The placeholder passes the last step's outcome on to its edges; `model`, `reasoning_effort` and a few more on it are defaults for the imported nodes (see `docs/workflows.md`, Imports). So one file can again be a workflow of its own and a building block of others, without the run-time rules removed in 0.8.0
- Changed: a house node (`shape=house`) in a workflow now points to `import` in its error

## [0.8.0] - 2026-12-13

- Removed: **sub-workflows** (`shape=house` with `stack.child_workflow` or `stack.child_dot_source`, `inputs.NAME` on it, `manager.max_cycles`, `manager.stop_condition`). A workflow is one graph again; `agent-fab check` and the "New Run" dialog report a house node as an error. Only `forge-pr` used them, and keeping a child apart at run time (own inputs, goal gates, restarts, limits) was the most complex part of the engine
- Removed: the bundled workflow `forge-pr`. For a PR/MR at the end, run any workflow with `pull_request=true` or press `p` on the board, e.g. after `feature` or `implement-plan`. A repo set up with an earlier version still has `.board/workflows/forge-pr.dot` (or `.fabro`): delete it, the dialog shows it as invalid
- Changed: the delivery as PR/MR (`lib/deliver-pr.dot`) and the update (`lib/update.dot`) are still attached to every run by agent-fab itself, as before; `delivery=true` on the graph no longer means anything (copies with it keep working)
- Internal: the runner no longer tracks sub-workflows in the run's context; preparing a delivery and an update share one function

## [0.7.3] - 2026-12-13

- Fixed: `board_answer` asks you before it answers a question, in pi through its confirm dialog and in opencode through the permission prompt (action `agent-fab`), as starting and creating tickets already did. Before, the model could decide a gate such as "Accept plan?" on its own. `/board` in opencode is your own answer and asks nothing more

## [0.7.2] - 2026-12-13

- Changed: the simplify prompt of `implement-plan` names the subagent tool of either agent, so with opencode the three reviews run as parallel subagents too (`agent-fab init` keeps existing files: in a set-up repo, copy `examples/workflows/prompts/simplify.md` from the package to `.board/workflows/prompts/`)

## [0.7.1] - 2026-12-13

- Docs: the GitHub repository is now `mkrech/agent-fab` (the old links redirect)
- Fixed: `agent-fab --help` lines up again after the rename

## [0.7.0] - 2026-12-13

- Changed: **pi-fab is now agent-fab**, since it runs with pi and opencode. The npm package and the command are `agent-fab`; `pi-fab` stays as a second command name. Environment variables are `AGENT_FAB_*`; the `PI_FAB_*` names still work (agent-fab reads both and sets both for workflow scripts). The control sockets moved to `~/.agent-fab/boards`; stop a running pi-fab daemon (`pi-fab stop`) before updating. In pi: `pi install npm:agent-fab` (and `pi remove npm:pi-fab`)
- Added: an opencode plugin (`opencode-plugin/`, load it through `plugins` in opencode.json) with the board tools of the pi extension: `board_status`, `board_answer`, `board_start_ticket` and `board_create_ticket`. Starting a run and writing a ticket ask through opencode's permission prompt (action `agent-fab`); the plugin option `confirm: false` leaves that to opencode's permission rules
- Added: the opencode plugin's TUI part (`opencode-plugin/tui.tsx`): the boards' state in opencode's status line ("◆ app: 1 running · 1 waiting"), a toast for every new question, and `/board` (also in the command palette) to answer a waiting question through opencode's dialogs or see the boards
- Added: the package is an opencode plugin too: `"plugins": ["agent-fab"]` in opencode.json loads it from npm (see `docs/opencode.md`)
- Changed: `@earendil-works/pi-tui` and `typebox` are regular dependencies instead of peer dependencies, so they install with agent-fab under any package manager
- Internal: the board logic of the pi extension moved to `src/control/board-tools.ts` and `src/control/board-watch.ts`, shared with the opencode plugin
- Added: opencode as agent backend, through the Agent Client Protocol (`opencode acp`): `agent=opencode` on a graph or node, or `agent-fab --agent opencode` (`PI_FAB_AGENT`) for nodes without one, so agent-fab runs without pi too. Models as `provider/model`, reasoning effort as the model's variants, permission requests as questions on the board, cost and tokens on the card, threads resume after a restart. Prompt nodes keep their tools there, and steering cancels the turn and sends the note as the next prompt (see `docs/workflows.md`, opencode)
- Changed: a run file keeps the token to resume a thread session as `threads.<id>.resume` (agent-neutral; for pi still its session file). Run files with `sessionFile` from 0.6.1 and earlier resume as before
- Added: the `agent` attribute (graph or node) picks the agent backend of agent and prompt nodes; so far only `pi`, the default. An unknown agent is an error when the workflow loads, a thread whose nodes use different agents too. The model check asks each model's own backend, and a dialog of the agent is shown as "<agent> asks" (see `docs/workflows.md`, Agent per run or node)
- Internal: agent and prompt nodes run through an `AgentBackend` (pi for now, `src/exec/pi-backend.ts`), which also reads the `pi.*` node attributes and checks the models; the runner no longer knows pi

## [0.6.1] - 2026-12-11

- Docs: the README describes the daemon: runs keep going when the board closes, `pi-fab status` and `pi-fab stop`, pi without an open board, and what its control socket allows

## [0.6.0] - 2026-12-11

- Added: the runs of a repo live in a daemon. `pi-fab` starts it on demand and connects; `q` or closing the terminal only closes the board, and the runs keep going. `Q` on the board or `pi-fab stop` stops it (active runs are saved as interrupted), `pi-fab status` shows it, `pi-fab serve` runs it in the foreground. It logs to `.board/daemon.log` and stops after 10 idle minutes (`PI_FAB_IDLE_MINUTES`). `--no-daemon` (or `PI_FAB_DAEMON=0`) keeps the runs in the board's process as before
- Added: the pi extension starts the daemon of the repo pi runs in (a repo with `.board/`) when `board_status`, `/board`, `board_start_ticket` or `board_create_ticket` need it; `PI_FAB_AUTOSTART=0` turns that off
- Changed: control protocol 2; a second `pi-fab` on the same repo opens a second board instead of being refused
- Docs: the condition language in `docs/workflows.md`, with how backslashes in quoted values are read
- Upgrading: quit boards of 0.5 first (they hold the repo's lock), and update the pi extension too (`pi update`): older ones talk to the daemon but cannot start it

## [0.5.8] - 2026-12-11

- Fixed: a stray `{` followed by an unmatched `"` in an agent's answer or a command's output (a compiler error, say) hid the routing directive after it, so a command node with `output_schema="routing"` failed with "no routing directive"
- Focused unit tests for the DOT parser, conditions, routing and validation

## [0.5.7] - 2026-12-11

- Fixed: a run cancelled right after a command started kept that command running until the SIGKILL 5 seconds later; the cancel now reaches it at once
- CI on GitHub Actions: typecheck, tests and build on Node 22.18 and 24 for every push and pull request
- `CONTRIBUTING.md`, templates for issues and pull requests, and this changelog in the npm package

## [0.5.6] - 2026-12-11

- Fixed: the workflow picture and the links into `docs/` were broken on pi.dev and npm; the README now uses absolute GitHub URLs
- Fixed: the SVG pictures have a fixed size instead of shrinking to a small default
- The implement-plan workflow picture is drawn on a dark background

## [0.5.5] - 2026-12-11

- Shorter README with a demo recording (pi-fab and pi side by side in Herdr) and a workflow picture; the details moved into `docs/`
- Preview image and video for the pi.dev package gallery
- "From spec to code" names `N` (new run) instead of `n`

## [0.5.4] - 2026-12-11

- `pi-fab --demo` starts from a backlog: done, ready, blocked and waiting tickets, three of them started the way `s` does; `m` on a ticket run resolves its ticket

## [0.5.3] - 2026-12-11

- The backlog shows the last 20 done tickets instead of five

## [0.5.2] - 2026-12-11

- A `── done ──` line separates done tickets from open ones in the backlog

## [0.5.1] - 2026-12-11

- Done tickets get flat cards (number, status, title)

## [0.5.0] - 2026-12-11

- Done tickets stay in the backlog, below the open ones, most recently done first; `t` shows all of them
- `s` refuses done tickets
- A run delivered as a pull/merge request is recognised as delivered once its ticket is resolved in the main checkout, on any forge; `d` finishes it and removes worktree and local branch

## [0.4.1] - 2026-12-09

- README starts with `pi-fab init` and creating tickets from pi

## [0.4.0] - 2026-12-09

- Workflows use the `.dot` extension; `.fabro` files are still read

## [0.3.0] - 2026-12-09

- pi can add tickets to the backlog with the tool `board_create_ticket`, like `n` on the board

## [0.2.2] - 2026-12-09

- Packaging only

## [0.2.1] - 2026-12-09

- Workflows are described as Graphviz DOT graphs that follow Fabro's conventions

## [0.2.0] - 2026-12-09

- `pi-fab init` guides through the setup step by step: git repo, project skeleton, workflows, `check.sh`, commit
- Fabro is credited once; pi-fab is described on its own

## [0.1.2] - 2026-12-09

- Packaging only

## [0.1.1] - 2026-12-09

- Packaging only

## [0.1.0] - 2026-12-09

- First release on npm: the board with backlog, runs in worktrees, human gates, merge and PR/MR delivery, the pi extension, and the example workflows
