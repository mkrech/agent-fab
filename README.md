# agent-fab

**Your tickets go in. Reviewed, mergeable code comes out. You go to bed.**

agent-fab is a board in the terminal that runs your tickets through workflows powered by a coding agent: [pi](https://pi.dev), [opencode](https://opencode.ai) or [Claude Code](https://claude.com/claude-code). Every run gets its own git worktree and its own agent sessions. agent-fab was called pi-fab up to version 0.6. You see each ticket of a feature on a line with its run, step in where a human decision is needed, and merge the result or open it as a PR. Everything else happens without you, also after you close the board: the runs belong to a daemon per repo.

![agent-fab in Herdr: the list above with an autopilot pass over the tickets of aoc2015, five merged and one running, a pi session below that started it](https://raw.githubusercontent.com/mkrech/agent-fab/main/docs/demo.png)

*agent-fab in [Herdr](https://herdr.dev): the board above, a pi session below. The [autopilot](https://github.com/mkrech/agent-fab/blob/main/docs/autopilot.md) works through the tickets of Advent of Code 2015, one after another: five are merged, the sixth is running. It was started from the chat with one sentence, which pi asks to confirm, see [Control from pi](https://github.com/mkrech/agent-fab/blob/main/docs/control-from-pi.md).*

## What you get

- **A backlog that starts work.** The board reads Markdown tickets from `.scratch/<feature>/issues/`. One key starts a run for a ticket.
- **Workflows as graphs.** You describe each process as a Graphviz DOT graph: agent stages, shell checks, branches, loops, imports of other workflows and human gates. Every stage can use its own model.
- **Isolated, parallel runs.** Each run works in its own worktree, so several tickets can be in progress at once without getting in each other's way.
- **Runs in a sandbox, if you want.** On macOS, `"sandbox": "srt"` in `.board/config.json` runs pi, opencode and the checks under Anthropic's [Sandbox Runtime](https://github.com/anthropic-experimental/sandbox-runtime): a run writes only to its own worktree and private folders, reads nothing from your home but your agent's settings and login, the tools it runs and what you name, and reaches only your model and the hosts you name (opencode also the servers on your machine). Off by default. See [Sandbox](https://github.com/mkrech/agent-fab/blob/main/docs/sandbox.md).
- **You stay in control.** You can watch any run live, steer it, answer its questions, look at the diff, and merge, discard or cancel it, or send it back with notes.
- **From run to PR.** Finished runs are merged with `--no-ff` or delivered as GitHub PRs or GitLab MRs. The board waits for CI and fixes failures.
- **Built for unattended operation.** Runs live in a daemon per repo and keep going when you close the board or the terminal. They have time budgets, can be resumed after a restart and are versioned (`v1`, `v2`, …). Status goes to herdr.
- **Control from pi.** The pi extension lets you check boards, read a run's diff and log, answer gates, start tickets, steer runs and update, resume, deliver, merge, discard or cancel them from inside a pi chat, also while no board is open; it starts the daemon of the repo pi runs in when needed.
- **Works with opencode too.** Stages can run with [opencode](https://opencode.ai) instead of pi (`agent-fab --agent opencode`, `{ "agent": "opencode" }` in the repo's `.board/config.json`, or `agent=opencode` per node), and the opencode plugin in this package brings the board tools, a status line and `/board` into opencode. See [opencode](https://github.com/mkrech/agent-fab/blob/main/docs/opencode.md).
- **Works with Claude Code too.** Stages can run with [Claude Code](https://claude.com/claude-code) (`agent-fab --agent claude`, `{ "agent": "claude" }` in `.board/config.json`, or `agent=claude` per node), through the ACP adapter you install separately. Claude Code can also control the board through the `agent-fab` command, with a text for `CLAUDE.md` and permission rules in [Claude Code](https://github.com/mkrech/agent-fab/blob/main/docs/claude-code.md).

agent-fab follows the *dark software factory* model: humans own the specs, the gates and the verification, and the factory handles the steps in between.

### Inspired by Fabro

Workflows are Graphviz DOT graphs whose node shapes and attributes follow the conventions of [Fabro](https://docs.fabro.sh), an open-source workflow engine for coding agents. If you know Fabro, most of your workflows will look familiar. agent-fab is an independent project and not affiliated with Fabro. It runs on pi instead of Fabro's own agent and adds the board, the ticket backlog, and the PR and CI delivery. Where agent-fab intentionally differs from Fabro is listed in [docs/decisions.md](https://github.com/mkrech/agent-fab/blob/main/docs/decisions.md).

## Quick start

You need macOS or Linux, Node ≥ 26.4, git ≥ 2.38 and a configured [pi](https://pi.dev) (`pi` in PATH), or instead of pi [opencode](https://opencode.ai) ([setup](https://github.com/mkrech/agent-fab/blob/main/docs/opencode.md)) or [Claude Code](https://claude.com/claude-code) ([setup](https://github.com/mkrech/agent-fab/blob/main/docs/claude-code.md)).

```bash
npm install -g agent-fab           # the agent-fab command
pi install npm:agent-fab           # optional: control the board from pi

agent-fab --demo                   # look around first: simulated runs, no pi, no tokens
```

The demo opens with a backlog of tickets and starts three of them itself, the way `s` does; start the ready ones with `s`, merge finished runs with `m` and watch their tickets join the feature's done ones (`t` shows them).

Then on your own repo:

```bash
agent-fab init ~/calc              # set up the repo step by step (creates it if needed)
agent-fab ~/calc                   # open the board; q closes it, the runs keep going
agent-fab status ~/calc            # the repo's daemon and its runs
agent-fab stop ~/calc              # stop the daemon (or Q on the board)
```

`agent-fab init` asks before it changes anything: it creates the repo if needed, copies the example workflows to `.board/workflows/`, writes a `.board/check.sh` for your stack and commits `.board/`. Runs work in worktrees and see only committed files, so commit tickets, specs and workflows before a run. Details in [Getting started](https://github.com/mkrech/agent-fab/blob/main/docs/getting-started.md).

The runs live in a daemon per repo, which `agent-fab` starts on demand. The board only shows them: close it or the terminal, and they keep going; `agent-fab` opens it again, from a second terminal too. The daemon stops after 10 minutes without an active run and without an open board, or with `agent-fab stop`, which saves active runs as interrupted. More in [Runs in the background](https://github.com/mkrech/agent-fab/blob/main/docs/board.md#runs-in-the-background).

## How it works

1. **Write tickets.** `n` on the board, `/to-tickets` from [Matt Pocock's skills](https://github.com/mattpocock/skills), or ask pi. They are Markdown files in `.scratch/<feature>/issues/` and show up in the backlog.
2. **Start a run.** `s` on a ready ticket runs `implement-ticket` in its own worktree: implement, checks with fix loop, review against the acceptance criteria. A line `Workflow: quick-ticket` in the ticket picks another [workflow](#workflows). Close the board whenever you like; the run goes on.
3. **Step in where needed.** A run waiting for an answer is marked `?` (`tab` goes to the next line that waits for you, `a` answers), `⏎` watches a run live and steers it, `D` shows its diff.
4. **Merge or deliver.** `m` merges a finished run into your branch, `p` opens it as a GitHub PR or GitLab MR and waits for CI. The workflow resolves the ticket on the run's branch, so it joins the feature's done tickets once the run is merged.

| Key | Effect |
|---|---|
| `↑↓` | select a line: a ticket with its run, or a feature with its autopilot pass |
| `tab` | the next line that waits for you |
| `n` | new ticket |
| `s` | start a ticket; on a feature: the autopilot over it; on a run: watch and steer |
| `space` | check a ticket; `s` then runs the autopilot over the checked ones |
| `⏎` | details of a run or ticket |
| `a` | answer a gate or question |
| `D` | diff of a run |
| `m` / `p` | merge / deliver as PR or MR |
| `u` | update a finished run with its base branch |
| `A` | [autopilot](https://github.com/mkrech/agent-fab/blob/main/docs/autopilot.md): work through a feature's tickets unattended |
| `R` | send a finished run back with notes on what should be better |
| `d` / `x` / `r` | discard / cancel / resume a run |
| `q` / `Q` | close the board, the runs keep going / stop the daemon and its runs |

All keys are in [The board](https://github.com/mkrech/agent-fab/blob/main/docs/board.md).

## Workflows

A workflow is a Graphviz DOT graph: agent stages run pi in the run's worktree, script stages run shell checks, edges branch on the outcome and loop back for fixes. agent-fab ships six, and each ticket can name the one it runs:

| Workflow | For | Flow |
|---|---|---|
| `quick-ticket` | trivial work the checks can judge | implement → checks ⇄ fix → resolve |
| `implement-ticket` | everything else: the default | implement → checks ⇄ fix → review → resolve |
| `thorough-ticket` | work where a mistake is expensive | implement → checks ⇄ fix → review of the criteria → review of the code → resolve |
| `versions-ticket` | larger work, step by step within a time budget | next version → checks ⇄ fix → audit → next version … → resolve |
| `research-ticket` | a question to answer before something is built | research → check of the sources ⇄ fix → review → resolve; a document, no code |
| `audit-ticket` | the last ticket of a feature: does it do what its spec promises? | audit → check that no point is left out ⇄ fix → review → resolve; a ticket for each gap, no code |

The default, the one for work where a mistake is expensive, the one for larger work, the one for a question, and the one that checks a whole feature:

![implement-ticket: implement, checks with a fix loop, a review that approves or sends the work back with its notes, then the ticket is resolved and the run waits to be merged](https://raw.githubusercontent.com/mkrech/agent-fab/main/docs/implement-ticket.svg)

![thorough-ticket: implement, checks with a fix loop, a review of the acceptance criteria, a review of the code that tries to break the program; if either asks for changes the work goes back with the findings of both, otherwise the ticket is resolved and the run waits to be merged](https://raw.githubusercontent.com/mkrech/agent-fab/main/docs/thorough-ticket.svg)

![versions-ticket: next version, checks with a fix loop where every green check is a version, an audit that asks for the next version until the ticket is done or the time is up](https://raw.githubusercontent.com/mkrech/agent-fab/main/docs/versions-ticket.svg)

![research-ticket: research in the repo and on the web writes one document, a script checks its sources with a fix loop, a review opens every source and approves or sends the work back with its notes, then the ticket is resolved and the run waits to be merged](https://raw.githubusercontent.com/mkrech/agent-fab/main/docs/research-ticket.svg)

![audit-ticket: an audit tries every point of the spec on the finished feature and writes a ticket for each gap, a script checks with a fix loop that no point is left out, a review tries to prove the verdicts wrong and approves or sends the work back with its notes, then the ticket is resolved and the run waits to be merged](https://raw.githubusercontent.com/mkrech/agent-fab/main/docs/audit-ticket.svg)

`agent-fab init` copies all six into `.board/workflows/`, where you adapt them or add your own. Syntax and details: [Workflows](https://github.com/mkrech/agent-fab/blob/main/docs/workflows.md).

## Documentation

| | |
|---|---|
| [Getting started](https://github.com/mkrech/agent-fab/blob/main/docs/getting-started.md) | install, `agent-fab init`, requirements in the repo, pi packages, where worktrees live, files in the repo |
| [The board](https://github.com/mkrech/agent-fab/blob/main/docs/board.md) | all keys, runs in the background (daemon, `agent-fab status`/`stop`/`serve`), updating a run with its base branch, resuming after a restart, status for Herdr |
| [Backlog](https://github.com/mkrech/agent-fab/blob/main/docs/backlog.md) | ticket format, starting and creating tickets, done tickets, from spec to code |
| [Workflows](https://github.com/mkrech/agent-fab/blob/main/docs/workflows.md) | DOT syntax, bundled workflows, imports, checks, versions and time budget, models, pi resources |
| [Pull and merge requests](https://github.com/mkrech/agent-fab/blob/main/docs/pull-requests.md) | delivering runs as PR/MR, CI wait and fix |
| [Sandbox](https://github.com/mkrech/agent-fab/blob/main/docs/sandbox.md) | running runs under srt: setup, closed files and network, what it does not protect against |
| [Autopilot](https://github.com/mkrech/agent-fab/blob/main/docs/autopilot.md) | working through a feature's tickets unattended on a collection branch |
| [Command line](https://github.com/mkrech/agent-fab/blob/main/docs/command-line.md) | the board from the shell, for scripts and cron: start tickets, look at runs, merge, answer and more, with exit codes and JSON |
| [Control from pi](https://github.com/mkrech/agent-fab/blob/main/docs/control-from-pi.md) | the pi extension: board status, answering gates, starting and creating tickets, merging, discarding and cancelling runs from a pi chat |
| [opencode](https://github.com/mkrech/agent-fab/blob/main/docs/opencode.md) | running stages with opencode, and the opencode plugin: board tools, status line and `/board` in opencode |
| [Claude Code](https://github.com/mkrech/agent-fab/blob/main/docs/claude-code.md) | running stages with Claude Code: installation, login, models, permissions, limits and cost (new, and not yet in a sandbox); controlling the board from Claude Code through `CLAUDE.md` and permission rules |
| [Development](https://github.com/mkrech/agent-fab/blob/main/docs/development.md) | architecture, tests, source layout |
| [Decisions](https://github.com/mkrech/agent-fab/blob/main/docs/decisions.md) | where agent-fab differs from Fabro, and why |

## Security

Without a sandbox, which is the default, the agent runs with your normal permissions in the worktree, and command nodes execute shell commands from the workflow. Both can then read and write outside the worktree, e.g. in the home directory. On macOS a [sandbox](https://github.com/mkrech/agent-fab/blob/main/docs/sandbox.md) limits that; it is a set of rules on the same system, not a virtual machine. Only start workflows you trust. The daemon's control socket (`~/.agent-fab/boards`, readable only by your user) can start and merge runs: whoever can use it can run your workflows. The delivery as PR/MR pushes to `origin` and opens requests with your `gh`/`glab` login: after `p` and its confirmation, or automatically in workflows with `pull_request=true`. Isolation (own VM, microVM per run) is described in [docs/ideas.md](https://github.com/mkrech/agent-fab/blob/main/docs/ideas.md).
