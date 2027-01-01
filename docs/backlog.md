# Backlog

The board shows the repo's tickets: Markdown files in `.scratch/<feature>/issues/<NN>-<slug>.md`, as [Matt Pocock's](https://github.com/mattpocock/skills) `/to-tickets` writes them for the local tracker (`/setup-matt-pocock-skills`, "Local markdown"). agent-fab reads each file's `# NN: Title`, the `Blocked by:` line (numbers or titles, `None`) and the `Status:` line, plain or bold, and counts the acceptance criteria (`- [ ]` / `- [x]`). A `Workflow:` line, if there is one, names the [workflow the ticket runs](#which-workflow-a-ticket-runs).

| Line | Meaning |
|---|---|
| `○` … `ready` | nothing blocks it, ready to be worked on |
| `◌` … `ready-for-human`, `needs-info`, … | open, but not for an agent now |
| `⊘` … `waits for 01, 02` | a ticket it depends on is still open |

`s` on a ready ticket starts a run for it: a dialog opens with the ticket's workflow (`implement-ticket`, unless it names another), the ticket's title as task and its path in the field `ticket`; `⏎` starts it, or choose another workflow with `←→` (fields of the same name keep the values). `implement-ticket` has no gate: implement (reads the ticket, spec and blocking tickets, ticks the criteria it met), checks with fix loop, review against the acceptance criteria, then a script sets the ticket's `Status:` to `resolved`, in the run's branch. The ticket's line in the list shows the run while it is there. The approval is the merge: with `m` the resolved ticket reaches the main branch and frees the tickets it blocked. Discarding the run with `d` leaves the ticket open. `s` refuses tickets that are blocked, not ready-for-agent, not committed, or already have a run.

`n` creates a ticket on the board in the same format, at the next free number of its feature: the selected ticket's feature, else the folder whose tickets changed last, else `.scratch/backlog/`; `←→` in the Feature field goes through the existing ones, a new name makes a new folder. The board commits only that file (`git commit --only`, with your git author), so other changes in the main checkout stay as they are; while a merge or rebase is in progress there, it writes the file but does not commit it. Criteria and blockers are optional; longer text can be added to the Markdown file afterwards, the board reads it again.

From pi, ask for a ticket in your own words ("add a ticket: pow command, depends on 02"): the tool `board_create_ticket` fills in title, what to build, acceptance criteria and blockers, shows the ticket for you to confirm, and the running board writes and commits it exactly as `n` does. Several dependent tickets are created in order, each naming the numbers of the earlier ones as blockers. Tickets from Matt Pocock's `/to-tickets` land in the same place; commit them before a run.

In the [list](board.md#the-list), each feature's tickets are a block: the ones its open [autopilot](autopilot.md) pass merged first (`◆`), then the others by number, each with its run on the same line. Tickets with `Status: resolved`, `done`, `closed` or `wontfix` are done: they no longer block others and become one line at the end of the block, `✓ n done`, which `t` opens. They can be read with `⏎`, not started. `⏎` shows a ticket as Markdown with its blockers (`i` where `⏎` shows its run), `/` filters tickets too. A ticket marked "not committed" is new or changed in the main checkout: runs work in worktrees or boxes and see only committed files, so commit tickets before working on them. The board reads the files again every two seconds.

## Which workflow a ticket runs

| Workflow | For | Flow |
|---|---|---|
| `quick-ticket` | trivial work the checks can judge | implement → checks ⇄ fix → resolve |
| `implement-ticket` | everything else: the default | implement → checks ⇄ fix → review → resolve |
| `thorough-ticket` | work where a mistake is expensive: data, security, money, central interfaces | implement → checks ⇄ fix → review of the criteria → review of the code → resolve |
| `versions-ticket` | larger or open-ended work, step by step within a time budget (60 minutes) | next version → checks ⇄ fix (green = version vN) → audit → next version …; resolve once the audit finds every criterion met |
| `research-ticket` | a question to answer before something is built: which library, how does this behave, what would a change cost | research → check of the sources ⇄ fix → review → resolve; the result is a document, no code |
| `audit-ticket` | the last ticket of a feature with a `spec.md`: do all its tickets together do what the spec promises? | audit → check that no point is left out ⇄ fix → review → resolve; the result is `audit.md` and a ticket for each gap, no code |

A ticket that should not run the default says so in a line of its own, best below its status:

```
**Status:** ready-for-agent

**Workflow:** quick-ticket
```

`s`, the [autopilot](autopilot.md) and `board_start_ticket` all go by this line; in the dialog of `s` you can still choose another one for that run. From pi, name it when you ask for the ticket ("add a ticket: fix the typo in the help, as quick-ticket"). The name is that of the file in `.board/workflows/` or of a bundled one; your own workflows count too, as long as they read the ticket (`{{ inputs.ticket }}`) and set its `Status:` at the end (`script="@scripts/ticket/resolve.sh"`). A ticket that names a workflow there is not cannot be started, and the autopilot passes over it; both say which ones there are.

`versions-ticket` may end before the ticket is done: when its time is up (`b` changes the budget during the run) or after `f`. The run then has the versions it published, and the ticket stays open. Merge the last version with `m` and start the ticket again to go on from there. See [Versions and time budget](workflows.md#versions-and-time-budget).

`research-ticket` answers the question of a ticket in `docs/research/<feature>/<ticket file name>`: a short answer, an answer to each criterion of the ticket, the options compared, what was tried out, what remains uncertain, and a source for every statement the answer rests on. A script checks that the sections are there and no criterion is left out, that links and files exist and that no code changed; the review opens the sources and compares. Let the tickets that build on the answer be blocked by it: in an autopilot pass their runs find the document in their worktree or box. It does not ask you anything; whether to follow the recommendation you decide when you read it.

- **How far to trust it:** in our trials with a local model, what the agent had tried out itself was right, and the sources existed. A recipe it had only put together from documentation was not safe, and the review by the same model did not notice. So look at what the document marks as not tried, and try it before you build on it; another model for the review helps against shared mistakes (`#review` in the [stylesheet](workflows.md#models))
- **Cost:** 13 to 47 minutes and 2 to 8 million tokens for one question
- **Web access:** opencode has a web search of its own. pi needs an extension for it (one that offers a search and a fetch tool; agent-fab loads pi's extensions). Without a search the document says so under "Uncertain".
- **Privacy:** the search queries go to the search provider, also with a local model. Keep what is confidential out of the ticket.

`audit-ticket` goes through `.scratch/<feature>/spec.md` point by point, tries each on the running program, and writes `audit.md` next to it: every point word for word, with a verdict (met, gap, open, declined, unchecked, none) and the command that shows it. Each gap gets a ticket. A script checks that no list item of the spec is left out and that nothing else changed (what the spec promises in plain text is left to the agents, so a list is the safer form); the review tries to prove each `met` wrong. Without a `spec.md` the run fails at once.

```
# 06: Audit the feature

**What to build:** Nothing. Check whether all tickets together do what the spec promises

**Blocked by:** 01, 02, 03, 04, 05

**Status:** ready-for-agent

**Workflow:** audit-ticket
```

- **When it runs:** last, so block it by the feature's other tickets. In an autopilot pass it sees what the pass has built so far. A point that an open ticket covers is marked `open` and gets no second one.
- **After it:** read `audit.md` (`D` shows it) and merge. Only then are the new tickets in the backlog. Set the status of one you do not want to `wontfix` instead of deleting it: the next audit waits for its number, and takes the gap for decided. If something was missing, there is also a ticket for the next audit, blocked by the others, so `A` on the feature closes the gaps and audits again.
- **How far to trust it:** in a trial with a local model, on a small program with six planted gaps and green tests, the audit found all six and reported none that was not there. For a promise about every wrong input it first named one case; the review found three more and sent it back. A verdict is still that of a model: run the proof of a point that matters to you.
- **Cost:** in that trial 29 minutes for the audit of 18 points and 15 for the review, then another round of both, about 4 million tokens; the server had other work, too

## From spec to code

Plan with your agent in a pi (or opencode) chat, let the board build, and take over what you like. Every run has a ticket, so the plan of a larger task is its tickets:

```
pi chat                                                 board
grill-with-docs ──▶ spec.md ──▶ tickets 01, 02, … ──▶ s or A ──▶ D, m
to-spec             to-tickets
```

1. **Spec (optional):** `/skill:grill-with-docs` and `/skill:to-spec`, with a local tracker (`/skill:setup-matt-pocock-skills`, "Local markdown"). Result: `.scratch/<feature>/spec.md`. The agents read it along with the ticket.
2. **Tickets:** `/skill:to-tickets` cuts the spec into tickets with acceptance criteria and blockers. Without a spec, ask for them in your own words (`board_create_ticket`), or write them with `n`. Commit spec and tickets.
3. **Workflow:** name another one than `implement-ticket` where it pays, see [above](#which-workflow-a-ticket-runs). With a spec, a last ticket with `audit-ticket` checks the whole feature against it.
4. **Build:** `s` on a ticket, or `A` for the [autopilot](autopilot.md) over the whole feature.
5. **Take over:** read the result with `D`, merge with `m`.
