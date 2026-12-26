# Sandbox

Each run's processes — the agents and its command stages — can run in a sandbox. Choose the provider in the repo's `.board/config.json`:

```json
{ "agent": "pi", "sandbox": "srt", "sandboxEnv": ["OPENAI_API_KEY"], "sandboxRead": ["~/.config/opencode"], "sandboxHosts": ["registry.npmjs.org", "pypi.org", "files.pythonhosted.org"] }
```

`none` is the default and applies when the setting is missing: the run's processes run with your permissions and environment, as before. The other provider is `srt`, Anthropic's Sandbox Runtime (`@anthropic-ai/sandbox-runtime`: Seatbelt on macOS). It is macOS only for now; on Linux it is not supported yet and says so. A name that is not a known provider is refused, listing the known ones (`available: none, srt`).

## Setup

`srt` is a command of `@anthropic-ai/sandbox-runtime`, version 0.0.84 or newer. Install it yourself; it is not a dependency of agent-fab:

```bash
npm install -g @anthropic-ai/sandbox-runtime
```

`AGENT_FAB_SRT` names another command to use instead of `srt`.

If `srt` is missing or too old — or on Linux, where it is not supported yet — no run and no autopilot pass starts. The board, `agent-fab start` and `board_start_ticket` say what is wrong and what to do, and agent-fab does not fall back to `none`. `unavailable()` checks this before a run is created.

