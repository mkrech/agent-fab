// A run's sandbox is open only while something works in it: its runner, or git for a diff or a commit,
// and never twice at a time. A runner always opens its own. Counted with the test box.

import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { AutoPilot } from "../src/board/auto.ts";
import { RunManager } from "../src/board/manager.ts";
import { type AgentBackend, ModelError, type RunState } from "../src/engine/types.ts";
import type { Sandbox, SandboxProvider } from "../src/exec/sandbox.ts";
import { type TestBox, createTestBox, writeByHand } from "./box.ts";
import { SKIP_IN_SANDBOX } from "./in-sandbox.ts";
import { git, makeRepo, waitFor } from "./helpers.ts";

const managers: RunManager[] = [];
after(async () => {
  for (const m of managers) await m.shutdown().catch(() => {});
});

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// the agent's session stays open until the end of the run (fidelity=full), so the runner still closes
// it when the run has ended; the command after it shows whether the sandbox works until then
const WORKFLOW = `digraph Mini {
  graph [goal="{{ inputs.task }}"]
  start [shape=Mdiamond] exit [shape=Msquare]
  implement [prompt="Build {{ goal }}", thread_id="main", fidelity="full"]
  check [script="sleep 0.2; echo checked >> checks.txt"]
  start -> implement -> check -> exit
}`;

const FAILING = `digraph Failing {
  graph [goal="{{ inputs.task }}"]
  start [shape=Mdiamond] exit [shape=Msquare]
  check [script="exit 1"]
  start -> check
  check -> exit [condition="outcome=succeeded"]
}`;

const UPDATE = `digraph Update {
  graph [goal="Update", update=true]
  start [shape=Mdiamond] exit [shape=Msquare]
  merge_base [shape=parallelogram, script="git -c user.name=t -c user.email=t@t merge --no-edit main && sleep 0.2 && echo updated > updated.txt"]
  start -> merge_base -> exit
}`;

const TICKET = "# 01: Add\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n\n- [ ] done\n";

const REPO_FILES = {
  "README.md": "# app\n",
  ".board/check.sh": "true\n",
  ".board/workflows/mini.dot": WORKFLOW,
  ".board/workflows/implement-ticket.dot": WORKFLOW.replace("inputs.task", "inputs.ticket"),
  ".board/workflows/failing.dot": FAILING,
  ".board/workflows/lib/update.dot": UPDATE,
  ".scratch/feat/issues/01-add.md": TICKET,
};

interface CountingProvider extends TestBox {
  /** The most that were open at the same time */
  most: number;
  /** How many were opened in all */
  total: number;
  /** Makes the next opening fail */
  failNext?: string;
  /** The next git command waits until this file exists */
  holdGit?: string;
}

/** The test box, which takes a moment to open and to close; `live` has an opening from its call until it is closed */
function countingProvider(closeMs = 30): CountingProvider {
  const box = createTestBox({ id: "counting" });
  const provider: CountingProvider = {
    ...box,
    live: new Set(),
    most: 0,
    total: 0,
    async open(run): Promise<Sandbox> {
      const name = `${run.id}#${++provider.total}`;
      provider.live.add(name);
      provider.most = Math.max(provider.most, provider.live.size);
      await sleep(30);
      if (provider.failNext) {
        const why = provider.failNext;
        delete provider.failNext;
        provider.live.delete(name);
        throw new Error(why);
      }
      const inner = await box.open(run);
      return {
        ...inner,
        spawn(command, args, spawnOptions) {
          const hold = command === "git" ? provider.holdGit : undefined;
          if (hold) delete provider.holdGit;
          return hold
            ? inner.spawn("/bin/sh", ["-c", 'until [ -e "$0" ]; do sleep 0.02; done; exec git "$@"', hold, ...args], spawnOptions)
            : inner.spawn(command, args, spawnOptions);
        },
        async stopAll() {
          await inner.stopAll!();
          await sleep(closeMs);
          provider.live.delete(name);
        },
      };
    },
  };
  return provider;
}

