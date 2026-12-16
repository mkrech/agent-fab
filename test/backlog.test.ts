import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { Backlog, type Ticket, deliveredTicket, loadTickets, openTickets, parseTicket, ticketStartBlocker } from "../src/board/backlog.ts";
import type { RunState } from "../src/engine/types.ts";
import { type HeaderModel, renderHeader } from "../src/tui/header.ts";
import { type ListInput, buildRows, listKeys, renderList } from "../src/tui/list-view.ts";
import { renderTicket } from "../src/tui/ticket-view.ts";

const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});
const strip = (lines: readonly string[]) => lines.map((l) => l.replace(/\x1b\[[0-9;]*m/g, "").trimEnd()).join("\n");

/** A ticket file as /to-tickets writes it for the local tracker */
function ticket(n: string, title: string, blockedBy: string, status = "ready-for-agent", criteria = ["- [ ] It works"]): string {
  return `# ${n}: ${title}\n\n**What to build:** ${title} end to end.\n\n**Blocked by:** ${blockedBy}\n\n**Status:** ${status}\n\n${criteria.join("\n")}\n`;
}

function repo(files: Record<string, string>, options: { commit?: boolean } = {}): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agent-fab-backlog-")));
  roots.push(root);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  if (options.commit !== false) {
    git("add", "-A");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "tickets");
  }
  return root;
}

const CALC = {
  ".scratch/calc/issues/01-add-and-subtract.md": ticket("01", "Add and subtract", "None (can start immediately)", "ready-for-agent", ["- [x] add", "- [ ] subtract"]),
  ".scratch/calc/issues/02-multiply.md": ticket("02", "Multiply", "01"),
  ".scratch/calc/issues/03-divide-with-error.md": ticket("03", "Divide with clear error", "01, 02"),
  ".scratch/calc/issues/04-cli.md": ticket("04", "CLI", "Multiply", "ready-for-human"),
};

describe("parseTicket", () => {
  it("reads number, title, status, blockers and criteria of a /to-tickets file", () => {
    const t = parseTicket(ticket("03", "Divide with clear error", "01, 02", "ready-for-agent", ["- [x] a", "- [ ] b", "- [X] c"]), "03", "x");
    assert.equal(t.title, "Divide with clear error");
    assert.equal(t.status, "ready-for-agent");
    assert.deepEqual(t.blockedByRaw, ["01", "02"]);
    assert.deepEqual(t.criteria, { done: 2, total: 3 });
  });

  it("reads the workflow a ticket names, plain, bold or as code, with or without the file's extension", () => {
    assert.equal(parseTicket("# A\n**Workflow:** quick-ticket\n", "01", "").workflow, "quick-ticket");
    assert.equal(parseTicket("# A\nWorkflow: `quick-ticket.dot`\n", "01", "").workflow, "quick-ticket");
    assert.equal(parseTicket("# A\nWorkflow:\n", "01", "").workflow, undefined);
    assert.equal("workflow" in parseTicket(ticket("01", "A", "None"), "01", ""), false);
  });

  it("takes plain and bold fields, None in its wordings, and numbers with titles", () => {
    assert.deepEqual(parseTicket("# 1: A\nBlocked by: None\nStatus: needs-info", "01", "").blockedByRaw, []);
    assert.deepEqual(parseTicket("# A\n**Blocked by**: None (can start immediately)\n", "01", "").blockedByRaw, []);
    assert.deepEqual(parseTicket("# A\n**Blocked by:** #01 and 02: Multiply; Setup", "05", "").blockedByRaw, ["01", "02: Multiply", "Setup"]);
    assert.equal(parseTicket("# A\nStatus: `Resolved`", "01", "").status, "resolved");
    assert.equal(parseTicket("no heading here", "07", "fallback title").title, "fallback title");
  });
});

