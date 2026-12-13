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
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { Type } from "typebox";
import {
  type Here,
  boardsWithLabels,
  findTicketBoard,
  overview,
  startedNote,
  ticketText,
  withClient,
} from "../src/control/board-tools.ts";
import { BoardClient, type FoundBoard, findBoards } from "../src/control/client.ts";
import { type BoardInfo, type RunSummary, boardLabels, socketDir } from "../src/control/protocol.ts";

const SCAN_INTERVAL_MS = 3000;
const STATUS_KEY = "pi-fab";
/** Where a tool or command runs; the tests call tools without a context */
function hereOf(ctx: ExtensionContext | undefined): Here | undefined {
  if (!ctx?.cwd) return undefined;
  return { cwd: ctx.cwd, ...(ctx.hasUI ? { notify: (m: string) => ctx.ui.notify(m, "info") } : {}) };
}

export default function (pi: ExtensionAPI) {
  // pi sessions started by pi-fab itself (the agents of a run) must not control the board
  if (process.env.PI_FAB === "1") return;

  // ---------------------------------------------------------------- Live connection for the footer

  interface Watched {
    client: BoardClient;
    info: BoardInfo;
    runs: RunSummary[];
  }
  const watched = new Map<string, Watched>();
  const connecting = new Set<string>();
  /** Questions already announced (by question id) */
  const announced = new Set<string>();
  let scanTimer: NodeJS.Timeout | undefined;
  let uiCtx: ExtensionContext | undefined;

  /** Names of the watched boards, unique among them (see boardLabels) */
  const labelOf = (w: Watched): string => boardLabels([...watched.values()].map((x) => x.info)).get(w.info.repo) ?? w.info.repoName;

  const updateFooter = () => {
    const ctx = uiCtx;
    if (!ctx) return;
    if (watched.size === 0) {
      ctx.ui.setStatus(STATUS_KEY, undefined);
      return;
    }
    const all = [...watched.values()].flatMap((w) => w.runs);
    const running = all.filter((r) => r.status === "running").length;
    const waiting = all.filter((r) => r.status === "waiting").length;
    const theme = ctx.ui.theme;
    const parts = [`${running} running`];
    if (waiting > 0) parts.push(theme.fg("warning", `${waiting} waiting`));
    const boards = watched.size === 1 ? labelOf([...watched.values()][0]!) : `${watched.size} boards`;
    ctx.ui.setStatus(STATUS_KEY, `${theme.fg("accent", "◆")} ${boards}: ${parts.join(" · ")}`);
  };

  const onRuns = (w: Watched, runs: RunSummary[]) => {
    w.runs = runs;
    // info notifications replace each other: one per update, naming every new question
    const fresh = runs.filter((r) => r.question && !announced.has(r.question.id));
    for (const r of fresh) announced.add(r.question!.id);
    if (fresh.length === 1) {
      const r = fresh[0]!;
      uiCtx?.ui.notify(`pi-fab ${labelOf(w)} #${r.id} waits: ${r.question!.title} (${r.title})`, "info");
    } else if (fresh.length > 1) {
      const list = fresh.map((r) => `#${r.id} ${r.question!.title} (${r.title})`).join("; ");
      uiCtx?.ui.notify(`pi-fab ${labelOf(w)}: ${fresh.length} questions wait: ${list}`, "info");
    }
    updateFooter();
  };

  const connect = async (path: string) => {
    if (watched.has(path) || connecting.has(path)) return;
    connecting.add(path);
    try {
      const client = await BoardClient.connect(path);
      const info = await client.hello();
      const w: Watched = { client, info, runs: [] };
      watched.set(path, w);
      client.onClose(() => {
        watched.delete(path);
        updateFooter();
      });
      await client.subscribe((e) => onRuns(w, e.runs));
    } catch {
      // not a live board (findBoards cleans up stale sockets)
    } finally {
      connecting.delete(path);
    }
  };

  const scan = () => {
    let files: string[];
    try {
      files = readdirSync(socketDir()).filter((f) => f.endsWith(".sock"));
    } catch {
      return;
    }
    for (const f of files) void connect(join(socketDir(), f));
  };

  const stopWatching = () => {
    if (scanTimer) clearInterval(scanTimer);
    scanTimer = undefined;
    for (const w of watched.values()) w.client.close();
    watched.clear();
    uiCtx?.ui.setStatus(STATUS_KEY, undefined);
    uiCtx = undefined;
  };

  pi.on("session_start", async (_event, ctx) => {
    if (!ctx.hasUI) return;
    uiCtx = ctx;
    scan();
    scanTimer = setInterval(scan, SCAN_INTERVAL_MS);
    scanTimer.unref();
  });

  pi.on("session_shutdown", async () => {
    stopWatching();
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
      const run = params.run.replace(/^#/, "");
      const { boards, error } = await boardsWithLabels(params.board);
      if (error) throw new Error(error);
      // which boards have the run? ids are random per board, so the same id on two boards is rare but possible
      const hits = (
        await Promise.all(
          boards.map(async (b) => {
            try {
              const r = (await withClient(b, (c) => c.list())).find((x) => x.id === run);
              return r ? { board: b, run: r } : undefined;
            } catch {
              return undefined;
            }
          }),
        )
      ).filter((h) => h !== undefined);
      if (hits.length === 0) throw new Error(`No run #${run} on ${params.board ? `board "${params.board}"` : "the running boards"}`);
      if (hits.length > 1) {
        const where = hits.map((h) => `${h.board.label} (${h.run.title})`).join(", ");
        throw new Error(`Run #${run} exists on several boards: ${where}. Ask the user which one and pass it as board.`);
      }
      const { board, run: r } = hits[0]!;
      await withClient(board, (c) =>
        c.answer({
          run,
          ...(params.choice ? { choice: params.choice } : {}),
          ...(params.text ? { text: params.text } : {}),
          ...(r.question ? { question: r.question.id } : {}),
        }),
      );
      const text = `Answered "${r.question?.title ?? "question"}" of #${run} (${r.title}) on ${board.label}: ${[params.choice, params.text].filter(Boolean).join(" — ")}`;
      return { content: [{ type: "text", text }], details: undefined };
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
      const { board, ticket, started } = await findTicketBoard(params.ticket, params.board, hereOf(ctx));
      if (ticket.startBlocker) throw new Error(ticket.startBlocker);
      // starting a run costs tokens and changes a worktree: the person decides, not the model
      if (!ctx.hasUI) throw new Error("Starting a ticket needs the user's confirmation, and this pi session has no UI");
      const ok = await ctx.ui.confirm("Start ticket?", `${board.label}: ${ticket.id} ${ticket.title}\nWorkflow implement-ticket in a new worktree. You merge the result on the board.`);
      if (!ok) return { content: [{ type: "text", text: `The user declined to start ${ticket.id}.` }], details: undefined };
      const { run } = await withClient(board, (c) => c.startTicket(ticket.id));
      return { content: [{ type: "text", text: `Started run #${run.id} for ticket ${ticket.id} (${ticket.title}) on ${board.label}${startedNote(started)}.` }], details: undefined };
    },
  });

  /** The board a new ticket goes to: the one named, the only one running, or the one pi runs in */
  async function boardForNewTicket(boardQuery: string | undefined, ctx: ExtensionContext): Promise<FoundBoard & { label: string; started?: string }> {
    const { boards, error, started } = await boardsWithLabels(boardQuery, hereOf(ctx));
    if (error) throw new Error(error);
    const cwd = ctx.cwd;
    const pick = (b: FoundBoard & { label: string }) => (started ? { ...b, started } : b);
    if (boards.length === 1) return pick(boards[0]!);
    const here = boards.filter((b) => cwd === b.info.repo || cwd.startsWith(`${b.info.repo}/`));
    if (here.length === 1) return pick(here[0]!);
    throw new Error(`Several pi-fab boards are running: ${boards.map((b) => b.label).join(", ")}. Ask the user which one and pass it as board.`);
  }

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
      const board = await boardForNewTicket(params.board, ctx);
      // a ticket is a commit in the person's repo: they decide, not the model
      if (!ctx.hasUI) throw new Error("Creating a ticket needs the user's confirmation, and this pi session has no UI");
      const lines = [
        `${board.label}${params.feature ? ` · feature ${params.feature}` : ""}`,
        `Title: ${params.title}`,
        ...(params.what ? [`What to build: ${params.what}`] : []),
        `Blocked by: ${params.blockedBy?.length ? params.blockedBy.join(", ") : "None"}`,
        ...(params.criteria ?? []).map((c) => `- [ ] ${c}`),
        "",
        "pi-fab writes the ticket and commits only that file.",
      ];
      const ok = await ctx.ui.confirm("Create ticket?", lines.join("\n"));
      if (!ok) return { content: [{ type: "text", text: `The user declined to create the ticket "${params.title}".` }], details: undefined };
      const result = await withClient(board, (c) =>
        c.createTicket({
          title: params.title,
          ...(params.what ? { what: params.what } : {}),
          ...(params.criteria ? { criteria: params.criteria } : {}),
          ...(params.blockedBy ? { blockedBy: params.blockedBy } : {}),
          ...(params.feature ? { feature: params.feature } : {}),
        }),
      );
      const t = result.ticket;
      const state = t.startBlocker ? `cannot start yet: ${t.startBlocker}` : "ready to start";
      const commit = result.committed ? "committed" : `not committed: ${result.notCommittedReason}`;
      const text = `Created ticket ${t.id} (${t.title}) on ${board.label}${startedNote(board.started)}: ${t.path}, ${commit}; ${state}.`;
      return { content: [{ type: "text", text }], details: undefined };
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
