// Real Docker and OpenShell tests for the image of a box. They skip with a reason when agent-fab's
// box is not set up; the fake-Docker tests in box-image.test.ts run everywhere.

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  BOX_STOP_HELPER_PATH,
  BOX_AGENT_COMMANDS,
  detectHostAgents,
  ensureBoxImage,
} from "../src/exec/box-image.ts";
import { tempDir } from "./helpers.ts";
import { docker, execIn, openshell, SKIP_WITHOUT_BOX } from "./real-box.ts";
import { writeSetup } from "./sandbox-helpers.ts";

async function removeSandbox(name: string): Promise<void> {
  await openshell(["sandbox", "delete", name], 60_000);
  for (let i = 0; i < 100; i++) {
    if ((await openshell(["sandbox", "get", name, "-o", "json"], 10_000)).code !== 0) return;
    await delay(100);
  }
}

async function createSandbox(name: string, image: string): Promise<void> {
  await openshell(["sandbox", "delete", name], 30_000);
  const created = await openshell(["sandbox", "create", "--name", name, "--detach", "--no-auto-providers", "--from", image, "--", "sleep", "infinity"], 180_000);
  if (created.code !== 0) throw new Error(`could not create sandbox ${name}: ${created.stderr || created.stdout}`);
  for (let i = 0; i < 480; i++) {
    const got = await openshell(["sandbox", "get", name, "-o", "json"], 30_000);
    let phase = "";
    try {
      phase = String((JSON.parse(got.stdout) as { phase?: string }).phase ?? "").toLowerCase();
    } catch {
      // not ready yet
    }
    if (phase === "ready") return;
    if (phase === "error") throw new Error(`sandbox ${name} ended in error: ${got.stderr}`);
    await delay(250);
  }
  throw new Error(`sandbox ${name} did not become ready`);
}

async function listBoxImages(): Promise<string[]> {
  const result = await docker("images", "--format", "{{.Repository}}:{{.Tag}}", "agent-fab/box");
  return result.stdout.split("\n").filter(Boolean).sort();
}

async function upload(name: string, local: string, remote: string): Promise<void> {
  const uploaded = await openshell(["sandbox", "upload", "--no-git-ignore", name, local, remote], 60_000);
  if (uploaded.code !== 0) throw new Error(`could not upload ${remote}: ${uploaded.stderr || uploaded.stdout}`);
}

