// The repo's own agent-fab settings: .board/config.json, committed with the repo.
//
//   { "agent": "opencode", "zebra": false }
//
// agent: the agent of nodes without an agent attribute, when neither --agent nor AGENT_FAB_AGENT
// names one (default pi). Read when the board or its daemon starts; a running daemon keeps the
// agent it started with.
// zebra: false turns off the board list's background on every other line and on the selected one,
// which suits dark terminal themes but not light ones (default true). Read when the board opens.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const CONFIG_FILE = join(".board", "config.json");

export interface BoardConfig {
  agent?: string;
  zebra?: boolean;
}

/** The repo's .board/config.json; {} without one. Throws, naming the file, when it is not valid */
export function readBoardConfig(repo: string): BoardConfig {
  const file = join(repo, CONFIG_FILE);
  if (!existsSync(file)) return {};
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    throw new Error(`${file} is not valid JSON: ${(err as Error).message}`);
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) throw new Error(`${file} must hold a JSON object, e.g. {"agent": "opencode"}`);
  const { agent, zebra } = data as Record<string, unknown>;
  if (agent !== undefined && (typeof agent !== "string" || agent.trim() === "")) throw new Error(`${file}: agent must be the name of an agent, e.g. "opencode"`);
  if (zebra !== undefined && typeof zebra !== "boolean") throw new Error(`${file}: zebra must be true or false`);
  return { ...(agent === undefined ? {} : { agent: agent.trim() }), ...(zebra === undefined ? {} : { zebra }) };
}

/** Write .board/config.json (the directory .board/ must exist) */
export function writeBoardConfig(repo: string, config: BoardConfig): void {
  writeFileSync(join(repo, CONFIG_FILE), `${JSON.stringify(config, null, 2)}\n`);
}

/**
 * The agent of nodes without an agent attribute, and where it was set: --agent, then
 * AGENT_FAB_AGENT, then .board/config.json, then pi (undefined: the built-in default).
 */
export function chooseAgent(flag: string | undefined, env: string | undefined, config: BoardConfig): { agent?: string; from: string } {
  if (flag) return { agent: flag, from: "--agent" };
  if (env) return { agent: env, from: "AGENT_FAB_AGENT" };
  if (config.agent) return { agent: config.agent, from: CONFIG_FILE };
  return { from: "default" };
}

/**
 * A daemon that was already running keeps the agent it started with: say so when this start would
 * pick another one (e.g. after .board/config.json changed). Daemons before 0.9.0 do not tell.
 */
export function agentMismatch(running: string | undefined, wanted: string, from: string): string | undefined {
  if (!running || running === wanted) return undefined;
  const why = from === "default" ? "the default" : `from ${from}`;
  return `The daemon runs with agent ${running}, not ${wanted} (${why}): it keeps the agent it started with. agent-fab stop once no run is active, then agent-fab.`;
}
