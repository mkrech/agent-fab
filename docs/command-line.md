# Command line

The board from the shell, for scripts, cron and agents without a plugin. The commands talk to the repo's daemon and start it when none runs (see [Runs in the background](board.md#runs-in-the-background)); what they start shows on the board as any other run. `status` and `watch` start none: they show what runs.

| Command | Effect |
|---|---|
| `agent-fab --version`, `-v` | the version agent-fab is, e.g. `0.19.1 (af1455b)` with `+` after the commit when tracked files had changes; a release or a build without git shows only the number. Needs no repo and starts no daemon |
| `agent-fab tickets [feature]` | the open tickets, with their state and workflow |
| `agent-fab start <ticket>` | start the run of a ticket (`calc/03`, `03` or its path), like `s` on the board |
| `agent-fab auto <feature>` | start the [autopilot](autopilot.md) over the ready tickets of a feature, like `A` |
| `agent-fab status [repo]` | the repo's daemon, its version and runs and the autopilot (`--json` has the version number and commit in fields of their own); works with a daemon of any version or commit |
| `agent-fab log <run>` | a run's stages, the last agent response and the last command output |
| `agent-fab diff <run>` | a run's changes against its base branch, as a patch for `git apply` (binary files included); whose they are and their size go to stderr |
| `agent-fab shell <run>` | a shell in the run's box, in the folder of the run; see [Looking into a box](sandbox.md#looking-into-a-box) |
| `agent-fab files <run> [folder]` | the run's current files into a new folder on the host; see [Looking into a box](sandbox.md#looking-into-a-box) |
| `agent-fab watch [repo]` | the runs now and after every change, a line for each with its question, until `^C`; also from before the daemon starts until after it stopped |

What acts on a run, a pass or the backlog asks first:

| Command | Effect |
|---|---|
| `agent-fab merge <run>` | merge a finished run into its base branch, like `m`. When the base moved, it says so and merges nothing |
| `agent-fab update <run>` | bring a finished run up to date with its base, like `u` |
| `agent-fab deliver <run>` | push it and open a pull or merge request, like `p`; only for a finished run without a box: sandboxed runs cannot be delivered (`p` and `pull_request=true` are refused), so merge locally or use `"sandbox": "none"` |
| `agent-fab discard <run>` | delete its worktree or box and its branch, like `d`; with `--delivered`, finish a run whose request was merged |
| `agent-fab cancel <run>`, `agent-fab resume <run>` | stop an active run, continue an interrupted, cancelled or model-error run where it stopped, like `x` and `r` |
| `agent-fab return <run> "<notes>"` | send a finished run back with notes on what should be better, like `R`: commits changes made in the worktree or box by hand first, keeps both the files and the session, and runs checks and reviews again from the first agent stage (or `return_to`). Notes may span several lines and must not be empty |
| `agent-fab answer <run> <option>` | answer its question with the key or text of an option. `--text` adds a note, or is the answer where free text is asked for |
| `agent-fab steer <run> "<message>"` | tell its agent something now, with `--follow-up` after its current turn; kept with the stage that got it and given to later stages in their context |
| `agent-fab new "<title>"` | write a ticket and commit it, like `n`: `--feature`, `--what`, `--criterion` (once for each), `--blocked-by 02,03`, `--workflow` |
| `agent-fab auto-stop`, `auto-resume`, `auto-merge`, `auto-deliver`, `auto-discard` `[pass]` | act on an [autopilot](autopilot.md) pass; without its id, the only one it applies to |

| Option | For | Effect |
|---|---|---|
| `--wait` | `start`, `auto` | return only when the run or the pass has ended, and say how by the exit code. `^C` ends the waiting, not the run |
| `--only 03,05` | `auto` | only these tickets |
| `--max 5`, `--hours 6` | `auto` | end after 5 tickets (default 10), start none after 6 hours (default 8) |
| `--dry-run` | `auto` | show what it would run and what not, start nothing |
| `--stages 5` | `log` | only the last 5 stages (default 30; with `--json` always all) |
| `--stat` | `diff` | only the size of the changes |
| `--all` | `status`, `watch` | every board on this machine, not only the repo's |
| `--yes`, `-y` | what asks | do it without asking |
| `--dry-run` | what asks | show the question, do nothing |
| `--question <id>` | `answer` | only if this is still the open question (its `id` in `status --json`) |
| `--json` | all | the result as JSON on stdout; progress and notes go to stderr. `watch` writes one line per change |
| `--repo <dir>` | all | the git repo, when it is not the current directory |

