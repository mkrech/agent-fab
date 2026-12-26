// The bundled ticket workflows, run for real: git worktrees, shell checks, a fake agent.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { loadTickets } from "../src/board/backlog.ts";
import { BUNDLED_WORKFLOWS, RunManager } from "../src/board/manager.ts";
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

async function runTicket(workflow: string, agent: Agent, repo = makeRepo(), outputs: string[] = [], ticket = TICKET_PATH): Promise<{ run: RunState; stages: string[]; status: string; repo: string; manager: RunManager; prompts: string[] }> {
  const visits = new Map<string, number>();
  const prompts: string[] = [];
  const executors = (run: RunState): Executors => ({
    async openSession(o) {
      return {
        async prompt(text) {
          const node = run.currentNode!;
          visits.set(node, (visits.get(node) ?? 0) + 1);
          prompts.push(`${node}: ${text}`);
          return { text: agent(node, visits.get(node)!, o.cwd), aborted: false };
        },
        async steer() {},
        async followUp() {},
        async abort() {},
        async close() {},
      };
    },
    async runCommand(options) {
      // These tests run without a sandbox; an outer sandbox's process marker must not turn a local
      // page's 403 into the sandbox proxy's refusal.
      const result = await runShell({ ...options, env: { ...options.env, AGENT_FAB_SANDBOX_PROCESS: "" } });
      outputs.push(result.output);
      return result;
    },
    checkpoint: commitAll,
    head: headCommit,
    tag: tagHead,
  });
  const manager = new RunManager({ repo, executors });
  const info = manager.listWorkflows().find((w) => w.path.endsWith(`/${workflow}.dot`))!;
  const state = await manager.createRun(info.path, "01: Add", { task: "01: Add", ticket });
  await settleRun(state);
  const path = join(state.worktree, ticket);
  const status = existsSync(path) ? /Status:\*\* (\S+)/.exec(readFileSync(path, "utf8"))![1]! : "gone";
  return { run: state, stages: state.history.map((s) => s.nodeId), status, repo, manager, prompts };
}

