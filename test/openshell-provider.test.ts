// The rules of the provider `openshell` that need no box: network, refused hosts, room and the
// agents it takes. The tests with a real box are in openshell-box.test.ts.

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { text } from "node:stream/consumers";
import { describe, it } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { BoxKey } from "../src/exec/box-settings.ts";
import { boxPaths, run, runOpenshell } from "../src/exec/openshell.ts";
import { SIGNAL_HELPER, boxPolicy, limitedInput, noRoom, openshellProvider, readLogLine } from "../src/exec/openshell-provider.ts";
import { tempDir, withEnv } from "./helpers.ts";

const GB = 1024 ** 3;

describe("the network rules of a box", () => {
  /** host:port, with ! where OpenShell looks into the requests */
  const rules = (sandboxHosts: string[], modelHosts: string[] = [], keys: Pick<BoxKey, "hosts">[] = [], localPorts: number[] = []) => {
    const policy = boxPolicy({ sandboxHosts, agentNetworks: { opencode: { hosts: modelHosts, localPorts } } }, keys as BoxKey[]) as {
      network_policies: { hosts?: { endpoints: { host: string; ports: number[]; tls?: string }[] } };
    };
    return (policy.network_policies.hosts?.endpoints ?? []).map(({ host, ports, tls }) => `${host}:${ports.join()}${tls === "skip" ? "" : "!"}`);
  };

  it("open what sandboxHosts and the models name, 443 and 80 without a port, and nothing of the host", () => {
    assert.deepEqual(rules([]), []);
    assert.deepEqual(rules(["registry.npmjs.org", "*.example.com:8443", "localhost:3000", "127.0.0.1"], ["models.example:8080", "registry.npmjs.org"]), [
      "registry.npmjs.org:443",
      "registry.npmjs.org:80",
      "**.example.com:8443",
      "models.example:8080",
    ]);
  });

  it("open of this Mac only the ports of the model servers the settings name", () => {
    assert.deepEqual(rules([], [], [], [1234]), ["host.docker.internal:1234"]);
    assert.deepEqual(rules([], [], [{ hosts: [{ host: "host.docker.internal", port: 1234 }] }], [1234, 8080]), ["host.docker.internal:8080"]);
  });

  it("leave a key's address to the key, as OpenShell refuses two rules for one", () => {
    const keys = [{ hosts: [{ host: "api.example.com", port: 443 }] }];
    assert.deepEqual(rules(["*.example.com"], ["api.example.com"], keys), ["**.example.com:443!", "**.example.com:80", "api.example.com:80"]);
  });
});

describe("OpenShell's log", () => {
  it("names the refused hosts, and nothing else", () => {
    assert.deepEqual(readLogLine("[1798656679.384] [sandbox] [OCSF ] [ocsf] NET:OPEN [MED] DENIED /usr/bin/curl(107) -> example.com:443 [policy:- engine:opa]"), { time: 1798656679.384, host: "example.com", port: 443 });
    assert.deepEqual(readLogLine("[1798656680.1] [sandbox] [OCSF ] [ocsf] NET:OPEN [MED] DENIED /usr/bin/curl(108) -> 2606:4700::1111:80 [policy:-]"), { time: 1798656680.1, host: "2606:4700::1111", port: 80 });
    assert.deepEqual(readLogLine("[1798656681.2] [sandbox] [OCSF ] [ocsf] NET:OPEN [INFO] ALLOWED /usr/bin/curl(109) -> example.com:443 [policy:hosts]"), { time: 1798656681.2 });
    assert.equal(readLogLine("no time -> example.com:443 ["), undefined);
  });
});

describe("a stop", () => {
  it("does not count as heard by a stop helper that ended by itself in that moment", () => {
    const dir = tempDir("af-signal-helper-");
    const file = join(dir, "fab-marker");
    const signal = (path = process.env.PATH) => {
      const helper = spawn("sleep", ["60"], { stdio: "ignore" });
      writeFileSync(file, String(helper.pid));
      const { status } = spawnSync("sh", ["-c", SIGNAL_HELPER, "sh", file], { env: { PATH: path } });
      helper.kill("SIGKILL");
      return status;
    };
    assert.equal(signal(), 0);
    // this one takes its file away between the look at it and the signal, which still arrives
    writeFileSync(join(dir, "cat"), '#!/bin/sh\n/bin/cat "$1"\nrm "$1"\n');
    chmodSync(join(dir, "cat"), 0o755);
    assert.notEqual(signal(`${dir}:${process.env.PATH}`), 0);
  });
});

