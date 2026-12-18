// The ticket autopilot: a pass over a feature's tickets on a collection branch, with real git
// and a fake agent that implements a ticket and resolves it, as implement-ticket does.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { type AutoPass, AutoPilot, chooseNextTicket, chosenTickets, describePlan, formatPass, meanTicketTime, passStats, plannedTickets, ticketTime } from "../src/board/auto.ts";
import { Backlog, type Ticket, loadTickets } from "../src/board/backlog.ts";
import { RunManager } from "../src/board/manager.ts";
import { BoardClient } from "../src/control/client.ts";
import { socketPath } from "../src/control/protocol.ts";
import { startControlServer, startTicket } from "../src/control/server.ts";
import type { Executors, RunState } from "../src/engine/types.ts";
import { commitAll, headCommit, tagHead } from "../src/exec/git.ts";
import { runShell } from "../src/exec/local.ts";
import { SHORT_TMP } from "./short-tmp.ts";

const root = realpathSync(mkdtempSync(join(SHORT_TMP, "agent-fab-auto-")));
const managers: RunManager[] = [];
after(async () => {
  for (const m of managers) await m.shutdown().catch(() => {});
  rmSync(root, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

const WORKFLOW = `digraph ImplementTicket {
  graph [goal="Implement the ticket {{ inputs.ticket }}"]
  start [shape=Mdiamond] exit [shape=Msquare]
  implement [prompt="{{ goal }}"]
  checks [script="sh .board/check.sh"]
  start -> implement -> checks
  checks -> exit [condition="outcome=succeeded"]
}`;

const ticket = (number: string, title: string, status: string, blockedBy = "None") =>
  `# ${number}: ${title}\n\n**Blocked by:** ${blockedBy}\n**Status:** ${status}\n\n- [ ] works\n`;

let n = 0;
/** A repo with an ImplementTicket workflow and these ticket files (path → text), all committed */
function makeRepo(tickets: Record<string, string>): string {
  const repo = join(root, `repo${++n}`);
  mkdirSync(join(repo, ".board", "workflows"), { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  git(repo, "config", "user.email", "t@t");
  git(repo, "config", "user.name", "t");
  writeFileSync(join(repo, ".board", "workflows", "implement-ticket.dot"), WORKFLOW);
  writeFileSync(join(repo, ".board", "check.sh"), "test ! -f broken.txt\n");
  for (const [path, text] of Object.entries(tickets)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  }
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "init");
  return repo;
}

interface Agent {
  /** Ticket paths that break the checks while this is true */
  failing: Set<string>;
  /** What each session reports as used */
  stats?: { tokens: number; cost: number };
  /** Called on each prompt; the agent waits for it */
  onPrompt?: () => unknown;
}

/** Fake agent: writes done-<NN>.txt and sets the ticket's Status to resolved, or breaks the checks */
function executors(agent: Agent): (run: RunState) => Executors {
  return () => ({
    async openSession(options) {
      return {
        async prompt(text: string) {
          await agent.onPrompt?.();
          if (agent.stats) options.onStats(agent.stats);
          const path = /(\.scratch\/\S+\.md)/.exec(text)?.[1];
          if (path && agent.failing.has(path)) {
            writeFileSync(join(options.cwd, "broken.txt"), "x\n");
          } else if (path) {
            const number = /\/(\d+)-[^/]*$/.exec(path)![1];
            writeFileSync(join(options.cwd, `done-${number}.txt`), `${number}\n`);
            const file = join(options.cwd, path);
            writeFileSync(file, readFileSync(file, "utf8").replace(/\*\*Status:\*\* .*/, "**Status:** resolved"));
          }
          return { text: "done", aborted: false };
        },
        async steer() {},
        async followUp() {},
        async abort() {},
        async close() {},
      };
    },
    runCommand: runShell,
    checkpoint: commitAll,
    head: headCommit,
    tag: tagHead,
  });
}

function pilotFor(repo: string, agent: Agent, now?: () => number): { manager: RunManager; pilot: AutoPilot } {
  const manager = new RunManager({ repo, executors: executors(agent) });
  managers.push(manager);
  const pilot = new AutoPilot(manager, now ? { now } : {});
  manager.subscribe(() => pilot.poke());
  return { manager, pilot };
}

async function settled(pilot: AutoPilot, pass: AutoPass, ms = 20_000): Promise<AutoPass> {
  const start = Date.now();
  while (pilot.get(pass.id)!.status === "running") {
    if (Date.now() - start > ms) throw new Error(`pass still running: ${JSON.stringify(pilot.get(pass.id))}`);
    await new Promise((r) => setTimeout(r, 25));
  }
  return pilot.get(pass.id)!;
}

const results = (pass: AutoPass) => pass.tickets.map((t) => `${t.number} ${t.result}${t.reason ? `: ${t.reason}` : ""}`);

describe("AutoPilot", () => {
  it("works through a feature's ready tickets on a collection branch and leaves main alone", async () => {
    const repo = makeRepo({
      ".scratch/feat/issues/01-a.md": ticket("01", "A", "ready-for-agent"),
      ".scratch/feat/issues/02-b.md": ticket("02", "B", "ready-for-human"),
      ".scratch/feat/issues/03-c.md": ticket("03", "C", "ready-for-agent", "02"),
      ".scratch/feat/issues/04-d.md": ticket("04", "D", "ready-for-agent", "01"),
      ".scratch/other/issues/01-z.md": ticket("01", "Z", "ready-for-agent"),
    });
    const { manager, pilot } = pilotFor(repo, { failing: new Set(), stats: { tokens: 1000, cost: 0.25 } });
    const main = git(repo, "rev-parse", "main");
    const pass = await settled(pilot, await pilot.start("feat"));

    assert.equal(pass.status, "finished");
    assert.equal(pass.reason, "no ready ticket left");
    assert.match(pass.branch, /^auto\/feat-\d{4}-\d\d-\d\d$/);
    assert.equal(pass.from, "main");
    assert.deepEqual(results(pass), [
      "01 merged",
      "02 skipped: Status ready-for-human, not ready-for-agent",
      "03 skipped: blocked by 02 (skipped)",
      "04 merged",
    ]);
    assert.equal(pass.tickets[3]!.commit, git(repo, "rev-parse", pass.branch));
    // each merged ticket keeps when its run started and ended, also after its run left the board
    for (const t of pass.tickets.filter((t) => t.result === "merged")) {
      assert.ok(t.startedAt !== undefined && t.endedAt !== undefined && t.endedAt >= t.startedAt, `${t.number} has its times`);
    }
    assert.match(formatPass(pass).join("\n"), /01 A: merged in \d+s/);
    // and what its run used; a pass saved before that gets it from the saved runs when it is loaded
    const used = pass.tickets.map((t) => t.stats);
    assert.ok(used[0]!.tokens >= 1000 && used[0]!.cost >= 0.25, "01 has what its run used");
    assert.deepEqual([used[1], used[2]], [undefined, undefined], "skipped tickets used nothing");
    assert.deepEqual(passStats(pass), { tokens: used[0]!.tokens + used[3]!.tokens, cost: used[0]!.cost + used[3]!.cost });
    const file = join(repo, ".board", "auto", `${pass.id}.json`);
    writeFileSync(file, JSON.stringify({ ...pass, tickets: pass.tickets.map(({ stats: _, workedMs: __, ...t }) => t) }));
    const reloaded = new AutoPilot(manager);
    reloaded.load();
    assert.deepEqual(reloaded.get(pass.id)!.tickets.map((t) => t.stats), used);
    assert.deepEqual((JSON.parse(readFileSync(file, "utf8")) as AutoPass).tickets.map((t) => t.stats), used, "and keeps it");
    // likewise how long it worked, which leaves out the time a run lay interrupted
    assert.ok(pass.tickets[0]!.workedMs! > 0);
    assert.deepEqual(reloaded.get(pass.id)!.tickets.map((t) => t.workedMs), pass.tickets.map((t) => t.workedMs));
    assert.equal(ticketTime({ ...pass.tickets[0]!, startedAt: 0, endedAt: 25_000_000, workedMs: 286_000 }), 286_000);
    // 04 started from the branch with 01 in it, and both came back as merges
    assert.equal(git(repo, "log", "--merges", "--format=%s", pass.branch).split("\n").length, 2);
    assert.equal(git(repo, "show", `${pass.branch}:done-01.txt`), "01");
    assert.equal(git(repo, "show", `${pass.branch}:done-04.txt`), "04");
    assert.match(git(repo, "show", `${pass.branch}:.scratch/feat/issues/01-a.md`), /Status:\*\* resolved/);
    assert.equal(git(repo, "rev-parse", "main"), main, "main does not move");
    assert.equal(git(repo, "rev-parse", "--abbrev-ref", "HEAD"), "main");
    assert.ok(!existsSync(join(repo, "done-01.txt")), "the checkout is untouched");
    assert.equal(git(repo, "status", "--porcelain"), "", "the pass's state in .board/auto stays out of git");
    const saved = JSON.parse(readFileSync(join(repo, ".board", "auto", `${pass.id}.json`), "utf8")) as AutoPass;
    assert.equal(saved.status, "finished");

    // no second pass while this one is not taken over: two collection branches made from main
    // would conflict where both change the same files; its tickets, still open in main, are held
    const notTakenOver = new RegExp(
      `Pass ${pass.id} \\(feat\\) is finished, not taken over yet: take it over \\(m or p in the autopilot overview, board_auto_merge or board_auto_deliver\\) or discard it \\(d, board_auto_discard\\) first$`,
    );
    await assert.rejects(pilot.start("feat"), notTakenOver);
    await assert.rejects(pilot.preview("feat"), notTakenOver, "the start dialog says so before a branch is made");
    const held = `merged in autopilot pass ${pass.id} on ${pass.branch}, not taken over yet`;
    assert.equal((await pilot.held()).get(pass.tickets[0]!.id), held, "a single run does not build it again either");

    // discarded, a new pass starts; on the same day it gets a branch of its own if the name is taken
    await pilot.discard(pass.id);
    git(repo, "branch", pass.branch, "main");
    const second = await settled(pilot, await pilot.start("feat"));
    assert.equal(second.branch, `${pass.branch}-2`);
    assert.deepEqual(results(second).slice(0, 2), ["01 merged", "02 skipped: Status ready-for-human, not ready-for-agent"]);
  });

  it("halts at the first failing run and goes on once it is discarded and the pass resumed", async () => {
    const repo = makeRepo({
      ".scratch/feat/issues/01-a.md": ticket("01", "A", "ready-for-agent"),
      ".scratch/feat/issues/02-b.md": ticket("02", "B", "ready-for-agent"),
      ".scratch/feat/issues/03-c.md": ticket("03", "C", "ready-for-agent"),
    });
    const agent: Agent = { failing: new Set([".scratch/feat/issues/02-b.md"]) };
    const { manager, pilot } = pilotFor(repo, agent);
    let pass = await settled(pilot, await pilot.start("feat"));
    assert.equal(pass.status, "halted");
    assert.match(pass.reason!, /^Run \w+ \(02: B\) failed: discard the run \(d on its line, or board_discard\), then resume the pass to run the ticket again$/);
    assert.deepEqual(results(pass), ["01 merged", /* the failed run stays the current one */ `02 failed: run ${pass.current} failed`]);
    assert.equal(manager.get(pass.current!)?.state.status, "failed", "the run stays on the board");
    await assert.rejects(pilot.start("feat"), new RegExp(`Pass ${pass.id} \\(feat\\) is halted, not taken over yet: .*, resume it \\(r, board_auto_resume\\) or discard it`));

    // resuming without doing anything halts again at the same run
    pass = await settled(pilot, await pilot.resume(pass.id));
    assert.equal(pass.status, "halted");

    agent.failing.clear();
    await manager.discard(pass.current!);
    pass = await settled(pilot, await pilot.resume(pass.id));
    assert.equal(pass.status, "finished");
    assert.deepEqual(results(pass), ["01 merged", "02 merged", "03 merged"]);
  });

  it("runs each ticket with the workflow it names, and passes over one that names none there is", async () => {
    const named = (text: string, workflow: string) => text.replace("\n\n- [ ]", `\n**Workflow:** ${workflow}\n\n- [ ]`);
    const repo = makeRepo({
      ".board/workflows/quick-ticket.dot": WORKFLOW.replace("ImplementTicket", "QuickTicket"),
      ".scratch/feat/issues/01-a.md": ticket("01", "A", "ready-for-agent"),
      ".scratch/feat/issues/02-b.md": named(ticket("02", "B", "ready-for-agent"), "quick-ticket"),
      ".scratch/feat/issues/03-c.md": named(ticket("03", "C", "ready-for-agent"), "slow-ticket"),
      ".scratch/feat/issues/04-d.md": ticket("04", "D", "ready-for-agent", "03"),
    });
    const { manager, pilot } = pilotFor(repo, { failing: new Set() });
    const ran: string[] = [];
    manager.subscribe(() => {
      for (const r of manager.list()) if (!ran.includes(`${r.title} ${r.workflowName}`)) ran.push(`${r.title} ${r.workflowName}`);
    });
    const plan = await pilot.preview("feat");
    assert.deepEqual(plan.order.map((t) => [t.number, t.workflow]), [["01", undefined], ["02", "quick-ticket"]]);
    assert.deepEqual(plan.skipped.map((s) => `${s.number} ${s.kind}`), ["03 elsewhere", "04 blocked"]);
    assert.deepEqual(plan.beyond, []);
    // with a limit the plan names the ready tickets it leaves out, and still the others
    const limited = await pilot.preview("feat", { maxTickets: 1 });
    assert.deepEqual([limited.order.map((t) => t.number), limited.beyond, limited.skipped.map((s) => s.number)], [["01"], ["02"], ["03", "04"]]);
    assert.match(describePlan(limited).join("\n"), /^Over the limit of 1, not run either: 02$/m);
    // in pi and opencode the plan is a text that may not scroll: not a line for every ticket that is not ready
    const many = Array.from({ length: 40 }, () => limited.skipped[0]!);
    const beyond = Array.from({ length: 12 }, (_, i) => String(i + 50));
    const text = describePlan({ ...limited, skipped: many, beyond });
    assert.ok(text.length < 20, `${text.length} lines`);
    assert.ok(text.includes("  and 30 more"));
    assert.ok(text.includes("Over the limit of 1, not run either: 50, 51, 52, 53, 54, 55, 56, 57, 58, 59 and 2 more"));
    assert.match(describePlan(plan).join("\n"), /^ {2}01 A\n {2}02 B · quick-ticket\nNot run:\n {2}03 C: no workflow slow-ticket; there are [^\n]*\n {2}04 D: blocked by 03 \(skipped\)$/m);
    const pass = await settled(pilot, await pilot.start("feat"));
    assert.deepEqual(pass.tickets.map((t) => `${t.number} ${t.result}`), ["01 merged", "02 merged", "03 skipped", "04 skipped"]);
    assert.deepEqual(ran, ["01: A ImplementTicket", "02: B QuickTicket"]);
  });

  it("halts at a run that ended without resolving its ticket, and goes on once it is merged by hand", async () => {
    const repo = makeRepo({
      // ends well, but leaves the ticket open, as versions-ticket does when its time is up
      ".board/workflows/part.dot": `digraph Part { graph [goal="{{ inputs.ticket }}"] start [shape=Mdiamond] exit [shape=Msquare]
        work [script="echo part > part.txt"] start -> work -> exit }`,
      ".scratch/feat/issues/01-a.md": `${ticket("01", "A", "ready-for-agent")}\nWorkflow: part\n`,
      ".scratch/feat/issues/02-b.md": ticket("02", "B", "ready-for-agent", "01"),
    });
    const { manager, pilot } = pilotFor(repo, { failing: new Set() });
    const pass = await settled(pilot, await pilot.start("feat"));
    assert.equal(pass.status, "halted");
    assert.match(pass.reason!, /^Run \w+ \(01: A\) ended, but its ticket is not resolved \(Status ready-for-agent\): merge it by hand .* or discard it .*, then resume the pass$/);
    assert.deepEqual(results(pass), ["01 failed: its ticket is not resolved (Status ready-for-agent)"]);
    assert.equal(manager.list().length, 1, "the run stays on the board");
    assert.throws(() => git(repo, "show", `${pass.branch}:part.txt`), "nothing is merged");

    await pilot.resume(pass.id);
    assert.equal((await settled(pilot, pass)).status, "halted", "still not resolved");

    await manager.merge(pass.current!);
    await pilot.resume(pass.id);
    const done = await settled(pilot, pass);
    assert.equal(done.status, "finished");
    assert.deepEqual(results(done), ["01 merged: merged by hand", "02 merged"]);
    assert.equal(git(repo, "show", `${pass.branch}:part.txt`), "part");
  });

  it("judges a run with versions by its last version, which is what it would merge", async () => {
    const repo = makeRepo({
      // the ticket is resolved after the last version: m would not bring that in
      ".board/workflows/late.dot": `digraph Late { graph [goal="{{ inputs.ticket }}"] start [shape=Mdiamond] exit [shape=Msquare]
        work [script="echo part > part.txt", version=true]
        resolve [script="sed -i.bak 's/ready-for-agent/resolved/' .scratch/feat/issues/01-a.md && rm .scratch/feat/issues/*.bak"] start -> work -> resolve -> exit }`,
      ".scratch/feat/issues/01-a.md": `${ticket("01", "A", "ready-for-agent")}\nWorkflow: late\n`,
    });
    const { manager, pilot } = pilotFor(repo, { failing: new Set() });
    const pass = await settled(pilot, await pilot.start("feat"));
    const run = manager.get(pass.current!)!.state;
    assert.match(readFileSync(join(run.worktree, ".scratch/feat/issues/01-a.md"), "utf8"), /resolved/);
    assert.equal(run.versions?.length, 1);
    assert.equal(pass.status, "halted");
    assert.match(pass.reason!, /its ticket is not resolved \(Status ready-for-agent\)/);
  });

  it("ends after maxTickets merged tickets, and once its time is up", async () => {
    const tickets = {
      ".scratch/feat/issues/01-a.md": ticket("01", "A", "ready-for-agent"),
      ".scratch/feat/issues/02-b.md": ticket("02", "B", "ready-for-agent"),
    };
    const limited = pilotFor(makeRepo(tickets), { failing: new Set() }).pilot;
    const one = await settled(limited, await limited.start("feat", { maxTickets: 1 }));
    assert.equal(one.status, "finished");
    assert.equal(one.reason, "1 ticket(s) merged, the limit");
    assert.deepEqual(results(one), ["01 merged"]);

    let clock = Date.parse("2026-12-14T20:00:00Z");
    const agent: Agent = { failing: new Set(), onPrompt: () => (clock += 2 * 3_600_000) };
    const timed = pilotFor(makeRepo(tickets), agent, () => clock).pilot;
    const late = await settled(timed, await timed.start("feat", { hours: 1 }));
    assert.equal(late.branch, "auto/feat-2026-12-14");
    assert.equal(late.status, "finished");
    assert.equal(late.reason, "its time is up");
    assert.deepEqual(results(late), ["01 merged"], "the running ticket finished, no other started");
  });

  it("runs only the chosen tickets, by number, and ends when they are merged", async () => {
    const tickets = {
      ".scratch/feat/issues/01-a.md": ticket("01", "A", "ready-for-agent"),
      ".scratch/feat/issues/02-b.md": ticket("02", "B", "ready-for-agent"),
      ".scratch/feat/issues/03-c.md": ticket("03", "C", "ready-for-agent", "02"),
      ".scratch/feat/issues/04-d.md": ticket("04", "D", "ready-for-agent"),
      ".scratch/feat/issues/05-e.md": ticket("05", "E", "needs-triage"),
    };
    const { pilot } = pilotFor(makeRepo(tickets), { failing: new Set() });
    await assert.rejects(pilot.preview("feat", { tickets: ["05"] }), /Ticket 05 \(E\) is needs-triage, not ready-for-agent/);
    await assert.rejects(pilot.preview("feat", { tickets: ["9"] }), /No ticket 9 in feat/);
    await assert.rejects(pilot.preview("feat", { tickets: [] }), /No tickets chosen/);

    const plan = await pilot.preview("feat", { tickets: ["4", "feat/03", "01"] });
    assert.equal(plan.maxTickets, 3, "the limit is the number of chosen tickets");
    assert.deepEqual(plan.only, ["feat/01", "feat/03", "feat/04"]);
    assert.deepEqual(plan.order.map((t) => t.number), ["01", "04"]);
    assert.deepEqual(plan.skipped.map((t) => `${t.number}: ${t.reason}`), ["03: blocked by 02 (02 not in this pass)"]);
    assert.match(describePlan(plan).join("\n"), /Autopilot over feat, only the 3 chosen ticket\(s\)/);

    const pass = await settled(pilot, await pilot.start("feat", { tickets: ["1", "4"] }));
    assert.deepEqual(pass.only, ["feat/01", "feat/04"]);
    assert.equal(pass.status, "finished");
    assert.equal(pass.reason, "all 2 chosen ticket(s) merged");
    assert.deepEqual(results(pass), ["01 merged", "04 merged"], "02 is ready but not chosen: not run, not skipped");
  });

  it("ends a pass over chosen tickets when none of them is left that can run", async () => {
    const tickets = {
      ".scratch/feat/issues/01-a.md": ticket("01", "A", "ready-for-agent"),
      ".scratch/feat/issues/02-b.md": ticket("02", "B", "ready-for-agent", "03"),
      ".scratch/feat/issues/03-c.md": ticket("03", "C", "ready-for-agent"),
    };
    const { pilot } = pilotFor(makeRepo(tickets), { failing: new Set() });
    const pass = await settled(pilot, await pilot.start("feat", { tickets: ["01", "02"], maxTickets: 5 }));
    assert.equal(pass.reason, "no chosen ticket left that can run");
    assert.deepEqual(results(pass), ["01 merged", "02 skipped: blocked by 03 (03 not in this pass)"]);
  });

  it("refuses a second pass and unknown features; stop cancels the run and resume continues it", async () => {
    const repo = makeRepo({ ".scratch/feat/issues/01-a.md": ticket("01", "A", "ready-for-agent") });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    // the agent works until the test lets it finish
    const { manager, pilot } = pilotFor(repo, { failing: new Set(), onPrompt: () => gate });
    await assert.rejects(pilot.start("nope"), /No feature "nope" in the backlog \(features: feat\)/);
    await assert.rejects(pilot.start("feat", { maxTickets: 0 }), /maxTickets must be a whole number of at least 1/);

    const pass = await pilot.start("feat");
    assert.equal(pass.status, "running");
    const run = manager.get(pass.current!)!.state;
    await assert.rejects(pilot.start("feat"), new RegExp(`Pass ${pass.id} \\(feat\\) is running; stop it first`));
    await assert.rejects(pilot.preview("feat"), /is running; stop it first/, "the plan would not start anyway");
    await pilot.stop(pass.id);
    release();
    for (const start = Date.now(); run.status === "running"; await new Promise((r) => setTimeout(r, 20))) {
      if (Date.now() - start > 10_000) throw new Error("run still running");
    }
    assert.equal(pilot.get(pass.id)!.status, "stopped");
    assert.equal(pilot.get(pass.id)!.reason, "stopped by you");
    assert.equal(run.status, "cancelled", "the run is cancelled and stays on the board");
    await assert.rejects(pilot.stop(pass.id), /is stopped, not running/);

    const resumed = await settled(pilot, await pilot.resume(pass.id));
    assert.equal(resumed.status, "finished");
    assert.deepEqual(results(resumed), ["01 merged"]);
  });

  it("starts no ticket by hand that the running pass takes in turn (board_start_ticket)", async () => {
    const repo = makeRepo({
      ".scratch/feat/issues/01-a.md": ticket("01", "A", "ready-for-agent"),
      ".scratch/feat/issues/02-b.md": ticket("02", "B", "ready-for-agent"),
    });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { manager, pilot } = pilotFor(repo, { failing: new Set(), onPrompt: () => gate });
    const pass = await pilot.start("feat");
    await assert.rejects(startTicket(manager, new Backlog(repo), "02", pilot), /Ticket 02 is planned in running autopilot pass .*, which runs it in turn: stop the pass/);
    await pilot.stop(pass.id);
    release();
    const run = manager.get(pass.current!)!.state;
    for (const start = Date.now(); run.status === "running"; await new Promise((r) => setTimeout(r, 20))) {
      if (Date.now() - start > 10_000) throw new Error("run still running");
    }
  });

  it("lets a new pass discard an open one that merged nothing, once its run is off the board", async () => {
    const repo = makeRepo({
      ".scratch/feat/issues/01-a.md": ticket("01", "A", "ready-for-agent"),
      ".scratch/feat/issues/02-b.md": ticket("02", "B", "ready-for-agent"),
    });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { manager, pilot } = pilotFor(repo, { failing: new Set(), onPrompt: () => gate });
    // stopped while its first ticket runs, to start again with another limit
    const empty = await pilot.start("feat", { maxTickets: 1 });
    const run = manager.get(empty.current!)!.state;
    await pilot.stop(empty.id);
    release();
    for (const start = Date.now(); run.status === "running"; await new Promise((r) => setTimeout(r, 20))) {
      if (Date.now() - start > 10_000) throw new Error("run still running");
    }
    await assert.rejects(
      pilot.start("feat"),
      new RegExp(
        `Pass ${empty.id} \\(feat\\) merged no ticket, but its run ${run.id} \\(01: A\\) is still on the board \\(cancelled\\): resume the pass \\(r, board_auto_resume\\) or discard the run`,
      ),
      "the cancelled run may hold work: it is not dropped on the side",
    );

    await manager.discard(run.id);
    const plan = await pilot.preview("feat", { maxTickets: 2 });
    assert.deepEqual(plan.replaces, { id: empty.id, branch: empty.branch });
    assert.ok(describePlan(plan).includes(`Pass ${empty.id} merged no ticket: it is discarded first (its branch ${empty.branch} is deleted).`));
    assert.equal(pilot.get(empty.id)!.closed, undefined, "the preview changes nothing");

    const pass = await settled(pilot, await pilot.start("feat", { maxTickets: 2 }));
    assert.equal(pilot.get(empty.id)!.closed, "discarded");
    assert.equal(pass.branch, empty.branch, "the discarded pass's branch name is free again");
    assert.equal(pass.status, "finished");
    assert.deepEqual(results(pass), ["01 merged", "02 merged"]);
    // one that merged a ticket still stands in the way
    await assert.rejects(pilot.preview("feat"), new RegExp(`Pass ${pass.id} \\(feat\\) is finished, not taken over yet`));
  });

  it("previews the plan, and takes a pass over only once it stopped and its run is off the board", async () => {
    const repo = makeRepo({
      ".scratch/feat/issues/01-a.md": ticket("01", "A", "ready-for-agent"),
      ".scratch/feat/issues/02-b.md": ticket("02", "B", "ready-for-agent", "01"),
      ".scratch/feat/issues/03-c.md": ticket("03", "C", "ready-for-agent", "02"),
    });
    const agent: Agent = { failing: new Set([".scratch/feat/issues/02-b.md"]) };
    const { manager, pilot } = pilotFor(repo, agent);
    const preview = await pilot.preview("feat", { maxTickets: 2 });
    assert.deepEqual(
      { from: preview.from, order: preview.order.map((t) => t.number), skipped: preview.skipped.map((t) => `${t.number}: ${t.reason}`) },
      { from: "main", order: ["01", "02"], skipped: [] },
      "planned as if each merges, up to the limit",
    );

    let pass = await settled(pilot, await pilot.start("feat"));
    assert.equal(pass.status, "halted");
    await assert.rejects(pilot.merge(pass.id), new RegExp(`Run ${pass.current} \\(02: B\\) of pass ${pass.id} is still on the board \\(failed\\): discard the run first \\(d on its line, or board_discard\\)`));
    await manager.discard(pass.current!);
    // a look at the branch in a worktree of its own: git could not delete it after the merge
    const look = join(root, `look${n}`);
    git(repo, "worktree", "add", "-q", look, pass.branch);
    const before = git(repo, "rev-parse", "main");
    await assert.rejects(pilot.merge(pass.id), new RegExp(`${pass.branch} is checked out in .*look${n}: check out another branch there first; nothing was changed`));
    await assert.rejects(pilot.discard(pass.id), /is checked out in .*: check out another branch there first/);
    assert.equal(git(repo, "rev-parse", "main"), before);
    git(repo, "worktree", "remove", look);
    // main moved meanwhile and is no longer checked out: the merge goes without the checkout
    writeFileSync(join(repo, "other.txt"), "x\n");
    git(repo, "add", "other.txt");
    git(repo, "commit", "-qm", "other");
    git(repo, "checkout", "-q", "-b", "elsewhere");
    pass = await pilot.merge(pass.id);
    assert.equal(pass.closed, "merged");
    assert.equal(git(repo, "show", "main:done-01.txt"), "01");
    assert.equal(git(repo, "show", "main:other.txt"), "x");
    assert.equal(git(repo, "rev-parse", "--abbrev-ref", "HEAD"), "elsewhere");
    await assert.rejects(pilot.resume(pass.id), /was merged: start a new one/);
    await assert.rejects(pilot.discard(pass.id), /was merged already/);

    // a pass that merged nothing can only be discarded
    git(repo, "checkout", "-q", "main");
    agent.failing.add(".scratch/feat/issues/02-b.md");
    const none = await settled(pilot, await pilot.start("feat"));
    assert.equal(none.status, "halted");
    await manager.discard(none.current!);
    await assert.rejects(pilot.merge(none.id), /merged no ticket into auto\/feat-[\d-]+: nothing to take over; discard it instead/);
    assert.equal((await pilot.discard(none.id)).closed, "discarded");
  });

  it("starts no run when the pass is stopped while it reads the backlog", async () => {
    const repo = makeRepo({ ".scratch/feat/issues/01-a.md": ticket("01", "A", "ready-for-agent") });
    const manager = new RunManager({ repo, executors: executors({ failing: new Set() }) });
    managers.push(manager);
    let reads = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const pilot = new AutoPilot(manager, {
      // the first read (in start) answers at once, the one of the step waits for the test
      tickets: async () => {
        const all = await loadTickets(repo);
        if (++reads > 1) await gate;
        return all;
      },
    });
    const starting = pilot.start("feat");
    for (const start = Date.now(); !pilot.active; await new Promise((r) => setTimeout(r, 10))) {
      if (Date.now() - start > 10_000) throw new Error("no pass");
    }
    await pilot.stop(pilot.active.id);
    release();
    const pass = await starting;
    assert.equal(pass.status, "stopped");
    assert.equal(pass.current, undefined);
    assert.deepEqual(manager.list(), [], "no run was started");
  });

  it("marks a pass that ran when the daemon stopped as interrupted", async () => {
    const repo = makeRepo({ ".scratch/feat/issues/01-a.md": ticket("01", "A", "ready-for-agent") });
    mkdirSync(join(repo, ".board", "auto"), { recursive: true });
    const saved: AutoPass = {
      id: "abc123",
      feature: "feat",
      branch: "auto/feat-2026-12-14",
      from: "main",
      maxTickets: 10,
      deadline: Date.now() + 3_600_000,
      startedAt: Date.now(),
      status: "running",
      tickets: [],
    };
    writeFileSync(join(repo, ".board", "auto", "abc123.json"), JSON.stringify(saved));
    writeFileSync(join(repo, ".board", "auto", "broken.json"), "{");
    const { pilot } = pilotFor(repo, { failing: new Set() });
    pilot.load();
    assert.deepEqual(
      pilot.list().map((p) => [p.id, p.status, p.reason]),
      [["abc123", "interrupted", "the daemon stopped while the pass ran"]],
    );
    assert.equal(pilot.active, undefined);
    await assert.rejects(pilot.resume("abc123"), /The branch auto\/feat-2026-12-14 no longer exists/);
    git(repo, "branch", "auto/feat-2026-12-14");
    const resumed = await settled(pilot, await pilot.resume("abc123"));
    assert.equal(resumed.status, "finished");
    assert.deepEqual(results(resumed), ["01 merged"]);
    pilot.shutdown();
    await assert.rejects(pilot.start("feat"), /The board is stopping/);
  });
});

describe("chooseNextTicket", () => {
  const t = (number: string, extra: Partial<Ticket> = {}): Ticket =>
    ({
      id: `f/${number}`,
      feature: "f",
      number,
      title: number,
      status: "ready-for-agent",
      blockedBy: [],
      openBlockers: [],
      state: "ready",
      path: `.scratch/f/issues/${number}-x.md`,
      uncommitted: false,
      ...extra,
    }) as Ticket;

  it("takes the first ready ticket by number and says why it passed the others", () => {
    const tickets = [
      t("10"),
      t("02", { uncommitted: true }),
      t("01", { status: "resolved" }),
      t("03", { openBlockers: ["02"], state: "blocked" }),
      t("04", { openBlockers: ["01x"], state: "blocked" }),
    ];
    const { next, skipped } = chooseNextTicket(tickets, "f", new Set(), []);
    assert.equal(next?.number, "10");
    assert.deepEqual(
      skipped.map((s) => `${s.ticket.number}: ${s.reason}`),
      ["02: not committed: runs see only committed files", "03: blocked by 02 (skipped)", "04: blocked by 01x"],
    );
  });

  it("with chosen tickets, considers only those, and names a blocker that is not chosen", () => {
    const tickets = [t("01"), t("02"), t("03", { openBlockers: ["01"], state: "blocked" }), t("04", { openBlockers: ["02"], state: "blocked" })];
    const only = new Set(["f/02", "f/03", "f/04"]);
    assert.equal(chooseNextTicket(tickets, "f", new Set(), [], new Map(), only).next?.number, "02", "01 is ready but not chosen");
    const { next, skipped } = chooseNextTicket(tickets, "f", new Set(["f/02"]), [], new Map(), only);
    assert.equal(next?.number, "04");
    assert.deepEqual(
      skipped.map((s) => `${s.ticket.number}: ${s.reason}`),
      ["03: blocked by 01 (01 not in this pass)"],
    );
    assert.deepEqual(chosenTickets(tickets, "f", ["4", "f/02", "02"]), ["f/02", "f/04"], "by number or id, each once, in order");
    assert.throws(() => chosenTickets([t("05", { status: "resolved" })], "f", ["05"]), /is resolved already/);
    assert.throws(() => chosenTickets([t("06", { uncommitted: true })], "f", ["06"]), /not committed/);
  });

  it("tells how long a ticket took and the mean of the merged ones, for those it knows the times of", () => {
    const tickets = [
      { id: "f/01", number: "01", title: "A", path: "", result: "merged", startedAt: 0, endedAt: 60_000 },
      { id: "f/02", number: "02", title: "B", path: "", result: "merged", startedAt: 60_000, endedAt: 240_000 },
      { id: "f/03", number: "03", title: "C", path: "", result: "merged" },
      { id: "f/04", number: "04", title: "D", path: "", result: "running", startedAt: 240_000 },
    ] as AutoPass["tickets"];
    assert.deepEqual(tickets.map(ticketTime), [60_000, 180_000, undefined, undefined]);
    assert.equal(meanTicketTime({ tickets } as AutoPass), 120_000, "03 from an older pass has no times, 04 runs");
    assert.equal(meanTicketTime({ tickets: [tickets[2]!] } as AutoPass), undefined);
  });

  it("names the tickets a running pass will still take, as far as its limit goes, so they are not started by hand", () => {
    const tickets = [t("01"), t("02"), t("03"), t("04")];
    const running = { id: "p1", feature: "f", status: "running", maxTickets: 3, current: "r1", tickets: [{ id: "f/01", result: "running" }] } as unknown as AutoPass;
    const planned = plannedTickets([running], tickets, []);
    assert.deepEqual([...planned.keys()], ["f/02", "f/03"], "01 runs; 3 in all");
    assert.match(planned.get("f/02")!, /planned in running autopilot pass p1, which runs it in turn: stop the pass \(x on f, board_auto_stop\)/);
    assert.equal(plannedTickets([{ ...running, status: "stopped" }], tickets, []).size, 0, "a stopped pass takes nothing");
    assert.deepEqual([...plannedTickets([{ ...running, only: ["f/01", "f/04"] }], tickets, []).keys()], ["f/04"]);
  });

  it("counts tickets merged in the pass as done and leaves tickets with a run of their own", () => {
    const tickets = [t("01"), t("02", { openBlockers: ["01"], state: "blocked" })];
    const run = { id: "r1", status: "failed", merged: false, inputs: { ticket: ".scratch/f/issues/01-x.md" }, createdAt: 1 } as unknown as RunState;
    assert.deepEqual(
      chooseNextTicket(tickets, "f", new Set(), [run]).skipped.map((s) => s.reason),
      ["has run r1 (failed) of its own", "blocked by 01 (skipped)"],
    );
    assert.equal(chooseNextTicket(tickets, "f", new Set(["f/01"]), []).next?.number, "02");
  });
});

describe("auto_ requests on the socket", () => {
  it("lists, starts and refuses passes; a board without autopilot refuses them", async () => {
    const repo = makeRepo({ ".scratch/feat/issues/01-a.md": ticket("01", "A", "ready-for-agent") });
    const { manager, pilot } = pilotFor(repo, { failing: new Set() });
    const sockets = join(root, "sockets");
    const server = await startControlServer(manager, { path: socketPath(repo, sockets), auto: pilot });
    const client = await BoardClient.connect(server.path);
    try {
      assert.deepEqual(await client.request("auto_list"), []);
      await assert.rejects(client.request("auto_start", {}), /auto_start needs params\.feature/);
      await assert.rejects(client.request("auto_start", { feature: "feat", hours: "8" }), /auto_start: hours must be a number/);
      await assert.rejects(client.request("auto_preview", { feature: "feat", tickets: "01" }), /auto_preview: tickets must be a list/);
      assert.deepEqual((await client.autoPreview("feat", { tickets: ["1"] })).only, ["feat/01"]);
      // a daemon before 0.12 ignores tickets and would run every ready one: the preview, which comes before each start, refuses
      const old = Object.assign(Object.create(BoardClient.prototype), {
        autoRequest: async () => ({ feature: "feat", from: "main", maxTickets: 10, hours: 8, order: [], skipped: [] }),
      }) as BoardClient;
      await assert.rejects(old.autoPreview("feat", { tickets: ["1"] }), /too old to run only chosen tickets: restart it/);
      assert.equal((await old.autoPreview("feat")).maxTickets, 10);
      await assert.rejects(client.request("auto_stop", {}), /auto_stop needs params\.pass/);
      const pass = await client.request<AutoPass>("auto_start", { feature: "feat", maxTickets: 1 });
      assert.equal(pass.feature, "feat");
      assert.equal(pass.maxTickets, 1);
      const done = await settled(pilot, pass);
      assert.equal(done.status, "finished");
      const listed = await client.request<AutoPass[]>("auto_list");
      assert.deepEqual(listed.map((p) => [p.id, p.status]), [[pass.id, "finished"]]);
      await assert.rejects(client.request("auto_resume", { pass: pass.id }), /is finished: start a new one/);
    } finally {
      client.close();
      await server.close();
    }

    const plain = await startControlServer(manager, { path: socketPath(join(repo, "x"), sockets) });
    const other = await BoardClient.connect(plain.path);
    try {
      await assert.rejects(other.request("auto_start", { feature: "feat" }), /This board has no autopilot/);
      assert.deepEqual(await other.request("auto_list"), []);
    } finally {
      other.close();
      await plain.close();
    }
  });
});
