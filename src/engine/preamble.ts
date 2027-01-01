// Context preamble for LLM stages without fidelity="full" (new pi session).
// Fabro distinguishes compact, summary:high|medium|low and truncate. agent-fab v1 builds the same
// compact preamble for all summary levels; truncate contains only the goal and run ID.

import type { RunState, StageRecord } from "./types.ts";

const HIDDEN_PREFIXES = ["internal.", "current", "graph.", "thread.", "response.", "command.output", "last_response"];

function clip(text: string, max: number, fromEnd = false): string {
  if (text.length <= max) return text;
  return fromEnd ? `…${text.slice(text.length - max)}` : `${text.slice(0, max)}…`;
}

/** One line for a stage, in the order the preamble and the delta list them */
function stageLine(stage: StageRecord): string {
  const extra = stage.summary ? ` – ${stage.summary}` : "";
  return `- ${stage.nodeId} (${stage.type}): ${stage.status}${extra}`;
}

/**
 * Notes the person sent a run back with (stage type "note"), and messages they sent a running
 * stage, verbatim and in full. The stage that got the messages is named.
 */
function personSections(stages: readonly StageRecord[]): string[] {
  const out: string[] = [];
  for (const stage of stages) {
    if (stage.type === "note" && stage.notes?.trim()) {
      const heading = stage.summary ? `The run was ${stage.summary} with these notes from the person:` : "The run was returned with these notes from the person:";
      out.push("", heading, stage.notes);
    }
    if (stage.messages && stage.messages.length > 0) {
      out.push(
        "",
        `The person sent ${stage.nodeId} these messages while it ran (messages from the person count more than the ticket where they differ):`,
      );
      for (const message of stage.messages) {
        out.push(`${message.mode === "steer" ? "steer" : "follow-up"} › ${message.text}`);
      }
    }
  }
  return out;
}

/** An answer ends with what it decided (the routing JSON with a review's notes): cut the middle */
function clipAnswer(text: string): string {
  const max = 4000;
  return text.length <= max ? text : `${text.slice(0, max / 4)}\n[…]\n${text.slice(text.length - (max * 3) / 4)}`;
}

/** The answers of these stages, the latest one per node: two reviews in a row both have their say */
function answers(state: RunState, stages: StageRecord[], title: string): string[] {
  const nodes = [...new Set(stages.filter((s) => s.type === "agent" || s.type === "prompt").map((s) => s.nodeId).reverse())].reverse();
  return nodes.flatMap((node) => {
    const response = state.context[`response.${node}`];
    return typeof response === "string" && response.trim() ? ["", `${title} ${node}:`, "```", clipAnswer(response.trim()), "```"] : [];
  });
}

/** Long enough for a review's notes: the next review has to see all that was asked for */
function formatValue(value: unknown): string {
  const s = typeof value === "string" ? value : JSON.stringify(value);
  return clip(s.replace(/\s+/g, " "), 4000);
}

/**
 * sub: name and goal of the delivery or update the stage belongs to. since: for a thread whose
 * session is lost, the history index from which on it has not seen the answers of other stages.
 */
export function buildPreamble(state: RunState, fidelity: string, sub?: { name: string; goal: string }, since?: number): string {
  const lines: string[] = [];
  lines.push(`## Context from the run so far (agent-fab, workflow ${state.workflowName}, run ${state.id})`);
  lines.push(`Goal: ${state.goal}`);
  if (sub) lines.push(`Sub-workflow ${sub.name}, its goal: ${sub.goal}`);
  if (fidelity === "truncate") return lines.join("\n");
  lines.push(`Working directory: ${state.box ? "separate clone in a sandbox" : "separate git worktree"} on branch ${state.branch} (base: ${state.baseBranch})`);

  const done = state.history.filter((s) => s.status !== "running" && s.status !== "waiting");
  if (done.length > 0) {
    lines.push("", "Stages so far:");
    for (const stage of done) lines.push(stageLine(stage));
    lines.push(...personSections(done));
  }

  const ctx = Object.entries(state.context).filter(([k]) => !HIDDEN_PREFIXES.some((p) => k.startsWith(p)));
  if (ctx.length > 0) {
    lines.push("", "Context:");
    for (const [key, value] of ctx) lines.push(`- ${key}: ${formatValue(value)}`);
  }

  // Last LLM response and last command output, so follow-up stages can build on them
  const missed = since === undefined ? [] : answers(state, state.history.slice(since).filter((s) => done.includes(s)), "Last response from");
  lines.push(...(missed.length > 0 ? missed : answers(state, done.filter((s) => s.type === "agent" || s.type === "prompt").slice(-1), "Last response from")));
  const lastCommand = [...done].reverse().find((s) => s.type === "command");
  const commandOutput = state.context["command.output"];
  if (lastCommand && typeof commandOutput === "string" && commandOutput.trim()) {
    lines.push("", `Output of ${lastCommand.nodeId} (${lastCommand.summary ?? lastCommand.status}, tail):`, "```", clip(commandOutput.trim(), 3000, true), "```");
  }
  return lines.join("\n");
}

