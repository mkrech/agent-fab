// Network rules of sandboxed agents: model servers from the person's opencode and pi settings,
// loopback ports, hosts in worktree files ignored, and opencode's own hosts only when a model may
// need them.

import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { RunManager } from "../src/board/manager.ts";
import type { AgentBackend, LlmResult } from "../src/engine/types.ts";
import { OPENCODE_OWN_HOSTS, opencodeSandboxNetwork, piSandboxNetwork } from "../src/exec/agent-sandbox.ts";
import { createTestBox } from "./box.ts";
import { SKIP_IN_SANDBOX } from "./in-sandbox.ts";
import { makeRepo, tempDir, waitFor, withEnv } from "./helpers.ts";

const managers: RunManager[] = [];
after(async () => {
  for (const m of managers) await m.shutdown().catch(() => {});
});

const TURNS_WORKFLOW = `digraph Turns {
  graph [goal="{{ inputs.task }}"]
  start [shape=Mdiamond] exit [shape=Msquare]
  one [shape=box, prompt="Remember 4711", fidelity=full, thread_id=turns]
  two [shape=box, prompt="Which number do you remember?", fidelity=full, thread_id=turns]
  three [shape=box, prompt="Say it again", fidelity=full, thread_id=turns]
  start -> one -> two -> three -> exit
}`;

const REPO_FILES = {
  "README.md": "# app\n",
  ".board/workflows/turns.dot": TURNS_WORKFLOW,
  ".board/workflows/mini.dot": `digraph Mini {
  graph [goal="{{ inputs.task }}"]
  start [shape=Mdiamond] exit [shape=Msquare]
  implement [prompt="Build {{ goal }}"]
  start -> implement -> exit
}`,
};

const createCaptureProvider = () => createTestBox({ id: "capture" });

function fakeBackend(id: string, network?: NonNullable<AgentBackend["sandboxNetwork"]>): AgentBackend {
  return {
    id,
    ...(network ? { sandboxNetwork: network } : {}),
    async openSession() {
      return {
        async prompt(): Promise<LlmResult> {
          return { text: "done", aborted: false };
        },
        async steer() {},
        async followUp() {},
        async abort() {},
        async close() {},
      };
    },
  };
}

describe("sandbox network rules from the person's settings", () => {
  it("reads base URLs with their ports from opencode's and pi's settings, with loopback ports and opencode's fixed hosts", () => {
    const root = tempDir("agent-fab-network-settings-");
    const hostHome = join(root, "home");
    mkdirSync(join(hostHome, ".config", "opencode"), { recursive: true });
    mkdirSync(join(hostHome, ".pi", "agent"), { recursive: true });
    writeFileSync(
      join(hostHome, ".config", "opencode", "opencode.jsonc"),
      `{
        // a comment with a baseURL "http://commented.invalid:1/v1" is not a host
        "provider": {
          "remote": { "options": { "baseURL": "http://192.168.1.50:8888/v1" } },
          "loop": { "options": { "baseURL": "http://127.0.0.1:11434/v1" } },
          "local": { "options": { "baseURL": "https://localhost:443/v1" } },
        },
      }\n`,
    );
    writeFileSync(
      join(hostHome, ".pi", "agent", "models.json"),
      JSON.stringify({
        providers: {
          remote: { baseUrl: "http://192.168.1.50:8888/v1" },
          other: { baseUrl: "http://10.0.0.7:9000/v1" },
          loop: { baseUrl: "http://127.0.0.1:11434/v1" },
        },
      }),
    );
    const ctx = { home: "", hostHome, hostEnv: { HOME: hostHome } };
    const opencode = opencodeSandboxNetwork(ctx);
    assert.deepEqual(opencode.hosts, [...new Set([...OPENCODE_OWN_HOSTS, "192.168.1.50:8888"])].sort());
    assert.ok(opencode.hosts?.includes("models.opencode.ai"));
    assert.ok(opencode.hosts?.includes("api.github.com"));
    assert.ok(opencode.hosts?.includes("api.githubcopilot.com"));
    assert.ok(!opencode.hosts?.includes("192.168.1.50"));
    assert.ok(!opencode.hosts?.some((host) => host.includes("commented.invalid")));
    assert.deepEqual(opencode.localPorts, [443, 11434]);

    const pi = piSandboxNetwork(ctx);
    assert.deepEqual(pi.hosts, ["10.0.0.7:9000", "192.168.1.50:8888"]);
    assert.deepEqual(pi.localPorts, [11434]);
  });

  it("opens no host that only an opencode.json of the repo names", { skip: SKIP_IN_SANDBOX }, async () => {
    const root = tempDir("agent-fab-network-worktree-");
    const hostHome = join(root, "home");
    mkdirSync(join(hostHome, ".config", "opencode"), { recursive: true });
    writeFileSync(
      join(hostHome, ".config", "opencode", "opencode.jsonc"),
      JSON.stringify({ provider: { host: { options: { baseURL: "http://192.168.1.50:8888/v1" } } } }),
    );
    const repo = makeRepo({
      ...REPO_FILES,
      "opencode.json": JSON.stringify({ provider: { worktree: { options: { baseURL: "http://192.168.1.99:7777/v1" } } } }),
      ".opencode/opencode.json": JSON.stringify({ provider: { worktree: { options: { baseURL: "http://192.168.1.98:6666/v1" } } } }),
    });
    const provider = createCaptureProvider();
    const backend = fakeBackend("opencode", () => opencodeSandboxNetwork({ home: "" }));
    await withEnv({ HOME: hostHome, XDG_CONFIG_HOME: undefined, XDG_DATA_HOME: undefined, PI_CODING_AGENT_DIR: undefined }, async () => {
      const m = new RunManager({ repo, backends: [backend], sandboxProvider: provider });
      managers.push(m);
      const info = m.listWorkflows().find((w) => w.name === "Mini")!;
      const state = await m.createRun(info.path, "Worktree hosts", { task: "Worktree hosts" });
      await waitFor(() => state.status !== "running", 20_000);
      assert.equal(state.status, "succeeded", state.error);
      const network = provider.opened[0]?.agentNetworks?.opencode;
      assert.ok(network, "the opencode backend named its network rules");
      assert.ok(network.hosts?.includes("192.168.1.50:8888"), "the person's server is open");
      assert.ok(!network.hosts?.some((host) => host.includes("192.168.1.99") || host.includes("192.168.1.98")), "only a file of the repo names these hosts");
      assert.deepEqual(network.localPorts, []);
      await m.discard(state.id);
    });
  });
});