async function settleRun(state: RunState, ms = 20_000): Promise<void> {
  const start = Date.now();
  while (state.status === "running") {
    if (Date.now() - start > ms) throw new Error("Timeout");
    await new Promise((r) => setTimeout(r, 10));
  }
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

describe("quick-ticket", () => {
  it("implements, checks with a fix loop and resolves the ticket, without a review", async () => {
    const { run, stages, status } = await runTicket("quick-ticket", (node, _visit, cwd) => {
      if (node === "fix") write(cwd, "a");
      return "done";
    });
    assert.equal(run.status, "succeeded", run.error);
    assert.deepEqual(stages, ["start", "implement", "checks", "fix", "checks", "resolve", "exit"]);
    assert.equal(status, "resolved");
  });

  it("does not check an implementation that failed as if it were done, and gives up after the second try", async () => {
    const { run, stages, status } = await runTicket("quick-ticket", () => '{"outcome": "failed", "failure_reason": "no idea"}', makeRepo("true"));
    assert.equal(run.status, "failed");
    assert.deepEqual(stages, ["start", "implement", "implement"]);
    assert.equal(status, "ready-for-agent");
  });
});

describe("thorough-ticket", () => {
  it("reviews twice, and starts over with both reviews after a change", async () => {
    const { run, stages, status } = await runTicket("thorough-ticket", (node, visit, cwd) => {
      if (node === "implement") write(cwd, `v${visit}`);
      if (node === "review") return APPROVE;
      return node === "second_review" ? (visit === 1 ? CHANGES : APPROVE) : "done";
    });
    assert.equal(run.status, "succeeded", run.error);
    const round = ["implement", "checks", "review", "second_review"];
    assert.deepEqual(stages, ["start", ...round, ...round, "resolve", "exit"]);
    assert.equal(status, "resolved");
  });

  it("runs the second review also when the first asks for changes, then goes back once with both", async () => {
    for (const second of [APPROVE, CHANGES]) {
      const { run, stages, status } = await runTicket("thorough-ticket", (node, visit, cwd) => {
        if (node === "implement") write(cwd, `v${visit}`);
        if (node === "review") return visit === 1 ? CHANGES : APPROVE;
        return node === "second_review" ? (visit === 1 ? second : APPROVE) : "done";
      });
      assert.equal(run.status, "succeeded", run.error);
      const round = ["implement", "checks", "review", "second_review"];
      assert.deepEqual(stages, ["start", ...round, ...round, "resolve", "exit"]);
      assert.equal(status, "resolved");
    }
  });

  it("keeps the first review's changes when the second one approves and changed files", async () => {
    const { stages } = await runTicket("thorough-ticket", (node, visit, cwd) => {
      if (node === "implement" || (node === "second_review" && visit === 1)) write(cwd, `${node} ${visit}`);
      if (node === "review") return visit === 1 ? CHANGES : APPROVE;
      return node === "second_review" ? APPROVE : "done";
    });
    const round = ["implement", "checks", "review", "second_review"];
    assert.deepEqual(stages, ["start", ...round, ...round, "resolve", "exit"]);
  });

  it("the second review cannot skip the first one's changes by naming the next stage", async () => {
    const { stages } = await runTicket("thorough-ticket", (node, visit, cwd) => {
      if (node === "implement") write(cwd, `v${visit}`);
      if (node === "review") return visit === 1 ? CHANGES : APPROVE;
      return node === "second_review" ? (visit === 1 ? '{"outcome": "succeeded", "suggested_next_ids": ["resolve"]}' : APPROVE) : "done";
    });
    const round = ["implement", "checks", "review", "second_review"];
    assert.deepEqual(stages, ["start", ...round, ...round, "resolve", "exit"]);
  });

  it("a first review that chose no label is no approval", async () => {
    const { stages } = await runTicket("thorough-ticket", (node, visit, cwd) => {
      if (node === "implement") write(cwd, `v${visit}`);
      if (node === "review") return visit === 1 ? '{"outcome": "succeeded"}' : '{"outcome": "succeeded", "preferred_next_label": "approve"}';
      return node === "second_review" ? APPROVE : "done";
    });
    const round = ["implement", "checks", "review", "second_review"];
    assert.deepEqual(stages, ["start", ...round, ...round, "resolve", "exit"], "approve in lower case is one");
  });

  it("checks and reviews again what the second review changed", async () => {
    const { stages } = await runTicket("thorough-ticket", (node, visit, cwd) => {
      if (node === "implement" || (node === "second_review" && visit === 1)) write(cwd, node);
      return node.endsWith("review") ? APPROVE : "done";
    });
    assert.deepEqual(stages, ["start", "implement", "checks", "review", "second_review", "checks", "review", "second_review", "resolve", "exit"]);
  });
});

const DONE = '{"outcome": "succeeded", "preferred_next_label": "Ticket done", "context_updates": {"next_version": ""}}';
const MORE = '{"outcome": "succeeded", "preferred_next_label": "Next version", "context_updates": {"next_version": "subtract"}}';

describe("versions-ticket", () => {
  it("builds version by version until the audit finds the ticket done, and resolves it in a last version", async () => {
    const { run, stages, repo } = await runTicket("versions-ticket", (node, visit, cwd) => {
      if (node === "next") write(cwd, `v${visit}`);
      return node === "audit" ? (visit === 1 ? MORE : DONE) : "done";
    });
    assert.equal(run.status, "succeeded", run.error);
    assert.deepEqual(stages, ["start", "next", "checks", "audit", "next", "checks", "audit", "resolve", "exit"]);
    assert.deepEqual(run.versions!.map((v) => [v.n, v.nodeId]), [[1, "checks"], [2, "checks"], [3, "resolve"]]);
    // what m merges: the last version, with the ticket's new Status
    assert.match(git(repo, "show", `${run.versions!.at(-1)!.tag}:${TICKET_PATH}`), /Status:\*\* resolved/);
    assert.equal(git(repo, "show", `${run.versions!.at(-1)!.tag}:code.txt`), "v2");
  });

  it("goes by the verdict of the last audit, not of an earlier one", async () => {
    const { stages } = await runTicket("versions-ticket", (node, visit, cwd) => {
      if (node === "next") write(cwd, `v${visit}`);
      if (node === "audit" && visit === 1) write(cwd, "audit"); // done, but it changed files itself
      return node === "audit" ? (visit === 2 ? '{"outcome": "succeeded", "preferred_next_label": "Next version"}' : DONE) : "done";
    });
    assert.deepEqual(stages, ["start", "next", "checks", "audit", "checks", "audit", "next", "checks", "audit", "resolve", "exit"]);
  });

  it("checks what the audit changed before the ticket counts as done", async () => {
    const { stages } = await runTicket("versions-ticket", (node, visit, cwd) => {
      if (node === "next") write(cwd, "a");
      if (node === "audit" && visit === 1) write(cwd, "audit");
      return node === "audit" ? DONE : "done";
    });
    assert.deepEqual(stages, ["start", "next", "checks", "audit", "checks", "audit", "resolve", "exit"]);
  });

  /** The bundled workflow with no time left from the start */
  const outOfTime = () => {
    const repo = makeRepo();
    cpSync(BUNDLED_WORKFLOWS, join(repo, ".board", "workflows"), { recursive: true });
    const file = join(repo, ".board", "workflows", "versions-ticket.dot");
    writeFileSync(file, readFileSync(file, "utf8").replace('budget="60m"', 'budget="1ms"'));
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "workflows");
    return repo;
  };

  it("keeps its versions and leaves the ticket open when the time is up before it is done", async () => {
    const { run, stages, status } = await runTicket("versions-ticket", (node, _visit, cwd) => {
      if (node === "next") write(cwd, "a");
      return node === "audit" ? MORE : "done";
    }, outOfTime());
    assert.equal(run.status, "succeeded", run.error);
    assert.deepEqual(stages, ["start", "next", "checks", "audit", "exit"]);
    assert.equal(run.versions!.length, 1);
    assert.equal(status, "ready-for-agent");
  });

  it("still resolves the ticket when the last version in time is the finished one", async () => {
    const { stages, status } = await runTicket("versions-ticket", (node, _visit, cwd) => {
      if (node === "next") write(cwd, "a");
      return node === "audit" ? DONE : "done";
    }, outOfTime());
    assert.deepEqual(stages, ["start", "next", "checks", "audit", "resolve", "exit"]);
    assert.equal(status, "resolved");
  });
});

