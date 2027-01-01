# The board

The list and its keys, updating runs with their base branch, resuming after a restart, and the status for the terminal.

## The list

The board shows one block per feature, with a line per ticket, and the ticket's run on the same line:

```
     START  NO  TICKET                              STATUS                       ELAPSED RUN
 ▾ aoc2015  13 open · 12 done                ⟳ autopilot 1e2423 · 0 of 11 merged · 7h 31m left
   ⟳  20:51  01  Not Quite Lisp                      ⟳ implement                   3m 04s #8d73ff
   ›         02  I Was Told There Would Be No Math   next
   ·         03  Perfectly Spherical Houses          planned
 ▶ ○         14  Reindeer Olympics                   ready
   ✓              12 done · ⌀ 4m 10s · 5.1M tok                                        t show
 ▾ runs without ticket  1
   ?  20:12      Migrate to React Router v7          ? Accept plan?                    6s #5c6862
 ────────────────────────────────────────────────────────────────────────────────────────────────
  14 Reindeer Olympics · after 13 · criteria 0/3 · ready-for-agent · .scratch/aoc2015/issues/14-…
  20:58  #8d73ff 01: Not Quite Lisp → checks
```

- **The columns:** START is when the ticket's run started (from 90 columns), NO and TICKET the ticket, STATUS what it is doing or why it stopped, ELAPSED and RUN how long its run worked, without the time it lay interrupted or cancelled, and its id (from 80 columns). TOKENS is what the run used (from 100 columns) and COST what that cost (from 110 columns, and only if some line has a cost; `?` is a run without prices). The tokens are the agent's own count: opencode counts those read from its cache, too, and reports them when a stage ends, so a running line has none at first.
- **Title:** on a terminal of at least 72 × 24, "AGENT-FAB" stands on top in block letters, with the run counts and cost beside it and the repo and the search below; on a smaller one the header is two lines (`◆ agent-fab`, the repo, the counts; the search). Both layouts show the version beside the repo: `0.19.1 (af1455b)`, with `+` after the commit when tracked files had changes; a release (the commit tagged `v0.19.1`, clean) or a build without git shows only the number. On a narrow screen the version gives way before the repo, the run counts and the model check. When the repo's `.board/config.json` chooses a sandbox other than `none`, the header names it (`sandbox openshell`); see [Sandbox](sandbox.md#configuration).
- **A feature's head line** shows its open pass: how many tickets it merged, their mean time (`⌀ 6m 12s`), the tokens and cost of its ended tickets (`1.7M tok · $1.23`, if the line has room) and how long it may still start tickets (`7h 31m left`; `time up` while its last ticket finishes).
- **Zebra lines:** every other ticket or run line has a slightly lighter background, counted afresh below each feature, and the selected line a lighter one still. That suits dark terminal themes. On a light one, turn it off with `"zebra": false` in `.board/config.json` (for example `{ "agent": "opencode", "zebra": false }`); the board reads it when it opens.
- **Below the lines** one line tells what the selected line holds beyond its columns: a ticket's full title, the tickets it comes after, its criteria and path; a run's stage, version and time left, branch, changed lines, agent and model, and tokens, or its question or error; a pass's branch, start, the time it ends (`until 04:22`) and chosen tickets. The line below it tells what happened last: a run starting a stage, asking or ending, a pass starting or ending. A message stands there for a while, so the keys stay in sight.
- **A feature's head line** counts its open and done tickets and shows its open [autopilot](autopilot.md) pass. Features with nothing open come last and are folded (`▸`). `space` on it folds or unfolds the feature.
- **A ticket's line** has a mark, its number and title, and what it is doing or why it stopped.
  - With a run: `⟳` running (with its stage), `?` waiting for you, `●` ready to merge, `✗` failed, `■` cancelled, `⚠` interrupted.
  - Without: `○` ready, `⊘` waiting for another ticket, `◌` not ready-for-agent, `◆` merged in the open pass but not taken over yet (with when its run started, how long it took, what it used and its id), `›` and `·` what a running pass takes next.
  - The open pass's merged tickets come first, in the order it merged them, then the others by number.
