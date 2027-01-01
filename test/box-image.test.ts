// The image of a box: host agent versions, the recipe key, building with Docker's cache, reasons,
// npm's left-out agents, failed and hanging builds, and cleaning old images. Docker is a fake
// program in PATH; real Docker and OpenShell tests are in box-image-box.test.ts.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  type HostAgent,
  boxImageSpec,
  detectHostAgents,
  ensureBoxImage,
  hostAgentCommands,
} from "../src/exec/box-image.ts";
import { SetupError } from "../src/engine/types.ts";
import { processGroupAlive } from "../src/exec/process-group.ts";
import { writeSetup } from "./sandbox-helpers.ts";
import { tempDir, waitFor, withEnv } from "./helpers.ts";

const FAKE_DOCKER = `
const fs = require("node:fs");
const path = require("node:path");
const STATE = process.env.FAKE_STATE_DIR;
const LOG = process.env.FAKE_LOG;
const raw = process.argv.slice(2);
fs.appendFileSync(LOG, JSON.stringify({ args: raw }) + "\\n");
let args = raw;
if (args[0] === "--host") args = args.slice(2);
function readJson(name, fallback) {
  try { return JSON.parse(fs.readFileSync(path.join(STATE, name), "utf8")); } catch { return fallback; }
}
function writeJson(name, value) {
  fs.mkdirSync(STATE, { recursive: true });
  fs.writeFileSync(path.join(STATE, name), JSON.stringify(value));
}
function stateFile(name) { return path.join(STATE, name); }
function fail(message, code = 1) { process.stderr.write(message + "\\n"); process.exit(code); }
const command = args[0];
// layers.json: a layer's name and the one it is built on; docker lists as dangling those nothing is built on
const layers = readJson("layers.json", {});
if (command === "images" && args.includes("dangling=true")) {
  const below = Object.values(layers);
  const free = Object.keys(layers).filter((layer) => layer !== "shared" && !below.includes(layer));
  process.stdout.write(free.map((layer) => layer + "\\n").join(""));
  process.exit(0);
}
if (command === "image" && args[1] === "rm" && args.slice(2).some((name) => name in layers)) {
  if (!args.includes("--no-prune")) fail("it would delete the layers of other images too");
  const used = readJson("used.json", {});
  const gone = args.slice(3).filter((name) => !used[name]);
  for (const name of gone) {
    delete layers[name];
    process.stdout.write("Deleted: " + name + "\\n");
  }
  writeJson("layers.json", layers);
  process.exit(gone.length === args.length - 3 ? 0 : 1);
}
if (command === "images") {
  const repo = args[args.length - 1];
  const images = readJson("images.json", {});
  const names = Object.keys(images).filter((name) => name.startsWith(repo + ":"));
  process.stdout.write(names.length ? names.join("\\n") + "\\n" : "");
  process.exit(0);
}
if (command === "ps") {
  const i = args.indexOf("--filter");
  const image = ((i >= 0 ? args[i + 1] : "") || "").replace(/^ancestor=/, "");
  const ids = readJson("used.json", {})[image] || [];
  process.stdout.write(ids.length ? ids.join("\\n") + "\\n" : "");
  process.exit(0);
}
if (command === "image" && args[1] === "inspect") {
  const images = readJson("images.json", {});
  const image = args[2];
  if (!images[image]) fail("Error: No such image: " + image);
  process.stdout.write("[{}]\\n");
  process.exit(0);
}
if (command === "image" && args[1] === "rm") {
  const force = args.includes("--force") || args.includes("-f");
  const image = args[args.length - 1];
  const images = readJson("images.json", {});
  const used = readJson("used.json", {});
  if (!force && (used[image] || []).length) fail("conflict: image is being used by a container");
  delete images[image];
  writeJson("images.json", images);
  process.stdout.write("Deleted " + image + "\\n");
  process.exit(0);
}
if (command === "run") {
  process.stdout.write(fs.existsSync(stateFile("left-out")) ? fs.readFileSync(stateFile("left-out"), "utf8") : "");
  process.exit(0);
}
if (command === "build") {
  const tag = args[args.indexOf("--tag") + 1];
  const context = args[args.length - 1];
  const files = {};
  for (const name of fs.readdirSync(context)) files[name] = fs.readFileSync(path.join(context, name), "utf8");
  const builds = readJson("builds.json", []);
  builds.push({ tag, args, files, context });
  writeJson("builds.json", builds);
  if (fs.existsSync(stateFile("build-hang"))) {
    writeJson("hang-pid.json", { pid: process.pid });
    if (fs.existsSync(stateFile("build-partial"))) {
      const images = readJson("images.json", {});
      images[tag] = {};
      writeJson("images.json", images);
    }
    process.on("SIGTERM", () => {});
    setInterval(() => {}, 1000);
    return;
  }
  if (fs.existsSync(stateFile("build-fail"))) {
    if (fs.existsSync(stateFile("build-partial"))) {
      const images = readJson("images.json", {});
      images[tag] = {};
      writeJson("images.json", images);
    }
    const out = fs.existsSync(stateFile("build-output")) ? fs.readFileSync(stateFile("build-output"), "utf8") : "";
    process.stdout.write(out);
    process.exit(1);
  }
  const images = readJson("images.json", {});
  images[tag] = {};
  writeJson("images.json", images);
  const out = fs.existsSync(stateFile("build-output")) ? fs.readFileSync(stateFile("build-output"), "utf8") : "";
  if (out) process.stdout.write(out);
  process.exit(0);
}
fail("fake docker: unknown command " + args.join(" "));
`;