describe("returning a bundled ticket workflow run with notes", () => {
  const NOTES = "Please fix the edge case\nand add a test for it";
  async function returned(workflow: string, agent: Agent, repo = makeRepo()) {
    const first = await runTicket(workflow, agent, repo);
    assert.equal(first.run.status, "succeeded", first.run.error);
    const before = first.prompts.length;
    await first.manager.returnRun(first.run.id, NOTES);
    await settleRun(first.run);
    assert.equal(first.run.status, "succeeded", first.run.error);
    return { ...first, after: first.prompts.slice(before), note: first.run.history.find((s) => s.type === "note")! };
  }

  it("quick-ticket goes back to implement and runs checks and resolve again", async () => {
    const { run, note, after } = await returned("quick-ticket", (node, _visit, cwd) => {
      if (node === "implement") write(cwd, "a");
      return "done";
    });
    assert.equal(note.notes, NOTES);
    assert.equal(note.summary, "returned to implement");
    assert.deepEqual(run.history.slice(run.history.indexOf(note) + 1).map((s) => s.nodeId), ["implement", "checks", "resolve", "exit"]);
    assert.ok(after.find((p) => p.startsWith("implement: "))!.includes(NOTES));
  });

  it("implement-ticket reruns checks and review, and the review sees the notes and that it was returned", async () => {
    const { run, note, after } = await returned("implement-ticket", (node, _visit, cwd) => {
      if (node === "implement") write(cwd, "a");
      return node === "review" ? APPROVE : "done";
    });
    assert.equal(note.summary, "returned to implement");
    assert.deepEqual(run.history.slice(run.history.indexOf(note) + 1).map((s) => s.nodeId), ["implement", "checks", "review", "resolve", "exit"]);
    assert.ok(after.find((p) => p.startsWith("implement: "))!.includes(NOTES));
    const review = after.find((p) => p.startsWith("review: "))!;
    assert.ok(review.includes(NOTES));
    assert.match(review, /The run was returned to implement with these notes from the person:/);
  });

  it("thorough-ticket runs both reviews again, both see the notes", async () => {
    const { run, note, after } = await returned("thorough-ticket", (node, _visit, cwd) => {
      if (node === "implement") write(cwd, "a");
      return node === "review" || node === "second_review" ? APPROVE : "done";
    });
    assert.equal(note.summary, "returned to implement");
    assert.deepEqual(run.history.slice(run.history.indexOf(note) + 1).map((s) => s.nodeId), ["implement", "checks", "review", "second_review", "resolve", "exit"]);
    for (const node of ["review", "second_review"]) assert.ok(after.find((p) => p.startsWith(`${node}: `))!.includes(NOTES), node);
  });

  it("versions-ticket keeps its versions and goes back to next", async () => {
    const { run, note, after } = await returned("versions-ticket", (node, visit, cwd) => {
      if (node === "next") write(cwd, `v${visit}`);
      return node === "audit" ? DONE : "done";
    });
    assert.equal(note.summary, "returned to next");
    const initialVersions = run.versions!.slice(0, 2).map((v) => v.tag);
    assert.ok(initialVersions.length === 2);
    assert.deepEqual(run.versions!.slice(0, 2).map((v) => v.tag), initialVersions, "its versions stay");
    assert.ok(run.versions!.length > 2, "and it publishes more");
    assert.deepEqual(run.history.slice(run.history.indexOf(note) + 1).map((s) => s.nodeId), ["next", "checks", "audit", "resolve", "exit"]);
    assert.ok(after.find((p) => p.startsWith("next: "))!.includes(NOTES));
  });
});

