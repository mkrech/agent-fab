// When the ground under a run in a box is gone (the gateway, Docker, the box), with the box for the
// tests: the run is interrupted, goes on once by itself, and what a daemon that died left is cleaned
// up. How the real provider notices it is in openshell-box.test.ts.

import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { AutoPilot, formatPass } from "../src/board/auto.ts";
import { RunManager } from "../src/board/manager.ts";
import { formatRun } from "../src/control/board-tools.ts";
import { summarizeRun } from "../src/control/protocol.ts";
import type { AgentBackend, RunState } from "../src/engine/types.ts";
import type { Sandbox } from "../src/exec/sandbox.ts";
import { statusLine } from "../src/tui/run-status.ts";
import { type TestBox, createTestBox } from "./box.ts";
import { git, makeRepo, strip, waitFor } from "./helpers.ts";

const managers: RunManager[] = [];
after(async () => {
  for (const m of managers) await m.shutdown().catch(() => {});
});

const WORKFLOW = `digraph Mini {
  graph [goal="{{ inputs.task }}"]
  start [shape=Mdiamond] exit [shape=Msquare]
  implement [prompt="Build {{ goal }}", thread_id="main", fidelity="full"]
  check [script="echo checked >> checks.txt; until [ ! -e hold ]; do sleep 0.02; done"]
  start -> implement
  implement -> check
  check -> exit
}`;

const REPO_FILES = {
  ".board/check.sh": "true\n",
  ".board/workflows/mini.dot": WORKFLOW,
  ".board/workflows/implement-ticket.dot": WORKFLOW.replace("inputs.task", "inputs.ticket"),
  ".scratch/feat/issues/01-one.md": "# 01: One\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n\n- [ ] done\n",
};

/** An agent whose turn is a shell script in the box; it fails when that does */
function scripted(script: (turn: number) => string): AgentBackend & { turns: number; resumed: (string | undefined)[] } {
  const backend = {
    id: "fake",
    turns: 0,
    resumed: [] as (string | undefined)[],
    async openSession(options: { resume?: string }, sandbox?: Sandbox) {
      backend.resumed.push(options.resume);
      let proc: ReturnType<Sandbox["spawn"]> | undefined;
      return {
        resume: "session-1",
        resumed: options.resume !== undefined,
        async prompt() {
          proc = sandbox!.spawn("sh", ["-c", script(++backend.turns)], { stdin: "none" });
          const { code } = await proc.exit;
          if (code !== 0) throw new Error("the agent exited");
          return { text: "done", aborted: false };
        },
        async steer() {},
        async followUp() {},
        abort: async () => proc?.stop(),
        close: async () => proc?.stop(),
      };
    },
  };
  return backend;
}

function manager(repo: string, box: TestBox, backend: AgentBackend): RunManager {
  const m = new RunManager({ repo, backends: [backend], checkModel: async () => {}, killGraceMs: 200, sandboxProvider: box });
  managers.push(m);
  return m;
}

const start = (m: RunManager) => m.createRun(join(m.repo, ".board", "workflows", "mini.dot"), "Task", { task: "Task" });
const stages = ({ history }: RunState) => history.map(({ nodeId, status }) => `${nodeId} ${status}`);
const WORKS = "echo turn >> work.txt; touch working; sleep 60";

async function working(box: TestBox, { id }: RunState, file = "working"): Promise<void> {
  await waitFor(() => existsSync(join(box.work(id), file)), `${file} is there`);
  rmSync(join(box.work(id), file));
}

/** A run whose agent works in its first turns and is done in the one after them */
async function working1(turns = 1) {
  const repo = makeRepo(REPO_FILES);
  const box = createTestBox();
  const backend = scripted((turn) => (turn <= turns ? WORKS : "echo done >> work.txt"));
  const m = manager(repo, box, backend);
  const state = await start(m);
  await working(box, state);
  return { repo, box, backend, m, state };
}

