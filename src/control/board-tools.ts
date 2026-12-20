// What a coding agent's integration does with agent-fab boards: find the running boards (through
// their control sockets), start the daemon of the repo the agent runs in, and the texts and
// actions of the board tools. Shared by the pi extension (extension/agent-fab.ts) and the opencode
// plugin (opencode-plugin/).

import { existsSync } from "node:fs";
import { type AutoAction, type AutoPass, type AutoStartOptions, describePlan, formatPass, shownPasses } from "../board/auto.ts";
import { type Static, type TSchema, Type } from "typebox";
import { basename, join } from "node:path";
import { repoRoot } from "../exec/git.ts";
import { BoardClient, type FoundBoard, findBoards } from "./client.ts";
import { type BoardCall, type BoardInfo, type RunDetails, type RunSummary, type TicketSummary, boardLabels, matchesBoard } from "./protocol.ts";
import type { StageRecord } from "../engine/types.ts";
import { startDaemonProcess } from "./start.ts";
import { fabEnv } from "../env.ts";

/** Stage output per question in the overview; board_status with run shows all of it */
const DETAILS_PREVIEW = 600;

export const COLUMN_TITLES: Record<RunSummary["column"], string> = { working: "Working", pending: "Pending", verify: "Verify", merge: "Merge" };

export function optionList(q: NonNullable<RunSummary["question"]>): string {
  const opts = q.options.map((o) => (o.key ? `[${o.key}] ${o.text}` : o.text));
  if (q.freeform) opts.push(q.options.length > 0 ? "or free text" : "free text");
  return opts.join(", ");
}

/** "3 file(s), +40 −2" */
export function diffSize(d: NonNullable<RunSummary["diff"]>): string {
  return d.files === 0 ? "no changes" : `${d.files} file(s), +${d.added} −${d.removed}`;
}

export function formatRun(r: RunSummary, full: boolean): string[] {
  const lines = [`  #${r.id} [${COLUMN_TITLES[r.column]}] ${r.title} — ${r.workflow}${r.node ? ` › ${r.node}` : ""} (${r.status})`];
  if (r.error && r.status === "failed") lines.push(`     error: ${r.error}`);
  if (full && r.branch) lines.push(`     branch: ${r.branch}${r.baseBranch ? ` (from ${r.baseBranch})` : ""}${r.worktree ? ` in ${r.worktree}` : ""}`);
  if (r.prUrl) lines.push(`     PR: ${r.prUrl}`);
  if (r.version) lines.push(`     published: ${r.version}`);
  if (r.diff) lines.push(`     diff: ${diffSize(r.diff)}`);
  if (r.worktreeGone) lines.push(`     ⚠ the worktree${r.worktree ? ` ${r.worktree}` : ""} is gone: discard the run (board_discard)`);
  // as the list on the board: the last check counts for a finished run that would be merged locally;
  // a run being delivered or updated, or delivered as a request, keeps an older result
  const base = r.base && !r.prUrl && r.status !== "running" && r.status !== "waiting" ? r.base : undefined;
  if (base && base.behind > 0) {
    const conflicts = base.conflicts.length > 0 ? `, conflicts in ${base.conflicts.join(", ")}` : "";
    lines.push(`     ⚠ ${base.branch} moved (+${base.behind})${conflicts}: update it (board_update, u on the board) before merging`);
  } else if (base) lines.push(`     up to date with ${base.branch}`);
  if (r.mergeBlocker) lines.push(`     cannot merge: ${r.mergeBlocker}`);
  const q = r.question;
  if (q) {
    lines.push(`     ? ${q.title}${q.message ? ` — ${q.message}` : ""}`);
    lines.push(`       answer with: ${optionList(q)}`);
    if (q.details) {
      const details = full || q.details.length <= DETAILS_PREVIEW ? q.details : `${q.details.slice(0, DETAILS_PREVIEW)} … (board_status with run=${r.id} shows all)`;
      lines.push(`       context:\n${details.replace(/^/gm, "         ")}`);
    }
  }
  return lines;
}

export function boardHead(info: BoardInfo, label: string, runs: RunSummary[]): string {
  const where = info.demo ? "simulated runs" : info.repo;
  const running = runs.filter((r) => r.status === "running").length;
  const waiting = runs.filter((r) => r.status === "waiting").length;
  return `agent-fab ${label} · ${where} · ${runs.length} run(s), ${running} running, ${waiting} waiting`;
}

export function ticketState(t: TicketSummary): string {
  if (t.run) return `run #${t.run.id} ${t.run.status}`;
  if (t.state === "blocked") return `blocked by ${t.blockedBy.join(", ")}`;
  return t.status || "no status";
}

export function formatTicket(t: TicketSummary): string {
  // ready, yet not startable for a reason its state does not show: e.g. merged in an autopilot pass
  const held = t.state === "ready" && !t.run && !t.uncommitted && t.startBlocker ? t.startBlocker.replace(/^Ticket \S+(?: is |: )/, "") : "";
  const notes = [held, t.workflow ?? "", t.criteria.total > 0 ? `criteria ${t.criteria.done}/${t.criteria.total}` : "", t.uncommitted ? "not committed" : "", ...t.warnings].filter(Boolean);
  const startable = t.startBlocker ? "" : ", startable";
  return `  ticket ${t.id} ${t.title} (${ticketState(t)}${startable})${notes.length ? ` — ${notes.join(", ")}` : ""}`;
}

export function formatBacklog(tickets: TicketSummary[]): string[] {
  return tickets.length === 0 ? [] : ["  Backlog:", ...tickets.map((t) => `  ${formatTicket(t)}`)];
}

export function formatBoard(info: BoardInfo, label: string, runs: RunSummary[], onlyRun?: string, tickets: TicketSummary[] = []): string {
  const shown = onlyRun ? runs.filter((r) => r.id === onlyRun) : runs;
  const head = boardHead(info, label, runs);
  const backlog = onlyRun ? [] : formatBacklog(tickets);
  if (shown.length === 0) return [head, "  (no runs)", ...backlog].join("\n");
  const more = onlyRun ? [`     board_log shows its stages and last output, board_diff its changes`] : [];
  return [head, ...shown.flatMap((r) => formatRun(r, onlyRun !== undefined)), ...more, ...backlog].join("\n");
}

/** For people (/board): one line per run, waiting runs first with their question */
export function formatBoardCompact(info: BoardInfo, label: string, runs: RunSummary[], tickets: TicketSummary[] = []): string {
  const head = boardHead(info, label, runs);
  const backlog = tickets.map((t) => `  ${t.startBlocker ? " " : "●"} ${t.id} ${t.title}  (${ticketState(t)})`);
  if (runs.length === 0) return [head, "  (no runs)", ...backlog].join("\n");
  const waiting = runs.filter((r) => r.question);
  const others = runs.filter((r) => !r.question);
  const lines = [
    ...waiting.map((r) => `  ? #${r.id} ${r.title}: ${r.question!.title}  ${optionList(r.question!)}`),
    ...others.map((r) => {
      const state = r.status === "running" && r.node ? `running: ${r.node}` : r.status;
      return `    #${r.id} ${r.title}  (${COLUMN_TITLES[r.column]}, ${state})`;
    }),
  ];
  return [head, ...lines, ...backlog].join("\n");
}

export async function withClient<T>(board: Pick<FoundBoard, "path">, fn: (c: BoardClient) => Promise<T>): Promise<T> {
  const client = await BoardClient.connect(board.path);
  try {
    return await fn(client);
  } finally {
    client.close();
  }
}

/** The board's backlog; [] from a board that predates it (unknown method) */
export async function backlogOf(client: BoardClient): Promise<TicketSummary[]> {
  try {
    return await client.backlog();
  } catch {
    return [];
  }
}

export const NO_BOARD = "No agent-fab is running. Start one in another terminal: agent-fab <repo> (or agent-fab --demo).";