function fakeDocker() {
  const dir = tempDir("af-box-image-docker-");
  const bin = join(dir, "bin");
  const stateDir = join(dir, "state");
  const logFile = join(dir, "calls.log");
  mkdirSync(bin, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(bin, "docker"), `#!${process.execPath}\n${FAKE_DOCKER}`, { mode: 0o755 });
  writeFileSync(logFile, "");
  const statePath = (name: string) => join(stateDir, name);
  const readJson = <T>(name: string, fallback: T): T => {
    try {
      return JSON.parse(readFileSync(statePath(name), "utf8")) as T;
    } catch {
      return fallback;
    }
  };
  const writeJson = (name: string, value: unknown) => writeFileSync(statePath(name), JSON.stringify(value));
  const put = (name: string, value: string) => writeFileSync(statePath(name), value);
  const env = { PATH: bin, XDG_STATE_HOME: join(dir, "xdg"), FAKE_STATE_DIR: stateDir, FAKE_LOG: logFile };
  const images = () => readJson<Record<string, object>>("images.json", {});
  const builds = () => readJson<{ tag: string; args: string[]; files: Record<string, string>; context: string }[]>("builds.json", []);
  const calls = () => readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as { args: string[] });
  const clearCalls = () => writeFileSync(logFile, "");
  const setUsed = (used: Record<string, string[]>) => writeJson("used.json", used);
  const hangPid = () => readJson<{ pid: number } | null>("hang-pid.json", null)?.pid;
  return { dir, bin, env, images, builds, calls, clearCalls, setUsed, hangPid, put, readJson, writeJson };
}

function writeCommand(dir: string, name: string, body: string): string {
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return path;
}

const SOCKET = "/nowhere/docker.sock";
const PI: HostAgent = { id: "pi", spec: "@earendil-works/pi-coding-agent@1.0.0", command: "pi", version: "1.0.0" };

/** ensureBoxImage in a process of its own, as each repo's agent-fab runs it; `ended` gives its exit code */
function agentFabProcess(repo: string, before = "") {
  const url = new URL("../src/exec/box-image.ts", import.meta.url).href;
  const options = JSON.stringify({ repo, dockerSocket: SOCKET, agents: [PI] });
  const code = `import { ensureBoxImage } from ${JSON.stringify(url)}; ${before} await ensureBoxImage(${options});`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: ["ignore", "ignore", "inherit"] });
  return { child, ended: once(child, "exit").then(([exitCode]) => exitCode as number | null) };
}

