# Development

How agent-fab is built and how to work on it.

## Architecture

![agent-fab architecture](architecture.svg)

The RunManager loads the workflow, creates the worktree and starts a `WorkflowRunner` per run. The TUI and the control socket (`src/control/`, clients: the `agent-fab` command, and through it the plugins in `extension/` and `opencode-plugin/`) both act on the same RunManager, which also reads the backlog (`src/board/backlog.ts`). In the daemon, the `AutoPilot` (`src/board/auto.ts`) drives autopilot passes from the RunManager's changes: it starts a ticket's run on the pass's collection branch, merges it when it succeeded and starts the next. The runner does not know `src/exec/`. It works only against the `Executors` interface from `engine/types.ts`, which the RunManager passes in: normally `createLocalExecutors` (the agent backend, shell, git), in demo mode simulated executors from `src/demo.ts`. The agent backend (`AgentBackend` in `engine/types.ts`) runs the agent and prompt nodes: it opens sessions, reading its own node attributes from them (`LlmSessionOptions.attrs`), takes back the resume tokens it reported (and ignores others), and checks models. There are three: pi (`src/exec/pi-backend.ts`: pi over RPC, `pi.extensions`/`pi.skills`/`pi.mcp`), opencode and Claude Code, both through a generic ACP backend (`src/exec/acp.ts`: `createAcpBackend`, one agent process per session speaking ACP version 1 over stdio); `src/exec/agents.ts` lists the built-in ones. The RunManager takes a list through `ManagerOptions.backends` (the first is the default); the executors pick a node's backend by its `agent` attribute (`pickBackend` in `src/exec/local.ts`), and the RunManager checks workflows against the list (`validateAgents`).

### Sandboxes

Every process of a run — pi, opencode, Claude Code and command stages — starts through the small interface in `src/exec/sandbox.ts`; no other module in `src/exec/` starts an agent or a command stage. The interface is independent of the engine and the workflows:

