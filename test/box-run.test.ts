// A run whose files live in a box (BoxProvider), with the box for the tests: from start to merge
// without a folder on the host, what is read from the branch and what from the box, a box that is
// gone, and what is left at the end.

import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { AutoPilot } from "../src/board/auto.ts";
import { RunManager } from "../src/board/manager.ts";
import { formatRun } from "../src/control/board-tools.ts";
import { summarizeRun } from "../src/control/protocol.ts";
import { startDaemon } from "../src/daemon.ts";
import type { AgentBackend, LlmSessionOptions, RunState } from "../src/engine/types.ts";
import { renderDetail } from "../src/tui/detail-view.ts";
import { statusLine } from "../src/tui/run-status.ts";
import { createTestBox, type TestBox, writeByHand } from "./box.ts";
import { git, makeRepo, strip, tempDir, waitFor } from "./helpers.ts";

const managers: RunManager[] = [];
after(async () => {
  for (const m of managers) await m.shutdown().catch(() => {});
});

const WORKFLOW = `digraph Mini {
  graph [goal="{{ inputs.task }}"]
  start [shape=Mdiamond] exit [shape=Msquare]
  implement [prompt="Build {{ goal }}", thread_id="main", fidelity="full"]
  check [script="echo checked >> checks.txt"]
  start -> implement -> check
  check -> exit [condition="outcome=succeeded"]
}`;

const ticket = (number: string) => `# ${number}: Ticket ${number}\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n\n- [ ] done\n`;

const REPO_FILES = {
  "calc.txt": "add\n",
  ".board/check.sh": "true\n",
  ".board/workflows/mini.dot": WORKFLOW,
  ".board/workflows/implement-ticket.dot": WORKFLOW.replace("inputs.task", "inputs.ticket"),
  ".scratch/feat/issues/01-one.md": ticket("01"),
  ".scratch/feat/issues/02-two.md": ticket("02"),
};

type Act = (cwd: string, options: LlmSessionOptions, aborted: Promise<void>) => Promise<void> | void;

/** An agent that does `act` in its working directory; reviews approve */
function agent(act: Act, closeMs = 0): AgentBackend {
  return {
    id: "fake",
    async openSession(options) {
      let abort: () => void = () => {};
      const aborted = new Promise<void>((resolve) => (abort = resolve));
      return {
        async prompt() {
          if (options.nodeId.endsWith("review")) return { text: '{"outcome":"succeeded","preferred_next_label":"Approve"}', aborted: false };
          await act(options.cwd, options, aborted);
          return { text: "done", aborted: false };
        },
        async steer() {},
        async followUp() {},
        async abort() {
          abort();
        },
        async close() {
          abort();
          await new Promise((resolve) => setTimeout(resolve, closeMs));
        },
      };
    },
  };
}

function manager(repo: string, box: TestBox, backend: AgentBackend): RunManager {
  const m = new RunManager({ repo, backends: [backend], checkModel: async () => {}, killGraceMs: 200, sandboxProvider: box });
  managers.push(m);
  return m;
}

const start = (m: RunManager, title = "Task") => m.createRun(join(m.repo, ".board", "workflows", "mini.dot"), title, { task: title });

/** The run ended, and so did its runner: its box is closed */
async function ended(m: RunManager, state: RunState, status: RunState["status"] = "succeeded"): Promise<void> {
  await waitFor(() => state.status !== "running" && state.status !== "waiting", `run ${state.title} ends`);
  assert.equal(state.status, status, state.error ?? "no error");
  await m.get(state.id)?.finished;
}

function commitOnMain(repo: string, file: string, text: string): void {
  writeFileSync(join(repo, file), text);
  git(repo, "add", "-A", file);
  git(repo, "commit", "-qm", `main changes ${file}`);
}

/** Nothing of a run is on the host: no folder next to the repo, no worktree, no run branch, no private folders */
function assertNothingLeft(repo: string, box: TestBox, ids: string[]): void {
  assert.deepEqual(readdirSync(dirname(repo)), ["app"]);
  assert.equal(git(repo, "worktree", "list").split("\n").length, 1);
  assert.equal(existsSync(join(repo, ".git", "worktrees")), false);
  assert.equal(git(repo, "for-each-ref", "refs/heads/run", "refs/tags/run"), "");
  assert.equal(existsSync(join(repo, ".board", "sandboxes")), false);
  for (const id of ids) assert.equal(existsSync(box.work(id)), false, `the box of ${id} is gone`);
  assert.equal(box.live.size, 0);
}