| Exit code | Meaning |
|---|---|
| 0 | done; with `--wait`: the run succeeded, the pass finished. Also when `auto` finds no ticket to run, unless you named them with `--only` |
| 1 | it could not start, or you said no; `status`: no board runs; with `--wait`: the run failed or was cancelled, the pass halted or was stopped, or a ticket named with `--only` did not run |
| 2 | wrong arguments; or it has to ask, there is no terminal, and `--yes` is missing |
| 3 | with `--wait`: a run waits for an answer. Give it on the board |

`start` and `auto` do not ask: you typed them, and cron has nobody to ask. They merge nothing into your branch; do that after you have read the result, on the board (`m`) or with `merge`. The agent of a run cannot use them, except `status`.

```bash
agent-fab auto calc --only 03,05 --wait && echo "ready to merge"
agent-fab tickets --json | jq -r '.[] | select(.startBlocker == null) | .id'
agent-fab diff a3d7d8 | git apply --check
agent-fab merge a3d7d8
```

## Asking

In a terminal, a command that acts shows what it is about to do and waits for a `y`. Without one (a script, cron, an agent's shell) it does nothing and ends with 2, unless it has `--yes`.

`--yes` keeps a script from doing something by accident. It is no protection from an agent with a shell, which can write `--yes` itself: whoever lets an agent run commands on their own should keep `agent-fab` out of that, with a rule in the agent.

A program that asks the person itself runs the command twice: with `--dry-run --json` for the question, then with `--yes`.

```json
{ "format": 1, "done": false, "question": { "title": "Merge run?", "message": "…" } }
```

- **`done`**: whether it was carried out
- **`question`**: what the person is asked. Missing when there was nothing to ask, e.g. a merge whose base moved; `result` then says why
- **`result`**: what was done, in a sentence. `new` also gives the `ticket`

## JSON of the boards

`status --json` and `watch --json` give the boards in the same form, so a program can show them without knowing agent-fab's socket:

```json
{ "format": 1, "boards": [{ "name": "app", "info": { "repo": "/Users/me/code/app", "version": "0.19.1", "commit": "af1455b" }, "runs": [], "autopilot": [] }] }
```

- **`format`** counts up when a field goes or changes its meaning. New fields come without that, so ignore the ones you do not know
- **`boards`** is empty when none runs. `name` tells repos with the same name apart
- **`info.version`** is the version number, **`info.commit`** the commit the daemon was built from (with `+` when tracked files had changes); a release or a build without git has no `commit`. From the sources the commit is the checked-out one. `info.sources` marks a daemon running from the sources

A command that needs the daemon refuses one of another version, or another commit of the same version when both are built packages, with a message naming both (`agent-fab stop`, then `agent-fab`). Without a commit, or when either side runs from the sources, only the numbers count. `stop` and `status` work with a daemon of any version or commit.
- **`runs`** are the board's runs, with `status`, `node`, the latest `model` (when an agent reported one or the workflow named one) and, while one waits, its `question`
- **`autopilot`** only comes with `status`
- **`watch`** ends when nobody reads its output any more, at the next change. With `--until-eof` it also ends with its stdin, so it does not outlive the program that started it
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

## For plugins

`agent-fab tool <name>` runs one of the [board tools](control-from-pi.md) (`board_status`, `board_merge`, …), which is how the plugins for pi and opencode reach agent-fab. It takes JSON on stdin and gives one JSON object on stdout:

```bash
echo '{"params":{"run":"a3d7d8"},"canAsk":true}' | agent-fab tool board_merge
```

- **stdin:** `params` of the tool; `cwd`, where the agent runs (the daemon of that repo is started when needed); `canAsk`, whether somebody can be asked; `agreed`, see below
- **stdout:** `format` (1), and one of `result` (the text for the model), `error` (exit code 1) or `question`; `notes` are for the person, such as that the daemon was started
- **What changes something takes two calls.** The first gives a `question` (`title`, `message`, sometimes `about`) and does nothing. The plugin asks the person, and after a yes calls again with the whole `question` as `agreed`, `about` included: it tells which question it was where the text can change meanwhile. If it is another question by then, that one comes back instead. `declined` is what to tell the model after a no

Two parameters are for the plugins' own dialogs and not among those the model sees: `compact` of `board_status` (a line per run, for `/board`) and `question` of `board_answer` (the id of the question that was answered; a newer one is refused).

For scripts the commands above are the better choice: their output is made to be read on.
