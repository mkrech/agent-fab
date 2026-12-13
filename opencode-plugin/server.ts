// opencode plugin of pi-fab, server part: control pi-fab boards from an opencode session.
//   board_status         tool: the boards, their runs, the questions waiting for an answer, the backlog
//   board_answer         tool: answer a run's open question (human gate or dialog of the run's agent)
//   board_start_ticket   tool: start a run for a backlog ticket, after the user allows it
//   board_create_ticket  tool: write a ticket into a board's backlog, after the user allows it
// Boards are found through their control sockets (src/control/), so any pi-fab started anywhere on
// this machine is reachable. When opencode runs in a repo set up for pi-fab (it has .board/) whose
// daemon is not running, the tools start it first (PI_FAB_AUTOSTART=0 turns that off).
//
// Starting and creating ask through opencode's permissions (action "pi-fab"). opencode allows any
// action by default, so the plugin turns that allow into ask; with the plugin option
// { "confirm": false } it keeps opencode's decision (then a permission rule for "pi-fab" decides).
//
// The TUI part (tui.tsx) comes with the same entry. Load it in opencode.json:
// { "plugins": ["<path to pi-fab>/opencode-plugin"] }, or with options
// { "plugins": [{ "package": "<path>", "options": { "confirm": false } }] }.
// The plugin needs nothing from @opencode/plugin: Plugin.define only returns its argument, and the
// few context fields used here are typed below.

import { type Confirm, answerRun, createTicket, overview, startTicket, ticketText } from "../src/control/board-tools.ts";

/** The permission action of the board tools that change something (start a run, write a ticket) */
export const PERMISSION_ACTION = "pi-fab";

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
  readonly input: Record<string, unknown>;
  readonly execute: (input: Record<string, unknown>, context: ToolCall) => Promise<{ content: string }>;
}

/** Asks for permission to act on the board (resource: what happens, e.g. "start aoc2026/24") */
type Permit = (call: ToolCall, resource: string) => Confirm;

const BOARD = { type: "string", description: "Board name as shown (e.g. app, work/app, demo 2), repo name or path; default: all running boards" };

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const strings = (v: unknown): string[] | undefined => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : undefined);

/** The board tools for opencode; the daemon of the repo in directory starts when needed */
export function boardTools(directory: string, permit: Permit): OpencodeTool[] {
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
    {
      name: "board_answer",
      description:
        'Answer the open question of a pi-fab run: a human gate of the workflow (e.g. "Accept plan?") or a dialog of the ' +
        "run's agent. Give choice (shortcut key, option text) and/or text (free text, or a note along with the choice that " +
        "the run passes on). Use it only with the answer the user asked for; never decide a pi-fab gate on your own. " +
        "Check the options with board_status first unless the user named one exactly. Pass the user's note verbatim in text.",
      input: {
        type: "object",
        properties: {
          run: { type: "string", description: "Run id, e.g. a3d7d8" },
          choice: { type: "string", description: "Option: shortcut key (A) or text (Accept)" },
          text: { type: "string", description: "Free text, or a note along with the choice. Pass the user's words verbatim" },
          board: { ...BOARD, description: "Board name as shown, repo name or path; needed when the run id exists on several boards" },
        },
        required: ["run"],
      },
      async execute(input) {
        const run = str(input.run);
        if (!run) throw new Error("run is required");
        const choice = str(input.choice);
        const text = typeof input.text === "string" && input.text ? input.text : undefined;
        const board = str(input.board);
        return { content: await answerRun({ run, ...(choice ? { choice } : {}), ...(text ? { text } : {}), ...(board ? { board } : {}) }) };
      },
    },
    {
      name: "board_start_ticket",
      description:
        "Start a run for a ticket in a pi-fab's backlog: the workflow implement-ticket implements it, runs the checks, " +
        "reviews it against the acceptance criteria and marks it resolved; the user merges it on the board. " +
        "Asks the user for permission first. Only tickets that are ready (not blocked, ready-for-agent, committed, no run yet) " +
        "can start. Use it only when the user asks to start or work on a ticket; never start tickets on your own.",
      input: {
        type: "object",
        properties: {
          ticket: { type: "string", description: "Ticket id (calc/03), number (03) or path" },
          board: { ...BOARD, description: "Board name as shown, repo name or path; needed when several boards have the ticket" },
        },
        required: ["ticket"],
      },
      async execute(input, call) {
        const ticket = str(input.ticket);
        if (!ticket) throw new Error("ticket is required");
        const board = str(input.board);
        return { content: await startTicket({ ticket, ...(board ? { board } : {}) }, here, permit(call, `start ${ticket}`)) };
      },
    },
    {
      name: "board_create_ticket",
      description:
        "Add a ticket to a running pi-fab board's backlog: pi-fab writes it in the backlog's format " +
        "(.scratch/<feature>/issues/<NN>-<title>.md) at the next free number of its feature and commits only that file. " +
        "A ticket is one run of the implement-ticket workflow. Asks the user for permission first. Returns the new ticket's id. " +
        "Use it when the user asks to add tickets; never write ticket files under .scratch yourself. Keep each ticket small " +
        "enough for one run, with acceptance criteria a reviewer can check. For dependent tickets pass earlier numbers in blockedBy. " +
        "Do not start tickets after creating them unless the user asks.",
      input: {
        type: "object",
        properties: {
          title: { type: "string", description: 'Short title, e.g. "Power operation (x^y)"' },
          what: { type: "string", description: "What to build, in one to a few sentences; the title when missing" },
          criteria: { type: "array", items: { type: "string" }, description: "Acceptance criteria, one checkable statement each" },
          blockedBy: { type: "array", items: { type: "string" }, description: 'Numbers of tickets of the same feature that must be resolved first, e.g. ["02"]' },
          feature: { type: "string", description: "Feature folder under .scratch (lowercase, hyphens); default: the most recently changed one, else backlog" },
          board: { ...BOARD, description: "Board name as shown, repo name or path; needed when several boards run and opencode is in none of their repos" },
        },
        required: ["title"],
      },
      async execute(input, call) {
        const title = str(input.title);
        if (!title) throw new Error("title is required");
        const optional = { what: str(input.what), criteria: strings(input.criteria), blockedBy: strings(input.blockedBy), feature: str(input.feature), board: str(input.board) };
        const params = { title, ...Object.fromEntries(Object.entries(optional).filter(([, v]) => v !== undefined)) };
        return { content: await createTicket(params, here, permit(call, `create ticket "${title}"`)) };
      },
    },
  ];
}

/** Confirm through opencode's permission prompt; a rejection rejects, so the tool call ends */
function permitWith(ctx: OpencodeContext): Permit {
  return (call, resource) => async (title, message) => {
    await ctx.permission.assert({
      sessionID: call.sessionID,
      ...(call.agent ? { agent: call.agent } : {}),
      action: PERMISSION_ACTION,
      resources: [resource],
      metadata: { title, message },
      source: { type: "tool", messageID: call.messageID, id: call.id },
    });
    return true;
  };
}

export default {
  id: "pi-fab",
  async setup(ctx: OpencodeContext): Promise<void> {
    // opencode sessions started by pi-fab itself (the agents of a run) must not control the board
    if (process.env.PI_FAB === "1") return;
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
