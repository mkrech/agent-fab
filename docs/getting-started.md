# Getting started

Setting up a repo for agent-fab, what it needs, and where its files go.

## Install

You need Node ≥ 26.4, git ≥ 2.38 (for `git merge-tree --write-tree`), and a configured pi (`pi` in PATH; another command with `--pi <command>` or `AGENT_FAB_PI`), or opencode instead, or Claude Code (`agent-fab --agent opencode` or `--agent claude`; see [Agent per run or node](workflows.md#agent-per-run-or-node) and [Claude Code](claude-code.md)).

```bash
npm install -g agent-fab           # the agent-fab command
pi install npm:agent-fab           # optional: control running boards from pi, see Control from pi

agent-fab --demo                   # look around first: simulated runs, no pi, no tokens
```

The board is drawn with [OpenTUI](https://opentui.com) in a process of its own on the same Node, through Node's foreign function interface (`node:ffi`, from 26.4 on). Node calls that interface experimental; agent-fab turns it on for the board and keeps the warning about it off the screen.

## Your first project

```bash
agent-fab init ~/calc              # set up the repo step by step (creates it if needed)
agent-fab ~/calc                   # open the board
```

`agent-fab init` walks through the setup and asks before it changes anything:

```
1. Git repository
  ? No git repository in /Users/you/calc. Create one there? [Y/n]
  ? Project type for the skeleton (project file, README, .gitignore)
    1) node  2) python  3) plain (default): 2
  created: /Users/you/calc (branch main, python skeleton, first commit)
2. agent-fab files
  ? Run ruff in the checks (real errors only, no style rules)? [Y/n]
  .board/workflows/: 19 file(s) created
  .board/check.sh: created (template for python, with ruff)
3. Agent
  ? Coding agent for this repo's runs (--agent and AGENT_FAB_AGENT still win)
    1) pi (default)  2) opencode  3) claude: 1
  .board/config.json: created (agent pi; change it there, the daemon reads it when it starts)
4. .board/check.sh: every run's checks call it; it fails without tests. Adapt it to your project:
  …
5. Commit
  ? Commit .board/ now? Runs only see committed files. [Y/n]
  committed .board/ (only .board/, nothing else in the repo).
```

1. **Git repository**: uses the repo it finds, or offers to create one (`git init`, branch `main`). An empty directory gets a project skeleton (`node`, `python` or `plain`), a directory with files gets them as the first commit, and a repo without commits gets its first one.
2. **agent-fab files**: copies the example workflows to `.board/workflows/` and writes a template `.board/check.sh` for the detected stack (Node, Python, Rust, Go). In a Python project it asks whether the checks also run [ruff](https://docs.astral.sh/ruff/), see [Checks](workflows.md#checks). Files that exist are kept, so running `init` again only adds what is missing.
3. **Agent**: asks which coding agent runs the repo's stages, `pi`, `opencode` or `claude`, and writes it to `.board/config.json` (see [Agent per run or node](workflows.md#agent-per-run-or-node)). An existing `config.json` is kept.
4. **check.sh**: shows the template. Every run's checks call it, and it fails without tests, so adapt it to your project.
5. **Commit**: commits `.board/` and nothing else; other changes in the repo stay as they are.

`agent-fab init --yes` takes every default without asking, `--node`, `--python` or `--plain` choose the skeleton, e.g. `agent-fab init --yes --python ~/calc`. Without a terminal and without `--yes`, `init` only copies the files into an existing repo.

On the board, `n` writes a ticket to the backlog and `s` starts a run for it; from pi you can ask for the same (see [Control from pi](control-from-pi.md)). The keys are listed under [Controls](board.md#controls).

Requirements in the repo:

- at least one commit; in the main checkout, the branch you want to merge into is checked out
- workflows, specs, tickets and `.board/check.sh` are **committed**: runs work in the worktree or box and only see committed files
- checks: the examples call `.board/check.sh`; without the file they fall back to `npm test` (when `package.json` exists), otherwise they fail; see [Checks](workflows.md#checks)

## pi packages

agent-fab itself needs no pi extension, only a pi with at least one usable model. Its own extension lets pi control running boards, see [Control from pi](control-from-pi.md). For the example workflows these packages are useful (all user-wide; `pi list` shows what is installed):

| Package | Install | Purpose | Required? |
|---|---|---|---|
| Provider of your choice, e.g. [pi-provider-kiro](https://www.npmjs.com/package/pi-provider-kiro) | `pi install npm:pi-provider-kiro` | models via Kiro (`kiro/claude-sonnet-5-5` …); without the extension, the built-in providers or your own in `~/.pi/agent/models.json` work | one provider yes, which one doesn't matter |
| [Matt Pocock's Skills](https://github.com/mattpocock/skills) | `pi install git:github.com/mattpocock/skills` | develop the spec and cut it into tickets in the pi chat (`/skill:grill-with-docs`, `/skill:to-spec`, `/skill:to-tickets`), see [From spec to code](backlog.md#from-spec-to-code) | no, tickets can be written with `n` or asked for in the chat |

The default model and thinking level live in `~/.pi/agent/settings.json` (`defaultProvider`, `defaultModel`, `defaultThinkingLevel`), see [Models](workflows.md#models). If a workflow restricts `pi.extensions`, the provider extension must be in the list.

The runs of a repo live in one daemon per repo (lock `.board/lock`), which `agent-fab` starts on demand; within it, any number of runs can run in parallel, and closing the board leaves them running (see [Runs in the background](board.md#runs-in-the-background)). For access from another machine, start agent-fab in a herdr pane.

## Sandbox

Each run's processes can work in a box of its own instead of a worktree: set `"sandbox": "openshell"` in `.board/config.json`. On macOS, [Sandbox](sandbox.md) covers what it protects and does not, setup with `agent-fab sandbox setup`, configuration, what is in the box and how to add more, network, keys and logins, memory and CPUs, looking into it, failures and removal.

Without it (`"sandbox": "none"`, the default) runs work in a worktree on the host with your permissions and environment.

## Where the worktrees live

By default each run without a sandbox gets a worktree next to the repo (`../<repo>-run-<id>`). To keep the parent directory clean, choose another directory with `--worktrees <dir>` or the environment variable `AGENT_FAB_WORKTREES` (the option wins):

```bash
agent-fab ~/my-repo --worktrees ~/worktrees           # ~/worktrees/my-repo-run-<id>
AGENT_FAB_WORKTREES=.worktrees agent-fab ~/my-repo         # inside the repo
```

Relative paths are relative to the repo; `--worktrees=<dir>` works too. A directory inside the repo is added to the repo's `info/exclude` (for `.` the pattern `/<repo>-run-*/`), so it does not appear as untracked. The setting applies to new runs; existing runs keep their worktree.

## Files in the repo

| Path | Content | in git |
|---|---|---|
| `.board/workflows/` | own workflows including `prompts/` and `scripts/` | yes |
| `.board/check.sh` | tests ([convention](workflows.md#checks)) | yes |
| `.scratch/<feature>/spec.md` | the feature's spec, if it has one (convention of Matt's local tracker) | yes |
| `.scratch/<feature>/issues/<NN>-<slug>.md` | tickets for the [backlog](backlog.md) (`/to-tickets`) | yes |
| `.board/runs/<id>.json` | state of the runs | no |
| `.board/runs/<id>.log.jsonl` | the run's log, one entry per line; it can contain command output; `w` on a merged or done ticket shows it, and the daemon deletes it 30 days after a merged or delivered run ended, or when there is no run file | no |
| `.board/sessions/<id>/` | pi sessions of the runs without a sandbox (with subagent results) | no |
| `.board/lock` | lock of the repo's daemon | no |
| `.board/daemon.log` | log of the daemon | no |
| `../<repo>-run-<id>/` | worktree of a run without a sandbox, branch `run/<id>`; elsewhere with `--worktrees` (see [Where the worktrees live](#where-the-worktrees-live)) | own branch |
| `~/.agent-fab/boards/<repo>-<hash>.sock` | control socket of the repo's daemon, for the board and the [pi extension](control-from-pi.md) (outside the repo) | – |

agent-fab excludes the local entries (`runs/`, `sessions/`, `lock`, `lock.takeover`, `daemon.log` and a worktree directory inside the repo) via `.git/info/exclude`; the repo's `.gitignore` stays unchanged.

On the board, `w` on a merged (`◆`) or done (`✓`) ticket, and in the view of its run, shows the saved log read-only, with the same look and scroll keys as a live log but without the field for messages; a ticket without a saved log says so. When the daemon starts, it deletes the logs of merged and delivered runs that ended more than 30 days ago, and log files that belong to no run file. The run files stay, and logs of runs still on the board are never deleted, however old they are.
