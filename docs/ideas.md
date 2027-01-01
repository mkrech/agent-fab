# Ideas for later stages

Collected ideas, not yet implemented. Order without priority.

Done since they were collected: the board's state reachable from pi over a Unix socket (`src/control/`), the daemon per repo with the board as its client (`agent-fab serve`, docs/board.md, "Runs in the background"; the server section below is kept as the history of the idea), tickets from `/to-tickets` as a backlog that start runs (docs/backlog.md), an agent that resolves merge conflicts when a run is brought up to date with its base (`u`, docs/board.md, "Updating a run"), a research workflow (`research-ticket`, docs/backlog.md), and an audit of a whole feature against its spec (`audit-ticket`, docs/backlog.md).

Fabro describes its model as a *dark software factory*: humans define specs, gates and verification, the factory handles the rest. The following stages – server, environments and sandboxes – are steps toward that: away from the local process of the TUI, toward runs that keep running unattended and isolated.

## agent-fab as a server

Done in 0.6 as one daemon per repo (`src/daemon.ts`, `src/control/remote-board.ts`). Before, the runs lived in the process of the TUI: if you quit agent-fab, the pi processes ended too. Still open from this section: one board across several repos, notifications for gates while neither a board nor pi is open, a web view.

### Working on another machine (devbox)

Ways to use agent-fab on a devbox from a laptop, as of 0.6:

