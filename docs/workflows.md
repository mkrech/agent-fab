# Workflows

Workflows are `.dot` files in `.board/workflows/`. `.fabro` files from earlier versions are no longer loaded: the board and `agent-fab check` name them and say to rename them to `.dot`. agent-fab re-reads them on every `s` on a ticket; active runs keep their graph. The bundled ones appear in the dialog with "(example)", but only as long as the repo has no file with the same name; `agent-fab init` copies them along with `prompts/` and `scripts/` into the repo, where you can adapt them. Workflows are [Graphviz DOT](https://graphviz.org/doc/info/lang.html) graphs (`digraph`), so any DOT tool can draw them, e.g. `dot -Tsvg implement-ticket.dot -o implement-ticket.svg`. Node shapes and attributes follow [Fabro's conventions](https://docs.fabro.sh/reference/dot-language), with a few agent-fab extensions (marked "agent-fab" below):

```dot
digraph QuickTicket {
    graph [goal="Implement the ticket {{ inputs.ticket }}", max_node_visits=4]
    start [shape=Mdiamond]
    exit  [shape=Msquare]

    subgraph cluster_impl {
        label = "Implementation"
        node [thread_id="impl", fidelity="full"]
        implement [prompt="@prompts/ticket/implement.md"]
        fix       [prompt="The checks are failing. Fix the root cause."]
    }
    checks  [script="@scripts/check.sh"]
    resolve [script="@scripts/ticket/resolve.sh"]

    start -> implement -> checks
    checks -> resolve [condition="outcome=succeeded"]
    checks -> fix
    fix -> checks
    resolve -> exit [condition="outcome=succeeded"]
}
```

| In the workflow | In agent-fab |
|---|---|
| `box` (agent) | pi with tools in the worktree or box |
| `tab` (prompt) | pi with `--no-tools`, own session |
| `parallelogram` / `script=` | shell in the worktree or box, exit code 0 = `succeeded` |
| `hexagon` (human) | the run waits for your answer; options from edge labels (`[A] Approve`), `freeform=true` for free text |
| `diamond` (conditional) | evaluates `condition=`; see [Conditions](#conditions) |
| `import="file.dot"` | copies another workflow in at this point; see [Imports](#imports) |
| `thread_id` + `fidelity="full"` | one pi session across several nodes; follow-up nodes get "New since your last stage" (e.g. the check output) |
| `model_stylesheet`, `model`, `provider`, `reasoning_effort` | `--model`, `--provider`, `--thinking`; see [Models](#models) |
| `output_schema="routing"` | routing JSON at the end of the response, with correction rounds; on command nodes the last JSON line of the output. If the command fails (exit ≠ 0), the JSON can still choose the edge (`preferred_next_label`, `suggested_next_ids`, `context_updates`), the outcome stays `failed` |
| `max_visits`, `max_node_visits`, `max_retries`, `on_failure`, `retry_target`, `goal_gate`, `timeout` | limits, retries and failure routing per node or graph |
| `timeout="30m"` on an agent node | cancels the agent when its time is up; the stage fails ("Timeout"), what it did so far is committed, and the run takes the edge for a failed stage. The time one of its questions waits for you does not count |
| `{{ goal }}`, `{{ inputs.X }}` | placeholders; `inputs.task` is the ticket's number and title, `inputs.ticket` its path; every other `inputs.X` becomes a field of its own in the dialog of `s` (the autopilot and `board_start_ticket` cannot fill such a field) |
| `prompt="@file.md"`, `script="@file.sh"` | file relative to the workflow file, read in at load time; in scripts, placeholders are shell-quoted, so write them without quotes (`spec={{ inputs.spec }}`, not `"{{ inputs.spec }}"`); `agent-fab check` warns about quoted ones |
| `phase="plan"`, `"work"`, `"verify"` (agent-fab) | where `board_status` says the run stands while the node runs: `plan` and `work` are Working, `verify` is Verify; from the first `verify` the run stays in Verify, except for `plan`. Without it: command nodes are `verify`, all others `work` |
| `pull_request=true` on the graph (agent-fab) | after a successful run without a box, deliver it as a pull/merge request automatically; a sandboxed run cannot be delivered (`pull_request=true` and `p` are refused: merge locally or use `"sandbox": "none"`); see [Pull requests](pull-requests.md) |
| `update=true` on the graph (agent-fab) | marks `lib/update.dot`, the building block for `u`; see [Updating a run](board.md#updating-a-run) |
| `return_to="node"` on the graph (agent-fab) | the agent stage `R` returns a finished run to; without it the first agent stage of the workflow. `agent-fab check` reports a `return_to` that names no agent stage; see [Returning a run with notes](board.md#returning-a-run-with-notes) |

Command nodes and pi see the environment variables `AGENT_FAB=1`, `AGENT_FAB_RUN_ID`, `AGENT_FAB_TITLE`, `AGENT_FAB_BRANCH` and `AGENT_FAB_BASE_BRANCH`. Because agent-fab commits a checkpoint after every stage, a plain `git diff` is usually empty; the changes of a run are shown by `git diff "$AGENT_FAB_BASE_BRANCH"...HEAD`. Checkpoints, version tags and the final commit before a merge run no git hook, neither from `.git/hooks` nor from `core.hooksPath`; the merge into the checked-out branch runs them as usual, as does a commit the person or the agent makes. For a sandboxed run the merge leaves the repo's hooks out too (the board says so), and only allowed git filter, merge and diff programs may be configured; see [Sandbox](sandbox.md#what-it-protects-and-what-not).

Bundled in `examples/workflows/`:

| Workflow | Flow |
|---|---|
| `implement-ticket` | implement → checks ⇄ fix → review against the acceptance criteria → resolve (sets the ticket's `Status:` to `resolved`); no gate, started with `s` on a [backlog](backlog.md) ticket |
| `quick-ticket` | implement → checks ⇄ fix → resolve, no review; for tickets with the line [`Workflow: quick-ticket`](backlog.md#which-workflow-a-ticket-runs) |
| `thorough-ticket` | like `implement-ticket`, with two reviews that share the work: `review` checks the acceptance criteria and their tests, `second_review` the code (bugs, security, design), and runs the program like a hostile user to break it. Both always run, one after the other; if either asks for changes, `implement` gets the findings of both, and the checks and both reviews run again. Another model for the second one: `#second_review` in the stylesheet |
| `versions-ticket` | next → checks ⇄ fix (green = version vN) → audit against the acceptance criteria → next version until every one is met (→ resolve), the budget is used up or stop (`f`); see [below](#versions-and-time-budget) |
| `research-ticket` | research → sources ⇄ fix → review → resolve: answers a question in `docs/research/`, changes no code. `sources` is a script (`scripts/ticket/check-research.sh`) that checks the document's sections and that its links and files exist; `review` opens the sources and compares; see [Backlog](backlog.md#which-workflow-a-ticket-runs) |
| `audit-ticket` | spec → inspect → points ⇄ fix → review → again → resolve: compares the finished feature with its `spec.md` and writes `audit.md` and a ticket for each gap, changes no code. `spec` fails the run if there is no spec; `points` (`scripts/ticket/check-audit.sh`) checks that no point is left out and each gap has a ticket; `review` tries to prove the verdicts wrong; `again` writes the ticket for the next audit if something was missing; see [Backlog](backlog.md#which-workflow-a-ticket-runs) |

Every run belongs to a ticket, so a workflow of your own needs two things: it reads the ticket (`{{ inputs.ticket }}` somewhere in a prompt or script), which is how the board recognises it, and its last stage sets the ticket's `Status:` (`script="@scripts/ticket/resolve.sh"`). A `.dot` file without `inputs.ticket` can still be a building block for [imports](#imports).

Returning a finished run with notes (`R`, `agent-fab return`, `board_return`) works with the bundled ticket workflows unchanged: without `return_to` it goes back to their first agent stage (`implement`, `research`, `inspect`; `next` in `versions-ticket`), and their reviews, which have sessions of their own, see the notes and that the run was returned in their context. A workflow with several agent stages can name another with `return_to="node"`; see [Returning a run with notes](board.md#returning-a-run-with-notes).

Messages the person sends a running agent (steer or follow-up) are kept with the stage that got them, and later agent stages get them in their context with that stage's name, in new sessions and continued threads alike, as with the notes; see [Messages to a running agent](board.md#messages-to-a-running-agent).

You can validate a workflow with `agent-fab check <file>`; errors are also shown in the dialog of `s`, which then refuses to start. Known gaps (e.g. parallel nodes) and design decisions are in [docs/decisions.md](decisions.md).

## Conditions

Edges choose the next stage with `condition=`, e.g. `checks -> exit [condition="outcome=succeeded"]`.

| Part | Meaning |
|---|---|
| `key op value` | compare a key with a value |
| `key` | true if the key is set and not empty, `false` or `0` |
| `!`, `&&`, `\|\|` | not, and, or; `&&` binds tighter than `\|\|`; there are no parentheses |
| `outcome`, `preferred_label` | outcome and chosen label of the previous stage |
| `context.KEY` (or `KEY`) | a value in the run's context, e.g. set by `context_updates` |
| `internal.stage_changed` | true if the previous stage changed files (agent-fab); e.g. to check again after a review that did: `review -> checks [condition="preferred_label!=Changes && internal.stage_changed", weight=2]` |
| `internal.label.NODE` | the label the stage NODE chose last, empty if none (agent-fab); lets a later stage's edge depend on it, e.g. after two reviews in a row: `second_review -> implement [condition="internal.label.review!=Approve", weight=3]` |
| other `internal.*` | budget and versions, see [Versions and time budget](#versions-and-time-budget) |

| Operator | Compares |
|---|---|
| `=`, `!=` | as numbers if both sides are numbers, otherwise as text |
| `>`, `<`, `>=`, `<=` | numbers only; false if a side is not a number |
| `contains` | text contains the value; on a list, one element equals it |
| `matches` | JavaScript regular expression; false if the expression is invalid |

A value ends at the next space, `&&` or `||`. A value with spaces or operators goes in double quotes, written `\"` inside the DOT attribute: `condition="context.status=\"needs review\""`.

**Backslashes are read twice.** The DOT string turns `\\` into `\` and `\"` into `"` and keeps other pairs such as `\d` as they are. Then, inside a quoted condition value, every backslash escapes the next character and is dropped, so `\d` becomes `d`. This matters for `matches`:

| In the `.dot` file | Regular expression | Matches `v12`? |
|---|---|---|
| `condition="v matches ^v\d+$"` | `^v\d+$` | yes: unquoted values keep their backslashes |
| `condition="v matches \"^v\d+$\""` | `^vd+$` | no: the quotes drop the backslash |
| `condition="v matches \"^v\\\\d+$\""` | `^v\d+$` | yes: four backslashes, two for DOT, two for the quotes |

Leave regular expressions without spaces unquoted.

## Imports

A node with `import` copies another workflow file into this one, as in [Fabro](https://docs.fabro.sh/workflows/imports): one file can be a workflow of its own and a building block of others.

```dot
research [prompt="Read what the ticket {{ inputs.ticket }} touches and note what matters in docs/research.md."]
build    [import="implement-ticket.dot", model="kiro/claude-opus-5-5"]
start -> research -> build
build -> exit [condition="outcome=succeeded"]
```

The import happens when the workflow is loaded; after that there is one graph and no boundary at run time:

- The imported nodes get the placeholder as prefix (`build.review`) and keep their own graph's defaults (`max_node_visits`, `default_max_retries`, `retry_target`, `on_failure`, `default_fidelity`, `default_thread`, `agent`, `pi.*`, a `model_stylesheet` without placeholders).
- Edges into the placeholder, and `retry_target` or a gate default naming it, lead to the imported workflow's first step (its start needs exactly one plain edge; a `retry_target` at its start inside it means that step, too). Edges into its exit lead back to the placeholder, which passes on the outcome of the last step: `build -> exit [condition="outcome=succeeded"]` continues only if `implement-ticket` ended well. A failure without a matching edge inside fails the run, as anywhere else.
- On the placeholder, `model`, `provider`, `reasoning_effort`, `fidelity`, `max_retries` and `agent` are defaults for the imported agent and prompt nodes, `thread_id` for its agent nodes (their own values win); `class` is added to all imported nodes, together with a class named after the placeholder (`.build` in the stylesheet). Other attributes are an error.
- There are no inputs of its own: imported prompts see the run's `inputs`, `vars` and goal. Goal gates count at the end of the run. An edge back to the placeholder runs the imported steps again, and their visits add up.
- Paths are relative to the importing file (also `@file` and `~/`); imports may import, cycles are an error. `agent-fab check` reports problems of imported nodes at the line of the import.

Up to 0.7, agent-fab also had sub-workflows with a boundary at run time (`shape=house`, `stack.child_workflow`, `inputs.NAME`, `manager.*`); `agent-fab check` now reports such a node as an error. agent-fab attaches the delivery as PR/MR (`lib/deliver-pr.dot`, see [Pull requests](pull-requests.md)) and the update (`lib/update.dot`, `u`) to every run itself.

## Checks

The example workflows check with `.board/check.sh` in the run's worktree or box (via `scripts/check.sh`). What a project checks is thus in the repo, not in the workflow. Without the file, `npm test` still runs when `package.json` exists; otherwise the check fails with "No check configured".

Convention for `check.sh`:

- exit code non-zero if build or tests fail
- also an error if **no tests are found**, unless `AGENT_FAB_ALLOW_NO_TESTS=1` is set, e.g. to try the check by hand in a repo that is still empty. Note: `python3 -m unittest` and pytest exit with code 5 when there are no tests

This is how the file is created:

- `agent-fab init` creates a template matching the detected stack (Node, Python with uv, Python, Rust, Go); an existing `check.sh` is left untouched
- in a Python project `init` asks whether the checks run [ruff](https://docs.astral.sh/ruff/) before the tests, and proposes it if it is installed (with uv also if `uv.lock` has it). The line is `ruff check --select E9,F .`: syntax errors, unknown names, unused imports and variables, no style rules. A project with its own ruff settings (`ruff.toml`, `.ruff.toml` or `[tool.ruff]` in `pyproject.toml`) gets `ruff check .`, so that they apply. To add ruff to an existing `check.sh`, put the line before the tests
- if ruff already reports something in the code there is, `init` says so: fix it before the first run, otherwise that run has to

The agent nodes should not modify `check.sh` afterwards. This is not enforced, so watch for it in the diff before merging.

## Versions and time budget

For "ship a small v1 early, then improve version by version":

| Attribute | Where | Effect |
|---|---|---|
| `budget="20m"` | graph | time budget of the run; counts only runtime, no pauses between interruption and resume. Changeable during the run with `b` |
| `budget_steer=true` | graph | if the budget runs out during an LLM stage (or a stop arrives), the agent is told once via steer |
| `version=true` | node | after success: commit changes, tag `run/<id>/v<n>`; no new tag if nothing changed since the last version |

Conditions can use `internal.remaining_min`, `internal.elapsed_min`, `internal.budget_exhausted`, `internal.stop_requested` and `internal.version_count`. Agents see the remaining budget and versions in the "Delivery status" block.

When merging (`m`), runs with versions take **the last published version**, not work started later; this works even if the run failed or was cancelled afterwards. The tags remain after the merge; on discard (`d`) they are deleted. The line below the list shows `v2 · ⏱12m` for the selected run, the detail view: budget and version list.

## Models

Which model a node gets is decided in this order (the first wins):

1. `model`, `provider`, `reasoning_effort` on the node
2. `model_stylesheet` in the graph
3. pi's default from `~/.pi/agent/settings.json` (`defaultProvider`, `defaultModel`, `defaultThinkingLevel`), opencode's default from its settings (see [opencode](opencode.md)), or Claude Code's default (see [Claude Code](claude-code.md))

```dot
graph [goal="{{ inputs.task }}", max_node_visits=4,
       model_stylesheet="* { model: kiro/claude-sonnet-5-5; reasoning_effort: medium; } .implementation { reasoning_effort: high; }"]
```

Selectors: `*` < shape (`box`, `tab`) < `.class` (also from subgraph labels, `"Implementation"` → `.implementation`) < `#node-id`. Models always with a provider prefix; available ones are shown by `pi --list-models`.

agent-fab records the model each agent stage really used as `provider/model`, including the agent's default when the workflow names none and a change between stages or after a resume. The board's run line shows the latest one, the details and `board_log` show each stage's, and `agent-fab status --json`, `agent-fab log --json` and `board_status` include it. An agent that does not report its model works as before and shows nothing (or the workflow's model, when one is named). Resuming, returning or retrying a run never turns a recorded default into a fixed model: without a model in the workflow, the agent chooses again.

- Nodes in the same thread keep the model of the first node; a different model needs its own session.
- `implement-ticket` and `thorough-ticket` set `reasoning_effort="high"` on nodes of theirs; this wins over stylesheet and default. For a different level, copy the file into the repo with `agent-fab init` and change it there. High levels make runs noticeably slower and more expensive.

## Agent per run or node

Agent and prompt nodes run with an agent backend: `pi`, `opencode` or `claude`. `agent` on the graph (for all nodes) or on an individual agent or prompt node picks it; without it, the board's default runs them. That is, in this order:

1. `agent-fab --agent <pi|opencode|claude>`
2. the environment variable `AGENT_FAB_AGENT`
3. `agent` in the repo's `.board/config.json`, which `agent-fab init` writes: `{ "agent": "opencode" }`. Commit it, and everyone running the repo's board gets the same agent.
4. `pi`

The daemon reads it when it starts: after changing `config.json`, `agent-fab stop` (once no run is active), then `agent-fab`. `agent-fab status` shows the agent of the running daemon, and the board warns when it opens on a daemon that runs another agent than it would start now. An unknown agent or a `config.json` that is not valid JSON stops the board with a message.

```dot
graph [goal="{{ inputs.task }}", agent=opencode]
review [prompt="…", agent=pi, model="kiro/claude-opus-5-5"]
```

- An agent the board does not have is an error when the workflow loads (and in `agent-fab check`); the message lists the available ones.
- The nodes of a thread share one session, so they must use the same agent (an error otherwise).
- Attributes of another backend than a node's own (e.g. `pi.mcp` on a node of another agent) only cause a warning.
- The model check before runs asks each model's own backend; the board names the agent of a model when it is not the default.

### opencode

agent-fab runs opencode through the Agent Client Protocol: `opencode acp`, one process per session, in the run's worktree or box (another command: `AGENT_FAB_OPENCODE`). Sign in first (`opencode auth login`); the run's opencode configuration (agents, MCP servers, permissions) applies.

- Models as opencode names them, `provider/model` (`opencode models` lists them): `model="anthropic/claude-sonnet-5-5"`, or `provider` and `model` separately. A model without a provider works when exactly one provider offers it. `reasoning_effort` picks one of the model's variants; one the model does not have is ignored (the log says so).
- opencode's permission requests show up on the board as a question ("opencode asks"), like a human gate.
- Cost and tokens come from opencode and show on the board as with pi.
- If opencode does not answer (e.g. the model check runs out of time), `AGENT_FAB_ACP_TRACE=<file>` writes every ACP message and opencode's own log to that file; `node scripts/acp-smoke.ts <repo>` in a agent-fab checkout tries one prompt step by step.
- A thread (`fidelity=full`) continues after a restart with opencode's saved session.
- Differences to pi: prompt nodes keep their tools (ACP has no switch for that), and steering (a note to the running agent, the time budget running out, a requested stop) cancels the current turn and sends the note as the next prompt. `pi.*` attributes do not apply.

### Claude Code

agent-fab runs Claude Code through the same Agent Client Protocol backend as opencode: `claude-agent-acp`, one process per session, in the run's worktree or box (another command: `AGENT_FAB_CLAUDE`). Install the adapter and sign in to Claude Code first; models, permissions, limits and cost are described in [Claude Code](claude-code.md).

- Models: `default`, `opus`, `fable`, `sonnet`, `haiku`; `model="opus"` works with `provider="anthropic"` and without a provider. An unknown model lists the offered ones.
- agent-fab sets the permission mode to `auto`, or `acceptEdits` where `auto` is not offered; `bypassPermissions` is never set, and the run's log names the mode. What Claude still asks appears as a question on the board.
- Threads continue after a restart, and steering, cancelling, cost and tokens work as with opencode.

## pi resources per run or node

Without specifying anything, pi loads all installed extensions, skills and MCP servers in every run. This can be restricted on the graph (for all nodes) or on an individual agent or prompt node:

```dot
graph [goal="{{ inputs.task }}", pi.extensions=none, pi.mcp=false]
implement [prompt="…", pi.skills="./skills/tdd"]
review    [prompt="…", pi.extensions="builtin:mcp, ./ext/guard.ts"]
```

| Attribute | Values | pi arguments |
|---|---|---|
| `pi.extensions` | `all` (default), `none`, list of paths or `builtin:<name>` | `--no-extensions`, per entry `-e` |
| `pi.skills` | `all` (default), `none`, list of paths | `--no-skills`, per entry `--skill` |
| `pi.mcp` | `true` (default), `false` | `--no-mcp` |

Paths are relative to the run's root (its worktree or box), i.e. to the repo. In a thread, nodes share one pi session; the setting of the first executed node applies. Note: if the provider or the subagent tool comes from an extension (e.g. `pi-provider-kiro`, `pi-subagents`), it must be listed under `pi.extensions`.
