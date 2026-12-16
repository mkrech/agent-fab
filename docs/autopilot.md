# Autopilot

The autopilot works through the ready tickets of one feature (a folder under `.scratch/`, see [Backlog](backlog.md)) while you are away, for example overnight, and leaves the result on a branch of its own. Nothing reaches your branch until you take it over.

Start and take it over with `A` on the board, or from pi or opencode (tools below). The board shows the runs of a pass like any other runs, and the open pass in its header.

## A pass

1. **Start:** `s` on a feature's head line in the list, or `A`, over the feature of the selected line (or the only feature with ready tickets), or `board_auto_start` with the feature, e.g. "work through the calc tickets overnight". Both show the tickets in the order they would run and the ones they would not run, and ask you first. To run only some tickets, check them in the list with `space` and press `s` (see [The list](board.md#the-list)), or name them, e.g. "the autopilot over calc, only 03, 05 and 06": the pass then takes only those, by number, and its limit is their count. A chosen ticket that waits for one not chosen is not run (`blocked by 02 (02 not in this pass)`).
2. **Collection branch:** agent-fab creates `auto/<feature>-<date>` (`-2`, `-3` if that name is taken) from the branch checked out in the repo. Your checkout and that branch stay as they are.
3. **One ticket after another:** the next ready ticket runs its workflow (`implement-ticket`, unless its [`Workflow:` line](backlog.md#which-workflow-a-ticket-runs) names another) with the collection branch as its base, as a run on the board. Tickets never run in parallel: each one starts from the branch with the tickets before it merged, so it builds on them.
4. **Merge:** a run that succeeds (its workflow went through and the ticket is resolved) is merged into the collection branch (`--no-ff`), and the next ticket starts. The run leaves the board then. In your checkout the ticket stays open until you take the pass over; the list marks it `◆ … merged in pass <pass>`, and neither `s`, `board_start_ticket` nor a new pass starts it again. Nor do `s` and `board_start_ticket` start a ticket the running pass takes in turn (`›` next, `·` planned in the list): a run of its own would make the pass skip it and the tickets after it, and its branch would conflict with the collection branch; stop the pass first. Merged into your branch (`m`), it joins the feature's done tickets; discarded (`d`), it is open again.
5. **Halt:** at the first run that fails, is cancelled, cannot be merged or ends without its ticket resolved (e.g. `versions-ticket` when its time is up), the pass halts. The run stays on the board to look at.
6. **Questions:** a run that asks a question (a gate) waits for your answer, as any run does; the pass waits with it. agent-fab answers nothing itself.
7. **Limits:** a pass ends after 10 merged tickets or 8 hours (`maxTickets`, `hours`). After that no ticket starts; one that is running may finish.
8. **Times:** the pass keeps when each ticket's run started and ended, and how long it worked. The list shows them for the tickets it merged (`◆`, START and ELAPSED) once their runs left the board, the feature's head line the mean time of the merged ones (`⌀ 6m 12s`), and `board_status` how long each took (`01 Add: merged in 6m 12s`). The time is what the run worked: waiting for an answer counts, the time it lay interrupted or cancelled does not. It also keeps the tokens and cost of each ticket's run (TOKENS and COST, the sum on the head line); for a pass from an older release they come from the saved runs. A ticket that ran again counts with its last run only.

Which ticket is next: the lowest number of the feature that is open, `ready-for-agent`, committed, has no run of its own, and whose blockers are done in your branch or merged in this pass. The others are skipped and listed with why: not ready-for-agent, not committed, blocked by a skipped ticket, or with a run of its own. A pass ends as finished when no ready ticket is left.

One pass is open at a time per repo: a new one starts only once the last one is taken over (merged or delivered) or discarded, so that two collection branches made from the same branch cannot conflict where both change the same files. A pass that merged no ticket holds nothing to conflict with: a new pass discards it (the plan you confirm says so), for instance to start again with another limit after stopping it with `x`; only its run must be off the board first (`d` on its line), as that run may hold work you want to keep. Until then `A` and `board_auto_start` say which pass is open and what to do with it. Its state is in `.board/auto/<id>.json` (kept out of git). While a pass runs, the daemon does not stop for idleness, and on macOS it keeps the Mac from sleeping (`caffeinate -i`; closing the lid still sleeps it; `AGENT_FAB_CAFFEINATE=0` turns this off).

## In the morning

The list shows the open pass on its feature's head line: its state, how many tickets it merged and why it ended; the tickets it merged come first in the feature, marked `◆`, and while it runs, `›` and `·` mark the ones it takes next. There `x`, `r`, `m`, `p` and `d` act on the pass, `⏎` opens its overview, and `s` starts a new pass over the feature. `d` on a stopped pass whose run is still there discards both, after a confirmation that names both. `A` opens its overview: how many tickets were merged on which branch, why it ended, and one line per ticket (merged, skipped with why, failed, running). `board_status` and `agent-fab status` show the same. On the board, the keys below are in the overview: `r`, `x`, `m`, `d`.

- **Halted at a failed run:** look at it (`⏎` in the overview, or `board_log`, `board_diff`), discard it (`d` on the run or `board_discard`), then resume the pass (`r` in the overview or `board_auto_resume`): the ticket runs again. Without discarding, the pass halts at the same run again.
- **Halted at a ticket that is not resolved:** the run ended well but left its ticket open. Merge it by hand (`m` on its line, or `board_merge`) to keep what it has, or discard it, then resume the pass (`r`). A merged one counts as merged in this pass, so the tickets it blocks can run; in your branch it stays open after the takeover, ready to be started again. Discarded, it runs afresh.
- **Stopped or interrupted** (`x` in the overview, `board_auto_stop`, or the daemon stopped): `r` or `board_auto_resume` continues the run where it was.
- **Take it over:** `m` in the overview or `board_auto_merge` merges the collection branch into the branch it was made from (`--no-ff`; in your checkout if that branch is checked out there, which must then be clean) and deletes it. The pass's last run must be off the board first. To look first: `git log main..auto/<feature>-<date>`, or check the branch out (and another branch again before taking it over: a checked-out collection branch is refused).
- **Deliver it as a PR/MR:** `p` in the overview or `board_auto_deliver` pushes the collection branch to origin and opens a pull request (GitHub) or merge request (GitLab) into the branch it was made from, with its tickets as the description, then deletes the local branch. It uses the `pr-create.sh` of the [delivery](pull-requests.md) (the repo's own in `.board/workflows/scripts/forge/`, else the bundled one), so it needs the same: `gh` or `glab` logged in. (A copy from `agent-fab init` before 0.10.0 does not read `AGENT_FAB_PR_BODY`; the request then gets its short default description.) There is no CI wait or fix round: the request is yours to review and merge. While it is open (origin's branch is known here, `refs/remotes/origin/auto/…`), a new pass skips its tickets; once it is merged and pulled they are done, and once its branch is gone from origin and fetched with `--prune`, they run again.
- **Drop it:** `d` in the overview or `board_auto_discard` deletes the collection branch; its tickets stay open.

## Tools in pi and opencode

| | |
|---|---|
| `board_auto_start` | start a pass over a feature (`feature`, optional `maxTickets`, `hours`, and `tickets` to run only those); shows the plan and asks first |
| `board_auto_stop` | stop the running pass; its active run is cancelled and stays on the board |
| `board_auto_resume` | continue a halted, stopped or interrupted pass |
| `board_auto_merge` | merge a pass's collection branch into its branch and delete it |
| `board_auto_deliver` | push a pass's collection branch and open a PR/MR into its branch |
| `board_auto_discard` | delete a pass's collection branch without merging |

Each asks you first, in pi with a dialog, in opencode with a permission prompt. `pass` names a pass by the id `board_status` shows; without it, the tool takes the only pass it applies to.