describe("host agents", () => {
  it("finds installed agents with their host versions and npm packages", async () => {
    const dir = tempDir("af-box-agents-");
    const pi = writeCommand(dir, "pi", 'echo "pi 1.2.3"');
    const opencode = writeCommand(dir, "opencode", 'echo "opencode v2.5.1"');
    const oldOpencode = writeCommand(dir, "opencode1", 'echo "1.9.0"');
    const missing = join(dir, "not-there");
    const found = await detectHostAgents({ pi, opencode, claude: missing });
    assert.deepEqual(
      found.map((agent) => [agent.id, agent.version, agent.spec]),
      [
        ["pi", "1.2.3", "@earendil-works/pi-coding-agent@1.2.3"],
        ["opencode", "2.5.1", "@opencode/cli@2.5.1"],
      ],
    );
    const old = await detectHostAgents({ pi: missing, opencode: oldOpencode, claude: missing });
    assert.deepEqual(old.map((agent) => agent.spec), ["opencode-ai@1.9.0"]);
    assert.deepEqual(await detectHostAgents({ pi: missing, opencode: missing, claude: missing }), []);
  });

  it("tries a failed version command once more, and takes another command from the environment", async () => {
    const dir = tempDir("af-box-agents-retry-");
    const marker = join(dir, "tried");
    const flaky = writeCommand(dir, "pi", `if [ ! -e ${JSON.stringify(marker)} ]; then : > ${JSON.stringify(marker)}; echo broken >&2; exit 1; fi\necho "pi 0.9.0"`);
    const missing = join(dir, "not-there");
    const found = await detectHostAgents({ pi: flaky, opencode: missing, claude: missing });
    assert.deepEqual(found.map((agent) => agent.spec), ["@earendil-works/pi-coding-agent@0.9.0"]);
    assert.equal(existsSync(marker), true, "the first failure was tried again");
    const named = { AGENT_FAB_PI: "/custom/pi", AGENT_FAB_OPENCODE: "/custom/opencode", AGENT_FAB_CLAUDE: undefined };
    await withEnv(named, async () => assert.deepEqual(hostAgentCommands(), { pi: "/custom/pi", opencode: "/custom/opencode", claude: "claude-agent-acp" }));
  });
});

