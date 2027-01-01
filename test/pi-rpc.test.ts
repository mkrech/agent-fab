import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { type LlmSessionOptions, ModelError } from "../src/engine/types.ts";
import { PiRpcProcess, PiSession, checkModel } from "../src/exec/pi-rpc.ts";
import type { Sandbox } from "../src/exec/sandbox.ts";
import { createTestBox } from "./box.ts";
import { makeRepo, tempDir, waitFor } from "./helpers.ts";

// A fake `pi --mode rpc`: answers commands as JSON lines. FAKE_PI_MODE decides how it answers a
// prompt, FAKE_PI_SLEEP starts a `sleep` child like a dev server started by pi's bash tool.
const FAKE_PI = `#!/usr/bin/env node
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const mode = process.env.FAKE_PI_MODE ?? "ok";
const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const parseModel = (value) => {
  const [provider, ...id] = value.split("/");
  return { provider, id: id.join("/") };
};
const cliModel = arg("--model");
let currentModel = process.env.FAKE_PI_NO_MODEL === "1"
  ? undefined
  : process.env.FAKE_PI_MODEL
    ? parseModel(process.env.FAKE_PI_MODEL)
    : cliModel
      ? { provider: arg("--provider") ?? process.env.FAKE_PI_PROVIDER ?? "prov", id: cliModel }
      : { provider: "prov", id: "a" };
if (process.env.FAKE_PI_SLEEP) {
  const child = spawn("sleep", [process.env.FAKE_PI_SLEEP], { stdio: "ignore" });
  if (process.env.FAKE_PI_SLEEP_PID_FILE) writeFileSync(process.env.FAKE_PI_SLEEP_PID_FILE, String(child.pid));
}
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
let waiting = false;
let lastText = "done";
createInterface({ input: process.stdin }).on("line", (line) => {
  const cmd = JSON.parse(line);
  const ok = (data) => send({ type: "response", id: cmd.id, success: true, data });
  switch (cmd.type) {
    case "get_state": {
      const answer = () => ok({
        marker: [process.env.AGENT_FAB, process.env.PI_FAB ?? null],
        ...(process.env.FAKE_PI_SESSION_FILE ? { sessionFile: process.env.FAKE_PI_SESSION_FILE } : {}),
        ...(currentModel ? { model: currentModel } : {}),
      });
      const delay = Number(process.env.FAKE_PI_GET_STATE_DELAY ?? 0);
      if (delay > 0) return void setTimeout(answer, delay);
      return answer();
    }
    case "prompt":
      if (mode === "fail") return send({ type: "response", id: cmd.id, success: false, error: "boom" });
      if (mode === "handled") return ok({ disposition: "handled" });
      if (mode === "exit-child") {
        spawn(process.execPath, ["-e", "setTimeout(() => {}, 3000)"], { stdio: ["ignore", "inherit", "inherit"] });
        process.exit(5);
      }
      if (mode === "exit-reason") {
        ok({});
        return void process.stderr.write("Sandbox: too much was sent\\n", () => process.exit(1));
      }
      if (mode === "wait") {
        waiting = true;
        lastText = "";
        return ok({});
      }
      ok({});
      if (process.env.FAKE_PI_SWITCH_MODEL) currentModel = parseModel(process.env.FAKE_PI_SWITCH_MODEL);
      if (mode === "model-error") {
        send({ type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "403 Forbidden" } });
      }
      return send({ type: "agent_settled", aborted: false });
    case "abort":
      ok({});
      if (waiting) {
        waiting = false;
        send({ type: "agent_settled", aborted: true });
      }
      return;
    case "get_last_assistant_text":
      return ok({ text: lastText });
    default:
      return ok({});
  }
});
`;

let dir: string;
let fakePi: string;

before(() => {
  dir = tempDir("agent-fab-rpc-");
  fakePi = join(dir, "fake-pi.mjs");
  writeFileSync(fakePi, FAKE_PI);
  chmodSync(fakePi, 0o755);
});

