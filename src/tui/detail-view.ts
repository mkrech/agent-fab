// Run detail: execution path on the left, the selected stage on the right.

import type { RunState, StageRecord } from "../engine/types.ts";
import { columnFor } from "../board/columns.ts";
import { remainingOf } from "../engine/runner.ts";
import { deliveryStateBlocker, errorWithResumeHint, prUrlOf, resumableStatus, sandboxOf } from "../engine/state.ts";
import { COLUMN_COLOR, diffText, elapsed, spinner, statusLine } from "./run-status.ts";
import { box, c, fit, formatDuration, formatRunCost, formatTokens, sanitize, spread, visibleWidth, wrapText } from "./draw.ts";
import { openPastDiff } from "./diff-view.ts";
import type { BoardHost } from "./host.ts";
import { matchesKey } from "./keys.ts";
import { renderMarkdown } from "./markdown.ts";
import { handleCommonRunKeys } from "./run-keys.ts";
import { SCROLL_HINT, scrollKey, scrollLines } from "./scroll.ts";
import type { View } from "./view-types.ts";
import { openSavedLog } from "./watch-view.ts";

export interface DetailModel {
  run: RunState;
  stageIndex: number;
  scroll: number;
  /** Workflow nodes that have never been visited */
  unvisited: string[];
  /** The run did a ticket that can be shown (i) */
  ticket?: boolean;
  /** The run left the board and is only looked at: what became of it, e.g. "merged into main" */
  past?: string;
  now: number;
}

const TYPE_SHORT: Record<string, string> = {
  start: "start",
  exit: "exit",
  agent: "agent",
  prompt: "prompt",
  command: "cmd",
  human: "human",
  conditional: "cond",
  note: "note",
};

export function stageIcon(stage: StageRecord, now: number): string {
  switch (stage.status) {
    case "succeeded":
      return c.green("✓");
    case "partially_succeeded":
      return c.yellow("◐");
    case "failed":
      return c.red("✗");
    case "skipped":
      return c.gray("↷");
    case "running":
      return c.blue(spinner(now));
    case "waiting":
      return c.orange("?");
    case "cancelled":
      return c.gray("■");
  }
}

function stageDuration(stage: StageRecord, now: number): string {
  return formatDuration((stage.endedAt ?? now) - stage.startedAt);
}

function stageDetails(run: RunState, stage: StageRecord | undefined, width: number, now: number): string[] {
  if (!stage) return [c.gray("No stage yet.")];
  const lines: string[] = [];
  const kv = (k: string, v: string) => lines.push(`${c.gray(fit(k, 10))} ${v}`);
  lines.push(c.bold(c.white(`${stage.label}`)) + c.gray(`  (${stage.nodeId})`));
  kv("Type", stage.type);
  kv("Status", `${stageIcon(stage, now)} ${stage.status}${stage.summary && stage.type !== "human" ? c.gray(` – ${stage.summary}`) : ""}`);
  kv("Visit", String(stage.visit) + (stage.attempts && stage.attempts > 1 ? c.orange(` · attempt ${stage.attempts}`) : ""));
  kv("Duration", stageDuration(stage, now));
  if (stage.model) kv("Model", stage.model);
  if (stage.route) kv("Route", `${stage.route}${stage.next ? c.gray(` → ${stage.next}`) : ""}`);
  if (stage.error) kv("Error", c.red(errorWithResumeHint(stage.error, resumableStatus(run))));
  if (stage.messages && stage.messages.length > 0) {
    lines.push("", c.gray("Messages from you"));
    for (const message of stage.messages) {
      const prefix = message.mode === "steer" ? "steer › " : "follow-up › ";
      lines.push(...wrapText(sanitize(`${prefix}${message.text}`), width));
    }
  }
  const output = stageOutput(run, stage, width);
  if (output) lines.push("", c.gray(output.heading), ...output.lines);
  return lines;
}

