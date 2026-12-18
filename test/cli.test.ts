// The board from the shell (src/cli.ts): against a real daemon with git worktrees and a fake agent.

import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { after, afterEach, describe, it } from "node:test";
import { promisify } from "node:util";
import type { AutoPass } from "../src/board/auto.ts";
import { BUNDLED_WORKFLOWS, RunManager } from "../src/board/manager.ts";
import { EXIT, parseCli, runCli } from "../src/cli.ts";
import { BoardClient, NoAnswerError } from "../src/control/client.ts";
import { type RunSummary, type TicketSummary, socketPath } from "../src/control/protocol.ts";
import { type Daemon, startDaemon } from "../src/daemon.ts";
import type { Executors } from "../src/engine/types.ts";
import { commitAll, headCommit } from "../src/exec/git.ts";
import { runShell } from "../src/exec/local.ts";
import { SHORT_TMP } from "./short-tmp.ts";

const roots: string[] = [];
const daemons: Daemon[] = [];
afterEach(async () => {
  for (const d of daemons.splice(0)) await d.stop("test end");
});
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const ticket = (n: string, extra = "") => `# ${n}: Ticket ${n}\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n${extra}\n- [ ] works\n`;
const FLOW = (middle: string) => `digraph T {
  graph [goal="{{ inputs.ticket }}"]
  start [shape=Mdiamond]
  exit [shape=Msquare]
  ${middle}
  resolve [shape=parallelogram, script="@scripts/ticket/resolve.sh"]
  resolve -> exit [condition="outcome=succeeded"]
}`;

/** A daemon over a repo with tickets: calc/01, 02 succeed, odd/01 fails, gate/01 asks, done/ has none open */
async function board(work: () => Promise<void> = async () => {}) {
  const root = realpathSync(mkdtempSync(join(SHORT_TMP, "agent-fab-cli-")));
  roots.push(root);
  const repo = join(root, "app");
  const files = {
    ".scratch/calc/issues/01-one.md": ticket("01", "\n**Workflow:** good\n"),
    ".scratch/calc/issues/02-two.md": ticket("02", "\n**Workflow:** good\n"),
    ".scratch/calc/issues/03-three.md": ticket("03", "\n**Workflow:** good\n").replace("None", "04"),
    ".scratch/calc/issues/04-four.md": ticket("04").replace("ready-for-agent", "needs-triage"),
    ".scratch/odd/issues/01-bad.md": ticket("01", "\n**Workflow:** bad\n"),
    ".scratch/gate/issues/01-ask.md": ticket("01", "\n**Workflow:** ask\n"),
    ".scratch/done/issues/01-old.md": ticket("01").replace("ready-for-agent", "resolved"),
    ".board/workflows/good.dot": FLOW('work [prompt="Work"]\n  start -> work -> resolve'),
    ".board/workflows/bad.dot": FLOW('work [shape=parallelogram, script="exit 1"]\n  start -> work\n  work -> resolve [condition="outcome=succeeded"]'),
    ".board/workflows/scripts/ticket/resolve.sh": readFileSync(join(BUNDLED_WORKFLOWS, "scripts", "ticket", "resolve.sh"), "utf8"),
    ".board/workflows/ask.dot": FLOW('ask [shape=hexagon, label="Go on?"]\n  start -> ask\n  ask -> resolve [label="Yes"]'),
  };
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  }
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "t@t");
  git(repo, "config", "user.name", "t");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "init");
  const executors = (): Executors => ({
    async openSession() {
      return { async prompt() { await work(); return { text: "done", aborted: false }; }, async steer() {}, async followUp() {}, async abort() {}, async close() {} };
    },
    runCommand: runShell,
    checkpoint: commitAll,
    head: headCommit,
  });
  const socket = socketPath(repo, join(root, "s"));
  mkdirSync(join(root, "s"), { mode: 0o700 });
  const daemon = await startDaemon({ repo, manager: new RunManager({ repo, executors }), socket, idleMs: 0, log: () => {} });
  daemons.push(daemon);
  const runWith = (connect: () => Promise<BoardClient>) => async (...args: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const io = { out: (t: string) => void out.push(t), err: (t: string) => void err.push(t) };
    const code = await runCli(parseCli(args), { connect, io, pollMs: 10 });
    return { code, out: out.join("\n"), err: err.join("\n") };
  };
  const run = Object.assign(runWith(() => BoardClient.connect(socket)), { with: (client: BoardClient) => runWith(async () => client) });
  return { repo, root, daemon, run, socket };
}

