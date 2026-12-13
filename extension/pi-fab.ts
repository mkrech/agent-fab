// pi extension (pi-fab.ts): control running pi-fab boards from a pi session.
//   board_status        tool: the boards, their runs, the questions waiting for an answer, the backlog
//   board_answer        tool: answer a run's open question (human gate or dialog of a pi extension)
//   board_start_ticket  tool: start a run for a backlog ticket, after the user confirms it in pi
//   /board              command: the same overview as board_status, one line per run and ticket
// While the session runs, the footer shows the boards' state, and every new question is announced.
// Boards are found through their control sockets (src/control/), so any pi-fab started anywhere
// on this machine is reachable. When pi runs in a repo set up for pi-fab (it has .board/) whose
// daemon is not running, board_status, /board, board_start_ticket and board_create_ticket start
// it first (PI_FAB_AUTOSTART=0 turns that off).

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { type Confirm, type Here, answerRun, createTicket, overview, startTicket, ticketText } from "../src/control/board-tools.ts";
import { type BoardWatch, questionNotice, watchBoards } from "../src/control/board-watch.ts";

const STATUS_KEY = "pi-fab";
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
  // pi sessions started by pi-fab itself (the agents of a run) must not control the board
  if (process.env.PI_FAB === "1") return;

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

  // ---------------------------------------------------------------- Overview

  pi.registerTool({
    name: "board_status",
    label: "Board status",
    description:
      "Show the running pi-fab boards (Kanban boards that run workflows with pi): their runs, the column " +
      "(Working, Pending, Verify, Merge), the open questions with the options to answer them, and the backlog " +
      "(open tickets: ready, blocked by other tickets, or waiting for a human). " +
      "Pass run to see one run with the full context of its question, or ticket to read one ticket in full.",
    promptSnippet: "Show pi-fab runs, the questions waiting for an answer and the backlog of tickets",
    promptGuidelines: [
      "Use board_status when the user asks about pi-fab, its runs, gates, tickets or what waits for them.",
    ],
    parameters: Type.Object({
      board: Type.Optional(Type.String({ description: "Board name as shown (e.g. app, work/app, demo 2), repo name or path; default: all running boards" })),
      run: Type.Optional(Type.String({ description: "Run id (e.g. a3d7d8) to show one run in full" })),
      ticket: Type.Optional(Type.String({ description: "Ticket id (calc/03), number (03) or path to read one ticket in full" })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const here = hereOf(ctx);
      if (params.ticket) return { content: [{ type: "text", text: await ticketText(params.ticket, params.board, here) }], details: undefined };
      const run = params.run?.replace(/^#/, "");
      return { content: [{ type: "text", text: await overview(params.board, run, false, here) }], details: undefined };
    },
  });

  pi.registerTool({
    name: "board_answer",
    label: "Board answer",
    description:
      "Answer the open question of a pi-fab run: a human gate of the workflow (e.g. \"Accept plan?\") or a " +
      "dialog of a pi extension. Give choice (shortcut key, option text) and/or text (free text, or a note " +
      "along with the choice that the run passes on).",
    promptSnippet: "Answer a pi-fab run's open question (gate)",
    promptGuidelines: [
      "Use board_answer only with the answer the user asked for; never decide a pi-fab gate on your own.",
      "Before board_answer, check the options with board_status unless the user named one exactly.",
      "Pass the user's note to board_answer verbatim in text: the run passes it on to the agent as written.",
    ],
    parameters: Type.Object({
      run: Type.String({ description: "Run id, e.g. a3d7d8" }),
      choice: Type.Optional(Type.String({ description: "Option: shortcut key (A) or text (Accept)" })),
      text: Type.Optional(
        Type.String({
          description: "Free text, or a note along with the choice. Pass the user's words verbatim: same wording, case and language, no rephrasing",
        }),
      ),
      board: Type.Optional(
        Type.String({ description: "Board name as shown (e.g. app, work/app, demo 2), repo name or path; needed when the run id exists on several boards" }),
      ),
    }),
    async execute(_id, params) {
      return { content: [{ type: "text", text: await answerRun(params) }], details: undefined };
    },
  });

  pi.registerTool({
    name: "board_start_ticket",
    label: "Board start ticket",
    description:
      "Start a run for a ticket in a pi-fab's backlog: the workflow implement-ticket implements it, runs the checks, " +
      "reviews it against the acceptance criteria and marks it resolved; the user merges it on the board. " +
      "Asks the user to confirm in pi first. Only tickets that are ready (not blocked, ready-for-agent, committed, no run yet) can start.",
    promptSnippet: "Start a run for a pi-fab backlog ticket (asks the user first)",
    promptGuidelines: [
      "Use board_start_ticket only when the user asks to start or work on a ticket; never start tickets on your own.",
      "Before board_start_ticket, check with board_status that the ticket is startable unless the user named it exactly.",
    ],
    parameters: Type.Object({
      ticket: Type.String({ description: "Ticket id (calc/03), number (03) or path" }),
      board: Type.Optional(
        Type.String({ description: "Board name as shown (e.g. app, work/app), repo name or path; needed when several boards have the ticket" }),
      ),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      return { content: [{ type: "text", text: await startTicket(params, hereOf(ctx), confirmOf(ctx)) }], details: undefined };
    },
  });

  pi.registerTool({
    name: "board_create_ticket",
    label: "Board create ticket",
    description:
      "Add a ticket to a running pi-fab board's backlog, as the key n on the board does: pi-fab writes it in the backlog's " +
      "format (.scratch/<feature>/issues/<NN>-<title>.md: title, What to build, Blocked by, Status ready-for-agent, " +
      "acceptance criteria as checkboxes) at the next free number of its feature and commits only that file. " +
      "A ticket is one run of the implement-ticket workflow: it implements the ticket, runs the checks and reviews the result " +
      "against the acceptance criteria. Asks the user to confirm in pi first. Returns the new ticket's id (feature/NN).",
    promptSnippet: "Add a ticket to a pi-fab board's backlog (asks the user first)",
    promptGuidelines: [
      "Use board_create_ticket when the user asks to add, create or write tickets for the pi-fab backlog; never write ticket files under .scratch yourself.",
      "Keep each ticket small enough for one run: one behaviour or change, with acceptance criteria that a reviewer can check (observable behaviour, a command and its output, a test that passes).",
      "For several dependent tickets, create them in order and pass the numbers returned for earlier tickets in blockedBy.",
      "Do not start tickets after creating them unless the user asks; board_start_ticket does that.",
    ],
    parameters: Type.Object({
      title: Type.String({ description: "Short title, e.g. \"Power operation (x^y)\"" }),
      what: Type.Optional(Type.String({ description: "What to build: the behaviour or change, in one to a few sentences; the title when missing" })),
      criteria: Type.Optional(Type.Array(Type.String(), { description: "Acceptance criteria, one checkable statement each" })),
      blockedBy: Type.Optional(Type.Array(Type.String(), { description: "Numbers of tickets of the same feature that must be resolved first, e.g. [\"02\"]" })),
      feature: Type.Optional(
        Type.String({ description: "Feature folder under .scratch (lowercase, hyphens), e.g. calc; default: the most recently changed one, else backlog" }),
      ),
      board: Type.Optional(
        Type.String({ description: "Board name as shown (e.g. app, work/app), repo name or path; needed when several boards run and pi is in none of their repos" }),
      ),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      return { content: [{ type: "text", text: await createTicket(params, hereOf(ctx), confirmOf(ctx)) }], details: undefined };
    },
  });

  pi.registerCommand("board", {
    description: "pi-fab: runs and open questions of the running boards",
    handler: async (args, ctx) => {
      const text = await overview(args.trim() || undefined, undefined, true, hereOf(ctx));
      ctx.ui.notify(text, "info");
    },
  });
}