/** What a stage put out: an agent's last response, the end of a command's output, a gate's answer or question */
function stageOutput(run: RunState, stage: StageRecord, width: number): { heading: string; lines: string[] } | undefined {
  const isLast = run.history.at(-1) === stage;
  let body: string | undefined;
  let heading = "";
  /** Agent and prompt responses are Markdown; command output and gate answers are not */
  let markdown = false;
  if (stage.type === "agent" || stage.type === "prompt") {
    const text = run.context[`response.${stage.nodeId}`];
    if (typeof text === "string") {
      body = text;
      heading = "Last response";
      markdown = true;
    }
  } else if (stage.type === "command") {
    const later = run.history.slice(run.history.indexOf(stage) + 1).some((s) => s.type === "command");
    const out = run.context["command.output"];
    if (!later && typeof out === "string") {
      body = out;
      heading = "Output (tail)";
    }
  } else if (stage.type === "human") {
    // Answer of this visit (the context only holds the gate's last answer)
    const note = stage.summary ? / – "(.*)"$/s.exec(stage.summary) : null;
    if (stage.summary && stage.status !== "waiting") {
      body = note ? `${stage.summary.slice(0, note.index)}\n\nNote: ${note[1]}` : stage.summary;
      heading = "Answer";
    }
    if (isLast && run.pending) {
      body = run.pending.title;
      heading = "Open question (a = answer)";
    }
  } else if (stage.type === "note") {
    if (stage.notes) {
      body = stage.notes;
      heading = "Notes from you";
    }
  }
  if (body === undefined) return undefined;
  const wrapped = markdown ? renderMarkdown(body, width) : wrapText(sanitize(body), width);
  return { heading, lines: stage.type === "command" ? wrapped.slice(-200) : wrapped };
}

const loopsOf = (run: RunState) => Object.values(run.visits).filter((v) => v > 1).length;

/** What the space below the path shows of a run that is not working: its question, its error, or what its last stage put out */
function resultOf(run: RunState, width: number): { title: string; lines: string[] } {
  const q = run.status === "waiting" ? run.pending : undefined;
  if (q) {
    const text = (s: string) => wrapText(sanitize(s.trim()), width);
    const details = q.details ? ["", ...(q.detailsFormat === "markdown" ? renderMarkdown(q.details, width) : text(q.details))] : [];
    return { title: "Question · a answer", lines: [...text(q.title).map((l) => c.orange(l)), ...(q.message ? text(q.message) : []), ...details] };
  }
  const stage = run.history.findLast((s) => s.type !== "start" && s.type !== "exit");
  const rawError = stage?.error ?? (run.status === "failed" ? run.error : undefined);
  const error = rawError === undefined ? undefined : errorWithResumeHint(rawError, resumableStatus(run));
  const output = stage && stageOutput(run, stage, width);
  const lines = [...(error ? [...wrapText(sanitize(error), width).map((l) => c.red(l)), ""] : []), ...(output?.lines ?? [])];
  return { title: `${error ? "Error" : (output?.heading ?? "Result")}${stage ? ` · ${stage.nodeId}` : ""}`, lines: lines.length > 0 ? lines : [c.gray("No output saved.")] };
}

export interface BesideModel {
  run: RunState;
  unvisited: string[];
  /** The run left the board, see DetailModel */
  past?: string;
  now: number;
}

/**
 * A run beside the list: the path it took, and below it what it is doing or ended with. For a
 * working run the lines end where its live log begins.
 */
export function renderBesideRun(model: BesideModel, width: number, height: number): { lines: string[]; log: boolean } {
  const { run, now } = model;
  const inner = width - 1;
  const rule = (title: string) => c.darkGray("─ ") + c.gray(title) + c.darkGray(` ${"─".repeat(Math.max(0, inner - visibleWidth(title) - 3))}`);
  const active = run.status === "running" || run.status === "waiting" || run.status === "interrupted";
  const loops = loopsOf(run);
  const lines = [
    c.bold(c.white(sanitize(run.title))),
    spread(model.past ? c.green(`✓ ${model.past}`) : statusLine(run, now), `${c.gray(elapsed(run, now))} ${diffText(run)}`, inner),
    rule(`Path · ${run.history.length} stages${loops > 0 ? ` · ${loops} ${loops === 1 ? "loop" : "loops"}` : ""}`),
  ];
  // up to half of the height, the last stages of a long path
  const room = Math.max(3, Math.floor((height - lines.length - 1) / 2));
  const hidden = run.history.length > room ? run.history.length - room + 1 : 0;
  if (hidden > 0) lines.push(c.gray(`… ${hidden} earlier, o shows all`));
  for (const stage of run.history.slice(hidden)) {
    // what the status does not say: why it failed, what was answered, where it went on
    const why = stage.summary && (stage.status !== "succeeded" || stage.type === "human" || stage.type === "note") ? c.gray(sanitize(stage.summary).replaceAll("\n", " ")) : "";
    lines.push(`${stageIcon(stage, now)} ${fit(stage.nodeId, 14)} ${c.gray(`${fit(TYPE_SHORT[stage.type] ?? stage.type, 6)} ${stageDuration(stage, now).padStart(7)}`)}  ${why}`);
  }
  if (active && model.unvisited.length > 0) lines.push(c.darkGray(`○ not visited: ${model.unvisited.join(", ")}`));
  if (run.status === "running") {
    lines.push(rule(`Live · ${run.currentNode ?? ""}`));
    return { lines: lines.map((l) => ` ${fit(l, inner)}`), log: true };
  }
  const result = resultOf(run, inner);
  lines.push(rule(result.title));
  const left = Math.max(1, height - lines.length);
  if (result.lines.length > left) lines.push(...result.lines.slice(0, left - 1), c.gray(`… ${result.lines.length - left + 1} more lines, o shows all`));
  else lines.push(...result.lines);
  return { lines: lines.map((l) => ` ${fit(l, inner)}`), log: false };
}

