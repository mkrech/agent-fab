# Claude Code

agent-fab can run the stages of a workflow with [Claude Code](https://claude.com/claude-code) instead of pi or opencode, through the ACP adapter [`@agentclientprotocol/claude-agent-acp`](https://github.com/agentclientprotocol/claude-agent-acp). The adapter is not a dependency of agent-fab; install it yourself.

## Install and login

```bash
npm install -g @agentclientprotocol/claude-agent-acp
```

agent-fab runs `claude-agent-acp` in the run's worktree or box for each session. `AGENT_FAB_CLAUDE` names another command to use instead. If the command is missing, the error says how to install it.

Without a sandbox, sign in to Claude Code once on this machine (run `claude`, then `/login`), so the adapter finds the Claude Code login. Instead of a subscription login you can set `ANTHROPIC_API_KEY` in the environment of the daemon that starts the runs.

A [box](sandbox.md#keys-and-logins) has no Keychain and no login of the Mac. Set `CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`, for a subscription) or `ANTHROPIC_API_KEY` in the environment of the daemon and restart it; the box gets only a placeholder for it, which works for `api.anthropic.com` alone. If neither is set, or the adapter is not installed on the Mac, a run that uses `claude` does not start and the message says what to do.

Pick Claude Code like any other agent:

```bash
agent-fab --agent claude ~/calc        # claude for every node without its own agent (or AGENT_FAB_AGENT=claude)
```

For a repo that always runs with Claude Code, put `{ "agent": "claude" }` in `.board/config.json` (`agent-fab init` offers it too), or use `agent=claude` on the graph or a node (see [Agent per run or node](workflows.md#agent-per-run-or-node)). `--agent` and `AGENT_FAB_AGENT` still win over the config file.

Before runs start, the board checks each Claude model once with a tiny prompt, as for pi and opencode. `AGENT_FAB_ACP_TRACE=<file>` writes every message between agent-fab and the adapter to a file.

Claude Code as an agent is new and little tried so far. It works with `"sandbox": "none"` and, with a token or API key as described above, [in a box](sandbox.md#keys-and-logins).

## Settings and CLAUDE.md in a sandbox

When a sandbox opens, `prepareSandbox` of the Claude backend writes two files into `.claude/` of the run's private home, taken from `~/.claude` (or `CLAUDE_CONFIG_DIR`):

- `CLAUDE.md` as it is. Files it pulls in with `@path` are not copied; the run's log names them once. As in Claude Code, an `@path` in code or in a comment is not an import.
- `settings.json` with only the settings in `CLAUDE_SETTINGS_ALLOWLIST` (`src/exec/agent-sandbox.ts`): those that change how Claude works and answers, need no program and hold no secret, such as `permissions`, `model`, `language`, `attribution` and `outputStyle` (a style of your own from `~/.claude/output-styles` is not in the sandbox, so only Claude's built-in styles and the project's apply).

Everything else stays out of the sandbox, including `env` (also a key or another address for Claude's API in it), `hooks`, `apiKeyHelper`, `customHeadersHelper`, `proxyAuthHelper`, `otelHeadersHelper`, `awsAuthRefresh`, `awsCredentialExport`, `gcpAuthRefresh`, `statusLine`, `fileSuggestion`, `processWrapper`, plugins, marketplaces, skills, subagents, commands and MCP servers. So do `autoMemoryDirectory`, whose folder is not in the sandbox, and `modelOverrides`, whose model IDs belong to other providers. A setting Claude Code adds in a later version stays out until it is put on the list. The log of a run that uses Claude names the settings and `@path` files that were left out once, without their values.

Nothing else of your `~/.claude` folder is in the sandbox: no login or `.credentials.json`, no history, plugin, skill or other setting. Only these two files are written anew when a sandbox opens; Claude's sessions and its own state in the same folder stay, so a session goes on after a restart. A missing or broken `settings.json` stops nothing, and agent-fab never changes your files. The project's own `.claude/` folder is there anyway, with the rest of the repo.

## Models

The adapter offers the models `default`, `opus`, `fable`, `sonnet` and `haiku`; without a model in the workflow it runs its default (`default`). Set one with `model="opus"`, or with `provider="anthropic", model="opus"`: the adapter names its models without a provider, so both work. A model the adapter does not offer fails with an error that lists the offered ones. `reasoning_effort` takes one of the adapter's levels: `default`, `low`, `medium`, `high`, `xhigh` or `max`; one the model does not offer is ignored and the log says so.

The model each stage really used is recorded and shown as with the other agents (see [Workflows › Models](workflows.md#models)).

## Permissions

The adapter has a `mode` option for permissions (`default`, `acceptEdits`, `plan`, `auto`, `bypassPermissions`). agent-fab sets the mode itself: `auto`, or `acceptEdits` where the adapter does not offer `auto`. `bypassPermissions` is never set. The run's log names the permission mode that was set.

What Claude still asks for (for example a tool call the mode does not allow) appears as a question on the board, as with opencode: answer it on the board or with `agent-fab answer`.

## Threads, steering and cancelling

A thread (`fidelity=full`) continues after a restart with Claude Code's saved session (`session/resume`). Steering cancels the current turn and sends the text as the next prompt, and cancelling a run stops the turn, as with opencode. Claude Code can delete the model-check session too.

## Limits and cost

Runs with Claude Code use the limits of your Claude subscription (the same usage limits as Claude Code itself), or, with an API key, cost money per token according to Anthropic's prices. agent-fab does not provide a Claude login or key.

## Control the board from Claude Code

Claude Code can work with the board through the `agent-fab` command, without a plugin. Add this text to the repo's `CLAUDE.md`:

````markdown
## agent-fab board

Use the `agent-fab` command for the board. It starts the repo's daemon when a command needs it (`status` and `watch` start none).

Commands that only show something:
- `agent-fab status`: the daemon, its runs and autopilot (`--json` for JSON, `--all` for every board)
- `agent-fab tickets`: the open tickets (`--json` for JSON, optionally a feature)
- `agent-fab log <run>`: a run's stages and last output (`--stages <n>`, `--json`)
- `agent-fab diff <run>`: a run's changes against its base branch (`--stat` only their size, `--json`)
- `agent-fab watch`: the runs now and after every change until `^C` (`--json`, `--all`)
- `agent-fab check <file…>`: validate workflow files
- `agent-fab --version`, `agent-fab --help`

Commands that change something (`start`, `auto` and `stop` do not ask; the others ask in a terminal and need `--yes` without one):
- `agent-fab start <ticket>`: start a ticket's run (`--wait`, `--json`)
- `agent-fab auto <feature>`: start the autopilot over a feature's ready tickets (`--only`, `--max`, `--hours`, `--wait`, `--json`); `--dry-run` shows what it would run and starts nothing
- `agent-fab stop`: stop the daemon; active runs are saved as interrupted
- `agent-fab merge <run>`, `agent-fab update <run>`, `agent-fab deliver <run>`, `agent-fab discard <run>`, `agent-fab cancel <run>`, `agent-fab resume <run>`: act on a run as the board keys do (`--delivered` on discard when its PR/MR was merged). A sandboxed run cannot be delivered (`deliver`, `p` and `pull_request=true` are refused): merge it locally or use `"sandbox": "none"`
- `agent-fab return <run> "<notes>"`: send a finished run back with notes on what should be better
- `agent-fab answer <run> <option>`: answer its question (`--text <note>`, `--question <id>`)
- `agent-fab steer <run> "<message>"`: tell its agent something (`--follow-up` after its current turn)
- `agent-fab new "<title>"`: add a ticket (`--feature`, `--what`, `--criterion`, `--blocked-by`, `--workflow`)
- `agent-fab auto-stop`, `agent-fab auto-resume`, `agent-fab auto-merge`, `agent-fab auto-deliver`, `agent-fab auto-discard`: act on an autopilot pass (optionally its id)

Never run a command that changes something without the person's agreement. `start`, `auto` and `stop` do not ask: ask the person first, and only run them when they asked for that ticket, feature or stop.

For a changing command that asks, first run it with `--dry-run` to see its question; show the person that question and wait for a yes before you use `--yes`. Then run the same command again with `--yes` instead of `--dry-run` (with `--json` on both calls if you read JSON). `agent-fab auto --dry-run` is different: it shows the plan and starts nothing.
````

Unlike the [pi extension](control-from-pi.md) and the [opencode plugin](opencode.md), nothing asks before `start`, `auto` and `stop`, or before anything with `--yes`: only Claude Code's permission rules do. Put these rules in `.claude/settings.json` (committed for the repo) or `.claude/settings.local.json` (only you):

```json
{
  "permissions": {
    "allow": [
      "Bash(agent-fab tickets *)",
      "Bash(agent-fab status *)",
      "Bash(agent-fab log *)",
      "Bash(agent-fab diff *)",
      "Bash(agent-fab watch *)",
      "Bash(agent-fab check *)",
      "Bash(agent-fab --version)",
      "Bash(agent-fab -v)",
      "Bash(agent-fab --help)",
      "Bash(agent-fab -h)"
    ],
    "ask": [
      "Bash(agent-fab)",
      "Bash(agent-fab start *)",
      "Bash(agent-fab auto *)",
      "Bash(agent-fab stop *)",
      "Bash(agent-fab init *)",
      "Bash(agent-fab serve *)",
      "Bash(agent-fab merge *)",
      "Bash(agent-fab update *)",
      "Bash(agent-fab deliver *)",
      "Bash(agent-fab discard *)",
      "Bash(agent-fab cancel *)",
      "Bash(agent-fab resume *)",
      "Bash(agent-fab return *)",
      "Bash(agent-fab answer *)",
      "Bash(agent-fab steer *)",
      "Bash(agent-fab new *)",
      "Bash(agent-fab auto-stop *)",
      "Bash(agent-fab auto-resume *)",
      "Bash(agent-fab auto-merge *)",
      "Bash(agent-fab auto-deliver *)",
      "Bash(agent-fab auto-discard *)"
    ]
  }
}
```

Claude Code checks `deny`, then `ask`, then `allow`: a rule in `ask` wins over `allow`. The example lists each changing command in `ask` instead of asking for `agent-fab` as a whole, because `Bash(agent-fab *)` would also match the commands that only show something and ask for them too. A changing command with `--dry-run` still matches its `ask` rule, so Claude asks before it shows the question and does nothing; approve it, it changes nothing.

Do not allow `agent-fab` as a whole (`Bash(agent-fab *)` or `Bash(agent-fab)`): it covers `start`, `auto` and `stop`, which act without asking, and any command with `--yes`, so Claude could start runs, merge or discard them, answer questions and stop the daemon without a prompt. Like every Bash rule, these match the command text Claude writes; a script that calls `agent-fab` is not seen, so keep the model on the way that asks, it is no lock.

Compared with the plugins, there is no status line with the running and waiting counts (`◆ <repo>: 2 running · 1 waiting`) and no message when a new question waits (`agent-fab <repo> #<run> waits: …`). Claude Code also has no `/board` or native tools such as `board_status`. Claude notices a question only when it looks with `agent-fab status` (or `tickets`, `log`) or the person tells it.
