# Control from pi

The runs of a repo can be read and answered from any pi session on the same machine, for example with the board in an upper pane and pi below it. pi talks to the repo's daemon (through the `agent-fab` command that comes with the extension), so this works while no board is open too (see [Runs in the background](board.md#runs-in-the-background)). When pi runs in a repo set up for agent-fab (it has `.board/`) whose daemon is not running, `board_status`, `/board`, `board_start_ticket`, `board_create_ticket` and `board_auto_start` start it first and say so; like opening the board, that checks the workflows' models once. `AGENT_FAB_AUTOSTART=0` turns this off. Other repos' daemons are not started from pi: open their board once, or run `agent-fab serve`. The package includes a pi extension for this:

```bash
pi install npm:agent-fab        # once, user-wide (from a checkout: pi install ./agent-fab; to try it: pi -e ./agent-fab/extension/agent-fab.ts)
pi update --extensions          # later, after a new agent-fab release (pi update alone skips extensions)
```

| In pi | Effect |
|---|---|
| footer | `◆ <repo>: 2 running · 1 waiting` for the running boards |
| notification | every new question: `agent-fab <repo> #<run> waits: Accept plan? (<title>)` |
| `/board [repo]` | one line per run of the running boards, waiting runs first with their question, then the [backlog](backlog.md) (● = startable) |
| tool `board_status` | the same for the model, with the backlog; per run its model, changes (files, ±lines), whether its base branch moved, why it cannot be merged yet and whether its worktree or box is gone; with `run` also its branch and its worktree or box (for a box its files are reached with `agent-fab shell`/`agent-fab files`) and the full context of a question (e.g. the plan), with `ticket` one ticket in full |
| tool `board_answer` | answer a run's open question: `choice` (shortcut or option text) and/or `text` (free text, or a note along with the choice); pi asks you to confirm first |
| tool `board_start_ticket` | start a run for a ready ticket (`calc/03`, `03` or its path), like `s` on the board; pi asks you to confirm first |
| tool `board_create_ticket` | add a ticket to the backlog, like `n` on the board: title, what to build, acceptance criteria, blockers (numbers), feature; agent-fab writes the format, takes the next number and commits only that file; pi asks you to confirm first |
| tool `board_merge` | merge a finished run into its base branch, like `m` on the board; the confirmation names what is merged (the branch with its ±lines, or the last published version), the worktree or box and branch that are removed. A run whose base branch moved is not merged: update it first (`board_update`) |
| tool `board_discard` | discard a finished run, like `d`: worktree or box and branch are deleted, nothing is merged; with `as=delivered` it finishes a run delivered as a pull/merge request that was merged; pi asks you to confirm first |
| tool `board_cancel` | cancel a running or waiting run, like `x`; the worktree or box is kept, resume the run later with `board_resume`; pi asks you to confirm first |
| tool `board_update` | bring a finished run up to date with its base branch, like `u`: the base is merged into the run's branch (an agent resolves conflicts), checks and review run again; pi asks you to confirm first |
| tool `board_resume` | resume an interrupted, cancelled or model-error run where it stopped, like `r`; pi asks you to confirm first |
| tool `board_return` | send a finished run back with notes on what should be better, like `R`: the notes become a stage of their own, changes made in the worktree or box by hand are committed first, its agent continues the session at the first agent stage (or `return_to`), and checks and reviews run again; pi asks you to confirm first |
| tool `board_steer` | send the agent of a running run a message, like the watch view: `mode=steer` (default) right away, `followUp` after its current turn; pi asks you to confirm first. The message is kept with the stage that got it and reaches later stages |
| tool `board_deliver` | deliver a finished run without a box as a pull/merge request, like `p`: push, open the request, wait for CI (an agent fixes a red one); sandboxed runs cannot be delivered (`p` and `pull_request=true` are refused: merge locally or use `"sandbox": "none"`); pi asks you to confirm first |
| tools `board_auto_start`, `board_auto_stop`, `board_auto_resume`, `board_auto_merge`, `board_auto_deliver`, `board_auto_discard` | the [autopilot](autopilot.md): work through a feature's tickets one after another on a collection branch, then merge it, deliver it as a PR/MR or drop it; pi asks you to confirm first |
| tool `board_diff` | a run's changes against its base branch, like `D` on the board (cut after 20k characters); `stat=true` gives only files and ±lines |
| tool `board_log` | how a run went, like its detail view on the board: every stage with outcome, duration, model and route, time, cost and versions, the last agent response and the last command output; `stages=N` shows only the last N stages |

Boards are named after their repo; repos with the same name get as many parent directories as it takes (`work/app`, `private/app`), demo boards are `demo`, `demo 2`, … The tools' `board` parameter takes that name, the repo name or the path. A run id that exists on two boards is not answered until you name the board.

So you can write in the chat "answer the run of ticket 02: print to stderr", "start the next free ticket" or "merge the calc run". The model only answers gates, starts tickets and merges, discards or cancels runs you asked for, and none of it happens before you confirm it in pi. If what you were asked about changed while you read it (the run waits with a newer question, more tickets belong to the pass), pi asks again with the new text. Merging, discarding and cancelling go through the repo's daemon; the demo board is simulated and has none, so do those on the board itself. The answer reaches the board at once, the same as `a` on the board.

The model may also call [`agent-fab` in the shell](command-line.md). What only looks runs as any other command; before one that would act without a question (`start`, `auto`, `stop`, or anything with `--yes`) pi asks you, and where nobody can be asked (`pi -p`) it is blocked. This looks at the text of the command, so a script that calls `agent-fab` is not noticed: it keeps the model on the way that asks, it is no lock. What you type yourself after `!` is not asked about.

Each board serves its runs on a Unix socket in `~/.agent-fab/boards/` (directory `0700`, socket `0600`; another directory with `AGENT_FAB_SOCKET_DIR`). The socket exists while the board runs; a socket left behind by a crash is removed by the next board or client. The pi sessions agent-fab starts for its runs do not load the extension's tools.
