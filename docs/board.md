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
   ✓              12 done                                                              t show
 ▾ runs without ticket  1
   ?  20:12      Migrate to React Router v7          ? Accept plan?                    6s #5c6862
 ────────────────────────────────────────────────────────────────────────────────────────────────
  14 Reindeer Olympics · after 13 · criteria 0/3 · ready-for-agent · .scratch/aoc2015/issues/14-…
  20:58  #8d73ff 01: Not Quite Lisp → checks
```

- **The columns:** START is when the ticket's run started (from 90 columns), NO and TICKET the ticket, STATUS what it is doing or why it stopped, ELAPSED and RUN how long its run took and its id (from 80 columns). TOKENS is what the run used (from 100 columns) and COST what that cost (from 110 columns, and only if some line has a cost; `?` is a run without prices). The tokens are the agent's own count: opencode counts those read from its cache, too, and reports them when a stage ends, so a running line has none at first.
- **Title:** on a terminal of at least 72 × 24, "AGENT-FAB" stands on top in block letters, with the run counts and cost beside it and the repo and the search below; on a smaller one the header is two lines (`◆ agent-fab`, the repo, the counts; the search).
- **A feature's head line** shows its open pass: how many tickets it merged, their mean time (`⌀ 6m 12s`), the tokens and cost of its ended tickets (`1.7M tok · $1.23`, if the line has room) and how long it may still start tickets (`7h 31m left`; `time up` while its last ticket finishes).
- **Zebra lines:** every other ticket or run line has a slightly lighter background, counted afresh below each feature, and the selected line a lighter one still. That suits dark terminal themes. On a light one, turn it off with `"zebra": false` in `.board/config.json` (for example `{ "agent": "opencode", "zebra": false }`); the board reads it when it opens.
- **Below the lines** one line tells what the selected line holds beyond its columns: a ticket's full title, the tickets it comes after, its criteria and path; a run's stage, branch, agent and tokens, or its question or error; a pass's branch, start, the time it ends (`until 04:22`) and chosen tickets. The line below it tells what happened last: a run starting a stage, asking or ending, a pass starting or ending. A message stands there for a while, so the keys stay in sight.
- **A feature's head line** counts its open and done tickets and shows its open [autopilot](autopilot.md) pass. Features with nothing open come last and are folded (`▸`). `space` on it folds or unfolds the feature.
- **A ticket's line** has a mark, its number and title, and what it is doing or why it stopped.
  - With a run: `⟳` running (with its stage), `?` waiting for you, `●` ready to merge, `✗` failed, `■` cancelled, `⚠` interrupted.
  - Without: `○` ready, `⊘` waiting for another ticket, `◌` not ready-for-agent, `◆` merged in the open pass but not taken over yet (with when its run started, how long it took and what it used), `›` and `·` what a running pass takes next.
  - The open pass's merged tickets come first, in the order it merged them, then the others by number.
- **Done tickets** are one line per feature, `✓ n done`. `t` (or `⏎` on that line) lists them below it.
- **Looking back:** `⏎` on a merged (`◆`) or done (`✓`) ticket shows the path its run took, with the agent's answers, from the run's file in `.board/runs`: the run a pass merged, else the last one that was merged or delivered (those of a discarded pass do not count). There `i` shows the ticket, `D` what the run changed (from its merge commit, so not for one delivered as a pull request), and `esc` goes back. The live log (`w`) is not kept. A ticket without such a file on this machine shows its text, as before.
- **Runs without a ticket** (`N`) are in a block of their own at the end.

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

`v` shows the kanban board instead: the backlog and the columns Working, Pending, Verify and Merge, with the run's cards moving through them. It stays for now and gets no new features; parallel runs within a feature usually conflict once the first is merged (see [Updating a run](#updating-a-run)), so working through a feature line by line fits most work better.

## Controls

| Key | Effect |
|---|---|
| `↑↓` (or `jk`) | select a line in the list; on the kanban board (`v`) also `←→` (or `hl`) for the column and card (the first column is the [backlog](backlog.md)) |
| `tab` | in the list: the next line that waits for you |
| `space` | in the list: check a ticket for the autopilot; on a feature's head line: fold or unfold it |
| `v` | the kanban board instead of the list, and back |
| `i` | the ticket: in the list on its line (`⏎` shows its run, if it has or had one), and in the details of its run |
| `n` | new ticket in the [backlog](backlog.md): title, what to build, criteria (separated by `;`), blocked by, feature; `⏎` creates and commits it, `ctrl+s` also starts it |
| `N` | new run without a ticket: choose workflow (`←→`), enter task and further fields (e.g. `spec` for `create-plan`, `plan` for `implement-plan`); `esc` cancels |
| `s` on a ticket | start a run for it (see [Backlog](backlog.md)); in the list on a feature's head line: the autopilot over that feature; with tickets checked: the autopilot over those |
| `⏎` | details: execution path, stage outputs, gate answers (✎ = with note); on a merged or done ticket in the list: those of the run that did it; on another ticket without a run: the ticket; on a feature's head line in the list: its pass's overview, or fold it |
| `w` / `s` | watch: live stream from pi. Input is sent with `⏎` as steer, toggled with `tab` as follow-up |
| `a` | answer an open question (human gate or dialog of a pi extension), optionally with a note via `tab` |
| `D` | diff of the run against the base |
| `m` | merge a successfully finished run into its base branch (`--no-ff`), remove worktree and branch; if the base branch moved since the run started, it offers `u` first; on conflicts, or if the run creates a file that is unversioned in the repo (e.g. an old `.board/check.sh`), nothing is changed. A base that is not checked out in the repo (you switched branches meanwhile) gets the same merge commit without a checkout; one checked out in another worktree is merged there by hand |
| `u` | update a finished run with its base branch: merge the base in, an agent resolves conflicts, checks and review run again, see [Updating a run](#updating-a-run) |
| `p` | deliver a successfully finished run as a pull/merge request instead of `m`: push, open the request, wait for CI ⇄ fix CI; also tries a failed delivery again. See [Pull requests](pull-requests.md) |
| `d` | discard a finished run (deletes worktree and branch); on a delivered run whose ticket is resolved: finish it (`✓ delivered`, see [Pull requests](pull-requests.md)) |
| `t` | in the list: each feature's done tickets, or not; in the backlog: all done tickets, or only the last 20 again |
| `x` | cancel a running run (worktree is kept) |
| `/` | filter cards and tickets |
| `r` | resume an interrupted or cancelled run at the current node |
| `f` | finish: stop after the running version (soft stop; `x` cancels immediately) |
| `b` | change the time budget, absolute (`45m`) or relative (`+15m`) |
| `A` | the [autopilot](autopilot.md): with no open pass, start one over the selected feature (or the only feature with ready tickets) after showing its plan; otherwise its overview, where `x` stops a pass, `r` resumes it, `m` merges its collection branch, `p` delivers it as a PR/MR, `d` discards it (with its run, if that is still there), `⏎` shows its current run and `s` starts a new one. In the list the same keys work on the feature's head line |
| `c` | check the workflows' models again (after renewing a login; the board checks them once when it starts) |
| `q` | close the board; the runs keep going in the repo's daemon (see [Runs in the background](#runs-in-the-background)) |
| `Q` | stop the daemon; active runs are cancelled after confirmation and shown as "interrupted" on the next start |

In the answer dialog, details, diff and ticket view: `⇧↑↓` and `ctrl+u/d` scroll half a page (`ctrl+u/d` not while typing a note), `PgUp`/`PgDn` a page; diff and ticket view also `space`/`b` and `g`/`G` (top/bottom). Agent responses (plans, reviews) show as Markdown; command output stays plain text.

If a command node fails and its output contains a line `FAIL: …`, `ERROR: …` or `Fehler: …`, the card shows that line instead of just `exit 1`.

When the board starts, it sends one tiny prompt to each model its workflows use (repo and bundled ones, each model once, in the background), so an expired login, a quota or an unknown model ID shows in the header (`✗ kiro/…: 403 Forbidden  c check again`). While a model failed, a new run checks again first and is refused if it still fails, before a worktree is created; `c` checks again by hand, e.g. after renewing a login. Runs themselves start without a check. If a model call fails during a run (e.g. `403 Forbidden` from the provider), the stage fails after its retries and the run stops with the provider's error, instead of the empty answer counting as done and the checks failing until a visit limit.

## Updating a run

Runs started from the same base branch may change the same files, e.g. tickets 02, 03 and 04 that all extend the table ticket 01 created. Once one of them is merged, the others are behind the base, and merging them could conflict or break what landed. The board checks every finished run against the base after each merge (git merge-tree, nothing is touched):

| Card | Meaning |
|---|---|
| `⚠ main moved (+2): update first` | the base has new commits; merging would work, but the run's checks and review did not see them |
| `⚠ conflicts with main: calc/cli.py` | merging now would conflict in these files |

`u` (or `m` on such a run, which asks first) runs `lib/update.dot` in the run's worktree: merge the base in (a merge, not a rebase, so checkpoints and version tags stay), on conflicts an agent resolves them keeping both sides' behaviour (it reads the run's task and the commits that landed), a script checks that no conflict markers are left and commits the merge, then the checks with fix loop and a review that the run's change still works and nothing from the base was lost. The run goes back through Verify into Merge; `D` shows the diff including the merge, `m` merges it. If the update fails (e.g. the conflict could not be resolved in three rounds), the run fails with the merge left in its worktree: resolve it there by hand and `m`, or `u` again, which starts afresh. Runs with versions merge their last version as it was and are not updated; delivered runs are updated on the forge. The repo's `.board/workflows/lib/update.dot` overrides the bundled one.

## Runs in the background

The runs of a repo live in its daemon, not in the board. `agent-fab` starts the daemon when none runs for the repo and connects to it; `q` or closing the terminal only closes the board, and the runs keep going. `agent-fab` opens them again, also in a second terminal at the same time. The [pi extension](control-from-pi.md) talks to the same daemon, so gates can be answered and runs steered, updated (`u`), resumed (`r`), delivered (`p`), merged (`m`), discarded (`d`) or cancelled (`x`) from pi while no board is open; in a repo with `.board/` it starts the daemon itself when needed.

| Command | Effect |
|---|---|
| `agent-fab status [repo]` | is a daemon running, its version, PID and runs |
| `agent-fab stop [repo]` or `Q` on the board | stop the daemon: active runs are saved as interrupted, resume them with `r` |
| `agent-fab serve [repo]` | run the daemon in the foreground, e.g. in a herdr pane or under launchd (log on stderr) |
| `agent-fab --no-daemon` | the runs live in the board's process and end when it quits, as before 0.6 (also `AGENT_FAB_DAEMON=0`) |

The daemon logs to `.board/daemon.log` and stops by itself after 10 minutes without an active run and without an open board (`AGENT_FAB_IDLE_MINUTES`, `0` = never). After an update of agent-fab the board refuses a daemon of the old version: `agent-fab stop`, then `agent-fab`. The status for Herdr (below) comes from the board, so it shows only while a board is open.

## Resuming after a restart

If the daemon is stopped or crashes while runs are active, it offers to resume them on the next start; individually, use `r` on the card (also for runs cancelled with `x`). It continues at the interrupted node, in the same worktree, with stored visits and context:

| Node | Resume |
|---|---|
| Human gate | question is asked again |
| Command | is run again |
| Agent without thread, prompt | starts fresh with preamble |
| Agent in thread (`thread_id` + `fidelity="full"`) | stored pi session is reopened (`pi --session`) and gets "New since your last stage"; if missing, a new session with a detailed summary |

The interrupted visit does not count twice against `max_visits`. The workflow is reloaded on resume; if the current node no longer exists, the run fails with a message.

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
