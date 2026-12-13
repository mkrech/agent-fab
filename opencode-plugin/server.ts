// opencode plugin of pi-fab, server part: control pi-fab boards from an opencode session.
//   board_status   tool: the boards, their runs, the questions waiting for an answer, the backlog
// Boards are found through their control sockets (src/control/), so any pi-fab started anywhere on
// this machine is reachable. When opencode runs in a repo set up for pi-fab (it has .board/) whose
// daemon is not running, board_status starts it first (PI_FAB_AUTOSTART=0 turns that off).
//
// Load it in opencode.json: { "plugins": ["<path to pi-fab>/opencode-plugin"] }.
// The plugin needs nothing from @opencode/plugin: Plugin.define only returns its argument, and the
// few context fields used here are typed below.

import { overview, ticketText } from "../src/control/board-tools.ts";

/** The parts of opencode's plugin context this plugin uses (see @opencode/plugin, Plugin.Context) */
export interface OpencodeContext {
  readonly location: { readonly directory: string };
  readonly tool: {
    transform(fn: (editor: { add(tool: OpencodeTool): void }) => void): Promise<unknown>;
  };
}

export interface OpencodeTool {
  readonly name: string;
  readonly description: string;
  /** JSON Schema of the input */
  readonly input: Record<string, unknown>;
  readonly execute: (input: Record<string, unknown>, context: unknown) => Promise<{ content: string }>;
}

const BOARD = { type: "string", description: "Board name as shown (e.g. app, work/app, demo 2), repo name or path; default: all running boards" };

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);

/** The board tools for opencode; the daemon of the repo in directory starts when needed */
export function boardTools(directory: string): OpencodeTool[] {
  const here = { cwd: directory };
  return [
    {
      name: "board_status",
      description:
        "Show the running pi-fab boards (Kanban boards that run workflows with coding agents): their runs, the column " +
        "(Working, Pending, Verify, Merge), the open questions with the options to answer them, and the backlog " +
        "(open tickets: ready, blocked by other tickets, or waiting for a human). " +
        "Pass run to see one run with the full context of its question, or ticket to read one ticket in full. " +
        "Use it when the user asks about pi-fab, its runs, gates, tickets or what waits for them.",
      input: {
        type: "object",
        properties: {
          board: BOARD,
          run: { type: "string", description: "Run id (e.g. a3d7d8) to show one run in full" },
          ticket: { type: "string", description: "Ticket id (calc/03), number (03) or path to read one ticket in full" },
        },
      },
      async execute(input) {
        const ticket = str(input.ticket);
        if (ticket) return { content: await ticketText(ticket, str(input.board), here) };
        return { content: await overview(str(input.board), str(input.run)?.replace(/^#/, ""), false, here) };
      },
    },
  ];
}

export default {
  id: "pi-fab",
  async setup(ctx: OpencodeContext): Promise<void> {
    // opencode sessions started by pi-fab itself (the agents of a run) must not control the board
    if (process.env.PI_FAB === "1") return;
    await ctx.tool.transform((editor) => {
      for (const tool of boardTools(ctx.location.directory)) editor.add(tool);
    });
  },
};
