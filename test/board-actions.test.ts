// board_merge, board_discard and board_cancel of the pi extension, through the agent-fab command (the
// opencode plugin calls the same functions): they act through the repo's daemon after the user confirms,
// and refuse what the board's keys refuse; so do board_update, board_resume, board_return, board_steer
// and board_deliver. board_diff, board_log and board_status only read.
// A real daemon on a git repo, fake pi.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import extension from "../extension/agent-fab.ts";
import { RunManager } from "../src/board/manager.ts";
import { baseNote, duration, formatRun } from "../src/control/board-tools.ts";
import { type RunSummary, socketPath } from "../src/control/protocol.ts";
import { startControlServer } from "../src/control/server.ts";
import { toolCall } from "../src/control/tool-call.ts";
import { type Daemon, startDaemon } from "../src/daemon.ts";
import type { Executors, RunState } from "../src/engine/types.ts";
import { commitAll } from "../src/exec/git.ts";
import { runShell } from "../src/exec/local.ts";
import { SHORT_TMP } from "./short-tmp.ts";

interface Ctx {
  hasUI: boolean;
  cwd?: string;
  ui: { confirm(title: string, message: string): Promise<boolean> };
}
interface Tool {
  execute(id: string, params: Record<string, unknown>, signal: undefined, onUpdate: undefined, ctx: Ctx): Promise<{ content: { type: string; text: string }[] }>;
}

const MINI_WORKFLOW = `digraph Mini {
  graph [goal="{{ inputs.task }}"]
  start [shape=Mdiamond]
  exit [shape=Msquare]
  implement [prompt="Build {{ goal }}"]
  start -> implement -> exit
}`;

const PR_URL = "https://github.com/o/r/pull/7";

/** Delivery: "opens" a pull request without a forge */
const DELIVER_WORKFLOW = `digraph Deliver {
  start [shape=Mdiamond]
  exit [shape=Msquare]
  pr [script="echo '{\\"outcome\\":\\"succeeded\\",\\"context_updates\\":{\\"pr_url\\":\\"${PR_URL}\\"}}'", output_schema="routing"]
  start -> pr
  pr -> exit [condition="outcome=succeeded"]
}`;

/** Update: merge in the base, nothing to resolve in these tests */
const UPDATE_WORKFLOW = `digraph Update {
  graph [goal="Up to date with {{ inputs.base }}"]
  start [shape=Mdiamond]
  exit [shape=Msquare]
  merge_base [script="git merge --no-edit \\"$AGENT_FAB_BASE_BRANCH\\""]
  start -> merge_base
  merge_base -> exit [condition="outcome=succeeded"]
}`;

const root = realpathSync(mkdtempSync(join(SHORT_TMP, "agent-fab-board-actions-")));
const sockets = join(root, "sockets");
const repo = join(root, "app");
const workflow = join(repo, ".board", "workflows", "mini.dot");
const tools: Record<string, Tool> = {};
const saved = { socketDir: process.env.AGENT_FAB_SOCKET_DIR, autostart: process.env.AGENT_FAB_AUTOSTART };
const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
let manager: RunManager;
let daemon: Daemon;

/** Releases the runs titled "held …", whose pi works until then */
const held = new Map<string, () => void>();

/** Fake pi: writes <title>.txt into the worktree (checkpoints commit it); "held …" runs wait for release */
const executors = (run: RunState): Executors => ({
  async openSession(options) {
    let abort = () => {};
    return {
      model: "prov/board",
      async prompt() {
        writeFileSync(join(options.cwd, `${run.title}.txt`), `${run.title}\n`);
        if (!run.title.startsWith("held")) return { text: "done", aborted: false };
        return new Promise((resolve) => {
          held.set(run.title, () => resolve({ text: "done", aborted: false }));
          abort = () => resolve({ text: "", aborted: true });
        });
      },
      async steer() {},
      async followUp() {},
      async abort() {
        abort();
      },
      async close() {},
    };
  },
  runCommand: runShell,
  checkpoint: commitAll,
});

async function waitFor(check: () => boolean, ms = 15_000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error("Timeout");
    await new Promise((r) => setTimeout(r, 10));
  }
}

const status = (id: string) => manager.get(id)?.state.status;