describe("box image recipe", () => {
  const base = {
    nodeMajor: "26",
   
    agents: [PI],
    setup: "echo setup\n",
    dockerfile: "FROM node:${NODE_MAJOR}-bookworm\n",
    stopHelper: "# stop helper\n",
    groupSignals: "// group signals\n",
  };

  it("names the image after a key that covers the Dockerfile, versions and setup.sh", () => {
    const first = boxImageSpec(base);
    const again = boxImageSpec({ ...base, agents: [{ ...PI }] });
    assert.equal(first.image, again.image);
    assert.match(first.image, /^agent-fab\/box:[0-9a-f]{16}$/);
    const newerAgent = boxImageSpec({ ...base, agents: [{ ...PI, version: "1.1.0", spec: "@earendil-works/pi-coding-agent@1.1.0" }] });
    const changedSetup = boxImageSpec({ ...base, setup: "echo other\n" });
    const removedSetup = boxImageSpec({ ...base, setup: undefined });
    const changedDockerfile = boxImageSpec({ ...base, dockerfile: "FROM node:${NODE_MAJOR}-bookworm\n# changed\n" });
    for (const other of [newerAgent, changedSetup, removedSetup, changedDockerfile]) {
      assert.notEqual(other.image, first.image);
    }
    assert.deepEqual(Object.keys(first.files).sort(), ["Dockerfile", "agents.sh", "group-signals.c", "setup.sh", "stop-helper.py"]);
    assert.match(first.files["agents.sh"]!, /@earendil-works\/pi-coding-agent@1\.0\.0/);
    assert.equal(first.files["setup.sh"], "echo setup\n");
    assert.equal(removedSetup.files["setup.sh"], "");
  });

  it("builds the image once and uses it again", async () => {
    const fake = fakeDocker();
    const repo = tempDir("af-box-image-repo-");
    writeSetup(repo, "echo hi\n");
    await withEnv(fake.env, async () => {
      const log: string[] = [];
      const first = await ensureBoxImage({ repo, dockerSocket: SOCKET, agents: [PI], log: (line) => log.push(line), timeoutMs: 5000 });
      assert.equal(first.built, true);
      assert.match(first.image, /^agent-fab\/box:[0-9a-f]{16}$/);
      const builds = fake.builds();
      assert.equal(builds.length, 1);
      const build = builds[0]!;
      assert.equal(build.tag, first.image);
      assert.ok(build.args.includes("--build-arg") && build.args.includes(`NODE_MAJOR=${process.versions.node.split(".")[0]}`));
      assert.equal(build.files["setup.sh"], "echo hi\n");
      assert.match(build.files["agents.sh"]!, /@earendil-works\/pi-coding-agent@1\.0\.0/);
      assert.match(build.files["Dockerfile"]!, /node:\$\{NODE_MAJOR\}-bookworm/);
      assert.match(build.files["Dockerfile"]!, /LD_PRELOAD=\/usr\/local\/lib\/agent-fab\/libgroupsig\.so/);
      assert.equal(build.files["group-signals.c"], readFileSync(new URL("../src/exec/box-group-signals.c", import.meta.url), "utf8"));
      assert.equal(existsSync(build.context), false, "the temporary context was removed");
      assert.ok(log.some((line) => /building the image/.test(line)));

      fake.clearCalls();
      const second = await ensureBoxImage({ repo, dockerSocket: SOCKET, agents: [PI], log: (line) => log.push(line), timeoutMs: 5000 });
      assert.equal(second.built, false);
      assert.equal(second.image, first.image);
      assert.equal(fake.builds().length, 1, "the second call built no image");
      assert.ok(log.some((line) => /already exists; used again/.test(line)));
    });
  });

  it("builds the image once when two calls ask for the same image at the same time", async () => {
    const fake = fakeDocker();
    const repo = tempDir("af-box-image-repo-concurrent-");
    writeSetup(repo, "echo hi\n");
    await withEnv(fake.env, async () => {
      const options = { repo, dockerSocket: SOCKET, agents: [PI], timeoutMs: 5000 };
      const [first, second] = await Promise.all([ensureBoxImage(options), ensureBoxImage(options)]);
      assert.equal(first.image, second.image);
      assert.equal(fake.builds().length, 1, "only one build was started");
      assert.deepEqual([first.built, second.built].sort(), [false, true]);
    });
  });

  it("builds a new image for a new agent version and a changed setup.sh, and says why", async () => {
    const fake = fakeDocker();
    const repo = tempDir("af-box-image-repo-change-");
    writeSetup(repo, "echo one\n");
    await withEnv(fake.env, async () => {
      const first = await ensureBoxImage({ repo, dockerSocket: SOCKET, agents: [PI], timeoutMs: 5000 });
      assert.equal(first.built, true);

      const log: string[] = [];
      const newerPi: HostAgent = { ...PI, version: "1.1.0", spec: "@earendil-works/pi-coding-agent@1.1.0" };
      const second = await ensureBoxImage({ repo, dockerSocket: SOCKET, agents: [newerPi], log: (line) => log.push(line), timeoutMs: 5000 });
      assert.equal(second.built, true);
      assert.notEqual(second.image, first.image);
      assert.equal(fake.builds().length, 2);
      assert.ok(log.some((line) => /building the image/.test(line) && /agent pi changed from 1\.0\.0 to 1\.1\.0/.test(line)), log.join("\n"));

      log.length = 0;
      writeSetup(repo, "echo two\n");
      const third = await ensureBoxImage({ repo, dockerSocket: SOCKET, agents: [newerPi], log: (line) => log.push(line), timeoutMs: 5000 });
      assert.equal(third.built, true);
      assert.notEqual(third.image, second.image);
      assert.equal(fake.builds().length, 3);
      assert.ok(log.some((line) => /building the image/.test(line) && /setup\.sh changed/.test(line)), log.join("\n"));
    });
  });

  it("refuses a run that uses an agent npm has no version of, also when the image is used again, with what to do", async () => {
    const fake = fakeDocker();
    const repo = tempDir("af-box-image-left-out-");
    const reason = 'left out the agent "pi": pi reports version 9.9.9, but npm has no @earendil-works/pi-coding-agent@9.9.9';
    fake.put("left-out", `left-out-pi:agent-fab ${reason}\n`);
    await withEnv(fake.env, async () => {
      for (const image of [/^✓ Image .* built$/m, /^✓ Image .* used again$/m]) {
        const log: string[] = [];
        await assert.rejects(
          ensureBoxImage({ repo, dockerSocket: SOCKET, agents: [PI], required: ["pi"], log: (line) => log.push(line) }),
          (err: Error) => {
            assert.ok(err instanceof SetupError);
            assert.match(err.message, /left out the agent "pi".*version 9\.9\.9.*npm has no @earendil-works\/pi-coding-agent@9\.9\.9/);
            assert.match(err.message, /install a released version on this computer, or use another agent/);
            return true;
          },
        );
        assert.ok(log.includes(`Sandbox: ${reason}`), log.join("\n"));
        assert.equal(existsSync(join(repo, ".board")), false);
        assert.match(log.join("\n"), image);
      }
    });
  });

  it("returns a left-out agent when the run does not use it, also when the image is used again", async () => {
    const fake = fakeDocker();
    const repo = tempDir("af-box-image-left-out-unused-");
    const reason = 'left out the agent "pi": pi reports version 9.9.9, but npm has no @earendil-works/pi-coding-agent@9.9.9';
    fake.put("left-out", `left-out-pi:agent-fab ${reason}\n`);
    await withEnv(fake.env, async () => {
      for (const built of [true, false]) {
        const log: string[] = [];
        const result = await ensureBoxImage({ repo, dockerSocket: SOCKET, agents: [PI], required: ["opencode"], log: (line) => log.push(line) });
        assert.equal(result.built, built);
        assert.deepEqual(result.leftOut, [{ id: "pi", reason }]);
        assert.ok(log.includes(`Sandbox: ${reason}`), log.join("\n"));
      }
    });
  });

  it("shows the last lines of a failing setup.sh and leaves no half-built image behind", async () => {
    const fake = fakeDocker();
    const repo = tempDir("af-box-image-repo-fail-");
    const lines = Array.from({ length: 50 }, (_, i) => `setup line ${i + 1}`);
    const shown = lines.slice(-40).join("\n");
    fake.put("build-output", `Step 9/9\nsetup.sh failed (exit 7); last lines:\n${shown}\n\nend of the output of setup.sh\nRemoving intermediate container 1\nERROR: process did not complete\n`);
    fake.put("build-fail", "");
    fake.put("build-partial", "");
    await withEnv(fake.env, async () => {
      await assert.rejects(
        ensureBoxImage({ repo, dockerSocket: SOCKET, agents: [PI], timeoutMs: 5000 }),
        (err: Error) => {
          assert.ok(err instanceof SetupError);
          assert.match(err.message, /Could not build the image agent-fab\/box:[0-9a-f]{16}/);
          assert.ok(err.message.includes(`:\nsetup.sh failed (exit 7); last lines:\n${shown}`), err.message);
          assert.match(err.message, /put it right in the main checkout, commit it, discard the run and start it again/);
          return true;
        },
      );
      const builds = fake.builds();
      assert.equal(builds.length, 1);
      assert.equal(existsSync(builds[0]!.context), false, "the build context was removed");
      assert.deepEqual(fake.images(), {}, "the partial image was removed");
    });
  });

  it("ends a build that hangs with a message and leaves nothing behind", async () => {
    const fake = fakeDocker();
    const repo = tempDir("af-box-image-repo-hang-");
    fake.put("build-hang", "");
    fake.put("build-partial", "");
    await withEnv(fake.env, async () => {
      await assert.rejects(
        ensureBoxImage({ repo, dockerSocket: SOCKET, agents: [PI], timeoutMs: 100 }),
        (err: Error) => {
          assert.ok(err instanceof SetupError);
          assert.match(err.message, /hung/);
          assert.match(err.message, /agent-fab\/box:[0-9a-f]{16}/);
          assert.match(err.message, /put it right in the main checkout, commit it, discard the run and start it again/);
          return true;
        },
      );
      const builds = fake.builds();
      assert.equal(builds.length, 1);
      assert.equal(existsSync(builds[0]!.context), false, "the build context was removed");
      assert.deepEqual(fake.images(), {}, "the partial image was removed");
      const pid = fake.hangPid();
      assert.ok(pid);
      assert.throws(() => process.kill(pid!, 0), "the hanging build process was ended");
    });
  });

  it("ends the build when it is cancelled, or when agent-fab ends", async () => {
    const fake = fakeDocker();
    const repo = tempDir("af-box-image-repo-cancel-");
    fake.put("build-hang", "");
    const hanging = async () => {
      await waitFor(() => fake.hangPid() !== undefined, "the build hangs");
      return fake.hangPid()!;
    };
    const assertNothingLeft = async (pid: number) => {
      await waitFor(() => !processGroupAlive(pid), "the build is ended");
      assert.equal(existsSync(fake.builds().at(-1)!.context), false, "the build context was removed");
      assert.deepEqual(fake.images(), {});
    };
    await withEnv(fake.env, async () => {
      const controller = new AbortController();
      const cancelled = assert.rejects(ensureBoxImage({ repo, dockerSocket: SOCKET, agents: [PI], signal: controller.signal }), /run cancelled/);
      const pid = await hanging();
      controller.abort(new Error("run cancelled"));
      await cancelled;
      await assertNothingLeft(pid);

      fake.writeJson("hang-pid.json", null);
      const other = agentFabProcess(repo, 'process.on("SIGTERM", () => process.exit(0));');
      const otherPid = await hanging();
      other.child.kill("SIGTERM");
      await other.ended;
      await assertNothingLeft(otherPid);
    });
  });

  it("shares the lock and the repos' images with the agent-fab of other repos", async () => {
    const fake = fakeDocker();
    const repoA = tempDir("af-box-image-process-a-");
    const repoB = tempDir("af-box-image-process-b-");
    writeSetup(repoB, "echo b\n");
    await withEnv(fake.env, async () => {
      const both = [agentFabProcess(repoA), agentFabProcess(repoA)];
      assert.deepEqual(await Promise.all(both.map(({ ended }) => ended)), [0, 0]);
      assert.equal(fake.builds().length, 1, "two processes build the same image once");
      assert.equal(await agentFabProcess(repoB).ended, 0);
      assert.equal(Object.keys(fake.images()).length, 2, "the image of the other repo stays");
    });
  });

  it("keeps another repo's image and removes the old image of the repo that changed", async () => {
    const fake = fakeDocker();
    const repoA = tempDir("af-box-image-repo-a-");
    const repoB = tempDir("af-box-image-repo-b-");
    writeSetup(repoA, "echo a\n");
    writeSetup(repoB, "echo b\n");
    await withEnv(fake.env, async () => {
      const options = (repo: string) => ({ repo, dockerSocket: SOCKET, agents: [PI], timeoutMs: 5000 });
      const firstA = await ensureBoxImage(options(repoA));
      const firstB = await ensureBoxImage(options(repoB));
      assert.deepEqual(Object.keys(fake.images()).sort(), [firstA.image, firstB.image].sort());
      writeSetup(repoA, "echo a2\n");
      const secondA = await ensureBoxImage(options(repoA));
      assert.notEqual(secondA.image, firstA.image);
      assert.deepEqual(Object.keys(fake.images()).sort(), [secondA.image, firstB.image].sort());
    });
  });

  it("keeps the image until the box is made that uses it, also when setup.sh changes meanwhile", async () => {
    const fake = fakeDocker();
    const repo = tempDir("af-box-image-use-");
    writeSetup(repo, "echo old\n");
    await withEnv(fake.env, async () => {
      const options = { repo, dockerSocket: SOCKET, agents: [PI], timeoutMs: 5000 };
      let other: Promise<unknown> = Promise.resolve();
      const { image } = await ensureBoxImage({
        ...options,
        async use(first) {
          writeSetup(repo, "echo new\n");
          other = ensureBoxImage(options);
          await delay(500);
          assert.ok(first in fake.images(), "the image is still there while its box is made");
          fake.setUsed({ [first]: ["box"] });
        },
      });
      await other;
      assert.equal(Object.keys(fake.images()).length, 2);
      assert.ok(image in fake.images(), "and it stays, since a box uses it now");
    });
  });

  it("removes old agent-fab/box images that no box uses, never images of others or used ones", async () => {
    const fake = fakeDocker();
    const repo = tempDir("af-box-image-repo-clean-");
    await withEnv(fake.env, async () => {
      const options = { repo, dockerSocket: SOCKET, agents: [PI] };
      const current = await ensureBoxImage(options);
      fake.writeJson("images.json", { ...fake.images(), "agent-fab/box:unused": {}, "agent-fab/box:used": {}, "other/image:latest": {} });
      fake.setUsed({ "agent-fab/box:used": ["container-1"] });
      fake.clearCalls();
      await ensureBoxImage(options);
      assert.deepEqual(Object.keys(fake.images()).sort(), ["agent-fab/box:used", current.image, "other/image:latest"].sort());
      const removals = fake
        .calls()
        .filter((call) => call.args.includes("image") && call.args.includes("rm"))
        .map((call) => call.args.slice(-2));
      assert.deepEqual(removals, [["--no-prune", "agent-fab/box:unused"]], "without --no-prune the current image loses its cached layers");
    });
  });

  it("removes the layers no image is built on any more, one after the other, and keeps those that are shared or used", async () => {
    const fake = fakeDocker();
    const repo = tempDir("af-box-image-layers-");
    await withEnv(fake.env, async () => {
      fake.writeJson("layers.json", { shared: "", old1: "shared", old2: "old1", old3: "old2", held: "shared" });
      fake.setUsed({ held: ["container-1"] });
      const log: string[] = [];
      await ensureBoxImage({ repo, dockerSocket: SOCKET, agents: [PI], log: (line) => log.push(line) });
      const layers = JSON.parse(readFileSync(join(fake.env.FAKE_STATE_DIR, "layers.json"), "utf8")) as object;
      assert.deepEqual(Object.keys(layers), ["shared", "held"]);
      assert.match(log.join("\n"), /Removed 3 old image layers/);
    });
  });
});