describe("agent-fab tickets, start and auto", () => {
  it("lists the open tickets, as text and as JSON", async () => {
    const { run } = await board();
    const all = await run("tickets");
    assert.equal(all.code, EXIT.ok);
    assert.match(all.out, /^ticket calc\/01 Ticket 01 \(ready-for-agent, startable\) — good, criteria 0\/1$/m);
    assert.doesNotMatch(all.out, /done\/01/);
    const calc = JSON.parse((await run("tickets", "calc", "--json")).out) as TicketSummary[];
    assert.deepEqual(calc.map((t) => t.id).sort(), ["calc/01", "calc/02", "calc/03", "calc/04"]);
    const none = await run("tickets", "done");
    assert.deepEqual([none.code, none.out, none.err], [EXIT.ok, "", "No open tickets in done."]);
  });

  it("starts a ticket, and with --wait tells by the exit code how it ended", async () => {
    const { run } = await board();
    const good = await run("start", "calc/01", "--wait", "--json");
    assert.equal(good.code, EXIT.ok, good.err);
    assert.equal((JSON.parse(good.out) as RunSummary).status, "succeeded");
    const bad = await run("start", "odd/01", "--wait");
    assert.equal(bad.code, EXIT.failed);
    assert.match(bad.out, /^run \w+ .*: failed/);
    const ask = await run("start", "gate/01", "--wait");
    assert.equal(ask.code, EXIT.question);
    assert.match(ask.err, /waits for an answer: Go on\?/);
    await assert.rejects(run("start", "calc/09"), /09/);
    await assert.rejects(run("start", "gate/01"), /Ticket 01/);
  });

  it("does not wait without --wait", async () => {
    let finish = () => {};
    const { run } = await board(() => new Promise<void>((done) => (finish = done)));
    const started = await run("start", "calc/01");
    assert.equal(started.code, EXIT.ok);
    assert.match(started.out, /: running$/);
    finish();
  });

  it("says so when the daemon stops while it waits", async () => {
    // stopped once the run is at its agent, so the start was answered and the command waits: a
    // fixed delay from the start can end the daemon while it still creates the worktree (macOS)
    let atAgent = () => {};
    const { run, daemon } = await board(() => {
      atAgent();
      return new Promise<void>(() => {});
    });
    atAgent = () => void setTimeout(() => void daemon.stop("test"), 50);
    await assert.rejects(run("start", "calc/01", "--wait"), /daemon of this repo stopped/);
  });

  it("waits on when the daemon is busy for a while", async () => {
    let finish = () => {};
    const { run, socket } = await board(() => new Promise<void>((done) => (finish = done)));
    for (const args of [["start", "calc/01"], ["auto", "calc", "--only", "02"]]) {
      const client = await BoardClient.connect(socket);
      const request = client.request.bind(client);
      let silent = 2;
      client.request = (<T>(method: string, params?: unknown) => {
        if ((method === "list" || method === "auto_list") && silent-- > 0) return Promise.reject(new NoAnswerError("no answer"));
        if (silent < 0) finish();
        return request<T>(method, params);
      }) as typeof client.request;
      assert.equal((await run.with(client)(...args, "--wait")).code, EXIT.ok);
    }
  });

  it("runs the autopilot over a feature and waits for its end", async () => {
    const { run, repo } = await board();
    const { code, out, err } = await run("auto", "calc", "--only", "02", "--wait", "--json");
    assert.equal(code, EXIT.ok, err);
    const pass = JSON.parse(out) as AutoPass;
    assert.deepEqual([pass.status, pass.tickets.map((t) => [t.number, t.result])], ["finished", [["02", "merged"]]]);
    assert.match(err, /02 Ticket 02: merged/);
    assert.match(git(repo, "branch", "--list", pass.branch), /auto\/calc/);
    // not taken over yet: no second pass
    await assert.rejects(run("auto", "calc"), new RegExp(pass.id));
  });

  it("ends with 1 when the pass halts and with 3 when its run waits", async () => {
    const halted = await (await board()).run("auto", "odd", "--wait");
    assert.equal(halted.code, EXIT.failed);
    assert.match(halted.out, /^pass \w+ odd: halted/);
    const asks = await (await board()).run("auto", "gate", "--wait");
    assert.equal(asks.code, EXIT.question, asks.err);
  });

  it("ends with 1 when a named ticket did not run", async () => {
    const some = await (await board()).run("auto", "calc", "--only", "01,03", "--wait", "--json");
    assert.equal(some.code, EXIT.failed);
    assert.equal((JSON.parse(some.out) as AutoPass).status, "finished");
    const none = await (await board()).run("auto", "calc", "--only", "03");
    assert.equal(none.code, EXIT.failed);
    assert.match(none.err, /No ticket to run/);
    await assert.rejects((await board()).run("auto", "clac"), /clac/);
  });

  it("shows the plan with --dry-run, and starts nothing when there is nothing to run", async () => {
    const { run, repo } = await board();
    const plan = await run("auto", "calc", "--max", "1", "--dry-run");
    assert.match(plan.out, /01 Ticket 01 · good[\s\S]*Over the limit of 1, not run either: 02/);
    const nothing = await run("auto", "done");
    assert.deepEqual([nothing.code, nothing.out], [EXIT.ok, ""]);
    assert.match(nothing.err, /No ticket to run/);
    assert.equal(git(repo, "branch", "--list", "auto/*"), "");
  });

  it("is not for the agent of a run", async () => {
    const { run } = await board();
    const before = process.env.AGENT_FAB;
    process.env.AGENT_FAB = "1";
    try {
      await assert.rejects(run("start", "calc/01"), /agent of a run/);
    } finally {
      if (before === undefined) delete process.env.AGENT_FAB;
      else process.env.AGENT_FAB = before;
    }
  });

  it("writes all of its output into a pipe before it exits", async () => {
    const { repo, root } = await board();
    for (let i = 10; i < 400; i++) writeFileSync(join(repo, `.scratch/calc/issues/${i}-many.md`), ticket(String(i)));
    const bin = resolve(import.meta.dirname, "../bin/agent-fab.ts");
    const env = { ...process.env, AGENT_FAB_SOCKET_DIR: join(root, "s") };
    // a reader that is slower than the writer
    const script = `"$0" "$1" tickets --json --repo "$2" | (sleep 1; cat)`;
    const { stdout: out } = await promisify(execFile)("/bin/sh", ["-c", script, process.execPath, bin, repo], { env, maxBuffer: 10_000_000 });
    assert.ok(out.length > 100_000);
    assert.equal((JSON.parse(out) as TicketSummary[]).length, 396);
  });

  it("starts no daemon when the daemon is switched off", async () => {
    const root = realpathSync(mkdtempSync(join(SHORT_TMP, "agent-fab-cli-")));
    roots.push(root);
    git(root, "init", "-q");
    const bin = resolve(import.meta.dirname, "../bin/agent-fab.ts");
    const result = spawnSync(process.execPath, [bin, "tickets"], { cwd: root, encoding: "utf8", env: { ...process.env, AGENT_FAB_DAEMON: "0", AGENT_FAB_SOCKET_DIR: join(root, "s") } });
    assert.equal(result.status, EXIT.failed);
    assert.match(result.stderr, /none is started/);
  });

  it("refuses wrong arguments with 2, before it starts anything", () => {
    for (const args of [["start"], ["start", "a", "b"], ["auto", "calc", "--max", "0"], ["auto", "calc", "--hours", "x"], ["auto", "calc", "--only", ","], ["tickets", "--nope"], ["start", "calc/01", "--max", "2"]]) {
      assert.throws(() => parseCli(args), args.join(" "));
    }
    const bin = resolve(import.meta.dirname, "../bin/agent-fab.ts");
    const result = spawnSync(process.execPath, [bin, "start"], { encoding: "utf8" });
    assert.equal(result.status, EXIT.usage);
    assert.match(result.stderr, /start takes one ticket/);
  });
});