export function renderDetail(model: DetailModel, width: number, height: number): string[] {
  const { run, now } = model;
  const col = columnFor(run);
  const out: string[] = [];
  out.push(spread(` ${c.gray("← Board")}   ${c.cyan(run.repoName)} ${c.darkGray("·")} ${c.bold(c.white(run.title))}`, c.gray(`${run.branch} · ${run.workflowName} `), width));
  out.push(
    fit(
      ` ${COLUMN_COLOR[col]("●")} ${model.past ? c.green(`✓ ${model.past}`) : statusLine(run, now)}   ${c.gray(`${elapsed(run, now)} · ${formatTokens(run.stats.tokens)} tok · ${formatRunCost(run.stats)} ·`)} ${diffText(run)}`,
      width,
    ),
  );

  const bodyHeight = height - out.length - 1;
  const leftWidth = Math.min(44, Math.max(30, Math.floor(width * 0.34)));
  const rightWidth = width - leftWidth - 1;

  // Left column: path
  const pathLines: string[] = [];
  const summaryWidth = Math.max(6, leftWidth - 2 - 2 - 15 - 7 - 1);
  run.history.forEach((stage, i) => {
    const selected = i === model.stageIndex;
    // Gate answers with a note: label without the note, ✎ at the end instead
    let summary = stage.summary ? c.gray(fit(stage.summary, summaryWidth)) : c.gray(stageDuration(stage, now));
    const note = stage.type === "human" && stage.summary ? / – ".*"$/.exec(stage.summary) : null;
    if (note && stage.summary) {
      const label = stage.summary.slice(0, note.index);
      summary = `${c.gray(fit(label, summaryWidth - 2))} ${c.orange("✎")}`;
    }
    const text = `${stageIcon(stage, now)} ${fit(stage.nodeId, 14)} ${c.gray(fit(TYPE_SHORT[stage.type] ?? stage.type, 6))} ${summary}`;
    pathLines.push(selected ? c.selBg(fit(`${c.white("▶")}${text}`, leftWidth - 2)) : ` ${text}`);
  });
  if (model.unvisited.length > 0) {
    pathLines.push("", c.darkGray(" not visited:"));
    for (const id of model.unvisited) pathLines.push(c.darkGray(` ○ ${id}`));
  }
  pathLines.push("", c.gray(` ${run.history.length} stages · ${loopsOf(run)} loops`));
  // Keep the selection visible
  const leftInner = bodyHeight - 2;
  const leftOffset = Math.max(0, model.stageIndex - leftInner + 3);
  const left = box(pathLines.slice(leftOffset), leftWidth, { border: c.darkGray, title: c.white("Path") }, bodyHeight);

  // Right column: stage details, scrollable
  const stage = run.history[model.stageIndex];
  const delivery: string[] = [];
  if (run.budgetMs !== undefined) {
    const remaining = remainingOf(run, now) ?? 0;
    delivery.push(`${c.gray(fit("Budget", 10))} ${formatDuration(run.budgetMs - remaining)} of ${formatDuration(run.budgetMs)}${remaining === 0 ? c.red(" · time up") : c.gray(` · ${formatDuration(remaining)} left`)}${run.stopRequested ? c.orange(" · stop requested") : ""}`);
  }
  for (const v of run.versions ?? []) {
    delivery.push(`${c.gray(fit(v === run.versions![0] ? "Versions" : "", 10))} ${c.cyan(`v${v.n}`)} ${c.gray(v.commit.slice(0, 7))} ${c.gray(`after ${formatDuration(v.elapsedMs)} · ${v.nodeId} · ${v.tag}`)}`);
  }
  const info = [
    `${c.gray(fit("Goal", 10))} ${run.goal}`,
    ...(model.past
      ? []
      : [
          run.box
            ? `${c.gray(fit("Files", 10))} ${
                run.box.gone
                  ? c.red(`the run's box is gone; its commits are on ${run.branch}`)
                  : `in the run's box · agent-fab shell ${run.id} · agent-fab files ${run.id} [folder]`
              }`
            : `${c.gray(fit("Worktree", 10))} ${run.worktree}`,
        ]),
    `${c.gray(fit("Sandbox", 10))} ${sandboxOf(run)}`,
    ...delivery,
    "",
    ...stageDetails(run, stage, rightWidth - 2, now),
  ];
  const wrappedInfo = info.flatMap((l) => wrapText(l, rightWidth - 2));
  const rightInner = bodyHeight - 2;
  const maxScroll = Math.max(0, wrappedInfo.length - rightInner);
  const scroll = Math.min(model.scroll, maxScroll);
  const right = box(wrappedInfo.slice(scroll, scroll + rightInner), rightWidth, {
    border: c.darkGray,
    title: c.white(`Stage ${stage ? stage.nodeId : ""}`),
    ...(maxScroll > 0 ? { footer: c.gray(`${scroll + 1}-${Math.min(wrappedInfo.length, scroll + rightInner)}/${wrappedInfo.length}`) } : {}),
  }, bodyHeight);

  for (let i = 0; i < bodyHeight; i++) out.push(`${left[i] ?? ""} ${right[i] ?? ""}`);
  // a run delivered as a pull request is merged on the forge, not with m; p only where it applies
  const merge = `${prUrlOf(run) ? "" : "  m merge"}${deliveryStateBlocker(run) === undefined && run.diff?.files !== 0 ? "  p PR" : ""}`;
  const ticket = model.ticket ? "  i ticket" : "";
  const returning = !model.past && !prUrlOf(run) && (run.status === "succeeded" || run.status === "failed") ? "  R return" : "";
  const shell = !model.past && run.box && !run.box.gone ? "  S shell" : "";
  const act = model.past ? "  w log  D diff" : `  w watch  s steer  a answer  D diff${merge}${returning}${shell}  r resume  f finish  b budget  x abort`;
  out.push(fit(c.gray(` ↑↓ stage  ${SCROLL_HINT} scroll${ticket}${act}  esc back`), width));
  return out.slice(0, height).map((l) => fit(l, width));
}

export function openDetail(host: BoardHost, runId: string | undefined): void {
  const run = runId ? host.manager.get(runId)?.state : undefined;
  if (!run) return;
  host.view = { kind: "detail", runId: run.id, stageIndex: Math.max(0, run.history.length - 1), scroll: 0, follow: true };
}

/** ⏎ on a merged or done ticket: the path its run took, from the saved run */
export function openPast(host: BoardHost, runId: string, ticketId: string): void {
  const run = host.saved?.read(runId);
  if (!run) {
    host.notify(`The saved run ${runId} can no longer be read (.board/runs/${runId}.json)`, "error");
    return;
  }
  host.view = { kind: "detail", runId, stageIndex: Math.max(0, run.history.length - 1), scroll: 0, follow: false, past: { run, ticketId } };
}

export function handleDetailInput(host: BoardHost, data: string, view: Extract<View, { kind: "detail" }>): void {
  const run = view.past?.run ?? host.manager.get(view.runId)?.state;
  if (!run) {
    host.view = { kind: "board" };
    return;
  }
  if (matchesKey(data, "escape") || data === "q" || matchesKey(data, "left")) {
    host.view = { kind: "board" };
    host.selectedId = view.past?.ticketId ?? view.runId;
    return;
  }
  if (matchesKey(data, "up") || data === "k") {
    view.stageIndex = Math.max(0, view.stageIndex - 1);
    view.scroll = 0;
    view.follow = false;
  } else if (matchesKey(data, "down") || data === "j") {
    view.stageIndex = Math.min(run.history.length - 1, view.stageIndex + 1);
    view.scroll = 0;
    view.follow = !view.past && view.stageIndex === run.history.length - 1;
  } else if (data === "i") {
    const ticket = host.ticketOf(run);
    if (ticket) host.view = { kind: "ticket", ticketId: ticket.id, scroll: 0, back: view };
  } else {
    const step = scrollKey(data);
    // the stage box is the window minus header, footer and its border
    if (step) view.scroll = Math.max(0, view.scroll + scrollLines(step, host.terminal.rows - 6));
    else if (!view.past) handleCommonRunKeys(host, data, view.runId);
    else if (data === "w") openSavedLog(host, run.id, view, view.past.ticketId);
    else if (data === "D") void openPastDiff(host, view, run);
  }
}
