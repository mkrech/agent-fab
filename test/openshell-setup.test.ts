// OpenShell setup, status, stop, remove, ensureBox and boxProblem against fake programs in PATH:
// none of these tests need Colima, Docker or OpenShell on the machine.

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  INSTALL_COLIMA,
  INSTALL_DOCKER,
  INSTALL_OPENSHELL,
  boxPaths,
  boxProblem,
  boxStatus,
  endLeftCommands,
  ensureBox,
  formatCheck,
  missingGround,
  readGatewayPort,
  removeBox,
  runSandbox,
  setupBox,
  stopBox,
} from "../src/exec/openshell.ts";
import { processGroupAlive, signalProcessGroup } from "../src/exec/process-group.ts";
import { tempDir, waitFor, withEnv } from "./helpers.ts";

/** The real one: how agent-fab finds its gateway among the processes is part of what is tested */
const REAL_PGREP = execFileSync("sh", ["-c", "command -v pgrep"], { encoding: "utf8" }).trim();

const COMMON = `
const fs = require("node:fs");
const path = require("node:path");
const STATE = process.env.FAKE_STATE_DIR;
const LOG = process.env.FAKE_LOG;
const args = process.argv.slice(2);
function record(program) {
  const e = process.env;
  fs.appendFileSync(LOG, JSON.stringify({
    program,
    args,
    env: {
      XDG_CONFIG_HOME: e.XDG_CONFIG_HOME,
      XDG_STATE_HOME: e.XDG_STATE_HOME,
      OPENSHELL_GATEWAY_ENDPOINT: e.OPENSHELL_GATEWAY_ENDPOINT,
      OPENSHELL_DB_URL: e.OPENSHELL_DB_URL,
      DOCKER_HOST: e.DOCKER_HOST,
    },
  }) + "\\n");
}
function fail(message, code = 1) { process.stderr.write(message + "\\n"); process.exit(code); }
function stateFile(name) { return path.join(STATE, name); }
function readJson(name, fallback) {
  try { return JSON.parse(fs.readFileSync(stateFile(name), "utf8")); } catch { return fallback; }
}
function writeJson(name, value) {
  fs.mkdirSync(STATE, { recursive: true });
  fs.writeFileSync(stateFile(name), JSON.stringify(value));
}
function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (err) { return err.code === "EPERM"; }
}
`;

const COLIMA = `
const program = "colima";
record(program);
const [command, ...rest] = args;
const profileAt = () => { const i = rest.indexOf("--profile"); return i >= 0 ? rest[i + 1] : "default"; };
const profile = profileAt();
if (command === "--version") { process.stdout.write("colima version 0.10.3\\n"); process.exit(0); }
if (command === "status") {
  const data = readJson("profile.json", { exists: false, running: false });
  if (!data.exists || !data.running) fail('time="..." level=fatal msg="colima [profile=' + profile + '] is not running"');
  process.stdout.write(JSON.stringify({ display_name: "colima [profile=" + profile + "]", runtime: "docker", docker_socket: "unix://" + data.socket, cpu: 4, memory: 8589934592 }) + "\\n");
  process.exit(0);
}
if (command === "list") {
  if (fs.existsSync(stateFile("list-fail"))) fail("limactl is broken");
  const data = readJson("profile.json", { exists: false });
  process.stdout.write(JSON.stringify({ name: "default", status: "Stopped" }) + "\\n");
  if (data.exists) process.stdout.write(JSON.stringify({ name: "agent-fab", status: data.running ? "Running" : "Stopped" }) + "\\n");
  process.exit(0);
}
if (command === "start") {
  if (profile !== "agent-fab") fail("colima start touched profile " + profile);
  const dir = path.join(process.env.HOME, ".colima", "agent-fab");
  fs.mkdirSync(dir, { recursive: true });
  if (!fs.existsSync(path.join(dir, "colima.yaml"))) fs.writeFileSync(path.join(dir, "colima.yaml"), "cpu: 4\\nmemory: 8\\nmounts: []\\n");
  writeJson("profile.json", { exists: true, running: true, socket: path.join(dir, "docker.sock") });
  process.exit(0);
}
if (command === "stop") {
  if (profile !== "agent-fab") fail("colima stop touched profile " + profile);
  const data = readJson("profile.json", { exists: false, running: false });
  if (data.exists) writeJson("profile.json", { ...data, running: false });
  process.exit(0);
}
if (command === "delete") {
  if (profile !== "agent-fab") fail("colima delete touched profile " + profile);
  if (!rest.includes("--data")) fail("colima delete without --data");
  fs.rmSync(path.join(process.env.HOME, ".colima", "agent-fab"), { recursive: true, force: true });
  fs.rmSync(stateFile("profile.json"), { force: true });
  process.exit(0);
}
if (command === "ssh") {
  const data = readJson("profile.json", { exists: false, running: false });
  if (!data.running) fail("profile is not running");
  if (rest.slice(rest.indexOf("--") + 1).join(" ") !== "cat /proc/mounts") fail("unexpected command over ssh");
  const mounts = fs.existsSync(stateFile("mounts.txt")) ? fs.readFileSync(stateFile("mounts.txt"), "utf8") : "";
  process.stdout.write("/dev/vda1 / ext4 rw,relatime 0 0\\n" + mounts);
  process.exit(0);
}
fail("fake colima: unknown command " + args.join(" "));
`;

