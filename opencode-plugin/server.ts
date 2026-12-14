// opencode plugin of agent-fab, server part: control agent-fab boards from an opencode session.
//   board_status         tool: the boards, their runs, the questions waiting for an answer, the backlog
//   board_answer         tool: answer a run's open question (human gate or dialog of the run's agent)
//   board_start_ticket   tool: start a run for a backlog ticket, after the user allows it
//   board_create_ticket  tool: write a ticket into a board's backlog, after the user allows it
//   board_merge          tool: merge a finished run into its base branch, after the user allows it
//   board_discard        tool: discard a finished run (or finish a delivered one), after the user allows it
//   board_cancel         tool: cancel an active run, keeping its worktree, after the user allows it
//   board_diff           tool: a run's changes against its base branch
//   board_log            tool: a run's stages, last agent response and command output
//   board_update         tool: bring a finished run up to date with its base, after the user allows it
//   board_resume         tool: resume an interrupted or cancelled run, after the user allows it
//   board_steer          tool: send a running agent a message (now or as follow-up), after the user allows it
//   board_deliver        tool: deliver a finished run as a pull/merge request, after the user allows it
// Boards are found through their control sockets (src/control/), so any agent-fab started anywhere on
// this machine is reachable. When opencode runs in a repo set up for agent-fab (it has .board/) whose
// daemon is not running, the tools start it first (AGENT_FAB_AUTOSTART=0 turns that off).
//
// Answering, starting, creating, merging, discarding, cancelling, updating, resuming, steering and delivering ask through opencode's permissions (action "agent-fab"). opencode allows any
// action by default, so the plugin turns that allow into ask; with the plugin option
// { "confirm": false } it keeps opencode's decision (then a permission rule for "agent-fab" decides).
//
// The package exports it ("." and "./tui" for tui.tsx), so opencode.json loads it from npm with
// { "plugins": ["agent-fab"] }, from a checkout with its path, and with options as
// { "plugins": [{ "package": "agent-fab", "options": { "confirm": false } }] } (see docs/opencode.md).
// The plugin needs nothing from @opencode/plugin: Plugin.define only returns its argument, and the
// few context fields used here are typed below.

import { BOARD_TOOLS, type Confirm } from "../src/control/board-tools.ts";
import { startedByFab } from "../src/env.ts";

/** The permission action of the board tools that change something (all but board_status, board_diff and board_log) */
export const PERMISSION_ACTION = "agent-fab";

/** The parts of opencode's plugin context this plugin uses (see @opencode/plugin, Plugin.Context) */
export interface OpencodeContext {
  readonly location: { readonly directory: string };
  readonly options?: Record<string, unknown>;
  readonly tool: {
    transform(fn: (editor: { add(tool: OpencodeTool): void }) => void): Promise<unknown>;
  };
  readonly permission: {
    /** Asks the user when the rules say ask; resolves when allowed, rejects when not (rethrow that) */
    assert(input: PermissionRequest): Promise<void>;
    hook(name: "evaluate", callback: (evaluation: PermissionEvaluation) => void): Promise<unknown>;
  };
}

export interface PermissionRequest {
  sessionID: string;
  agent?: string;
  action: string;
  resources: string[];
  metadata?: Record<string, unknown>;
  source?: { type: "tool"; messageID: string; id: string };
}

export interface PermissionEvaluation {
  readonly action: string;
  effect: "allow" | "deny" | "ask";
}

/** What opencode passes a tool's execute besides the input */
export interface ToolCall {
  readonly sessionID: string;
  readonly agent?: string;
  readonly messageID: string;
  readonly id: string;
}

export interface OpencodeTool {
  readonly name: string;
  readonly description: string;
  /** JSON Schema of the input */
  readonly input: object;
  readonly execute: (input: Record<string, unknown>, context: ToolCall) => Promise<{ content: string }>;
}

/** Asks for permission to act on the board, for one tool call */
type Permit = (call: ToolCall) => Confirm;

/** The board tools for opencode (src/control/board-tools.ts); the daemon of the repo in directory starts when needed */
export function boardTools(directory: string, permit: Permit): OpencodeTool[] {
  const here = { cwd: directory };
  return BOARD_TOOLS.map((tool) => ({
    name: tool.name,
    description: [tool.description, ...tool.guidelines].join(" "),
    input: tool.parameters,
    execute: async (input, call) => ({ content: await tool.run(input as never, here, permit(call)) }),
  }));
}

/**
 * Confirm through opencode's permission prompt; a rejection rejects, so the tool call ends. The
 * resource names what happens: "Start ticket: app: calc/03 Power operation".
 */
function permitWith(ctx: OpencodeContext): Permit {
  return (call) => async (title, message) => {
    await ctx.permission.assert({
      sessionID: call.sessionID,
      ...(call.agent ? { agent: call.agent } : {}),
      action: PERMISSION_ACTION,
      resources: [`${title.replace(/\?$/, "")}: ${message.split("\n")[0]}`],
      metadata: { title, message },
      source: { type: "tool", messageID: call.messageID, id: call.id },
    });
    return true;
  };
}

export default {
  id: "agent-fab",
  async setup(ctx: OpencodeContext): Promise<void> {
    // opencode sessions started by agent-fab itself (the agents of a run) must not control the board
    if (startedByFab()) return;
    // opencode allows actions without a rule; starting runs and writing tickets should ask
    if (ctx.options?.confirm !== false) {
      await ctx.permission.hook("evaluate", (evaluation) => {
        if (evaluation.action === PERMISSION_ACTION && evaluation.effect === "allow") evaluation.effect = "ask";
      });
    }
    await ctx.tool.transform((editor) => {
      for (const tool of boardTools(ctx.location.directory, permitWith(ctx))) editor.add(tool);
    });
  },
};