The daemon reads the sandbox settings (`sandbox`, `sandboxEnv`, `sandboxRead`, `sandboxFilters`, `sandboxHosts`) from the main checkout when it starts, never from a run's branch, so a run cannot change its own sandbox. An entry in `sandboxHosts` that is not a host — a URL, a path or an empty name — is refused when the daemon starts, with the entry in the message. `sandboxRead` names host paths a sandboxed run may read in addition to what the agent backends need (`~` is your home; a relative path is relative to the main checkout). It refuses a path that would open the whole home, the main checkout as a whole or a folder that contains it, the main checkout's `.board` folder, `~/.ssh`, or the login of `gh` or `glab` (also under `XDG_CONFIG_HOME`, `GH_CONFIG_DIR`, `GLAB_CONFIG_DIR` and glab's `~/Library/Application Support/glab-cli`); on macOS a path written in another letter case, such as `~/.SSH`, is refused as well. A single file or folder in the main checkout stays allowed. Each process of a run gets a settings file of its own in `.board/sandboxes/<id>/srt-settings/` next to the run's private home, outside what the run can read or write; the file is removed when that process ends. Rules can therefore differ between an agent's process and a check's process without one process starting with the rules of another. After changing `.board/config.json`, stop the daemon when no run is active and start it again (`agent-fab stop`, then `agent-fab`). Each run records its provider in `.board/runs/<id>.json`; a resumed run keeps that provider even after the setting changed.

## What a sandboxed run can reach

`filesystem` rules close the host and open back only what the run needs:

- **Writing** works only in the run's worktree, its private home and temporary directory (`HOME`, `TMPDIR`, `XDG_*`, kept across a restart and removed with the run), and the paths in the main repo's `.git` that `sandboxGitPaths` names: `objects`, `refs/heads/run`, `logs/refs/heads/run` and the worktree's own git dir. Inside that dir, `gitdir`, `commondir`, `config.worktree` and the worktree's `.git` file stay read-only, as do `.git/config`, `.git/hooks`, other branches and the main checkout.
- **Reading** fails for the person's home (including `~/.ssh`, `~/.agent-fab` and the rest of the home), the main checkout except its `.git`, and other runs' worktrees and private directories, also when they are outside the home or in `/tmp`. The main checkout is closed also when agent-fab runs from a linked worktree; every other worktree from `git worktree list` is closed as a literal path (worked out again when a process starts), and later worktrees are matched with glob characters in the repo's name replaced by `?`. Tool discovery from `PATH` never reopens a closed path (the main checkout, the settings files, private directories or other runs' worktrees) and for an executable found on `PATH` opens only the executable and its `node_modules` tree, never an arbitrary parent folder. What `.board/config.json` `sandboxRead` names and what the agent backends need (pi's linked settings subfolders, opencode's settings and login) can be read, as can the main repo's `.git`.
- **Tools** the run starts (Node, npm, git and the agents, other executables found in `PATH` folders inside the home, and the commands its agent backends run such as `--pi` or `AGENT_FAB_PI`/`AGENT_FAB_OPENCODE`, also paths with spaces) can be read when they are installed in the home. Only the folder of the tool or its dependency tree (its `node_modules` directories, so hoisted packages are readable too) is opened, never a shared folder such as `~/.local`. Version managers that look for their files through `HOME` or `XDG_DATA_HOME` (vite-plus, mise, asdf) find them through links in the private home to their read-only host data directories (e.g. `~/.asdf`, `~/.local/share/mise`, `~/.local/share/vite-plus`); their data stays read-only. The per-process settings files of the run itself are neither readable nor writable, and each is removed when its process ends.
- **Temporary folder:** `TMPDIR` is the run's own short private temporary folder under srt too. `/tmp/claude`, which srt opens for every sandbox, is closed for reading and writing so runs cannot leave files there for each other. On macOS `mktemp` without a template ignores `TMPDIR` and goes to `/var/folders`, which is closed, so agent-fab's bundled scripts use `mktemp "${TMPDIR:-/tmp}/agent-fab.XXXXXX"`. Repos with their own copies of `resolve.sh`, `pr-create.sh`, `check-audit.sh` and `check-research.sh` need the same change.
- **Unix sockets** work only in the run's temporary folder. The board control sockets, the Docker socket and the SSH agent cannot be reached.
- **Git:** the agent can commit by itself as `agent-fab <agent-fab@localhost>` without the person's git settings; commits, checkpoints and merges inside the sandbox have git's automatic clean-up off (`gc.auto=0`, `maintenance.auto=false`).
- **Host git** never runs in a run's worktree for a sandboxed run; it works only in the main repo on `run/<id>`. Merging runs no hooks from the repo (and the board says hooks were left out), `core.fsmonitor` is off for host checkouts of passes with sandboxed runs, and configured git filters/merge/diff programs must be plainly `git-lfs`, `git lfs` or `git-crypt`, or listed in `sandboxFilters`, or the run is refused. See [Getting started](getting-started.md#sandbox).
- **Stopping** a process ends srt and everything it started, including children and tools — also descendants that left the process group with `setsid` and were reparented away from the process tree (found through a marker of that process); stopping one process leaves the other processes of the same run alone. It waits for the whole sandbox, escalating to SIGKILL for descendants that ignore SIGTERM. Stopping the sandbox looks up the processes of all its markers and of the live sandbox processes' trees in one look at the process list, also when the direct process already exited, and looks again only while some are left; a run keeps the sandboxes of earlier runners across return, update and resume, so closing it stops all of them. Cancelling a run, timeouts (also a timed-out agent that ignores abort), merging/discarding a run and stopping the daemon wait for all processes of the sandbox (including an agent still starting or closing, and git in the worktree) to end. Under `srt`, a process that hides on purpose (a session of its own and an emptied environment) may survive, also while it keeps stdout or stderr open; it stays inside the sandbox's file and network rules and does not block stopping or cancelling. Under `none`, leaving the process group may let a process survive as before.
- **Private directories** are removed after a merge or discard, also when the run made folders read-only in its private home (as Go's module cache does). If something still cannot be removed, the run is closed all the same and the daemon's log names the path.

## Network

Every process of a run gets the hosts named in `.board/config.json` `sandboxHosts`, agents and command stages alike; an agent also gets what it needs for its model, from the person's own settings. Command stages (checks) and git get only the named hosts, not the agent's model hosts, also while an agent of the same run is working; the rules are per process, not per run. With `"sandbox": "none"` the setting has no effect.

- **`sandboxHosts`:** entries are `host`, `host:port` or `*.example.com` (subdomains of that domain); a host without a port allows every port of it. Every other host stays closed, also when reached by its IP address. A provider that cannot enforce the setting keeps the run from starting and says so. For npm and PyPI:

  ```json
  { "sandboxHosts": ["registry.npmjs.org", "pypi.org", "files.pythonhosted.org"] }
  ```

  For a Node project whose tests start a server on this machine and ask it:

  ```json
  { "sandboxHosts": ["registry.npmjs.org", "localhost"] }
  ```

  The bare `localhost` entry lets the tests bind to a port and reach it (`allowLocalBinding`); it also lets every process of the run reach every server on this machine, and the run's log says so once.

  For a cloud model:

  ```json
  { "sandboxHosts": ["api.anthropic.com", "api.openai.com:443"] }
  ```

  `["*"]` allows every host (all hosts); the run's log and the board's header say so. While a run with `["*"]` is active, its allow-all proxy listens on `127.0.0.1`; opencode in another run, which reaches every server on this machine, can use that port to reach every host too. A loopback entry such as `127.0.0.1:11434` opens that port only, and a bare `localhost` opens every port on this machine like `allowLocalBinding`.
- **opencode** reaches the base URLs of the providers in the person's opencode settings folder (`~/.config/opencode/opencode.json`, `opencode.jsonc`, `config.json` or `config.jsonc`), with their ports: a model server in the local network is opened as `host:port` in `allowedDomains`, not as the whole host. It also has a short fixed list for opencode's own models (`models.opencode.ai`, `opencode.ai`) and the GitHub Copilot login (`api.github.com`, `api.githubcopilot.com`).
- **pi** reaches the base URLs in the person's pi settings (`~/.pi/agent/models.json` and `settings.json`), with their ports, and nothing else.
- **A model server on `127.0.0.1` or `localhost`** is reached through its port alone: the port goes into `allowLocalPorts`, and other ports of this machine stay closed.
- **Only the person's settings count:** the hosts never come from a file in the run's worktree, such as its `opencode.json`, nor from the run's writable copy of the settings. A run cannot open hosts for itself.
- **`NO_PROXY`:** srt sets `NO_PROXY` itself after the environment it gets, with all private networks in it. agent-fab sets `NO_PROXY=localhost,127.0.0.1,::1` and `no_proxy=…` inside the sandbox, so a client in the local network goes through srt's proxy to an allowed host instead of past it.
- **opencode and `allowLocalBinding`:** opencode does not start without it (`opencode acp` starts a server of its own on `127.0.0.1`), so only opencode's process gets `allowLocalBinding`, unless `sandboxHosts` names `*` or a bare loopback host. On macOS it also lets opencode reach **every server on this machine** — every port on `127.0.0.1`, a database, a model server, another agent — also one the settings do not name. pi and command stages do not get it. The run's log says so too.
- **Login and key in the agent's settings:** a login or API key in opencode's `auth.json` or copied settings, or in pi's copied settings, can be read by the agent. srt can mask a variable but not a login file on macOS, so what protects it is that the agent can send it only to the hosts that are open (and with opencode's `allowLocalBinding`, to servers on this machine).