describe("a command of agent-fab's own", () => {
  it("ends at once when the run is cancelled, however long it may take", { timeout: 10_000 }, async () => {
    const { code, stderr } = await run("sleep", ["60"], 60_000, { signal: AbortSignal.timeout(50) });
    assert.notEqual(code, 0);
    assert.match(stderr, /aborted/);
  });

  /** Calls an openshell that ends with `error` the first `failures` times */
  const callFailing = async (failures: number, error: string) => {
    const dir = tempDir("af-openshell-");
    const program = join(dir, "openshell");
    const calls = join(dir, "calls");
    writeFileSync(program, `#!/bin/sh\necho "$*" >> "${calls}"\n[ "$(wc -l < "${calls}")" -gt ${failures} ] || { echo "${error}" >&2; exit 1; }\necho done\n`, { mode: 0o755 });
    const result = await runOpenshell(program, ["sandbox", "get", "x"], boxPaths(), 1, 10_000);
    return { ...result, calls: readFileSync(calls, "utf8").trim().split("\n").length };
  };

  it("is asked again when the gateway dropped its connection, but not for ever, nor after another error", async () => {
    const dropped = "Error:   × connect error: transport error";
    const [once, always, other] = await Promise.all([callFailing(1, dropped), callFailing(99, dropped), callFailing(1, "sandbox not found")]);
    assert.deepEqual([once.code, once.stdout, once.calls], [0, "done\n", 2]);
    assert.deepEqual([always.code, always.calls], [1, 3]);
    assert.match(always.stderr, /connect error/);
    assert.deepEqual([other.code, other.calls], [1, 1]);
  });
});

describe("the input of a process", () => {
  it("is passed on up to the limit, and then the process is ended once, with nothing more sent", async () => {
    const to = new PassThrough();
    let exceeded = 0;
    const input = limitedInput(to, 10, () => exceeded++);
    input.write("12345");
    input.write("67890");
    await setImmediate();
    assert.equal(exceeded, 0);
    input.write("x");
    input.end("y");
    assert.equal(await text(to), "1234567890");
    assert.equal(exceeded, 1);
  });
});

describe("room for a run", () => {
  it("is what the open boxes and the VM leave, and the refusal has the numbers", () => {
    const room = (memory: number, open: number[]) => noRoom({ memory: 2 * GB, cpus: 2 }, { memory: memory * GB, cpus: 4, open: open.map((each) => each * GB) });
    assert.equal(room(8, []), undefined);
    assert.equal(room(8, [2, 2]), undefined);
    assert.match(room(8, [2, 2, 2]) ?? "", /needs 2\.1 GB .* 0\.8 GB of 8 GB .*1 GB for the VM.*6\.2 GB for 3 open boxes.*sandboxMemory/);
    assert.match(room(2, []) ?? "", /1 GB of 2 GB .* 0 open boxes/);
    assert.match(noRoom({ memory: GB, cpus: 8 }, { memory: 8 * GB, cpus: 4, open: [] }) ?? "", /8 CPUs.*only 4.*sandboxCpus/);
  });
});

describe("the provider openshell", () => {
  it("refuses every host at once, agents the host does not have, and Claude Code without a login", async () => {
    assert.match(openshellProvider.hostsBlocker!(["a.example", "*"]) ?? "", /name the hosts/);
    assert.equal(openshellProvider.hostsBlocker!(["*.example.com"]), undefined);
    const installed = join(tempDir("af-agents-"), "agent");
    writeFileSync(installed, "#!/bin/sh\necho 1.2.3\n", { mode: 0o755 });
    const blocker = (agents: string[], env: Record<string, string> = {}) =>
      withEnv({ AGENT_FAB_PI: installed, AGENT_FAB_CLAUDE: installed, AGENT_FAB_OPENCODE: "/nowhere/opencode", CLAUDE_CODE_OAUTH_TOKEN: undefined, ANTHROPIC_API_KEY: undefined, ...env }, () => openshellProvider.agentBlocker!(agents));
    assert.equal(await blocker(["pi"]), undefined);
    assert.match((await blocker(["pi", "opencode"])) ?? "", /opencode was not found/);
    assert.match((await blocker(["claude"])) ?? "", /CLAUDE_CODE_OAUTH_TOKEN/);
    assert.equal(await blocker(["claude"], { CLAUDE_CODE_OAUTH_TOKEN: "made-up" }), undefined);
    assert.equal(await blocker(["claude"], { ANTHROPIC_API_KEY: "made-up" }), undefined);
  });

  it("names the setup when there is none, and then has no box", async () => {
    await withEnv({ XDG_STATE_HOME: tempDir("af-no-setup-") }, async () => {
      assert.match((await openshellProvider.unavailable()) ?? "", /agent-fab sandbox setup/);
      assert.equal(await openshellProvider.exists({ id: "x" }), false);
      await openshellProvider.remove({ id: "x" });
    });
  });
});