describe("research-ticket", () => {
  const DOC = "docs/research/calc/01-add.md";
  const server = createServer((req, res) => {
    res.statusCode = req.url === "/ok" ? 200 : req.url === "/blocked" ? 403 : 404;
    res.end("page");
  });
  let site = "";
  before(async () => {
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    site = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => void server.close());

  const document = (sources: string[], text = sources.map((_, i) => `[${i + 1}]`).join("")) =>
    [
      "# Which one?",
      `## Short answer\nThe first. ${text}`,
      "## Answers\n**2 + 3 is 5**\nIt is.",
      "## Comparison\n| a | b |",
      "## Tried out\nNothing.",
      "## Uncertain\nThe price.",
      `## Sources\n${sources.map((s, i) => `- [${i + 1}] ${s}`).join("\n")}`,
    ].join("\n\n");
  const put = (cwd: string, text: string, path = DOC) => {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), text);
  };
  const good = () => document([`${site}/ok – says so`, `[a title](${site}/ok#part) – too`, "file .board/check.sh:1 – the check", "command `uname` – Darwin"]);
  /** What the check says about a document (it is fixed afterwards) */
  const checkOf = async (text: string | undefined, also?: (cwd: string) => void, before?: (repo: string) => void) => {
    const outputs: string[] = [];
    const repo = makeRepo();
    before?.(repo);
    const { run, stages } = await runTicket("research-ticket", (node, _visit, cwd) => {
      if (node === "research") {
        if (text !== undefined) put(cwd, text);
        also?.(cwd);
      }
      if (node === "fix") {
        put(cwd, good());
        rmSync(join(cwd, "code.txt"), { force: true });
      }
      return node === "review" ? APPROVE : "done";
    }, repo, outputs);
    assert.equal(run.status, "succeeded", run.error);
    return { stages, output: outputs[0]! };
  };

  it("writes a document, checks its sources, reviews it and resolves the ticket", async () => {
    const { run, stages, status } = await runTicket("research-ticket", (node, visit, cwd) => {
      if (node === "research") put(cwd, `${good()}\n\nround ${visit}`);
      return node === "review" ? (visit === 1 ? CHANGES : APPROVE) : "done";
    });
    assert.equal(run.status, "succeeded", run.error);
    assert.deepEqual(stages, ["start", "research", "sources", "review", "research", "sources", "review", "resolve", "exit"]);
    assert.equal(status, "resolved");
  });

  it("sends a document back whose sources do not exist", async () => {
    const { stages, output } = await checkOf(document([`${site}/gone – x`, `${site}/ok – y`, "http://no-such-host.invalid/ – z", "file src/none.ts:3 – f", "I remember it"], "[1][2][3][4][5][6]"));
    assert.deepEqual(stages, ["start", "research", "sources", "fix", "sources", "review", "resolve", "exit"]);
    assert.match(output, /source \[1\] does not exist \(404\)/);
    assert.doesNotMatch(output, /source \[2\]/);
    assert.match(
      output,
      /(?:source \[3\]: there is no such host: http:\/\/no-such-host\.invalid\/|not checkable \(refused by the sandbox\), cannot check whether the host exists, left to the review: \[3\] http:\/\/no-such-host\.invalid\/)/,
    );
    assert.match(output, /source \[4\] names a file that does not exist: src\/none\.ts/);
    assert.match(output, /source \[5\] is none of/);
    assert.match(output, /\[6\] is used in the text but is not under/);
  });

  it("does not trip over code, several numbers in one bracket, and blanks in a file name", async () => {
    const blank = document([`[t](${site}/ok)`, "file .scratch/a b.md:3 – x"], "[1, 2] `args[7]`\n\n```js\nlist[8]\n```\n");
    const { stages, output } = await checkOf(blank, undefined, (repo) => {
      writeFileSync(join(repo, ".scratch/a b.md"), "x");
      git(repo, "add", "-A");
      git(repo, "commit", "-qm", "file");
    });
    assert.deepEqual(stages, ["start", "research", "sources", "review", "resolve", "exit"], output);
  });

  it("takes a host that does not exist for invented, also when the other pages refuse the script", async () => {
    const { output } = await checkOf(document([`${site}/blocked – x`, "http://no-such-host.invalid/ – y"]));
    assert.match(
      output,
      /(?:source \[2\]: there is no such host: http:\/\/no-such-host\.invalid\/|not checkable \(refused by the sandbox\), cannot check whether the host exists, left to the review: \[2\] http:\/\/no-such-host\.invalid\/)/,
    );
  });

  it("sends a document back that leaves out an item of the ticket", async () => {
    const { output } = await checkOf(good().replace("2 + 3 is 5", "Sums"));
    assert.match(output, /does not repeat this item of the ticket word for word, with its answer below: 2 \+ 3 is 5/);
  });

  it("leaves a page that refuses the script to the review", async () => {
    const { stages, output } = await checkOf(document([`${site}/blocked – x`]));
    assert.deepEqual(stages, ["start", "research", "sources", "review", "resolve", "exit"]);
    assert.match(output, /not checkable \(HTTP 403, curl 0\), left to the review: \[1\]/);
  });

  it("asks for the document, its sections and used sources, and takes no change to the code", async () => {
    assert.match((await checkOf(undefined)).output, /the document is missing: docs\/research\/calc\/01-add\.md/);
    const { output } = await checkOf(`# Q\n\n## Short answer\n\n## Sources\n- [1] ${site}/ok – x\n`, (cwd) => write(cwd, "built it at once"));
    assert.match(output, /"## Short answer" is empty/);
    assert.match(output, /"## Uncertain" is missing/);
    assert.match(output, /source \[1\] is not used/);
    assert.match(output, /changes only its document and the ticket, not code\.txt/);
  });

  it("can be returned with notes, which research and review see", async () => {
    const repo = makeRepo();
    const first = await runTicket("research-ticket", (node, visit, cwd) => {
      if (node === "research") put(cwd, `${good()}\n\nround ${visit}`);
      return node === "review" ? APPROVE : "done";
    }, repo);
    assert.equal(first.run.status, "succeeded", first.run.error);
    const before = first.prompts.length;
    await first.manager.returnRun(first.run.id, "add one more source");
    await settleRun(first.run);
    assert.equal(first.run.status, "succeeded", first.run.error);
    const note = first.run.history.find((s) => s.type === "note")!;
    assert.equal(note.summary, "returned to research");
    assert.deepEqual(first.run.history.slice(first.run.history.indexOf(note) + 1).map((s) => s.nodeId), ["research", "sources", "review", "resolve", "exit"]);
    const after = first.prompts.slice(before);
    assert.ok(after.find((p) => p.startsWith("research: "))!.includes("add one more source"));
    assert.ok(after.find((p) => p.startsWith("review: "))!.includes("add one more source"));
  });
});

