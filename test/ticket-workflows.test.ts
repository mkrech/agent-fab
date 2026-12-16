// The bundled ticket workflows, run for real: git worktrees, shell checks, a fake agent.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { RunManager } from "../src/board/manager.ts";
import type { Executors, RunState } from "../src/engine/types.ts";
import { commitAll, headCommit, tagHead } from "../src/exec/git.ts";
import { runShell } from "../src/exec/local.ts";

const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const TICKET_PATH = ".scratch/calc/issues/01-add.md";
const TICKET = "# 01: Add\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n\n- [ ] 2 + 3 is 5\n";
const APPROVE = '{"outcome": "succeeded", "preferred_next_label": "Approve"}';
const CHANGES = '{"outcome": "succeeded", "preferred_next_label": "Changes", "context_updates": {"review_notes": "test missing"}}';

function makeRepo(check = "test -f code.txt"): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agent-fab-tw-")));
  roots.push(root);
  const repo = join(root, "calc");
  for (const [path, text] of Object.entries({ [TICKET_PATH]: TICKET, ".board/check.sh": `${check}\n` })) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  }
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "t@t");
  git(repo, "config", "user.name", "t");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "init");
  return repo;
}

/** What the fake agent does at a node's n-th visit (from 1): its answer; it may change files in cwd */
type Agent = (node: string, visit: number, cwd: string) => string;

async function runTicket(workflow: string, agent: Agent, repo = makeRepo()): Promise<{ run: RunState; stages: string[]; status: string; repo: string }> {
  const visits = new Map<string, number>();
  const executors = (run: RunState): Executors => ({
    async openSession(o) {
      return {
        async prompt() {
          const node = run.currentNode!;
          visits.set(node, (visits.get(node) ?? 0) + 1);
          return { text: agent(node, visits.get(node)!, o.cwd), aborted: false };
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
  const manager = new RunManager({ repo, executors });
  const info = manager.listWorkflows().find((w) => w.path.endsWith(`/${workflow}.dot`))!;
  const state = await manager.createRun(info.path, "01: Add", { task: "01: Add", ticket: TICKET_PATH });
  const start = Date.now();
  while (state.status === "running") {
    if (Date.now() - start > 20_000) throw new Error("Timeout");
    await new Promise((r) => setTimeout(r, 10));
  }
  const text = readFileSync(join(state.worktree, TICKET_PATH), "utf8");
  return { run: state, stages: state.history.map((s) => s.nodeId), status: /Status:\*\* (\S+)/.exec(text)![1]!, repo };
}
const write = (cwd: string, text: string) => writeFileSync(join(cwd, "code.txt"), text);

describe("implement-ticket", () => {
  it("checks and reviews again when the review changed files, also ones it committed itself", async () => {
    for (const commits of [false, true]) {
      const { run, stages, status } = await runTicket("implement-ticket", (node, visit, cwd) => {
        if (node === "implement") write(cwd, "a");
        if (node === "review" && visit === 1) {
          write(cwd, "changed by the review");
          if (commits) git(cwd, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qam", "review");
        }
        return node === "review" ? APPROVE : "done";
      });
      assert.equal(run.status, "succeeded", run.error);
      assert.deepEqual(stages, ["start", "implement", "checks", "review", "checks", "review", "resolve", "exit"]);
      assert.equal(status, "resolved");
    }
  });

  it("approves without another round when the review changed nothing", async () => {
    const { stages } = await runTicket("implement-ticket", (node, _visit, cwd) => {
      if (node === "implement") write(cwd, "a");
      return node === "review" ? APPROVE : "done";
    });
    assert.deepEqual(stages, ["start", "implement", "checks", "review", "resolve", "exit"]);
  });

  it("goes back to implement on Changes, even if the review changed files", async () => {
    const { stages } = await runTicket("implement-ticket", (node, visit, cwd) => {
      if (node === "implement") write(cwd, `v${visit}`);
      if (node === "review" && visit === 1) write(cwd, "review");
      return node === "review" ? (visit === 1 ? CHANGES : APPROVE) : "done";
    });
    assert.deepEqual(stages, ["start", "implement", "checks", "review", "implement", "checks", "review", "resolve", "exit"]);
  });

  it("reviews again when the review gave no verdict", async () => {
    let prompts = 0;
    const { stages } = await runTicket("implement-ticket", (node, _visit, cwd) => {
      if (node === "implement") write(cwd, "a");
      // the first answer and its two corrections
      return node === "review" ? (++prompts <= 3 ? "looks fine" : APPROVE) : "done";
    });
    assert.deepEqual(stages, ["start", "implement", "checks", "review", "review", "resolve", "exit"]);
  });
});
