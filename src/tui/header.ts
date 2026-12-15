// The board's header: the repo with the model check, the run counts and cost, and the search.

import type { ModelCheckState } from "../board/manager.ts";
import type { RunState } from "../engine/types.ts";
import { c, fit, formatTotalCost, spread } from "./draw.ts";

export interface HeaderModel {
  runs: RunState[];
  repoLabel: string;
  demo: boolean;
  /** Result of the model check when the board started (see RunManager.checkAllModels) */
  models?: ModelCheckState;
  filter: string;
  filterActive: boolean;
}

/** The model check in the header: quiet when ok, a note while checking, red on a failure */
function modelBadge(models: ModelCheckState | undefined): string {
  if (!models) return "";
  switch (models.state) {
    case "checking":
      return c.gray("  ◌ checking models …");
    case "failed":
      return c.red(`  ✗ ${models.failures.map((f) => `${f.model}: ${f.error}`).join("; ")}`) + c.gray("  c check again");
    default:
      return "";
  }
}

/** The header's pieces: the repo (with DEMO and the model check), the run counts and cost, the search */
export function headerParts(model: HeaderModel): { repo: string; stats: string; filterLine: string } {
  const all = model.runs;
  const running = all.filter((r) => r.status === "running").length;
  const waiting = all.filter((r) => r.status === "waiting").length;
  const repo = `${c.gray(model.repoLabel)}${model.demo ? c.orange("  DEMO") : ""}${modelBadge(model.models)}`;
  const stats = c.gray(`${running} running · `) + (waiting > 0 ? c.orange(`${waiting} waiting`) : c.gray("0 waiting")) + c.gray(` · ${formatTotalCost(all)} `);
  const filterLine = model.filterActive
    ? `${c.white(" / ")}${model.filter}${c.inverse(" ")}`
    : model.filter
      ? c.gray(` / ${model.filter}  `) + c.darkGray("(Esc clears)")
      : c.darkGray(" / search");
  return { repo, stats, filterLine };
}

/** The header in two lines, where the banner has no room (see listHeader) */
export function renderHeader(model: HeaderModel, width: number): string[] {
  const { repo, stats, filterLine } = headerParts(model);
  return [spread(`${c.bold(c.lightBlue(" ◆ agent-fab"))}  ${repo}`, stats, width), fit(filterLine, width)];
}