/**
 * For continued thread sessions (fidelity="full"): what happened since this thread's last stage,
 * e.g. failed checks or answers at a human gate. Without this block a fix node in the thread
 * would know nothing about the output of the command node in between.
 */
export function buildDelta(state: RunState, sinceIndex: number, currentIndex: number): string | undefined {
  const between = state.history.slice(sinceIndex, currentIndex);
  if (between.length === 0) return undefined;
  const lines = ["## New since your last stage"];
  for (const stage of between) lines.push(stageLine(stage));
  lines.push(...personSections(between));
  const lastCommand = [...between].reverse().find((s) => s.type === "command");
  const output = state.context["command.output"];
  if (lastCommand && typeof output === "string" && output.trim()) {
    lines.push("", `Output of ${lastCommand.nodeId} (tail):`, "```", clip(output.trim(), 3000, true), "```");
  }
  lines.push(...answers(state, between, "Response from"));
  return lines.join("\n");
}

function minutes(ms: number): string {
  const m = ms / 60_000;
  return m >= 10 ? String(Math.round(m)) : m.toFixed(1).replace(/\.0$/, "");
}

/**
 * Time budget, versions and stop request as a short block for every LLM prompt.
 * Undefined if the run has neither a budget nor versions.
 */
export function budgetStatus(state: RunState, elapsedMs: number, usesVersions: boolean): string | undefined {
  const versions = state.versions ?? [];
  if (state.budgetMs === undefined && !usesVersions && !state.stopRequested) return undefined;
  const lines = ["## Delivery status"];
  if (state.budgetMs !== undefined) {
    const used = Math.max(0, elapsedMs - (state.budgetBaseMs ?? 0));
    const remaining = Math.max(0, state.budgetMs - used);
    lines.push(`- Time budget: ${minutes(remaining)} of ${minutes(state.budgetMs)} min left`);
    if (remaining === 0) lines.push("- The budget is used up: do not start anything new, only finish the current version cleanly.");
    else if (remaining < 5 * 60_000) lines.push("- Little time left: only take on one small, safe improvement.");
  }
  if (versions.length > 0) {
    const last = versions.at(-1)!;
    lines.push(`- Published versions: ${versions.map((v) => `v${v.n}`).join(", ")} (latest v${last.n}, ${last.commit.slice(0, 7)})`);
  } else if (usesVersions) {
    lines.push("- No version published yet: deliver a small, runnable v1 first.");
  }
  if (state.stopRequested) lines.push("- Stop requested: finish this version, then the run ends.");
  return lines.join("\n");
}

export function routingContract(labels: string[], nodeIds: string[]): string {
  const lines = [
    "## Routing",
    "End your final response with exactly one JSON object (as the last object in the text) with at least one of these fields:",
    '- "outcome": "succeeded" | "failed" | "partially_succeeded" | "skipped"',
    '- "preferred_next_label": label of the desired next edge',
    '- "suggested_next_ids": list of node IDs in order of preference',
    '- "failure_reason": reason when "failed"',
    '- "context_updates": object with values for the run context',
  ];
  if (labels.length > 0) lines.push(`Possible labels: ${labels.map((l) => JSON.stringify(l)).join(", ")}`);
  if (nodeIds.length > 0) lines.push(`Possible next nodes: ${nodeIds.join(", ")}`);
  lines.push('Example: {"outcome": "succeeded", "preferred_next_label": "Approve"}');
  return lines.join("\n");
}