describe("loadTickets", () => {
  it("resolves blockers by number and title and derives the state", async () => {
    const tickets = await loadTickets(repo(CALC));
    const by = (n: string) => tickets.find((t) => t.number === n)!;
    assert.equal(by("01").state, "ready");
    assert.equal(by("02").state, "blocked");
    assert.deepEqual(by("02").openBlockers, ["01"]);
    assert.deepEqual(by("03").openBlockers, ["01", "02"]);
    assert.deepEqual(by("04").blockedBy, ["02"], "blocked by a title");
    assert.equal(by("04").state, "blocked", "blocked wins over ready-for-human");
    assert.equal(by("01").id, "calc/01");
    assert.equal(by("01").path, ".scratch/calc/issues/01-add-and-subtract.md");
    assert.ok(tickets.every((t) => !t.uncommitted && t.warnings.length === 0));
  });

  it("frees a ticket once its blockers are resolved, and hides done tickets", async () => {
    const tickets = await loadTickets(
      repo({
        ...CALC,
        ".scratch/calc/issues/01-add-and-subtract.md": ticket("01", "Add and subtract", "None", "resolved"),
        ".scratch/calc/issues/02-multiply.md": ticket("02", "Multiply", "01", "wontfix"),
      }),
    );
    const open = openTickets(tickets);
    assert.deepEqual(open.map((t) => `${t.number}:${t.state}`), ["03:ready", "04:waiting"], "ready first, done ones gone");
  });

  it("orders by state, then feature and number, across features", async () => {
    const open = openTickets(
      await loadTickets(
        repo({
          ".scratch/web/issues/01-page.md": ticket("01", "Page", "None"),
          ".scratch/calc/issues/02-b.md": ticket("02", "B", "01"),
          ".scratch/calc/issues/01-a.md": ticket("01", "A", "None"),
        }),
      ),
    );
    assert.deepEqual(open.map((t) => t.id), ["calc/01", "web/01", "calc/02"]);
  });

  it("warns about unknown blockers and a missing status, which block and wait", async () => {
    const [t] = await loadTickets(repo({ ".scratch/x/issues/01-a.md": "# 01: A\n\n**Blocked by:** 09\n" }));
    assert.equal(t!.state, "blocked");
    assert.deepEqual(t!.warnings, ['unknown blocker "09"', "no Status line"]);
  });

  it("marks tickets the main checkout has not committed", async () => {
    const root = repo(CALC);
    writeFileSync(join(root, ".scratch/calc/issues/05-new.md"), ticket("05", "New", "None"));
    writeFileSync(join(root, ".scratch/calc/issues/02-multiply.md"), ticket("02", "Multiply changed", "01"));
    const tickets = await loadTickets(root);
    const by = (n: string) => tickets.find((t) => t.number === n)!;
    assert.equal(by("05").uncommitted, true, "new");
    assert.equal(by("02").uncommitted, true, "changed");
    assert.equal(by("01").uncommitted, false);
  });

  it("ignores files that are not tickets and repos without a backlog", async () => {
    const root = repo({
      ".scratch/calc/spec.md": "# Spec",
      ".scratch/calc/issues/notes.md": "# not numbered",
      ".scratch/calc/issues/01-a.md": ticket("01", "A", "None"),
    });
    assert.deepEqual((await loadTickets(root)).map((t) => t.id), ["calc/01"]);
    assert.deepEqual(await loadTickets(repo({ "README.md": "x" })), []);
  });

  it("Backlog reads on refresh and reports whether something changed", async () => {
    const root = repo(CALC);
    const backlog = new Backlog(root);
    assert.equal(await backlog.refresh(), true);
    assert.equal(backlog.open().length, 4);
    assert.equal(await backlog.refresh(), false);
    writeFileSync(join(root, ".scratch/calc/issues/01-add-and-subtract.md"), ticket("01", "Add and subtract", "None", "resolved"));
    assert.equal(await backlog.refresh(), true);
    assert.equal(backlog.open().length, 3);
    assert.equal(backlog.get("calc/02")?.state, "ready");
  });
});

