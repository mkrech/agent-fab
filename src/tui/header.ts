// The board's header: the repo with the model check, the run counts and cost, and the search.

import type { ModelCheckState } from "../board/manager.ts";
import type { RunState } from "../engine/types.ts";
import { c, fit, formatTotalCost, spread, visibleWidth } from "./draw.ts";

export interface HeaderModel {
  runs: RunState[];
  repoLabel: string;
  demo: boolean;
  /** The sandbox provider of new runs; shown only when it is not none */
  sandbox?: string;
  /** Hosts from .board/config.json sandboxHosts; "*" says that all hosts are reachable */
  sandboxHosts?: readonly string[];
  /** Result of the model check when the board started (see RunManager.checkAllModels) */
  models?: ModelCheckState;
  /** Version label shown after the repo; gives way on narrow screens before repo, counts and model check */
  version?: string;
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

/** The header's pieces: the repo (with DEMO and the model check), the version, the run counts and cost, the search */
export function headerParts(model: HeaderModel): { repo: string; version: string; stats: string; filterLine: string } {
  const all = model.runs;
  const running = all.filter((r) => r.status === "running").length;
  const waiting = all.filter((r) => r.status === "waiting").length;
  const sandbox = model.sandbox && model.sandbox !== "none" ? c.cyan(`  sandbox ${model.sandbox}`) : "";
  const allHosts = model.sandbox && model.sandbox !== "none" && model.sandboxHosts?.includes("*") ? c.orange("  hosts * (all hosts)") : "";
  const repo = `${c.gray(model.repoLabel)}${model.demo ? c.orange("  DEMO") : ""}${sandbox}${allHosts}${modelBadge(model.models)}`;
  const version = model.version ? c.darkGray(model.version) : "";
  const stats = c.gray(`${running} running · `) + (waiting > 0 ? c.orange(`${waiting} waiting`) : c.gray("0 waiting")) + c.gray(` · ${formatTotalCost(all)} `);
  const filterLine = model.filterActive
    ? `${c.white(" / ")}${model.filter}${c.inverse(" ")}`
    : model.filter
      ? c.gray(` / ${model.filter}  `) + c.darkGray("(Esc clears)")
      : c.darkGray(" / search");
  return { repo, version, stats, filterLine };
}

/** The header in two lines, where the banner has no room (see listHeader) */
export function renderHeader(model: HeaderModel, width: number): string[] {
  const { repo, version, stats, filterLine } = headerParts(model);
  const left = `${c.bold(c.lightBlue(" ◆ agent-fab"))}  ${repo}`;
  // the version only if it fits beside the repo, the counts and the model check
  const withVersion = version && visibleWidth(left) + 2 + visibleWidth(version) + 1 + visibleWidth(stats) <= width ? `${left}  ${version}` : left;
  return [spread(withVersion, stats, width), fit(filterLine, width)];
}