/** Start a run and wait until it succeeded (or, for "held …" runs, until its pi works) */
async function startRun(title: string): Promise<RunState> {
  const s = await manager.createRun(workflow, title, { task: title });
  if (title.startsWith("held")) await waitFor(() => held.has(title));
  else {
    await waitFor(() => ["succeeded", "failed", "cancelled"].includes(status(s.id) ?? ""));
    assert.equal(status(s.id), "succeeded", manager.get(s.id)?.state.error ?? "");
  }
  return s;
}

const confirming = (answer: boolean, asked: string[] = []): Ctx => ({
  hasUI: true,
  cwd: root,
  ui: {
    async confirm(title, message) {
      asked.push(`${title}\n${message}`);
      return answer;
    },
  },
});
const call = async (tool: string, params: Record<string, unknown>, ctx: Ctx = confirming(true)) =>
  (await tools[tool]!.execute("t", params, undefined, undefined, ctx)).content[0]!.text;
const closedAs = (id: string) => (JSON.parse(readFileSync(join(repo, ".board", "runs", `${id}.json`), "utf8")) as RunState).closed;

before(async () => {
  process.env.AGENT_FAB_SOCKET_DIR = sockets;
  process.env.AGENT_FAB_AUTOSTART = "0";
  extension({ on() {}, registerCommand() {}, registerTool: (t: Tool & { name: string }) => (tools[t.name] = t) } as never);
  mkdirSync(join(repo, ".board", "workflows", "lib"), { recursive: true });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  writeFileSync(join(repo, "README.md"), "# app\n");
  writeFileSync(workflow, MINI_WORKFLOW);
  writeFileSync(join(repo, ".board", "workflows", "lib", "deliver-pr.dot"), DELIVER_WORKFLOW);
  writeFileSync(join(repo, ".board", "workflows", "lib", "update.dot"), UPDATE_WORKFLOW);
  git("add", "-A");
  git("commit", "-q", "-m", "init");
  manager = new RunManager({ repo, executors });
  daemon = await startDaemon({ repo, manager, socket: socketPath(repo, sockets), idleMs: 0, log: () => {} });
});

after(async () => {
  for (const release of held.values()) release();
  await daemon.stop("test end");
  if (saved.socketDir === undefined) delete process.env.AGENT_FAB_SOCKET_DIR;
  else process.env.AGENT_FAB_SOCKET_DIR = saved.socketDir;
  if (saved.autostart === undefined) delete process.env.AGENT_FAB_AUTOSTART;
  else process.env.AGENT_FAB_AUTOSTART = saved.autostart;
  rmSync(root, { recursive: true, force: true });
});