/** An agent that appends to work.txt; its session takes closeMs to close, like a real one */
function agent(options: { closeMs?: number; prompt?: (cwd: string, turn: number, signal: Promise<void>) => Promise<void> | void } = {}): AgentBackend {
  let turn = 0;
  return {
    id: "fake",
    async openSession(session) {
      let abort: () => void = () => {};
      const aborted = new Promise<void>((resolve) => (abort = resolve));
      return {
        async prompt() {
          turn++;
          writeFileSync(join(session.cwd, "work.txt"), `turn ${turn}\n`);
          await options.prompt?.(session.cwd, turn, aborted);
          return { text: "done", aborted: false };
        },
        async steer() {},
        async followUp() {},
        async abort() {
          abort();
        },
        async close() {
          abort();
          await sleep(options.closeMs ?? 0);
        },
      };
    },
  };
}

function manager(repo: string, provider: SandboxProvider, backend: AgentBackend): RunManager {
  const m = new RunManager({ repo, backends: [backend], checkModel: async () => {}, killGraceMs: 200, sandboxProvider: provider });
  managers.push(m);
  return m;
}

const workflowPath = (repo: string, name = "mini") => join(repo, ".board", "workflows", `${name}.dot`);

const isOver = (state: RunState) => state.status !== "running" && state.status !== "waiting";

async function startRun(m: RunManager, name = "mini"): Promise<RunState> {
  return m.createRun(workflowPath(m.repo, name), "Task", { task: "Task" });
}

/** Do this once, in the very moment the run gets that status: its old runner is still closing its sessions */
function atOnce(m: RunManager, state: RunState, status: RunState["status"], act: () => Promise<unknown>): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const off = m.subscribe(() => {
      if (state.status !== status) return;
      off();
      act().then(resolve, reject);
    });
  });
}

/** Closed a few seconds later at most, and never more than one was open at the same time */
async function assertClosed(provider: CountingProvider, what: string): Promise<void> {
  await waitFor(() => provider.live.size === 0, `${what}: still open: ${[...provider.live].join(", ")}`, 5_000);
  assert.equal(provider.most, 1, `${what}: most sandboxes open at a time`);
}

