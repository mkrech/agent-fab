// srt stopAll: ends reparented detached grandchildren, looks at the process list once for 200
// markers, and ends a detached tool whose emptied environment hides its marker.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { srtProvider } from "../src/exec/srt.ts";
import { SKIP_IN_SANDBOX } from "./in-sandbox.ts";
import {
  assertKillWaitedForGrace,
  cleanupSrtTests,
  doubleForkRootScript,
  makeRunFixture,
  openFixture,
  processAlive,
  srtReady,
  tempDir,
  termFileOf,
  waitFor,
  waitForDoubleFork,
  withEnv,
} from "./srt-helpers.ts";

describe("srt stopAll ends sandbox processes", () => {
  it("stopAll ends a reparented detached grandchild after the direct sandbox process exited", { timeout: 30_000 }, async (t) => {
    if (!(await srtReady(t))) return;
    const root = tempDir("agent-fab-srt-stopall-");
    const personHome = join(root, "person-home");
    mkdirSync(personHome, { recursive: true });
    const fixture = makeRunFixture(personHome);
    await withEnv({ HOME: personHome }, async () => {
      const sandbox = await openFixture(fixture);
      try {
        const pidFile = join(fixture.worktree, "exited-child.pid");
        const intermediatePidFile = join(fixture.worktree, "exited-intermediate.pid");
        const termFile = termFileOf(pidFile);
        const proc = sandbox.spawn(process.execPath, ["-e", doubleForkRootScript(pidFile, intermediatePidFile, true)], { stdin: "none" });
        const exit = await proc.exit;
        assert.equal(exit.code, 0, "the direct sandbox process exited normally");
        const { grandchildPid, intermediatePid } = await waitForDoubleFork(pidFile, intermediatePidFile);
        assert.equal(processAlive(intermediatePid), false, "the intermediate parent exited");
        assert.equal(processAlive(grandchildPid), true, "the reparented grandchild is still running after the direct process exited");
        assert.ok(sandbox.stopAll, "the srt sandbox supports stopAll");
        const started = Date.now();
        await sandbox.stopAll();
        assertKillWaitedForGrace(started, "stopAll");
        assert.equal(existsSync(termFile), true, "the reparented grandchild got SIGTERM before SIGKILL");
        assert.equal(processAlive(grandchildPid), false, "stopAll ended the reparented detached grandchild");
      } finally {
        await srtProvider.remove({ id: fixture.id });
      }
    });
  });

  it("stopAll looks at the process list once for 200 markers", { timeout: 60_000, skip: SKIP_IN_SANDBOX }, async (t) => {
    if (process.platform === "linux") {
      t.skip("the process list look is counted with ps on macOS; srt is not supported on Linux yet");
      return;
    }
    const root = tempDir("agent-fab-srt-stopall-looks-");
    const personHome = join(root, "person-home");
    mkdirSync(personHome, { recursive: true });
    const fixture = makeRunFixture(personHome);
    const binDir = join(root, "bin");
    mkdirSync(binDir);
    const looksFile = join(root, "ps-looks");
    const fakeSrt = join(binDir, "srt");
    const fakePs = join(binDir, "ps");
    const realPs = execFileSync("sh", ["-c", "command -v ps"], { encoding: "utf8" }).trim();
    writeFileSync(
      fakeSrt,
      `#!/bin/sh
while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do
  shift
done
if [ "$1" = "--" ]; then
  shift
fi
exec "$@"
`,
      { mode: 0o755 },
    );
    writeFileSync(
      fakePs,
      `#!/bin/sh
printf x >> "$AGENT_FAB_TEST_PS_LOOKS"
exec '${realPs.replace(/'/g, `'\\''`)}' "$@"
`,
      { mode: 0o755 },
    );
    const hostPath = process.env.PATH ?? "";
    await withEnv({ HOME: personHome, AGENT_FAB_SRT: fakeSrt, PATH: `${binDir}:${hostPath}`, AGENT_FAB_TEST_PS_LOOKS: looksFile }, async () => {
      const sandbox = await openFixture(fixture);
      try {
        const spawned = Array.from({ length: 200 }, () => sandbox.spawn("/bin/sh", ["-c", "exit 0"], { stdin: "none" }));
        await Promise.all(spawned.map((proc) => proc.exit));
        // let the ended processes drop out of the sandbox's live process list
        await new Promise((resolve) => setTimeout(resolve, 50));
        writeFileSync(looksFile, "");
        assert.ok(sandbox.stopAll, "the srt sandbox supports stopAll");
        await sandbox.stopAll();
        assert.equal(readFileSync(looksFile, "utf8").length, 1, "stopAll looked at the process list once for 200 markers");
      } finally {
        await srtProvider.remove({ id: fixture.id });
      }
    });
  });

  it("stopAll ends a detached tool whose emptied environment hides its marker, through the process tree", { timeout: 30_000 }, async (t) => {
    if (!(await srtReady(t))) return;
    const root = tempDir("agent-fab-srt-tree-stopall-");
    const personHome = join(root, "person-home");
    mkdirSync(personHome, { recursive: true });
    const fixture = makeRunFixture(personHome);
    let toolPid: number | undefined;
    await withEnv({ HOME: personHome }, async () => {
      const sandbox = await openFixture(fixture);
      try {
        const pidFile = join(fixture.worktree, "hidden-tool.pid");
        const script = `const { spawn } = require("node:child_process");
const fs = require("node:fs");
const child = spawn("/usr/bin/env", ["-i", "/bin/sleep", "60"], { detached: true, stdio: "ignore" });
child.unref();
fs.writeFileSync("hidden-tool.pid", String(child.pid));
setInterval(() => {}, 1000);`;
        const proc = sandbox.spawn(process.execPath, ["-e", script], { stdin: "none" });
        await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "", 10_000);
        toolPid = Number(readFileSync(pidFile, "utf8"));
        assert.equal(processAlive(toolPid), true, "the detached tool runs inside the sandbox");
        assert.ok(sandbox.stopAll, "the srt sandbox supports stopAll");
        await sandbox.stopAll();
        assert.equal(processAlive(toolPid), false, "stopAll ended the detached tool through the process tree");
        await proc.exit.catch(() => {});
      } finally {
        if (toolPid !== undefined) {
          try {
            process.kill(toolPid, "SIGKILL");
          } catch {
            // already gone
          }
        }
        await srtProvider.remove({ id: fixture.id });
      }
    });
  });
});

after(cleanupSrtTests);