describe("a run whose box is lost", () => {
  it("is interrupted in an agent stage, starts no further stage on it, and goes on once by itself with its files and session", async () => {
    const { repo, box, backend, m, state } = await working1();
    const seen: string[] = [];
    m.subscribe(() => seen.push(`${state.status}: ${state.error ?? ""}`));
    box.loseGround(state.id, "Docker does not answer");
    await waitFor(() => state.status === "succeeded", "the run goes on and ends");
    assert.ok(seen.some((line) => /^interrupted: .*Docker does not answer/.test(line)), seen.join("\n"));
    assert.deepEqual(stages(state), ["start succeeded", "implement cancelled", "implement succeeded", "check succeeded", "exit succeeded"]);
    assert.match(state.history[1]!.error ?? "", /Docker does not answer/);
    assert.equal(git(repo, "show", `${state.branch}:work.txt`), "turn\ndone");
    assert.deepEqual(backend.resumed, [undefined, "session-1"]);
    assert.equal(state.error, undefined);
    assert.equal(state.lost, undefined);
    assert.equal(state.resumes, 1);
  });

  it("is interrupted in a command stage, too", async () => {
    const box = createTestBox();
    const m = manager(makeRepo(REPO_FILES), box, scripted(() => "touch hold"));
    const state = await start(m);
    await waitFor(() => existsSync(join(box.work(state.id), "checks.txt")), "the check works");
    box.loseGround(state.id);
    rmSync(join(box.work(state.id), "hold"));
    await waitFor(() => state.status === "succeeded", "the run goes on and ends");
    assert.deepEqual(stages(state).slice(1), ["implement succeeded", "check cancelled", "check succeeded", "exit succeeded"]);
    await m.get(state.id)?.finished;
  });

  it("waits for r when it is lost again before a stage ended, and gets a new try after one", async () => {
    const { box, m, state } = await working1(3);
    box.loseGround(state.id);
    await working(box, state);
    box.loseGround(state.id, "the gateway does not answer");
    await waitFor(() => state.status === "interrupted" && !m.recovering(state.id), "it waits");
    assert.match(state.error ?? "", /the gateway does not answer.*lost again.*resume with r/s);
    assert.match(strip(statusLine(state, Date.now())), /interrupted at implement.*the gateway does not answer/);
    assert.match(formatRun(summarizeRun(state), false).join("\n"), /the gateway does not answer/);
    assert.equal(m.resumeBlocker(state.id), undefined);
    await m.resume(state.id);
    await working(box, state);
    box.loseGround(state.id);
    await waitFor(() => state.status === "interrupted" && !m.recovering(state.id), "it waits again");
    writeFileSync(join(box.work(state.id), "hold"), "");
    await m.resume(state.id);
    await waitFor(() => existsSync(join(box.work(state.id), "checks.txt")), "the check works");
    box.loseGround(state.id);
    rmSync(join(box.work(state.id), "hold"));
    await waitFor(() => state.status === "succeeded", "a stage had ended, so it went on by itself");
  });

  it("waits for r with both reasons when nothing can be started again, also after a restart of the daemon", async () => {
    const { repo, box, backend, m, state } = await working1();
    box.unavailable = async () => "Colima does not start";
    box.loseGround(state.id, "the gateway does not answer");
    await waitFor(() => state.status === "interrupted" && !m.recovering(state.id), "it waits");
    assert.match(state.error ?? "", /the gateway does not answer.*Colima does not start.*resume with r/s);
    assert.deepEqual(box.stoppedLeft, [state.id], "nothing works on in a box that came back meanwhile");
    await m.shutdown();

    const second = manager(repo, box, backend);
    second.loadPersisted();
    const again = second.get(state.id)!.state;
    assert.match(again.error ?? "", /the gateway does not answer/);
    box.unavailable = async () => undefined;
    await second.resume(state.id);
    await waitFor(() => again.status === "succeeded", "it goes on");
  });

  it("stays cancelled when the person cancelled it, and is left alone by a daemon that stops", async () => {
    const { box, m, state } = await working1();
    const cancelling = m.cancel(state.id);
    box.loseGround(state.id);
    await cancelling;
    assert.equal(state.status, "cancelled");
    assert.equal(m.recovering(state.id), false);

    const other = await working1();
    const stopping = other.m.shutdown();
    other.box.loseGround(other.state.id);
    await stopping;
    assert.equal(other.state.status, "interrupted");
    assert.equal(other.box.opened.length, 1);
  });

  it("does not start again when it is cancelled while the box is being started, and can be resumed by hand", async () => {
    const { box, m, state } = await working1();
    const gate = Promise.withResolvers<void>();
    let asked = false;
    box.unavailable = async () => {
      asked = true;
      await gate.promise;
      return undefined;
    };
    box.loseGround(state.id);
    await waitFor(() => asked, "it is about to go on");
    await m.cancel(state.id);
    assert.equal(state.status, "cancelled");
    const seen = new Set<string>();
    m.subscribe(() => seen.add(state.status));
    gate.resolve();
    await waitFor(() => !m.recovering(state.id), "the try ends");
    assert.deepEqual([...seen], ["cancelled"]);
    assert.equal(state.resumes, undefined);
    assert.equal(box.opened.length, 1);
    await m.resume(state.id);
    await waitFor(() => state.status === "succeeded", "it goes on");
  });

  it("waits for r at once, also when what was left in its box cannot be stopped", async () => {
    const { box, m, state } = await working1();
    const gate = Promise.withResolvers<void>();
    box.stopLeft = () => gate.promise;
    box.unavailable = async () => "Colima does not start";
    box.loseGround(state.id);
    await waitFor(() => state.status === "interrupted" && !m.recovering(state.id), "it waits");
    const saved = JSON.parse(readFileSync(join(m.repo, ".board", "runs", `${state.id}.json`), "utf8")) as RunState;
    assert.match(saved.error ?? "", /Colima does not start/);
    gate.resolve();
  });

  it("opens its box for one diff while it waits, not for each", async () => {
    const { box, m, state } = await working1();
    let there = false;
    box.unavailable = async () => (there ? undefined : "Colima does not start");
    box.loseGround(state.id);
    await waitFor(() => state.status === "interrupted" && !m.recovering(state.id), "it waits");
    there = true;
    assert.match(await m.diff(state.id), /turn/);
    const opened = box.opened.length;
    await waitFor(() => !box.live.has(state.id), "the box is closed");
    assert.match(await m.diff(state.id), /turn/);
    assert.equal(box.opened.length, opened);
  });

  it("keeps the reason when the daemon stops while the loss is ending", async () => {
    const { box, m, state } = await working1();
    box.loseGround(state.id, "Docker does not answer");
    await m.shutdown();
    assert.equal(state.status, "interrupted");
    assert.match(state.error ?? "", /Docker does not answer/);
  });

  it("is not lost when only the work in it failed", async () => {
    const box = createTestBox();
    const m = manager(makeRepo(REPO_FILES), box, scripted(() => "exit 3"));
    const state = await start(m);
    await waitFor(() => state.status !== "running", "the run ends");
    assert.equal(stages(state)[1], "implement failed");
  });
});