/** Where pi runs, to start the daemon of its repo when needed; with notify, the user hears of it */
export interface Here {
  cwd: string;
  notify?: (message: string) => void;
}

/**
 * The repo pi runs in, when it is set up for agent-fab (has .board/), no board serves it and the
 * query (if any) names it: start its daemon. Returns the repo when it started one.
 */
export async function startDaemonHere(here: Here | undefined, found: readonly FoundBoard[], query?: string): Promise<string | undefined> {
  if (!here || fabEnv("AUTOSTART") === "0") return undefined;
  let repo: string;
  try {
    repo = await repoRoot(here.cwd);
  } catch {
    return undefined;
  }
  if (!existsSync(join(repo, ".board")) || found.some((b) => b.info.repo === repo)) return undefined;
  const name = basename(repo);
  if (query && !matchesBoard({ repo, repoName: name } as BoardInfo, name, query)) return undefined;
  await startDaemonProcess(repo);
  here.notify?.(`agent-fab: started the daemon for ${repo}`);
  return repo;
}

/** A running board with the name it is shown by */
export type LabelledBoard = FoundBoard & { label: string };

/** Which board: its name as asked for, or the board itself when the caller has it (the command line) */
export type BoardRef = string | LabelledBoard;

const onBoard = (ref: BoardRef | undefined) => (ref ? `board "${typeof ref === "string" ? ref : ref.label}"` : "the running boards");

/**
 * The running boards with their names, narrowed to the ones matching query (if given). With
 * here, the daemon of pi's repo is started first if it is not running (see startDaemonHere).
 */
export async function boardsWithLabels(query?: BoardRef, here?: Here): Promise<{ boards: LabelledBoard[]; error?: string; started?: string }> {
  if (typeof query === "object") return { boards: [query] };
  let found = await findBoards();
  const started = await startDaemonHere(here, found, query);
  if (started) found = await findBoards();
  const result = await labelled(found, query);
  return started ? { ...result, started } : result;
}

export async function labelled(found: FoundBoard[], query?: string): Promise<{ boards: (FoundBoard & { label: string })[]; error?: string }> {
  if (found.length === 0) return { boards: [], error: NO_BOARD };
  const labels = boardLabels(found.map((b) => b.info));
  const all = found.map((b) => ({ ...b, label: labels.get(b.info.repo) ?? b.info.repoName }));
  if (!query) return { boards: all };
  // an exact name wins: "demo" means the board named demo, not also "demo 2" (whose repo name is demo too)
  const q = query.trim().replace(/\/+$/, "").toLowerCase();
  const exact = all.filter((b) => b.label.toLowerCase() === q);
  const boards = exact.length > 0 ? exact : all.filter((b) => matchesBoard(b.info, b.label, query));
  if (boards.length > 0) return { boards };
  return { boards, error: `No running agent-fab matches "${query}". Running: ${all.map((b) => b.label).join(", ")}` };
}


export const startedNote = (repo: string | undefined) => (repo ? ` (started the agent-fab daemon for ${repo} first)` : "");

export async function overview(boardQuery?: string, run?: string, compact = false, here?: Here): Promise<string> {
  const { boards, error, started } = await boardsWithLabels(boardQuery, here);
  const note = started ? `Started the agent-fab daemon for ${started}; it stops after 10 minutes without a run and without an open board.\n\n` : "";
  if (error) return note + error;
  const parts = await Promise.all(
    boards.map(async (b) => {
      try {
        const [runs, tickets, passes] = await withClient(b, async (c) => [await c.list(), await backlogOf(c), await c.autoList()] as const);
        if (run && !runs.some((r) => r.id === run)) return undefined;
        const text = compact ? formatBoardCompact(b.info, b.label, runs, tickets) : formatBoard(b.info, b.label, runs, run, tickets);
        const shown = run ? [] : shownPasses(passes);
        if (shown.length === 0) return text;
        const autopilot = compact
          ? shown.map((p) => `  autopilot ${p.feature}: ${p.closed ?? p.status}, ${p.tickets.filter((t) => t.result === "merged").length} merged on ${p.branch}`)
          : ["  Autopilot", ...shown.flatMap(formatPass)];
        return [text, ...autopilot].join("\n");
      } catch (err) {
        return `agent-fab ${b.label}: ${(err as Error).message}`;
      }
    }),
  );
  const text = parts.filter((p) => p !== undefined).join("\n\n");
  return note + (text || `No run #${run} on the running boards.`);
}

/** The board that has the ticket, and the ticket; refuses when several boards have it */
export async function findTicketBoard(
  query: string,
  boardQuery?: string,
  here?: Here,
): Promise<{ board: FoundBoard & { label: string }; ticket: TicketSummary; started?: string }> {
  const { boards, error, started } = await boardsWithLabels(boardQuery, here);
  if (error) throw new Error(error);
  const hits = (
    await Promise.all(
      boards.map(async (b) => {
        try {
          const [ticket] = await withClient(b, (c) => c.backlog(query));
          return ticket ? { board: b, ticket } : undefined;
        } catch {
          return undefined;
        }
      }),
    )
  ).filter((h) => h !== undefined);
  if (hits.length === 0) throw new Error(`No ticket ${query} on ${boardQuery ? `board "${boardQuery}"` : "the running boards"}`);
  if (hits.length > 1) {
    throw new Error(`Ticket ${query} exists on several boards: ${hits.map((h) => `${h.board.label} (${h.ticket.id} ${h.ticket.title})`).join(", ")}. Ask the user which one and pass it as board.`);
  }
  return started ? { ...hits[0]!, started } : hits[0]!;
}

export async function ticketText(query: string, boardQuery?: string, here?: Here): Promise<string> {
  const { board, ticket } = await findTicketBoard(query, boardQuery, here);
  const head = [`agent-fab ${board.label} · ${formatTicket(ticket).trim()}`, `  file: ${ticket.path}`];
  if (ticket.startBlocker) head.push(`  cannot start: ${ticket.startBlocker}`);
  return `${head.join("\n")}\n\n${ticket.text ?? ""}`;
}