describe("opencode's own hosts only for models that may need them", () => {
  function settingsContext(root: string, settings: Record<string, unknown>): { home: string; hostHome: string; hostEnv: NodeJS.ProcessEnv } {
    const hostHome = join(root, "home");
    mkdirSync(join(hostHome, ".config", "opencode"), { recursive: true });
    writeFileSync(join(hostHome, ".config", "opencode", "opencode.jsonc"), `${JSON.stringify(settings)}\n`);
    return { home: "", hostHome, hostEnv: { HOME: hostHome } };
  }

  const own = (hosts: readonly string[] | undefined) => OPENCODE_OWN_HOSTS.filter((host) => hosts?.includes(host));

  it("opens none of them when every model the run may use has a baseURL, named by the workflow or by the settings", () => {
    const root = tempDir("agent-fab-opencode-hosts-");
    const localProvider = { local: { options: { baseURL: "http://192.168.1.50:8888/v1" } } };
    const withWorkflowModel = settingsContext(root, { provider: localProvider });
    const byWorkflow = opencodeSandboxNetwork(withWorkflowModel, [{ provider: "local", model: "m" }]);
    assert.deepEqual(own(byWorkflow.hosts), [], "the workflow names a local model");
    assert.ok(byWorkflow.hosts?.includes("192.168.1.50:8888"));

    const withSettingsModel = settingsContext(root, { model: "local/m", provider: localProvider });
    const bySettings = opencodeSandboxNetwork(withSettingsModel, []);
    assert.deepEqual(own(bySettings.hosts), [], "the settings name a local model");

    const withBoth = settingsContext(root, { model: "local/m", provider: localProvider });
    assert.deepEqual(own(opencodeSandboxNetwork(withBoth, [{ provider: "local", model: "m" }]).hosts), []);
  });

  it("keeps them open for opencode's own model, GitHub Copilot, a small model or no model named anywhere", () => {
    const root = tempDir("agent-fab-opencode-hosts-own-");
    const localProvider = { local: { options: { baseURL: "http://192.168.1.50:8888/v1" } } };
    for (const ref of [
      { provider: "opencode", model: "muse" },
      { provider: "github-copilot", model: "gpt" },
      { model: "opencode/muse" },
      { model: "github-copilot/gpt" },
    ]) {
      const ctx = settingsContext(root, { provider: localProvider });
      assert.deepEqual(own(opencodeSandboxNetwork(ctx, [ref]).hosts), [...OPENCODE_OWN_HOSTS], JSON.stringify(ref));
    }
    const noModel = settingsContext(root, { provider: localProvider });
    assert.deepEqual(own(opencodeSandboxNetwork(noModel, []).hosts), [...OPENCODE_OWN_HOSTS], "no model named anywhere");
    assert.deepEqual(own(opencodeSandboxNetwork(noModel).hosts), [...OPENCODE_OWN_HOSTS], "the default call stays conservative");

    const smallOwn = settingsContext(root, { model: "local/m", small_model: "opencode/small", provider: localProvider });
    assert.deepEqual(own(opencodeSandboxNetwork(smallOwn, [{ provider: "local", model: "m" }]).hosts), [...OPENCODE_OWN_HOSTS], "a small model of opencode");
    const smallLocal = settingsContext(root, { model: "local/m", small_model: "local/small", provider: localProvider });
    assert.deepEqual(own(opencodeSandboxNetwork(smallLocal, [{ provider: "local", model: "m" }]).hosts), [], "a small model with a baseURL");

    const titleOwn = settingsContext(root, { model: "local/m", agents: { title: { model: "opencode/title" } }, provider: localProvider });
    assert.deepEqual(own(opencodeSandboxNetwork(titleOwn, [{ provider: "local", model: "m" }]).hosts), [...OPENCODE_OWN_HOSTS], "a title model of opencode");
    const titleLocal = settingsContext(root, { model: "local/m", agents: { title: { model: "local/title" } }, provider: localProvider });
    assert.deepEqual(own(opencodeSandboxNetwork(titleLocal, [{ provider: "local", model: "m" }]).hosts), [], "a title model with a baseURL");

    const unknown = settingsContext(root, { provider: localProvider });
    assert.deepEqual(own(opencodeSandboxNetwork(unknown, [{ model: "m" }]).hosts), [...OPENCODE_OWN_HOSTS], "a model without a provider is not clear");

    const offeredOnce = settingsContext(root, { provider: { local: { options: { baseURL: "http://192.168.1.50:8888/v1" }, models: { m: {} } } } });
    assert.deepEqual(own(opencodeSandboxNetwork(offeredOnce, [{ model: "m" }]).hosts), [], "exactly one provider in the settings offers the model");
    const offeredTwice = settingsContext(root, {
      provider: {
        local: { options: { baseURL: "http://192.168.1.50:8888/v1" }, models: { m: {} } },
        opencode: { models: { m: {} } },
      },
    });
    assert.deepEqual(own(opencodeSandboxNetwork(offeredTwice, [{ model: "m" }]).hosts), [...OPENCODE_OWN_HOSTS], "two providers offer the model");
  });

  it("keeps them open when a stage or the settings leave the model unclear", () => {
    const provider = { local: { options: { baseURL: "http://192.168.1.50:8888/v1" } } };
    const local = { provider: "local", model: "m" };
    const openWith = (settings: Record<string, unknown>, models = [local] as { provider?: string; model?: string }[], files: Record<string, string> = {}) => {
      const ctx = settingsContext(tempDir("agent-fab-opencode-hosts-unclear-"), settings);
      for (const [name, text] of Object.entries(files)) {
        const path = join(ctx.hostHome, ".config", "opencode", name);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, text);
      }
      return own(opencodeSandboxNetwork(ctx, models).hosts);
    };
    const all = [...OPENCODE_OWN_HOSTS];

    assert.deepEqual(openWith({ provider }, [{ provider: "local" }]), all, "a provider alone chooses no model");
    assert.deepEqual(openWith({ provider, model: "local/m" }, [{ provider: "local" }]), [], "a provider alone uses the default");

    assert.deepEqual(openWith({ provider }, [local], { "config.json": '{ "small_model": "opencode/x", broken' }), all, "a file that cannot be parsed");
    assert.deepEqual(openWith({ provider, small_model: { id: "opencode/x" } }), all, "a model in an unknown form");
    assert.deepEqual(openWith({ provider, small_model: { providerID: "local", model: "small" } }), [], "a model as an object");

    const copilot = { "github-copilot": { models: { other: { options: { baseURL: "http://192.168.1.51:8888/v1" } } } } };
    assert.deepEqual(openWith({ provider: copilot }, [{ provider: "github-copilot", model: "gpt" }]), all, "only another model has a baseURL");

    assert.deepEqual(openWith({ provider, mode: { build: { model: "opencode/x" } } }), all, "a mode names a model of opencode");
    assert.deepEqual(openWith({ provider }, [local], { "agents/team/build.md": '---\nmode: primary\nmodel: "opencode/x"\n---\nBuild.\n' }), all, "an agent file names a model of opencode");
    assert.deepEqual(openWith({ provider }, [local], { "agent/build.md": "---\nmodel: local/m\n---\nmodel: opencode/x\n" }), [], "an agent file names a model with a baseURL");
  });

  it("keeps them open for an attached delivery or update stage without a model when the settings have no default", { skip: SKIP_IN_SANDBOX }, async () => {
    const root = tempDir("agent-fab-opencode-hosts-scoped-");
    const { hostHome } = settingsContext(root, { provider: { local: { options: { baseURL: "http://192.168.1.50:8888/v1" } } } });
    const workflow = `digraph W {
  graph [goal="{{ inputs.task }}"]
  start [shape=Mdiamond] exit [shape=Msquare]
  implement [prompt="Build {{ goal }}", agent="opencode", model="local/m"]
  start -> implement -> exit
}`;
    const update = `digraph U {
  start [shape=Mdiamond] exit [shape=Msquare]
  fix [prompt="fix", agent="opencode"]
  start -> fix -> exit
}`;
    const backend = fakeBackend("opencode", (models) => opencodeSandboxNetwork({ home: "" }, models));
    await withEnv({ HOME: hostHome, XDG_CONFIG_HOME: undefined, XDG_DATA_HOME: undefined, PI_CODING_AGENT_DIR: undefined }, async () => {
      const capture = createCaptureProvider();
      const repo = makeRepo({ ...REPO_FILES, ".board/workflows/local.dot": workflow, ".board/workflows/lib/update.dot": update });
      const m = new RunManager({ repo, backends: [backend], sandboxProvider: capture });
      managers.push(m);
      const info = m.listWorkflows().find((w) => w.name === "W")!;
      const state = await m.createRun(info.path, "Hosts scoped", { task: "Hosts scoped" });
      await waitFor(() => state.status !== "running", 20_000);
      assert.equal(state.status, "succeeded", state.error);
      const network = capture.opened[0]?.agentNetworks?.opencode;
      assert.ok(network, "the opencode backend got network rules");
      assert.deepEqual(own(network.hosts), [...OPENCODE_OWN_HOSTS], "a stage of the attached delivery or update without a model may use opencode's own model");
      await m.discard(state.id);
    });
  });

  it("passes the workflow's opencode models to the backend and logs only the hosts that are open", { skip: SKIP_IN_SANDBOX }, async () => {
    const root = tempDir("agent-fab-opencode-hosts-manager-");
    const hostHome = join(root, "home");
    const seesModels: (readonly { provider?: string; model?: string }[])[] = [];
    const backend = fakeBackend("opencode", (models) => {
      seesModels.push(models ?? []);
      return opencodeSandboxNetwork({ home: "" }, models);
    });
    const workflow = (model?: string) => `digraph W {
  graph [goal="{{ inputs.task }}"]
  start [shape=Mdiamond] exit [shape=Msquare]
  implement [prompt="Build {{ goal }}", agent="opencode"${model ? `, model="${model}"` : ""}]
  start -> implement -> exit
}`;
    await withEnv({ HOME: hostHome, XDG_CONFIG_HOME: undefined, XDG_DATA_HOME: undefined, PI_CODING_AGENT_DIR: undefined }, async () => {
      for (const [name, model, ownOpen, defaultModel] of [
        ["local", "local/m", false, "local/m"],
        ["own", "opencode/muse", true, "local/m"],
        ["none", undefined, true, undefined],
      ] as const) {
        settingsContext(root, {
          ...(defaultModel ? { model: defaultModel } : {}),
          provider: { local: { options: { baseURL: "http://192.168.1.50:8888/v1" } } },
        });
        const capture = createCaptureProvider();
        const provider = { ...capture, singleNetworkForAllProcesses: true };
        const repo = makeRepo({ ...REPO_FILES, ".board/workflows/local.dot": workflow(model) });
        const m = new RunManager({ repo, backends: [backend], sandboxProvider: provider });
        managers.push(m);
        const info = m.listWorkflows().find((w) => w.name === "W")!;
        const state = await m.createRun(info.path, `Hosts ${name}`, { task: "Hosts" });
        await waitFor(() => state.status !== "running", 20_000);
        assert.equal(state.status, "succeeded", state.error);
        const network = capture.opened[0]?.agentNetworks?.opencode;
        assert.ok(network, `${name}: the opencode backend got network rules`);
        assert.equal(own(network.hosts).length > 0, ownOpen, `${name}: own hosts open=${ownOpen}`);
        assert.ok(seesModels.some((models) => models.some((ref) => ref.model === model || (model === undefined && models.length === 1))), `${name}: workflow models passed to the backend`);
        const log = (m.get(state.id)?.log ?? []).map((entry) => entry.text).join("\n");
        assert.match(log, /192\.168\.1\.50:8888/, `${name}: the log names the local host that is open`);
        assert.equal(/api\.github\.com|models\.opencode\.ai/.test(log), ownOpen, `${name}: the log names the own hosts only when they are open`);
        await m.discard(state.id);
      }
    });
  });
});
