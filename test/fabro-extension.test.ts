// Workflows are .dot files. The old .fabro extension is no longer loaded; leftover files are named
// and told to be renamed to .dot.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import type { Backlog } from "../src/board/backlog.ts";
import type { Board } from "../src/board/board.ts";
import { BUNDLED_WORKFLOWS, legacyWorkflowFiles, listWorkflowsOf, RunManager } from "../src/board/manager.ts";
import { installBoardFiles } from "../src/board/setup.ts";
import { BoardApp } from "../src/tui/app.ts";
import { stripTerminalSequences } from "../src/tui/terminal-text.ts";
import { loadWorkflowFile } from "../src/workflow/load.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "agent-fab-legacy-")));
after(() => rmSync(root, { recursive: true, force: true }));
const BIN = resolve(import.meta.dirname, "../bin/agent-fab.ts");

/** A repo whose .board/workflows holds the bundled examples renamed to .fabro, as older versions set it up */
function oldRepo(name: string): string {
  const repo = join(root, name);
  mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init"], { cwd: repo });
  const target = join(repo, ".board", "workflows");
  cpSync(BUNDLED_WORKFLOWS, target, { recursive: true });
  const rename = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) rename(path);
      else if (entry.name.endsWith(".dot")) cpSync(path, path.replace(/\.dot$/, ".fabro")), rmSync(path);
    }
  };
  rename(target);
  return repo;
}

const cleanEnv = () => {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key === "PI_FAB" || key.startsWith("PI_FAB_")) delete env[key];
  return env;
};

describe("workflow file extensions", () => {
  it("the bundled workflows are .dot files", () => {
    const files = readdirSync(BUNDLED_WORKFLOWS, { recursive: true }).map(String);
    assert.ok(files.includes("implement-ticket.dot") && files.includes(join("lib", "deliver-pr.dot")));
    assert.ok(!files.some((f) => f.endsWith(".fabro")));
  });

  it("a .fabro file is not loaded and says to rename it to .dot", () => {
    const dir = join(root, "files");
    mkdirSync(dir);
    writeFileSync(join(dir, "old.fabro"), "digraph Old {}");
    const { workflow, diagnostics } = loadWorkflowFile(join(dir, "old.fabro"));
    assert.equal(workflow, undefined);
    assert.match(diagnostics.map((d) => d.message).join("\n"), /old\.fabro.*no longer loaded.*rename it to old\.dot/);
  });

  it("the board lists only .dot workflows, and uses the bundled lib when only .fabro files exist", () => {
    const repo = oldRepo("board");
    const manager = new RunManager({ repo, executors: () => { throw new Error("no runs"); } });
    const listed = manager.listWorkflows();
    assert.ok(!listed.some((w) => w.path.endsWith(".fabro")));
    const feature = listed.filter((w) => w.name === "ImplementTicket");
    assert.equal(feature.length, 1);
    assert.equal(feature[0]!.bundled, true);
    assert.ok(manager.deliveryPath().endsWith(join("examples", "workflows", "lib", "deliver-pr.dot")));
    assert.ok(manager.updatePath().endsWith(join("examples", "workflows", "lib", "update.dot")));
    const legacy = legacyWorkflowFiles(join(repo, ".board"));
    assert.ok(legacy.some((f) => f.endsWith(join(".board", "workflows", "implement-ticket.fabro"))));
    assert.ok(legacy.some((f) => f.endsWith(join(".board", "workflows", "lib", "deliver-pr.fabro"))));
  });

  it("the board names leftover .fabro files in .board/workflows and its lib and says to rename them", () => {
    const repo = join(root, "warn");
    mkdirSync(join(repo, ".board", "workflows", "lib"), { recursive: true });
    const old = join(repo, ".board", "workflows", "old.fabro");
    const oldLib = join(repo, ".board", "workflows", "lib", "update.fabro");
    writeFileSync(old, "digraph Old {}");
    writeFileSync(oldLib, "digraph Update {}");
    const manager = new RunManager({ repo, noGit: true });
    const backlog = { all: () => [], get: () => undefined, refreshIfStale() {}, refresh: async () => {} } as unknown as Backlog;
    const app = new BoardApp({
      manager: manager as unknown as Board,
      backlog,
      tui: { requestRender() {} },
      terminal: { rows: 30, columns: 500 },
      demo: false,
      onQuit: () => {},
    });
    const text = app.render(500).map((line) => stripTerminalSequences(line).trimEnd()).join("\n");
    assert.match(text, /\.board\/workflows\/old\.fabro.*rename to \.board\/workflows\/old\.dot/);
    assert.match(text, /\.board\/workflows\/lib\/update\.fabro.*rename to \.board\/workflows\/lib\/update\.dot/);
    assert.match(text, /Rename them to \.dot/);
  });

  it("agent-fab check names a .fabro file and says to rename it to .dot", () => {
    const dir = join(root, "check-file");
    mkdirSync(dir);
    const file = join(dir, "old.fabro");
    writeFileSync(file, "digraph Old {}");
    const result = spawnSync(process.execPath, [BIN, "check", file], { encoding: "utf8", env: cleanEnv() });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, /old\.fabro/);
    assert.match(result.stdout, /rename it to old\.dot/);
  });

  it("agent-fab check of a .board/workflows .dot file also names leftover .fabro files in its lib", () => {
    const repo = join(root, "check-repo");
    const workflows = join(repo, ".board", "workflows");
    mkdirSync(join(workflows, "lib"), { recursive: true });
    const good = join(workflows, "good.dot");
    writeFileSync(good, `digraph Good { graph [goal="{{ inputs.task }}"] start [shape=Mdiamond] exit [shape=Msquare] a [prompt="a"] start -> a -> exit }`);
    writeFileSync(join(workflows, "old.fabro"), "digraph Old {}");
    writeFileSync(join(workflows, "lib", "update.fabro"), "digraph Update {}");
    const result = spawnSync(process.execPath, [BIN, "check", good], { encoding: "utf8", env: cleanEnv() });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, /old\.fabro/);
    assert.match(result.stdout, /rename it to old\.dot/);
    assert.match(result.stdout, /update\.fabro/);
    assert.match(result.stdout, /rename it to update\.dot/);
  });

  it("init adds the .dot copy even when a repo has only .fabro files", () => {
    const repo = oldRepo("init");
    installBoardFiles(repo, () => {});
    assert.equal(existsSync(join(repo, ".board", "workflows", "implement-ticket.dot")), true);
    assert.equal(existsSync(join(repo, ".board", "workflows", "lib", "update.dot")), true);
    assert.ok(listWorkflowsOf(join(repo, ".board")).some((w) => w.path.endsWith("implement-ticket.dot") && !w.bundled));
  });
});
