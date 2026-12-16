# Backlog

The board shows the repo's tickets: Markdown files in `.scratch/<feature>/issues/<NN>-<slug>.md`, as [Matt Pocock's](https://github.com/mattpocock/skills) `/to-tickets` writes them for the local tracker (`/setup-matt-pocock-skills`, "Local markdown"). agent-fab reads each file's `# NN: Title`, the `Blocked by:` line (numbers or titles, `None`) and the `Status:` line, plain or bold, and counts the acceptance criteria (`- [ ]` / `- [x]`). A `Workflow:` line, if there is one, names the [workflow the ticket runs](#which-workflow-a-ticket-runs).

| Line | Meaning |
|---|---|
| `○` … `ready` | nothing blocks it, ready to be worked on |
| `◌` … `ready-for-human`, `needs-info`, … | open, but not for an agent now |
| `⊘` … `waits for 01, 02` | a ticket it depends on is still open |

`s` on a ready ticket starts a run for it: the new-run dialog opens with the ticket's workflow (`implement-ticket`, unless it names another), the ticket's title as task and its path in the field `ticket`; `⏎` starts it, or choose another workflow with `←→` (fields of the same name keep the values). `implement-ticket` has no gate: implement (reads the ticket, spec and blocking tickets, ticks the criteria it met), checks with fix loop, review against the acceptance criteria, then a script sets the ticket's `Status:` to `resolved`, in the run's branch. The ticket's line in the list shows the run while it is there. The approval is the merge: with `m` the resolved ticket reaches the main branch and frees the tickets it blocked. Discarding the run with `d` leaves the ticket open. `s` refuses tickets that are blocked, not ready-for-agent, not committed, or already have a run.

`n` creates a ticket on the board in the same format, at the next free number of its feature: the selected ticket's feature, else the folder whose tickets changed last, else `.scratch/backlog/`; `←→` in the Feature field goes through the existing ones, a new name makes a new folder. The board commits only that file (`git commit --only`, with your git author), so other changes in the main checkout stay as they are; while a merge or rebase is in progress there, it writes the file but does not commit it. Criteria and blockers are optional; longer text can be added to the Markdown file afterwards, the board reads it again.

From pi, ask for a ticket in your own words ("add a ticket: pow command, depends on 02"): the tool `board_create_ticket` fills in title, what to build, acceptance criteria and blockers, shows the ticket for you to confirm, and the running board writes and commits it exactly as `n` does. Several dependent tickets are created in order, each naming the numbers of the earlier ones as blockers. Tickets from Matt Pocock's `/to-tickets` land in the same place; commit them before a run.

In the [list](board.md#the-list), each feature's tickets are a block: the ones its open [autopilot](autopilot.md) pass merged first (`◆`), then the others by number, each with its run on the same line. Tickets with `Status: resolved`, `done`, `closed` or `wontfix` are done: they no longer block others and become one line at the end of the block, `✓ n done`, which `t` opens. They can be read with `⏎`, not started. `⏎` shows a ticket as Markdown with its blockers (`i` where `⏎` shows its run), `/` filters tickets too. A ticket marked "not committed" is new or changed in the main checkout: runs work in worktrees and see only committed files, so commit tickets before working on them. The board reads the files again every two seconds.

## Which workflow a ticket runs

| Workflow | For | Flow |
|---|---|---|
| `quick-ticket` | trivial work the checks can judge | implement → checks ⇄ fix → resolve |
| `implement-ticket` | everything else: the default | implement → checks ⇄ fix → review → resolve |
| `thorough-ticket` | work where a mistake is expensive: data, security, money, central interfaces | implement → checks ⇄ fix → review → second review → resolve |
| `versions-ticket` | larger or open-ended work, step by step within a time budget (60 minutes) | next version → checks ⇄ fix (green = version vN) → audit → next version …; resolve once the audit finds every criterion met |

A ticket that should not run the default says so in a line of its own, best below its status:

```
**Status:** ready-for-agent

**Workflow:** quick-ticket
```

`s`, the [autopilot](autopilot.md) and `board_start_ticket` all go by this line; in the dialog of `s` you can still choose another one for that run. From pi, name it when you ask for the ticket ("add a ticket: fix the typo in the help, as quick-ticket"). The name is that of the file in `.board/workflows/` or of a bundled one; your own workflows count too, as long as they read the ticket (`{{ inputs.ticket }}`) and set its `Status:` at the end (`script="@scripts/ticket/resolve.sh"`). A ticket that names a workflow there is not cannot be started, and the autopilot passes over it; both say which ones there are.

`versions-ticket` may end before the ticket is done: when its time is up (`b` changes the budget during the run) or after `f`. The run then has the versions it published, and the ticket stays open. Merge the last version with `m` and start the ticket again to go on from there. See [Versions and time budget](workflows.md#versions-and-time-budget).

## From spec to code

For larger tasks, the examples separate planning from implementation. In between you approve plan and checks:

```
Spec in the pi chat      Plan run                          Approval          Implementation run
(optional)               create-plan / -from-task          D to read, m      implement-plan
grill-with-docs ──▶ spec.md ──▶ plan.md + .board/*.sh ──▶ in main ──▶ Code, tests ──▶ m
to-spec
```

1. **Spec (optional):** in the pi chat `/skill:grill-with-docs` and `/skill:to-spec`, with a local tracker (`/skill:setup-matt-pocock-skills`, "Local markdown"). Result: `.scratch/<feature>/spec.md`. Commit it.
2. **Plan:** `N` → `create-plan`, field `spec` = path relative to the repo (e.g. `.scratch/<feature>/spec.md`). Without a spec: `create-plan-from-task` with a description in the task field. Result: `plan.md` and missing checks (`.board/build.sh`, `.board/check.sh`, `.board/lint.sh`, if a linter runs).
3. **Approval:** once the run is finished, read plan and checks with `D`, accept with `m`. The merge is the approval; `d` discards the plan.
4. **Implementation:** `N` → `implement-plan`, field `plan` = path to `plan.md`. Review the result after the run with `D`, merge with `m`.

For small tasks without a plan, `quick` or `feature` suffice (they plan themselves, with a gate).
