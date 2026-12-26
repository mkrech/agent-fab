// The diff of a run: its keys, opening it (live, or from a saved run's merge commit) and its text.

import { prUrlOf, sandboxOf } from "../engine/state.ts";
import type { RunState } from "../engine/types.ts";
import { mergedRunDiff } from "../exec/git.ts";
import { c, fit, spread } from "./draw.ts";
import type { BoardHost } from "./host.ts";
import { matchesKey } from "./keys.ts";
import { diffText } from "./run-status.ts";
import { SCROLL_HINT, scrollKey, scrollLines } from "./scroll.ts";
import type { View } from "./view-types.ts";

export async function openDiff(host: BoardHost, runId: string | undefined): Promise<void> {
  if (!runId) return;
  await host.attempt(async () => {
    const text = await host.manager.diff(runId);
    host.view = { kind: "diff", runId, text };
  });
}

/** D on a saved run: its branch is gone, so from its merge commit */
export async function openPastDiff(host: BoardHost, view: Extract<View, { kind: "detail" }>, run: RunState): Promise<void> {
  await host.attempt(async () => {
    const text = await mergedRunDiff(host.manager.repo, run.id, { sandboxed: sandboxOf(run) !== "none" });
    if (text === undefined) {
      const pr = prUrlOf(run);
      throw new Error(`The merge commit of run ${run.id} is not in this repo${pr ? `: it was delivered as ${pr}` : " (any more)"}`);
    }
    // left meanwhile: do not pull the person back
    if (host.view === view) host.view = { kind: "diff", runId: run.id, text, back: view };
  });
}

export function handleDiffInput(host: BoardHost, data: string, view: Extract<View, { kind: "diff" }>): void {
  if (matchesKey(data, "escape") || data === "q") {
    host.view = view.back ?? { kind: "board" };
    if (!view.back) host.selectedId = view.runId;
    return;
  }
  const { pane } = host;
  const step = scrollKey(data);
  if (matchesKey(data, "up") || data === "k") pane.scrollBy(-1);
  else if (matchesKey(data, "down") || data === "j") pane.scrollBy(1);
  else if (step) pane.scrollBy(scrollLines(step, pane.page));
  else if (data === " ") pane.scrollBy(pane.page);
  else if (data === "b") pane.scrollBy(-pane.page);
  else if (matchesKey(data, "home") || data === "g") pane.scrollTo("start");
  else if (matchesKey(data, "end") || data === "G") pane.scrollTo("end");
  else if (data === "n" || data === "p") pane.toFile(data === "n" ? 1 : -1);
  else if (data === "v") pane.toggleSplit();
}

export function renderDiff(host: BoardHost, view: Extract<View, { kind: "diff" }>, width: number, height: number): string[] {
  const run = view.back?.past?.run ?? host.manager.get(view.runId)?.state;
  const out = [
    spread(` ${c.gray("←")} Diff ${c.cyan(run?.branch ?? "")} ${c.gray(`against ${run?.baseBranch ?? ""}`)}`, run ? `${diffText(run)} ` : "", width),
    c.darkGray("─".repeat(width)),
  ];
  while (out.length < height - 1) out.push("");
  out.push(c.gray(` ↑↓ space/b ${SCROLL_HINT} scroll  g/G top/bottom  n/p file  v side by side/unified  esc back`));
  return out.map((l) => fit(l, width));
}