describe("an autopilot pass whose run lost its box", () => {
  const MIN = 60_000;
  async function pass(turns: number) {
    const repo = makeRepo(REPO_FILES);
    const box = createTestBox();
    const ticket = ".scratch/feat/issues/01-one.md";
    const m = manager(repo, box, scripted((turn) => (turn <= turns ? WORKS : `sed -i.old s/ready-for-agent/resolved/ ${ticket}; rm ${ticket}.old`)));
    let now = Date.parse("2026-12-31T08:00:00Z");
    const pilot = new AutoPilot(m, { now: () => now });
    m.subscribe(() => pilot.poke());
    const { id } = await pilot.start("feat");
    await waitFor(() => m.list().length === 1, "the run is there");
    const state = m.list()[0]!;
    await working(box, state);
    return { box, m, pilot, state, id, pass: () => pilot.get(id)!, wait: (minutes: number) => ((now += minutes * MIN), pilot.poke()), now: () => now };
  }

  it("goes on with a run that went on by itself, without waiting", async () => {
    const { box, state, pass: current } = await pass(1);
    const retries: unknown[] = [];
    box.loseGround(state.id);
    await waitFor(() => (retries.push(current().retry), current().status !== "running"), "the pass ends");
    assert.equal(current().status, "finished", current().reason);
    assert.deepEqual(retries.filter(Boolean), []);
  });

  it("waits 5 and then 15 minutes when the box cannot be started again, and then goes on", async () => {
    const { box, state, pass: current, wait, now } = await pass(1);
    box.unavailable = async () => "Colima does not start";
    box.loseGround(state.id, "Docker does not answer");
    await waitFor(() => current().retry !== undefined, "the pass waits");
    assert.equal(current().status, "running");
    assert.equal(current().retry!.at, now() + 5 * MIN);
    assert.equal(current().retry!.lost, true);
    assert.match(current().retry!.error, /Docker does not answer/);
    assert.match(formatPass(current()).join("\n"), /waiting for the box: .*Docker does not answer/);
    wait(5);
    await waitFor(() => current().retry?.failures === 2, "the second wait");
    assert.equal(current().retry!.at, now() + 15 * MIN);
    assert.equal(current().status, "running");
    box.unavailable = async () => undefined;
    wait(15);
    await waitFor(() => current().status !== "running", "the pass ends");
    assert.equal(current().status, "finished", current().reason);
  });

  it("halts when the run can never go on, instead of trying until its deadline", async () => {
    const { box, state, pass: current, wait } = await pass(1);
    box.unavailable = async () => "Colima does not start";
    box.loseGround(state.id);
    await waitFor(() => current().retry !== undefined, "the pass waits");
    box.unavailable = async () => undefined;
    box.lose(state.id);
    wait(5);
    await waitFor(() => current().status !== "running" || current().retry?.failures === 2, "the try ends");
    assert.equal(current().status, "halted");
    assert.match(current().reason ?? "", /lost its box.*could not be resumed.*is gone/);
  });

  it("does not leave a run working that a stopped pass was just resuming", async () => {
    const { box, pilot, state, id, pass: current, wait } = await pass(2);
    box.unavailable = async () => "Colima does not start";
    box.loseGround(state.id);
    await waitFor(() => current().retry !== undefined, "the pass waits");
    const gate = Promise.withResolvers<void>();
    let asked = false;
    box.unavailable = async () => {
      asked = true;
      await gate.promise;
      return undefined;
    };
    wait(5);
    await waitFor(() => asked, "the pass resumes the run");
    await pilot.stop(id);
    gate.resolve();
    await waitFor(() => state.status === "cancelled", "the run ends");
    assert.equal(current().status, "stopped");
  });

  it("does not resume a run that lost its box once the pass is stopped", async () => {
    const { box, m, pilot, state, id, pass: current } = await pass(1);
    const gate = Promise.withResolvers<void>();
    box.unavailable = async () => {
      await gate.promise;
      return undefined;
    };
    box.loseGround(state.id);
    await waitFor(() => m.recovering(state.id), "the run is about to go on by itself");
    await pilot.stop(id);
    gate.resolve();
    await waitFor(() => !m.recovering(state.id) && state.status !== "interrupted", "the run ends");
    assert.equal(state.status, "cancelled");
    assert.equal(current().status, "stopped");
    assert.equal(state.error, undefined);
  });
});