/** The board that has the run (looked up on all running boards, or the one named), and the run */
export async function findRun(runId: string, boardQuery?: BoardRef): Promise<{ board: LabelledBoard; run: RunSummary }> {
  const run = runId.replace(/^#/, "");
  const { boards, error } = await boardsWithLabels(boardQuery);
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
  if (hits.length === 0) throw new Error(`No run #${run} on ${onBoard(boardQuery)}`);
  if (hits.length > 1) {
    const where = hits.map((h) => `${h.board.label} (${h.run.title})`).join(", ");
    throw new Error(`Run #${run} exists on several boards: ${where}. Ask the user which one and pass it as board.`);
  }
  return hits[0]!;
}

/**
 * Answer a run's open question. A gate is the person's decision: confirm asks them (an agent's tool
 * call); the person's own answer, e.g. picked in a dialog, passes answeredByPerson. With question, only
 * if that is still the open one.
 */
export async function answerRun(params: { run: string; choice?: string; text?: string; question?: string; board?: BoardRef }, confirm: Confirm | undefined): Promise<string> {
  const { board, run: r } = await findRun(params.run, params.board);
  const run = r.id;
  const question = r.question;
  if (!question) throw new Error(`Run ${run} has no open question (status: ${r.status})`);
  if (params.question && params.question !== question.id) throw new Error(`Run ${run} has a newer question: ${question.title}`);
  const answer = [params.choice, params.text].filter(Boolean).join(" — ");
  if (!confirm) throw new Error(`Answering a question ${NO_CONFIRM}`);
  const ok = await confirm("Answer question?", `${board.label}: #${run} ${r.title}\n${question.title}: ${answer}`);
  if (!ok) return `The user declined to answer "${question.title}" of #${run}.`;
  await withClient(board, (c) =>
    c.answer({
      run,
      ...(params.choice ? { choice: params.choice } : {}),
      ...(params.text ? { text: params.text } : {}),
      question: question.id,
    }),
  );
  return `Answered "${question.title}" of #${run} (${r.title}) on ${board.label}: ${answer}`;
}

/**
 * Asks the person (a coding agent's confirm dialog or permission prompt); true when they agree.
 * Starting a run, writing a ticket and answering a gate are their decisions, not the model's.
 */
export type Confirm = (title: string, message: string) => Promise<boolean>;

const NO_CONFIRM = "needs the user's confirmation, and this session cannot ask";

/** The person gave the answer themselves (e.g. in a dialog of the board or the TUI): nothing to confirm */
export const answeredByPerson: Confirm = async () => true;

/** Start the run of a backlog ticket, after the person confirms */
export async function startTicket(params: { ticket: string; board?: string }, here: Here | undefined, confirm: Confirm | undefined): Promise<string> {
  const { board, ticket, started } = await findTicketBoard(params.ticket, params.board, here);
  if (ticket.startBlocker) throw new Error(ticket.startBlocker);
  if (!confirm) throw new Error(`Starting a ticket ${NO_CONFIRM}`);
  const ok = await confirm("Start ticket?", `${board.label}: ${ticket.id} ${ticket.title}\nWorkflow ${ticket.workflow ?? "implement-ticket"} in a new worktree. You merge the result on the board.`);
  if (!ok) return `The user declined to start ${ticket.id}.`;
  const { run } = await withClient(board, (c) => c.startTicket(ticket.id));
  return `Started run #${run.id} for ticket ${ticket.id} (${ticket.title}) on ${board.label}${startedNote(started)}.`;
}

/** The board a new ticket goes to: the one named, the only one running, or the one the agent runs in */
async function boardForNewTicket(boardQuery: BoardRef | undefined, here: Here | undefined): Promise<LabelledBoard & { started?: string }> {
  const { boards, error, started } = await boardsWithLabels(boardQuery, here);
  if (error) throw new Error(error);
  const pick = (b: FoundBoard & { label: string }) => (started ? { ...b, started } : b);
  if (boards.length === 1) return pick(boards[0]!);
  const cwd = here?.cwd;
  const inside = cwd ? boards.filter((b) => cwd === b.info.repo || cwd.startsWith(`${b.info.repo}/`)) : [];
  if (inside.length === 1) return pick(inside[0]!);
  throw new Error(`Several agent-fab boards are running: ${boards.map((b) => b.label).join(", ")}. Ask the user which one and pass it as board.`);
}

export interface NewTicket {
  title: string;
  what?: string;
  criteria?: string[];
  blockedBy?: string[];
  workflow?: string;
  feature?: string;
  board?: BoardRef;
}

/** Write a ticket into a board's backlog (agent-fab commits only that file), after the person confirms */
export async function createTicket(params: NewTicket, here: Here | undefined, confirm: Confirm | undefined): Promise<string> {
  return (await writeTicket(params, here, confirm)).text;
}

/** createTicket with the ticket itself, once it is written */
export async function writeTicket(params: NewTicket, here: Here | undefined, confirm: Confirm | undefined): Promise<{ text: string; ticket?: TicketSummary }> {
  const board = await boardForNewTicket(params.board, here);
  if (!confirm) throw new Error(`Creating a ticket ${NO_CONFIRM}`);
  const lines = [
    `${board.label}${params.feature ? ` · feature ${params.feature}` : ""}`,
    `Title: ${params.title}`,
    ...(params.what ? [`What to build: ${params.what}`] : []),
    `Blocked by: ${params.blockedBy?.length ? params.blockedBy.join(", ") : "None"}`,
    ...(params.workflow ? [`Workflow: ${params.workflow}`] : []),
    ...(params.criteria ?? []).map((c) => `- [ ] ${c}`),
    "",
    "agent-fab writes the ticket and commits only that file.",
  ];
  const ok = await confirm("Create ticket?", lines.join("\n"));
  if (!ok) return { text: `The user declined to create the ticket "${params.title}".` };
  const result = await withClient(board, (c) =>
    c.createTicket({
      title: params.title,
      ...(params.what ? { what: params.what } : {}),
      ...(params.criteria ? { criteria: params.criteria } : {}),
      ...(params.blockedBy ? { blockedBy: params.blockedBy } : {}),
      ...(params.workflow ? { workflow: params.workflow } : {}),
      ...(params.feature ? { feature: params.feature } : {}),
    }),
  );
  const t = result.ticket;
  const state = t.startBlocker ? `cannot start yet: ${t.startBlocker}` : "ready to start";
  const commit = result.committed ? "committed" : `not committed: ${result.notCommittedReason}`;
  return { text: `Created ticket ${t.id} (${t.title}) on ${board.label}${startedNote(board.started)}: ${t.path}, ${commit}; ${state}.`, ticket: t };
}

// ---------------------------------------------------------------- Merge, discard, cancel

const isActive = (r: RunSummary) => r.status === "running" || r.status === "waiting";

/** A board action through the board's daemon; a board without one says so in the person's terms */
async function boardCall<T>(board: LabelledBoard, name: BoardCall, ...args: unknown[]): Promise<T> {
  try {
    return await withClient(board, (c) => c.call<T>(name, ...args));
  } catch (err) {
    if (/only served by agent-fab serve/.test((err as Error).message)) {
      throw new Error(`The board ${board.label} runs without a daemon (agent-fab --no-daemon): do this on the board itself`);
    }
    throw err;
  }
}

/** " (3 file(s), +40 −2)", or "" without a diff */
function diffNote(r: RunSummary): string {
  return r.diff ? ` (${diffSize(r.diff)})` : "";
}

/**
 * Merge a finished run into its base branch, as m on the board does, after the person confirms.
 * Refuses what m refuses (mergeBlocker); a run whose base moved is not merged but sent back to the
 * board's update (u), since its checks and review did not see what landed meanwhile.
 */
export async function mergeRun(params: { run: string; board?: BoardRef }, confirm: Confirm | undefined): Promise<string> {
  const { board, run: r } = await findRun(params.run, params.board);
  const base = r.baseBranch ?? "its base branch";
  const blocker = await boardCall<string | null>(board, "mergeBlocker", r.id);
  if (blocker) throw new Error(`Run #${r.id} cannot be merged: ${blocker}`);
  const stale = await boardCall<{ behind: number; conflicts: string[] } | null>(board, "needsUpdate", r.id);
  if (stale) {
    const conflicts = stale.conflicts.length > 0 ? `, and they conflict with it in ${stale.conflicts.join(", ")}` : "";
    return (
      `Run #${r.id} (${r.title}) is not merged: ${base} has ${stale.behind} new commit(s) since it started${conflicts}. ` +
      "Its checks and review did not see them: update it first (board_update, or u on the board; checks and review run again), then merge."
    );
  }
  if (!confirm) throw new Error(`Merging a run ${NO_CONFIRM}`);
  const target = r.version ?? r.branch ?? "the run's branch";
  const message = [
    `${board.label}: #${r.id} ${r.title}`,
    // the diff is the worktree's against the base, not the version's: shown only when the whole branch is merged
    `Merge ${target} into ${base} with --no-ff${r.version ? "" : diffNote(r)}.`,
    r.version
      ? "The last published version is merged; later, unpublished changes are not."
      : "Uncommitted changes in the worktree are committed first.",
    `Then the worktree${r.worktree ? ` ${r.worktree}` : ""} and the branch${r.branch ? ` ${r.branch}` : ""} are removed.`,
  ];
  if (!(await confirm("Merge run?", message.join("\n")))) return `The user declined to merge #${r.id}.`;
  await boardCall(board, "merge", r.id);
  return `Merged ${target} of #${r.id} (${r.title}) into ${base} on ${board.label}; its worktree and branch are removed.`;
}

/**
 * Discard a finished run, as d on the board does, after the person confirms: its worktree and
 * branch are deleted, nothing is merged. As "delivered", the same clean-up finishes a run whose
 * pull/merge request was merged; the request and the pushed branch stay.
 */
export async function discardRun(params: { run: string; as?: "discarded" | "delivered"; board?: BoardRef }, confirm: Confirm | undefined): Promise<string> {
  const { board, run: r } = await findRun(params.run, params.board);
  if (isActive(r)) throw new Error(`Run #${r.id} is still active (${r.status}): cancel it first (board_cancel)`);
  const as = params.as ?? "discarded";
  if (as !== "discarded" && as !== "delivered") throw new Error(`as is "discarded" or "delivered", not "${String(as)}"`);
  // as d on the board: only a run delivered as a request can be finished as delivered
  if (as === "delivered" && !r.prUrl) throw new Error(`Run #${r.id} was not delivered as a pull/merge request: discard it instead`);
  if (!confirm) throw new Error(`Discarding a run ${NO_CONFIRM}`);
  const worktree = `the worktree${r.worktree ? ` ${r.worktree}` : ""}`;
  const branch = `branch${r.branch ? ` ${r.branch}` : ""}`;
  const head = `${board.label}: #${r.id} ${r.title} (${r.status})`;
  // discarding a delivered run is allowed, but if its request was merged, finishing it says so
  const delivered = r.prUrl ? `\nIt was delivered as ${r.prUrl}: if that request was merged, finish the run as delivered instead.` : "";
  const ok =
    as === "delivered"
      ? await confirm(
          "Finish delivered run?",
          `${head}\nIts pull/merge request${r.prUrl ? ` ${r.prUrl}` : ""} was merged. Remove ${worktree} and the local ${branch}? The request and the pushed branch stay as they are.`,
        )
      : await confirm(
          "Discard run?",
          `${head}\nDelete ${worktree} and the ${branch} with their changes${diffNote(r)}? Nothing is merged. This cannot be undone.${delivered}`,
        );
  if (!ok) return `The user declined to ${as === "delivered" ? "finish" : "discard"} #${r.id}.`;
  await boardCall(board, "discard", r.id, as);
  return as === "delivered"
    ? `Finished #${r.id} (${r.title}) on ${board.label}: its worktree and local branch are removed.`
    : `Discarded #${r.id} (${r.title}) on ${board.label}: its worktree and branch are deleted.`;
}

/** Cancel an active run, as x on the board does, after the person confirms; its worktree stays */
export async function cancelRun(params: { run: string; board?: BoardRef }, confirm: Confirm | undefined): Promise<string> {
  const { board, run: r } = await findRun(params.run, params.board);
  if (!isActive(r)) throw new Error(`Run #${r.id} is not active (${r.status}): only running or waiting runs can be cancelled`);
  if (!confirm) throw new Error(`Cancelling a run ${NO_CONFIRM}`);
  const where = r.node ? ` at ${r.node}` : "";
  const ok = await confirm(
    "Cancel run?",
    `${board.label}: #${r.id} ${r.title} (${r.status}${where})\nStop its agent now. The worktree and its changes are kept: resume it later (board_resume, or r on the board), or discard it.`,
  );
  if (!ok) return `The user declined to cancel #${r.id}.`;
  await boardCall(board, "cancel", r.id);
  return `Cancelled #${r.id} (${r.title}) on ${board.label}; its worktree is kept.`;
}

// ---------------------------------------------------------------- Update, resume, steer, deliver

/**
 * Bring a finished run up to date with its base branch, as u on the board does, after the person
 * confirms: the base is merged into the run's branch (an agent resolves conflicts), then its checks
 * and review run again.
 */
export async function updateRun(params: { run: string; board?: BoardRef }, confirm: Confirm | undefined): Promise<string> {
  const { board, run: r } = await findRun(params.run, params.board);
  const base = r.baseBranch ?? "its base branch";
  const blocker = await boardCall<string | null>(board, "updateBlocker", r.id);
  if (blocker) throw new Error(`Run #${r.id} cannot be updated: ${blocker}`);
  if (!confirm) throw new Error(`Updating a run ${NO_CONFIRM}`);
  // asked from git now: the run list only has the board's last check
  const stale = await boardCall<{ behind: number; conflicts: string[] } | null>(board, "needsUpdate", r.id).catch((err: Error) => err);
  const ok = await confirm(
    "Update run?",
    `${board.label}: #${r.id} ${r.title}\n${baseNote(base, stale)}\nMerge ${base} into ${r.branch ?? "the run's branch"}, then run checks and review again. The run goes back to Verify; merge it afterwards.`,
  );
  if (!ok) return `The user declined to update #${r.id}.`;
  await boardCall(board, "update", r.id);
  return `Updating #${r.id} (${r.title}) with ${base} on ${board.label}: it runs checks and review again. board_status shows where it stands; merge it with board_merge once it is done.`;
}

/** What the update brings in, for its question: needsUpdate's answer, or why it could not be asked */
export function baseNote(base: string, stale: { behind: number; conflicts: string[] } | null | Error): string {
  if (stale instanceof Error) return `Whether ${base} moved could not be checked (${stale.message}).`;
  if (!stale) return `${base} has no new commits for this run: the update only runs its checks and review again.`;
  const conflicts = stale.conflicts.length > 0 ? `; they conflict with it in ${stale.conflicts.join(", ")}, an agent resolves that` : "";
  return `${base} has ${stale.behind} new commit(s) since this run started${conflicts}.`;
}

/**
 * Resume an interrupted or cancelled run where it stopped, as r on the board does, after the person
 * confirms: its agent works again, with the workflow as it is now.
 */
export async function resumeRun(params: { run: string; board?: BoardRef }, confirm: Confirm | undefined): Promise<string> {
  const { board, run: r } = await findRun(params.run, params.board);
  const blocker = await boardCall<string | null>(board, "resumeBlocker", r.id);
  if (blocker) throw new Error(`Run #${r.id} cannot be resumed: ${blocker}`);
  if (!confirm) throw new Error(`Resuming a run ${NO_CONFIRM}`);
  const where = r.node ? ` at ${r.node}` : "";
  const ok = await confirm(
    "Resume run?",
    `${board.label}: #${r.id} ${r.title} (${r.status})\nContinue it${where}, in its worktree${r.worktree ? ` ${r.worktree}` : ""}. Its agent works again (and costs again); the workflow file is read anew, so changes to it apply from here on.`,
  );
  if (!ok) return `The user declined to resume #${r.id}.`;
  await boardCall(board, "resume", r.id);
  return `Resumed #${r.id} (${r.title})${where} on ${board.label}.`;
}

/**
 * Send a running agent a message, as the watch view on the board does, after the person confirms:
 * steer reaches it right away (it may change what it is doing), followUp once it finished its turn.
 */
export async function steerRun(params: { run: string; text: string; mode?: "steer" | "followUp"; board?: BoardRef }, confirm: Confirm | undefined): Promise<string> {
  const { board, run: r } = await findRun(params.run, params.board);
  const mode = params.mode ?? "steer";
  if (mode !== "steer" && mode !== "followUp") throw new Error(`mode is "steer" or "followUp", not "${String(mode)}"`);
  const text = typeof params.text === "string" ? params.text.trim() : "";
  if (text === "") throw new Error("board_steer needs the text to send");
  if (r.status !== "running") throw new Error(`Run #${r.id} is not running (${r.status}): only a running agent can be steered${r.status === "waiting" ? "; it waits for an answer (board_answer)" : ""}`);
  if (!confirm) throw new Error(`Steering a run ${NO_CONFIRM}`);
  // boards before 0.8.5 do not serve canSteer: then steer itself says so after the confirmation
  const steerable = await boardCall<boolean>(board, "canSteer", r.id).catch((err: Error) => {
    if (/Unknown board call/.test(err.message)) return true;
    throw err;
  });
  if (!steerable) throw new Error(`Run #${r.id} has no agent working right now (it is between stages, or runs a command): try again in a moment`);
  const how = mode === "steer" ? "Send it to the agent now; it may change what it is doing" : "Send it to the agent once it finished its current turn";
  const ok = await confirm(mode === "steer" ? "Steer run?" : "Follow up run?", `${board.label}: #${r.id} ${r.title} (running${r.node ? ` at ${r.node}` : ""})\n${how}:\n${text}`);
  if (!ok) return `The user declined to send the message to #${r.id}.`;
  const sent = await boardCall<boolean>(board, "steer", r.id, text, mode);
  if (!sent) throw new Error(`Run #${r.id} has no agent working right now (it is between stages, or runs a command): try again in a moment`);
  return `${mode === "steer" ? "Steered" : "Queued a follow-up for"} #${r.id} (${r.title}) on ${board.label}.`;
}

/**
 * Deliver a finished run as a pull/merge request, as p on the board does, after the person
 * confirms: its branch is pushed, the request opened, and agent-fab waits for CI (an agent fixes it
 * when it is red).
 */
export async function deliverRun(params: { run: string; board?: BoardRef }, confirm: Confirm | undefined): Promise<string> {
  const { board, run: r } = await findRun(params.run, params.board);
  const blocker = await boardCall<string | null>(board, "deliverBlocker", r.id);
  if (blocker) throw new Error(`Run #${r.id} cannot be delivered: ${blocker}`);
  if (!confirm) throw new Error(`Delivering a run ${NO_CONFIRM}`);
  const base = r.baseBranch ?? "its base branch";
  const ok = await confirm(
    "Open pull request?",
    `${board.label}: #${r.id} ${r.title}${diffNote(r)}\nPush ${r.branch ?? "the run's branch"} to origin and open a pull/merge request against ${base}. agent-fab then waits for CI; if it is red, an agent fixes it and pushes again. Needs gh or glab, logged in.`,
  );
  if (!ok) return `The user declined to deliver #${r.id}.`;
  await boardCall(board, "deliver", r.id);
  return `Delivering #${r.id} (${r.title}) on ${board.label}: pushing and opening the request. board_status shows its link once it is open.`;
}

// ---------------------------------------------------------------- Diff and log

/** Longest diff board_diff returns; the rest is cut with a note */
export const MAX_DIFF = 20_000;

/** A run's changes against its base branch, as D on the board shows them; stat: only their size */
export async function diffRun(params: { run: string; stat?: boolean; board?: string }): Promise<string> {
  const { board, run: r } = await findRun(params.run, params.board);
  const head = `agent-fab ${board.label} · #${r.id} ${r.title} against ${r.baseBranch ?? "its base branch"}`;
  if (params.stat) return `${head}: ${r.diff ? diffSize(r.diff) : "no diff counted yet"}`;
  const text = await boardCall<string>(board, "diff", r.id);
  if (text.trim() === "") return `${head}: no changes`;
  const size = diffNote(r);
  if (text.length <= MAX_DIFF) return `${head}${size}\n\n${text}`;
  const where = r.worktree ? `, or look at the worktree ${r.worktree}` : "";
  return `${head}${size}\n(cut: the first ${MAX_DIFF} of ${text.length} characters; stat=true gives the size only${where})\n\n${text.slice(0, MAX_DIFF)}`;
}

const STAGE_ICONS: Record<string, string> = {
  succeeded: "✓",
  partially_succeeded: "◐",
  failed: "✗",
  skipped: "↷",
  running: "▶",
  waiting: "?",
  cancelled: "⊘",
};

/** "45s", "3m 20s", "1h 5m" */
export function duration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

/** One line per stage (two with an error), like the execution path in the board's run detail */
export function formatStage(st: StageRecord, now: number): string[] {
  const name = st.label && st.label !== st.nodeId ? `${st.nodeId} (${st.label})` : st.nodeId;
  const facts = [
    st.type,
    `visit ${st.visit}${st.attempts && st.attempts > 1 ? `, attempt ${st.attempts}` : ""}`,
    duration((st.endedAt ?? now) - st.startedAt),
    ...(st.model ? [st.model] : []),
  ];
  const lines = [`  ${STAGE_ICONS[st.status] ?? "·"} ${name} — ${facts.join(", ")}${st.summary ? `: ${st.summary}` : ""}${st.next ? ` → ${st.next}` : ""}`];
  if (st.error) lines.push(`      error: ${st.error}`);
  return lines;
}

export function formatRunLog(label: string, d: RunDetails, stages: number, now = Date.now()): string {
  const r = d.run;
  const time = [`${duration(d.activeMs)} active${d.budgetMs !== undefined ? ` of a ${duration(d.budgetMs)} budget` : ""}`];
  if (d.resumes) time.push(`resumed ${d.resumes}×`);
  if (d.finishedAt !== undefined) time.push(`finished ${new Date(d.finishedAt).toISOString().slice(0, 16).replace("T", " ")} UTC`);
  const tokens = r.tokens >= 1000 ? `${Math.round(r.tokens / 1000)}k` : String(r.tokens);
  const lines = [
    `agent-fab ${label}`,
    ...formatRun(r, true),
    `     goal: ${d.goal}`,
    `     workflow: ${d.workflowPath}`,
    `     time: ${time.join(", ")} · cost $${r.cost.toFixed(2)}, ${tokens} tokens`,
  ];
  if (d.versions?.length) lines.push(`     versions: ${d.versions.map((v) => `v${v.n} (${v.tag})`).join(", ")}`);
  const shown = d.history.slice(-stages);
  lines.push("", d.history.length > shown.length ? `Stages (the last ${shown.length} of ${d.history.length}):` : `Stages (${d.history.length}):`);
  for (const st of shown) lines.push(...formatStage(st, now));
  if (d.lastResponse) lines.push("", `Last agent response (${d.lastResponse.nodeId}):`, d.lastResponse.text);
  if (d.commandOutput) lines.push("", "Last command output:", d.commandOutput);
  return lines.join("\n");
}

/** A run's stages, last agent response and command output, as the run's detail view on the board shows them */
export async function runLog(params: { run: string; stages?: number; board?: string }): Promise<string> {
  const { board, run: r } = await findRun(params.run, params.board);
  let details: RunDetails;
  try {
    details = await withClient(board, (c) => c.run(r.id));
  } catch (err) {
    if (/Unknown method/i.test((err as Error).message)) {
      throw new Error(
        `The board ${board.label} runs an older agent-fab that cannot show a run's log: once no run is active, agent-fab stop ends its daemon and the next agent-fab starts the new one`,
      );
    }
    throw err;
  }
  return formatRunLog(board.label, details, Math.max(1, Math.floor(params.stages ?? 30)));
}

// ---------------------------------------------------------------- The board tools of every agent

/**
 * One board tool as every agent integration offers it: the pi extension registers the spec as it
 * is, the opencode plugin with description and guidelines as one text. parameters is TypeBox,
 * which is JSON Schema. run gets where the agent runs and how to ask the person.
 */
// ---------------------------------------------------------------- autopilot

/**
 * The pass a tool acts on: the one named, or the only open one that `fits` (e.g. the running one)
 * on the boards; refuses when it is not clear which.
 */
async function findPass(
  passId: string | undefined,
  boardQuery: BoardRef | undefined,
  fits: (p: AutoPass) => boolean,
  what: string,
): Promise<{ board: LabelledBoard; pass: AutoPass }> {
  const { boards, error } = await boardsWithLabels(boardQuery);
  if (error) throw new Error(error);
  const id = passId?.replace(/^#/, "");
  const hits = (
    await Promise.all(
      boards.map(async (b) => {
        const passes = await withClient(b, (c) => c.autoList()).catch(() => [] as AutoPass[]);
        return passes.filter((p) => (id ? p.id === id : !p.closed && fits(p))).map((pass) => ({ board: b, pass }));
      }),
    )
  ).flat();
  if (hits.length === 1) return hits[0]!;
  if (id) throw new Error(hits.length === 0 ? `No autopilot pass ${id} on ${onBoard(boardQuery)}` : `Pass ${id} exists on several boards; pass board`);
  if (hits.length === 0) throw new Error(`No ${what} autopilot pass on ${onBoard(boardQuery)}`);
  throw new Error(`Several ${what} passes: ${hits.map((h) => `${h.pass.id} (${h.pass.feature}, ${h.board.label})`).join(", ")}. Ask the user which one and pass it as pass.`);
}

/** Start an autopilot pass over a feature's ready tickets, after the person saw the plan and confirmed */
export async function startPass(
  params: { feature: string; maxTickets?: number; hours?: number; tickets?: string[]; board?: string },
  here: Here | undefined,
  confirm: Confirm | undefined,
): Promise<string> {
  const board = await boardForNewTicket(params.board, here);
  const limits: AutoStartOptions = {
    ...(params.maxTickets !== undefined ? { maxTickets: params.maxTickets } : {}),
    ...(params.hours !== undefined ? { hours: params.hours } : {}),
    ...(params.tickets !== undefined ? { tickets: params.tickets } : {}),
  };
  const plan = await withClient(board, (c) => c.autoPreview(params.feature, limits));
  const skipped = plan.skipped.map((s) => `  ${s.number} ${s.title}: ${s.reason}`);
  if (plan.order.length === 0) {
    return `Nothing for the autopilot in ${plan.feature} on ${board.label}: no ready ticket.${skipped.length ? `\n${skipped.join("\n")}` : ""}`;
  }
  if (!confirm) throw new Error(`Starting the autopilot ${NO_CONFIRM}`);
  const [head, ...rest] = describePlan(plan);
  const message = [`${board.label}: ${head!.charAt(0).toLowerCase()}${head!.slice(1)}`, ...rest];
  if (!(await confirm("Start autopilot?", message.join("\n")))) return `The user declined to start the autopilot over ${plan.feature}.`;
  const pass = await withClient(board, (c) => c.autoStart(plan.feature, limits));
  const first = pass.current ? `; ticket ${pass.tickets.at(-1)?.number} runs as #${pass.current}` : "";
  const ended = pass.status !== "running" ? `. It ended right away: ${pass.reason}` : "";
  return `Started autopilot pass ${pass.id} over ${pass.feature} on ${board.label}${startedNote(board.started)}: branch ${pass.branch}${first}${ended}.`;
}

/** Stop, resume, merge or discard a pass, after the person confirms */
export async function passAction(
  action: AutoAction,
  params: { pass?: string; board?: BoardRef },
  confirm: Confirm | undefined,
): Promise<string> {
  const fits: Record<typeof action, [(p: AutoPass) => boolean, string]> = {
    stop: [(p) => p.status === "running", "running"],
    resume: [(p) => p.status === "halted" || p.status === "stopped" || p.status === "interrupted", "halted, stopped or interrupted"],
    merge: [(p) => p.status !== "running", "finished or halted"],
    deliver: [(p) => p.status !== "running", "finished or halted"],
    discard: [(p) => p.status !== "running", "finished or halted"],
  };
  const { board, pass } = await findPass(params.pass, params.board, ...fits[action]);
  if (!confirm) throw new Error(`Acting on an autopilot pass ${NO_CONFIRM}`);
  const merged = pass.tickets.filter((t) => t.result === "merged");
  const tickets = merged.map((t) => `  ${t.number} ${t.title}`);
  const texts: Record<typeof action, [string, string]> = {
    stop: ["Stop autopilot?", `Stop pass ${pass.id} (${pass.feature}); its active run is cancelled and stays on the board. It can be resumed.`],
    resume: ["Resume autopilot?", `Resume pass ${pass.id} (${pass.feature}) on ${pass.branch}: it continues with the next ready ticket${pass.current ? ` after run #${pass.current}` : ""}.`],
    merge: ["Merge autopilot branch?", [`Merge ${pass.branch} into ${pass.from} with --no-ff, then delete ${pass.branch}. Its tickets:`, ...tickets].join("\n")],
    deliver: [
      "Deliver autopilot branch as PR?",
      [`Push ${pass.branch} to origin and open a pull/merge request into ${pass.from}, then delete the local branch. Its tickets:`, ...tickets].join("\n"),
    ],
    discard: ["Discard autopilot branch?", [`Delete ${pass.branch}; nothing is merged, and these tickets stay open:`, ...(tickets.length ? tickets : ["  (none merged)"])].join("\n")],
  };
  const [title, text] = texts[action];
  if (!(await confirm(title, `${board.label}: ${text}`))) return `The user declined: pass ${pass.id} is unchanged.`;
  const after = await withClient(board, (c) => c.autoAction(action, pass.id));
  if (action === "merge") return `Merged ${pass.branch} (${merged.length} ticket(s)) into ${pass.from} on ${board.label} and deleted the branch.`;
  if (action === "discard") return `Deleted ${pass.branch} on ${board.label}; nothing was merged.`;
  if (action === "deliver") return `Delivered ${pass.branch} (${merged.length} ticket(s)) on ${board.label} as ${after.prUrl}; merge it there.`;
  return `Pass ${after.id} (${after.feature}) is ${after.status}${after.reason ? `: ${after.reason}` : ""}.`;
}

export interface BoardTool<P extends TSchema = TSchema> {
  name: string;
  label: string;
  description: string;
  /** One line for the agent's list of tools */
  snippet: string;
  guidelines: string[];
  parameters: P;
  run(params: Static<P>, here: Here | undefined, confirm: Confirm | undefined): Promise<string>;
}

const tool = <P extends TSchema>(spec: BoardTool<P>): BoardTool => spec as unknown as BoardTool;

const boardParam = (needed: string) => Type.Optional(Type.String({ description: `Board name as shown (e.g. app, work/app, demo 2), repo name or path; ${needed}` }));

export const BOARD_TOOLS: readonly BoardTool[] = [
  tool({
    name: "board_status",
    label: "Board status",
    description:
      "Show the running agent-fab boards (they run a repo's tickets and workflows with coding agents): their runs, where each stands " +
      "(Working, Pending, Verify, Merge), the open questions with the options to answer them, and the backlog " +
      "(open tickets: ready, blocked by other tickets, or waiting for a human). " +
      "For each run: its changes (files, ±lines), whether its base branch moved, why it cannot be merged yet, and " +
      "whether its worktree is gone. Pass run to see one run with its branch and the full context of its question, " +
      "or ticket to read one ticket in full.",
    snippet: "Show agent-fab runs, the questions waiting for an answer and the backlog of tickets",
    guidelines: ["Use board_status when the user asks about agent-fab, its runs, gates, tickets or what waits for them."],
    parameters: Type.Object({
      board: boardParam("default: all running boards"),
      run: Type.Optional(Type.String({ description: "Run id (e.g. a3d7d8) to show one run in full" })),
      ticket: Type.Optional(Type.String({ description: "Ticket id (calc/03), number (03) or path to read one ticket in full" })),
    }),
    async run(params, here) {
      if (params.ticket) return ticketText(params.ticket, params.board, here);
      return overview(params.board, params.run?.replace(/^#/, ""), false, here);
    },
  }),
  tool({
    name: "board_answer",
    label: "Board answer",
    description:
      'Answer the open question of a agent-fab run: a human gate of the workflow (e.g. "Accept plan?") or a dialog of the ' +
      "run's agent. Give choice (shortcut key, option text) and/or text (free text, or a note along with the choice that " +
      "the run passes on).",
    snippet: "Answer a agent-fab run's open question (gate)",
    guidelines: [
      "Use board_answer only with the answer the user asked for; never decide a agent-fab gate on your own.",
      "Before board_answer, check the options with board_status unless the user named one exactly.",
      "Pass the user's note to board_answer verbatim in text: the run passes it on to the agent as written.",
    ],
    parameters: Type.Object({
      run: Type.String({ description: "Run id, e.g. a3d7d8" }),
      choice: Type.Optional(Type.String({ description: "Option: shortcut key (A) or text (Accept)" })),
      text: Type.Optional(
        Type.String({ description: "Free text, or a note along with the choice. Pass the user's words verbatim: same wording, case and language, no rephrasing" }),
      ),
      board: boardParam("needed when the run id exists on several boards"),
    }),
    run: (params, _here, confirm) => answerRun(params, confirm),
  }),
  tool({
    name: "board_start_ticket",
    label: "Board start ticket",
    description:
      "Start a run for a ticket in a agent-fab's backlog: the workflow its Workflow: line names, else implement-ticket, which " +
      "implements it, runs the checks, reviews it against the acceptance criteria and marks it resolved; the user merges it on the board. " +
      "Asks the user first. Only tickets that are ready (not blocked, ready-for-agent, committed, no run yet) can start.",
    snippet: "Start a run for a agent-fab backlog ticket (asks the user first)",
    guidelines: [
      "Use board_start_ticket only when the user asks to start or work on a ticket; never start tickets on your own.",
      "Before board_start_ticket, check with board_status that the ticket is startable unless the user named it exactly.",
    ],
    parameters: Type.Object({
      ticket: Type.String({ description: "Ticket id (calc/03), number (03) or path" }),
      board: boardParam("needed when several boards have the ticket"),
    }),
    run: (params, here, confirm) => startTicket(params, here, confirm),
  }),
  tool({
    name: "board_create_ticket",
    label: "Board create ticket",
    description:
      "Add a ticket to a running agent-fab board's backlog, as the key n on the board does: agent-fab writes it in the backlog's " +
      "format (.scratch/<feature>/issues/<NN>-<title>.md: title, What to build, Blocked by, Status ready-for-agent, " +
      "acceptance criteria as checkboxes) at the next free number of its feature and commits only that file. " +
      "A ticket is one run of its workflow, by default implement-ticket: it implements the ticket, runs the checks and reviews the result " +
      "against the acceptance criteria. Asks the user first. Returns the new ticket's id (feature/NN).",
    snippet: "Add a ticket to a agent-fab board's backlog (asks the user first)",
    guidelines: [
      "Use board_create_ticket when the user asks to add, create or write tickets for the agent-fab backlog; never write ticket files under .scratch yourself.",
      "Keep each ticket small enough for one run: one behaviour or change, with acceptance criteria that a reviewer can check (observable behaviour, a command and its output, a test that passes).",
      "For several dependent tickets, create them in order and pass the numbers returned for earlier tickets in blockedBy.",
      "Leave workflow out unless the user names one, or the ticket is clearly trivial (a typo, a text, a constant: quick-ticket) or risky (data loss, security, money, a central interface: thorough-ticket). versions-ticket only when the user wants to see it grow step by step. research-ticket for a ticket that asks a question instead of building something; the tickets that build on the answer are blocked by it. audit-ticket only for the last ticket of a feature that has a spec.md (.scratch/<feature>/spec.md), blocked by all its others: it checks the whole feature against the spec.",
      "Do not start tickets after creating them unless the user asks; board_start_ticket does that.",
    ],
    parameters: Type.Object({
      title: Type.String({ description: 'Short title, e.g. "Power operation (x^y)"' }),
      what: Type.Optional(Type.String({ description: "What to build: the behaviour or change, in one to a few sentences; the title when missing" })),
      criteria: Type.Optional(Type.Array(Type.String(), { description: "Acceptance criteria, one checkable statement each" })),
      blockedBy: Type.Optional(Type.Array(Type.String(), { description: 'Numbers of tickets of the same feature that must be resolved first, e.g. ["02"]' })),
      workflow: Type.Optional(
        Type.String({
          description:
            "Workflow the ticket runs, when it is not the default implement-ticket (one review): quick-ticket (only the checks, no review) for trivial work, thorough-ticket (two reviews) where a mistake is expensive, versions-ticket (version by version within a time budget) for large or open-ended work, research-ticket (a document with sources, no code) to answer a question, audit-ticket (no code, a ticket for each gap) to compare a finished feature with its spec.md; or a ticket workflow of the repo",
        }),
      ),
      feature: Type.Optional(
        Type.String({ description: "Feature folder under .scratch (lowercase, hyphens), e.g. calc; default: the most recently changed one, else backlog" }),
      ),
      board: boardParam("needed when several boards run and the agent is in none of their repos"),
    }),
    run: (params, here, confirm) => createTicket(params, here, confirm),
  }),
  tool({
    name: "board_merge",
    label: "Board merge",
    description:
      "Merge a finished agent-fab run into its base branch, as m on the board does: --no-ff merge of the run's branch (or its " +
      "last published version), then its worktree and branch are removed. Asks the user first and shows what is merged. " +
      "A run whose base branch moved since it started is not merged: the result says to update it on the board first.",
    snippet: "Merge a finished agent-fab run into its base branch (asks the user first)",
    guidelines: [
      "Use board_merge only when the user asks to merge a run; never merge runs on your own, also not after a review that passed.",
      "Before board_merge, check with board_status that the run shows [Merge] unless the user named it exactly.",
    ],
    parameters: Type.Object({
      run: Type.String({ description: "Run id, e.g. a3d7d8" }),
      board: boardParam("needed when the run id exists on several boards"),
    }),
    run: (params, _here, confirm) => mergeRun(params, confirm),
  }),
  tool({
    name: "board_discard",
    label: "Board discard",
    description:
      "Discard a finished agent-fab run, as d on the board does: its worktree and branch are deleted and nothing is merged. " +
      'With as="delivered" it finishes a run whose pull/merge request was merged instead (the request and the pushed branch stay). ' +
      "Asks the user first. Active runs must be cancelled first (board_cancel).",
    snippet: "Discard a finished agent-fab run, or finish a delivered one (asks the user first)",
    guidelines: [
      "Use board_discard only when the user asks to discard, throw away or clean up a run; never discard runs on your own.",
      'Pass as="delivered" only when the user says the run\'s pull/merge request was merged.',
    ],
    parameters: Type.Object({
      run: Type.String({ description: "Run id, e.g. a3d7d8" }),
      as: Type.Optional(
        Type.Union([Type.Literal("discarded"), Type.Literal("delivered")], {
          description: 'discarded (default): the work is thrown away; delivered: its pull/merge request was merged',
        }),
      ),
      board: boardParam("needed when the run id exists on several boards"),
    }),
    run: (params, _here, confirm) => discardRun(params, confirm),
  }),
  tool({
    name: "board_cancel",
    label: "Board cancel",
    description:
      "Cancel a running or waiting agent-fab run, as x on the board does: its agent stops right away, the worktree and its " +
      "changes are kept, and the run can be resumed on the board (r) or discarded. Asks the user first.",
    snippet: "Cancel an active agent-fab run, keeping its worktree (asks the user first)",
    guidelines: ["Use board_cancel only when the user asks to cancel or stop a run; never cancel runs on your own."],
    parameters: Type.Object({
      run: Type.String({ description: "Run id, e.g. a3d7d8" }),
      board: boardParam("needed when the run id exists on several boards"),
    }),
    run: (params, _here, confirm) => cancelRun(params, confirm),
  }),
  tool({
    name: "board_diff",
    label: "Board diff",
    description:
      "Show the changes of a agent-fab run against its base branch, as D on the board does: the diff of its worktree " +
      `(new files once the run committed them; cut after ${MAX_DIFF / 1000}k characters). stat=true gives only the number ` +
      "of files and lines. Read-only.",
    snippet: "Show a agent-fab run's changes against its base branch",
    guidelines: [
      "Use board_diff when the user asks what a run changed, or before they decide to merge or discard it.",
      "Use board_diff with stat=true first when only the size matters or the diff may be large.",
    ],
    parameters: Type.Object({
      run: Type.String({ description: "Run id, e.g. a3d7d8" }),
      stat: Type.Optional(Type.Boolean({ description: "Only the number of files and lines added and removed" })),
      board: boardParam("needed when the run id exists on several boards"),
    }),
    run: (params) => diffRun(params),
  }),
  tool({
    name: "board_log",
    label: "Board log",
    description:
      "Show how a agent-fab run went, as its detail view on the board does: every stage with outcome, duration, model and " +
      "route, the run's time, cost and versions, the last agent response and the last command output (their ends). Read-only.",
    snippet: "Show a agent-fab run's stages, last agent response and command output",
    guidelines: ["Use board_log when the user asks why a run failed, where it stands, or what its agent did or answered."],
    parameters: Type.Object({
      run: Type.String({ description: "Run id, e.g. a3d7d8" }),
      stages: Type.Optional(Type.Number({ description: "Show only the last N stages (default 30)" })),
      board: boardParam("needed when the run id exists on several boards"),
    }),
    run: (params) => runLog(params),
  }),
  tool({
    name: "board_update",
    label: "Board update",
    description:
      "Bring a finished agent-fab run up to date with its base branch, as u on the board does: the base is merged into the " +
      "run's branch (an agent resolves conflicts), then its checks and review run again and it goes back to Verify. Needed " +
      "before board_merge when the base branch moved. Asks the user first.",
    snippet: "Bring a finished agent-fab run up to date with its base branch (asks the user first)",
    guidelines: ["Use board_update only when the user asks to update a run or agrees to it after board_merge said the base moved; never on your own."],
    parameters: Type.Object({
      run: Type.String({ description: "Run id, e.g. a3d7d8" }),
      board: boardParam("needed when the run id exists on several boards"),
    }),
    run: (params, _here, confirm) => updateRun(params, confirm),
  }),
  tool({
    name: "board_resume",
    label: "Board resume",
    description:
      "Resume an interrupted or cancelled agent-fab run where it stopped, as r on the board does: its agent works again in " +
      "the run's worktree, with the workflow file as it is now. Asks the user first.",
    snippet: "Resume an interrupted or cancelled agent-fab run (asks the user first)",
    guidelines: ["Use board_resume only when the user asks to resume or continue a run; never on your own."],
    parameters: Type.Object({
      run: Type.String({ description: "Run id, e.g. a3d7d8" }),
      board: boardParam("needed when the run id exists on several boards"),
    }),
    run: (params, _here, confirm) => resumeRun(params, confirm),
  }),
  tool({
    name: "board_steer",
    label: "Board steer",
    description:
      "Send the agent of a running agent-fab run a message, as the watch view on the board does: mode steer (default) " +
      "reaches it right away and may change what it is doing, followUp once it finished its current turn. Only while an " +
      "agent stage runs. Asks the user first.",
    snippet: "Send a running agent-fab agent a message: steer now or follow up (asks the user first)",
    guidelines: [
      "Use board_steer only with a message the user asked to send; never steer a run on your own.",
      "Pass the user's message to board_steer verbatim in text: the agent reads it as written.",
      "A run waiting for an answer is answered with board_answer, not board_steer.",
    ],
    parameters: Type.Object({
      run: Type.String({ description: "Run id, e.g. a3d7d8" }),
      text: Type.String({ description: "The message for the agent. Pass the user's words verbatim: same wording, case and language, no rephrasing" }),
      mode: Type.Optional(Type.Union([Type.Literal("steer"), Type.Literal("followUp")], { description: "steer: now (default); followUp: after its current turn" })),
      board: boardParam("needed when the run id exists on several boards"),
    }),
    run: (params, _here, confirm) => steerRun(params, confirm),
  }),
  tool({
    name: "board_deliver",
    label: "Board deliver",
    description:
      "Deliver a finished agent-fab run as a pull/merge request, as p on the board does: push its branch, open the request " +
      "against its base branch (gh or glab), then wait for CI, where an agent fixes a red CI and pushes again. Asks the user first.",
    snippet: "Deliver a finished agent-fab run as a pull/merge request (asks the user first)",
    guidelines: ["Use board_deliver only when the user asks to open a pull/merge request for a run; never push or open requests on your own."],
    parameters: Type.Object({
      run: Type.String({ description: "Run id, e.g. a3d7d8" }),
      board: boardParam("needed when the run id exists on several boards"),
    }),
    run: (params, _here, confirm) => deliverRun(params, confirm),
  }),
  tool({
    name: "board_auto_start",
    label: "Board autopilot start",
    description:
      "Start the agent-fab autopilot over one feature (a folder under .scratch, e.g. calc): it runs the feature's ready " +
      "tickets one after another, each with its workflow (implement-ticket unless it names another), merges each that succeeds into a new collection branch " +
      "auto/<feature>-<date> (the checked-out branch and the checkout stay as they are), halts at the first failure and " +
      "ends after maxTickets tickets or hours. With tickets, it runs only those (by number), and the limit is their count. " +
      "Shows the user the planned order first and asks.",
    snippet: "Run a feature's agent-fab tickets one after another on a collection branch (asks the user first)",
    guidelines: [
      "Use board_auto_start only when the user asks to work through a feature's tickets unattended (e.g. overnight); never start it on your own.",
      "Pass maxTickets and hours only when the user names a limit.",
      "Pass tickets only when the user names which tickets to run (e.g. 'only 13, 15 and 16'); tickets that are not ready-for-agent or not committed are refused.",
      "If it says a pass is not taken over yet, tell the user and let them decide: never merge, deliver or discard that pass on your own to make room.",
      "An open pass that merged no ticket does not stand in the way: the new pass discards it, and the plan the user confirms says so. If its run is still on the board, ask the user whether to discard that run or resume the pass; never discard the run on your own.",
    ],
    parameters: Type.Object({
      feature: Type.String({ description: "Feature folder under .scratch, e.g. calc" }),
      maxTickets: Type.Optional(Type.Integer({ minimum: 1, description: "Stop after this many merged tickets (default 10)" })),
      hours: Type.Optional(Type.Number({ exclusiveMinimum: 0, description: "Start no ticket after this many hours (default 8)" })),
      tickets: Type.Optional(
        Type.Array(Type.String(), { minItems: 1, description: "Run only these tickets of the feature, by number (e.g. 13, 15) or id (calc/03); default: every ready one" }),
      ),
      board: boardParam("needed when several boards are running"),
    }),
    run: (params, here, confirm) => startPass(params, here, confirm),
  }),
  ...(["stop", "resume", "merge", "deliver", "discard"] as const).map((action) => {
    const about = {
      stop: ["Stop the running autopilot pass: its active run is cancelled and stays on the board; the pass can be resumed.", "Stop the agent-fab autopilot"],
      resume: [
        "Resume an autopilot pass that halted, was stopped or interrupted: an interrupted or cancelled run continues; after a failed run was discarded, its ticket runs afresh.",
        "Resume an agent-fab autopilot pass",
      ],
      merge: [
        "Take over a finished or halted autopilot pass: merge its collection branch into the branch it was made from (--no-ff) and delete it. Its last run must be off the board.",
        "Merge an agent-fab autopilot pass's branch",
      ],
      deliver: [
        "Deliver a finished or halted autopilot pass as a pull request (GitHub) or merge request (GitLab) instead of merging it locally: push its collection branch and open a request into the branch it was made from, listing its tickets; the local branch is deleted then. Its last run must be off the board.",
        "Deliver an agent-fab autopilot pass as a PR/MR",
      ],
      discard: ["Drop an autopilot pass's work: delete its collection branch without merging; its tickets stay open.", "Discard an agent-fab autopilot pass's branch"],
    }[action];
    return tool({
      name: `board_auto_${action}`,
      label: `Board autopilot ${action}`,
      description: `${about[0]} Asks the user first. See the passes with board_status.`,
      snippet: `${about[1]} (asks the user first)`,
      guidelines: [`Use board_auto_${action} only when the user asks for it; never decide on an autopilot pass on your own.`],
      parameters: Type.Object({
        pass: Type.Optional(Type.String({ description: "Pass id as board_status shows it; default: the only pass this applies to" })),
        board: boardParam("needed when the pass id exists on several boards"),
      }),
      run: (params, _here, confirm) => passAction(action, params, confirm),
    });
  }),
];