- `SandboxProvider` is a kind of sandbox, e.g. `none` or `srt`. Its `open(run)` returns the `Sandbox` of a run (`{ id, worktree }`, plus `repo`, private `home` and `tmpdir`, `sandboxEnv` and `sandboxRead` for any provider other than `none`), or finds it again after a restart; `remove(run)` removes it when the run is merged or discarded (the manager removes the run's private home and temporary directory). `unavailable()` says why the provider cannot be used on this machine, if it cannot, and `id` names it in configuration and on the board.
- `Sandbox` has `cwd`, the run's working directory as its processes see it, optional `home` and `tmpdir` for sandboxed runs, and `spawn(command, args, options)`. The spawned `SandboxProcess` has `stdin`, `stdout`, `stderr` and `exit` (and `exited`, which reports the process itself ending without waiting for descendants that keep its streams open); standard input stays open as a pipe for the whole conversation so an agent can be steered and asked questions, or with `stdin: "none"` the process gets `/dev/null` as command stages do. `stop()` ends the process and everything it started. A provider decides which environment variables of the host reach its processes; the caller passes only the variables for the run. `sandboxEnvironment` in `src/exec/sandbox.ts` builds the environment of a sandboxed run: agent-fab's own variables, `SANDBOX_BASE_ENV`, the names in `sandboxEnv` and private `HOME`/`TMPDIR`/`XDG_*`; `ensurePrivateRunDirs`/`removePrivateRunDirs` create and remove the private directories, and `src/exec/agent-sandbox.ts` prepares agent settings copies, links and read paths (`AgentBackend.sandboxRead`/`prepareSandbox`). `none` keeps the daemon's environment and home.

`none` is the default provider and keeps today's behaviour: the run's processes run with the daemon's permissions and environment, in the worktree, and `stop()` ends the whole process group with the same grace period as before. Contract tests in `test/sandbox.test.ts` describe what every provider has to do (a long conversation over standard input and output, large output, exit codes, working directory, environment, stopping child processes, and two sandboxes side by side). A new provider adds one module, passes those contract tests and gets an entry in the list of providers.

Git of a run runs through `GitTarget` (`src/exec/git.ts`): for `none` it runs on the host in the worktree as before; for a sandboxed run, commands touching the worktree (checkpoint, `HEAD`, merge in progress, diff and diff size, merge abort) run through `sandbox.spawn("git", ...)`, while host git works only in the main repo on the run's branch `run/<id>` (diff, diff size, base check, merge, discard) and creates version tags there for a commit of the branch. Changes not committed yet are committed in the sandbox before a diff or merge needs them. `SandboxRun.git` (`sandboxGitPaths`) tells the provider which paths in the main repo's `.git` the run may write to (`objects`, `refs/heads/run`, `logs/refs/heads/run`, its worktree's git dir without `gitdir`, `commondir` and `config.worktree`) and which stay read-only (the worktree's `.git` file and those three files). `sandboxEnvironment` adds `GIT_CONFIG_*` with `gc.auto=0` and `maintenance.auto=false` to every process of a sandboxed run, and agent-fab's sandbox git commands pass the same. Merging a sandboxed run disables the repo's hooks and `core.fsmonitor` on the host and names the hooks left out; hooks and `core.fsmonitor` are also off for host checkouts and delivery pushes of passes with sandboxed runs. Filters are not neutralized: `sandboxFilterBlocker` reads the configured `filter.*.clean`/`smudge`/`process`, `merge.*.driver`, `diff.*.command`/`textconv` and `diff.external` programs from all git config levels, allows only plain `git-lfs`, `git lfs` or `git-crypt` commands or driver names listed in `.board/config.json` `sandboxFilters`, and refuses unknown programs or unreadable config at run start, before merge, update, delivery and before a pass creates a worktree; allowed filters run normally everywhere. A reftable repo is refused for any provider but `none`. `RunManager` and `AutoPilot` read a sandboxed run's files only from its branch in the main repo, never from its worktree.

## Working on agent-fab

From a checkout of this repo: `npm install`, then `node bin/agent-fab.ts` instead of `agent-fab` (or `npm link` for the command, which then runs the sources), and `pi install ./agent-fab` for the extension.

```bash
npm test                    # on Node: parser, engine, workflows, scripts and merges with real git, backlog, update, control socket, extension, TUI views; the screen (test/ui/)
npm run coverage            # the tests with a coverage report for the sources (lines, branches, functions, uncovered lines): the screen included
npm run typecheck           # tsc
npm run lint                # Biome, a few rules only (biome.json): floating promises, unused imports and variables, let without a type
npm run build               # tsc into dist/, for the published package (npm pack and npm publish run it)
node scripts/snapshot.ts    # render the TUI headless with demo data as text
node scripts/pi-smoke.ts    # verify the real pi RPC connection (few tokens), further pi arguments possible
node scripts/acp-smoke.ts [dir] [provider/model]   # verify opencode over ACP step by step (few tokens); trace in dir/acp-trace.log
node scripts/e2e.ts         # a ticket with quick-ticket and real pi in a throwaway repo
```

| Path | Content |
|---|---|
| `src/dot/parse.ts` | DOT parser for the supported subset |
| `src/workflow/` | loading (incl. `@file` and the attached delivery and update), model, validation, conditions, edge selection, stylesheet, templates, human gates, routing JSON, pi resources |
| `src/engine/runner.ts` | execution of a run |
| `opencode-plugin/` | opencode plugin: the board tools and their permissions (`server.ts`), status line, notices and `/board` (`tui.tsx`, its logic in `tui-logic.ts`) |
| `plugin-shared/` | what a plugin needs, without anything from `src/` (a test sees to that): the names, descriptions and parameters of the board tools (`board-tools.ts`), and how to reach agent-fab through its command (`agent-fab.ts`): `agent-fab tool` for a tool, `agent-fab watch` for the status line, and which shell commands to ask about |
| `src/exec/` | the sandbox interface and `none` provider (`sandbox.ts`), the `srt` provider (`srt.ts`: Anthropic Sandbox Runtime, settings and rules), private directories, pi backend and its RPC client, shell, git (worktrees, merge with conflict and collision checks) |
| `src/board/` | RunManager (worktrees, state, logs, base check, model check), where a run stands, lock, templates for `check.sh`, backlog (tickets, creating them) |
| `src/tui/` | the board without a screen: a small core (`app.ts`) and a module for each view, drawing lines of text with colours; plain TypeScript, tested on Node (layout below) |
| `src/ui/` | the screen, drawn with [OpenTUI](https://opentui.com): shows what `src/tui/` draws, and the live log and diffs with OpenTUI's own elements; keys, mouse, pasted text. A process of its own on Node with `node:ffi`, which talks to the daemon through the control socket; tested in `test/ui/` |
| `src/ui-process.ts` | starts the board's process (Node with FFI; OpenTUI's library for musl where there is no glibc), passes signals on and restores the terminal if that process dies |
| `src/control/` | control socket: protocol, server (in the process with the runs), client; and what the board tools do (`board-tools.ts`), for the command line and for `agent-fab tool` (`tool-call.ts`) |
| `bin/agent-fab.js` | the `agent-fab` command: runs `dist/` when installed from npm (Node strips no types under `node_modules`), the sources in a checkout |
| `extension/` | pi extension: `board_status`, `board_answer`, `board_start_ticket`, `board_create_ticket`, `board_merge`, `board_discard`, `board_cancel`, `board_diff`, `board_log`, `board_update`, `board_resume`, `board_return`, `board_steer`, `board_deliver`, `board_auto_start`, `board_auto_stop`, `board_auto_resume`, `board_auto_merge`, `board_auto_deliver`, `board_auto_discard`, `/board`, footer and notifications |
| `scripts/new-repo.sh` | older script version of `agent-fab init --yes` for a checkout (`scripts/new-repo.sh ~/calc --python`) |
| `examples/workflows/` | example workflows, `prompts/`, `scripts/` and the building blocks `lib/deliver-pr.dot` (delivery) and `lib/update.dot` (update with the base) |
| `docs/` | the documentation (linked from the README), `decisions.md` (deviations from Fabro), `ideas.md` (ideas without order), `architecture.svg`, `implement-ticket.svg`, `thorough-ticket.svg` and `versions-ticket.svg` (drawings in the README: change them with the workflow) |

### The board's TUI (`src/tui/`)

`app.ts` is the core: it keeps the shared state (`view`, `dialog`, selection, messages), renders the screen, handles mouse and pasted text, and passes keys on to the view modules. The modules never import `app.ts`; what they need comes through the small `BoardHost` interface in `host.ts`, and `view-types.ts` holds the view union and the terminal, pane and screen types.

| Module | What it holds |
|---|---|
| `list-view.ts`, `list-state.ts`, `list-input.ts` | the list's lines, state and keys: selection, folds, checks, filter, a new ticket and starting a ticket or pass |
| `detail-view.ts` | the details of a run and their keys |
| `watch-view.ts` | the live log and the saved log of a finished run, sharing their scrolling, with their keys |
| `diff-view.ts` | the diff and its keys |
| `ticket-view.ts` | the ticket view, its keys, and starting its run |
| `autopilot-view.ts` | the autopilot overview, its keys and pass actions |
| `run-actions.ts` | the questions several views share before merge, update, delivery, return with notes, discard and resume, and resume at start, quit and stop |
| `run-keys.ts` | the run keys the list and the details share, passed on to the actions in `run-actions.ts` |
| `dialogs.ts`, `draw.ts`, `markdown.ts`, `plan-view.ts`, `run-status.ts`, `scroll.ts`, `header.ts`, `terminal-text.ts`, `input.ts`, `keys.ts` | dialogs, drawing, Markdown, plans, status lines, scrolling, header, text and keys |
| `board-status.ts` | the board's status and title for the terminal |
