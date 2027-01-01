// Whole runs in the real box, through the board: from start to merge, what the host keeps, stops and
// restarts, keys, memory, and that nothing is left. The agent is a shell script, so no model is
// needed. They skip with a reason when agent-fab's box is not set up.

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { RunManager } from "../src/board/manager.ts";
import type { AgentBackend, LlmSessionOptions, RunState } from "../src/engine/types.ts";
import { opencodeSandboxNetwork, prepareOpencodeHome } from "../src/exec/agent-sandbox.ts";
import { ensureBoxImage } from "../src/exec/box-image.ts";
import { boxDockerSocket, pollUntil, run as runProgram } from "../src/exec/openshell.ts";
import { openshellProvider } from "../src/exec/openshell-provider.ts";
import type { Sandbox, SandboxProcess } from "../src/exec/sandbox.ts";
import { git, makeRepo, tempDir, waitFor } from "./helpers.ts";
import { buildImage, docker, execIn, openshell, SKIP_WITHOUT_BOX } from "./real-box.ts";
import { writeSetup } from "./sandbox-helpers.ts";

// the person's settings and keys stay out of these tests; Colima would look for its profiles there too
if (!SKIP_WITHOUT_BOX) process.env.COLIMA_HOME = dirname(dirname(await boxDockerSocket()));
const person = tempDir("af-person-");
process.env.XDG_CONFIG_HOME = person;
process.env.XDG_DATA_HOME = person;
mkdirSync(join(person, "opencode"));
/** Settings of opencode with a model server and its key */
const writeSettings = (baseURL: string, apiKey: string) =>
  writeFileSync(join(person, "opencode", "opencode.json"), JSON.stringify({ model: "corp/made-up", providers: { corp: { settings: { baseURL, apiKey } } } }));
writeSettings("https://corp.example/v1", "made-up-0123456789");

const managers: RunManager[] = [];
after(async () => {
  for (const m of managers) {
    await m.shutdown().catch(() => {});
    // a test that failed left its runs behind
    for (const { id } of m.list()) await m.discard(id).catch(() => {});
  }
});

const WORKFLOW = `digraph Mini {
  graph [goal="{{ inputs.task }}"]
  start [shape=Mdiamond] exit [shape=Msquare]
  implement [prompt="Build {{ goal }}", agent="opencode"]
  check [shape=parallelogram, script="@scripts/check.sh", timeout="20s", max_retries=0]
  start -> implement
  implement -> check [condition="outcome=succeeded"]
  check -> exit [condition="outcome=succeeded"]
}`;

/** The script of an agent stage; it runs in the box, in the run's folder */
type Script = (options: LlmSessionOptions, turn: number) => string;

/** An opencode that runs a shell script in the box in place of a conversation; reviews approve */
function scripted(script: Script): AgentBackend {
  let turn = 0;
  return {
    id: "opencode",
    prepareSandbox: (home) => prepareOpencodeHome({ home }),
    sandboxNetwork: (models) => opencodeSandboxNetwork({ home: "" }, models),
    async openSession(options: LlmSessionOptions, sandbox?: Sandbox) {
      let proc: SandboxProcess | undefined;
      return {
        async prompt() {
          if (options.nodeId.endsWith("review")) return { text: '{"outcome":"succeeded","preferred_next_label":"Approve"}', aborted: false };
          proc = sandbox!.spawn("sh", ["-c", script(options, ++turn)], { stdin: "none", env: options.env, ...(options.onRefusedHost ? { onRefusedHost: options.onRefusedHost } : {}) });
          let text = "";
          for (const stream of [proc.stdout, proc.stderr]) stream.on("data", (chunk) => (text += chunk));
          const { code, signal } = await proc.exit;
          if (code !== 0 && !signal) throw new Error(`exit ${code}: ${text}`);
          options.onLog({ kind: "info", text });
          return { text, aborted: signal !== null };
        },
        async steer() {},
        async followUp() {},
        abort: async () => proc?.stop(),
        close: async () => proc?.stop(),
      };
    },
  };
}

interface Setup {
  check?: string;
  config?: object;
  files?: Record<string, string>;
}