- **Done tickets** are one line per feature, `✓ n done`, with their mean time and the tokens and cost they used together (`✓ 36 done · ⌀ 4m 10s · 21.4M tok`). `t` (or `⏎` on that line) lists them below it, each with the start, time, tokens, cost and id of its run. They come from the run's file in `.board/runs`; a ticket without one, for example done by hand, has none and does not count in the sums.
- **Looking back:** `⏎` on a merged (`◆`) or done (`✓`) ticket shows the path its run took, with the agent's answers, from the run's file in `.board/runs`: the run a pass merged, else the last one that was merged or delivered (those of a discarded pass do not count). There `i` shows the ticket, `w` its saved log (read-only, with the same look and scroll keys as a live log but without the field for messages), `D` what the run changed (from its merge commit, so not for one delivered as a pull request), and `esc` goes back. `w` on the ticket's own line does the same, also for a done ticket; without a saved log the board says so instead of showing an empty view. Its log file in `.board/runs/<id>.log.jsonl` stays for a merged or delivered run (with one entry per line, and it can contain command output); a discarded run's log is removed. A ticket without such a file on this machine shows its text, as before.
- **Runs without a ticket**, which earlier versions could start, are in a block of their own at the end.

**Checking tickets for the autopilot.** `space` on a ticket's line checks it (`☑`); once one is checked, the others its feature could run show a box (`☐`), and the head line counts them (`· 3 checked`). `s` (or `A`) then shows the plan of a pass over just the checked tickets, by number, with their count as the limit; `esc` clears the checks. Only a ticket a pass could run can be checked: ready-for-agent, committed, without a run of its own, not merged in an open pass and not taken by a running one; `space` on another one says why. A checked ticket that waits for one that is neither done nor checked says so, as the pass would skip it. The checks are in one feature, as a pass goes over one, and they last while the board is open.

```
 ▾ aoc2015   25 open · 0 done · 3 checked
   ☑ 13  Knights of the Dinner Table      ready
   ☐ 14  Reindeer Olympics                ready
 ▶ ☑ 15  Science for Hungry People        ready
   ☑ 16  Aunt Sue                         ready
   ◌ 17  No Such Thing as Too Much        needs-triage
 ──────────────────────────────────────────────────────────────────────
  space uncheck  s autopilot over 3 checked  esc clear checks
```

Keys act on the selected line, and the footer names what they act on: `d discard #0da007` on a ticket's line drops its run, `d discard pass and #0da007` on the feature's line drops the pass together with that run, after a confirmation that names both. `tab` goes to the next line that waits for you: a run that asks or finished, or a pass that ended.