describe("a run in a box", () => {
  it("goes from start to merge with a return and an update with a conflict, and no folder appears on the host", { timeout: 60_000 }, async () => {
    const repo = makeRepo(REPO_FILES);
    const marker = join(tempDir("af-marker-"), "ran");
    mkdirSync(join(repo, ".git", "hooks"), { recursive: true });
    for (const hook of ["post-checkout", "reference-transaction"]) writeFileSync(join(repo, ".git", "hooks", hook), `#!/bin/sh\necho ${hook} >> ${JSON.stringify(marker)}\n`, { mode: 0o755 });
    const box = createTestBox();
    const folders = new Set<string>();
    let turn = 0;
    const m = manager(repo, box, agent((cwd, { nodeId }) => {
      for (const name of readdirSync(dirname(repo))) folders.add(name);
      if (nodeId === "update/resolve") {
        writeFileSync(join(cwd, "calc.txt"), "add\nmain\nturn 2\n");
        git(cwd, "add", "calc.txt");
      } else writeFileSync(join(cwd, "calc.txt"), `add\nturn ${++turn}\n`);
    }));
    const state = await start(m);
    assert.equal(existsSync(marker), false, "making the run's branch ran no hook of the person");
    await ended(m, state);
    assert.equal(git(repo, "show", `${state.branch}:calc.txt`), "add\nturn 1");
    assert.equal(git(repo, "show", `${state.branch}:checks.txt`), "checked");

    await m.returnRun(state.id, "once more");
    await ended(m, state);
    assert.equal(git(repo, "show", `${state.branch}:calc.txt`), "add\nturn 2");
    assert.equal(git(repo, "show", `${state.branch}:checks.txt`), "checked\nchecked", "it went on with the same files");

    commitOnMain(repo, "calc.txt", "add\nmain\n");
    assert.deepEqual(await m.needsUpdate(state.id), { behind: 1, conflicts: ["calc.txt"] });
    await m.update(state.id);
    await ended(m, state);
    assert.ok(state.history.some((stage) => stage.nodeId === "update/resolve"), "an agent resolved the conflict");
    assert.equal(await m.needsUpdate(state.id), undefined);

    await m.merge(state.id);
    assert.equal(readFileSync(join(repo, "calc.txt"), "utf8"), "add\nmain\nturn 2\n");
    assert.equal(git(repo, "status", "--porcelain"), "");
    assert.deepEqual([...folders], ["app"], "no folder next to the repo while the agent worked");
    assertNothingLeft(repo, box, [state.id]);
  });

  it("changes nothing on the host but its branch, whatever it does to its own repo", async () => {
    const repo = makeRepo(REPO_FILES);
    git(repo, "branch", "other");
    git(repo, "tag", "v1");
    const outside = () => [git(repo, "for-each-ref", "--exclude=refs/heads/run", "--format=%(refname) %(objectname)"), readFileSync(join(repo, ".git", "config"), "utf8"), git(repo, "status", "--porcelain"), git(repo, "worktree", "list")];
    const before = outside();
    const box = createTestBox();
    const marker = join(tempDir("af-marker-"), "ran");
    const m = manager(repo, box, agent((cwd) => {
      writeFileSync(join(cwd, "work.txt"), "work\n");
      git(cwd, "add", "-A");
      git(cwd, "commit", "-qm", "the agent commits itself");
      for (const ref of ["refs/heads/main", "refs/heads/other", "refs/tags/v1", "refs/heads/run/other"]) git(cwd, "update-ref", ref, "HEAD");
      git(cwd, "config", "core.fsmonitor", ".git/program");
      git(cwd, "config", "core.hooksPath", ".git/hooks");
      for (const file of ["program", "hooks/pre-commit", "hooks/post-commit", "hooks/reference-transaction"]) {
        mkdirSync(dirname(join(cwd, ".git", file)), { recursive: true });
        writeFileSync(join(cwd, ".git", file), `#!/bin/sh\necho ran >> ${JSON.stringify(marker)}\n`);
        chmodSync(join(cwd, ".git", file), 0o755);
      }
    }));
    const state = await start(m);
    await ended(m, state);
    assert.deepEqual(outside(), before);
    assert.equal(git(repo, "show", `${state.branch}:work.txt`), "work");
    assert.equal(git(repo, "log", "--format=%s", `main..${state.branch}`).includes("the agent commits itself"), true);
    assert.equal(existsSync(marker), false, "agent-fab's git ran no hook and no monitor of the run, not even in the box");
    await m.discard(state.id);
    assert.deepEqual(outside(), before);
    assertNothingLeft(repo, box, [state.id]);
  });

  it("says that main moved, and reads the diff of a run without open changes from its branch", async () => {
    const repo = makeRepo(REPO_FILES);
    const box = createTestBox();
    const m = manager(repo, box, agent((cwd) => writeFileSync(join(cwd, "work.txt"), "work\n")));
    const state = await start(m);
    await ended(m, state);
    const opened = box.opened.length;
    commitOnMain(repo, "main.txt", "main moved\n");
    await m.refreshBaseStatus();
    assert.equal(state.baseStatus?.behind, 1);
    assert.match(strip(statusLine(state, Date.now())), /main/);
    assert.match(await m.diff(state.id), /\+work/);
    assert.deepEqual(await m.needsUpdate(state.id), { behind: 1, conflicts: [] });
    assert.equal(box.opened.length, opened, "no box was opened for that");
  });

  it("commits what is not committed in the box before a diff, a return, an update and a merge", async () => {
    const repo = makeRepo(REPO_FILES);
    const box = createTestBox();
    let turn = 0;
    // each turn after the first leaves a file and is cancelled, so no checkpoint commits it
    const m = manager(repo, box, agent((cwd, _options, aborted) => {
      writeFileSync(join(cwd, `turn-${++turn}.txt`), "open\n");
      return turn === 1 ? aborted : undefined;
    }));
    const state = await start(m);
    await waitFor(() => turn === 1, "the agent works");
    await m.cancel(state.id);
    assert.equal(git(repo, "diff", "--name-only", "main", state.branch), "", "nothing was committed");
    assert.match(await m.diff(state.id), /turn-1\.txt/);
    assert.match(git(repo, "diff", "--name-only", "main", state.branch), /turn-1\.txt/);

    await m.resume(state.id);
    await ended(m, state);
    writeByHand(box, state, "before-return.txt");
    await m.returnRun(state.id, "more");
    await ended(m, state);
    assert.match(git(repo, "log", "--format=%s", state.branch), /changes before return/);
    commitOnMain(repo, "main.txt", "main\n");
    writeByHand(box, state, "before-update.txt");
    await m.update(state.id);
    await ended(m, state);
    writeByHand(box, state, "before-merge.txt");
    await m.merge(state.id);
    for (const file of ["turn-1.txt", "before-return.txt", "before-update.txt", "before-merge.txt"]) assert.ok(existsSync(join(repo, file)), file);
    assertNothingLeft(repo, box, [state.id]);
  });

  it("asks the box for an unfinished merge: m and R refuse, u starts again", { timeout: 60_000 }, async () => {
    const repo = makeRepo(REPO_FILES);
    const box = createTestBox();
    let resolve = false;
    const m = manager(repo, box, agent((cwd, { nodeId }) => {
      if (!nodeId.startsWith("update/")) writeFileSync(join(cwd, "calc.txt"), "add\nrun\n");
      else if (resolve) {
        writeFileSync(join(cwd, "calc.txt"), "add\nboth\n");
        git(cwd, "add", "calc.txt");
      }
    }));
    const state = await start(m);
    await ended(m, state);
    commitOnMain(repo, "calc.txt", "add\nmain\n");
    await m.update(state.id);
    await ended(m, state, "failed");
    assert.ok(existsSync(join(box.work(state.id), ".git", "MERGE_HEAD")));
    await assert.rejects(m.merge(state.id), /unfinished merge of main.*box.*\bu\b/s);
    await assert.rejects(m.returnRun(state.id, "more"), /unfinished merge of main.*box/s);
    assert.ok(existsSync(join(box.work(state.id), ".git", "MERGE_HEAD")), "refusing left the merge alone");
    resolve = true;
    await m.update(state.id);
    await ended(m, state);
    await m.merge(state.id);
    assert.equal(readFileSync(join(repo, "calc.txt"), "utf8"), "add\nboth\n");
    assertNothingLeft(repo, box, [state.id]);
  });

  it("has its box open once at a time, also when it is returned in the moment it ends", async () => {
    const repo = makeRepo(REPO_FILES);
    const box = createTestBox(); // refuses a second opening
    const m = manager(repo, box, agent((cwd) => writeFileSync(join(cwd, "work.txt"), "work\n"), 200));
    const state = await start(m);
    const returned = new Promise<void>((resolve, reject) => {
      const off = m.subscribe(() => {
        if (state.status !== "succeeded") return;
        off();
        m.returnRun(state.id, "once more").then(resolve, reject);
      });
    });
    await returned;
    await ended(m, state);
    assert.equal(git(repo, "show", `${state.branch}:checks.txt`), "checked\nchecked");
  });

  it("merges what the agent committed on a branch of its own", async () => {
    const repo = makeRepo(REPO_FILES);
    const box = createTestBox();
    const m = manager(repo, box, agent((cwd) => {
      git(cwd, "checkout", "-q", "-b", "feature");
      writeFileSync(join(cwd, "work.txt"), "work\n");
    }));
    const state = await start(m);
    await ended(m, state);
    await m.merge(state.id);
    assert.equal(readFileSync(join(repo, "work.txt"), "utf8"), "work\n");
    assertNothingLeft(repo, box, [state.id]);
  });

  it("does not go on over a commit a person made on its branch, until that is out of the way", async () => {
    const repo = makeRepo(REPO_FILES);
    const box = createTestBox();
    let turns = 0;
    const m = manager(repo, box, agent((cwd) => writeFileSync(join(cwd, "work.txt"), `${++turns}\n`)));
    const state = await start(m);
    await ended(m, state);
    git(repo, "checkout", "-q", state.branch);
    commitOnMain(repo, "fix.txt", "by a person\n");
    const theirs = git(repo, "rev-parse", "HEAD");
    git(repo, "checkout", "-q", "main");
    await m.returnRun(state.id, "once more");
    await ended(m, state, "failed");
    assert.match(state.error ?? "", /somebody committed there/);
    assert.equal(turns, 1, "no agent worked for nothing");
    assert.equal(git(repo, "rev-parse", state.branch), theirs);
    // as the message says
    git(repo, "branch", "kept", state.branch);
    git(repo, "branch", "-f", state.branch, `${state.branch}^`);
    await m.returnRun(state.id, "once more");
    await ended(m, state);
    assert.equal(git(repo, "show", `${state.branch}:work.txt`), "2");
  });

  it("does not start in a shallow clone, and says what to do", async () => {
    const full = makeRepo(REPO_FILES);
    commitOnMain(full, "more.txt", "more\n");
    const repo = join(tempDir("af-shallow-"), "app");
    git(full, "clone", "-q", "--depth", "1", `file://${full}`, repo);
    const m = manager(repo, createTestBox(), agent(() => {}));
    await assert.rejects(start(m), /shallow clone.*git fetch --unshallow/);
    assert.equal(git(repo, "for-each-ref", "refs/heads/run"), "");
  });

  it("goes on with its files after a restart", async () => {
    const repo = makeRepo(REPO_FILES);
    const box = createTestBox();
    let working = false;
    const first = manager(repo, box, agent((cwd, _options, aborted) => {
      writeFileSync(join(cwd, "open.txt"), "not committed\n");
      working = true;
      return aborted;
    }));
    const { id } = await start(first);
    await waitFor(() => working, "the agent works");
    await first.shutdown();
    const second = manager(repo, box, agent((cwd) => assert.ok(existsSync(join(cwd, "open.txt")))));
    second.loadPersisted();
    const state = second.get(id)!.state;
    assert.equal(state.status, "interrupted");
    await second.resume(id);
    await ended(second, state);
    assert.equal(git(repo, "show", `${state.branch}:open.txt`), "not committed");
  });

  it("keeps the memory and CPU limits a run started with after the configuration changes", async () => {
    const repo = makeRepo({ ...REPO_FILES, ".board/config.json": JSON.stringify({ sandboxMemory: "256m", sandboxCpus: 1 }) });
    const box = createTestBox();
    let working = false;
    const first = manager(repo, box, agent((_cwd, _options, aborted) => {
      working = true;
      return aborted;
    }));
    const { id } = await start(first);
    await waitFor(() => working, "the agent works");
    await first.shutdown();
    writeFileSync(join(repo, ".board/config.json"), JSON.stringify({ sandboxMemory: "4g", sandboxCpus: 3 }));
    const second = manager(repo, box, agent(() => {}));
    second.loadPersisted();
    const state = second.get(id)!.state;
    const opened = box.opened.length;
    await second.resume(id);
    await ended(second, state);
    assert.ok(box.opened.length > opened);
    assert.deepEqual(box.opened.at(-1)!.limits, { memory: 256 * 1024 ** 2, cpus: 1 });
    await second.discard(id);
    assertNothingLeft(repo, box, [id]);
  });
});

