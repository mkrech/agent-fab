// What a run's lines say: its state, time, versions and budget, diff.

import type { Column } from "../board/columns.ts";
import { remainingOf, workedMs } from "../engine/runner.ts";
import { errorWithResumeHint, prUrlOf, resumableStatus } from "../engine/state.ts";
import type { RunState } from "../engine/types.ts";
import { c, formatDuration, formatRunCost, formatTokens } from "./draw.ts";

const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export function spinner(now: number): string {
  return SPINNER[Math.floor(now / 120) % SPINNER.length]!;
}

export const COLUMN_COLOR: Record<Column, (s: string) => string> = {
  working: c.blue,
  pending: c.orange,
  verify: c.green,
  merge: c.lightBlue,
};

/** ELAPSED: how long it worked, without the time it lay interrupted */
export function elapsed(state: RunState, now: number): string {
  return formatDuration(workedMs(state, now));
}

/** "v3 · ⏱12m", "stop" – empty if the run has neither versions nor a budget */
export function deliveryBadge(state: RunState, now: number): string {
  const parts: string[] = [];
  const last = state.versions?.at(-1);
  if (last) parts.push(c.cyan(`v${last.n}`));
  const remaining = remainingOf(state, now);
  if (remaining !== undefined) {
    // short: ⏱12m, ⏱45s
    const short = remaining >= 60_000 ? `${Math.ceil(remaining / 60_000)}m` : `${Math.ceil(remaining / 1000)}s`;
    const text = remaining === 0 ? "time up" : `⏱${short}`;
    parts.push(remaining === 0 ? c.red(text) : remaining < 5 * 60_000 ? c.orange(text) : c.gray(text));
  }
  if (state.stopRequested && (state.status === "running" || state.status === "waiting")) parts.push(c.orange("stop"));
  return parts.join(c.darkGray(" · "));
}

function lastCommandStage(state: RunState) {
  return [...state.history].reverse().find((s) => s.type === "command" && s.status !== "running");
}

/** What a run is doing or how it ended (one line, colored) */
export function statusLine(state: RunState, now: number): string {
  switch (state.status) {
    case "waiting": {
      const kind = state.pending?.kind === "extension" ? `${state.pending.agent ?? "pi"} asks` : "?";
      return c.orange(`${kind} ${state.pending?.title ?? "waiting for an answer"}`);
    }
    case "running": {
      if (state.currentType === "command") return c.yellow(`${spinner(now)} running: ${state.currentNode}`);
      const cmd = lastCommandStage(state);
      if (state.verifyStarted && cmd && cmd.status === "failed") {
        return c.red(`✗ ${cmd.nodeId}: ${cmd.summary ?? "failed"}`) + c.gray(` → ${state.currentNode}`);
      }
      const model = state.model?.slice(state.model.lastIndexOf("/") + 1);
      const parts = [model || state.agent || "pi", formatTokens(state.stats.tokens) + " tok", formatRunCost(state.stats)];
      return c.blue(spinner(now)) + " " + c.gray(parts.join(" · "));
    }
    case "succeeded": {
      const pr = prUrlOf(state);
      if (pr) return c.green("✓ PR ") + c.gray(pr.replace(/^https?:\/\//, ""));
      const base = state.baseStatus;
      if (base && base.conflicts.length > 0) return c.red(`⚠ conflicts with ${state.baseBranch}: ${base.conflicts.join(", ")}`);
      if (base && base.behind > 0) return c.orange(`⚠ ${state.baseBranch} moved (+${base.behind}): update first`);
      const cmd = lastCommandStage(state);
      const checks = cmd ? (cmd.status === "succeeded" ? c.green(`✓ ${cmd.nodeId}`) : c.red(`✗ ${cmd.nodeId}`)) + " · " : "";
      return `${checks}${c.green("✓ ready to merge")}`;
    }
    case "failed": {
      const last = state.versions?.at(-1);
      const resumable = resumableStatus(state);
      const hint = resumable && !/resume with r/i.test(state.error ?? "") ? c.gray(" · resume with r") : "";
      if (last) return c.red("✗ failed") + c.gray(` · v${last.n} mergeable`) + hint;
      // If the run failed at a command with a FAIL line, that line is shown (details with ⏎)
      const stage = state.history.at(-1);
      if (stage?.type === "command" && stage.status === "failed" && stage.summary && !/^exit \d+$/.test(stage.summary)) {
        return c.red(`✗ ${stage.summary}`) + hint;
      }
      return c.red(`✗ ${errorWithResumeHint(state.error, resumable)}`);
    }
    case "cancelled":
      return c.gray("■ cancelled") + (state.versions?.length ? c.gray(` · v${state.versions.at(-1)!.n} mergeable`) : "");
    case "interrupted":
      return c.orange(`⚠ interrupted at ${state.currentNode ?? "?"}${state.lost && state.error ? `: ${state.error}` : ""}`);
  }
}

export function diffText(state: RunState): string {
  if (!state.diff || (state.diff.added === 0 && state.diff.removed === 0)) return c.darkGray("±0");
  return `${c.green(`+${state.diff.added}`)} ${c.red(`-${state.diff.removed}`)}`;
}