**When a run does not reach a host:** look in the run's log (on the board and in `.board/runs/<id>.log.jsonl`). srt names each refused host and port there once per stage, for agents and for command stages, as `Sandbox: srt refused host <host>:<port>`, so you can see what to allow. srt's own `[SandboxDebug]` lines stay out of the stage's output, what an agent gets to read and the log; all other standard error is unchanged. A connection refused before srt's proxy is asked, such as a direct connection to an IP address, is not named there.

## Delivery

Delivering a sandboxed run as a pull or merge request is not available yet: `p` and `pull_request=true` say so, and no run is started for `pull_request=true`. Merge a sandboxed run locally with `m` instead, or run with `"sandbox": "none"`. Delivering an autopilot pass works on the host as before.

## What srt does not protect against

srt is a set of rules on the same kernel, not a virtual machine. It protects against mistakes, curious agents, and planted instructions that make an agent look for files or keys or send them away. It does not protect against:

- **Code that attacks the system or the sandbox itself** (kernel bugs, sandbox escapes, side channels). Against code that attacks the machine itself, only a virtual machine helps; that comes with the `sandbox-vm` feature.
- **What is open:** everything the rules leave open is readable or writable as described above. The agent can read its worktree, private home, `sandboxRead` paths, the tools and the main repo's `.git` (objects, refs and config — the history of the repo, also of other branches). A run could damage shared objects or move the shared `refs/heads/run` parent; that is a nuisance, not a way out. Secrets passed in through `sandboxEnv` or `sandboxRead` can be read by the agent; a login or key in opencode's `auth.json` or its copied settings, or pi's copied settings, can be read by the agent too. Do not pass variables or paths the agent must not see.
- **Processes that hide:** a descendant that starts its own session and empties its environment may survive cancelling, a timeout or stopping the daemon; it still works inside the sandbox's file and network rules.
- **Content of allowed destinations:** an allowed host can still receive any data a process of the run can read — whether it comes from `sandboxHosts`, a model server, or the fixed opencode hosts — and with opencode's `allowLocalBinding` (or `sandboxHosts` naming `*` or a bare loopback host) every server on this machine can. Only allow hosts you trust; keys are masked only when they come in a named variable, not in a login or settings file.
- **The result of the run:** protection against bad or manipulated code in the merged result stays with the checks, the reviews and the merge decision. Filters listed in `sandboxFilters` run on the host during a merge and are trusted; list a name only if its command runs no file of the repository.
- **Other host files:** srt allows reading everywhere by default and the rules close the home, the main checkout, other runs and `/tmp/claude`; the rest of the system (system binaries, `/etc`, `/usr`, other world-readable files in `/tmp`) remains readable.
- **The settings files and configuration:** the daemon reads configuration from the main checkout at start, a run cannot change its own rules, and the per-process settings files are outside what the run can read or write. A person who edits the main checkout's `.board/config.json` while a daemon runs changes the next daemon, not an active run.

## Tests

The provider passes the shared sandbox contract tests (`test/sandbox.test.ts`, long conversation over stdin/stdout, large output, exit codes, working directory, environment, stopping children, two sandboxes side by side). Without srt installed, those tests are skipped and say so. `srt` is macOS only for now; the Linux code may stay for later, and Linux tests are skipped behind `AGENT_FAB_TEST_SRT_LINUX=1`. Tests that start srt themselves, or need private run directories under `/tmp`, cannot work inside a sandbox: they are skipped there with a reason and run as before outside. The workflow and autopilot integration tests use a fake agent; the model network tests use a fake agent and a server on this machine, skipped when srt is not available. `sandboxHosts` is tested for config validation, provider refusal, every process reaching named hosts and `*`, the run's log note for a bare `localhost`, and `check-research.sh`'s answer when a sandbox refuses a host.