describe("a run whose box is gone", () => {
  /** A finished run and a cancelled one with an open change, both without their boxes */
  async function twoLost() {
    const repo = makeRepo(REPO_FILES);
    const box = createTestBox();
    let hang = false;
    let working = false;
    const m = manager(repo, box, agent((cwd, { sessionName }, aborted) => {
      writeFileSync(join(cwd, sessionName.includes("done") ? "done.txt" : "open.txt"), "work\n");
      working = true;
      return hang ? aborted : undefined;
    }));
    const done = await start(m, "done");
    await ended(m, done);
    hang = true;
    working = false;
    const open = await start(m, "open");
    await waitFor(() => working, "the agent works");
    await m.cancel(open.id);
    box.lose(done.id);
    box.lose(open.id);
    return { repo, box, m, done, open };
  }

  it("says so, keeps its commits, and can be merged or discarded", async () => {
    const { repo, box, m, done, open } = await twoLost();
    assert.equal(m.filesThere(done), true, "nobody asked yet");
    await m.checkBoxes();
    for (const run of [done, open]) {
      assert.equal(m.filesThere(run), false);
      const shown = formatRun(summarizeRun(run, m.filesThere(run)), true).join("\n");
      assert.match(shown, /box is gone/);
      assert.match(shown, new RegExp(`run/${run.id}`));
      assert.match(strip(renderDetail({ run, stageIndex: 0, scroll: 0, unvisited: [], now: 1 }, 160, 40)), /box.*gone/);
      assert.ok(m.get(run.id)!.log.some((entry) => /box is gone/.test(entry.text)));
    }
    for (const why of [m.returnBlocker(done.id), m.updateBlocker(done.id), m.resumeBlocker(open.id)]) assert.match(why ?? "", /box.*gone.*commits.*(merge|discard)/s);
    assert.match(await m.diff(done.id), /done\.txt/, "the diff comes from the branch");
    assert.equal(await m.diff(open.id), "", "what was not committed is lost");
    commitOnMain(repo, "main.txt", "main\n");
    assert.equal(await m.needsUpdate(done.id), undefined, "it cannot be updated any more, so m merges it as it is");
    const opened = box.opened.length;
    await m.merge(done.id);
    await m.discard(open.id);
    assert.equal(box.opened.length, opened, "no new box took the place of a lost one");
    assert.equal(readFileSync(join(repo, "done.txt"), "utf8"), "work\n");
    assertNothingLeft(repo, box, [done.id, open.id]);
  });

  it("is noticed by the action itself, which makes no new box", async () => {
    const { box, m, done, open } = await twoLost();
    const opened = box.opened.length;
    await assert.rejects(m.returnRun(done.id, "more"), /box.*gone/);
    await assert.rejects(m.resume(open.id), /box.*gone/);
    assert.equal(box.opened.length, opened);
  });

  it("does not say so when the box could never be made", async () => {
    const repo = makeRepo(REPO_FILES);
    const box = createTestBox();
    const open = box.open.bind(box);
    box.open = async () => {
      throw new Error("no memory left");
    };
    const m = manager(repo, box, agent((cwd) => writeFileSync(join(cwd, "work.txt"), "work\n")));
    const state = await start(m);
    await ended(m, state, "failed");
    await m.checkBoxes();
    assert.equal(m.filesThere(state), true);
    box.open = open;
    await m.returnRun(state.id, "again");
    await ended(m, state);
    assert.match(await m.diff(state.id), /work\.txt/);
  });
});

