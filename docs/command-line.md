# Command line

The board from the shell, for scripts, cron and agents without a plugin. The commands talk to the repo's daemon and start it when none runs (see [Runs in the background](board.md#runs-in-the-background)); what they start shows on the board as any other run. `status` and `watch` start none: they show what runs.

| Command | Effect |
|---|---|
| `agent-fab tickets [feature]` | the open tickets, with their state and workflow |
| `agent-fab start <ticket>` | start the run of a ticket (`calc/03`, `03` or its path), like `s` on the board |
| `agent-fab auto <feature>` | start the [autopilot](autopilot.md) over the ready tickets of a feature, like `A` |
| `agent-fab status [repo]` | the repo's daemon, its runs and the autopilot |
| `agent-fab log <run>` | a run's stages, the last agent response and the last command output |
| `agent-fab diff <run>` | a run's changes against its base branch, as a patch; whose they are and their size go to stderr |
| `agent-fab watch [repo]` | the runs now and after every change, until `^C`; also from before the daemon starts until after it stopped |

| Option | For | Effect |
|---|---|---|
| `--wait` | `start`, `auto` | return only when the run or the pass has ended, and say how by the exit code. `^C` ends the waiting, not the run |
| `--only 03,05` | `auto` | only these tickets |
| `--max 5`, `--hours 6` | `auto` | end after 5 tickets (default 10), start none after 6 hours (default 8) |
| `--dry-run` | `auto` | show what it would run and what not, start nothing |
| `--stages 5` | `log` | only the last 5 stages (default 30; with `--json` always all) |
| `--stat` | `diff` | only the size of the changes |
| `--all` | `status`, `watch` | every board on this machine, not only the repo's |
| `--json` | all | the result as JSON on stdout; progress and notes go to stderr. `watch` writes one line per change |
| `--repo <dir>` | all | the git repo, when it is not the current directory |

| Exit code | Meaning |
|---|---|
| 0 | done; with `--wait`: the run succeeded, the pass finished. Also when `auto` finds no ticket to run, unless you named them with `--only` |
| 1 | it could not start; `status`: no board runs; with `--wait`: the run failed or was cancelled, the pass halted or was stopped, or a ticket named with `--only` did not run |
| 2 | wrong arguments |
| 3 | with `--wait`: a run waits for an answer. Give it on the board |

The commands do not ask before they start: you typed them. They merge nothing into your branch; do that on the board (`m`) after you have read the result. The agent of a run cannot use them, except `status`.

```bash
agent-fab auto calc --only 03,05 --wait && echo "ready to merge"
agent-fab tickets --json | jq -r '.[] | select(.startBlocker == null) | .id'
agent-fab diff a3d7d8 | git apply --check
```

## JSON of the boards

`status --json` and `watch --json` give the boards in the same form, so a program can show them without knowing agent-fab's socket:

```json
{ "format": 1, "boards": [{ "name": "app", "info": { "repo": "/Users/me/code/app", "version": "…" }, "runs": [], "autopilot": [] }] }
```

- **`format`** counts up when a field goes or changes its meaning. New fields come without that, so ignore the ones you do not know
- **`boards`** is empty when none runs. `name` tells repos with the same name apart
- **`runs`** are the board's runs, with `status`, `node` and, while one waits, its `question`
- **`autopilot`** only comes with `status`
- **Every line of `watch` has all of it**, not what changed: keep the last one. A change can be as small as a run's tokens, at most four lines a second per board

## At a fixed time

agent-fab has no scheduler of its own; cron, launchd or a systemd timer start the command. The autopilot over `calc` every night at 22:00, as a line of `crontab -e`:

```
PATH=/opt/homebrew/bin:/Users/me/.opencode/bin:/usr/bin:/bin
0 22 * * * agent-fab auto calc --repo /Users/me/code/app --hours 8 >> /Users/me/agent-fab.log 2>&1
```

- **`PATH`:** cron and launchd start with a short one. Name the folders of `node`, of `agent-fab`, of the agent (`which node agent-fab opencode pi`) and of what your `check.sh` calls. Otherwise the daemon finds no agent and says "Model not reachable". A daemon that runs already keeps the environment it was started with
- **systemd:** use `--wait`. When the command of a service ends, systemd stops what it started, the daemon and its runs included
- **Take over in the morning:** a pass whose branch is not merged or discarded yet keeps the next one from starting; the log says so
- **Sleep:** a Mac that sleeps runs nothing. cron leaves out what it missed, launchd (`StartCalendarInterval`) does it once after waking up
