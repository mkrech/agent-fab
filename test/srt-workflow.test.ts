// srt workflow: a ticket through implement-ticket in a sandbox with a fake agent, from start to
// merge, also through an autopilot pass.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { AutoPilot } from "../src/board/auto.ts";
import { createPiBackend } from "../src/exec/pi-backend.ts";
import {
  cleanupSrtTests,
  createManager,
  git,
  settingsDuring,
  srtReady,
  tempDir,
  waitFor,
  withEnv,
} from "./srt-helpers.ts";

describe("srt ticket workflow and autopilot", () => {
  it("runs a ticket through implement-ticket in a sandbox with a fake agent, from start to merge, also through an autopilot pass", { timeout: 120_000 }, async (t) => {
    if (!(await srtReady(t))) return;
    const root = tempDir("agent-fab-srt-ticket-");
    const personHome = join(root, "person-home");
    mkdirSync(join(personHome, ".pi", "agent", "extensions"), { recursive: true });
    mkdirSync(join(personHome, ".ssh"), { recursive: true });
    writeFileSync(join(personHome, ".pi", "agent", "settings.json"), JSON.stringify({ defaultProvider: "fake", defaultModel: "fake-model" }));
    writeFileSync(join(personHome, ".pi", "agent", "extensions", "tool.txt"), "extension data\n");
    writeFileSync(join(personHome, ".ssh", "id_rsa"), "private ssh key\n");
    const fakePi = join(root, "fake-pi.mjs");
    writeFileSync(
      fakePi,
      `#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
const args = process.argv.slice(2);
const arg = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const sessionDir = arg("--session-dir");
const existing = arg("--session");
const sessionFile = existing ?? join(sessionDir, "session.jsonl");
mkdirSync(dirname(sessionFile), { recursive: true });
if (!existsSync(sessionFile)) writeFileSync(sessionFile, "{}\\n");
let last = "done";
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  let cmd;
  try { cmd = JSON.parse(line); } catch { return; }
  let data = {};
  if (cmd.type === "get_state") data = { sessionFile, model: { provider: "fake", id: "fake-model" } };
  else if (cmd.type === "get_last_assistant_text") data = { text: last };
  else if (cmd.type === "get_session_stats") data = { tokens: { total: 0 }, cost: 0 };
  else if (cmd.type === "prompt") {
    const text = String(cmd.message ?? "");
    if (/Review this branch/i.test(text)) last = '{"outcome":"succeeded","preferred_next_label":"Approve"}';
    else {
      writeFileSync(join(process.cwd(), "code.txt"), "code\\n");
      const extension = readFileSync(join(process.env.PI_CODING_AGENT_DIR, "extensions", "tool.txt"), "utf8");
      writeFileSync(join(process.cwd(), "backend-extension.txt"), extension);
      try {
        readFileSync(${JSON.stringify(join(personHome, ".ssh", "id_rsa"))});
        writeFileSync(join(process.cwd(), "backend-secret.txt"), "leaked\\n");
      } catch {}
      last = "done";
    }
    send({ type: "response", id: cmd.id, success: true, data: {} });
    send({ type: "message_end", message: { role: "assistant", stopReason: "stop" } });
    send({ type: "agent_settled", aborted: false });
    return;
  }
  send({ type: "response", id: cmd.id, success: true, data });
});
`,
      { mode: 0o755 },
    );
    const ticketPath = ".scratch/feat/issues/01-add.md";
    const ticket = "# 01: Add\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n\n- [ ] code.txt is added\n";
    const makeRepo = (name: string): string => {
      const repo = join(root, name);
      mkdirSync(join(repo, ".board", "workflows"), { recursive: true });
      git(root, "init", "-q", "-b", "main", repo);
      git(repo, "config", "user.email", "t@t");
      git(repo, "config", "user.name", "t");
      const files: Record<string, string> = {
        ".board/config.json": JSON.stringify({ sandbox: "srt" }) + "\n",
        ".board/check.sh": "test -f code.txt\n",
        [ticketPath]: ticket,
      };
      for (const [path, text] of Object.entries(files)) {
        mkdirSync(dirname(join(repo, path)), { recursive: true });
        writeFileSync(join(repo, path), text);
      }
      git(repo, "add", "-A");
      git(repo, "commit", "-qm", "init");
      return repo;
    };
    const backend = (repo: string) => createPiBackend({ sessionDir: join(repo, ".board", "sessions"), command: fakePi });
    await withEnv({ HOME: personHome }, async () => {
      // 1. a ticket started by hand goes through implement-ticket in the sandbox and merges
      const repo = makeRepo("manual");
      const m = createManager({ repo, backends: [backend(repo)] });
      const info = m.listWorkflows().find((w) => w.path.endsWith("/implement-ticket.dot"))!;
      const { result: state, files: settingsFiles } = await settingsDuring(join(repo, ".board", "sandboxes"), async () => {
        const started = await m.createRun(info.path, "01: Add", { task: "01: Add", ticket: ticketPath });
        await waitFor(() => started.status !== "running", 60_000);
        return started;
      });
      assert.equal(state.status, "succeeded", state.error);
      assert.equal(state.sandbox, "srt");
      // the backend's sandboxRead path (pi's extensions folder) reached srt's allowRead list
      assert.ok(
        settingsFiles.some((settings) =>
          settings.filesystem.allowRead.map((p) => resolve(p)).includes(realpathSync(join(personHome, ".pi", "agent", "extensions"))),
        ),
        "backend sandboxRead path is in a process's srt settings",
      );
      const agentSettings = settingsFiles.find((settings) => settings.network?.allowedDomains !== undefined && settings.filesystem.allowWrite.length > 0);
      assert.ok(agentSettings, "srt settings files were seen while the run was working");
      assert.match(git(repo, "show", `run/${state.id}:${ticketPath}`), /Status:\*\* resolved/);
      await m.merge(state.id);
      assert.equal(existsSync(join(repo, "code.txt")), true, "the run's code was merged");
      assert.equal(readFileSync(join(repo, "backend-extension.txt"), "utf8"), "extension data\n", "the agent read a path from its backend sandboxRead");
      assert.equal(existsSync(join(repo, "backend-secret.txt")), false, "the agent could not read ~/.ssh");
      assert.match(readFileSync(join(repo, ticketPath), "utf8"), /Status:\*\* resolved/);
      assert.equal(existsSync(join(repo, ".board", "sandboxes", state.id)), false, "private home removed after merge");

      // 2. the same ticket through an autopilot pass, with the sandboxed run merged into the pass branch
      const passRepo = makeRepo("pass");
      const pm = createManager({ repo: passRepo, backends: [backend(passRepo)] });
      const pilot = new AutoPilot(pm);
      pm.subscribe(() => pilot.poke());
      const pass = await pilot.start("feat");
      await waitFor(() => pilot.get(pass.id)?.status !== "running", 60_000);
      const ended = pilot.get(pass.id)!;
      assert.equal(ended.status, "finished", ended.reason);
      assert.deepEqual(ended.tickets.map((x) => `${x.number} ${x.result}`), ["01 merged"]);
      const runId = ended.tickets[0]!.run!;
      const saved = JSON.parse(readFileSync(join(passRepo, ".board", "runs", `${runId}.json`), "utf8")) as { sandbox?: string };
      assert.equal(saved.sandbox, "srt");
      await pilot.merge(pass.id);
      assert.equal(existsSync(join(passRepo, "code.txt")), true, "the pass carried the ticket's code into main");
      assert.match(readFileSync(join(passRepo, ticketPath), "utf8"), /Status:\*\* resolved/);
    });
  });
});

after(cleanupSrtTests);
