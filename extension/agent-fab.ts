// pi extension (agent-fab.ts): control running agent-fab boards from a pi session.
//   board_status, board_answer, board_start_ticket, board_create_ticket, board_merge, board_discard,
//   board_cancel, board_diff, board_log, board_update, board_resume, board_steer, board_deliver
//                       tools (src/control/board-tools.ts); all but the read-only board_status,
//                       board_diff and board_log ask in pi first
//   /board              command: the same overview as board_status, one line per run and ticket
// While the session runs, the footer shows the boards' state, and every new question is announced.
// Boards are found through their control sockets (src/control/), so any agent-fab started anywhere
// on this machine is reachable. When pi runs in a repo set up for agent-fab (it has .board/) whose
// daemon is not running, board_status, /board, board_start_ticket and board_create_ticket start
// it first (AGENT_FAB_AUTOSTART=0 turns that off).

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { BOARD_TOOLS, type Confirm, type Here, overview } from "../src/control/board-tools.ts";
import { type BoardWatch, questionNotice, watchBoards } from "../src/control/board-watch.ts";
import { startedByFab } from "../src/env.ts";

const STATUS_KEY = "agent-fab";
/** The user's confirmation in pi; undefined without a UI (the shared tools then refuse) */
function confirmOf(ctx: ExtensionContext | undefined): Confirm | undefined {
  return ctx?.hasUI ? (title, message) => ctx.ui.confirm(title, message) : undefined;
}

/** Where a tool or command runs; the tests call tools without a context */
function hereOf(ctx: ExtensionContext | undefined): Here | undefined {
  if (!ctx?.cwd) return undefined;
  return { cwd: ctx.cwd, ...(ctx.hasUI ? { notify: (m: string) => ctx.ui.notify(m, "info") } : {}) };
}

export default function (pi: ExtensionAPI) {
  // pi sessions started by agent-fab itself (the agents of a run) must not control the board
  if (startedByFab()) return;

  // ---------------------------------------------------------------- Live connection for the footer

  let watch: BoardWatch | undefined;
  let uiCtx: ExtensionContext | undefined;

  pi.on("session_start", async (_event, ctx) => {
    if (!ctx.hasUI) return;
    uiCtx = ctx;
    const theme = ctx.ui.theme;
    watch = watchBoards({
      onChange(summary) {
        if (!summary) return ctx.ui.setStatus(STATUS_KEY, undefined);
        const parts = [`${summary.running} running`];
        if (summary.waiting > 0) parts.push(theme.fg("warning", `${summary.waiting} waiting`));
        ctx.ui.setStatus(STATUS_KEY, `${theme.fg("accent", "◆")} ${summary.where}: ${parts.join(" · ")}`);
      },
      // info notifications replace each other: one per update, naming every new question
      onQuestions: (board, runs) => ctx.ui.notify(questionNotice(board, runs), "info"),
    });
  });

  pi.on("session_shutdown", async () => {
    watch?.stop();
    watch = undefined;
    uiCtx?.ui.setStatus(STATUS_KEY, undefined);
    uiCtx = undefined;
  });

  // ---------------------------------------------------------------- Tools (src/control/board-tools.ts)

  for (const tool of BOARD_TOOLS) {
    pi.registerTool({
      name: tool.name,
      label: tool.label,
      description: tool.description,
      promptSnippet: tool.snippet,
      promptGuidelines: tool.guidelines,
      parameters: tool.parameters,
      async execute(_id, params, _signal, _onUpdate, ctx) {
        return { content: [{ type: "text", text: await tool.run(params, hereOf(ctx), confirmOf(ctx)) }], details: undefined };
      },
    });
  }

  pi.registerCommand("board", {
    description: "agent-fab: runs and open questions of the running boards",
    handler: async (args, ctx) => {
      const text = await overview(args.trim() || undefined, undefined, true, hereOf(ctx));
      ctx.ui.notify(text, "info");
    },
  });
}
