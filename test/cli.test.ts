// The board from the shell (src/cli.ts): against a real daemon with git worktrees and a fake agent.

import assert from "node:assert/strict";
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { after, afterEach, describe, it } from "node:test";
import { promisify } from "node:util";
import type { AutoPass } from "../src/board/auto.ts";
import { BUNDLED_WORKFLOWS, RunManager } from "../src/board/manager.ts";
import { EXIT, JSON_FORMAT, isView, parseCli, runCli, runView } from "../src/cli.ts";
import { BoardClient, NoAnswerError } from "../src/control/client.ts";
import { type BoardInfo, type RunDetails, type RunSummary, type TicketSummary, socketPath } from "../src/control/protocol.ts";
import { startControlServer } from "../src/control/server.ts";
import { type Daemon, startDaemon } from "../src/daemon.ts";
import type { Executors } from "../src/engine/types.ts";
import { commitAll, headCommit } from "../src/exec/git.ts";
import { runShell } from "../src/exec/local.ts";
import { CURRENT, VERSION, formatVersion } from "../src/version.ts";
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
  const told: string[] = [];
  const executors = (): Executors => ({
    async openSession() {
      const { promise: aborted, resolve: abort } = Promise.withResolvers<true>();
      return {
        model: "prov/test",
        async prompt() { return { text: "done", aborted: (await Promise.race([work(), aborted])) === true }; },
        async steer(text: string) { told.push(text); },
        async followUp() {}, async abort() { abort(true); }, async close() {},
      };
    },
    runCommand: runShell,
    checkpoint: commitAll,
    head: headCommit,
  });
  const socket = socketPath(repo, join(root, "s"));
  mkdirSync(join(root, "s"), { mode: 0o700 });
  const daemon = await startDaemon({ repo, manager: new RunManager({ repo, executors }), socket, idleMs: 0, log: () => {} });
  daemons.push(daemon);
  const runWith = (connect: () => Promise<BoardClient>, ask?: (question: string) => Promise<boolean>) => async (...args: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const io = { out: (t: string) => void out.push(t), err: (t: string) => void err.push(t), ...(ask ? { ask } : {}) };
    const command = parseCli(args);
    const code = isView(command) ? await runView(command, { io, repo, dir: join(root, "s") }) : await runCli(command, { connect, io, pollMs: 10 });
    return { code, out: out.join("\n"), err: err.join("\n") };
  };
  const run = Object.assign(runWith(() => BoardClient.connect(socket)), { with: (client: BoardClient) => runWith(async () => client) });
  /** In a terminal, where the person gives this answer; asked collects the questions */
  const asked: string[] = [];
  const says = (yes: boolean) => runWith(() => BoardClient.connect(socket), async (question) => { asked.push(question); return yes; });
  return { repo, root, daemon, run, socket, says, asked, told };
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

  it("refuses --no-daemon, saying the mode was removed", () => {
    const result = spawnSync(process.execPath, [BIN, "--no-daemon"], { encoding: "utf8" });
    assert.equal(result.status, EXIT.usage);
    assert.match(result.stderr, /--no-daemon mode was removed/);
    assert.match(result.stderr, /agent-fab starts the daemon by itself/);
  });

  it("says once that AGENT_FAB_DAEMON=0 and AGENT_FAB_CONTROL=0 have no effect, and uses the daemon", { timeout: 30_000 }, () => {
    const base = { ...process.env };
    for (const key of Object.keys(base)) if (key === "PI_FAB" || key.startsWith("PI_FAB_")) delete base[key];
    delete base.AGENT_FAB_DAEMON;
    delete base.AGENT_FAB_CONTROL;
    for (const name of ["AGENT_FAB_DAEMON", "AGENT_FAB_CONTROL"]) {
      const root = realpathSync(mkdtempSync(join(SHORT_TMP, "agent-fab-cli-")));
      roots.push(root);
      git(root, "init", "-q");
      const sockDir = join(root, "s");
      const env = { ...base, AGENT_FAB_SOCKET_DIR: sockDir, [name]: "0" };
      const result = spawnSync(process.execPath, [BIN, "tickets"], { cwd: root, encoding: "utf8", env });
      assert.equal(result.status, EXIT.ok, result.stderr);
      assert.match(result.stderr, new RegExp(`${name} no longer has an effect`));
      assert.equal(result.stderr.match(/no longer ha(?:s|ve) an effect/g)?.length, 1, `${name}: says it once`);
      assert.ok(existsSync(socketPath(root, sockDir)), `the daemon is running for ${name}`);
      const stopped = spawnSync(process.execPath, [BIN, "stop", root], { cwd: root, encoding: "utf8", env: { ...base, AGENT_FAB_SOCKET_DIR: sockDir } });
      assert.equal(stopped.status, EXIT.ok, stopped.stderr);
    }
  });

  it("names the new PI_FAB variable once at start on stderr, and keeps --json output valid", () => {
    const base: NodeJS.ProcessEnv = { ...process.env };
    for (const key of Object.keys(base)) if (key === "PI_FAB" || key.startsWith("PI_FAB_")) delete base[key];
    delete base.AGENT_FAB_DAEMON;
    delete base.AGENT_FAB_CONTROL;
    const sockets = realpathSync(mkdtempSync(join(SHORT_TMP, "agent-fab-cli-")));
    roots.push(sockets);
    const env = {
      ...base,
      AGENT_FAB_SOCKET_DIR: sockets,
      PI_FAB: "1",
      PI_FAB_RUN_ID: "r1",
      PI_FAB_TITLE: "Title",
      PI_FAB_BRANCH: "run/r1",
      PI_FAB_BASE_BRANCH: "main",
    };
    const result = spawnSync(process.execPath, [BIN, "status", "--all", "--json"], { encoding: "utf8", env });
    assert.doesNotThrow(() => JSON.parse(result.stdout), "the warning is not on stdout");
    assert.equal(result.stderr.match(/PI_FAB_RUN_ID/g)?.length, 1, result.stderr);
    assert.equal(result.stderr.match(/AGENT_FAB_RUN_ID/g)?.length, 1, result.stderr);
    for (const [oldName, newName] of [
      ["PI_FAB", "AGENT_FAB"],
      ["PI_FAB_RUN_ID", "AGENT_FAB_RUN_ID"],
      ["PI_FAB_TITLE", "AGENT_FAB_TITLE"],
      ["PI_FAB_BRANCH", "AGENT_FAB_BRANCH"],
      ["PI_FAB_BASE_BRANCH", "AGENT_FAB_BASE_BRANCH"],
    ]) assert.match(result.stderr, new RegExp(`${oldName} is now ${newName}\\b`), result.stderr);
  });

  it("says that PI_FAB_DAEMON and PI_FAB_CONTROL have no replacement", () => {
    const base: NodeJS.ProcessEnv = { ...process.env };
    for (const key of Object.keys(base)) if (key === "PI_FAB" || key.startsWith("PI_FAB_")) delete base[key];
    delete base.AGENT_FAB_DAEMON;
    delete base.AGENT_FAB_CONTROL;
    const sockets = realpathSync(mkdtempSync(join(SHORT_TMP, "agent-fab-cli-")));
    roots.push(sockets);
    const result = spawnSync(process.execPath, [BIN, "status", "--all", "--json"], {
      encoding: "utf8",
      env: { ...base, AGENT_FAB_SOCKET_DIR: sockets, PI_FAB_DAEMON: "0", PI_FAB_CONTROL: "0" },
    });
    assert.doesNotThrow(() => JSON.parse(result.stdout));
    assert.match(result.stderr, /PI_FAB_DAEMON/);
    assert.match(result.stderr, /PI_FAB_CONTROL/);
    assert.match(result.stderr, /no replacement/);
    assert.doesNotMatch(result.stderr, /AGENT_FAB_DAEMON|AGENT_FAB_CONTROL/);
  });

  it("refuses wrong arguments with 2, before it starts anything", () => {
    for (const args of [["start"], ["start", "a", "b"], ["auto", "calc", "--max", "0"], ["auto", "calc", "--hours", "x"], ["auto", "calc", "--only", ","], ["tickets", "--nope"], ["start", "calc/01", "--max", "2"],
      ["log"], ["log", "a", "--stages", "0"], ["diff"], ["diff", "a", "b"], ["status", "a", "b"], ["status", "a", "--all"], ["watch", "--all", "--repo", "a"], ["status", "a", "--repo", "b"]]) {
      assert.throws(() => parseCli(args), args.join(" "));
    }
    const bin = resolve(import.meta.dirname, "../bin/agent-fab.ts");
    const result = spawnSync(process.execPath, [bin, "start"], { encoding: "utf8" });
    assert.equal(result.status, EXIT.usage);
    assert.match(result.stderr, /start takes one ticket/);
  });
});

