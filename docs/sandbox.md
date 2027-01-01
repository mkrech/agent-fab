# Sandbox

`"sandbox": "openshell"` runs each run in a box of its own: a container that [OpenShell](https://github.com/ai-openshell/openshell) starts and watches on Docker. `none` is the default and works as before, with a worktree on the host. If the box cannot be used, no run starts; the message says why and what to do, and agent-fab does not fall back to `none`.

## What it protects and what not

A box has no folder of the host. The repo goes in as a git bundle and works in a clone at `/sandbox/work`; only commits of `run/<id>` come out, checked by git, together with the content of new LFS files whose size and SHA-256 match their pointer. Merging a sandboxed run, or merging or delivering an autopilot pass with one, runs no hook of the repo, and configured git filters, merge drivers and diff programs must be plainly `git-lfs`, `git lfs` or `git-crypt`, or their driver named in `sandboxFilters`. These programs run on the Mac at the merge, so list a driver only if its command runs no file of the repo: a run could change that file.

A process in a box reaches only the hosts listed in `sandboxHosts`, those of the model providers in the settings of the run's agents (also ones the run does not use or in the local network), those of the keys OpenShell passes on, and a model server on this Mac named in these settings (at `host.docker.internal` with exactly its port). Everything else is closed: files, other processes and ports of the Mac, the rest of the local network and other runs. An allowed host can still receive whatever a run sends to it, so only use workflows and `.board/sandbox/setup.sh` you trust.

All boxes share one Linux kernel. On a Mac that kernel is the VM of Colima: a run that broke out of its container would hold that VM, the other boxes in it and their keys, but not the files of the Mac. On Linux without a VM (not supported yet) it would hold the computer itself.

Keys and logins from the settings stay out of the box: OpenShell holds them outside it, on the Mac and in the VM, and puts them into requests to their hosts only. Keys it cannot pass on are left out and named in the run's log. Values passed through `sandboxEnv` are readable by every process in the box; `CLAUDE_CODE_OAUTH_TOKEN` and `ANTHROPIC_API_KEY` stay placeholders, but only in a run that uses Claude Code.
OpenShell is young: agent-fab needs version 0.1.12, the last release with a Docker driver, and refuses other versions with a message; its two critical holes concern rules for GraphQL and MCP, which agent-fab does not use. Open source only: Colima and Docker on macOS. Docker Desktop, OrbStack, Podman and Linux are not supported yet.

## Setting it up

First install Node, agent-fab and your agent ([Getting started](getting-started.md#install)). Then install [Colima](https://colima.run), Docker's command and [OpenShell](https://github.com/ai-openshell/openshell) 0.1.12 on macOS; agent-fab checks them and installs nothing itself:

```bash
brew install colima docker
curl -LsSf https://raw.githubusercontent.com/ai-openshell/openshell/main/install.sh | OPENSHELL_VERSION=v0.1.12 sh   # do not brew install openshell
agent-fab sandbox setup
```

`setup` creates the Colima profile `agent-fab` (`--mount none --port-forwarder none --cpu 4 --memory 8`), agent-fab's own gateway in `${XDG_STATE_HOME:-~/.local/state}/agent-fab/openshell`, starts both and tries one small sandbox; what exists it leaves alone. The person's own OpenShell config, gateway, Docker context and default Colima profile stay untouched. `agent-fab sandbox status` lists each check with ✓ or ✗ and what to do. The gateway logs to `gateway.log` in its folder.

To change the profile's CPU or memory, stop it with `colima stop --profile agent-fab` and start it again with `colima start --profile agent-fab --activate=false --cpu 6 --memory 12` (or edit `~/.colima/agent-fab/colima.yaml` before starting it).
Then put `"sandbox": "openshell"` in `.board/config.json`, stop the repo's daemon if it already runs (`agent-fab stop`), and start a run as usual (`agent-fab ~/calc`, then `s` or `agent-fab start <ticket>`). The first run of a repo builds its image, a minute or two; after that a box opens in one to three seconds, or longer with many extensions or plugins. A shallow clone is refused (get the rest with `git fetch --unshallow`), and so is a repo in git's reftable format.

## Configuration

Put the settings in `.board/config.json` of the folder the board was started in:

```json
{
  "agent": "opencode",
  "sandbox": "openshell",
  "sandboxEnv": ["OPENAI_API_KEY", "NPM_TOKEN"],
  "sandboxHosts": ["registry.npmjs.org", "pypi.org", "files.pythonhosted.org"],
  "sandboxMemory": "3g",
  "sandboxCpus": 2,
  "sandboxFilters": ["my-filter"]
}
```

The daemon reads them when it starts, never from a run's branch, so a run cannot change its own sandbox. A board started in another git worktree uses that one's configuration and `.board/sandbox/setup.sh`. After a change stop the daemon when no run is active and start it again (`agent-fab stop`, then `agent-fab`). Each run records its provider; a resumed run keeps it even after the setting changed.

`"sandbox"` is `"none"` (default) or `"openshell"`; an unknown name is refused listing the known ones, and `"srt"` or `"gondolin"` with a message to set `"none"` and restart the daemon. `sandboxRead` was removed and is refused: put what a run needs in the repo or install it in `.board/sandbox/setup.sh`. `sandboxEnv` names host variables to pass in (names only, never values); names agent-fab sets itself (`PATH`, `HOME`, `TMPDIR`, `SHELL`, `LD_PRELOAD`, `XDG_*`, `AGENT_FAB*`, `GIT_CONFIG_*`, `GIT_AUTHOR_*`, `GIT_COMMITTER_*`) and host logins (`GH_TOKEN`, `GITHUB_TOKEN`, `GITLAB_TOKEN`, `GLAB_TOKEN`, `SSH_AUTH_SOCK`) are refused. A name whose variable is unset on the host is reported once in the run's log. `sandboxFilters` is described [above](#what-it-protects-and-what-not), the other settings below.

## What is in a box and how to add more

The image is `agent-fab/box:<key>`, built in agent-fab's Colima profile from Debian with Node in the host's major version, `git`, `ripgrep`, `python3`, a compiler and usual tools, the host's installed agents (`pi`, `opencode`, Claude Code's adapter `claude-agent-acp`) in their versions, and agent-fab's stop helper. The key covers the Dockerfile, Node's major version, the agents' versions, the helpers and the `.board/sandbox/setup.sh` of the folder the board was started in; a new agent version or changed `setup.sh` builds a new image and says why, and old `agent-fab/box` images no repo needs or box uses are removed. The build's network is open; a failing `setup.sh` shows its last lines, a build over 20 minutes is stopped, no half-built image stays, and an agent version npm lacks is left out and the run's log says so.

Put what the repo needs in `.board/sandbox/setup.sh` of the folder the board was started in; it runs as root as a layer of its own:

```sh
apt-get update && apt-get install -y --no-install-recommends jq git-lfs
npm install -g pnpm@10
```

A box keeps the programs it was made with: after changing `setup.sh`, discard a run started before and start it again. In a box pi installs no packages, so install a missing one on the Mac; an opencode plugin that is not installed there or an `npx` MCP server needs `registry.npmjs.org` in `sandboxHosts`.
Your settings are copied in anew each time the box opens, so a new model or extension on the Mac is there next time; other files an agent writes in its home stay in the box. Programs for macOS stay out, as do files made for keys (except in installed packages), unreadable files, folders over 200 MB, paths outside the agent's settings folder and invalid JSON settings; the log names what was left out. Histories and caches stay out, and agent sessions live in the box and continue when it opens again.

| Agent | Goes in | Stays out |
| --- | --- | --- |
| pi | settings, `models.json`, MCP servers, `AGENTS.md`, extensions, installed packages, skills, prompts, themes, agents, API keys (as placeholders) | sessions, subscription logins (their token has to be renewed), sign-ins to MCP servers, `bin`, `shellPath`, `npmCommand` |
| opencode | settings, `AGENTS.md`, plugins (folder and npm), agents, commands, skills, themes, API keys and the GitHub Copilot login of github.com (as placeholders) | sessions, other logins that are not a key, a Copilot login of GitHub Enterprise |
| Claude Code | `CLAUDE.md`, allowlisted `settings.json`, token or API key as a placeholder ([details](claude-code.md#settings-and-claudemd-in-a-sandbox)) | everything else |

**Git.** The box has a clone at `/sandbox/work` with the run's branch and its base; new commits of the base go in when it opens, and only `run/<id>` comes out, while what a run does to other branches, tags, configuration or hooks stays in its clone. What an agent commits on a branch of its own is put on `run/<id>`, unless they have parted and then the log says so. Do not commit on `run/<id>` in the main repo while the run may go on: agent-fab then refuses to continue instead of dropping that commit.
Diff, size, base check, version tags, merge and discard read `run/<id>` on the host; they open the box only to commit what is not committed yet before a diff, merge, return or update, or to get missing LFS content at a merge. A run with versions merges its last version as it is: what changed after it is not merged and goes with the box. agent-fab's own git commands run no hook and no `core.fsmonitor`, also in the box.

**Filters and LFS.** For a repo with Git LFS, run `git lfs install --local` in it and install `git-lfs` in `setup.sh`. Each filter driver that the repo's attributes name must be defined in the repo's own git configuration; otherwise no run starts and the message names the driver, where it is used and what helps. A merge driver defined only by global or system configuration refuses the run; one defined nowhere is left to git's own merge, as `merge=lfs` from `git lfs track`. The repo's definitions of these drivers go into the box, but not `.git/info/attributes`; a run whose box lacks a driver's program fails before its first stage, naming both.

LFS objects of the host do not go into a box: a checkout that cannot fetch an LFS file's content from a server `sandboxHosts` allows keeps its pointer. The content of new LFS files comes out with the commits, also of commits in between; a pointer already in the base is not looked at. Each content counts only if its size and SHA-256 match the pointer, and agent-fab reads never more than the pointer's size and refuses content that does not fit in the host's free disk, naming both numbers. If content is missing or wrong, the commits still come and the log names the files; a merge tries again and, if it still fails, stops before changing anything, names the files and what to do, and keeps the box. Put it right with `agent-fab shell <run>`, `git add` and merge again; discarding works as always.

Delivering an autopilot pass with boxed runs as a pull or merge request does not upload new LFS content, because the push runs without hooks: run `git lfs push origin <branch>` for the pass's branch before you deliver it (after the push it finds nothing new, then add `--all`), or merge locally.

## Network

Every process of a box reaches the hosts in `sandboxHosts` and those of the providers and keys in the settings of the run's agents. A `sandboxHosts` entry is `host`, `host:port` or `*.example.com`; a host without a port allows 443 and 80 only (OpenShell has no rule for every port), a trailing dot is dropped, and anything that is not a host (a URL, path or empty name) is refused when the daemon starts. A loopback name in `sandboxHosts` means the box itself, not this Mac. `"*"` is refused when a run in a box starts, and a whole top-level domain such as `*.org` when the daemon reads the settings.

Only one thing of the Mac opens: a model server on a loopback address (`127.0.0.1`, `localhost` or `::1`) that the settings of a run's agent name, such as LM Studio or Ollama. The box reaches it as `host.docker.internal` with exactly its port, and the settings copy names that address. No other port opens, so an MCP server on the Mac cannot be reached and its key stays out.
The run's log names each refused host once per stage. Two names are closed without such a line, because they do not resolve in a box: `host.openshell.internal`, and `host.docker.internal` unless a model server on this Mac is named (then its other ports are refused and logged).

Add a refused host to `sandboxHosts`, restart the daemon and send a failed run back with `R`, or resume it with `r` if it was interrupted.

## Keys and logins

Keys and logins from the settings stay out of the box: agent-fab gives each to OpenShell, bound to the hosts of its provider or MCP server, so the box has only a placeholder; OpenShell puts the real value into one header of requests to those hosts and nowhere else. This covers API keys in the settings and logins of pi and opencode, whether written as text, as a variable (`$NAME` in pi, `{env:NAME}` in opencode) or as pi's `!command` (which runs on the Mac when the box opens), headers of providers and MCP servers, opencode's Copilot login of github.com, and Claude Code's token or API key from the daemon's environment (`CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY`) for `api.anthropic.com` only.

A key OpenShell cannot pass on is left out and the run's log names which one and why: a key that signs requests (such as Amazon Bedrock's), one in the address or body of a request, one in the command or variables of an MCP server, one whose host or header is unknown, and a login that is no key. The key of pi's built-in providers whose models use several APIs (`openrouter`, `opencode`, `opencode-go`, `fireworks`, `cloudflare-ai-gateway`) goes into `Authorization`, so their models that need Anthropic's `x-api-key` do not work in a box. The key of a provider of your own is left out if its models use APIs that send it in different headers.

Values shorter than eight characters and common words such as `lm-studio` count as dummies of local servers and stay readable, with the log saying so if one is sent to another computer. agent-fab knows a key by the name of its setting, its place, or a known form such as `sk-…` or `ghp_…`; a file with such a key stays out, or a settings file goes in without it, and the log says so. A key of another form in a text (`AGENTS.md`, `CLAUDE.md`, a prompt, a skill, an extension, a theme, a permission rule, a path in an address) goes into the box readable, and the log does not name it, so keep keys out of such files. If an MCP server in the box needs its key, name the variable in `sandboxEnv` and refer to it in the settings (`"TOKEN": "{env:NAME}"`, in pi `"$NAME"`); the value is then readable by every process in the box. No key stands in a command line that the Mac's process list shows; it stands for a moment in the environment of the `openshell` command that takes it over.
Claude Code in a box has no Keychain or Mac login: set one of those two variables in the daemon's environment and restart it, or a run using `claude` does not start. `CLAUDE.md` and the allowlisted settings go in as copies; see [Settings in a sandbox](claude-code.md#settings-and-claudemd-in-a-sandbox).

## Limits of memory and CPU

`sandboxMemory` (`"2g"` by default, or for example `"512m"`) and `sandboxCpus` (`2` by default) limit each box. Before a run starts, agent-fab checks that Docker has at least `sandboxCpus` CPUs, and memory for the limits of this run and of each open box, 64 MB more for each, and 1 GB for the VM itself. A box is open while its run is active, also while it waits for your answer; closed, it takes no memory and keeps its files. If there is no room, the run is refused with the numbers; the 8 GB that `setup` gives the profile are room for three boxes of 2 GB, or one of 4 GB. When a run exceeds its memory, the kernel ends one of its processes, the run's log says so and other runs go on; a run keeps the limits it started with.

## Looking into a box

`agent-fab shell <run>` (or `S` on the board) opens a shell in the run's box, in the folder of the run, also while its agent works and after the run ended. The box has no terminal for it, so there is no prompt and programs that fill the screen do not work: type a command and `⏎`; `exit`, `^D` and `^C` end the shell. A closed box is opened for it and closed again when the shell ends; a run that you resume, return or update meanwhile waits and says so in its log. Changes made there count as changes made by hand and are committed before a diff, merge, return or update, except at the merge of a run with versions.

`agent-fab files <run> [folder]` writes the run's current files, committed and not committed, into a new folder on the host (default `<repo>-files-<run>` next to the repo), without `.git` and without what git ignores. The folder must not exist yet; links that lead out of the box's files are not followed and nothing that comes out is run. What is left out is named on stderr: such links, git repos inside the repo, unreadable files and names this disk cannot tell apart; more than 16 GB is refused. `--json` prints the run, the folder and what was left out (`leftOut`).

For a run without a box both commands say so and name its worktree; for a box that is gone they say so and make no new box. The commits that came out before are still on `run/<id>`: such a run can be merged or discarded, but not resumed, returned or updated. The run's details name these commands for a box and the worktree otherwise.

## When something fails

The gateway, Docker, its VM or the box can go away while a stage works. The stage then has no result, so it does not count as failed: agent-fab interrupts the run, its log and line on the board say what did not answer, and no later stage starts. agent-fab then goes on once by itself: it starts what is missing, stops the old box so nothing the agent started still works in it, opens it again and repeats the stage, keeping the files and an agent's session. If that does not work, or the box is lost again before a stage ended, the run waits: solve what its error names and press `r`; an [autopilot](autopilot.md) pass tries again by itself. A process that fails in a box that still answers is a failed stage as usual.

Some problems with a box only show when it is made or opened. If the image cannot be built (a failing `.board/sandbox/setup.sh` shows its last lines), Docker has no room when the box is started, an agent the image had to leave out because npm has no version of it is needed by the run, or another error while the box is made or opened leaves it unusable, the run fails at once: whatever edges its workflow has, no later stage runs and the stage is not tried again. The run keeps its branch. Its error on the board, in `agent-fab status` and in its log says the reason and what to do: for a failed image put it right in the folder the board was started in and commit it, for no room wait until a run has ended or lower `sandboxMemory`, and for a left-out agent install a released version on this computer or use another agent. Then discard the run and start it again, or send one that has already worked back with `R`, which keeps what is in its box. A lost gateway, Docker or box is not such a failure: it interrupts the run and goes on by itself as above, and cancelling stays cancelling.

If the daemon was stopped or died, resume with `r` as always; the next daemon first stops boxes that were left working and ends the `openshell` commands the old one left on the Mac. While a run works the box writes its files to the VM's disk every three seconds, so a killed VM can lose or damage what the agent wrote in the last seconds.

One process takes at most 4 MiB on its standard input, a limit of OpenShell; when a session reaches it, agent-fab ends the process and the stage fails with that reason, and what the run did is kept (`R` sends it back in a new session).

Each box and its keys carry the path of its repo, and when the daemon starts or opens its first box it deletes boxes of its repo whose run is gone from `.board/runs`, with their keys, and says so in `.board/daemon.log`; **work in such a box that was not committed is lost with it**. Boxes of other repos stay, and so does a box without that mark: the log names it once per start with the command that deletes it. If you move a repo to another folder, boxes of its open runs still work, but one whose run is gone is no longer recognized as its own.
Sandboxed runs cannot be delivered as a pull or merge request: `p` and `pull_request=true` are refused, so merge locally with `m` or use `"sandbox": "none"`. Delivering an autopilot pass with boxed runs works, but see [LFS](#what-is-in-a-box-and-how-to-add-more). If deleting a box at a merge or discard fails, the run is closed all the same and the daemon tries again at its next start.

## Removing it

`agent-fab sandbox stop` stops the gateway and the Colima profile and leaves the profile, configuration, certificates and data in place; a run that works starts them again, so cancel it or stop the daemon first. `agent-fab sandbox remove` asks before deleting agent-fab's gateway folder and the `agent-fab` Colima profile with all its data, and `--yes` skips the question; installed programs stay. A merge or discard deletes a run's box with its volumes and keys. With `"sandbox": "none"` neither OpenShell nor Docker is needed.