describe("backlog on the board", () => {
  const rowsOf = (tickets: Ticket[], over: Partial<ListInput> = {}) => buildRows({ tickets, runs: [], passes: [], allDone: false, filter: "", folds: new Map(), ...over });
  const list = (tickets: Ticket[], over: Partial<ListInput> = {}) =>
    strip(renderList({ runs: [], repoLabel: "~/calc", demo: false, filter: over.filter ?? "", filterActive: false, rows: rowsOf(tickets, over), selected: 0, now: 0, keys: "" }, 160, 40));

  it("shows each ticket's state on its line", async () => {
    const text = list(await loadTickets(repo(CALC)));
    assert.match(text, /calc {2}4 open · 0 done/);
    assert.match(text, /○ +01 {2}Add and subtract +ready/);
    assert.match(text, /03 {2}Divide with clear error +waits for 01, 02/);
  });

  it("shows the model check in the header: quiet when ok, a note while checking, red with c on a failure", () => {
    const header = (models?: HeaderModel["models"]) => strip(renderHeader({ runs: [], repoLabel: "~/calc", demo: false, filter: "", filterActive: false, ...(models ? { models } : {}) }, 160)).split("\n")[0]!;
    assert.doesNotMatch(header({ state: "ok", models: ["pi default model"], at: 0 }), /model/);
    assert.match(header({ state: "checking" }), /◌ checking models …/);
    assert.match(header({ state: "failed", failures: [{ model: "kiro/claude-sonnet-5-5", error: "403 Forbidden" }], at: 0 }), /✗ kiro\/claude-sonnet-5-5: 403 Forbidden\s+c check again/);
  });

  it("filters tickets with /", async () => {
    const text = list(await loadTickets(repo(CALC)), { filter: "divide" });
    assert.match(text, /Divide with clear/);
    assert.doesNotMatch(text, /Multiply/);
  });

  it("shows a ticket as Markdown with its blockers", async () => {
    const tickets = await loadTickets(repo(CALC));
    const t = tickets.find((x) => x.number === "03")!;
    const text = strip(renderTicket(t, tickets, { scroll: 0 }, 120, 30));
    assert.match(text, /calc · 03: Divide with clear error/);
    assert.match(text, /⛔ blocked by 01, 02/);
    assert.match(text, /blocked by ◌ 01 Add and subtract, ◌ 02 Multiply/);
    assert.match(text, /What to build: Divide with clear error end to end\./, "Markdown rendered, no **");
    assert.doesNotMatch(text, /\*\*/);
  });

  it("counts done tickets apart from the open ones, shows them with t, and starts none", async () => {
    const tickets = await loadTickets(repo({ ...CALC, ".scratch/calc/issues/01-add-and-subtract.md": ticket("01", "Add and subtract", "None", "resolved") }));
    const text = list(tickets);
    assert.match(text, /calc {2}3 open · 1 done/);
    assert.match(text, /✓ +1 done/);
    assert.doesNotMatch(text, /Add and subtract/);
    assert.match(list(tickets, { allDone: true }), /✓ +01 {2}Add and subtract +resolved/);
    assert.match(ticketStartBlocker(tickets.find((t) => t.number === "01")!, []) ?? "", /is resolved: nothing to start/);
  });

  it("knows a run delivered as a request is done once its ticket is resolved in the main checkout", async () => {
    const path = ".scratch/calc/issues/01-add-and-subtract.md";
    const run = (over: Partial<RunState> = {}) =>
      ({ id: "r1", title: "Add", repoName: "calc", workflowName: "ImplementTicket", status: "succeeded", inputs: { ticket: path }, context: { pr_url: "https://forge.example/pr/1" }, history: [], visits: {}, stats: { tokens: 0 }, createdAt: 1, updatedAt: 1, ...over }) as unknown as RunState;
    const open = await loadTickets(repo(CALC));
    assert.equal(deliveredTicket(run(), open), undefined, "ticket still open: the request is not merged yet");
    const done = await loadTickets(repo({ ...CALC, [path]: ticket("01", "Add and subtract", "None", "resolved") }));
    assert.equal(deliveredTicket(run(), done)?.number, "01");
    assert.equal(deliveredTicket(run({ context: {} }), done), undefined, "merged locally with m, not delivered");
    assert.equal(deliveredTicket(run({ status: "running" }), done), undefined);

    assert.match(list(done, { runs: [run()] }), /01 {2}Add and subtract +✓ delivered · resolved/);
    const line = rowsOf(done, { runs: [run()] }).find((r) => r.id === "calc/01");
    assert.match(listKeys(line, { onBoard: () => true, hasAutopilot: true, daemon: true }), /d done #r1/);
  });
});