interface Shown {
  format: number;
  boards: { name: string; info: BoardInfo; runs: RunSummary[]; autopilot?: AutoPass[] }[];
}

const BIN = resolve(import.meta.dirname, "../bin/agent-fab.ts");

async function until(what: () => boolean, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!what()) {
    if (Date.now() > end) throw new Error("waited too long");
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe("agent-fab status, log, diff and watch", () => {
  /** A board with a finished run; its change is the ticket resolve.sh set to resolved */
  async function finished() {
    const b = await board();
    const started = await b.run("start", "calc/01", "--wait", "--json");
    assert.equal(started.code, EXIT.ok, started.err);
    return { ...b, id: (JSON.parse(started.out) as RunSummary).id };
  }

  it("shows the repo's board, as text and as JSON", async () => {
    const { run, id, repo } = await finished();
    const text = await run("status");
    assert.equal(text.code, EXIT.ok);
    const label = formatVersion(CURRENT.version, CURRENT.commit).replace(/[().+]/g, "\\$&");
    assert.match(text.out, new RegExp(`^agent-fab ${label} daemon for ${repo}, PID ${process.pid}, `));
    assert.match(text.out, new RegExp(`^  ${id}  succeeded   `, "m"));
    assert.match(text.out, /prov\/test/, "the status line names the model");
    const { format, boards } = JSON.parse((await run("status", "--json")).out) as Shown;
    assert.equal(format, JSON_FORMAT);
    assert.deepEqual(boards.map((b) => [b.name, b.info.repo, b.runs.map((r) => r.id), b.autopilot]), [["app", repo, [id], []]]);
    assert.equal(boards[0]!.info.version, VERSION, "the version field stays the number");
    assert.equal(boards[0]!.info.version, CURRENT.version);
    assert.equal(boards[0]!.info.commit, CURRENT.commit);
    assert.equal(boards[0]!.runs[0]!.model, "prov/test", "status --json has the model");
  });

  it("prints the version with --version and -v, without a repo and without starting a daemon", () => {
    const root = realpathSync(mkdtempSync(join(SHORT_TMP, "agent-fab-version-")));
    roots.push(root);
    const sockets = join(root, "s");
    const env = { ...process.env, AGENT_FAB_SOCKET_DIR: sockets };
    for (const flag of ["--version", "-v"]) {
      const result = spawnSync(process.execPath, [BIN, flag], { cwd: root, encoding: "utf8", env });
      assert.equal(result.status, EXIT.ok, result.stderr);
      assert.equal(result.stdout.trim(), formatVersion(CURRENT.version, CURRENT.commit));
      assert.equal(existsSync(join(root, ".board")), false, "no daemon or repo state was created");
    }
  });

  it("refuses a daemon with another commit of the same version, naming both, but status still shows it", async () => {
    const root = realpathSync(mkdtempSync(join(SHORT_TMP, "agent-fab-version-")));
    roots.push(root);
    const repo = join(root, "app");
    mkdirSync(repo, { recursive: true });
    const dir = join(root, "s");
    const remoteCommit = "aaaaaaa";
    const localCommit = "bbbbbbb";
    const server = await startControlServer(new RunManager({ repo, noGit: true }), {
      path: socketPath(repo, dir),
      version: { version: VERSION, commit: remoteCommit },
      daemon: { onShutdown: () => {} },
    });
    try {
      const out: string[] = [];
      const err: string[] = [];
      const command = parseCli(["tickets", "--repo", repo]) as never;
      await assert.rejects(
        runCli(command, {
          connect: () => BoardClient.connect(server.path),
          io: { out: (t) => void out.push(t), err: (t) => void err.push(t) },
          localVersion: { version: VERSION, commit: localCommit },
        }),
        (e: Error) =>
          e.message.includes(formatVersion(VERSION, remoteCommit)) &&
          e.message.includes(formatVersion(VERSION, localCommit)) &&
          /agent-fab stop/.test(e.message),
      );
      const statusOut: string[] = [];
      const code = await runView(parseCli(["status", "--repo", repo]) as never, {
        io: { out: (t: string) => void statusOut.push(t), err: () => {} },
        repo,
        dir,
        localVersion: { version: VERSION, commit: localCommit },
      });
      assert.equal(code, EXIT.ok);
      const text = statusOut.join("\n");
      assert.match(text, new RegExp(`^agent-fab ${formatVersion(VERSION, remoteCommit).replace(/[().+]/g, "\\$&")} daemon for `, "m"));
      assert.match(text, new RegExp(`this agent-fab is ${formatVersion(VERSION, localCommit).replace(/[().+]/g, "\\$&")}`));
    } finally {
      await server.close();
    }
  });

  it("shows every board with --all, and names them apart", async () => {
    const { run, root } = await board();
    const other = join(root, "other", "app");
    mkdirSync(other, { recursive: true });
    const server = await startControlServer(new RunManager({ repo: other, noGit: true }), { demo: true, path: socketPath(other, join(root, "s")) });
    try {
      const { boards } = JSON.parse((await run("status", "--all", "--json")).out) as Shown;
      assert.equal(boards.length, 2);
      assert.equal(new Set(boards.map((b) => b.name)).size, 2);
      // the demo board is shown all the same, named as the demo
      assert.match((await run("status", "--all")).out, /demo board for demo/);
    } finally {
      await server.close();
    }
  });

  it("tells that the demo board has no git when asked for a diff", async () => {
    const root = realpathSync(mkdtempSync(join(SHORT_TMP, "agent-fab-cli-")));
    roots.push(root);
    const repo = join(root, "demo-repo");
    mkdirSync(repo, { recursive: true });
    const workflow = join(root, "mini.dot");
    writeFileSync(workflow, "digraph Mini {\n  start [shape=Mdiamond]\n  exit [shape=Msquare]\n  start -> exit\n}\n");
    const manager = new RunManager({ repo, noGit: true });
    const server = await startControlServer(manager, { demo: true, path: socketPath(repo, join(root, "s")) });
    try {
      const state = await manager.createRun(workflow, "demo", {});
      const command = parseCli(["diff", state.id, "--repo", repo]) as never;
      await assert.rejects(
        runCli(command, { connect: () => BoardClient.connect(server.path), io: { out: () => {}, err: () => {} } }),
        /The demo board has no git: look at the diff on the board itself/,
      );
    } finally {
      await manager.shutdown();
      await server.close();
    }
  });

  it("says when no board runs, with 1 and still valid JSON", async () => {
    const { run, daemon, repo } = await board();
    await daemon.stop("test");
    const one = await run("status", "--json");
    assert.deepEqual([one.code, JSON.parse(one.out)], [EXIT.failed, { format: JSON_FORMAT, boards: [] }]);
    assert.equal(one.err, `No agent-fab daemon runs for ${repo}.`);
    const all = await run("status", "--all");
    assert.deepEqual([all.code, all.out, all.err], [EXIT.failed, "", "No agent-fab is running."]);
  });

  it("shows a run's log", async () => {
    const { run, id } = await finished();
    const text = await run("log", `#${id}`);
    assert.equal(text.code, EXIT.ok);
    assert.match(text.out, /Stages \(\d+\):[\s\S]*✓ work[\s\S]*prov\/test[\s\S]*Last agent response \(work\):\ndone/);
    assert.match((await run("log", id, "--stages", "1")).out, /Stages \(the last 1 of \d+\):/);
    const details = JSON.parse((await run("log", id, "--json")).out) as RunDetails;
    assert.equal(details.run.id, id);
    assert.equal(details.run.model, "prov/test", "log --json has the run's latest model");
    assert.equal(details.history.find((s) => s.nodeId === "work")?.model, "prov/test", "log --json has each stage's model");
    await assert.rejects(run("log", "nope"), /nope not found/);
  });

  it("gives a run's diff as a patch on stdout", async () => {
    const { run, id, repo, root, daemon } = await finished();
    // the board counts the size on the side, so right after a run it can be behind
    daemon.manager.get(id)!.state.diff = { files: 0, added: 0, removed: 0 };
    const diff = await run("diff", id);
    assert.equal(diff.code, EXIT.ok);
    assert.match(diff.err, /against main: 1 file\(s\)/);
    // resolve.sh set the ticket's status in the worktree
    assert.match(diff.out, /^\+.*resolved/m);
    assert.match(diff.out, /^diff --git /);
    const patch = join(root, "run.patch");
    writeFileSync(patch, `${diff.out}\n`);
    git(repo, "apply", "--check", patch);
    assert.match((await run("diff", id, "--stat")).out, /^1 file\(s\), \+\d+ −\d+$/);
    const json = JSON.parse((await run("diff", id, "--json")).out) as { run: RunSummary; size: { files: number }; diff: string };
    assert.deepEqual([json.run.id, json.size.files], [id, 1]);
    assert.deepEqual(Object.keys(JSON.parse((await run("diff", id, "--stat", "--json")).out) as object), ["run", "size"]);
    assert.equal(json.diff.trimEnd(), diff.out.trimEnd());
    await assert.rejects(run("diff", "nope"), /nope not found/);
    rmSync(json.run.worktree!, { recursive: true, force: true });
    await assert.rejects(run("diff", id), /worktree .* is gone/);
  });

  it("gives a patch that git apply takes, also with binary files and whatever the git config says", async () => {
    const { run, id, repo, root, daemon } = await finished();
    const worktree = daemon.manager.get(id)!.state.worktree;
    writeFileSync(join(worktree, "logo.png"), Buffer.from([0, 1, 2, 255]));
    writeFileSync(join(worktree, "notes.txt"), "one\n");
    writeFileSync(join(worktree, ".gitattributes"), "*.txt diff=shout\n");
    git(worktree, "add", "-A");
    const patch = join(root, "run.patch");
    for (const [key, value] of [["diff.noprefix", "true"], ["diff.mnemonicPrefix", "true"], ["diff.external", "echo"], ["diff.shout.textconv", "wc -c"]] as const) {
      git(repo, "config", key, value);
      const diff = await run("diff", id);
      assert.match(diff.err, /: 4 file\(s\), /, key);
      writeFileSync(patch, `${diff.out}\n`);
      git(repo, "apply", "--check", patch);
      assert.match((await run("diff", id, "--stat")).out, /^4 file\(s\), /, key);
      git(repo, "config", "--unset", key);
    }
    git(repo, "apply", patch);
    assert.deepEqual([...readFileSync(join(repo, "logo.png"))], [0, 1, 2, 255]);
    assert.equal(readFileSync(join(repo, "notes.txt"), "utf8"), "one\n");
    // what the board shows is for reading
    assert.match(await daemon.manager.diff(id), /^Binary files .*logo\.png differ$/m);
  });

  it("watches from before the daemon runs until after it stopped, a line of JSON per change", async () => {
    const root = realpathSync(mkdtempSync(join(SHORT_TMP, "agent-fab-cli-")));
    roots.push(root);
    const repo = join(root, "app");
    mkdirSync(repo);
    const dir = join(root, "s");
    const lines: string[] = [];
    const end = new AbortController();
    const done = runView(parseCli(["watch", "--json"]) as never, { io: { out: (t) => void lines.push(t), err: () => {} }, repo, dir, signal: end.signal });
    const last = () => JSON.parse(lines.at(-1) ?? "{}") as Shown;
    await until(() => lines.length === 1);
    assert.deepEqual(last(), { format: JSON_FORMAT, boards: [] });
    const server = await startControlServer(new RunManager({ repo, noGit: true }), { path: socketPath(repo, dir) });
    await until(() => last().boards.length === 1);
    assert.deepEqual(last().boards.map((b) => [b.name, b.runs]), [["app", []]]);
    await server.close();
    await until(() => last().boards.length === 0);
    assert.ok(lines.every((l) => !l.includes("\n")));
    end.abort();
    assert.equal(await done, EXIT.ok);
  });

  it("shows a run that waits, the first line already with all runs", async () => {
    const { run, repo, root } = await board();
    await run("start", "gate/01", "--wait");
    const watchOnce = async (...args: string[]) => {
      const lines: string[] = [];
      const end = new AbortController();
      const done = runView(parseCli(["watch", ...args]) as never, { io: { out: (t) => void lines.push(t), err: () => {} }, repo, dir: join(root, "s"), signal: end.signal });
      await until(() => lines.length > 0 && lines.at(-1) !== "");
      end.abort();
      await done;
      return lines;
    };
    const json = JSON.parse((await watchOnce("--json"))[0]!) as Shown;
    assert.equal(json.boards[0]!.runs[0]!.question?.title, "Go on?");
    const text = await watchOnce();
    assert.match(text[0]!, /^agent-fab app · .* · 1 run\(s\), 0 running, 1 waiting\n {2}\? #\w+ .*Ticket 01: Go on\? {2}Yes$/);
  });

  it("ends watch when its reader is gone", { timeout: 60_000 }, async () => {
    const { repo, root, run } = await board();
    const env = { ...process.env, AGENT_FAB_SOCKET_DIR: join(root, "s") };
    const child = spawn(process.execPath, [BIN, "watch", "--json", "--repo", repo], { env, stdio: ["ignore", "pipe", "pipe"] });
    const exited = new Promise<number | null>((done) => child.once("exit", done));
    let err = "";
    child.stderr.on("data", (d: Buffer) => (err += d.toString()));
    await new Promise((first) => child.stdout.once("data", first));
    child.stdout.destroy();
    // the next change is the one it cannot write
    await run("start", "calc/01", "--wait");
    assert.equal(await exited, EXIT.ok, err);
    assert.equal(err, "");
  });

  it("the agent of a run may ask for the status, but not for the rest", async () => {
    const { run, id } = await finished();
    const before = process.env.AGENT_FAB;
    process.env.AGENT_FAB = "1";
    try {
      assert.equal((await run("status")).code, EXIT.ok);
      for (const args of [["log", id], ["diff", id], ["watch"]]) await assert.rejects(run(...args), /agent of a run/);
    } finally {
      if (before === undefined) delete process.env.AGENT_FAB;
      else process.env.AGENT_FAB = before;
    }
  });
});

describe("agent-fab merge, discard, answer and the rest that acts", () => {
  interface Acted {
    format: number;
    done: boolean;
    question?: { title: string; message: string };
    result?: string;
    ticket?: TicketSummary;
  }

  async function withRun(id = "calc/01") {
    const b = await board();
    const started = await b.run("start", id, "--wait", "--json");
    return { ...b, id: (JSON.parse(started.out) as RunSummary).id };
  }

  /** A run whose agent works until the test ends */
  async function working() {
    const b = await board(() => new Promise<void>(() => {}));
    const { id } = JSON.parse((await b.run("start", "calc/01", "--json")).out) as RunSummary;
    await until(() => b.daemon.manager.canSteer(id));
    return { ...b, id };
  }

  it("merges only after a yes: in the terminal, or --yes", async () => {
    const { run, says, asked, repo, id } = await withRun();
    const head = git(repo, "rev-parse", "main");

    const nobody = await run("merge", id);
    assert.deepEqual([nobody.code, nobody.out], [EXIT.usage, ""]);
    assert.match(nobody.err, /^Merge run\?\n[\s\S]*into main with --no-ff[\s\S]*--yes does it without asking/);
    const no = await says(false)("merge", id);
    assert.deepEqual([no.code, no.out, no.err], [EXIT.failed, "", "Nothing done."]);
    const dry = await says(true)("merge", id, "--dry-run", "--json");
    const preview = JSON.parse(dry.out) as Acted;
    assert.deepEqual([dry.code, preview.format, preview.done, preview.question?.title], [EXIT.ok, JSON_FORMAT, false, "Merge run?"]);
    assert.equal(asked.length, 1, "--dry-run asks nobody");
    assert.equal(git(repo, "rev-parse", "main"), head);

    const yes = await says(true)("merge", `#${id}`);
    assert.equal(yes.code, EXIT.ok, yes.err);
    assert.match(yes.out, /^Merged run\/\w+ of #\w+ .* into main on app/);
    assert.match(asked[1]!, /into main with --no-ff[\s\S]*Merge run\?$/);
    assert.equal(git(repo, "rev-parse", "main^1"), head);
    await assert.rejects(run("merge", id, "--yes"), new RegExp(`No run #${id} on board "app"`));
  });

  it("does not merge a run whose base moved, and names the command that updates it", async () => {
    const { run, says, asked, repo, id } = await withRun();
    writeFileSync(join(repo, "new.txt"), "new\n");
    git(repo, "add", "new.txt");
    git(repo, "commit", "-qm", "moved");
    const head = git(repo, "rev-parse", "main");
    for (const merge of [() => run("merge", id, "--yes"), () => says(true)("merge", id), () => run("merge", id, "--dry-run")]) {
      const stale = await merge();
      assert.deepEqual([stale.code, stale.out], [EXIT.failed, ""]);
      assert.match(stale.err, /is not merged: main has 1 new commit\(s\)[\s\S]*\(agent-fab update, or u on the board/);
    }
    const json = JSON.parse((await run("merge", id, "--yes", "--json")).out) as Acted;
    assert.equal(json.done, false);
    assert.match(json.result!, /is not merged/);
    assert.equal(asked.length, 0);
    assert.equal(git(repo, "rev-parse", "main"), head);
    const update = await run("update", id, "--yes");
    assert.equal(update.code, EXIT.ok, update.err);
    assert.match(update.out, /^Updating #\w+ .* with main on app/);
  });

  it("discards a finished run, as delivered only when it was", async () => {
    const { run, daemon, id, repo } = await withRun();
    await assert.rejects(run("discard", id, "--delivered", "--yes"), /was not delivered/);
    const { worktree, branch } = daemon.manager.get(id)!.state;
    assert.equal((await run("discard", id, "--yes")).code, EXIT.ok);
    assert.throws(() => readFileSync(join(worktree, ".scratch/calc/issues/01-one.md")), /ENOENT/);
    assert.equal(git(repo, "branch", "--list", branch), "");
  });

  it("steers and cancels a working run, then resumes it", async () => {
    const { run, id, told, daemon } = await working();
    await assert.rejects(run("discard", id, "--yes"), /cancel it first \(agent-fab cancel\)/);
    assert.equal((await run("steer", id, "use board_merge, as written", "--yes")).code, EXIT.ok);
    assert.deepEqual(told, ["use board_merge, as written"]);
    const cancelled = await run("cancel", id, "--yes");
    assert.match(cancelled.out, /^Cancelled #/);
    await until(() => daemon.manager.get(id)!.state.status === "cancelled");
    await assert.rejects(run("cancel", id, "--yes"), /is not active/);
    assert.equal((await run("resume", id, "--yes")).code, EXIT.ok);
    await until(() => daemon.manager.canSteer(id));
  });

  it("answers the question it was asked, not a newer one", async () => {
    const { run, id, daemon } = await withRun("gate/01");
    const question = daemon.manager.get(id)!.state.pending!.id;
    await assert.rejects(run("answer", id, "Yes", "--question", "older", "--yes"), /has a newer question: Go on\?/);
    await assert.rejects(run("answer", id, "Maybe", "--yes"), /"Maybe" is not an option/);
    const dry = await run("answer", id, "Yes", "--dry-run");
    assert.match(dry.out, /^Answer question\?\napp: #\w+ [^\n]*\nGo on\?: Yes$/);
    assert.equal(daemon.manager.get(id)!.state.status, "waiting");
    assert.equal((await run("answer", id, "Yes", "--question", question, "--yes")).code, EXIT.ok);
    await until(() => daemon.manager.get(id)!.state.status === "succeeded");
  });

  it("writes a ticket and commits it", async () => {
    const { run, repo } = await board();
    const args = ["new", "Power operation", "--feature", "calc", "--what", "x^y", "--criterion", "2^3 is 8", "--criterion", "2^0 is 1", "--blocked-by", "01, 02", "--workflow", "good"];
    const dry = await run(...args, "--dry-run");
    assert.match(dry.out, /^Create ticket\?[\s\S]*- \[ \] 2\^3 is 8\n- \[ \] 2\^0 is 1/);
    assert.equal(git(repo, "log", "--format=%s", "-1"), "init");
    const made = JSON.parse((await run(...args, "--yes", "--json")).out) as Acted;
    assert.equal(made.done, true);
    assert.deepEqual([made.ticket?.id, made.ticket?.blockedBy, made.ticket?.criteria.total, made.ticket?.workflow], ["calc/05", ["01", "02"], 2, "good"]);
    assert.match(git(repo, "log", "--format=%s", "-1"), /add ticket calc\/05/);
  });

  it("takes over or drops an autopilot pass", async () => {
    const merged = await board();
    await merged.run("auto", "calc", "--only", "01", "--wait");
    const pass = (JSON.parse((await merged.run("status", "--json")).out) as Shown).boards[0]!.autopilot![0]!;
    assert.equal((await merged.run("auto-merge")).code, EXIT.usage);
    const done = await merged.run("auto-merge", "--yes");
    assert.match(done.out, new RegExp(`^Merged ${pass.branch} \\(1 ticket\\(s\\)\\) into main`));
    assert.equal(git(merged.repo, "branch", "--list", pass.branch), "");
    await assert.rejects(merged.run("auto-merge", "--yes"), /No finished or halted autopilot pass on board "app"/);

    const dropped = await board();
    await dropped.run("auto", "calc", "--only", "02", "--wait");
    const head = git(dropped.repo, "rev-parse", "main");
    assert.equal((await dropped.run("auto-discard", "--yes")).code, EXIT.ok);
    assert.equal(git(dropped.repo, "branch", "--list", "auto/*"), "");
    assert.equal(git(dropped.repo, "rev-parse", "main"), head);
  });

  it("stops and resumes a running pass", async () => {
    const { run, daemon } = await board(() => new Promise<void>(() => {}));
    await run("auto", "calc");
    await until(() => daemon.manager.list().some((s) => daemon.manager.canSteer(s.id)));
    assert.match((await run("auto-stop", "--yes")).out, /is stopped/);
    assert.match((await run("auto-resume", "--yes")).out, /is running/);
  });

  it("shows what a delivery would do, and pushes nothing", async () => {
    const { run, id } = await withRun();
    const dry = await run("deliver", id, "--dry-run");
    assert.equal(dry.code, EXIT.ok, dry.err);
    assert.match(dry.out, /^Open pull request\?\n[\s\S]*to origin and open a pull\/merge request against main/);
  });

  it("returns a finished run with notes after a yes, and refuses empty notes", async () => {
    const { run, says, asked, id, daemon } = await withRun();
    const nobody = await run("return", id, "make it clearer");
    assert.equal(nobody.code, EXIT.usage);
    assert.match(nobody.err, /^Return run\?\napp: #\w+ .*\nSend it back with these notes:\nmake it clearer[\s\S]*--yes does it without asking/);
    const dry = await says(true)("return", id, "line one\nline two", "--dry-run", "--json");
    const preview = JSON.parse(dry.out) as Acted;
    assert.deepEqual([dry.code, preview.done, preview.question?.title], [EXIT.ok, false, "Return run?"]);
    assert.match(preview.question!.message, /Send it back with these notes:\nline one\nline two/);
    assert.equal(daemon.manager.get(id)!.state.history.some((s) => s.type === "note"), false);
    assert.match((await says(true)("return", id, "make it clearer")).out, /Returned #/);
    await until(() => daemon.manager.get(id)?.state.history.some((s) => s.type === "note" && s.notes === "make it clearer") ?? false);
    await until(() => daemon.manager.get(id)!.state.status === "succeeded");
    await assert.rejects(run("return", id, "  ", "--yes"), /takes|notes/);
    assert.equal(asked.length, 1);
  });

  it("is not for the agent of a run, also with --yes", async () => {
    const { run, id } = await withRun();
    const before = process.env.AGENT_FAB;
    process.env.AGENT_FAB = "1";
    try {
      for (const args of [["merge", id], ["discard", id], ["new", "x"], ["auto-merge"]]) await assert.rejects(run(...args, "--yes"), /agent of a run/);
    } finally {
      if (before === undefined) delete process.env.AGENT_FAB;
      else process.env.AGENT_FAB = before;
    }
  });

  it("refuses wrong arguments", () => {
    const wrong = [
      ["merge"], ["merge", "a", "b"], ["merge", "a", "--yes", "--dry-run"], ["merge", "a", "--delivered"], ["discard", "a", "--text", "x"],
      ["answer", "a"], ["answer", "a", "b", "c"], ["steer", "a"], ["steer", "a", " "], ["steer", "a", "two", "words"], ["new"], ["new", "two", "words"], ["auto-stop", "a", "b"],
      ["return"], ["return", "a"], ["return", "a", " "], ["return", "a", "two", "words"],
    ];
    for (const args of wrong) assert.throws(() => parseCli(args), args.join(" "));
    assert.equal((parseCli(["answer", "#a", "--text", "free"]) as { run: string }).run, "a");
  });
});