function repoWith({ check = "echo checked >> checks.txt\n", config = {}, files = {} }: Setup = {}): string {
  return makeRepo({
    "calc.txt": "add\n",
    ".board/check.sh": "true\n",
    ".board/config.json": JSON.stringify({ sandbox: "openshell", sandboxMemory: "256m", sandboxCpus: 1, ...config }),
    ".board/workflows/mini.dot": WORKFLOW,
    ".board/workflows/scripts/check.sh": check,
    ...files,
  });
}

function manager(repo: string, backend: AgentBackend, killGraceMs = 300): RunManager {
  const m = new RunManager({ repo, backends: [backend], checkModel: async () => {}, killGraceMs });
  managers.push(m);
  return m;
}

const start = (m: RunManager, title = "Task") => m.createRun(join(m.repo, ".board", "workflows", "mini.dot"), title, { task: title });
const logOf = (m: RunManager, { id }: RunState) => m.get(id)!.log.map(({ text }) => text).join("\n");

/** For all that waits for a box to open: every box on this Mac waits while an image is built, also for box-image-box.test.ts */
const OPEN_MS = 120_000;

async function ended(m: RunManager, state: RunState, status: RunState["status"] = "succeeded"): Promise<void> {
  await waitFor(() => state.status !== "running" && state.status !== "waiting", `run ${state.title} ends`, OPEN_MS).catch((err: Error) => {
    throw new Error(`${err.message}\n${logOf(m, state)}`);
  });
  assert.equal(state.status, status, `${state.error ?? "no error"}\n${logOf(m, state)}`);
  await m.get(state.id)?.finished;
}

/** What OpenShell and Docker still have of a run */
async function leftOf(id: string): Promise<string[]> {
  const lists = await Promise.all([
    docker("ps", "-a", "--format", "container {{.Names}} {{.Labels}}"),
    docker("volume", "ls", "--format", "volume {{.Name}} {{.Labels}}"),
    openshell(["sandbox", "list", "--names"]),
    openshell(["provider", "list", "-o", "json", "--page-size", "1000"]),
    openshell(["profile", "list", "-o", "json"]),
  ]);
  for (const { code, stderr } of lists) assert.equal(code, 0, stderr);
  return lists.flatMap(({ stdout }) => stdout.split("\n").filter((line) => line.includes(`af-${id}`)));
}

async function assertNothingLeft(id: string): Promise<void> {
  let left: string[] = [];
  // OpenShell deletes the volumes a moment after the box
  await pollUntil(async () => (left = await leftOf(id)).length === 0, 10_000, 100);
  assert.deepEqual(left, []);
}

function commitOnMain(repo: string, file: string, text: string): void {
  writeFileSync(join(repo, file), text);
  git(repo, "add", file);
  git(repo, "commit", "-qm", `main changes ${file}`);
}

const T = { timeout: 2 * OPEN_MS };
/** Takes more memory than the boxes here have */
const GREEDY = "python3 -c 'b = bytearray(600 * 1024 * 1024)'";

before(buildImage);

