// pi extension (agent-fab.ts): control running agent-fab boards from a pi session.
//   board_status, board_answer, board_start_ticket, board_create_ticket, board_merge, board_discard,
//   board_cancel, board_diff, board_log, board_update, board_resume, board_steer, board_deliver, board_auto_*
//                       tools (plugin-shared/board-tools.ts); all but the read-only board_status,
//                       board_diff and board_log ask in pi first
//   /board              command: the same overview as board_status, one line per run and ticket
// While the session runs, the footer shows the boards' state, and every new question is announced.
// A shell command of the model that would change something through agent-fab is asked about as well.
// All of it goes through the agent-fab command (plugin-shared/agent-fab.ts), so any agent-fab started
// anywhere on this machine is reachable. When pi runs in a repo set up for agent-fab (it has .board/)
// whose daemon is not running, board_status, /board, board_start_ticket, board_create_ticket and
// board_auto_start start it first (AGENT_FAB_AUTOSTART=0 turns that off).

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type ToolContext, actsUnasked, callTool, overview, startedByFab, watchBoards } from "../plugin-shared/agent-fab.ts";
import { BOARD_TOOLS } from "../plugin-shared/board-tools.ts";

const STATUS_KEY = "agent-fab";

/** Where a tool or command runs, and how to ask there: without a UI nobody can be asked */
function contextOf(ctx: ExtensionContext | undefined): ToolContext {
  return {
    ...(ctx?.cwd ? { cwd: ctx.cwd } : {}),
    ...(ctx?.hasUI ? { ask: (title, message) => ctx.ui.confirm(title, message), notify: (m) => ctx.ui.notify(m, "info") } : {}),
  };
}

export default function (pi: ExtensionAPI) {
  // pi sessions started by agent-fab itself (the agents of a run) must not control the board
  if (startedByFab()) return;

  // ---------------------------------------------------------------- Live connection for the footer

  let watch: ReturnType<typeof watchBoards> | undefined;
  let uiCtx: ExtensionContext | undefined;

  pi.on("session_start", async (_event, ctx) => {
    if (!ctx.hasUI) return;
    uiCtx = ctx;
    watch?.stop();
    const theme = ctx.ui.theme;
    watch = watchBoards({
      onChange(summary) {
        if (!summary) return ctx.ui.setStatus(STATUS_KEY, undefined);
        const parts = [`${summary.running} running`];
        if (summary.waiting > 0) parts.push(theme.fg("warning", `${summary.waiting} waiting`));
        ctx.ui.setStatus(STATUS_KEY, `${theme.fg("accent", "◆")} ${summary.where}: ${parts.join(" · ")}`);
      },
      // info notifications replace each other: one per update, naming every new question
      onQuestions: (notice) => ctx.ui.notify(notice, "info"),
    });
  });

  pi.on("session_shutdown", async () => {
    watch?.stop();
    watch = undefined;
    uiCtx?.ui.setStatus(STATUS_KEY, undefined);
    uiCtx = undefined;
  });

  // ---------------------------------------------------------------- Tools

  for (const tool of BOARD_TOOLS) {
    pi.registerTool({
      name: tool.name,
      label: tool.label,
      description: tool.description,
      promptSnippet: tool.snippet,
      promptGuidelines: tool.guidelines,
      parameters: tool.parameters,
      async execute(_id, params, signal, _onUpdate, ctx) {
        return { content: [{ type: "text", text: await callTool(tool.name, params as object, { ...contextOf(ctx), signal }) }], details: undefined };
      },
    });
  }

  pi.on("tool_call", async (event, ctx) => {
    const command = (event.input as { command?: unknown }).command;
    if (typeof command !== "string" || !actsUnasked(command)) return;
    if (!ctx.hasUI) return { block: true, reason: "This agent-fab command needs the user's confirmation, and this session cannot ask" };
    if (!(await ctx.ui.confirm("Run this agent-fab command?", command))) return { block: true, reason: "The user declined to run this agent-fab command." };
  });

  pi.registerCommand("board", {
    description: "agent-fab: runs and open questions of the running boards",
    handler: async (args, ctx) => {
      const text = await overview(contextOf(ctx), args.trim() || undefined);
      ctx.ui.notify(text, "info");
    },
  });
}