describe("the resolve stage", () => {
  it("fails the run when the ticket's file is gone, instead of ending it as done", async () => {
    for (const workflow of ["implement-ticket", "quick-ticket", "thorough-ticket", "versions-ticket"]) {
      const repo = makeRepo("true");
      const { run } = await runTicket(workflow, (node, _visit, cwd) => {
        if (node === "implement" || node === "next") git(cwd, "rm", "-q", TICKET_PATH);
        return node === "audit" ? DONE : node.endsWith("review") ? APPROVE : "done";
      }, repo);
      assert.equal(run.status, "failed");
      assert.match(run.error ?? "", /ticket not found/);
    }
  });
});

describe("audit-ticket", () => {
  const DIR = ".scratch/calc";
  const AUDIT_TICKET = `${DIR}/issues/03-audit.md`;
  const SPEC = "# Calc\n\nA *small* calculator.\n\n## Stories\n\n1. Adds **two** numbers\n2. Says `error` for\n   letters\n\n- [ ] Runs offline\n\n```\n- no point, an example\n```\n";
  const files = (repo: string, entries: Record<string, string>) => {
    for (const [path, text] of Object.entries(entries)) {
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), text);
    }
  };
  const auditRepo = (spec: string | undefined = SPEC) => {
    const repo = makeRepo();
    files(repo, {
      [TICKET_PATH]: TICKET.replace("ready-for-agent", "resolved"),
      [`${DIR}/issues/02-errors.md`]: "# 02: Errors\n\n**Blocked by:** 01\n\n**Status:** ready-for-agent\n",
      [AUDIT_TICKET]: "# 03: Audit\n\n**Blocked by:** 01\n\n**Status:** ready-for-agent\n\n**Workflow:** audit-ticket\n",
      ...(spec ? { [`${DIR}/spec.md`]: spec } : {}),
    });
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "feature");
    return repo;
  };
  const point = (verdict: string, quote: string, rest: string) => `### ${verdict}\n> ${quote}\n\n${rest}\n`;
  const ADD = point("met", "Adds two numbers", "Proof: `calc 2 3` → 5");
  const ERRORS = point("met", "Says `error` for\n> letters", "**Proof:** `calc a b` → error");
  const OFFLINE = point("unchecked", "Runs offline", "Reason: no way to cut the network here");
  const audit = (...points: string[]) => `# Audit of calc\n\n## Result\nYes.\n\n## Points\n\n${points.join("\n")}`;
  const GAP = point("gap", "Says `error` for\n> letters", "Proof: `calc a b` → NaN\nTicket: 04");
  const gapTicket = "# 04: Say error\n\n**What to build:** error instead of NaN\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n\n- [ ] `calc a b` says error\n";
  const GAP_PATH = `${DIR}/issues/04-say-error.md`;
  const run = (agent: Agent, repo = auditRepo(), outputs: string[] = []) => runTicket("audit-ticket", agent, repo, outputs, AUDIT_TICKET);
  /** What the check says about an audit and other files the agent wrote (fixed afterwards); "" if it was content */
  const complaint = async (text: string, also: Record<string, string> = {}, repo = auditRepo(), fixed = audit(ADD, ERRORS, OFFLINE)) => {
    const outputs: string[] = [];
    const { run: state, stages } = await run((node, _visit, cwd) => {
      if (node === "inspect") files(cwd, { [`${DIR}/audit.md`]: text, ...also });
      if (node === "fix") {
        git(cwd, "reset", "-q", "--hard", "main");
        files(cwd, { [`${DIR}/audit.md`]: fixed });
      }
      return node === "review" ? APPROVE : "done";
    }, repo, outputs);
    assert.equal(state.status, "succeeded", state.error);
    return stages.includes("fix") ? outputs[1]! : "";
  };

  it("writes the audit of a feature that does everything, and no further ticket", async () => {
    const outputs: string[] = [];
    const { run: state, stages, status } = await run((node, _visit, cwd) => {
      if (node === "inspect") files(cwd, { [`${DIR}/audit.md`]: audit(ADD, ERRORS, OFFLINE) });
      return node === "review" ? APPROVE : "done";
    }, undefined, outputs);
    assert.equal(state.status, "succeeded", state.error);
    assert.deepEqual(stages, ["start", "spec", "inspect", "points", "review", "again", "resolve", "exit"], outputs.join("\n"));
    assert.equal(status, "resolved");
    assert.match(outputs[0]!, /Open ticket: \.scratch\/calc\/issues\/02-errors\.md \(ready-for-agent\)/);
    assert.doesNotMatch(outputs[0]!, /01-add|03-audit/);
    assert.match(outputs[1]!, /3 points: 2 met, 0 gap, 0 open, 0 declined, 1 unchecked, 0 none; 0 new ticket/);
    assert.ok(!existsSync(join(state.worktree, `${DIR}/issues/04-audit-calc-again.md`)));
  });

  it("writes the next audit, blocked by the tickets of the gaps and the open ones", async () => {
    const outputs: string[] = [];
    const { run: state, stages } = await run((node, visit, cwd) => {
      const open = point("open", "Runs offline", "Ticket: 02");
      if (node === "inspect") files(cwd, { [`${DIR}/audit.md`]: audit(ADD, GAP, open), [GAP_PATH]: gapTicket });
      return node === "review" ? (visit === 1 ? CHANGES : APPROVE) : "done";
    }, undefined, outputs);
    assert.equal(state.status, "succeeded", state.error);
    assert.deepEqual(stages, ["start", "spec", "inspect", "points", "review", "inspect", "points", "review", "again", "resolve", "exit"], outputs.join("\n"));
    const tickets = await loadTickets(state.worktree);
    assert.deepEqual(tickets.map((t) => [t.number, t.blockedBy, t.workflow]).slice(3), [["04", [], undefined], ["05", ["02", "04"], "audit-ticket"]]);
  });

  it("fails before an agent starts when the feature has no spec", async () => {
    const repo = auditRepo();
    git(repo, "rm", "-q", `${DIR}/spec.md`);
    git(repo, "commit", "-qm", "no spec");
    const outputs: string[] = [];
    const { run: state, stages } = await run(() => assert.fail("no agent"), repo, outputs);
    assert.equal(state.status, "failed");
    assert.deepEqual(stages, ["start", "spec"]);
    assert.match(outputs[0]!, /FAIL: no spec: \.scratch\/calc\/spec\.md/);
  });

  it("sends an audit back that leaves out a point of the spec, but not for an example in code", async () => {
    const output = await complaint(audit(ADD, OFFLINE));
    assert.match(output, /no block of its own in the audit that quotes it word for word: Says error for letters/);
    assert.doesNotMatch(output, /an example|Adds two/);
  });

  it("asks for a proof, a reason, a known verdict and a ticket", async () => {
    const output = await complaint(audit(
      point("met", "Adds two numbers", "Proof: there is a test"),
      point("gap", "Says error for letters", "Proof: `calc a b` → NaN"),
      point("none", "Runs offline", "Reason:"),
      point("Mostly met", "more", "Proof: `x`"),
      "###  \n> even more\n",
    ));
    assert.match(output, /point 1 \(met\) has no line "Proof:"/);
    assert.match(output, /point 2 \(gap\) names no ticket/);
    assert.match(output, /point 3 \(none\) has no line "Reason:"/);
    assert.match(output, /point 4 has the verdict "mostly"/);
    assert.match(output, /point 5 has the verdict "missing"/);
  });

  it("wants a new ticket for a gap, and an open one for what is still to come", async () => {
    assert.match(await complaint(audit(ADD, GAP, OFFLINE)), /names ticket 04, which is not in/);
    assert.match(await complaint(audit(ADD, GAP.replace("04", "02"), OFFLINE)), /02-errors\.md, which was there before/);
    assert.match(await complaint(audit(ADD, GAP.replace("04", "3"), OFFLINE)), /names the audit's own ticket/);
    assert.match(await complaint(audit(ADD, ERRORS, point("open", "Runs offline", "Ticket: 01"))), /01-add\.md, which is done/);
    assert.match(await complaint(audit(ADD, ERRORS, OFFLINE), { [GAP_PATH]: gapTicket }), /belongs to no gap/);
  });

  it("wants tickets the board can read", async () => {
    const output = await complaint(audit(ADD, GAP, OFFLINE), { [GAP_PATH]: "# Say error\n\nStatus: open\n" });
    for (const part of [/does not begin with "# 04: <title>"/, /no line "\*\*Status:/, /no line "\*\*Blocked by:/, /no acceptance criterion/]) assert.match(output, part);
  });

  it("finds a short point left out that is part of a longer one, and one that is there twice", async () => {
    const repo = auditRepo("# Calc\n\n- Adds\n- Adds two numbers\n- Says error\n- Says error\n");
    const output = await complaint(audit(ADD, point("met", "Says error", "Proof: `calc a b` → error")), {}, repo, audit(
      point("met", "Adds", "Proof: `x`"), ADD, point("met", "Says error", "Proof: `x`"), point("met", "Says error", "Proof: `x`"),
    ));
    assert.match(output, /word for word: Adds$/m);
    assert.match(output, /word for word: Says error$/m);
    assert.doesNotMatch(output, /Adds two numbers/);
  });

  it("wants the whole point, also the lines it goes on in", async () => {
    assert.match(await complaint(audit(ADD, point("met", "Says `error` for", "Proof: `calc a b` → error"), OFFLINE)), /word for word: Says error for letters/);
  });

  it("reads the lines of a point however they are set, and a ticket with its title", async () => {
    const points = [
      point("met", "Adds two numbers", "- **Proof**: `calc 2 3` → 5"),
      point("gap", "Says error for letters", "**Proof:** `calc a b` → NaN\n- **Ticket**: 04 – Say error (story 2)"),
      point("unchecked", "Runs offline", "**Reason**: no network to cut"),
    ];
    const { run: state, stages } = await run((node, _visit, cwd) => {
      if (node === "inspect") files(cwd, { [`${DIR}/audit.md`]: audit(...points), [GAP_PATH]: gapTicket });
      return node === "review" ? APPROVE : "done";
    });
    assert.deepEqual(stages, ["start", "spec", "inspect", "points", "review", "again", "resolve", "exit"]);
    const next = (await loadTickets(state.worktree)).find((t) => t.number === "05")!;
    assert.deepEqual(next.blockedBy, ["04"]);
  });

  it("wants a number of its own for each new ticket", async () => {
    const output = await complaint(audit(ADD, GAP.replace("04", "02"), OFFLINE), { [`${DIR}/issues/02-a-second.md`]: gapTicket.replace("04", "02") });
    assert.match(output, /number 02 is taken by .*02-errors\.md/);
  });

  it("counts a ticket as done however its status is written", async () => {
    const repo = auditRepo();
    files(repo, { [`${DIR}/issues/02-errors.md`]: "# 02: Errors\n\nStatus: `Resolved`\n" });
    git(repo, "commit", "-qam", "done");
    const outputs: string[] = [];
    await run((node, _visit, cwd) => {
      if (node === "inspect") files(cwd, { [`${DIR}/audit.md`]: audit(ADD, ERRORS, OFFLINE) });
      return node === "review" ? APPROVE : "done";
    }, repo, outputs);
    assert.doesNotMatch(outputs[0]!, /Open ticket/);
  });

  it("says so when the spec has no list to check against", async () => {
    const outputs: string[] = [];
    await run((node, _visit, cwd) => {
      if (node === "inspect") files(cwd, { [`${DIR}/audit.md`]: audit(ADD) });
      return node === "review" ? APPROVE : "done";
    }, auditRepo("# Calc\n\nAdds two numbers.\n"), outputs);
    assert.match(outputs[1]!, /The spec has no list: whether a point is left out is the review's part/);
  });

  it("takes a declined gap for decided: the next audit is not blocked by it", async () => {
    const outputs: string[] = [];
    const repo = auditRepo();
    files(repo, { [`${DIR}/issues/02-errors.md`]: "# 02: Errors\n\n**Status:** wontfix\n" });
    git(repo, "commit", "-qam", "declined");
    const { stages } = await run((node, _visit, cwd) => {
      if (node === "inspect") files(cwd, { [`${DIR}/audit.md`]: audit(ADD, point("declined", "Says error for letters", "Ticket: 02"), OFFLINE) });
      return node === "review" ? APPROVE : "done";
    }, repo, outputs);
    assert.deepEqual(stages, ["start", "spec", "inspect", "points", "review", "again", "resolve", "exit"], outputs[1]);
    assert.match(outputs[0]!, /Declined ticket: .*02-errors\.md/);
    assert.match(await complaint(audit(ADD, point("declined", "Says error for letters", "Ticket: 02"), OFFLINE)), /declined.*02-errors\.md, whose status is not wontfix/);
  });

  it("takes no change to the code, the spec or other tickets", async () => {
    const output = await complaint(audit(ADD, ERRORS, OFFLINE), { "code.txt": "fixed it at once", [`${DIR}/spec.md`]: `${SPEC}\n`, [TICKET_PATH]: TICKET });
    assert.match(output, /not code\.txt: restore it/);
    assert.match(output, /not \.scratch\/calc\/spec\.md: restore it/);
    assert.match(output, /does not change other tickets: restore \.scratch\/calc\/issues\/01-add\.md/);
  });

  it("can be returned with notes, which inspect and review see", async () => {
    const first = await run((node, _visit, cwd) => {
      if (node === "inspect") files(cwd, { [`${DIR}/audit.md`]: audit(ADD, ERRORS, OFFLINE) });
      return node === "review" ? APPROVE : "done";
    });
    assert.equal(first.run.status, "succeeded", first.run.error);
    const before = first.prompts.length;
    await first.manager.returnRun(first.run.id, "check the offline point again");
    await settleRun(first.run);
    assert.equal(first.run.status, "succeeded", first.run.error);
    const note = first.run.history.find((s) => s.type === "note")!;
    assert.equal(note.summary, "returned to inspect");
    assert.deepEqual(first.run.history.slice(first.run.history.indexOf(note) + 1).map((s) => s.nodeId), ["inspect", "points", "review", "again", "resolve", "exit"]);
    const after = first.prompts.slice(before);
    assert.ok(after.find((p) => p.startsWith("inspect: "))!.includes("check the offline point again"));
    assert.ok(after.find((p) => p.startsWith("review: "))!.includes("check the offline point again"));
  });
});