describe("a run whose box cannot be used", () => {
  const ERROR = "Could not build the image:\nsetup.sh failed (exit 7)\nWhat to do: put it right";

  function failOpening(box: TestBox): { opens: number } {
    const count = { opens: 0 };
    box.open = async () => {
      count.opens++;
      throw new Error(ERROR);
    };
    return count;
  }

  it("fails at once, without a second try or a later stage, and says why on the board and in its log", async () => {
    // an edge without a condition and retries: neither may get past it
    const repo = makeRepo({ ...REPO_FILES, ".board/workflows/mini.dot": WORKFLOW.replace('fidelity="full"]', 'fidelity="full", max_retries=2]') });
    const box = createTestBox();
    const count = failOpening(box);
    let turns = 0;
    const m = manager(repo, box, agent(() => void turns++));
    const state = await start(m);
    await ended(m, state, "failed");
    assert.equal(turns, 0);
    assert.equal(count.opens, 1);
    assert.deepEqual(state.history.map(({ nodeId, status }) => `${nodeId} ${status}`), ["start succeeded", "implement failed"]);
    assert.equal(state.error, ERROR);
    assert.deepEqual(m.get(state.id)!.log.filter(({ kind }) => kind === "error").map(({ text }) => text), [`implement: ${ERROR}`]);
    assert.match(strip(statusLine(state, Date.now())), /Could not build the image/);
    assert.ok(formatRun(summarizeRun(state), false).join("\n").includes(ERROR));
  });

  it("says that the update failed when it happens there", async () => {
    const repo = makeRepo(REPO_FILES);
    const box = createTestBox();
    const m = manager(repo, box, agent((cwd) => writeFileSync(join(cwd, "work.txt"), "work\n")));
    const state = await start(m);
    await ended(m, state);
    commitOnMain(repo, "main.txt", "main\n");
    const count = failOpening(box);
    await m.update(state.id);
    await ended(m, state, "failed");
    assert.equal(count.opens, 1);
    assert.equal(state.error, `Update with main failed: ${ERROR}`);
  });

  it("is cancelled, not failed, when the person cancels while its box is opened", async () => {
    const box = createTestBox();
    let opening = false;
    box.open = (run) => {
      opening = true;
      return new Promise((_, reject) => run.signal!.addEventListener("abort", () => reject(new Error("stopped")), { once: true }));
    };
    const m = manager(makeRepo(REPO_FILES), box, agent(() => {}));
    const state = await start(m);
    await waitFor(() => opening, "the box is being opened");
    await m.cancel(state.id);
    await ended(m, state, "cancelled");
  });

  it("is interrupted, not failed, when the gateway is lost while its box is opened", async () => {
    const box = createTestBox();
    box.open = async (run) => {
      box.unavailable = async () => "the gateway does not start";
      run.onLost!("the gateway does not answer");
      throw new Error("could not open");
    };
    const m = manager(makeRepo(REPO_FILES), box, agent(() => {}));
    const state = await start(m);
    await waitFor(() => state.status !== "running" && !m.recovering(state.id), "it waits");
    assert.equal(state.status, "interrupted");
    assert.match(state.error ?? "", /the gateway does not answer/);
  });
});