describe("a run opens sandboxes only while something works in them", { skip: SKIP_IN_SANDBOX }, () => {
  it("closes it when the run succeeded, and again after its diff was looked at", async () => {
    const provider = countingProvider();
    const m = manager(makeRepo(REPO_FILES), provider, agent({ closeMs: 50 }));
    const state = await startRun(m);
    await waitFor(() => provider.live.size === 1, "open while the run works");
    await waitFor(() => isOver(state), "the run ends");
    assert.equal(state.status, "succeeded", state.error);
    await assertClosed(provider, "after the end");

    writeByHand(provider, state, "hand.txt");
    assert.match(await m.diff(state.id), /\+by hand/);
    await assertClosed(provider, "after a diff");
    const opened = provider.total;
    assert.match(await m.diff(state.id), /\+by hand/);
    assert.equal(provider.total, opened, "a diff without open changes opens none");
  });

  it("closes it when the run failed, failed on a model error or was cancelled", async () => {
    const provider = countingProvider();
    const failing = manager(makeRepo(REPO_FILES), provider, agent());
    const failed = await startRun(failing, "failing");
    await waitFor(() => isOver(failed), "the run fails");
    assert.equal(failed.status, "failed");
    await assertClosed(provider, "after a failure");

    const noModel = manager(makeRepo(REPO_FILES), provider, agent({
      prompt: () => {
        throw new ModelError("quota used up");
      },
    }));
    const modelError = await startRun(noModel);
    await waitFor(() => isOver(modelError), "the run fails on a model error");
    assert.equal(modelError.modelError, true);
    await assertClosed(provider, "after a model error");

    const hanging = manager(makeRepo(REPO_FILES), provider, agent({ prompt: (_cwd, _turn, aborted) => aborted }));
    const cancelled = await startRun(hanging);
    await waitFor(() => provider.live.size === 1, "open while the agent works");
    await hanging.cancel(cancelled.id);
    assert.equal(cancelled.status, "cancelled");
    await assertClosed(provider, "after cancelling");
  });

  it("returning a run right after its end works in a sandbox of its own, which the old runner does not close", async () => {
    const provider = countingProvider();
    const m = manager(makeRepo(REPO_FILES), provider, agent({ closeMs: 300 }));
    const state = await startRun(m);
    await atOnce(m, state, "succeeded", () => m.returnRun(state.id, "once more"));
    await waitFor(() => isOver(state), "the returned run ends");
    assert.equal(state.status, "succeeded", state.error);
    assert.equal(readFileSync(join(provider.work(state.id), "checks.txt"), "utf8"), "checked\nchecked\n");
    assert.equal(git(provider.work(state.id), "status", "--porcelain"), "", "the last checkpoint was committed");
    await assertClosed(provider, "after the return");
  });

  it("updating a run right after its end works in a sandbox of its own, which the old runner does not close", async () => {
    const provider = countingProvider();
    const repo = makeRepo(REPO_FILES);
    const m = manager(repo, provider, agent({ closeMs: 300 }));
    const state = await startRun(m);
    writeFileSync(join(repo, "main.txt"), "main moved\n");
    git(repo, "add", "main.txt");
    git(repo, "commit", "-qm", "main moves");
    await atOnce(m, state, "succeeded", () => m.update(state.id));
    await waitFor(() => isOver(state), "the updated run ends");
    assert.equal(state.status, "succeeded", state.error);
    assert.equal(readFileSync(join(provider.work(state.id), "main.txt"), "utf8"), "main moved\n");
    assert.equal(readFileSync(join(provider.work(state.id), "updated.txt"), "utf8"), "updated\n");
    await assertClosed(provider, "after the update");
  });

  it("resuming a run in the moment it was cancelled opens the next sandbox after the old one closed", async () => {
    const provider = countingProvider(800);
    let cancelReturned: () => void = () => {};
    const cancelled = new Promise<void>((resolve) => (cancelReturned = resolve));
    // the first turn hangs until it is cancelled, the second until cancel has returned
    const prompt = (_cwd: string, turn: number, aborted: Promise<void>) => (turn === 1 ? aborted : Promise.race([cancelled, sleep(3000)]));
    const m = manager(makeRepo(REPO_FILES), provider, agent({ prompt }));
    const state = await startRun(m);
    await waitFor(() => m.canSteer(state.id), "the agent works");
    const resumed = atOnce(m, state, "cancelled", () => m.resume(state.id));
    await Promise.all([m.cancel(state.id), resumed]);
    assert.equal(isOver(state), false, "cancel waited for the cancelled runner, not for the resumed one");
    cancelReturned();
    await waitFor(() => isOver(state), "the resumed run ends");
    assert.equal(state.status, "succeeded", state.error);
    assert.equal(readFileSync(join(provider.work(state.id), "checks.txt"), "utf8"), "checked\n");
    await assertClosed(provider, "after the resume");
  });

  it("a diff beside a working agent does not prepare the private home again under it", async () => {
    const provider = countingProvider();
    let prepared = 0;
    let working = false;
    let release: () => void = () => {};
    const released = new Promise<void>((resolve) => (release = resolve));
    const backend: AgentBackend = {
      ...agent({
        prompt: () => {
          working = true;
          return released;
        },
      }),
      prepareSandbox: () => {
        prepared++;
      },
    };
    const m = manager(makeRepo(REPO_FILES), provider, backend);
    const state = await startRun(m);
    await waitFor(() => working, "the agent works");
    assert.equal(prepared, 1);
    assert.match(await m.diff(state.id), /turn 1/);
    assert.equal(prepared, 1, "the agent's settings files are not replaced while it works");
    release();
    await waitFor(() => isOver(state), "the run ends");
    assert.equal(state.status, "succeeded", state.error);
    await assertClosed(provider, "after the end");
  });

  it("the end of a run leaves the sandbox to a diff that still works in it", async () => {
    const provider = countingProvider();
    const repo = makeRepo(REPO_FILES);
    const m = manager(repo, provider, agent({ closeMs: 200 }));
    const state = await startRun(m);
    const go = join(dirname(repo), "go");
    const diff = atOnce(m, state, "succeeded", () => {
      provider.holdGit = go;
      return m.diff(state.id);
    });
    await waitFor(() => isOver(state), "the run ends");
    await m.get(state.id)!.finished;
    assert.equal(provider.live.size, 1, "the diff still works in it");
    writeFileSync(go, "");
    assert.match(String(await diff), /\+turn 1/);
    assert.equal(provider.total, 1, "the diff shared the runner's sandbox");
    await assertClosed(provider, "after the diff");
  });

  it("a return beside a diff waits until the diff is done, and opens its own sandbox then", async () => {
    const provider = countingProvider();
    const repo = makeRepo(REPO_FILES);
    const m = manager(repo, provider, agent());
    const state = await startRun(m);
    await waitFor(() => isOver(state), "the run ends");
    await assertClosed(provider, "after the end");
    const go = join(dirname(repo), "go");
    writeByHand(provider, state, "hand.txt");
    provider.holdGit = go;
    const diff = m.diff(state.id);
    await waitFor(() => provider.holdGit === undefined, "the diff works");
    const diffOpened = provider.total;
    await m.returnRun(state.id, "once more");
    await sleep(100);
    assert.equal(provider.total, diffOpened, "the returned run waits for the diff");
    writeFileSync(go, "");
    assert.match(await diff, /diff --git a\/work\.txt/);
    await waitFor(() => isOver(state), "the returned run ends");
    assert.equal(state.status, "succeeded", state.error);
    assert.equal(provider.total, diffOpened + 1, "the returned run does not share the diff's sandbox");
    await assertClosed(provider, "after the return");
  });

  it("a return does not work in the ended runner's sandbox that a diff keeps open", async () => {
    const provider = countingProvider();
    const repo = makeRepo(REPO_FILES);
    const m = manager(repo, provider, agent());
    const state = await startRun(m);
    const go = join(dirname(repo), "go");
    const diff = atOnce(m, state, "succeeded", () => {
      provider.holdGit = go;
      return m.diff(state.id);
    });
    await waitFor(() => isOver(state), "the run ends");
    await m.get(state.id)!.finished;
    assert.equal(provider.total, 1, "the diff shares the runner's sandbox");
    await m.returnRun(state.id, "once more");
    writeFileSync(go, "");
    await diff;
    await waitFor(() => provider.total === 2, "the returned run opens its own sandbox");
    await waitFor(() => isOver(state), "the returned run ends");
    assert.equal(state.status, "succeeded", state.error);
    await assertClosed(provider, "after the return");
  });

  it("merge, a merge that is refused, and discard leave none open", async () => {
    const provider = countingProvider();
    const repo = makeRepo(REPO_FILES);
    const m = manager(repo, provider, agent({ closeMs: 100 }));
    const merged = await startRun(m);
    await atOnce(m, merged, "succeeded", () => m.merge(merged.id));
    assert.equal(readFileSync(join(repo, "work.txt"), "utf8"), "turn 1\n");
    assert.deepEqual(provider.removed, [merged.id]);
    await assertClosed(provider, "after the merge");

    const conflicting = await startRun(m);
    await waitFor(() => isOver(conflicting), "the second run ends");
    writeFileSync(join(repo, "work.txt"), "something else\n");
    git(repo, "commit", "-qam", "main changes the same line");
    await assert.rejects(m.merge(conflicting.id), /conflict/i);
    await assertClosed(provider, "after a refused merge");

    const diff = m.diff(conflicting.id).catch(() => "");
    await m.discard(conflicting.id);
    assert.equal(git(repo, "branch", "--list", conflicting.branch), "");
    assert.deepEqual(provider.removed, [merged.id, conflicting.id]);
    assert.equal(provider.live.size, 0, "discard waits until the sandbox is closed");
    await diff;
    await assertClosed(provider, "after a discard");
  });

  it("tries again after a sandbox could not be opened", async () => {
    const provider = countingProvider();
    const m = manager(makeRepo(REPO_FILES), provider, agent());
    const state = await startRun(m);
    await waitFor(() => isOver(state), "the run ends");
    await assertClosed(provider, "after the end");
    writeByHand(provider, state, "hand.txt");
    provider.failNext = "no memory left";
    await assert.rejects(m.diff(state.id), /no memory left/);
    assert.match(await m.diff(state.id), /\+by hand/);
    await assertClosed(provider, "after the second try");
  });

  it("refuses a sandbox once shutdown has begun, and closes one whose git command hangs", async () => {
    const provider = countingProvider(80);
    const repo = makeRepo(REPO_FILES);
    const m = manager(repo, provider, agent());
    const state = await startRun(m);
    await waitFor(() => isOver(state), "the run ends");
    await assertClosed(provider, "after the end");
    const go = join(dirname(repo), "go");
    writeByHand(provider, state, "hand.txt");
    provider.holdGit = go;
    const held = m.diff(state.id).catch(() => "");
    await waitFor(() => provider.holdGit === undefined, "the first diff works in its sandbox");
    const opened = provider.total;
    const shutdown = m.shutdown();
    await sleep(5); // the first sandbox is closing now, so a second diff would wait for it and open a new one
    await assert.rejects(m.diff(state.id), /stopping/i);
    await shutdown;
    assert.equal(provider.live.size, 0, "no sandbox is open when shutdown is done");
    assert.equal(provider.total, opened, "no new sandbox was opened after shutdown began");
    await held;
  });

  it("shutdown closes a sandbox that is about to open", async () => {
    const provider = countingProvider();
    const m = manager(makeRepo(REPO_FILES), provider, agent());
    const state = await startRun(m);
    await waitFor(() => isOver(state), "the run ends");
    await assertClosed(provider, "after the end");
    writeByHand(provider, state, "hand.txt");
    const diff = m.diff(state.id).catch(() => "");
    await waitFor(() => provider.live.size === 1, "a sandbox is about to open");
    await m.shutdown();
    assert.equal(provider.live.size, 0, "the sandbox about to open was closed before shutdown was done");
    await diff;
  });

  it("cancelling a run ends an opening that is still waiting and keeps no sandbox", { timeout: 10_000 }, async () => {
    let asked = false;
    const provider: SandboxProvider = {
      id: "waiting",
      keepsFiles: true,
      async exists() {
        return true;
      },
      async unavailable() {
        return undefined;
      },
      open(run) {
        asked = true;
        return new Promise((_, reject) => {
          if (run.signal?.aborted) reject(new Error("The sandbox was stopped"));
          else run.signal?.addEventListener("abort", () => reject(new Error("The sandbox was stopped")), { once: true });
        });
      },
      async remove() {},
    };
    const m = manager(makeRepo(REPO_FILES), provider, agent());
    const state = await startRun(m);
    await waitFor(() => asked, "the provider is asked for a sandbox");
    const started = Date.now();
    await m.cancel(state.id);
    assert.ok(Date.now() - started < 2_000, "cancel ended the waiting opening");
    await waitFor(() => state.status === "cancelled", "the run is cancelled");
  });

  it("a diff waiting for a closing sandbox opens none when shutdown begins meanwhile", async () => {
    const provider = countingProvider(100);
    const repo = makeRepo(REPO_FILES);
    // the second run waits until it is cancelled, so shutdown stays busy with its cancel for a moment
    const m = manager(repo, provider, agent({ prompt: (_cwd, turn, aborted) => (turn === 2 ? aborted : undefined) }));
    const state = await startRun(m);
    await waitFor(() => isOver(state), "the first run ends");
    await assertClosed(provider, "after the end");
    const active = await startRun(m);
    await waitFor(() => m.canSteer(active.id), "the second run works");
    writeByHand(provider, state, "hand.txt");
    assert.match(await m.diff(state.id), /\+by hand/);
    const opened = provider.total;
    writeByHand(provider, state, "hand.txt", "by hand again\n");
    // this sandbox is still closing; a diff asked for now waits for it
    const waiting = m.diff(state.id);
    const shutdown = m.shutdown();
    await assert.rejects(waiting, /stopping/i);
    await shutdown;
    assert.equal(provider.total, opened, "no sandbox was opened after shutdown began");
    assert.equal(provider.live.size, 0, "no sandbox is open when shutdown is done");
  });

  it("a pass of the autopilot has the sandbox of one run at most, and none at its end", async () => {
    const provider = countingProvider();
    const repo = makeRepo(REPO_FILES);
    const second = ".scratch/feat/issues/02-more.md";
    writeFileSync(join(repo, second), TICKET.replace("01: Add", "02: More"));
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "second ticket");
    const resolve = (cwd: string, turn: number) => {
      const path = join(cwd, turn === 1 ? ".scratch/feat/issues/01-add.md" : second);
      writeFileSync(path, readFileSync(path, "utf8").replace("ready-for-agent", "resolved"));
    };
    const m = manager(repo, provider, agent({ closeMs: 200, prompt: resolve }));
    const pilot = new AutoPilot(m);
    m.subscribe(() => pilot.poke());
    const { id } = await pilot.start("feat");
    await waitFor(() => pilot.get(id)?.status !== "running", "the pass ends");
    const pass = pilot.get(id)!;
    assert.deepEqual(pass.tickets.map((ticket) => ticket.result), ["merged", "merged"], pass.tickets.map((ticket) => ticket.reason).join("; "));
    await assertClosed(provider, "after the pass");
  });
});