Up to 0.14 `v` showed a kanban board instead. The list replaced it: parallel runs within a feature usually conflict once the first is merged (see [Updating a run](#updating-a-run)), so most work goes through a feature line by line.

## Controls

| Key | Effect |
|---|---|
| `↑↓` (or `jk`), `PgUp`/`PgDn` | select a line |
| `tab` | the next line that waits for you |
| `space` | check a ticket for the autopilot; on a feature's head line: fold or unfold it |
| `i` | the ticket: on its line (`⏎` shows its run, if it has or had one), and in the details of its run |
| `n` | new ticket in the [backlog](backlog.md): title, what to build, criteria (separated by `;`), blocked by, feature; `⏎` creates and commits it, `ctrl+s` also starts it |
| `s` on a ticket | start a run for it (see [Backlog](backlog.md)); on a feature's head line: the autopilot over that feature; with tickets checked: the autopilot over those |
| `⏎` | on a running run: its live log (as `w`); on one that waits or ended its details: execution path, stage outputs, gate answers (✎ = with note); on a merged or done ticket: those of the run that did it; on another ticket without a run: the ticket; on a feature's head line: its pass's overview, or fold it |
| `o` | the details of any run, also of a running one |
| `v` | list and details side by side, from 110 columns on. For a run, also of a merged or done ticket: the path it took so far with its loops, and below it the live log, the open question, or the error or output it ended with. For another ticket its text, for a feature the autopilot's pass or plan; `v` again for the list alone |
| `*` | check every ticket of the feature that a pass could run (also more than its limit of 10), or none of them |
| `w` / `s` | watch: live stream from the agent; it follows the end until you scroll up, `End` follows again. Input is sent with `⏎` as steer, toggled with `tab` as follow-up; the message is kept with the stage that got it and reaches later stages (see [Messages to a running agent](#messages-to-a-running-agent)). On a merged (`◆`) or done (`✓`) ticket and in the view of its run, `w` shows the saved log of that finished run, read-only with the same look and scroll keys but without the field for messages; a ticket without a saved log says so |
| `a` | answer an open question (human gate or dialog of a pi extension), optionally with a note via `tab` |
| `D` | diff of the run against the base, in colours, side by side from 120 columns on: `v` switches to unified and back, `n`/`p` go to the next and previous file. |
| `S` | a shell in the run's box, like `agent-fab shell <run>`: in the folder of the run, also while its agent works and after the run ended; changes count as made by hand. Only for a run in a box; see [Looking into a box](sandbox.md#looking-into-a-box) |
| `m` | merge a successfully finished run into its base branch (`--no-ff`), remove worktree or box and branch; if the base branch moved since the run started, it offers `u` first; on conflicts, or if the run creates a file that is unversioned in the repo (e.g. an old `.board/check.sh`), nothing is changed. A base that is not checked out in the repo (you switched branches meanwhile) gets the same merge commit without a checkout; one checked out in another worktree is merged there by hand |
| `u` | update a finished run with its base branch: merge the base in, an agent resolves conflicts, checks and review run again, see [Updating a run](#updating-a-run) |
| `p` | deliver a successfully finished run without a box as a pull/merge request instead of `m`: push, open the request, wait for CI ⇄ fix CI; also tries a failed delivery again. Sandboxed runs cannot be delivered: `p` and `pull_request=true` are refused, so merge locally with `m` or use `"sandbox": "none"`. See [Pull requests](pull-requests.md) |
| `d` | discard a finished run (deletes worktree or box and branch); on a delivered run whose ticket is resolved: finish it (`✓ delivered`, see [Pull requests](pull-requests.md)) |
| `t` | show each feature's done tickets, or fold them again |
| `x` | cancel a running run (worktree or box is kept) |
| `/` | filter tickets and runs |
| `r` | resume an interrupted or cancelled run at the current node, or a run that failed on a model error at the failed stage |
| `R` | return a run that succeeded or failed with notes on what should be better: opens a dialog for the notes (several lines; `ctrl+s` sends, empty notes are refused), commits changes made in the worktree or box by hand first, and continues at the first agent stage (or the one `return_to` names) in the same worktree or box and agent session. The notes become a stage of their own; checks and reviews run again, and the run waits for the merge as before. Runs with versions keep them and get a fresh time budget as long as their first one. Not for active runs, runs delivered as a PR/MR, or runs whose worktree or box is gone (the message says why and what to do instead) |
| `f` | finish: stop after the running version (soft stop; `x` cancels immediately) |
| `b` | change the time budget, absolute (`45m`) or relative (`+15m`) |
| `A` | the [autopilot](autopilot.md): with no open pass, start one over the selected feature (or the only feature with ready tickets) after showing its plan; otherwise its overview, where `x` stops a pass, `r` resumes it, `m` merges its collection branch, `p` delivers it as a PR/MR, `d` discards it (with its run, if that is still there), `⏎` shows its current run and `s` starts a new one. The same keys work on the feature's head line |
| `c` | check the workflows' models again (after renewing a login; the board checks them once when it starts) |
| `q` | close the board; the runs keep going in the repo's daemon (see [Runs in the background](#runs-in-the-background)) |
| `Q` | stop the daemon; active runs are cancelled after confirmation and shown as "interrupted" on the next start |

With tickets checked, the line above the keys shows what the autopilot would run, in which order, and what not and why.

**Mouse:** a click selects a line of the list and a second one opens it; the wheel moves the selection and scrolls the log and the diff. Text marked with the mouse is copied to the clipboard, if the terminal allows that (OSC 52); most terminals also select text themselves with shift (iTerm2: ⌥) held. `AGENT_FAB_MOUSE=0` leaves the mouse to the terminal.

In the answer dialog, details, diff and ticket view: `⇧↑↓` and `ctrl+u/d` scroll half a page (`ctrl+u/d` not while typing a note), `PgUp`/`PgDn` a page; diff and ticket view also `space`/`b` and `g`/`G` (top/bottom). Agent responses (plans, reviews) show as Markdown; command output stays plain text.

**Live log:** a run keeps the newest 2 MB of its live log in memory; when a command's entry grows past about 16 KB its output continues in a new entry at a line break, and the oldest entries go first. The log looks the same on the board: no extra stage headings, blank lines or broken lines, and the agent's text stays whole so its Markdown renders. The output later stages and `agent-fab log` get (`command.output`) is unchanged.

The log is also written to `.board/runs/<id>.log.jsonl`, one entry per line, in batches while the run works (a crash loses at most the last 2 seconds). After a restart the log view shows the saved log, and a resumed run continues it; a cut-off last line does not keep the rest from being read. The file stays below about 10 MB, dropping its oldest part when it is full. A merged or delivered run keeps its log file, a discarded one has it deleted. When the daemon starts, it deletes the logs of merged and delivered runs that ended more than 30 days ago, and log files that belong to no run file; the run files stay, and logs of runs still on the board are never deleted, however old they are. The daemon log names a failed log write once, and the run goes on.

If a command node fails and its output contains a line `FAIL: …`, `ERROR: …` or `Fehler: …`, the run's line shows it instead of just `exit 1`.

When the board starts, it sends one tiny prompt to each model its workflows use (repo and bundled ones, each model once, in the background), so an expired login, a quota or an unknown model ID shows in the header (`✗ kiro/…: 403 Forbidden  c check again`). While a model failed, a new run checks again first and is refused if it still fails, before a worktree or box is created; `c` checks again by hand, e.g. after renewing a login. Runs themselves start without a check. If a model call fails during a run (e.g. `403 Forbidden` from the provider), the stage fails after its retries and the run stops with the provider's error, instead of the empty answer counting as done and the checks failing until a visit limit. The run is saved as failed with its state recording that a model error caused it; its line, details and error say it can be resumed with `r`. A model error inside a delivery or update is retried with `p` or `u` as before.

## Looking into a box

A run in a box has no worktree on the host: `S` on its line or in its details and `agent-fab files <run>` get at its files, see [Sandbox › Looking into a box](sandbox.md#looking-into-a-box).

## Updating a run

Runs started from the same base branch may change the same files, e.g. tickets 02, 03 and 04 that all extend the table ticket 01 created. Once one of them is merged, the others are behind the base, and merging them could conflict or break what landed. The board checks every finished run against the base after each merge (git merge-tree, nothing is touched):

| Status | Meaning |
|---|---|
| `⚠ main moved (+2): update first` | the base has new commits; merging would work, but the run's checks and review did not see them |
| `⚠ conflicts with main: calc/cli.py` | merging now would conflict in these files |

`u` (or `m` on such a run, which asks first) runs `lib/update.dot` in the run's worktree or box: merge the base in (a merge, not a rebase, so checkpoints and version tags stay), on conflicts an agent resolves them keeping both sides' behaviour (it reads the run's task and the commits that landed), a script checks that no conflict markers are left and commits the merge, then the checks with fix loop and a review that the run's change still works and nothing from the base was lost. When it is done, `D` shows the diff including the merge, `m` merges it. If the update fails (e.g. the conflict could not be resolved in three rounds), the run fails with the merge left in its worktree or box: resolve it there by hand (in a box with `S`) and `m`, or `u` again, which starts afresh. Runs with versions merge their last version as it was and are not updated; delivered runs are updated on the forge. The repo's `.board/workflows/lib/update.dot` overrides the bundled one.

## Returning a run with notes

When a finished run is close but not right, send it back instead of changing the worktree or box by hand or starting the ticket again. `R` on a run that succeeded or failed (or `agent-fab return <run> "<notes>"`, `board_return`) asks for the notes, several lines allowed; empty notes are refused. The notes become a stage of their own in the run's history (type `note`), so the agent finds them in its "New since your last stage" block and new sessions such as the reviews find them in their context. The run goes on at the first agent stage of its workflow, or at the agent stage named by the graph attribute `return_to`; `agent-fab check` reports a `return_to` that is not an agent stage.

The worktree or box and the agent's session are kept: a thread session continues with the notes in full, and if the session is gone a new one gets them with the summary. Changes made in the worktree or box by hand are committed first and are not lost. The visit counters start over, so the visits of the first round do not stop the second; the checks and reviews run again before the run can be merged. A run can be returned more than once, also after another failure: the details show each return with its notes, and the commits of the earlier rounds stay. A run with versions keeps its versions and gets a new time budget as long as its first one. The run's time, tokens and costs go on counting, without the time it waited for you. An active run, a run delivered as a PR/MR, or a run whose worktree or box is gone cannot be returned; the message says why and what to do instead. In the autopilot, a pass halted at a failed run can continue once that run is returned and succeeds: resuming the pass merges it and goes on.

## Messages to a running agent

A message the person sends to a running agent with `⏎` in the watch view, `agent-fab steer` (with `--follow-up` after the current turn) or `board_steer` is kept with the stage that got it, in full and in order, in the run's file, so it is still there after a restart. The run's details and `agent-fab log` show the messages at that stage. Every later agent stage gets them in its context with the name of the stage that got them, as messages from the person that count more than the ticket where the two differ, in new sessions and continued threads alike. An agent that got a message itself is not given it a second time in the same session; if the session is lost, the new one gets it. A message no agent received is not kept, and what agent-fab itself sends to an agent (such as that the time budget is used up or that a stop was requested) is not shown as a message from the person.

## Runs in the background

The runs of a repo live in its daemon, not in the board. `agent-fab` starts the daemon when none runs for the repo and connects to it; `q` or closing the terminal only closes the board, and the runs keep going. `agent-fab` opens them again, also in a second terminal at the same time. The [pi extension](control-from-pi.md) talks to the same daemon, so gates can be answered and runs steered, updated (`u`), resumed (`r`), delivered (`p`), merged (`m`), discarded (`d`) or cancelled (`x`) from pi while no board is open; in a repo with `.board/` it starts the daemon itself when needed.

| Command | Effect |
|---|---|
| `agent-fab status [repo]` | is a daemon running, its version, PID and runs (`--all`: of every repo). [Command line](command-line.md) has more, to look at runs and to act on them |
| `agent-fab stop [repo]` or `Q` on the board | stop the daemon: active runs are saved as interrupted, resume them with `r` |
| `agent-fab serve [repo]` | run the daemon in the foreground, e.g. in a herdr pane or under launchd (log on stderr) |

The daemon logs to `.board/daemon.log` and stops by itself after 10 minutes without an active run and without an open board (`AGENT_FAB_IDLE_MINUTES`, `0` = never). The board and the commands that need the daemon refuse one of another version, and one of another commit of the same version when both are built packages, with a message naming both: `agent-fab stop`, then `agent-fab`. Without a commit (a release, or a build without git), or when either side runs from the sources, only the version number counts. `agent-fab stop` and `agent-fab status` work with a daemon of any version or commit. The status for Herdr (below) comes from the board, so it shows only while a board is open.

Run and autopilot pass files are written to a temporary file next to them and renamed, so a crash while saving keeps the previous file rather than a half-written one, and a leftover `.tmp` file is never read. A run file that cannot be read stays on disk unchanged; the daemon logs its name and the error, and the board names it when it opens. A failed save is logged once per run until a save succeeds again.

## Resuming after a restart

If the daemon is stopped or crashes while runs are active, it offers to resume them on the next start; individually, use `r` on its line (also for runs cancelled with `x`, and for a run that failed on a model error such as a quota, rate limit, expired login or network failure). It continues at the interrupted or failed node, in the same worktree or box, with stored visits and context:

| Node | Resume |
|---|---|
| Human gate | question is asked again |
| Command | is run again |
| Agent without thread, prompt | starts fresh with preamble |
| Agent in thread (`thread_id` + `fidelity="full"`) | stored pi session is reopened (`pi --session`) and gets "New since your last stage"; if missing, a new session with a detailed summary |

A run whose [box was lost](sandbox.md#when-something-fails) while a stage worked is interrupted too; it goes on once by itself and waits for `r` if that does not work.

The interrupted or failed visit does not count twice against `max_visits`. A run that failed on a model error keeps its status `failed` and records the cause in its state; `r` resumes it at the failed stage, keeping the work of the earlier stages, and its thread session continues as after an interruption. Runs that failed for another reason (a visit limit, no matching edge, an unmet goal gate) cannot be resumed, and the message says why. The workflow is reloaded on resume; if the current node no longer exists, the run fails with a message.

Costs are shown as pi reports them. If a provider supplies no prices (e.g. Kiro or a custom gateway without prices in `models.json`), it shows "cost ?" or `+?` in the total.

## Status in the terminal (Herdr)

agent-fab reports the board as one program to terminals that support the Program Status Protocol (OSC 7501), such as the [Herdr](https://herdr.dev) desktop app, which lists it with its agents and sorts the ones that need you to the top:

| Board | Status | Terminal title |
|---|---|---|
| a run waits at a gate or a question | `blocked` ("needs you"), message `Gate: <run>` | `agent-fab · Gate: <run>`, with several `agent-fab · <n> gates: <run>, …` |
| a run failed during this session, as long as it stays failed: until you discard it with `d` (a failed delivery also until you retry it with `p` or merge with `m`) | `blocked`, message `Failed: <run>` (Herdr knows no error state), also while other runs are running | `agent-fab · Failed: <run>`, with several `agent-fab · <n> failed: <run>, …` |
| runs are running | `working` | `agent-fab · <run>` or `agent-fab · <n> runs` |
| a run succeeded and nothing else is going on | `done` (the terminal turns it into idle once you look; Herdr plays its sound) | `agent-fab` |
| nothing to do, also after runs you cancelled | `idle` | `agent-fab` |

Runs that had already failed or succeeded when agent-fab started are no news. The status goes only to terminals that answer the protocol's query, and is cleared when agent-fab quits. `PI_PROGRAM_STATUS=0` turns the status off, `=1` forces it on; the terminal title is set either way.