function sessionOptions(env: Record<string, string>): LlmSessionOptions {
  return {
    runId: "r1",
    nodeId: "n1",
    kind: "agent",
    cwd: dir,
    env,
    sessionName: "test",
    onLog: () => {},
    onStats: () => {},
    onUiRequest: async () => ({ cancelled: true }),
  };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

const T = { timeout: 15_000 };

describe("PiSession.prompt leaves no unhandled rejection", () => {
  const rejections: unknown[] = [];
  const onRejection = (reason: unknown) => rejections.push(reason);
  before(() => process.on("unhandledRejection", onRejection));
  after(() => process.off("unhandledRejection", onRejection));

  async function settle() {
    await new Promise((r) => setTimeout(r, 200));
  }

  it("when the prompt request fails and the session is closed afterwards", T, async () => {
    rejections.length = 0;
    const session = await PiSession.open(sessionOptions({ FAKE_PI_MODE: "fail" }), dir, fakePi);
    await assert.rejects(session.prompt("hello"), /boom/);
    await session.close();
    await settle();
    assert.deepEqual(rejections, []);
  });

  it("when pi handles the prompt itself and the session is closed afterwards", T, async () => {
    rejections.length = 0;
    const session = await PiSession.open(sessionOptions({ FAKE_PI_MODE: "handled" }), dir, fakePi);
    assert.deepEqual(await session.prompt("/command"), { text: "", aborted: false });
    await session.close();
    await settle();
    assert.deepEqual(rejections, []);
  });

  it("a normal prompt still returns the last assistant text", T, async () => {
    rejections.length = 0;
    const session = await PiSession.open(sessionOptions({}), dir, fakePi);
    assert.deepEqual(await session.prompt("hello"), { text: "done", aborted: false });
    await session.close();
    await settle();
    assert.deepEqual(rejections, []);
  });

  it("a failed model call (stopReason error) rejects with ModelError instead of an empty success", T, async () => {
    rejections.length = 0;
    const session = await PiSession.open(sessionOptions({ FAKE_PI_MODE: "model-error" }), dir, fakePi);
    await assert.rejects(session.prompt("hello"), (err: Error) => err instanceof ModelError && /403 Forbidden/.test(err.message));
    await session.close();
    await settle();
    assert.deepEqual(rejections, []);
  });

  it("rejects promptly when pi exits while a child still keeps its stdout and stderr open", T, async () => {
    rejections.length = 0;
    const session = await PiSession.open(sessionOptions({ FAKE_PI_MODE: "exit-child" }), dir, fakePi);
    const started = Date.now();
    await assert.rejects(session.prompt("hello"), /pi exited/);
    assert.ok(Date.now() - started < 2000, `prompt rejected after ${Date.now() - started} ms`);
    await session.close();
    await settle();
    assert.deepEqual(rejections, []);
  });
});

describe("checkModel", () => {
  it("passes when the model answers", T, async () => {
    await checkModel({ cwd: dir, provider: "kiro", model: "m", command: fakePi });
  });

  it("rejects with the provider's error message", T, async () => {
    process.env.FAKE_PI_MODE = "model-error";
    try {
      await assert.rejects(checkModel({ cwd: dir, command: fakePi }), (err: Error) => err instanceof ModelError && /403 Forbidden/.test(err.message));
    } finally {
      delete process.env.FAKE_PI_MODE;
    }
  });
});

describe("PiSession.prompt cancellation", () => {
  it("an abort right after prompt() is not lost with a slow get_state", { timeout: 3000 }, async () => {
    const session = await PiSession.open(
      sessionOptions({ FAKE_PI_MODE: "wait", FAKE_PI_GET_STATE_DELAY: "300" }),
      dir,
      fakePi,
    );
    const pending = session.prompt("wait");
    await session.abort();
    assert.deepEqual(await pending, { text: "", aborted: true });
    await session.close();
  });
});

describe("PiSession model", () => {
  it("reports the model from get_state: default, named, changed between stages, resumed, or silent", T, async () => {
    const plain = await PiSession.open(sessionOptions({}), dir, fakePi);
    assert.equal(plain.model, "prov/a", "pi's default model");
    await plain.close();

    const named = await PiSession.open({ ...sessionOptions({}), provider: "prov", model: "b" }, dir, fakePi);
    assert.equal(named.model, "prov/b", "the model pi really runs with");
    await named.close();

    const changing = await PiSession.open(sessionOptions({ FAKE_PI_SWITCH_MODEL: "other/c" }), dir, fakePi);
    assert.equal(changing.model, "prov/a");
    await changing.prompt("first stage");
    assert.equal(changing.model, "prov/a", "the first stage keeps its model");
    await changing.refreshModel();
    assert.equal(changing.model, "other/c", "the next stage reports the changed model");
    await changing.prompt("second stage");
    await changing.close();

    const sessionFile = join(dir, "resumed-session.jsonl");
    writeFileSync(sessionFile, "{}\n");
    const resumed = await PiSession.open({ ...sessionOptions({ FAKE_PI_MODEL: "prov/b", FAKE_PI_SESSION_FILE: sessionFile }), resume: sessionFile }, dir, fakePi);
    assert.equal(resumed.resumed, true);
    assert.equal(resumed.model, "prov/b");
    await resumed.close();

    const silent = await PiSession.open(sessionOptions({ FAKE_PI_NO_MODEL: "1" }), dir, fakePi);
    assert.equal(silent.model, undefined, "pi without a model in get_state tells nothing");
    await silent.close();
  });

  it("looks for the session to resume in the box, whose files the host does not see", T, async () => {
    const box = await createTestBox().open({ id: "resume", repo: makeRepo({ "a.txt": "a\n" }), branch: "main", base: "main", prepareHome: () => {}, limits: { memory: 0, cpus: 1 } });
    // the box has the file under a name the host does not know
    const asked: string[] = [];
    const sandbox: Sandbox = {
      ...box,
      spawn(command, args, options) {
        if (command !== "test") return box.spawn(command, args, options);
        asked.push(args.at(-1)!);
        return box.spawn("test", ["-n", args.at(-1) === "/sandbox/there.jsonl" ? "yes" : ""], options);
      },
    };
    const open = (resume: string) => PiSession.open({ ...sessionOptions({ FAKE_PI_SESSION_FILE: resume }), resume }, dir, fakePi, [], sandbox);
    const there = await open("/sandbox/there.jsonl");
    assert.equal(there.resumed, true);
    await there.close();
    const onHostOnly = join(dir, "host-only.jsonl");
    writeFileSync(onHostOnly, "{}\n");
    const gone = await open(onHostOnly);
    assert.equal(gone.resumed, false, "a file of the host does not count");
    await gone.close();
    assert.deepEqual(asked, ["/sandbox/there.jsonl", onHostOnly]);
    await box.stopAll?.();
  });

  it("says why pi, or the sandbox around it, ended during a stage", T, async () => {
    const session = await PiSession.open(sessionOptions({ FAKE_PI_MODE: "exit-reason" }), dir, fakePi);
    await assert.rejects(session.prompt("go"), /pi exited during the stage: Sandbox: too much was sent/);
    await session.close();
  });
});

describe("PiRpcProcess", () => {
  it("stop() also ends processes pi started", T, async () => {
    const secs = `20.${Math.floor(Math.random() * 1_000_000)}`;
    const pidFile = join(dir, `child-${secs}.pid`);
    const proc = new PiRpcProcess({ command: fakePi, cwd: dir, args: [], env: { FAKE_PI_SLEEP: secs, FAKE_PI_SLEEP_PID_FILE: pidFile } });
    let childPid: number | undefined;
    try {
      await proc.start();
      await waitFor(() => existsSync(pidFile) && Number(readFileSync(pidFile, "utf8")) > 0, "fake pi did not start its child", 3000);
      childPid = Number(readFileSync(pidFile, "utf8"));
      assert.equal(alive(childPid), true, "the child of pi is running");
      await proc.stop();
      await waitFor(() => !alive(childPid!), "child of pi still running after stop()", 3000);
      childPid = undefined;
    } finally {
      await proc.stop().catch(() => {});
      if (childPid !== undefined && alive(childPid)) {
        try {
          process.kill(childPid, "SIGKILL");
        } catch {
          // already gone
        }
      }
    }
  });

  it("AGENT_FAB=1 cannot be overridden, and PI_FAB is neither set nor passed on", T, async () => {
    const proc = new PiRpcProcess({ command: fakePi, cwd: dir, args: [], env: { AGENT_FAB: "0", PI_FAB: "0" } });
    await proc.start();
    const state = (await proc.request({ type: "get_state" })) as { marker?: (string | null)[] };
    await proc.stop();
    assert.deepEqual(state.marker, ["1", null]);
  });
});