| Way | State |
|---|---|
| `ssh -t devbox 'cd ~/code/app && agent-fab'` | works: the runs belong to the devbox's daemon, so a dropped connection or a closed laptop does not end them; the same command reconnects |
| herdr server on the devbox, herdr client on the laptop (see [below](#idea-herdr-as-server-operate-the-board-from-the-client)) | the recommended way: board and pi side by side on the devbox, the panes stay as they are; not yet tested |
| pi on the laptop, the devbox daemon's socket forwarded (`ssh -N -L ~/.agent-fab/boards/devbox-app.sock:<socket on the devbox> devbox`) | should work: the pi extension asks the daemon for everything (runs, gates, backlog, tickets); it cannot start the daemon there; not yet tested |
| the board on the laptop, the socket forwarded | not supported: the board reads the backlog and the workflows from the repo's files and writes new tickets there, and those are on the devbox. It would need the daemon to serve them, the same agent-fab version on both machines and a command that opens the tunnel; not worth it while the ways above cover the need |

### agent-fab in a herdr pane

Run agent-fab in a herdr pane. Since 0.6 the runs keep going without it (they belong to the daemon), but the pane keeps the board itself open: it is back with its view on the next `herdr`, and herdr's agent list shows its status.

Simple: open a tab or pane in herdr and start it there:

```bash
node bin/agent-fab.ts ~/projects/_work/code/demos/calculator-test
```

Via the CLI from within a herdr pane (pane to the right, focus stays):

```bash
herdr pane split --current --direction right --cwd "$PWD" --no-focus   # returns .result.pane.pane_id
herdr pane run <pane-id> "node bin/agent-fab.ts ~/projects/_work/code/demos/calculator-test"
```

Advantages over tmux:

- agent-fab stands next to pi, pier and the other agent panes in the same workspace
- reachable on another machine via a saved SSH profile (`herdr --machine <profile> …`)
- `herdr pane read <pane-id>` can read out the board content, e.g. for scripts or an agent

Check the exact syntax against `herdr --help` or `herdr pane` of the installed version.

Limits: the board is a TUI; a web view would need a server of its own.

### Idea: herdr as server, operate the board from the client

Without code changes to agent-fab: herdr runs as a server on a machine with repos, git, pi and provider login; agent-fab runs there in a pane. A herdr client connects from the laptop via a saved SSH profile.

```
Computer A (server)                        Laptop (client)
┌──────────────────────────────┐   SSH    ┌──────────────────┐
│ herdr server                 │ ◄──────► │ herdr client     │
│  └ Pane: agent-fab            │          │  (SSH profile)   │
│      └ pi + worktrees        │          └──────────────────┘
│ Repos, git, pi + login       │
└──────────────────────────────┘
```

Advantages:

- usable immediately, no programming
- access via SSH, no own API with token
- runs keep running when the laptop is closed (they belong to the daemon on A, not to the pane)
- pi, pier and board in the same workspace on A; pi there reaches the daemon directly, announces its gates and starts it when needed
- the board reports its state to the terminal it runs in, herdr: gates should show as "needs you" in the client's agent list (depends on herdr passing the panes' status on; not yet tested)

Limits:

- screen access only: no web view, no board across multiple repos
- the herdr server must run on A, compatible herdr versions on both sides; setup per `herdr machine --help` (not yet tested)
- machine A must be approved for internal repos

With the daemon of 0.6 this is the recommended way to work on a devbox; see [Working on another machine](#working-on-another-machine-devbox) for the others.

### Idea: show agent-fab as an agent in herdr

Observation: if agent-fab runs in a herdr pane, it does not appear (or only flickers as "pi · idle") in herdr's agent list, even though runs are working. Suspected cause: `node bin/agent-fab.ts` runs in the pane, not an agent recognized by herdr; the pi processes of the runs are background child processes on pipes (RPC), without their own UI, and are opened and closed per stage. herdr's detection has not been checked.

Checked (herdr 0.9.5, [integration docs](https://github.com/herdrdev/herdr/blob/master/docs/versions/0.8.0/website/src/content/docs/integrations.mdx)): herdr explicitly supports custom agents ("Integrate your own agent") without them having to be built into herdr. A process in the pane inherits `HERDR_ENV`, `HERDR_PANE_ID`, `HERDR_BIN_PATH` and `HERDR_SOCKET_PATH` and reports its state itself:

```bash
"$HERDR_BIN_PATH" pane report-agent "$HERDR_PANE_ID" --source custom:agent-fab --agent agent-fab \
  --state working|idle|blocked [--message "…"] [--seq N]
"$HERDR_BIN_PATH" pane report-metadata "$HERDR_PANE_ID" --source custom:agent-fab --agent agent-fab \
  --title "agent-fab · calculator-test" --token summary="2 running · 1 waiting"
"$HERDR_BIN_PATH" pane release-agent "$HERDR_PANE_ID" --source custom:agent-fab --agent agent-fab   # on exit
"$HERDR_BIN_PATH" notification show "Gate open" --body "Accept plan?" --sound request
```

It also works directly via the socket (`pane.report_agent`, `pane.report_agent_session`, `pane.release_agent`). This makes agent-fab itself the status source of the pane, like the integrations of OMP, OpenCode or Kimi.

Implementation in agent-fab (small, one module `src/board/herdr.ts`):

- [ ] only active when `HERDR_ENV=1` and the variables are set; otherwise no-op, errors never fatal
- [ ] derive state from all runs: a gate or pi dialog open → `blocked` with `--message` (run and question); otherwise a run working → `working`; otherwise `idle`
- [ ] report only on change, with increasing `--seq`
- [ ] `report-metadata`: title with repo, token `summary` with "n running · n waiting"
- [ ] notification on a newly opened gate and on a finished run (`--sound request` or `done`), switchable
- [ ] `release-agent` on exit
- [ ] start child processes (pi, checks) without `HERDR_*` variables: otherwise a later-installed herdr-pi integration (`herdr integration install pi`) would report the same pane as its own agent in every run-pi and overwrite agent-fab's status
- [ ] check with `herdr agent list`, `herdr agent get "$HERDR_PANE_ID"`, `herdr agent explain <pane> --json` (full status authority shows there)

Your state: `herdr integration status` reports the pi integration as not installed; Claude Code and Copilot are "outdated".

Fallback without herdr: set the window title via OSC, e.g. `agent-fab · 1 running · 1 waiting`.

### Daemon and TUI as client (done in 0.6)

Decided and built: one daemon per repo (`agent-fab serve`, started on demand). The daemon owns the runs; the board asks it for their state and sends it every action, but still reads the backlog and the workflows from the repo's files, which is why a board on another machine is not supported. Gates while no board is open: the pi extension announces them, and starts the daemon of its repo when needed. What follows is the idea as it was written before.

| Part | Task |
|---|---|
| `agent-fab serve` | RunManager, runner, pi processes and state. Runs permanently, per repo or for several repos |
| local API | Unix socket or HTTP on `127.0.0.1`, events via SSE or WebSocket |
| `agent-fab` (TUI) | only connects and displays |

Benefits:

- runs survive closing the TUI
- multiple clients at once (several terminals, later a web UI like Fabro)
- one instance per repo (the lock `.board/lock` already keeps a second board away)
- one board across several repos
- answer gates remotely (via SSH tunnel)

Approach: the `RunManager` already has `list`, `get`, `createRun`, `answer`, `steer`, `cancel`, `merge`, `discard`, `diff` and `subscribe`. This largely matches the API endpoints. New would be the server layer, a client for the TUI and streaming the logs. Estimated one to two days.

Security:

- the API can start pi, run shell commands from workflows and merge. Whoever reaches it can execute code on the machine.
- only Unix socket or `127.0.0.1`, access from outside via SSH tunnel
- with HTTP additionally a token
- do not expose it openly to the network; for internal repos only operate on approved machines

Findings from a closer look (thought experiment, nothing built):

- the TUI already talks to the rest only through `RunManager` (about 20 methods plus `subscribe`); a `RemoteRunManager` with the same interface would leave views and dialogs almost unchanged
- protocol: JSON-RPC, one JSON message per line on a Unix socket (e.g. `.board/sock`), as agent-fab already talks to pi (`src/exec/pi-rpc.ts`); requests are the manager methods, plus an event stream of state changes and log lines for the watch view
- today `shutdown()` cancels running runs and marks them interrupted; they can be resumed, but the running pi session is gone. This is the main gain of a daemon
- `get()` returns the runner object, not only data; the client interface must become pure data
- new work besides the transport: starting the daemon on demand, detecting a stale socket after a crash, a protocol version check between client and server, errors sent back over the wire
- estimate: roughly 500 to 800 lines plus tests

Questions to decide first, because they shape the rest:

1. **One daemon per repo or per machine?** Per repo is close to today's lock and a small step. Per machine gives one board across all repos, but has to manage worktrees, locks and sessions of several repos.
2. **Who owns the state?** Today the run file is both storage and interface (a Herdr mod would read it too). With a daemon it would be the only source, and the file only a backup for restarts. This decides whether clients may read files or only ask the daemon.
3. **What happens to open questions when no client is connected?** A gate simply waits until you reconnect. Better: a notification (Herdr toast, macOS). This is where a daemon really pays off: runs keep going, and you are only called when you are needed.

If a Herdr mod is built (see [Workflow graph](#workflow-graph)), build the daemon first: the mod then listens to events instead of watching files.

## Workflow graph

Seeing a workflow as a picture: to understand and write workflows, and live during a run (which nodes are done, running, waiting, failed; sub-workflows as frames; visit counts like `verify ×2`).

### Step 1: `agent-fab graph`

- `agent-fab graph <workflow>` prints the expanded workflow as DOT: sub-workflows as `subgraph cluster_<house>`, node IDs as in the run file. Viewable with Graphviz, e.g. `agent-fab graph wf.dot | dot -Tpng | kitten icat` in Ghostty or Kitty
- `agent-fab graph --json` computes the layout itself and prints nodes with positions, edges and frames. agent-fab's workflows are simple: a top-down chain ranked by depth (back edges ignored), loop nodes like `fixup` or `fix_ci` in a side column, back edges as arcs at the edge, sub-workflows as frames around their rows. About 100 to 150 lines, no dependency, deterministic and testable. Limit: many parallel branches that join again (crossing minimization is what Graphviz does better); check how branched `bugfix` and `create-plan` are
- about 50 lines for DOT, plus the layout for `--json`

### Step 2: live view as a Herdr mod

Herdr-app mods are panels beside the terminals, written in JavaScript with gpui-kit and drawn natively (no web view). [herdr-powertools](https://github.com/stefanoginella/herdr-powertools) draws a Git graph with the same building blocks a workflow graph needs:

- boxes as absolutely positioned `div()`s, edges with `PathBuilder` (lines, Bézier curves) and `window.paint_path`
- `watchFolder(".board/runs")` in a loop for live updates, `exec` to run `agent-fab graph --json` once per workflow, `theme()` for colors that follow the Herdr theme

Sketch: `mod.json` with `"place": "right"`; `main.js` reads the newest run file, takes the layout from `agent-fab graph --json` and colors nodes by status (done, running, waiting, failed, not reached), highlights the last taken edge and draws sub-workflows as frames. The layout lives in agent-fab (TypeScript, tested), the mod only draws. Unverified: how text goes into a `div`, the exact `exec` result and `cubic_bezier_to` argument order, scaling to the panel width; check with `herdr-app check` and the type files `gpui-kit.d.ts` and `herdr.d.ts`.

### Alternatives considered

- **Browser page** (`agent-fab graph --live`, `node:http` plus SSE, Graphviz layout once, only colors change): clickable nodes and one tab per run, but a server of its own and a separate window
- **Image in the TUI** via the Kitty graphics protocol (Ghostty, Kitty, WezTerm) or iTerm2: OpenTUI knows the Kitty protocol and whether the terminal does. Kitty accepts only PNG and raw pixels, not SVG, so Graphviz (`dot -Tpng`) is required; image lines cannot sit inside the framed boxes of the views and need a full-screen view of their own; only one run at a time
- **Not chosen for now:** the detail view already shows the same information as a list. A graph mainly helps when writing and understanding workflows, less while watching a run

## Environments and sandboxes (modeled on Fabro)

Today every run runs without isolation in a worktree on the host (corresponds to Fabro's `local`). pi and command nodes have the user's permissions.

### Fabro as a model

Fabro separates **environment** (named configuration: provider, image, resources, network, lifetime, environment variables) from **sandbox** (the concrete instance per run), see [Fabro Environments](https://docs.fabro.sh/execution/environments.md).

| Provider | Isolation | Network |
|---|---|---|
| `local` | none, only for trusted workflows | only `allow_all`; blocking is an error |
| `docker` | container | `allow_all` or `block` |
| `daytona` | cloud sandbox | additionally `cidr_allow_list` |

Important principle: if a provider cannot enforce a network rule, the run aborts with an error instead of starting unprotected. Secrets are injected only shortly before the start and not stored.

### Idea for agent-fab

Environment per repo or workflow, e.g. `.board/environments.toml` or as a graph attribute:

| Environment | Implementation | Limit |
|---|---|---|
| `local` | as today | none |
| `vm` | agent-fab and runs run in their own VM (Lima, Tart, UTM), access via herdr | VM against the host, runs among each other only via worktree |
| `box` | one microVM per run; worktree mounted or cloned; `pi --mode rpc` and checks via `exec` | own kernel per run |

For `box`, agent-fab only needs a wrapper for the pi command (`--pi`) and one for command nodes (`runShell`), as long as the wrapper passes stdin/stdout through for RPC. git (commit, merge, push) stays on the host, so no SSH keys in the sandbox.

### Evaluated options

| Option | Type | Network rules | Mac | Assessment |
|---|---|---|---|---|
| Docker | container, shared kernel | on/off | via VM | separates environments, but is not a sandbox |
| Seatbelt (`sandbox-exec`) | process sandbox | on/off | yes | protection against accidents, not against targeted attacks; marked deprecated by Apple |
| Lima VM | VM with its own kernel | firewall in the VM | yes (`vz`), Linux (`qemu`/KVM) | simplest strong boundary; disable default mounts and port forwarding (`mounts: []`) |
| [BoxLite](https://github.com/boxlite-ai/boxlite) | microVM per box, OCI images, without daemon | on/off | yes (Hypervisor.framework) | best candidate for a box per run; check TypeScript binding and stdio passthrough |
| Apple `container` | container in its own lightweight VM | – | from macOS 26 | alternative to BoxLite, untested |
| [OpenShell](https://build.nvidia.com/playbooks/openshell/overview) (NVIDIA) | hardened container (K3s in Docker) | **per destination and program**, LLM routing | yes, with Docker | provides the missing network rules; alpha; RPC via stdin/stdout unclear |
| [Sandcastle](https://github.com/mattpocock/sandcastle) | library for Seatbelt, bwrap, Docker, cloud microVMs | per provider | yes | uses `pi -p` instead of RPC, i.e. no steer and no gates; rather for cloud sandboxes |
| Firecracker, Kata, gVisor | microVM or userspace kernel | depending on setup | Linux only | on a Linux server the most mature variant |

### What a sandbox does not solve

- data leakage over the network (pi needs the LLM): only network rules help
- misuse of the credentials in the sandbox: put as little in as possible, no push right
- damage within the allowed scope (weakening tests, backdoors): review, checks and gates before the merge

### Order

1. Now: Lima VM with herdr (one boundary for all runs)
2. Then: BoxLite per run in the VM, manual test with `pi --mode rpc` and `get_state` over stdin
3. If network rules are needed: OpenShell in the VM or an egress proxy

## Other agents via ACP (Kiro CLI, OpenCode, …)

Today pi is the only agent. Kiro and OpenCode can both run as an [ACP](https://agentclientprotocol.com) agent (JSON-RPC over stdin/stdout): `kiro-cli acp` ([Kiro docs](https://kiro.dev/docs/cli/acp/)), `opencode acp` ([OpenCode docs](https://opencode.ai/docs/cli/acp/)). A general ACP runner would cover both and further ACP agents (Gemini CLI, Claude Code or Codex via adapters).

Syntax as in Fabro (`backend`, `acp.command`), per graph or node:

```dot
graph [goal="{{ inputs.task }}", backend="acp", acp.command="kiro-cli acp"]
review [prompt="…", backend="acp", acp.command="opencode acp"]
```

Without `backend`, pi stays the default. Today the validation rejects `backend="acp"`.

To build:

| Part | Effort |
|---|---|
| ACP client: `initialize`, `session/new`, `session/prompt`, `session/update`, `session/cancel` (SDK `@agentclientprotocol/sdk`) | medium |
| `LlmSession` for it (the interface in `src/engine/types.ts` is already agent-neutral) | low |
| live log from `session/update` (text, tool calls, file changes) | low |
| `session/request_permission` as a question on the run's line (like pi extension dialogs) | low |
| validation, docs, tests with a fake ACP agent | low |

Estimated one to two days.

Differences from pi:

| Feature | with ACP |
|---|---|
| watch, cancel, gates, routing JSON, threads | as in pi |
| steer in the middle of a stage | no ACP counterpart; reimplementation: cancel and restart with the message |
| follow-up | as the next prompt after the stage ends |
| model from the stylesheet | only if the agent offers model selection via ACP, otherwise via arguments in `acp.command` |
| tokens and costs | usually not reported ("cost ?") |
| prompt nodes without tools (`tab`) | no general counterpart; as in Fabro only for agent nodes |
| `pi.extensions`, `pi.skills`, `pi.mcp` | not applicable; agents have their own mechanisms (e.g. `kiro-cli` with `--agent`) |

Distinction: Kiro via pi already exists (`pi-provider-kiro`: pi is the agent, Kiro provides the model). With `kiro-cli acp`, Kiro's own agent would run with its tools, agent profiles and hooks.

Workaround without ACP: `opencode run "…"` or `kiro-cli chat --no-interactive "…"` as a one-shot call per stage, without live stream, steer and threads.

First step: a manual test whether the installed versions offer `acp` and which methods they support (`initialize`, a short prompt over stdin).

## More ticket workflows

Every run has a ticket, so a new workflow takes one, too. Each one more makes the choice in the dialog of `s` harder: it has to do something the others cannot, not be a variant of one.

### `architecture-ticket`: document the architecture with arc42

[arc42](https://arc42.org) has a fixed outline of 12 sections, which a workflow can work through and check:

```
start → read → questions (gate) → write → checks ⇄ fix → review → resolve → exit
```

1. **Read:** collect facts from the code, each with the file that proves it
2. **Questions:** ask in one go what the code cannot answer; what stays unanswered is marked as open in the document
3. **Write:** `docs/architecture/` with Mermaid diagrams, short; sections without content are left out
4. **Checks:** a script finds files and links that do not exist, and text left over from the template
5. **Review:** compares each statement with the code

| The code shows | Only the user knows |
|---|---|
| context and interfaces (3), building blocks (5), runtime (6), deployment (7), crosscutting concepts (8), technical debt (11), glossary (12) | goals and stakeholders (1), constraints (2), the reasons for the strategy and the decisions (4, 9), quality goals (10), which risks matter (11) |

Without the questions a model invents the right column, and it sounds convincing.

- **Update:** run again after a feature, it looks only at what changed since and brings those sections up to date. `implement` and the code review could read the document and keep to it
- **Limits:** not worth it for small projects; in an autopilot pass the questions wait for an answer
- **First trial:** agent-fab itself, where `decisions.md` and `architecture.svg` show whether the result is right

### `experiment-ticket`: improve a number overnight

After [autoresearch](https://github.com/karpathy/autoresearch) by Andrej Karpathy: an agent changes the code, measures, keeps the change if the number got better, drops it if not, and goes on until it is stopped. There it is the training of a small language model with five minutes per experiment; it fits everything with one number to improve: run time, memory, package size, the hit rate of a prompt.

```
start → measure (baseline) → idea → checks → measure → better? keep as version : restore → idea …
```

- **What is there:** `versions-ticket` has the time budget, a version for every success, the stop (`f`) and the merge of the last version (`m`)
- **What is missing:** a script stage that compares with the best value so far and restores the files of the last version when it is not better, and the log of all experiments (value, kept or dropped, what was tried) that the next idea starts from
- **What to take over:** measure the present state first; each measurement takes equally long; the measuring script is out of bounds for the agent, or it improves the measurement instead of the program; a tiny gain is not worth ugly code, and the same value with less code is a gain
- **Different here:** the checks must stay green, and it ends with the budget instead of never
- **Open:** numbers vary from run to run, so it needs several measurements and a smallest difference that counts. While a run with a local model computes on the same machine, run times are worth little

### `bugfix-ticket`: prove the bug first

Write a test that shows the bug, let a script check that it fails, then fix until everything is green. So no bug is "fixed" that never existed, and the test stays. (A `bugfix` without a ticket existed until 0.15.)

### Looked at in Fabro

| Workflow | What it does | Assessment |
|---|---|---|
| `patch-cves` | goes through Dependabot alerts and opens PRs | needs a schedule, see [Scheduler](#scheduler) |
| `pr-simplify` | simplifies the code of a PR afterwards | rather a stage in a workflow than one of its own |
| [Semantic Port](https://docs.fabro.sh/examples/semantic-port.md) | carries the commits of one repo over to another language | only for projects kept in two languages |
| `goal` | works until an audit finds the goal met | `versions-ticket` does this |
| `implement-plan`, [REPL Handoff](https://docs.fabro.sh/examples/repl-handoff.md) | implements a plan made in the chat | here the chat cuts tickets from it |
| Parallel Review, Ensemble | several models at once | needs parallel nodes, see below |

## MCP server

`agent-fab mcp`: the board tools for every agent that speaks MCP (Claude Code, Codex, Cursor, …), with one line of configuration instead of a plugin per agent.

- **What is there:** the tools are written once in `src/control/board-tools.ts`, their descriptions and schemas in `plugin-shared/board-tools.ts` (`BOARD_TOOLS`), and know nothing of pi or opencode. The server passes them on over stdio; the daemon does the work as before
- **Confirming:** every tool that changes something asks the person through a `confirm` function the integration provides. MCP has elicitation for that, but not every client supports it. Without it, such a tool refuses, as it does today in a session that cannot ask; relying on the client's own permission prompt has to be switched on explicitly, since many people allow tools for good
- **Does not replace the plugins:** the footer, the message about a new question and `/board` in pi and opencode are not tools. MCP would be for the agents that have no plugin
- **Not for runs:** an agent in a run must not steer the board it runs on; the plugins keep out of runs, and the server has to as well
- **Cost:** 19 tool descriptions are in the agent's context all the time. A smaller set (status, start, create, answer, log, diff) may do
- **Or the [command line](command-line.md):** an agent with a shell can use that without any setup. MCP is for agents without a shell, or where its schemas and confirmations pay

## Scheduler

Start work at a time instead of by hand. Two uses:

- **Once, later:** the autopilot over a feature at 22:00, when nobody else needs the model server
- **Again and again:** look for outdated or vulnerable dependencies every Monday, an `audit-ticket` before each release, `architecture-ticket` once a month, `experiment-ticket` every night

Every run has a ticket, so a recurring job is a ticket template: when it is due, the daemon writes a new ticket from it (title with the date), commits it and starts it. Its result waits on the board as any other, and nothing is merged by itself.

```
# .board/schedules/dependencies.md
**Every:** monday 06:00
**Workflow:** research-ticket
```

- **Where it runs:** in the daemon, which already lives on without a board. It stops when idle today; with a schedule it has to stay, or the system starts it (launchd, systemd timer)
- **Sleep:** a sleeping Mac starts nothing. What was missed runs once after waking up, not once for each time missed, and only if it is not too late for it (a night run should not start at 9:00)
- **No pile-up:** nothing new starts while the last run of the same schedule is still going or waits to be merged
- **Limits:** a time budget and a largest number of runs, as in an autopilot pass: nobody is watching
- **Seen on the board:** what is planned next, the last result, and a key to pause a schedule
- **What there is:** cron or launchd can start a ticket or a pass with the [command line](command-line.md#at-a-fixed-time). See first whether that is enough; what it lacks is the ticket from a template, and the plan on the board

## Skill for changing workflows

A pi skill that safely changes or creates workflow graphs:

```
/skill:agent-fab-workflow In implement-ticket, insert a research stage at the start
```

Flow the skill prescribes:

1. Read existing workflows in `.board/workflows/` (otherwise a template from `examples/workflows/`)
2. Ask briefly on ambiguities (e.g. gate afterwards? result as a file?)
3. Show the planned flow as an ASCII sketch, only write after OK:
   ```
   start → research → implement → checks ⇄ fix → review → resolve → exit
   ```
4. Change the file, run `agent-fab check`, fix errors until green
5. Show the diff, commit only after asking

Knowledge in the skill (references to `docs/workflows.md` and `docs/decisions.md`):

- supported DOT subset, node types, attributes, conditions, unsupported types
- conventions: exactly one start and exit, `thread_id` only with `fidelity="full"`, fix loops with `max_node_visits`, gate labels with shorthand (`[A]`), checks via `.board/check.sh`
- limits: active runs keep their graph; files a run needs in the worktree must be committed

Location in the agent-fab repo, detected by pi without a manifest:

```
agent-fab/skills/agent-fab-workflow/SKILL.md
```

Install then with `pi install ./agent-fab`.

Extensions:

- **Generate a workflow from a description:** "workflow with research, two reviews and a gate before the merge"
- **Workflow retro:** evaluate `.board/runs/<id>.json` and suggest changes (e.g. "checks needed 3 rounds, raise `max_node_visits`?")

## Autopilot with steering

Today the autopilot works through a feature's tickets as they were written at the start. Nobody looks at the whole until the audit at the end. In practice the plan changes on the way: a trial shows that the next tickets have to be cut differently, two tickets turn out to be one, a gap shows up that the spec covers and no ticket does.

Two modes, chosen when a pass starts:

- **Fixed** (as today, the default): the tickets run as they are.
- **Steered:** after each ticket, before the next one starts, an agent (the coach) compares the feature with its spec and adjusts the course. The person can steer, too: a message to the pass, such as "16 first, leave 18 out", reaches the coach before the next ticket, as `s` reaches an agent today.

What the coach does after a ticket:

- Check whether the ticket holds what it promises. If something serious is missing, the run goes back before others build on it.
- Compare what is left with the spec: tickets that are outdated, double, too big or missing, their order and their workflow. It changes the tickets on the pass's collection branch and says why.
- Write decisions and their reasons into a short notes file of the feature, so that the next round knows them.

Rules:

- `main` stays with the person: one merge at the end, with the changes to the plan as a list on top.
- New work only when the spec asks for it. Everything else goes on a list of ideas; otherwise a feature never gets done.
- The spec itself, dropping a ticket the spec needs, and costs that run away are for the person. Such a question is put aside, and tickets that do not depend on it go on.
- The coach tries things out instead of retelling what a run says about itself, and it is not the model that built.

Order: first the coach as a workflow of its own, like `audit-ticket`, whose proposals are looked at with `D` and taken with `m`; no new code. Only when they are good does the autopilot call it. Before that, try it on the history of a finished feature: would it have proposed what was done then?

Close to it, and without a model: tell the person when a run is stuck (a stage silent for long, the same tests red twice, a third round of reviews, unusual costs), and a short report before the merge.

## Further ideas from the tests

- **Resume runs after a restart** instead of marking them "interrupted" (reopen the pi session).
- **Parallel nodes** (`component` / `tripleoctagon`), e.g. several research or review stages at once. Looked at for the two reviews of `thorough-ticket` and set aside, they stay one after the other:
  - With one model server it would have saved about 6 of 46 minutes; fewer rounds save more.
  - Reviews do not only read: they start the program and break code to try the tests. Side by side in one worktree they would disturb each other.
  - A write ban on the worktree and its `.git` worked with opencode and pi under `sandbox-exec`, but only on macOS; Linux needs bubblewrap (not tried). Tools that write into the project (caches, builds) fail under it. opencode's own `edit` permission does not stop the shell from writing.
- **Wait for subagents:** opencode always runs its subagents in the background, pi did so in the trial. agent-fab takes the agent's answer as the end of the stage, before their results are in; the bundled workflows use none.