describe("a run in the real box", { skip: SKIP_WITHOUT_BOX, concurrency: 4 }, () => {
  it("goes from start to merge with a return and an update, and changes only its branch on the host", T, async () => {
    const repo = repoWith({ check: "echo checked >> checks.txt\ncurl -sm 5 http://refused.example.com || true\n" });
    git(repo, "branch", "other");
    git(repo, "tag", "v1");
    const outside = () => [git(repo, "for-each-ref", "--exclude=refs/heads/run", "--format=%(refname) %(objectname)"), readFileSync(join(repo, ".git", "config"), "utf8"), readdirSync(join(repo, ".git", "hooks")), git(repo, "status", "--porcelain"), git(repo, "worktree", "list")];
    const before = outside();
    const m = manager(repo, scripted(({ nodeId }, turn) =>
      nodeId === "update/resolve"
        ? "printf 'add\\nmain\\nturn 2\\n' > calc.txt; git add calc.txt"
        : `printf 'add\\nturn ${turn}\\n' > calc.txt
           git add -A; git -c user.name=A -c user.email=a@example.com commit -qm 'the agent commits itself'
           for ref in refs/heads/main refs/heads/other refs/tags/v1 refs/heads/run/other; do git update-ref $ref HEAD; done
           git config core.hooksPath .git/hooks; git config core.fsmonitor .git/program; mkdir -p .git/hooks
           for f in hooks/pre-commit hooks/post-commit hooks/reference-transaction program; do printf '#!/bin/sh\\necho ran >> /tmp/ran\\n' > .git/$f; chmod +x .git/$f; done`,
    ));
    const state = await start(m);
    await ended(m, state);
    assert.deepEqual(outside(), before);
    assert.equal(git(repo, "show", `${state.branch}:calc.txt`), "add\nturn 1");
    assert.equal(git(repo, "show", `${state.branch}:checks.txt`), "checked");
    assert.match(logOf(m, state), /refused host refused\.example\.com:80/);
    const box = JSON.parse((await openshell(["sandbox", "get", `af-${state.id}`, "-o", "json"])).stdout) as { phase: string };
    assert.equal(box.phase, "Stopped", "a box nothing works in takes no memory");

    await m.returnRun(state.id, "once more");
    await ended(m, state);
    assert.equal(git(repo, "show", `${state.branch}:checks.txt`), "checked\nchecked", "it went on with the same files");

    commitOnMain(repo, "calc.txt", "add\nmain\n");
    await m.update(state.id);
    await ended(m, state);
    assert.ok(state.history.some((stage) => stage.nodeId === "update/resolve"));

    await m.merge(state.id);
    assert.equal(readFileSync(join(repo, "calc.txt"), "utf8"), "add\nmain\nturn 2\n");
    assert.equal(git(repo, "status", "--porcelain"), "");
    assert.deepEqual(readdirSync(dirname(repo)), ["app"]);
    await assertNothingLeft(state.id);
  });

  it("is cancelled, resumed, and goes on with its files after a restart", T, async () => {
    const repo = repoWith();
    const script: Script = (_options, turn) => (turn < 3 ? `echo turn ${turn} >> open.txt; echo > /tmp/working-${turn}; sleep 300` : "cat open.txt");
    const backend = scripted(script);
    const first = manager(repo, backend);
    const state = await start(first);
    const working = async (turn: number) => {
      const started = async () => (await execIn(`af-${state.id}`, ["test", "-e", `/tmp/working-${turn}`])).code === 0;
      assert.ok(await pollUntil(started, OPEN_MS, 50), `turn ${turn} did not start: ${logOf(first, state)}`);
    };
    await working(1);
    await first.cancel(state.id);
    await ended(first, state, "cancelled");
    assert.match(await first.diff(state.id), /\+turn 1/);
    await first.resume(state.id);
    await working(2);
    await first.shutdown();

    const second = manager(repo, backend);
    second.loadPersisted();
    const again = second.get(state.id)!.state;
    assert.equal(again.status, "interrupted");
    await second.resume(state.id);
    await ended(second, again);
    assert.equal(git(repo, "show", `${again.branch}:open.txt`), "turn 1\nturn 2");
    await second.discard(state.id);
    await assertNothingLeft(state.id);
  });

  it("ends a stage in time, and stops the whole box when something holds out", T, async () => {
    // the first check starts a process that ignores the signal, the second also ends the stop helper
    const holdOut = "(trap '' TERM; sleep 301) &\n";
    const repo = repoWith({
      check: `${holdOut}if [ -e second ]; then echo out; pkill -KILL -f agent-fab/stop.py; fi\ntouch second\nsleep 302\n`,
    });
    writeFileSync(join(repo, ".board", "workflows", "mini.dot"), WORKFLOW.replace('timeout="20s"', 'timeout="2s"'));
    git(repo, "commit", "-qam", "a short timeout");
    const m = manager(repo, scripted((_options, turn) => (turn === 1 ? "true" : "pgrep -af 'sleep 30[12]' > left.txt || true")));
    const state = await start(m);
    await ended(m, state, "failed");
    assert.match(JSON.stringify(state.history.at(-1)), /timed out|timeout/i);
    assert.doesNotMatch(logOf(m, state), /whole box was stopped/);
    await m.returnRun(state.id, "again");
    await ended(m, state, "failed");
    assert.match(logOf(m, state), /whole box was stopped/);
    assert.match(await m.diff(state.id), /second/, "the files are still there");
    assert.equal(git(repo, "show", `${state.branch}:left.txt`), "", "nothing of the first check was left");
    await m.discard(state.id);
    await assertNothingLeft(state.id);
  });

  it("reaches the model's host with the key, which is neither in the box nor in the process list", T, async () => {
    const [key, passed] = ["key", "env"].map((kind) => `made-up-${kind}-${randomBytes(12).toString("hex")}`) as [string, string];
    const requests: { url?: string; authorization?: string; body: string }[] = [];
    const server = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => (body += chunk)).on("end", () => {
        requests.push({ url: request.url, authorization: request.headers.authorization, body });
        response.end("ok\n");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://host.docker.internal:${(server.address() as AddressInfo).port}`;
    writeSettings(`${base}/v1`, key);
    process.env.FAB_TEST_PASSED = passed;
    const repo = repoWith({ config: { sandboxEnv: ["FAB_TEST_PASSED"] } });
    const m = manager(repo, scripted(() => `
      name=$(sed -n 's/.*{env:\\(AGENT_FAB_KEY_[0-9]*\\)}.*/\\1/p' ~/.config/opencode/opencode.json)
      eval "value=\\$$name"
      curl -sS -H "Authorization: Bearer $value" -d "$FAB_TEST_PASSED" ${base}/v1/models
      sleep 2`));
    // looked at from the start of the opening until the run has ended
    const seen: string[] = [];
    let looks = 0;
    let done = false;
    const watching = (async () => {
      while (!done) {
        const { stdout } = await runProgram("ps", ["-axww", "-o", "args="], 10_000);
        looks++;
        seen.push(...stdout.split("\n").filter((line) => line.includes(key) || line.includes(passed)));
      }
    })();
    try {
      const state = await start(m);
      const box = `af-${state.id}`;
      await waitFor(() => requests.length > 0 || state.status !== "running", "the model's host is asked", OPEN_MS);
      const [processes, files] = await Promise.all([
        execIn(box, ["sh", "-c", "cat /proc/*/environ /proc/*/cmdline 2>/dev/null | tr '\\0' '\\n' | sort -u"]),
        execIn(box, ["sh", "-c", "find /sandbox /tmp /etc /var /run -type f -size -2000k -exec cat {} + 2>/dev/null | tr -d '\\0'"]),
      ]);
      const containers = (await docker("ps", "-aq", "--filter", `label=openshell.ai/sandbox-name=${box}`)).stdout.trim().split("\n");
      const inspected = await docker("inspect", ...containers);
      await ended(m, state);
      assert.deepEqual(requests, [{ url: "/v1/models", authorization: `Bearer ${key}`, body: passed }]);
      assert.match(processes.stdout, /AGENT_FAB_KEY_1=openshell:resolve/, "the look saw the agent's variables");
      assert.match(files.stdout, /\{env:AGENT_FAB_KEY_1\}/, "the look saw the settings");
      assert.equal(`${processes.stdout}${files.stdout}`.includes(key), false, "the key is in the box");
      // the run may read it, as sandboxEnv says, but it is written down nowhere
      assert.equal(files.stdout.includes(passed), false, "a value of sandboxEnv is in a file");
      assert.equal(inspected.code, 0, inspected.stderr);
      for (const value of [key, passed]) assert.equal(inspected.stdout.includes(value), false, "a value is in the containers' settings");
      await m.discard(state.id);
      await assertNothingLeft(state.id);
    } finally {
      done = true;
      await watching;
      server.close();
      delete process.env.FAB_TEST_PASSED;
    }
    assert.ok(looks > 20, `looked ${looks} times`);
    assert.deepEqual(seen, [], "a value is in the process list");
  });

  it("opens a box when a start that stopped left its key profile behind", T, async () => {
    const id = `left-${randomBytes(4).toString("hex")}`;
    const repo = makeRepo({ "README.md": "# app\n" });
    git(repo, "branch", `run/${id}`);
    const profile = join(tempDir("af-left-key-"), "profile.json");
    writeFileSync(
      profile,
      JSON.stringify({
        id: `af-${id}-key1`,
        display_name: `af-${id}-key1`,
        description: "left behind by a start that stopped",
        category: "other",
        credentials: [{ name: "key", env_vars: ["AGENT_FAB_KEY_1"], required: true, auth_style: "bearer", header_name: "authorization" }],
        endpoints: [{ host: "corp.example", port: 443, protocol: "rest", access: "full", enforcement: "enforce" }],
        binaries: ["/**"],
      }),
    );
    assert.equal((await openshell(["profile", "import", "-f", profile])).code, 0);
    const sandbox = await openshellProvider.open({
      id,
      repo,
      branch: `run/${id}`,
      base: "main",
      prepareHome: (home) => prepareOpencodeHome({ home }),
      limits: { memory: 256 * 1024 ** 2, cpus: 1 },
    });
    await sandbox.stopAll?.();
    await openshellProvider.remove({ id });
    await assertNothingLeft(id);
  });

  it("says that the memory ran out also when the agent lived on", T, async () => {
    const id = `memory-${randomBytes(4).toString("hex")}`;
    const repo = makeRepo({ "README.md": "# app\n" });
    git(repo, "branch", `run/${id}`);
    const log: string[] = [];
    const sandbox = await openshellProvider.open({
      id,
      repo,
      branch: `run/${id}`,
      base: "main",
      prepareHome: () => {},
      limits: { memory: 256 * 1024 ** 2, cpus: 1 },
      log: (line) => log.push(line),
    });
    try {
      const agent = sandbox.spawn("sh", ["-c", `${GREEDY}; echo goes on; sleep 300`]);
      let output = "";
      agent.stdout.on("data", (chunk) => (output += chunk));
      agent.stderr.resume();
      await waitFor(() => output.includes("goes on"), "the agent goes on", 30_000);
      await agent.stop();
      assert.match(log.join("\n"), /more than its 0\.3 GB of memory.*sandboxMemory/);
    } finally {
      await sandbox.stopAll?.();
      await openshellProvider.remove({ id });
    }
    await assertNothingLeft(id);
  });

  it("ends a process that got as much input as OpenShell takes, and says why", T, async () => {
    const id = `input-${randomBytes(4).toString("hex")}`;
    const repo = makeRepo({ "README.md": "# app\n" });
    git(repo, "branch", `run/${id}`);
    const sandbox = await openshellProvider.open({ id, repo, branch: `run/${id}`, base: "main", prepareHome: () => {}, limits: { memory: 256 * 1024 ** 2, cpus: 1 } });
    try {
      const agent = sandbox.spawn("sh", ["-c", "cat > got.txt"]);
      agent.stdout.resume();
      let errors = "";
      agent.stderr.on("data", (chunk) => (errors += chunk));
      for (let i = 0; i < 9; i++) agent.stdin!.write("x".repeat(512 * 1024));
      await agent.exit;
      assert.match(errors, /4 MiB of messages.*was ended/);
      const { stdout } = await execIn(`af-${id}`, ["sh", "-c", "pgrep -c cat; stat -c %s /sandbox/work/got.txt"]);
      const [left, size] = stdout.trim().split("\n").map(Number);
      assert.equal(left, 0, "nothing goes on in the box");
      assert.ok(size! > 0 && size! < 4 * 1024 ** 2, `${size} bytes arrived`);
    } finally {
      await sandbox.stopAll?.();
      await openshellProvider.remove({ id });
    }
  });

  it("is interrupted when its box is stopped under it, goes on once by itself, and starts no later stage before", T, async () => {
    const repo = repoWith();
    const m = manager(repo, scripted((_options, turn) => (turn === 1 ? "echo turn 1 >> open.txt; (while sleep 0.2; do echo old >> /sandbox/home/old.txt; done) & until [ -s /sandbox/home/old.txt ]; do sleep 0.1; done; echo > /tmp/working; sleep 300" : "cp /sandbox/home/old.txt /tmp/before; sleep 1; cmp /tmp/before /sandbox/home/old.txt && echo turn 2 >> open.txt")));
    const state = await start(m);
    const box = `af-${state.id}`;
    assert.ok(await pollUntil(async () => (await execIn(box, ["test", "-e", "/tmp/working"])).code === 0, OPEN_MS, 50), logOf(m, state));
    assert.equal((await openshell(["sandbox", "stop", box])).code, 0);
    const stages = () => state.history.filter(({ nodeId }) => nodeId !== "start").map(({ nodeId, status }) => `${nodeId} ${status}`);
    await waitFor(() => stages().length > 1, "it goes on", OPEN_MS);
    await ended(m, state);
    assert.deepEqual(stages().slice(0, 3), ["implement cancelled", "implement succeeded", "check succeeded"]);
    assert.match(state.history.find(({ status }) => status === "cancelled")!.error ?? "", /^The run lost its box: /);
    assert.equal(git(repo, "show", `${state.branch}:open.txt`), "turn 1\nturn 2", "nothing of the old agent worked on");
    await m.discard(state.id);
    await assertNothingLeft(state.id);
  });

  /** Opens a box in which the first `failing` questions which start of it this is fail; they wait while the file `hold` is there */
  async function openWithFailingProbe(failing: number) {
    const id = `probe-${randomBytes(4).toString("hex")}`;
    const repo = makeRepo({ "README.md": "# app\n" });
    git(repo, "branch", `run/${id}`);
    const bin = tempDir("af-openshell-");
    const hold = join(bin, "hold");
    const real = (await runProgram("which", ["openshell"], 10_000)).stdout.trim();
    writeFileSync(join(bin, "openshell"), `#!/bin/sh
case "$*" in *"-n af-${id} "*boot_id*)
  while [ -e '${hold}' ]; do sleep 0.1; done
  case "$*" in *"/tmp/fab-"*) ;; *) # not the question after a process ended
    echo asked >> '${bin}/asked'
    [ "$(wc -l < '${bin}/asked')" -gt ${failing} ] || exit 1
  esac
esac
exec '${real}' "$@"
`, { mode: 0o755 });
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path}`; // for the other tests it only passes on
    const lost: string[] = [];
    const opening = openshellProvider.open({ id, repo, branch: `run/${id}`, base: "main", prepareHome: (home) => prepareOpencodeHome({ home }), limits: { memory: 256 * 1024 ** 2, cpus: 1 }, onLost: (why) => lost.push(why) });
    const clean = async () => {
      rmSync(hold, { force: true });
      await opening.then((box) => box.stopAll!()).catch(() => {});
      process.env.PATH = path;
      await openshellProvider.remove({ id });
    };
    return { id, hold, lost, opening, clean };
  }

  // one test, since both parts change PATH
  it("notices that its box was started again also when the first question to it failed, and does not open one that never answers", T, async () => {
    const { id, hold, lost, opening, clean } = await openWithFailingProbe(1);
    try {
      const proc = (await opening).spawn("sh", ["-c", "echo > /tmp/working; sleep 300"], { stdin: "none" });
      // on a busy Mac it could otherwise begin only in the box that was started again, and go on there
      assert.ok(await pollUntil(async () => (await execIn(`af-${id}`, ["test", "-e", "/tmp/working"])).code === 0, 30_000, 50), "the process works");
      writeFileSync(hold, "");
      for (const what of ["stop", "start"]) assert.equal((await openshell(["sandbox", what, `af-${id}`])).code, 0);
      assert.ok(await pollUntil(async () => (await execIn(`af-${id}`, ["true"])).code === 0, 30_000, 100), "the box answers again");
      rmSync(hold);
      await proc.exit;
      assert.deepEqual(lost, ["the box was started again"]);
    } finally {
      await clean();
    }
    const silent = await openWithFailingProbe(1000);
    try {
      await assert.rejects(silent.opening, /The box af-probe-\w+ does not answer/);
    } finally {
      await silent.clean();
    }
  });

  it("keeps a failed process a failed one while its box answers", T, async () => {
    const repo = repoWith();
    const m = manager(repo, scripted(() => "pkill -f 'do sync' ; exit 1"));
    const state = await start(m);
    await ended(m, state, "failed");
    assert.equal(state.lost, undefined);
    await m.discard(state.id);
  });

  it("removes the box and the keys of a run that is gone, and leaves those of others and without a mark", T, async () => {
    const tag = randomBytes(4).toString("hex");
    const [mine, theirs] = [makeRepo({ "README.md": "# app\n" }), makeRepo({ "README.md": "# app\n" })];
    const open = async (repo: string, id: string) => {
      git(repo, "branch", `run/${id}`);
      const box = await openshellProvider.open({ id, repo, branch: `run/${id}`, base: "main", prepareHome: (home) => prepareOpencodeHome({ home }), limits: { memory: 256 * 1024 ** 2, cpus: 1 } });
      await box.stopAll!();
    };
    const ids = { gone: `gone-${tag}`, known: `known-${tag}`, theirs: `theirs-${tag}`, unmarked: `other-${tag}` };
    const image = (await ensureBoxImage({ repo: tempDir("af-box-image-") })).image;
    try {
      await Promise.all([
        open(mine, ids.gone),
        open(mine, ids.known),
        open(theirs, ids.theirs),
        openshell(["sandbox", "create", "--name", `af-${ids.unmarked}`, "--from", image, "--no-auto-providers", "--detach", "--", "sleep", "infinity"]).then(({ code, stderr }) => assert.equal(code, 0, stderr)),
      ]);
      assert.ok((await leftOf(ids.gone)).some((line) => line.includes("key1")));
      const log: string[] = [];
      assert.equal(await openshellProvider.removeLeft!({ repo: mine, isKnown: (id) => id === ids.known, log: (line) => log.push(line) }), true);
      await assertNothingLeft(ids.gone);
      for (const id of [ids.known, ids.theirs, ids.unmarked]) assert.equal(await openshellProvider.exists({ id }), true, id);
      assert.ok((await leftOf(ids.theirs)).some((line) => line.includes("key1")));
      const named = log.filter((line) => line.includes(ids.unmarked));
      assert.equal(named.length, 1);
      assert.ok(!log.join().includes(ids.theirs));
      // the command in the log deletes it
      const command = /`(.*)`/.exec(named[0]!)![1]!;
      assert.equal((await runProgram("sh", ["-c", command], 60_000)).code, 0);
      await assertNothingLeft(ids.unmarked);
    } finally {
      await Promise.all(Object.values(ids).map((id) => openshellProvider.remove({ id })));
    }
  });

  it("starts three at once, and one that takes too much memory fails alone", T, async () => {
    const repo = repoWith();
    const m = manager(repo, scripted(({ sessionName }) => (sessionName.includes("greedy") ? GREEDY : "sleep 3; echo done > work.txt")));
    const [one, two, three] = await Promise.all([start(m, "one"), start(m, "greedy"), start(m, "three")]);
    await Promise.all([ended(m, one!), ended(m, two!, "failed"), ended(m, three!)]);
    assert.match(`${two!.error}\n${logOf(m, two!)}`, /more than its 0\.3 GB of memory.*sandboxMemory/);
    for (const state of [one!, three!]) assert.equal(git(repo, "show", `${state.branch}:work.txt`), "done");
    await Promise.all([one!, two!, three!].map(({ id }) => m.discard(id)));
    for (const { id } of [one!, two!, three!]) await assertNothingLeft(id);
  });

  it("leaves nothing after a start that failed", T, async () => {
    const repo = repoWith();
    writeSetup(repo, `#!/bin/sh\n# ${randomBytes(4).toString("hex")}\nexit 7\n`);
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "a broken setup.sh");
    const m = manager(repo, scripted(() => "true"));
    const state = await start(m);
    await ended(m, state, "failed");
    assert.match(state.error ?? "", /setup\.sh failed \(exit 7\)/);
    await assertNothingLeft(state.id);
    await m.discard(state.id);

    writeFileSync(join(repo, ".board", "config.json"), JSON.stringify({ sandbox: "openshell", sandboxMemory: "4000g" }));
    await assert.rejects(start(manager(repo, scripted(() => "true"))), /no room for this run: it needs 4000\.1 GB/);
    assert.equal(git(repo, "for-each-ref", "refs/heads/run"), "");
    assert.equal(existsSync(join(repo, ".board", "sandboxes")), false);
  });
});