const DOCKER = `
const program = "docker";
record(program);
if (args[0] === "--version") { process.stdout.write("Docker version 29.10.2, build fake\\n"); process.exit(0); }
if (args[0] === "--host" && args[2] === "info") {
  if (fs.existsSync(stateFile("docker-fail"))) fail("Cannot connect to the Docker daemon");
  const data = readJson("profile.json", { exists: false, running: false });
  if (!data.running) fail("Cannot connect to the Docker daemon");
  if (args[1] !== "unix://" + data.socket) fail("wrong docker host " + args[1]);
  process.stdout.write("Server Version: 29.10.2\\n");
  process.exit(0);
}
fail("fake docker: unknown command " + args.join(" "));
`;

const OPENSHELL = `
const program = "openshell";
record(program);
const version = process.env.FAKE_OPENSHELL_VERSION || "0.1.12";
if (args[0] === "--version") { process.stdout.write("openshell " + version + "\\n"); process.exit(0); }
if (args[0] === "status") {
  const failures = readJson("status-failures.json", 0);
  if (failures > 0) { writeJson("status-failures.json", failures - 1); fail("deadline exceeded"); }
  const gateway = readJson("gateway-process.json", null);
  const endpoint = process.env.OPENSHELL_GATEWAY_ENDPOINT || "";
  const port = Number((endpoint.match(/:(\\d+)\\/?$/) || [])[1] || 0);
  if (!gateway || !alive(gateway.pid) || gateway.port !== port) fail("client error: connection refused");
  process.stdout.write(JSON.stringify({ gateway: "agent-fab", status: fs.existsSync(stateFile("not-configured")) ? "not_configured" : "connected" }) + "\\n");
  process.exit(0);
}
if (args[0] === "sandbox") {
  const sandboxes = readJson("sandboxes.json", {});
  if (args[1] === "create") {
    const i = args.indexOf("--name");
    const name = i >= 0 ? args[i + 1] : "unnamed";
    if (sandboxes[name]) fail("sandbox " + name + " already exists");
    sandboxes[name] = { phase: "Ready" };
    writeJson("sandboxes.json", sandboxes);
    if (fs.existsSync(stateFile("create-fail"))) fail("the image could not be pulled");
    process.stdout.write("Sandbox " + name + " created\\n");
    process.exit(0);
  }
  if (args[1] === "get") {
    const name = args[2];
    if (!sandboxes[name]) fail("sandbox not found");
    process.stdout.write(JSON.stringify({ phase: sandboxes[name].phase }) + "\\n");
    process.exit(0);
  }
  if (args[1] === "exec") {
    const i = args.indexOf("-n");
    const name = i >= 0 ? args[i + 1] : "";
    if (!sandboxes[name]) fail("sandbox not found");
    if (fs.existsSync(stateFile("exec-hangs"))) { fs.writeFileSync(stateFile("exec-started"), ""); setInterval(() => {}, 1000); return; }
    const sep = args.indexOf("--");
    const command = sep >= 0 ? args.slice(sep + 1) : [];
    const echoed = command[0] === "echo" ? command[command.length - 1] : "ok";
    process.stdout.write(echoed + "\\n");
    process.exit(0);
  }
  if (args[1] === "delete") {
    const name = args[2];
    delete sandboxes[name];
    writeJson("sandboxes.json", sandboxes);
    process.stdout.write("✓ Deleted\\n");
    process.exit(0);
  }
}
fail("fake openshell: unknown command " + args.join(" "));
`;

const GATEWAY = `
const program = "openshell-gateway";
record(program);
const version = process.env.FAKE_GATEWAY_VERSION || "0.1.12";
if (args[0] === "--version") { process.stdout.write("openshell-gateway " + version + "\\n"); process.exit(0); }
if (args[0] === "generate-certs") {
  const i = args.indexOf("--output-dir");
  const dir = i >= 0 ? args[i + 1] : "";
  for (const file of ["ca.crt", "server/tls.crt", "server/tls.key", "client/tls.crt", "client/tls.key", "jwt/signing.pem", "jwt/public.pem", "jwt/kid"]) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), "fake " + file + " " + Math.random() + "\\n");
  }
  process.stdout.write("PKI files created\\n");
  if (process.env.FAKE_VANISH_GATEWAY === "1") {
    try { fs.rmSync(process.argv[1], { force: true }); } catch {}
  }
  process.exit(0);
}
if (args[0] === "--config") {
  const config = fs.readFileSync(args[1], "utf8");
  const port = Number((config.match(/bind_address = "127\\.0\\.0\\.1:(\\d+)"/) || [])[1] || 0);
  if (fs.existsSync(stateFile("port-taken"))) fail("failed to bind to 127.0.0.1:" + port + ": Address already in use");
  writeJson("gateway-process.json", { pid: process.pid, port });
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    try { fs.rmSync(stateFile("gateway-process.json"), { force: true }); } catch {}
    process.exit(0);
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  setInterval(() => {}, 1000);
  return;
}
fail("fake openshell-gateway: unknown command " + args.join(" "));
`;