describe("the image of a box in a real sandbox", { skip: SKIP_WITHOUT_BOX }, () => {
  it("builds once, reuses the image, and gives a sandbox the agents, tools, group signals and stop helper", { timeout: 240_000 }, async () => {
    const token = randomBytes(4).toString("hex");
    const repo = tempDir("af-box-image-real-");
    writeSetup(
      repo,
      `#!/bin/sh\nset -eu\n# ${token}\necho setup-${token} > /usr/local/share/agent-fab-setup-${token}\nchmod 644 /usr/local/share/agent-fab-setup-${token}\n`,
    );
    const log: string[] = [];
    const first = await ensureBoxImage({ repo, log: (line) => log.push(line) });
    assert.equal(first.built, true, log.join("\n"));
    assert.deepEqual(first.leftOut, []);
    const second = await ensureBoxImage({ repo, log: (line) => log.push(line) });
    assert.equal(second.image, first.image);
    assert.equal(second.built, false);
    assert.ok(log.some((line) => /already exists; used again/.test(line)), log.join("\n"));

    const name = `afimg-${token}`;
    try {
      await createSandbox(name, first.image);

      const setupCheck = await execIn(name, ["sh", "-c", `stat -c %u /usr/local/share/agent-fab-setup-${token}`]);
      assert.equal(setupCheck.code, 0, setupCheck.stderr);
      assert.equal(setupCheck.stdout.trim(), "0", "setup.sh ran as root");

      for (const agent of await detectHostAgents()) {
        const guest = BOX_AGENT_COMMANDS[agent.id];
        const version = await execIn(name, [guest, "--version"]);
        assert.equal(version.code, 0, `${guest} --version: ${version.stderr}`);
        assert.ok(`${version.stdout}\n${version.stderr}`.includes(agent.version), `${agent.id} did not print the host version ${agent.version}: ${version.stdout}${version.stderr}`);
      }

      const uid = await execIn(name, ["id", "-u"]);
      assert.equal(uid.code, 0, uid.stderr);
      assert.notEqual(uid.stdout.trim(), "0", "commands run as the sandbox's user, not root");

      const python = await execIn(name, ["python3", "-c", "print(6 * 7)"]);
      assert.equal(python.code, 0, python.stderr);
      assert.equal(python.stdout.trim(), "42");

      const git = await execIn(name, [
        "sh",
        "-c",
        "rm -rf /tmp/af-git-check && mkdir /tmp/af-git-check && cd /tmp/af-git-check && git init -q && git config user.email t@example.com && git config user.name T && echo hi > a.txt && git add a.txt && git commit -qm first && git log -1 --format=%s",
      ]);
      assert.equal(git.code, 0, git.stderr);
      assert.equal(git.stdout.trim(), "first");

      const timed = await execIn(name, ["sh", "-c", "timeout 1 sh -c 'sleep 66 & wait'"]);
      assert.equal(timed.code, 124, `${timed.stdout}${timed.stderr}`);
      const leftSleep66 = await execIn(name, ["sh", "-c", "for p in $(pgrep -x sleep); do tr '\\0' ' ' < /proc/$p/cmdline; echo; done"]);
      assert.doesNotMatch(leftSleep66.stdout, /^sleep 66$/m, `sleep 66 was left behind:\n${leftSleep66.stdout}`);

      const nodeScript = `const {spawn}=require("node:child_process");
        const c=spawn("sleep",["67"],{detached:true,stdio:"ignore"});
        c.unref();
        setTimeout(()=>{
          try { process.kill(-c.pid,"SIGTERM"); console.log("group-kill-ok"); }
          catch(e) { console.error("ERR", e.code); process.exit(1); }
          setTimeout(()=>process.exit(0),300);
        },100);`;
      const killed = await execIn(name, ["node", "-e", nodeScript]);
      assert.equal(killed.code, 0, killed.stderr);
      assert.match(killed.stdout, /group-kill-ok/);
      const leftSleep67 = await execIn(name, ["sh", "-c", "for p in $(pgrep -x sleep); do tr '\\0' ' ' < /proc/$p/cmdline; echo; done"]);
      assert.doesNotMatch(leftSleep67.stdout, /^sleep 67$/m, `sleep 67 was left behind:\n${leftSleep67.stdout}`);

      const local = tempDir("af-box-stop-");
      const remoteDir = `/tmp/af-stop-${token}`;
      await execIn(name, ["mkdir", "-p", remoteDir]);
      const remoteChild = `${remoteDir}/child.py`;
      const remoteIntermediate = `${remoteDir}/intermediate.py`;
      const remoteGrandchild = `${remoteDir}/grandchild.py`;
      const remoteHarness = `${remoteDir}/harness.py`;
      const remotePids = `${remoteDir}/pids`;
      const remoteGrandchildPid = `${remoteDir}/grandchild.pid`;
      writeFileSync(
        join(local, "child.py"),
        `import os, subprocess, sys, time
assert os.environ.get("STOP_TEST_VAR") == "yes", os.environ.get("STOP_TEST_VAR")
procs = [
    subprocess.Popen(["/bin/sleep", "60"]),
    subprocess.Popen(["/bin/sleep", "61"], start_new_session=True),
    subprocess.Popen(["/bin/sleep", "62"], env={}),
    subprocess.Popen([sys.executable, ${JSON.stringify(remoteIntermediate)}]),
]
with open(${JSON.stringify(remotePids)}, "w") as f:
    f.write("\\n".join(str(p.pid) for p in procs[:3]) + "\\n")
time.sleep(60)
`,
      );
      writeFileSync(
        join(local, "intermediate.py"),
        `import subprocess, sys
subprocess.Popen([sys.executable, ${JSON.stringify(remoteGrandchild)}], start_new_session=True)
sys.exit(0)
`,
      );
      writeFileSync(
        join(local, "grandchild.py"),
        `import os, signal, time
def ignore(*_):
    pass
signal.signal(signal.SIGTERM, ignore)
open(${JSON.stringify(remoteGrandchildPid)}, "w").write(str(os.getpid()))
while True:
    time.sleep(1)
`,
      );
      writeFileSync(
        join(local, "harness.py"),
        `import json, os, signal, subprocess, sys, time
marker = ${JSON.stringify(token)}
header = json.dumps({"STOP_TEST_VAR": "yes"}).encode()
proc = subprocess.Popen(["python3", ${JSON.stringify(BOX_STOP_HELPER_PATH)}, marker, "0.5", "python3", ${JSON.stringify(remoteChild)}], stdin=subprocess.PIPE)
proc.stdin.write(f"{len(header):08d}".encode() + header)
proc.stdin.flush()
proc.stdin.close()
marker_path = "/tmp/fab-" + marker
deadline = time.time() + 10
while not os.path.exists(marker_path):
    if time.time() > deadline:
        print("no marker file")
        sys.exit(1)
    time.sleep(0.02)
wrapper = int(open(marker_path).read())
while not (os.path.exists(${JSON.stringify(remotePids)}) and os.path.exists(${JSON.stringify(remoteGrandchildPid)})):
    if time.time() > deadline:
        print("no pid files")
        sys.exit(1)
    time.sleep(0.02)
pids = [int(x) for x in open(${JSON.stringify(remotePids)}).read().split()]
pids.append(int(open(${JSON.stringify(remoteGrandchildPid)}).read()))
def alive(pid):
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False
for pid in pids:
    if not alive(pid):
        print("not alive before the stop", pid)
        sys.exit(1)
os.kill(wrapper, signal.SIGTERM)
proc.wait(timeout=10)
if os.path.exists(marker_path):
    print("marker file left after the stop")
    sys.exit(1)
time.sleep(0.1)
for pid in pids:
    if alive(pid):
        print("still alive after the stop", pid)
        sys.exit(1)
if proc.returncode != 143:
    print("unexpected stop helper exit", proc.returncode)
    sys.exit(1)
print("STOP_HELPER_OK")
`,
      );
      await upload(name, join(local, "child.py"), remoteChild);
      await upload(name, join(local, "intermediate.py"), remoteIntermediate);
      await upload(name, join(local, "grandchild.py"), remoteGrandchild);
      await upload(name, join(local, "harness.py"), remoteHarness);
      const stopped = await execIn(name, ["python3", remoteHarness], 60_000);
      assert.equal(stopped.code, 0, `${stopped.stdout}\n${stopped.stderr}`);
      assert.match(stopped.stdout, /STOP_HELPER_OK/);
    } finally {
      await removeSandbox(name).catch(() => {});
      await docker("image", "rm", "--no-prune", first.image);
    }
  });

  it("keeps no layers of a setup.sh that changed, and takes the agents from the cache", { timeout: 240_000 }, async () => {
    const repo = tempDir("af-box-image-layers-");
    const token = randomBytes(4).toString("hex");
    /** What the image consists of, from the last step to the first; Debian's own steps have no ID */
    const layersOf = async (image: string) => (await docker("history", "--quiet", "--no-trunc", image)).stdout.split("\n").filter((id) => id.startsWith("sha256:"));
    const builds: { image: string; layers: string[] }[] = [];
    try {
      for (const text of ["one", "two", "three"]) {
        writeSetup(repo, `echo ${token} ${text} > /${text}\n`);
        const { image } = await ensureBoxImage({ repo });
        builds.push({ image, layers: await layersOf(image) });
      }
      const [one, two, three] = builds.map(({ layers }) => layers);
      const own = (layers: string[]) => layers.filter((id) => !three!.includes(id));
      for (const old of [one!, two!]) {
        assert.ok(own(old).length > 0 && own(old).length < old.length, "the steps before setup.sh came from the cache");
        for (const id of own(old)) assert.notEqual((await docker("image", "inspect", id)).code, 0, "a layer of an old setup.sh is still there");
      }
    } finally {
      for (const { image } of builds) await docker("image", "rm", "--no-prune", image);
    }
  });

  it("shows the last lines of a failing setup.sh and stops a hanging build without keeping a half-built image", { timeout: 240_000 }, async () => {
    const token = randomBytes(4).toString("hex");
    const failing = tempDir("af-box-image-fail-");
    const lines = Array.from({ length: 50 }, (_, i) => `setup-line-${i + 1}`);
    writeSetup(failing, `#!/bin/sh\n# ${token}\nprintf '%s\\n' ${lines.map((line) => `'${line}'`).join(" ")}\nexit 7\n`);
    /** Other tests build images at the same time, so only the one of the failed build is looked for */
    const assertNotKept = async (message: string) => {
      const image = /agent-fab\/box:[0-9a-f]{16}/.exec(message)?.[0];
      assert.ok(image && !(await listBoxImages()).includes(image), `the build left its image behind: ${message}`);
    };
    let message = "";
    await assert.rejects(ensureBoxImage({ repo: failing, timeoutMs: 180_000 }), (err: Error) => {
      message = err.message;
      assert.match(err.message, /Could not build the image agent-fab\/box:[0-9a-f]{16}/);
      assert.match(err.message, /setup\.sh failed \(exit 7\)/);
      assert.match(err.message, /setup-line-50/);
      assert.match(err.message, /setup-line-49/);
      assert.doesNotMatch(err.message, /setup-line-1\n/);
      return true;
    });
    await assertNotKept(message);

    const hanging = tempDir("af-box-image-hanging-");
    writeSetup(hanging, `#!/bin/sh\n# ${token} hang\necho hanging\nexec sleep 60\n`);
    await assert.rejects(ensureBoxImage({ repo: hanging, timeoutMs: 3_000 }), (err: Error) => {
      message = err.message;
      assert.match(err.message, /hung/);
      assert.match(err.message, /agent-fab\/box:[0-9a-f]{16}/);
      return true;
    });
    await assertNotKept(message);
  });
});