describe("what a daemon that died left behind", () => {
  it("is stopped at the next start, and boxes of runs that are gone are looked for once", async () => {
    const { repo, box, backend, m, state } = await working1();
    await m.shutdown();
    const second = manager(repo, box, backend);
    second.loadPersisted();
    await second.checkBoxes();
    assert.deepEqual(box.stoppedLeft, [state.id]);
    // the first box of the board before had looked already
    const asked = box.askedLeft.at(-1)!;
    assert.equal(asked.repo, repo);
    assert.equal(asked.isKnown(state.id), true);
    assert.equal(asked.isKnown("deleted"), false);
    // a run file that is there, readable or not, is a run
    writeFileSync(join(repo, ".board", "runs", "broken.json"), "{");
    assert.equal(asked.isKnown("broken"), true);
    const times = box.askedLeft.length;
    const again = second.get(state.id)!.state;
    await second.resume(state.id);
    await waitFor(() => again.status === "succeeded", "it goes on");
    assert.equal(box.askedLeft.length, times);
  });

  it("is looked for when the first box opens, if nothing could be asked at the start", async () => {
    const box = createTestBox();
    let there = false;
    const removeLeft = box.removeLeft!.bind(box);
    box.removeLeft = async (options) => there && removeLeft(options);
    const m = manager(makeRepo(REPO_FILES), box, scripted(() => "true"));
    await m.checkBoxes();
    assert.equal(box.askedLeft.length, 0);
    there = true;
    const state = await start(m);
    await waitFor(() => state.status === "succeeded" && box.askedLeft.length === 1, "it is looked for");
  });

  it("is looked for again when the first box opens while a look at the start could not ask", async () => {
    const box = createTestBox();
    const gate = Promise.withResolvers<void>();
    let calls = 0;
    const removeLeft = box.removeLeft!.bind(box);
    box.removeLeft = async (options) => {
      calls++;
      if (calls === 1) {
        await gate.promise;
        return false;
      }
      return removeLeft(options);
    };
    const m = manager(makeRepo(REPO_FILES), box, scripted(() => "true"));
    const checking = m.checkBoxes();
    await waitFor(() => calls === 1, "the look at the start runs");
    const state = await start(m);
    await waitFor(() => state.status === "succeeded", "the run ends");
    gate.resolve();
    await checking;
    await waitFor(() => calls === 2, "the box that opened asks again", 1000);
    assert.equal(box.askedLeft.length, 1);
  });

  it("is stopped before an opening that comes at the same time", async () => {
    const { repo, box, backend, m, state } = await working1();
    await m.shutdown();
    const second = manager(repo, box, backend);
    second.loadPersisted();
    const stopped = Promise.withResolvers<void>();
    box.stopLeft = () => stopped.promise;
    const opened = box.opened.length;
    const checking = second.checkBoxes();
    await second.resume(state.id);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(box.opened.length, opened, "the run waits");
    stopped.resolve();
    await checking;
    await waitFor(() => second.get(state.id)!.state.status === "succeeded", "it goes on");
    assert.match(readFileSync(join(box.work(state.id), "work.txt"), "utf8"), /done/);
  });
});