const DRIVER = `
const program = "openshell-driver-docker";
record(program);
const version = process.env.FAKE_DRIVER_VERSION || "0.1.12";
if (!process.env.XDG_CONFIG_HOME || !process.env.XDG_STATE_HOME || !process.env.OPENSHELL_GATEWAY_ENDPOINT) {
  fail("openshell-driver-docker called without agent-fab XDG dirs or gateway address");
}
if (args[0] === "--version") { process.stdout.write("openshell-driver-docker " + version + "\\n"); process.exit(0); }
fail("fake openshell-driver-docker: unknown command " + args.join(" "));
`;

type FakeOptions = {
  missing?: readonly string[];
  versions?: { openshell?: string; gateway?: string; driver?: string };
  vanishGateway?: boolean;
};

function writeFakeBox(options: FakeOptions = {}) {
  const dir = tempDir("agent-fab-openshell-");
  const home = join(dir, "home");
  const bin = join(dir, "bin");
  const stateDir = join(dir, "fake-state");
  const logFile = join(dir, "fake.log");
  mkdirSync(home, { recursive: true });
  mkdirSync(bin, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const missing = new Set(options.missing ?? []);
  const scripts: Record<string, string> = {
    colima: COLIMA,
    docker: DOCKER,
    openshell: OPENSHELL,
    "openshell-gateway": GATEWAY,
    "openshell-driver-docker": DRIVER,
  };
  for (const [name, body] of Object.entries(scripts)) {
    if (missing.has(name)) continue;
    writeFileSync(join(bin, name), `#!${process.execPath}\n${COMMON}\n${body}`, { mode: 0o755 });
  }
  symlinkSync(REAL_PGREP, join(bin, "pgrep"));
  symlinkSync("/bin/ps", join(bin, "ps"));
  const env = {
    HOME: home,
    XDG_STATE_HOME: join(dir, "state"),
    XDG_CONFIG_HOME: undefined,
    PATH: bin,
    FAKE_STATE_DIR: stateDir,
    FAKE_LOG: logFile,
    FAKE_OPENSHELL_VERSION: options.versions?.openshell,
    FAKE_GATEWAY_VERSION: options.versions?.gateway,
    FAKE_DRIVER_VERSION: options.versions?.driver,
    FAKE_VANISH_GATEWAY: options.vanishGateway ? "1" : undefined,
  };
  const root = join(dir, "state", "agent-fab", "openshell");
  const calls = () => readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as { program: string; args: string[]; env: Record<string, string | undefined> });
  const clearCalls = () => writeFileSync(logFile, "");
  const setMounts = (lines: string) => writeFileSync(join(stateDir, "mounts.txt"), lines);
  /** Switches a fault of the fake programs on or off */
  const setFault = (name: "docker-fail" | "list-fail" | "create-fail" | "exec-hangs" | "port-taken" | "not-configured", on: boolean) => {
    if (on) writeFileSync(join(stateDir, name), "");
    else rmSync(join(stateDir, name), { force: true });
  };
  const sandboxes = () => Object.keys(JSON.parse(readFileSync(join(stateDir, "sandboxes.json"), "utf8")) as object);
  const gatewayPid = () => {
    try {
      return (JSON.parse(readFileSync(processFile(), "utf8")) as { pid: number }).pid;
    } catch {
      return undefined;
    }
  };
  const processFile = () => join(stateDir, "gateway-process.json");
  const createPersonFiles = () => {
    mkdirSync(join(home, ".config", "openshell", "gateways", "openshell", "mtls"), { recursive: true });
    writeFileSync(join(home, ".config", "openshell", "gateways", "openshell", "mtls", "ca.crt"), "PERSON CA\n");
    writeFileSync(join(home, ".config", "openshell", "gateways", "openshell", "mtls", "tls.crt"), "PERSON CERT\n");
    writeFileSync(join(home, ".config", "openshell", "gateways", "openshell", "mtls", "tls.key"), "PERSON KEY\n");
    writeFileSync(join(home, ".config", "openshell", "active_gateway"), "openshell");
    mkdirSync(join(home, ".colima", "default"), { recursive: true });
    writeFileSync(join(home, ".colima", "default", "colima.yaml"), "cpu: 4\nmemory: 8\n");
    mkdirSync(join(home, ".docker", "contexts", "meta", "abc"), { recursive: true });
    writeFileSync(join(home, ".docker", "contexts", "meta", "abc", "meta.json"), '{"Name":"default"}\n');
  };
  const snapshot = (relative: string): Record<string, string> => {
    const base = join(home, relative);
    if (!existsSync(base)) return {};
    const result: Record<string, string> = {};
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        const rel = full.slice(base.length);
        if (entry.isDirectory()) walk(full);
        else result[rel] = `${statSync(full).mode}:${readFileSync(full, "utf8")}`;
      }
    };
    walk(base);
    return result;
  };
  const personSnapshot = () => ({
    openshell: snapshot(".config/openshell"),
    colimaDefault: snapshot(".colima/default"),
    docker: snapshot(".docker"),
  });
  return {
    dir,
    home,
    stateDir,
    env,
    root,
    paths: boxPaths({ HOME: home, XDG_STATE_HOME: join(dir, "state") } as NodeJS.ProcessEnv),
    calls,
    clearCalls,
    setMounts,
    setFault,
    sandboxes,
    gatewayPid,
    processFile,
    createPersonFiles,
    personSnapshot,
  };
}