describe("board_merge", () => {
  it("shows what it merges, merges after the user confirms, and sends a run whose base moved to the update", { timeout: 30_000 }, async () => {
    const alpha = await startRun("alpha");
    const beta = await startRun("beta");

    // declined: nothing happens; the question names the branch, the base, the worktree and the diff
    const asked: string[] = [];
    assert.match(await call("board_merge", { run: `#${alpha.id}` }, confirming(false, asked)), /declined to merge/);
    assert.equal(asked.length, 1);
    assert.match(asked[0]!, /^Merge run\?\napp: #\w+ alpha/);
    assert.match(asked[0]!, new RegExp(`Merge ${alpha.branch} into main with --no-ff \\(1 file\\(s\\), \\+1 −0\\)`));
    assert.match(asked[0]!, /Uncommitted changes in the worktree are committed first/);
    assert.ok(asked[0]!.includes(alpha.worktree), "names the worktree");
    assert.ok(existsSync(alpha.worktree));

    const out = await call("board_merge", { run: alpha.id });
    assert.match(out, new RegExp(`Merged ${alpha.branch} of #${alpha.id} \\(alpha\\) into main on app`));
    assert.equal(readFileSync(join(repo, "alpha.txt"), "utf8"), "alpha\n");
    assert.ok(!existsSync(alpha.worktree), "the worktree is removed");
    assert.equal(git("branch", "--list", alpha.branch).trim(), "", "the branch is deleted");
    assert.equal(closedAs(alpha.id), "merged");

    // beta started before alpha landed: not merged, and nothing asked
    const notAsked: string[] = [];
    const stale = await call("board_merge", { run: beta.id }, confirming(true, notAsked));
    assert.match(stale, /is not merged: main has \d+ new commit\(s\) since it started\. .*update it first \(board_update, or u on the board/);
    assert.deepEqual(notAsked, []);
    assert.ok(existsSync(beta.worktree));
    // board_status shows it from now on
    assert.match(await call("board_status", {}), new RegExp(`#${beta.id} .*\\n(.*\\n)*?     ⚠ main moved \\(\\+\\d+\\): update it \\(board_update, u on the board\\) before merging`));

    // board_update brings it up to date after the user confirms; then it merges
    const updateAsked: string[] = [];
    assert.match(await call("board_update", { run: beta.id }, confirming(false, updateAsked)), /declined to update/);
    assert.match(updateAsked[0]!, new RegExp(`^Update run\\?\\napp: #${beta.id} beta\\nmain has \\d+ new commit\\(s\\) since this run started\\.\\nMerge main into ${beta.branch}, then run checks and review again\\. The run goes back to Verify`));
    assert.match(await call("board_update", { run: beta.id }), new RegExp(`Updating #${beta.id} \\(beta\\) with main on app`));
    await waitFor(() => status(beta.id) === "succeeded" && manager.get(beta.id)!.state.history.some((h) => h.nodeId === "update/merge_base" && h.status === "succeeded"));
    assert.match(await call("board_merge", { run: beta.id }), /Merged .* into main/);
    assert.equal(readFileSync(join(repo, "beta.txt"), "utf8"), "beta\n");
  });

  it("refuses what m refuses, unknown runs, and without a UI", { timeout: 30_000 }, async () => {
    const run = await startRun("held merge");
    await assert.rejects(call("board_merge", { run: run.id }), /cannot be merged: The run is still active/);
    await assert.rejects(call("board_merge", { run: "nope42" }), /No run #nope42 on the running boards/);
    held.get("held merge")!();
    await waitFor(() => status(run.id) === "succeeded");
    await assert.rejects(call("board_merge", { run: run.id }, { hasUI: false, cwd: root, ui: { confirm: async () => true } }), /needs the user's confirmation/);
    await call("board_discard", { run: run.id });
  });
});

describe("board_discard", () => {
  it("deletes worktree and branch after the user confirms, as discarded or delivered", { timeout: 30_000 }, async () => {
    const gamma = await startRun("gamma");
    const delta = await startRun("delta");

    const asked: string[] = [];
    assert.match(await call("board_discard", { run: gamma.id }, confirming(false, asked)), /declined to discard/);
    assert.match(asked[0]!, /^Discard run\?\napp: #\w+ gamma \(succeeded\)\nDelete the worktree .* and the branch .* with their changes \(1 file\(s\), \+1 −0\)\? Nothing is merged\. This cannot be undone\./);
    assert.ok(existsSync(gamma.worktree));

    assert.match(await call("board_discard", { run: gamma.id }), new RegExp(`Discarded #${gamma.id} \\(gamma\\) on app`));
    assert.ok(!existsSync(gamma.worktree));
    assert.equal(git("branch", "--list", gamma.branch).trim(), "");
    assert.ok(!existsSync(join(repo, "gamma.txt")), "nothing is merged");
    assert.equal(closedAs(gamma.id), "discarded");

    // only a run delivered as a request finishes as delivered
    await assert.rejects(call("board_discard", { run: delta.id, as: "delivered" }), /was not delivered as a pull\/merge request: discard it instead/);
    await assert.rejects(call("board_discard", { run: delta.id, as: "deleted" }), /as is "discarded" or "delivered", not "deleted"/);
    await manager.deliver(delta.id);
    await waitFor(() => status(delta.id) === "succeeded" && manager.get(delta.id)?.state.context.pr_url === PR_URL);

    // discarding it names the request, finishing it as delivered too
    const discardAsked: string[] = [];
    await call("board_discard", { run: delta.id }, confirming(false, discardAsked));
    assert.match(discardAsked[0]!, new RegExp(`This cannot be undone\\.\\nIt was delivered as ${PR_URL}: if that request was merged, finish the run as delivered instead\\.$`));
    const deliveredAsked: string[] = [];
    const out = await call("board_discard", { run: delta.id, as: "delivered" }, confirming(true, deliveredAsked));
    assert.match(deliveredAsked[0]!, new RegExp(`^Finish delivered run\\?\\n.*\\nIts pull/merge request ${PR_URL} was merged\\. Remove the worktree .* and the local branch .*\\? The request and the pushed branch stay`));
    assert.match(out, new RegExp(`Finished #${delta.id} \\(delta\\)`));
    assert.ok(!existsSync(delta.worktree));
    assert.equal(closedAs(delta.id), "delivered");
  });

  it("refuses an active run", { timeout: 30_000 }, async () => {
    const run = await startRun("held discard");
    await assert.rejects(call("board_discard", { run: run.id }), /still active \(running\): cancel it first \(board_cancel\)/);
    assert.ok(existsSync(run.worktree));
    held.get("held discard")!();
    await waitFor(() => status(run.id) === "succeeded");
    await call("board_discard", { run: run.id });
  });
});

describe("board_cancel", () => {
  it("cancels an active run after the user confirms and keeps its worktree", { timeout: 30_000 }, async () => {
    const run = await startRun("held cancel");
    const asked: string[] = [];
    assert.match(await call("board_cancel", { run: run.id }, confirming(false, asked)), /declined to cancel/);
    assert.match(asked[0]!, /^Cancel run\?\napp: #\w+ held cancel \(running at implement\)\nStop its agent now\. The worktree and its changes are kept/);
    assert.equal(status(run.id), "running");

    assert.match(await call("board_cancel", { run: run.id }), new RegExp(`Cancelled #${run.id} \\(held cancel\\) on app; its worktree is kept`));
    await waitFor(() => status(run.id) === "cancelled");
    assert.ok(existsSync(run.worktree), "the worktree is kept");

    await assert.rejects(call("board_cancel", { run: run.id }), /is not active \(cancelled\)/);
    await call("board_discard", { run: run.id });
  });

  it("does not ask twice when the run only moved to another stage while the person read", { timeout: 30_000 }, async () => {
    const run = await startRun("held moving");
    const tool = async (agreed?: object) => JSON.parse((await toolCall(["board_cancel"], JSON.stringify({ params: { run: run.id }, canAsk: true, agreed }))).output);
    const { question } = await tool();
    const before = { ...question, message: question.message.replace("at implement", "at plan") };
    assert.notEqual(before.message, question.message);
    assert.match((await tool(before)).result, /^Cancelled/);
    await waitFor(() => status(run.id) === "cancelled");
    await call("board_discard", { run: run.id });
  });
});

describe("board_diff, board_log and board_status", () => {
  it("show a run's changes, stages and last output, and what stands in the way of merging it", { timeout: 30_000 }, async () => {
    const run = await startRun("epsilon");
    // the board counts the diff after the run finished
    await waitFor(() => manager.get(run.id)?.state.diff?.files === 1);

    assert.equal(await call("board_diff", { run: run.id, stat: true }), `agent-fab app · #${run.id} epsilon against main: 1 file(s), +1 −0`);
    const diff = await call("board_diff", { run: run.id });
    assert.match(diff, new RegExp(`^agent-fab app · #${run.id} epsilon against main \\(1 file\\(s\\), \\+1 −0\\)\\n\\n`));
    assert.match(diff, /epsilon\.txt/);
    assert.match(diff, /^\+epsilon$/m);

    const log = await call("board_log", { run: run.id });
    assert.match(log, new RegExp(`^agent-fab app\\n  #${run.id} \\[Merge\\] epsilon — Mini › exit \\(succeeded\\)`));
    assert.match(log, /     goal: epsilon\n     workflow: .*mini\.dot\n     time: \d+s active, finished \d{4}-\d\d-\d\d \d\d:\d\d UTC · cost \$0\.00, 0 tokens/);
    assert.match(log, new RegExp(`     branch: ${run.branch} \\(from main\\) in ${run.worktree}`));
    assert.match(log, /Stages \(3\):\n  ✓ start — start, visit 1, \d+s.*\n  ✓ implement — agent, visit 1, \d+s.*prov\/board.*\n  ✓ exit — exit/);
    assert.match(log, /     model: prov\/board/);
    assert.match(log, /Last agent response \(implement\):\ndone/);
    assert.match(await call("board_log", { run: run.id, stages: 1 }), /Stages \(the last 1 of 3\):\n  ✓ exit/);

    // one run in board_status: branch, diff, base once checked, and where to look further
    await manager.needsUpdate(run.id);
    const one = await call("board_status", { run: run.id });
    assert.match(one, /     model: prov\/board/);
    assert.match(one, new RegExp(`     branch: ${run.branch} \\(from main\\) in ${run.worktree}`));
    assert.match(one, /     diff: 1 file\(s\), \+1 −0\n     up to date with main\n     board_log shows its stages and last output, board_diff its changes/);

    // a large diff is cut; uncommitted changes to the run's files count too.
    // After board_status: the board may still count the diff of the finished run
    writeFileSync(join(run.worktree, "epsilon.txt"), "x".repeat(100).concat("\n").repeat(400));
    const big = await call("board_diff", { run: run.id });
    assert.match(big, /\(cut: the first 20000 of \d+ characters; stat=true gives the size only, or look at the worktree /);
    assert.ok(big.length < 20_500);

    // a worktree removed by hand: board_status says so, board_diff has nothing to show
    rmSync(run.worktree, { recursive: true, force: true });
    assert.match(await call("board_status", { run: run.id }), new RegExp(`⚠ the worktree ${run.worktree} is gone: discard the run \\(board_discard\\)`));
    assert.match(await call("board_diff", { run: run.id }), /\(worktree no longer exists\)/);
    await call("board_discard", { run: run.id });
  });

  it("names why a finished run cannot be merged", { timeout: 30_000 }, async () => {
    const run = await startRun("held blocked");
    await call("board_cancel", { run: run.id });
    await waitFor(() => status(run.id) === "cancelled");
    assert.match(
      await call("board_status", {}),
      new RegExp(`#${run.id} \\[Merge\\] held blocked .*\\(cancelled\\)\\n(.*\\n)*?     cannot merge: Only successfully finished runs or runs with a published version can be merged`),
    );
    await assert.rejects(call("board_log", { run: "nope42" }), /No run #nope42 on the running boards/);
    await call("board_discard", { run: run.id });
  });
});

describe("board_return", () => {
  it("asks first, refuses empty notes, and returns a finished run with the notes", { timeout: 30_000 }, async () => {
    const run = await startRun("returned");
    await assert.rejects(call("board_return", { run: run.id, notes: "  " }), /needs notes/);
    const asked: string[] = [];
    assert.match(await call("board_return", { run: run.id, notes: "make it clearer" }, confirming(false, asked)), /declined to return/);
    assert.match(asked[0]!, new RegExp(`^Return run\\?\\napp: #${run.id} returned\\nSend it back with these notes:\\nmake it clearer\\nIts worktree and agent session are kept`));
    assert.equal(status(run.id), "succeeded");
    assert.match(await call("board_return", { run: run.id, notes: "make it clearer" }), new RegExp(`Returned #${run.id} \\(returned\\) on app`));
    await waitFor(() => manager.get(run.id)?.state.history.some((s) => s.type === "note" && s.notes === "make it clearer") ?? false);
    await waitFor(() => status(run.id) === "succeeded" && manager.get(run.id)!.state.history.filter((s) => s.nodeId === "implement").length === 2);
    await call("board_discard", { run: run.id });
  });

  it("refuses an active run and says what to do instead", { timeout: 30_000 }, async () => {
    const run = await startRun("held return");
    await assert.rejects(call("board_return", { run: run.id, notes: "now" }), /cannot be returned: The run is still active: wait until it finishes, or steer its agent/);
    held.get("held return")!();
    await waitFor(() => status(run.id) === "succeeded");
    await call("board_discard", { run: run.id });
  });

  it("with as a tool asks and acts through the daemon", { timeout: 30_000 }, async () => {
    const run = await startRun("tool return");
    const { question } = JSON.parse((await toolCall(["board_return"], JSON.stringify({ params: { run: run.id, notes: "two\nlines" }, canAsk: true }))).output) as { question: { title: string; message: string; about?: string } };
    assert.equal(question.title, "Return run?");
    assert.match(question.message, /Send it back with these notes:\ntwo\nlines/);
    const done = JSON.parse((await toolCall(["board_return"], JSON.stringify({ params: { run: run.id, notes: "two\nlines" }, canAsk: true, agreed: question }))).output) as { result?: string };
    assert.match(done.result ?? "", new RegExp(`Returned #${run.id}`));
    await waitFor(() => manager.get(run.id)?.state.history.some((s) => s.type === "note" && s.notes === "two\nlines") ?? false);
    await waitFor(() => status(run.id) === "succeeded");
    await call("board_discard", { run: run.id });
  });
});

describe("board_update, board_resume, board_steer, board_deliver", () => {
  it("refuse what u, r and p refuse", { timeout: 30_000 }, async () => {
    const run = await startRun("held refuse");
    await assert.rejects(call("board_update", { run: run.id }), /cannot be updated: The run is still active/);
    await assert.rejects(call("board_resume", { run: run.id }), /cannot be resumed: Only interrupted or cancelled runs can be resumed/);
    await assert.rejects(call("board_deliver", { run: run.id }), /cannot be delivered: The run is still active/);
    held.get("held refuse")!();
    await waitFor(() => status(run.id) === "succeeded");
    await assert.rejects(call("board_steer", { run: run.id, text: "faster" }), /is not running \(succeeded\): only a running agent can be steered/);
    await assert.rejects(call("board_resume", { run: run.id }, { hasUI: false, cwd: root, ui: { confirm: async () => true } }), /cannot be resumed/);
    await call("board_discard", { run: run.id });
  });

  it("resumes a cancelled run after the user confirms", { timeout: 30_000 }, async () => {
    const run = await startRun("held resume");
    await call("board_cancel", { run: run.id });
    await waitFor(() => status(run.id) === "cancelled");
    held.delete("held resume");

    const asked: string[] = [];
    assert.match(await call("board_resume", { run: run.id }, confirming(false, asked)), /declined to resume/);
    assert.match(asked[0]!, new RegExp(`^Resume run\\?\\napp: #${run.id} held resume \\(cancelled\\)\\nContinue it at implement, in its worktree ${run.worktree}\\. Its agent works again`));
    assert.equal(status(run.id), "cancelled");

    assert.match(await call("board_resume", { run: run.id }), new RegExp(`Resumed #${run.id} \\(held resume\\) at implement on app`));
    await waitFor(() => held.has("held resume"));
    held.get("held resume")!();
    await waitFor(() => status(run.id) === "succeeded");
    await call("board_discard", { run: run.id });
  });

  it("sends a running agent the user's message, now or as a follow-up", { timeout: 30_000 }, async () => {
    const run = await startRun("held steer");
    await assert.rejects(call("board_steer", { run: run.id, text: "  " }), /needs the text to send/);
    await assert.rejects(call("board_steer", { run: run.id, text: "x", mode: "later" }), /mode is "steer" or "followUp", not "later"/);

    const asked: string[] = [];
    assert.match(await call("board_steer", { run: run.id, text: "Use tabs" }, confirming(false, asked)), /declined to send/);
    assert.equal(asked[0], `Steer run?\napp: #${run.id} held steer (running at implement)\nSend it to the agent now; it may change what it is doing:\nUse tabs`);
    assert.match(await call("board_steer", { run: run.id, text: "Use tabs" }), new RegExp(`Steered #${run.id} \\(held steer\\) on app`));
    assert.match(await call("board_steer", { run: run.id, text: "Then add a test", mode: "followUp" }), /Queued a follow-up for #/);
    const said = manager.get(run.id)!.log.filter((e) => e.kind === "user").map((e) => e.text);
    assert.deepEqual(said, ["steer › Use tabs", "follow-up › Then add a test"]);

    held.get("held steer")!();
    await waitFor(() => status(run.id) === "succeeded");
    await call("board_discard", { run: run.id });
  });

  it("does not ask while the run runs a command instead of an agent", { timeout: 30_000 }, async () => {
    const slow = join(repo, ".board", "workflows", "slow.dot");
    writeFileSync(slow, `digraph Slow {\n  start [shape=Mdiamond]\n  exit [shape=Msquare]\n  wait [script="sleep 2"]\n  start -> wait -> exit\n}`);
    const s = await manager.createRun(slow, "slow", {});
    await waitFor(() => manager.get(s.id)?.state.currentNode === "wait");
    const asked: string[] = [];
    await assert.rejects(call("board_steer", { run: s.id, text: "hurry" }, confirming(true, asked)), /has no agent working right now/);
    assert.deepEqual(asked, []);
    await waitFor(() => status(s.id) !== "running");
    await call("board_discard", { run: s.id });
  });

  it("delivers a finished run as a pull request after the user confirms", { timeout: 30_000 }, async () => {
    const run = await startRun("zeta");
    const asked: string[] = [];
    assert.match(await call("board_deliver", { run: run.id }, confirming(false, asked)), /declined to deliver/);
    assert.match(asked[0]!, new RegExp(`^Open pull request\\?\\napp: #${run.id} zeta.*\\nPush ${run.branch} to origin and open a pull/merge request against main\\. agent-fab then waits for CI`));

    assert.match(await call("board_deliver", { run: run.id }), new RegExp(`Delivering #${run.id} \\(zeta\\) on app`));
    await waitFor(() => status(run.id) === "succeeded" && manager.get(run.id)?.state.context.pr_url === PR_URL);
    assert.match(await call("board_status", { run: run.id }), new RegExp(`PR: ${PR_URL}`));
    await assert.rejects(call("board_deliver", { run: run.id }), /cannot be delivered: The run was already delivered/);
    await call("board_discard", { run: run.id, as: "delivered" });
  });
});

describe("formatRun", () => {
  const run = (over: Partial<RunSummary>): RunSummary => ({
    id: "a1b2c3",
    title: "t",
    repoName: "app",
    workflow: "Mini",
    status: "succeeded",
    column: "merge",
    cost: 0,
    tokens: 0,
    createdAt: 0,
    updatedAt: 0,
    base: { branch: "main", behind: 0, conflicts: [] },
    ...over,
  });
  const text = (over: Partial<RunSummary>) => formatRun(run(over), false).join("\n");

  it("says what an update brings in, and when it could not be checked", () => {
    assert.equal(baseNote("main", { behind: 2, conflicts: ["a.ts"] }), "main has 2 new commit(s) since this run started; they conflict with it in a.ts, an agent resolves that.");
    assert.equal(baseNote("main", null), "main has no new commits for this run: the update only runs its checks and review again.");
    assert.equal(baseNote("main", new Error("git failed")), "Whether main moved could not be checked (git failed).");
  });

  it("formats durations", () => {
    assert.deepEqual([duration(400), duration(59_400), duration(200_000), duration(3_900_000)], ["0s", "59s", "3m 20s", "1h 5m"]);
  });

  it("shows the base check only where the board's list does: finished runs merged locally", () => {
    assert.match(text({}), /up to date with main/);
    assert.match(text({ base: { branch: "main", behind: 2, conflicts: ["a.ts"] } }), /⚠ main moved \(\+2\), conflicts in a\.ts: update it/);
    // being delivered, or delivered as a request: an older check says nothing
    assert.doesNotMatch(text({ status: "running", column: "verify", base: { branch: "main", behind: 2, conflicts: [] } }), /main/);
    assert.doesNotMatch(text({ prUrl: "https://github.com/o/r/pull/1" }), /up to date/);
    assert.doesNotMatch(text({ base: undefined }), /up to date|moved/);
  });

  it("names the latest model of a run, and nothing when no agent told one", () => {
    assert.match(text({ model: "prov/actual" }), /model: prov\/actual/);
    assert.doesNotMatch(text({}), /model:/);
  });
});

describe("board actions on a demo board", () => {
  it("say what the demo cannot do and to use the board itself", async () => {
    const other = join(root, "demo-repo");
    mkdirSync(other, { recursive: true });
    const m = new RunManager({ repo: other, noGit: true, executors });
    const server = await startControlServer(m, { demo: true, path: socketPath(other, sockets) });
    try {
      const s = await m.createRun(workflow, "solo", { task: "solo" });
      await waitFor(() => m.get(s.id)?.state.status === "succeeded");
      await assert.rejects(call("board_discard", { run: s.id, board: "demo" }), /The demo board cannot do this.*do it on the board itself/);
      await assert.rejects(call("board_diff", { run: s.id, board: "demo" }), /The demo board cannot do this/);
      await assert.rejects(call("board_resume", { run: s.id, board: "demo" }), /The demo board cannot do this/);
      await assert.rejects(call("board_auto_start", { feature: "x", board: "demo" }), /The demo board has no autopilot: it only runs in the repo's daemon/);
      // its log needs no daemon; the demo has no worktrees to look for
      const log = await call("board_log", { run: s.id, board: "demo" });
      assert.match(log, /Stages \(3\):/);
      assert.doesNotMatch(log, /worktree .* is gone/);
    } finally {
      await m.shutdown();
      await server.close();
    }
  });
});
