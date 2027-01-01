// The grace period between SIGTERM and SIGKILL: 5 seconds outside tests, never shortened by
// .board/config.json or an environment variable, and a shorter explicit grace still sends SIGTERM
// first and SIGKILL only after it.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { RunManager } from "../src/board/manager.ts";
import { KILL_GRACE_MS, stopProcessGroup } from "../src/exec/process-group.ts";
import { makeRepo, tempDir, waitFor } from "./helpers.ts";

const managers: RunManager[] = [];
after(async () => {
  for (const m of managers) await m.shutdown().catch(() => {});
});

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("kill grace period", () => {
  it("stays 5 seconds and is not changed by .board/config.json or an environment variable", { timeout: 30_000 }, async () => {
    assert.equal(KILL_GRACE_MS, 5_000);
    const childScript = `const fs = require("node:fs"); process.on("SIGTERM", () => { fs.writeFileSync("ignored-child.pid.term", String(Date.now())); }); fs.writeFileSync("ignored-child.pid", String(process.pid)); setInterval(() => {}, 1000);`;
    const repo = makeRepo({
      "hang.js": `const { spawn } = require("node:child_process"); spawn(process.execPath, ["-e", ${JSON.stringify(childScript)}], { stdio: "ignore", detached: false }); setInterval(() => {}, 1000);\n`,
      ".board/workflows/hang.dot": `digraph Hang {
  graph [goal="{{ inputs.task }}"]
  start [shape=Mdiamond] exit [shape=Msquare]
  work [script="node hang.js"]
  start -> work -> exit
}`,
      ".board/config.json": `${JSON.stringify({ killGraceMs: 1 })}\n`,
    });
    const savedGrace = process.env.AGENT_FAB_KILL_GRACE_MS;
    process.env.AGENT_FAB_KILL_GRACE_MS = "1";
    try {
      const m = new RunManager({ repo });
      managers.push(m);
      const info = m.listWorkflows().find((w) => w.name === "Hang")!;
      const state = await m.createRun(info.path, "Hang", { task: "Hang" });
      const pidFile = join(state.worktree, "ignored-child.pid");
      const termFile = join(state.worktree, "ignored-child.pid.term");
      await waitFor(() => existsSync(pidFile), 15_000);
      const childPid = Number(readFileSync(pidFile, "utf8"));
      const cancelling = m.cancel(state.id);
      await waitFor(() => existsSync(termFile), 10_000);
      await new Promise((resolve) => setTimeout(resolve, 600));
      assert.equal(processAlive(childPid), true, "neither the config nor the environment variable shortened the 5 s grace period");
      try {
        process.kill(childPid, "SIGKILL");
      } catch {
        // already gone
      }
      await cancelling;
      await m.discard(state.id);
    } finally {
      if (savedGrace === undefined) delete process.env.AGENT_FAB_KILL_GRACE_MS;
      else process.env.AGENT_FAB_KILL_GRACE_MS = savedGrace;
    }
  });

  it("sends SIGTERM first and SIGKILL only after an explicit shorter grace period", async () => {
    const dir = tempDir("agent-fab-kill-grace-explicit-");
    const pidFile = join(dir, "child.pid");
    const termFile = join(dir, "child.pid.term");
    const script = `const fs = require("node:fs"); process.on("SIGTERM", () => { fs.writeFileSync(${JSON.stringify(termFile)}, String(Date.now())); }); fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`;
    const child = spawn(process.execPath, ["-e", script], { stdio: "ignore", detached: true });
    await waitFor(() => existsSync(pidFile), 10_000);
    const started = Date.now();
    await stopProcessGroup(child, 300);
    const elapsed = Date.now() - started;
    assert.equal(readFileSync(pidFile, "utf8").trim(), String(child.pid));
    assert.equal(existsSync(termFile), true, "the process got SIGTERM first");
    assert.ok(elapsed >= 300, `SIGKILL came only after the 300 ms grace period (took ${elapsed} ms)`);
    assert.equal(processAlive(child.pid!), false, "the process is gone after SIGKILL");
  });
});
