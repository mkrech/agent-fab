# opencode

agent-fab works with [opencode](https://opencode.ai) in two ways, which you can use together or apart:

- **opencode runs the stages.** The agent and prompt nodes of a workflow run with opencode instead of pi. pi then does not need to be installed.
- **opencode controls the board.** The opencode plugin in this package does from an opencode session what the [pi extension](control-from-pi.md) does from pi: board status, answering gates, starting and creating tickets, a status line and a notice for every new question.

You need opencode 2.x, signed in to a provider (`opencode auth login`).

## opencode runs the stages

```bash
agent-fab --agent opencode ~/calc        # opencode for every node without its own agent (or AGENT_FAB_AGENT=opencode)
```

For a repo that always runs with opencode, put it in the repo instead: `agent-fab init` asks for the agent and writes `.board/config.json` with `{ "agent": "opencode" }` (or write it yourself and commit it). `--agent` and `AGENT_FAB_AGENT` still win over it.

Or per workflow and node, with `agent=opencode` on the graph or a node (see [Agent per run or node](workflows.md#agent-per-run-or-node)). agent-fab starts `opencode acp` in the run's worktree or box for each session (another command: `AGENT_FAB_OPENCODE`), so the repo's committed `opencode.json` applies: model, agents, MCP servers, permissions. Since runs see only committed files, commit `opencode.json`, or set opencode up user-wide.

Models are named as opencode names them (`opencode models` lists them). Without a model in the workflow, opencode's own default model runs. Set that default in opencode's own settings, either the committed `opencode.json` in the run's worktree or box or user-wide (`~/.config/opencode/opencode.json`):

```jsonc
// opencode.json
{
  "$schema": "https://opencode.ai/config.json",
  "model": "anthropic/claude-sonnet-5-5"
}
```

agent-fab records the model each agent stage really used, as `provider/model` and also when it was opencode's default. It shows it on the run's line on the board, in the details of each agent stage, at the start of the stage in the run's log, in `agent-fab status --json` and `agent-fab log --json`, and in `board_status` and `board_log`. Without a model in the workflow, the recorded default stays a record: resuming, returning or retrying a run lets opencode choose again.

Before runs start, the board checks each model once with a tiny prompt, as for pi. When opencode keeps retrying a model it cannot reach, the board's header names the error (`opencode keeps retrying: ETIMEDOUT …`). `AGENT_FAB_ACP_TRACE=<file>` writes every message between agent-fab and opencode to a file; `node scripts/acp-smoke.ts <repo>` in a agent-fab checkout tries one prompt step by step.

What differs from pi, and the rest of the details: [Workflows › opencode](workflows.md#opencode).

## opencode controls the board

Add the plugin to `opencode.json`, in a repo or user-wide; opencode installs it from npm:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["agent-fab"]
}
```

From a checkout, give its path instead: `"plugins": ["/path/to/agent-fab"]`.

| In opencode | Effect |
|---|---|
| status line | `◆ <repo>: 2 running · 1 waiting` next to the prompt |
| toast | every new question: `agent-fab <repo> #<run> waits: Accept plan? (<title>) — /board to answer` |
| `/board` (also in the command palette) | pick a waiting question and answer it in opencode's dialogs (its options, or free text); with nothing waiting, the overview of the running boards |
| tool `board_status` | the boards, their runs and questions, and the backlog; per run its changes, base branch and why it cannot be merged yet; with `run` the full context of a question, with `ticket` one ticket in full |
| tool `board_answer` | answer a run's open question: `choice` and/or `text`; opencode asks for permission first |
| tool `board_start_ticket` | start a run for a ready ticket; opencode asks for permission first |
| tool `board_create_ticket` | add a ticket to the backlog; opencode asks for permission first |
| tool `board_merge` | merge a finished run into its base branch, like `m` on the board; opencode asks for permission first |
| tool `board_discard` | discard a finished run, or finish one whose pull/merge request was merged with `as=delivered`; opencode asks for permission first |
| tool `board_cancel` | cancel a running or waiting run, keeping its worktree or box; opencode asks for permission first |
| tool `board_diff` | a run's changes against its base branch, or with `stat=true` only their size |
| tool `board_log` | a run's stages, time and cost, the last agent response and the last command output |
| tool `board_update` | bring a finished run up to date with its base branch; opencode asks for permission first |
| tool `board_return` | send a finished run back with notes on what should be better, like `R`: commits changes made in the worktree or box by hand first, continues the agent session at the first agent stage (or `return_to`), and runs checks and reviews again; opencode asks for permission first |
| tool `board_resume` | resume an interrupted, cancelled or model-error run; opencode asks for permission first |
| tool `board_steer` | send a running agent a message, now or as a follow-up; opencode asks for permission first. The message is kept with the stage that got it and reaches later stages |
| tool `board_deliver` | deliver a finished run without a box as a pull/merge request; sandboxed runs cannot be delivered (`p` and `pull_request=true` are refused: merge locally or use `"sandbox": "none"`); opencode asks for permission first |
| tools `board_auto_start`, `board_auto_stop`, `board_auto_resume`, `board_auto_merge`, `board_auto_deliver`, `board_auto_discard` | the [autopilot](autopilot.md); opencode asks for permission first |

The tools are the same as in pi (see [Control from pi](control-from-pi.md) for boards, names and sockets). When opencode runs in a repo set up for agent-fab whose daemon is not running, the tools start it first. The plugin reaches agent-fab through the `agent-fab` command that comes with it, so `node` (26.4 or newer) has to be on the `PATH` opencode was started with.

**Permissions.** Answering a question, starting a run, writing a ticket, and merging, discarding, cancelling, updating, resuming, steering or delivering a run go through opencode's permission prompt, as the action `agent-fab` with what happens as resource (`Start ticket: calc: calc/03 Power operation`). opencode allows actions without a rule, so the plugin turns that into a question. To leave it to your own permission rules instead, load the plugin with the option `confirm: false`:

```jsonc
{
  "plugins": [{ "package": "agent-fab", "options": { "confirm": false } }],
  "permissions": [{ "action": "agent-fab", "resource": "*", "effect": "allow" }]
}
```

**`agent-fab` in the shell.** The model may also call [`agent-fab`](command-line.md) itself. What only looks runs as any other command; one that would act without a question (`start`, `auto`, `stop`, or anything with `--yes`) goes through the same permission, as `Run command: <command>`. This looks at the text of the command, so a script that calls `agent-fab` is not noticed: it keeps the model on the way that asks, it is no lock.

The opencode sessions agent-fab starts for its runs do not load the plugin's tools, status line or `/board`.