describe("the end of a run in a box", () => {
  it("closes the run also when its box cannot be deleted, and the next daemon tries again", async () => {
    const repo = makeRepo(REPO_FILES);
    const box = createTestBox();
    const m = manager(repo, box, agent((cwd, { sessionName }) => writeFileSync(join(cwd, `${sessionName.at(-6)}.txt`), "work\n")));
    m.ensureBoardDirs();
    const merged = await start(m, "A task");
    await ended(m, merged);
    const discarded = await start(m, "B task");
    await ended(m, discarded);
    box.failRemove = "the gateway does not answer";
    await m.merge(merged.id);
    await m.discard(discarded.id);
    assert.deepEqual(m.list(), []);
    assert.equal(git(repo, "for-each-ref", "refs/heads/run"), "");
    assert.ok(existsSync(box.work(merged.id)));
    await m.shutdown();

    const logs: string[] = [];
    const again = async () => {
      const daemon = await startDaemon({ repo, socket: join(tempDir("af-sock-"), "s"), idleMs: 0, log: (line) => logs.push(line), manager: manager(repo, box, agent(() => {})) });
      return daemon;
    };
    const failing = await again();
    await waitFor(() => logs.filter((line) => line.includes("the gateway does not answer")).length === 2, "both are tried again");
    await failing.stop("test");
    assert.ok(existsSync(box.work(merged.id)));

    delete box.failRemove;
    const working = await again();
    await waitFor(() => !existsSync(box.work(merged.id)) && !existsSync(box.work(discarded.id)), "both boxes are deleted");
    await working.stop("test");
    const removed = box.removed.length;
    const third = await again();
    await third.stop("test");
    assert.equal(box.removed.length, removed, "nothing is left to try");
    assertNothingLeft(repo, box, [merged.id, discarded.id]);
  });

  it("a diff that comes too late does not make the box again", async () => {
    const repo = makeRepo(REPO_FILES);
    const box = createTestBox();
    const m = manager(repo, box, agent((cwd) => writeFileSync(join(cwd, "work.txt"), "work\n")));
    const state = await start(m);
    await ended(m, state);
    writeByHand(box, state, "hand.txt");
    // the answer whether the box is there comes when the run has been discarded
    const answer = Promise.withResolvers<boolean>();
    box.exists = () => answer.promise;
    const late = m.diff(state.id);
    await m.discard(state.id);
    answer.resolve(true);
    await assert.rejects(late);
    assertNothingLeft(repo, box, [state.id]);
  });

  it("the check whether main moved does not wait for a box that takes long to delete", async () => {
    const repo = makeRepo(REPO_FILES);
    const box = createTestBox();
    const m = manager(repo, box, agent((cwd) => writeFileSync(join(cwd, "work.txt"), "work\n")));
    m.ensureBoardDirs();
    const gone = await start(m, "gone");
    await ended(m, gone);
    const stays = await start(m, "stays");
    await ended(m, stays);
    box.failRemove = "not now";
    await m.discard(gone.id);
    await m.shutdown();
    commitOnMain(repo, "main.txt", "main moved\n");
    const deleted = Promise.withResolvers<void>();
    box.remove = () => deleted.promise;
    const second = manager(repo, box, agent(() => {}));
    const daemon = await startDaemon({ repo, socket: join(tempDir("af-sock-"), "s"), idleMs: 0, log: () => {}, manager: second });
    try {
      await waitFor(() => second.get(stays.id)?.state.baseStatus?.behind === 1, "the board says that main moved");
    } finally {
      deleted.resolve();
      await daemon.stop("test");
    }
  });

  it("an autopilot pass works through two tickets", { timeout: 60_000 }, async () => {
    const repo = makeRepo(REPO_FILES);
    const box = createTestBox();
    const seen: boolean[] = [];
    const m = manager(repo, box, agent((cwd, { sessionName }) => {
      const first = sessionName.includes("01");
      if (!first) seen.push(existsSync(join(cwd, "one.txt")));
      const path = join(cwd, `.scratch/feat/issues/${first ? "01-one" : "02-two"}.md`);
      writeFileSync(path, readFileSync(path, "utf8").replace("ready-for-agent", "resolved"));
      writeFileSync(join(cwd, first ? "one.txt" : "two.txt"), "done\n");
    }));
    const pilot = new AutoPilot(m);
    m.subscribe(() => pilot.poke());
    const { id } = await pilot.start("feat");
    await waitFor(() => pilot.get(id)?.status !== "running", "the pass ends");
    const pass = pilot.get(id)!;
    assert.equal(pass.status, "finished", pass.reason);
    assert.deepEqual(pass.tickets.map((t) => t.result), ["merged", "merged"]);
    assert.deepEqual(seen, [true], "the second ticket's box has the first one's work");
    await pilot.merge(id);
    assert.ok(existsSync(join(repo, "one.txt")) && existsSync(join(repo, "two.txt")));
    assertNothingLeft(repo, box, pass.tickets.map((t) => t.run!));
  });
});
