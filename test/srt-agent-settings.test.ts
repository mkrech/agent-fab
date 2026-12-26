// srt agent settings: AGENT_FAB_PI and --pi commands with paths with spaces, and opencode's
// settings, linked subfolders and auth.json reaching srt allowRead.

import assert from "node:assert/strict";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { createOpencodeBackend } from "../src/exec/acp.ts";
import { srtProvider } from "../src/exec/srt.ts";
import {
  cleanupSrtTests,
  createManager,
  git,
  liveSettings,
  openSrt,
  runIn,
  settingsDuring,
  srtReady,
  tempDir,
  waitFor,
  withEnv,
  WORKFLOW,
} from "./srt-helpers.ts";

describe("srt agent settings and custom tools", () => {
  it("reads AGENT_FAB_PI and --pi commands from the home, including paths with spaces, and lists them in allowRead", { timeout: 60_000 }, async (t) => {
    if (!(await srtReady(t))) return;
    const root = tempDir("agent-fab-srt-custom-tools-");
    const personHome = join(root, "person-home");
    const toolsDir = join(personHome, "My Tools");
    mkdirSync(toolsDir, { recursive: true });
    const spacedTool = join(toolsDir, "mytool");
    writeFileSync(spacedTool, "#!/bin/sh\necho tool-ok\n", { mode: 0o755 });
    const worktree = join(root, "work");
    mkdirSync(worktree);
    const home = join(root, "private-home");
    const tmp = join(root, "private-tmp");
    mkdirSync(home, { recursive: true });
    mkdirSync(tmp, { recursive: true });
    const hostPath = process.env.PATH ?? "";

    await withEnv({ HOME: personHome, AGENT_FAB_PI: spacedTool }, async () => {
      const sandbox = await openSrt({ id: "spaced-tool", worktree, home, tmpdir: tmp });
      try {
        const settings = (await liveSettings(sandbox, home))[0]!;
        const allowRead = settings.filesystem.allowRead.map((p) => resolve(p));
        assert.ok(allowRead.includes(toolsDir), "AGENT_FAB_PI's folder with spaces is in allowRead");
        const r = await runIn(sandbox, spacedTool, []);
        assert.equal(r.code, 0, r.err);
        assert.equal(r.out, "tool-ok\n");
      } finally {
        await srtProvider.remove({ id: "spaced-tool" });
      }
    });

    // --pi passes a custom home-installed command through the built-in pi backend
    const repo = join(root, "app");
    mkdirSync(join(repo, ".board", "workflows"), { recursive: true });
    git(root, "init", "-q", "-b", "main", repo);
    git(repo, "config", "user.email", "t@t");
    git(repo, "config", "user.name", "t");
    writeFileSync(join(repo, "README.md"), "# app\n");
    writeFileSync(join(repo, ".board", "workflows", "mini.dot"), WORKFLOW);
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "init");
    const fakePi = join(toolsDir, "fake-pi.mjs");
    writeFileSync(
      fakePi,
      `#!/usr/bin/env node
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
const args = process.argv.slice(2);
const arg = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const sessionDir = arg("--session-dir");
const existing = arg("--session");
const sessionFile = existing ?? join(sessionDir, "session.jsonl");
mkdirSync(dirname(sessionFile), { recursive: true });
if (!existsSync(sessionFile)) writeFileSync(sessionFile, "{}\\n");
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  let cmd;
  try { cmd = JSON.parse(line); } catch { return; }
  let data = {};
  if (cmd.type === "get_state") data = { sessionFile, model: { provider: "fake", id: "fake-model" } };
  else if (cmd.type === "get_last_assistant_text") data = { text: "done" };
  else if (cmd.type === "get_session_stats") data = { tokens: { total: 0 }, cost: 0 };
  send({ type: "response", id: cmd.id, success: true, data });
  if (cmd.type === "prompt") send({ type: "agent_settled", aborted: false });
});
`,
      { mode: 0o755 },
    );
    await withEnv({ HOME: personHome, PATH: `${toolsDir}:/usr/bin:/bin:${hostPath}` }, async () => {
      const m = createManager({ repo, piCommand: fakePi, sandbox: "srt" });
      const info = m.listWorkflows().find((w) => w.name === "Mini")!;
      const { result: state, files: settingsFiles } = await settingsDuring(join(repo, ".board", "sandboxes"), async () => {
        const started = await m.createRun(info.path, "Custom Pi", { task: "Custom Pi" });
        await waitFor(() => started.status !== "running", 60_000);
        return started;
      });
      assert.equal(state.status, "succeeded", state.error);
      assert.ok(
        settingsFiles.some((settings) => settings.filesystem.allowRead.map((p) => resolve(p)).includes(toolsDir)),
        "--pi command folder in allowRead of a process's srt settings",
      );
      await m.discard(state.id);
    });
  });

  it("proves opencode's settings, linked subfolders and auth.json reach srt allowRead and are readable", { timeout: 60_000 }, async (t) => {
    if (!(await srtReady(t))) return;
    const root = tempDir("agent-fab-srt-opencode-");
    const personHome = join(root, "person-home");
    mkdirSync(join(personHome, ".config", "opencode", "plugins"), { recursive: true });
    mkdirSync(join(personHome, ".local", "share", "opencode"), { recursive: true });
    writeFileSync(join(personHome, ".config", "opencode", "opencode.jsonc"), '{"model":"fake/model","provider":{"test":{}}}\n');
    writeFileSync(join(personHome, ".config", "opencode", "plugins", "plugin.txt"), "plugin-data\n");
    writeFileSync(join(personHome, ".local", "share", "opencode", "auth.json"), '{"github":{"oauth":"login"}}\n');
    const fakeOpencode = join(root, "fake-opencode.mjs");
    writeFileSync(
      fakeOpencode,
      `#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const ok = (result) => send({ id: msg.id, result });
  if (msg.method === "initialize") return ok({ protocolVersion: 1, agentCapabilities: {} });
  if (msg.method === "session/new") return ok({ sessionId: "ses_1", configOptions: [] });
  if (msg.method === "session/set_config_option") return ok({ configOptions: [] });
  if (msg.method === "session/prompt") {
    const configDir = join(process.env.XDG_CONFIG_HOME, "opencode");
    const data = {
      config: readFileSync(join(configDir, "opencode.jsonc"), "utf8"),
      plugin: readFileSync(join(configDir, "plugins", "plugin.txt"), "utf8"),
      auth: readFileSync(join(process.env.XDG_DATA_HOME, "opencode", "auth.json"), "utf8"),
    };
    writeFileSync(join(process.cwd(), "opencode-read.json"), JSON.stringify(data));
    send({ method: "session/update", params: { sessionId: "ses_1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } } } });
    return ok({ stopReason: "end_turn" });
  }
  if (msg.method === "session/delete") return ok({});
  send({ id: msg.id, error: { code: -32601, message: "not found" } });
});
`,
      { mode: 0o755 },
    );
    const repo = join(root, "app");
    mkdirSync(join(repo, ".board", "workflows"), { recursive: true });
    git(root, "init", "-q", "-b", "main", repo);
    git(repo, "config", "user.email", "t@t");
    git(repo, "config", "user.name", "t");
    writeFileSync(join(repo, "README.md"), "# app\n");
    writeFileSync(join(repo, ".board", "workflows", "mini.dot"), WORKFLOW);
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "init");
    await withEnv({ HOME: personHome }, async () => {
      const m = createManager({ repo, backends: [createOpencodeBackend(fakeOpencode)], sandbox: "srt" });
      const info = m.listWorkflows().find((w) => w.name === "Mini")!;
      const { result: state, files: settingsFiles } = await settingsDuring(join(repo, ".board", "sandboxes"), async () => {
        const started = await m.createRun(info.path, "Opencode", { task: "Opencode" });
        await waitFor(() => started.status !== "running", 60_000);
        return started;
      });
      assert.equal(state.status, "succeeded", state.error);
      const agentSettings = settingsFiles.find((settings) => settings.network.allowLocalBinding === true);
      assert.ok(agentSettings, "opencode process settings found while the run was working");
      assert.ok(agentSettings.network.allowedDomains.includes("models.opencode.ai"), "opencode's own hosts are open");
      const allowRead = agentSettings.filesystem.allowRead.map((p) => resolve(p));
      assert.ok(allowRead.includes(realpathSync(join(personHome, ".config", "opencode"))), "opencode config folder in allowRead");
      assert.ok(allowRead.includes(realpathSync(join(personHome, ".config", "opencode", "plugins"))), "opencode linked subfolder in allowRead");
      assert.ok(allowRead.includes(realpathSync(join(personHome, ".local", "share", "opencode", "auth.json"))), "opencode auth.json in allowRead");
      assert.ok(
        (m.get(state.id)?.log ?? []).some((entry) => /every server on this machine/.test(entry.text) && /opencode/.test(entry.text)),
        "the run's log says opencode reaches every server on this machine",
      );
      const read = JSON.parse(readFileSync(join(state.worktree, "opencode-read.json"), "utf8")) as { config: string; plugin: string; auth: string };
      assert.match(read.config, /fake\/model/);
      assert.equal(read.plugin, "plugin-data\n");
      assert.match(read.auth, /"oauth":"login"/);
      await m.discard(state.id);
    });
  });
});

after(cleanupSrtTests);