async function stopFakeGateway(fake: ReturnType<typeof writeFakeBox>): Promise<void> {
  const pid = fake.gatewayPid();
  signalProcessGroup(pid, "SIGTERM");
  await waitFor(() => !processGroupAlive(pid), 1500).catch(() => signalProcessGroup(pid, "SIGKILL"));
}

async function withFakeBox<T>(options: FakeOptions, fn: (fake: ReturnType<typeof writeFakeBox>) => Promise<T>): Promise<T> {
  const fake = writeFakeBox(options);
  fake.createPersonFiles();
  try {
    return await withEnv(fake.env, async () => await fn(fake));
  } finally {
    await stopFakeGateway(fake);
  }
}

describe("agent-fab sandbox setup and status", () => {
  it("stops setup with its own install command for each missing program and wrong version", async () => {
    const cases: { options: FakeOptions; needle: RegExp; install: string }[] = [
      { options: { missing: ["colima"] }, needle: /colima is not installed/, install: INSTALL_COLIMA },
      { options: { missing: ["docker"] }, needle: /docker is not installed/, install: INSTALL_DOCKER },
      { options: { missing: ["openshell"] }, needle: /openshell is not installed/, install: INSTALL_OPENSHELL },
      { options: { missing: ["openshell-gateway"] }, needle: /openshell-gateway is not installed/, install: INSTALL_OPENSHELL },
      { options: { missing: ["openshell-driver-docker"] }, needle: /openshell-driver-docker is not installed/, install: INSTALL_OPENSHELL },
      { options: { versions: { openshell: "0.1.15" } }, needle: /openshell is 0\.1\.15.*needs 0\.1\.12/s, install: INSTALL_OPENSHELL },
      { options: { versions: { gateway: "0.1.13" } }, needle: /openshell-gateway is 0\.1\.13.*needs 0\.1\.12/s, install: INSTALL_OPENSHELL },
      { options: { versions: { driver: "0.1.11" } }, needle: /openshell-driver-docker is 0\.1\.11.*needs 0\.1\.12/s, install: INSTALL_OPENSHELL },
    ];
    assert.match(INSTALL_OPENSHELL, /OPENSHELL_VERSION=v0\.1\.12\b/);
    const seen = new Set<string>();
    for (const item of cases) {
      await withFakeBox(item.options, async () => {
        await assert.rejects(setupBox(), (err: Error) => {
          assert.match(err.message, item.needle);
          assert.ok(err.message.includes(item.install), `expected install command in: ${err.message}`);
          if (item.install === INSTALL_OPENSHELL) assert.match(err.message, /Homebrew's own formula has no Docker driver/);
          seen.add(err.message);
          return true;
        });
      });
    }
    assert.equal(seen.size, cases.length, "each program or version has a message of its own");
  });

  it("creates the profile, config, certificates and gateway, registers them in agent-fab's own dirs and runs a test sandbox", async () => {
    await withFakeBox({}, async (fake) => {
      const log: string[] = [];
      await setupBox({ log: (line) => log.push(line) });
      const paths = fake.paths;
      assert.ok(existsSync(paths.gatewayConfig));
      const config = readFileSync(paths.gatewayConfig, "utf8");
      assert.match(config, /compute_driver = "docker"/);
      assert.match(config, new RegExp(`socket_path = "${fake.home.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/\\.colima/agent-fab/docker\\.sock"`));
      const portMatch = config.match(/grpc_endpoint = "https:\/\/host\.docker\.internal:(\d+)"/);
      assert.ok(portMatch?.[1]);
      const port = Number(portMatch[1]);
      assert.notEqual(port, 17670);
      assert.match(config, new RegExp(`bind_address = "127\\.0\\.0\\.1:${port}"`));
      assert.match(config, /driver_dir = /);
      for (const file of ["ca.crt", "server/tls.crt", "server/tls.key", "client/tls.crt", "client/tls.key", "jwt/signing.pem", "jwt/public.pem", "jwt/kid"]) {
        assert.ok(existsSync(join(paths.tlsDir, file)), `missing cert ${file}`);
      }
      assert.ok(existsSync(join(paths.metadataDir, "mtls", "ca.crt")));
      assert.ok(existsSync(join(paths.metadataDir, "mtls", "tls.crt")));
      assert.ok(existsSync(join(paths.metadataDir, "mtls", "tls.key")));
      const metadata = JSON.parse(readFileSync(paths.metadataFile, "utf8")) as { name: string; gateway_endpoint: string };
      assert.equal(metadata.name, "agent-fab");
      assert.equal(metadata.gateway_endpoint, `https://localhost:${port}`);
      assert.equal(readFileSync(paths.activeGatewayFile, "utf8").trim(), "agent-fab");

      const calls = fake.calls();
      const firstStart = calls.find((call) => call.program === "colima" && call.args[0] === "start");
      assert.deepEqual(firstStart?.args, ["start", "--profile", "agent-fab", "--activate=false", "--mount", "none", "--port-forwarder", "none", "--cpu", "4", "--memory", "8"]);
      const openshellCalls = calls.filter((call) => ["openshell", "openshell-gateway", "openshell-driver-docker"].includes(call.program));
      assert.ok(openshellCalls.length > 0);
      for (const call of openshellCalls) {
        assert.ok(call.env.XDG_CONFIG_HOME?.startsWith(paths.root), `${call.program} ${call.args.join(" ")} had XDG_CONFIG_HOME=${call.env.XDG_CONFIG_HOME}`);
        assert.equal(call.env.XDG_STATE_HOME, paths.root, `${call.program} ${call.args.join(" ")}`);
        assert.ok(call.env.OPENSHELL_GATEWAY_ENDPOINT, `${call.program} ${call.args.join(" ")} lacked gateway address`);
      }
      const sandboxCalls = calls.filter((call) => call.program === "openshell" && call.args[0] === "sandbox").map((call) => call.args[1]);
      assert.deepEqual(sandboxCalls, ["delete", "create", "get", "exec", "delete"]);
      assert.deepEqual(fake.sandboxes(), []);
      assert.ok(fake.gatewayPid() && processGroupAlive(fake.gatewayPid()));
      assert.ok(log.some((line) => /Programs/.test(line)));
      assert.ok(log.some((line) => /Colima profile agent-fab created/.test(line)));
      assert.ok(log.some((line) => /Gateway configuration created/.test(line)));
      assert.ok(log.some((line) => /certificates generated/.test(line)));
      assert.ok(log.some((line) => /Gateway started/.test(line)));
      assert.ok(log.some((line) => /Test sandbox created, used and deleted/.test(line)));

      const checks = await boxStatus();
      assert.ok(checks.every((check) => check.ok), checks.map(formatCheck).join("\n"));
      assert.equal(await boxProblem(), undefined);
    });
  });

  it("uses ~/.local/state/agent-fab/openshell when XDG_STATE_HOME is not set", async () => {
    await withFakeBox({}, (fake) =>
      withEnv({ XDG_STATE_HOME: undefined }, async () => {
        await setupBox();
        const root = join(fake.home, ".local", "state", "agent-fab", "openshell");
        assert.ok(existsSync(join(root, "gateway.toml")));
        assert.ok(existsSync(join(root, "openshell", "tls", "ca.crt")));
      }),
    );
  });

  it("a second setup leaves what exists alone and starts no second gateway or profile", async () => {
    await withFakeBox({}, async (fake) => {
      await setupBox();
      const paths = fake.paths;
      const pid = fake.gatewayPid();
      assert.ok(pid);
      const watched = [
        paths.gatewayConfig,
        join(paths.tlsDir, "ca.crt"),
        join(paths.tlsDir, "client", "tls.key"),
        join(paths.metadataDir, "mtls", "ca.crt"),
        paths.metadataFile,
        paths.activeGatewayFile,
        join(fake.home, ".colima", "agent-fab", "colima.yaml"),
      ];
      const before = watched.map((file) => ({ file, st: statSync(file), content: readFileSync(file, "utf8") }));
      fake.clearCalls();
      const log: string[] = [];
      await setupBox({ log: (line) => log.push(line) });
      const calls = fake.calls();
      assert.equal(calls.filter((call) => call.program === "colima" && call.args[0] === "start").length, 0);
      assert.equal(calls.filter((call) => call.program === "openshell-gateway" && call.args[0] === "generate-certs").length, 0);
      assert.equal(calls.filter((call) => call.program === "openshell-gateway" && call.args[0] === "--config").length, 0);
      assert.equal(fake.gatewayPid(), pid);
      assert.ok(processGroupAlive(pid));
      assert.ok(log.some((line) => /already exists; left alone/.test(line)));
      assert.ok(log.some((line) => /already running; left alone/.test(line)));
      for (const { file, st, content } of before) {
        assert.equal(readFileSync(file, "utf8"), content, `${file} changed`);
        assert.equal(statSync(file).mtimeMs, st.mtimeMs, `${file} mtime changed`);
      }
    });
  });

  it("tells stopped profile, stopped gateway, mounted folder and Docker in messages of their own", async () => {
    await withFakeBox({}, async (fake) => {
      await setupBox();
      // stopped gateway only: kill the fake gateway process
      const pid = fake.gatewayPid();
      assert.ok(pid);
      process.kill(pid!, "SIGTERM");
      await waitFor(() => !processGroupAlive(pid));
      assert.match((await boxProblem()) ?? "", /^Gateway: is stopped/);

      await stopBox();
      assert.match((await boxProblem()) ?? "", /^Colima profile agent-fab: is stopped/);

      await ensureBox();
      fake.setMounts("mac /Users/someone virtiofs rw,relatime 0 0\n");
      assert.match((await boxProblem()) ?? "", /folders of the Mac are mounted in the profile: mac \/Users\/someone virtiofs/);
      fake.setMounts("");

      fake.setFault("docker-fail", true);
      assert.match((await boxProblem()) ?? "", /Docker in the agent-fab profile does not answer/);
      fake.setFault("docker-fail", false);
      assert.equal(await boxProblem(), undefined);

      fake.setFault("not-configured", true); // openshell status ends with 0 all the same
      assert.match((await boxProblem()) ?? "", /^Gateway: does not answer/);
    });
  });

  it("status without a box names setup and no command that would make a profile with the home folder in it", async () => {
    await withFakeBox({}, async (fake) => {
      const problems = (await boxStatus()).filter((check) => !check.ok);
      assert.deepEqual(problems.map((check) => check.id), ["profile", "docker-answers", "mounts", "gateway-config", "gateway"]);
      for (const check of problems) assert.equal(check.fix, "run `agent-fab sandbox setup`");
      await assert.rejects(ensureBox(), /is not set up: run `agent-fab sandbox setup`/);
      assert.equal(existsSync(fake.root), false);
    });
  });

  it("creates the profile without mounts although an interrupted start left its folder, and none when Colima cannot list them", async () => {
    await withFakeBox({}, async (fake) => {
      mkdirSync(join(fake.home, ".colima", "agent-fab"), { recursive: true });
      fake.setFault("list-fail", true);
      await assert.rejects(setupBox(), /limactl is broken/);
      const starts = () => fake.calls().filter((call) => call.program === "colima" && call.args[0] === "start");
      assert.equal(starts().length, 0);
      fake.setFault("list-fail", false);
      await setupBox();
      assert.ok(starts()[0]?.args.join(" ").includes("--mount none --port-forwarder none"));
    });
  });

  it("keeps the person's OPENSHELL_* and DOCKER_HOST from agent-fab's OpenShell programs", async () => {
    await withFakeBox({}, (fake) =>
      withEnv({ OPENSHELL_DB_URL: "sqlite:/person.db", DOCKER_HOST: "unix:///person.sock" }, async () => {
        await setupBox();
        for (const call of fake.calls().filter((call) => call.program.startsWith("openshell"))) {
          assert.equal(call.env.OPENSHELL_DB_URL, undefined);
          assert.equal(call.env.DOCKER_HOST, undefined);
        }
      }),
    );
  });

  it("deletes the test sandbox when its creation fails halfway", async () => {
    await withFakeBox({}, async (fake) => {
      fake.setFault("create-fail", true);
      await assert.rejects(setupBox(), /the image could not be pulled/);
      assert.deepEqual(fake.sandboxes(), []);
    });
  });

  it("the setup after an interrupted one deletes the test sandbox that was left", async () => {
    await withFakeBox({}, async (fake) => {
      fake.setFault("exec-hangs", true);
      const module = new URL("../src/exec/openshell.ts", import.meta.url).href;
      const setup = spawn(process.execPath, ["--input-type=module", "-e", `await (await import(${JSON.stringify(module)})).setupBox()`], {
        detached: true,
        stdio: "ignore",
      });
      try {
        await waitFor(() => existsSync(join(fake.stateDir, "exec-started")), "the command in the test sandbox");
      } finally {
        signalProcessGroup(setup.pid, "SIGINT"); // as Ctrl-C does
      }
      await waitFor(() => setup.exitCode !== null || setup.signalCode !== null);
      assert.equal(fake.sandboxes().length, 1);
      fake.setFault("exec-hangs", false);
      await setupBox();
      assert.deepEqual(fake.sandboxes(), []);
    });
  });

  it("says at once why a gateway ended right after its start", async () => {
    await withFakeBox({}, async (fake) => {
      fake.setFault("port-taken", true);
      const started = Date.now();
      await assert.rejects(setupBox(), /ended right after its start.*Address already in use/s);
      assert.ok(Date.now() - started < 30_000, "waited for a gateway that was gone");
    });
  });

  it("does not restart a running gateway that is only slow to answer", async () => {
    await withFakeBox({}, async (fake) => {
      await setupBox();
      const pid = fake.gatewayPid();
      writeFileSync(join(fake.stateDir, "status-failures.json"), "3");
      await ensureBox();
      assert.equal(fake.gatewayPid(), pid);
      assert.ok(processGroupAlive(pid));
      assert.equal(await boxProblem(), undefined);
    });
  });

  it("ensureBox waits for a Docker that is being started again after a crash", async () => {
    await withFakeBox({}, async (fake) => {
      await setupBox();
      fake.setFault("docker-fail", true);
      assert.match((await missingGround()) ?? "", /^Docker in the Colima profile agent-fab does not answer/);
      const ensuring = ensureBox();
      await delay(300);
      fake.setFault("docker-fail", false);
      await ensuring;
      assert.equal(await missingGround(), undefined);
    });
  });

  it("names what of the ground is missing, and starts nothing for that", async () => {
    await withFakeBox({}, async (fake) => {
      await setupBox();
      await stopFakeGateway(fake);
      assert.match((await missingGround()) ?? "", /^agent-fab's gateway does not answer/);
      await stopBox();
      fake.clearCalls();
      assert.match((await missingGround()) ?? "", /^the Colima profile agent-fab does not run/);
      assert.ok(!fake.calls().some(({ program, args }) => program === "openshell-gateway" || args[0] === "start"));
    });
  });

  it("ends the connection a killed VM left before the profile is started, which would wait for it for ever", async () => {
    await withFakeBox({}, async (fake) => {
      await setupBox();
      await stopBox();
      const lima = (home: string, profile: string) => `ssh: ${join(home, "_lima", profile, "ssh.sock")} [mux]`;
      const colima = join(fake.home, ".colima");
      const [stale, other] = [lima(colima, "colima-agent-fab"), lima(colima, "colima-default")].map((argv0) => spawn("/bin/cat", [], { argv0, stdio: ["pipe", "ignore", "ignore"], detached: true }));
      try {
        await Promise.all([once(stale!, "spawn"), once(other!, "spawn")]);
        await ensureBox();
        await waitFor(() => stale!.signalCode === "SIGKILL");
        assert.equal(other!.exitCode ?? other!.signalCode, null, "the person's own profile keeps its connection");
      } finally {
        for (const child of [stale!, other!]) child.kill("SIGKILL");
      }
    });
  });

  it("ends the commands a daemon that died left for a box, and no others", async () => {
    // ps shows them as openshell; the shell that starts them ends, so they have no parent any more
    const command = (words: string) => `(exec -a openshell /bin/sh -c 'sleep 60; :' sh ${words}) >/dev/null 2>&1 & echo $!`;
    const orphans = execFileSync("/bin/bash", ["-c", `set -m; ${["sandbox exec -n af-one", "provider create --name af-one-key1", "sandbox exec -n af-one2"].map(command).join("; ")}`], { encoding: "utf8" })
      .trim().split("\n").map(Number);
    const mine = spawn("/bin/sh", ["-c", "sleep 60; :", "sh", "sandbox", "exec", "-n", "af-one"], { argv0: "openshell", stdio: "ignore", detached: true });
    try {
      await once(mine, "spawn");
      await endLeftCommands(["af-one"]);
      await waitFor(() => !processGroupAlive(orphans[0]) && !processGroupAlive(orphans[1]));
      assert.ok(processGroupAlive(orphans[2]), "that of another box stays");
      assert.ok(processGroupAlive(mine.pid), "that of a living agent-fab stays");
    } finally {
      for (const pid of [...orphans, mine.pid]) signalProcessGroup(pid, "SIGKILL");
    }
  });

  it("two ensureBox calls at the same time start one gateway", async () => {
    await withFakeBox({}, async (fake) => {
      await setupBox();
      await stopBox();
      fake.clearCalls();
      await Promise.all([ensureBox(), ensureBox()]);
      const calls = fake.calls();
      const gatewayStarts = calls.filter((call) => call.program === "openshell-gateway" && call.args[0] === "--config");
      assert.equal(gatewayStarts.length, 1, "two ensureBox calls started two gateways");
      const profileStarts = calls.filter((call) => call.program === "colima" && call.args[0] === "start");
      assert.equal(profileStarts.length, 1);
      const pid = fake.gatewayPid();
      assert.ok(pid && processGroupAlive(pid));
      assert.equal(await boxProblem(), undefined);
      await ensureBox();
      assert.equal(fake.calls().filter((call) => call.program === "openshell-gateway" && call.args[0] === "--config").length, 1);
    });
  });

  it("two setupBox calls at the same time leave one profile and one gateway on the configured port", async () => {
    await withFakeBox({}, async (fake) => {
      await Promise.all([setupBox(), setupBox()]);
      const paths = fake.paths;
      const port = readGatewayPort(paths);
      assert.ok(port);
      const gateway = JSON.parse(readFileSync(fake.processFile(), "utf8")) as { pid: number; port: number };
      assert.equal(gateway.port, port);
      assert.ok(processGroupAlive(gateway.pid));
      const calls = fake.calls();
      assert.equal(calls.filter((call) => call.program === "colima" && call.args[0] === "start").length, 1);
      assert.equal(calls.filter((call) => call.program === "openshell-gateway" && call.args[0] === "--config").length, 1);
      assert.equal(await boxProblem(), undefined);
    });
  });

  it("repairs a gateway config without a port and points the registration at the new port", async () => {
    await withFakeBox({}, async (fake) => {
      await setupBox();
      const paths = fake.paths;
      const oldPid = fake.gatewayPid();
      assert.ok(oldPid && processGroupAlive(oldPid));
      writeFileSync(paths.gatewayConfig, "[openshell]\nversion = 2\n");
      writeFileSync(paths.metadataFile, '{"name":"agent-fab","gateway_endpoint":"https://localhost:1"}\n');
      await setupBox();
      const port = readGatewayPort(paths);
      assert.ok(port);
      const metadata = JSON.parse(readFileSync(paths.metadataFile, "utf8")) as { name: string; gateway_endpoint: string };
      assert.equal(metadata.gateway_endpoint, `https://localhost:${port}`);
      assert.equal(readFileSync(paths.activeGatewayFile, "utf8").trim(), "agent-fab");
      const gateway = JSON.parse(readFileSync(fake.processFile(), "utf8")) as { pid: number; port: number };
      assert.equal(gateway.port, port);
      assert.notEqual(gateway.pid, oldPid);
      assert.equal(processGroupAlive(oldPid), false);
      assert.equal(await boxProblem(), undefined);
    });
  });

  it("regenerates missing certificates, updates the CLI's copies and restarts the gateway", async () => {
    await withFakeBox({}, async (fake) => {
      await setupBox();
      const paths = fake.paths;
      const oldPid = fake.gatewayPid();
      assert.ok(oldPid && processGroupAlive(oldPid));
      rmSync(join(paths.tlsDir, "ca.crt"));
      await setupBox();
      assert.ok(existsSync(join(paths.tlsDir, "ca.crt")));
      assert.equal(readFileSync(join(paths.metadataDir, "mtls", "ca.crt"), "utf8"), readFileSync(join(paths.tlsDir, "ca.crt"), "utf8"));
      assert.equal(
        readFileSync(join(paths.metadataDir, "mtls", "tls.crt"), "utf8"),
        readFileSync(join(paths.tlsDir, "client", "tls.crt"), "utf8"),
      );
      const newPid = fake.gatewayPid();
      assert.ok(newPid && newPid !== oldPid && processGroupAlive(newPid));
      assert.equal(processGroupAlive(oldPid), false);
      assert.equal(await boxProblem(), undefined);
    });
  });

  it("stop ends agent-fab's gateway and leaves one with another config alone", async () => {
    await withFakeBox({}, async (fake) => {
      await setupBox();
      const pid = fake.gatewayPid();
      const own = ["openshell-gateway", "--config", join(fake.home, "person", "gateway.toml")];
      const persons = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", ...own], { detached: true, stdio: "ignore" });
      try {
        await stopBox();
        assert.equal(processGroupAlive(pid), false);
        assert.equal(processGroupAlive(persons.pid), true);
      } finally {
        signalProcessGroup(persons.pid, "SIGKILL");
      }
    });
  });

  it("reports an error instead of crashing when the gateway program cannot be started", async () => {
    await withFakeBox({ vanishGateway: true }, async () => {
      await assert.rejects(setupBox(), /Could not start openshell-gateway/);
    });
  });

  it("stop and remove on a box that is not there leave no folder behind", async () => {
    await withFakeBox({}, async (fake) => {
      const parent = join(fake.dir, "state", "agent-fab");
      await stopBox();
      assert.equal(existsSync(parent), false);
      await removeBox();
      assert.equal(existsSync(parent), false);
    });
  });

  it("remove asks first, deletes both with all their data and leaves person's openshell, Docker context and default profile alone", async () => {
    await withFakeBox({}, async (fake) => {
      const personBefore = fake.personSnapshot();
      const out: string[] = [];
      const err: string[] = [];
      const io = { out: (t: string) => out.push(t), err: (t: string) => err.push(t) };
      assert.equal(await runSandbox(["setup"], io), 0, err.join("\n"));
      assert.equal(await runSandbox(["status"], io), 0, err.join("\n"));
      const oldPid = fake.gatewayPid();
      assert.ok(oldPid && processGroupAlive(oldPid));
      assert.equal(await runSandbox(["stop"], io), 0, err.join("\n"));
      assert.equal(processGroupAlive(oldPid), false);
      assert.ok(existsSync(fake.root));
      // remove without an answer does nothing
      const noTerminal = await runSandbox(["remove"], io);
      assert.equal(noTerminal, 2);
      assert.match(err.join("\n"), /--yes/);
      assert.ok(existsSync(fake.root));
      // an explicit no does nothing either
      const asked: string[] = [];
      const refused = await runSandbox(["remove"], { ...io, ask: async (q) => { asked.push(q); return false; } });
      assert.equal(refused, 1);
      assert.match(asked[0] ?? "", /Remove agent-fab's gateway and Colima profile/);
      assert.ok(existsSync(fake.root));
      // a yes removes both
      const accepted = await runSandbox(["remove"], { ...io, ask: async () => true });
      assert.equal(accepted, 0, err.join("\n"));
      assert.equal(existsSync(fake.root), false, "state root left behind");
      assert.equal(existsSync(join(fake.home, ".colima", "agent-fab")), false, "profile left behind");
      const deleteCall = fake.calls().find((call) => call.program === "colima" && call.args[0] === "delete");
      assert.deepEqual(deleteCall?.args, ["delete", "--profile", "agent-fab", "--data", "--force"]);
      for (const call of fake.calls()) {
        if (call.program === "colima" && ["start", "stop", "delete"].includes(call.args[0] ?? "")) {
          assert.equal(call.args[call.args.indexOf("--profile") + 1], "agent-fab");
        }
      }
      assert.deepEqual(fake.personSnapshot(), personBefore);
      // remove with --yes without asking
      await setupBox();
      const quiet: string[] = [];
      assert.equal(await runSandbox(["remove", "--yes"], { out: (t) => quiet.push(t), err: (t) => err.push(t) }), 0);
      assert.equal(existsSync(fake.root), false);
      assert.deepEqual(fake.personSnapshot(), personBefore);
    });
  });
});
