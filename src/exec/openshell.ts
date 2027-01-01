// OpenShell on macOS: the box's Colima profile, agent-fab's own gateway, its certificates and
// the checks before a run. Every call of an OpenShell program goes through runOpenshell or
// spawnOpenshell, which always point XDG_CONFIG_HOME and XDG_STATE_HOME into agent-fab's own
// folder and name its gateway, so the person's ~/.config/openshell and gateway stay untouched.

import { type ChildProcess, execFile, spawn } from "node:child_process";
import { accessSync, constants, closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { LockError, acquireLock, lockPath, takeoverGuardPath } from "../board/lock.ts";
import type { CliIo } from "../cli.ts";
import { KILL_GRACE_MS, processGroupAlive, signalProcessGroup } from "./process-group.ts";

const PROFILE = "agent-fab";
const GATEWAY_NAME = "agent-fab";
const OPENSHELL_VERSION = "0.1.12";
/** One fixed name: a setup that was interrupted leaves at most this one, and the next setup deletes it */
const TEST_SANDBOX = "agentfab-setup-test";
export const INSTALL_COLIMA = "brew install colima";
export const INSTALL_DOCKER = "brew install docker";
export const INSTALL_OPENSHELL = `curl -LsSf https://raw.githubusercontent.com/ai-openshell/openshell/main/install.sh | OPENSHELL_VERSION=v${OPENSHELL_VERSION} sh`;

const OPENSHELL_FIX = `Install OpenShell ${OPENSHELL_VERSION} with OpenShell's installer (Homebrew's own formula has no Docker driver): ${INSTALL_OPENSHELL}`;
const SETUP_FIX = "run `agent-fab sandbox setup`";

/** Longer than the steps of a first setup may take together; the lock of a crashed process is taken over at once */
const LOCK_WAIT_MS = 30 * 60_000;

/** Docker's service is started again after a crash, which took up to 12 s */
const DOCKER_WAIT_MS = 60_000;

/** A busy Mac can make one `openshell status` fail; a gateway that others use is not restarted for that */
const BUSY_GATEWAY_MS = 15_000;

/** A busy gateway can drop a new connection; a stopped one refuses each at once, so asking it again takes half a second */
const CONNECT_TRIES = 3;
const CONNECT_PAUSE_MS = 250;

export interface BoxPaths {
  /** Also XDG_STATE_HOME of the OpenShell programs */
  root: string;
  configHome: string;
  gatewayConfig: string;
  logFile: string;
  tlsDir: string;
  metadataDir: string;
  metadataFile: string;
  activeGatewayFile: string;
}

function homeOf(env: NodeJS.ProcessEnv): string {
  return env.HOME?.trim() || homedir();
}

export function boxPaths(env: NodeJS.ProcessEnv = process.env): BoxPaths {
  const root = join(env.XDG_STATE_HOME?.trim() || join(homeOf(env), ".local", "state"), "agent-fab", "openshell");
  const configHome = join(root, "config");
  const metadataDir = join(configHome, "openshell", "gateways", GATEWAY_NAME);
  return {
    root,
    configHome,
    gatewayConfig: join(root, "gateway.toml"),
    logFile: join(root, "gateway.log"),
    tlsDir: join(root, "openshell", "tls"),
    metadataDir,
    metadataFile: join(metadataDir, "metadata.json"),
    activeGatewayFile: join(configHome, "openshell", "active_gateway"),
  };
}

function gatewayEndpoint(port: number): string {
  return `https://localhost:${port}`;
}

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
  missing: boolean;
}

interface RunOptions {
  env?: NodeJS.ProcessEnv;
  /** Ends the program when it is aborted */
  signal?: AbortSignal | undefined;
}

export function run(program: string, args: readonly string[], timeoutMs: number, { env = process.env, signal }: RunOptions = {}): Promise<RunResult> {
  return new Promise((resolve) => {
    execFile(program, args, { env, signal, encoding: "utf8", maxBuffer: 1 << 26, timeout: timeoutMs }, (err, stdout, stderr) => {
      resolve({
        code: !err ? 0 : typeof err.code === "number" ? err.code : 1,
        stdout,
        stderr: stderr || (err?.message ?? ""),
        missing: err?.code === "ENOENT",
      });
    });
  });
}

function openshellEnv(paths: BoxPaths, port: number): NodeJS.ProcessEnv {
  // OPENSHELL_* wins over gateway.toml: the person's own would point agent-fab's gateway at their database or port
  const inherited = Object.entries(process.env).filter(([name]) => !name.startsWith("OPENSHELL_") && name !== "DOCKER_HOST");
  return {
    ...Object.fromEntries(inherited),
    XDG_CONFIG_HOME: paths.configHome,
    XDG_STATE_HOME: paths.root,
    OPENSHELL_LOCAL_TLS_DIR: paths.tlsDir,
    OPENSHELL_GATEWAY: GATEWAY_NAME,
    OPENSHELL_GATEWAY_ENDPOINT: gatewayEndpoint(port),
    NO_COLOR: "1",
  };
}

/**
 * Every call of an openshell program goes through here and gets agent-fab's own XDG dirs and gateway
 * address. `env`: further variables, for a key that must not stand on the command line. A call that
 * got no connection did nothing yet, so it is made again, whatever the command
 */
export async function runOpenshell(program: string, args: readonly string[], paths: BoxPaths, port: number, timeoutMs: number, { env, signal }: RunOptions = {}): Promise<RunResult> {
  for (let tries = 1; ; tries++) {
    const result = await run(program, args, timeoutMs, { env: { ...openshellEnv(paths, port), ...env }, signal });
    // only the text tells it from another error
    if (result.code === 0 || tries === CONNECT_TRIES || signal?.aborted || !/connect error: transport error/.test(result.stderr)) return result;
    await delay(CONNECT_PAUSE_MS);
  }
}

/** Calls docker with the Docker at this socket, never the one of the person's context */
export function runDocker(socket: string, args: readonly string[], timeoutMs = 60_000): Promise<RunResult> {
  return run("docker", ["--host", `unix://${socket}`, ...args], timeoutMs);
}

/** Starts an openshell command that goes on, with the same env, for a conversation with what it runs in a box */
export function startOpenshell(args: readonly string[], paths: BoxPaths, port: number): ChildProcess {
  // a process group of its own: Ctrl-C in the daemon's terminal must not end it before its box is closed
  return spawn("openshell", args, { env: openshellEnv(paths, port), stdio: "pipe", detached: true });
}

/** Starts an OpenShell program that outlives agent-fab, with the same env; returns its PID */
async function spawnOpenshell(program: string, args: readonly string[], paths: BoxPaths, port: number): Promise<number> {
  // the log of the gateway before is kept: it may say why that one ended
  if (existsSync(paths.logFile)) renameSync(paths.logFile, `${paths.logFile}.1`);
  const log = openSync(paths.logFile, "w", 0o600);
  try {
    const child = spawn(program, args, { env: openshellEnv(paths, port), detached: true, stdio: ["ignore", log, log] });
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    child.unref();
    return child.pid!;
  } finally {
    closeSync(log);
  }
}

/** Runs check every everyMs until it is true; false when the time is up */
export async function pollUntil(check: () => boolean | Promise<boolean>, timeoutMs: number, everyMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return true;
    if (Date.now() >= deadline) return false;
    await delay(everyMs);
  }
}

function tail(text: string): string {
  return text.trim().slice(-600);
}

export function failure(what: string, result: Pick<RunResult, "stdout" | "stderr">): string {
  const detail = tail(result.stderr || result.stdout);
  return detail ? `${what}: ${detail}` : what;
}

export function parseObject(text: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(text) as unknown;
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** The port in gateway.toml; undefined when the gateway is not set up */
export function readGatewayPort(paths: BoxPaths): number | undefined {
  try {
    const port = readFileSync(paths.gatewayConfig, "utf8").match(/grpc_endpoint\s*=\s*"https:\/\/host\.docker\.internal:(\d+)"/)?.[1];
    return port ? Number(port) : undefined;
  } catch {
    return undefined;
  }
}

function isProgram(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function findOnPath(program: string): string | undefined {
  const dirs = (process.env.PATH ?? "").split(":").filter(Boolean);
  return dirs.map((dir) => join(dir, program)).find(isProgram);
}

/** The driver is usually not in PATH but in a libexec folder beside the gateway, or beside what a link to it points to */
function findDriver(): string | undefined {
  const driver = "openshell-driver-docker";
  const gateway = findOnPath("openshell-gateway");
  const gatewayDirs = gateway ? [dirname(gateway), dirname(realpathSync(gateway))] : [];
  const candidates = gatewayDirs.flatMap((dir) => [
    join(dir, driver),
    join(dir, "..", "libexec", driver),
    join(dir, "..", "libexec", "openshell", driver),
    join(dir, "..", "..", "libexec", "openshell", driver),
  ]);
  return findOnPath(driver) ?? [...candidates, join(homeOf(process.env), ".local", "libexec", "openshell", driver)].find(isProgram);
}

export interface BoxCheck {
  id: string;
  label: string;
  ok: boolean;
  /** What is wrong (undefined when ok) */
  problem?: string;
  /** What to do about it */
  fix?: string;
}

const passed = (id: string, label: string): BoxCheck => ({ id, label, ok: true });
const failed = (id: string, label: string, problem: string, fix: string): BoxCheck => ({ id, label, ok: false, problem, fix });

function describeFailed(check: BoxCheck): string {
  return `${check.label}: ${check.problem} — ${check.fix}`;
}

export function formatCheck(check: BoxCheck): string {
  return check.ok ? `✓ ${check.label}` : `✗ ${describeFailed(check)}`;
}

/** `result` is what the program answered when asked for its version; undefined when it was not found */
function programCheck(program: string, result: RunResult | undefined, fix: string, version?: string): BoxCheck {
  const label = version ? `${program} ${version}` : program;
  if (!result || result.missing) return failed(program, label, `${program} is not installed`, fix);
  if (result.code !== 0) return failed(program, label, failure(`${program} does not run`, result), fix);
  const found = result.stdout.match(/\b\d+\.\d+\.\d+\b/)?.[0];
  if (version && found !== version) {
    return failed(program, label, `${program} is ${found ?? "of an unknown version"}, but agent-fab needs ${version}`, fix);
  }
  return passed(program, label);
}

async function checkPrograms(paths: BoxPaths, port = 0): Promise<BoxCheck[]> {
  const openshell = async (program: string, path: string | undefined = program) =>
    programCheck(program, path ? await runOpenshell(path, ["--version"], paths, port, 15_000) : undefined, OPENSHELL_FIX, OPENSHELL_VERSION);
  const driver = findDriver();
  return Promise.all([
    // not `colima version`: that also asks the person's default profile
    run("colima", ["--version"], 15_000).then((result) => programCheck("colima", result, `install it: ${INSTALL_COLIMA}`)),
    run("docker", ["--version"], 15_000).then((result) => programCheck("docker", result, `install it: ${INSTALL_DOCKER}`)),
    openshell("openshell"),
    openshell("openshell-gateway"),
    driver
      ? openshell("openshell-driver-docker", driver)
      : programCheck("openshell-driver-docker", undefined, OPENSHELL_FIX, OPENSHELL_VERSION),
  ]);
}

/** Throws what is missing or has a wrong version; otherwise the names of the programs */
async function requirePrograms(paths: BoxPaths): Promise<string> {
  const checks = await checkPrograms(paths);
  const bad = checks.filter((check) => !check.ok);
  if (bad.length > 0) throw new Error(bad.map(formatCheck).join("\n"));
  return checks.map((check) => check.label).join(", ");
}

type Profile = { state: "missing" | "stopped" } | { state: "running"; socket: string } | { state: "unknown"; problem: string };

async function profileInfo(): Promise<Profile> {
  const status = await run("colima", ["status", "--profile", PROFILE, "--json"], 20_000);
  if (status.code === 0) {
    const socket = parseObject(status.stdout)?.docker_socket;
    if (typeof socket !== "string" || !socket) return { state: "unknown", problem: "colima status names no Docker socket" };
    return { state: "running", socket: socket.replace(/^unix:\/\//, "") };
  }
  // status fails in the same way for a stopped profile and for one that does not exist
  const list = await run("colima", ["list", "--json"], 20_000);
  if (list.code !== 0) return { state: "unknown", problem: failure("colima list failed", list) };
  const exists = list.stdout.split("\n").some((line) => parseObject(line)?.name === PROFILE);
  return { state: exists ? "stopped" : "missing" };
}

/** The Docker socket of agent-fab's Colima profile, or why it cannot be used */
export async function boxDockerSocket(): Promise<string> {
  const profile = await profileInfo();
  if (profile.state === "running") return profile.socket;
  if (profile.state === "unknown") throw new Error(`Cannot check the Colima profile ${PROFILE}: ${profile.problem}`);
  throw new Error(`The Colima profile ${PROFILE} ${profile.state === "missing" ? "does not exist" : "is stopped"}: ${SETUP_FIX}.`);
}

const MOUNTS_LABEL = "Nothing of the Mac is mounted";

async function checkMounts(): Promise<BoxCheck> {
  // read whole and searched here: `colima ssh` ends with 1 both when grep finds nothing and when it cannot connect
  const result = await run("colima", ["ssh", "--profile", PROFILE, "--", "cat", "/proc/mounts"], 30_000);
  if (result.code !== 0) {
    return failed("mounts", MOUNTS_LABEL, failure("could not check the profile's mounts", result), "run `agent-fab sandbox status` again");
  }
  const mounts = result.stdout.split("\n").filter((line) => / (virtiofs|9p|fuse\.sshfs) /.test(line));
  if (mounts.length === 0) return passed("mounts", MOUNTS_LABEL);
  return failed(
    "mounts",
    MOUNTS_LABEL,
    `folders of the Mac are mounted in the profile: ${mounts.join("; ")}`,
    `remove them: \`colima delete --profile ${PROFILE} --data\`, then \`agent-fab sandbox setup\``,
  );
}

/** Its exit code: with a format, docker prints that also when no server answers */
const dockerAnswers = async (socket: string) => (await runDocker(socket, ["info"], 15_000)).code === 0;

async function checkDocker(socket: string): Promise<BoxCheck> {
  if (await dockerAnswers(socket)) return passed("docker-answers", "Docker answers");
  return failed("docker-answers", "Docker answers", `Docker in the ${PROFILE} profile does not answer at ${socket}`, `check \`colima status --profile ${PROFILE}\``);
}

async function gatewayAnswers(paths: BoxPaths, port: number): Promise<boolean> {
  const result = await runOpenshell("openshell", ["status", "-o", "json"], paths, port, 10_000);
  // it also ends with 0 when it knows no gateway
  return result.code === 0 && ["connected", "healthy"].includes(String(parseObject(result.stdout)?.status));
}

async function checkGateway(paths: BoxPaths, port: number | undefined): Promise<BoxCheck> {
  if (port === undefined) return failed("gateway", "Gateway", "is not set up", SETUP_FIX);
  if (await gatewayAnswers(paths, port)) return passed("gateway", `Gateway answers at ${gatewayEndpoint(port)}`);
  const pids = await gatewayPids(paths);
  if (pids.length === 0) return failed("gateway", "Gateway", "is stopped", SETUP_FIX);
  return failed(
    "gateway",
    "Gateway",
    `does not answer at ${gatewayEndpoint(port)} (PID ${pids.join(", ")} is running)`,
    "run `agent-fab sandbox stop`, then `agent-fab sandbox setup`",
  );
}

function writeFileIfChanged(path: string, content: string | Buffer, mode: number): boolean {
  try {
    if (readFileSync(path).equals(Buffer.from(content))) return false;
  } catch {
    // missing or unreadable: write it
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, { mode });
  return true;
}

function gatewayToml(port: number, socket: string, driverDir: string): string {
  return `[openshell]
version = 2

[openshell.gateway]
compute_driver = "docker"
bind_address = "127.0.0.1:${port}"
driver_dir = ${JSON.stringify(driverDir)}

[openshell.drivers.docker]
socket_path = ${JSON.stringify(socket)}
grpc_endpoint = "https://host.docker.internal:${port}"
`;
}

const CERT_FILES = ["ca.crt", "server/tls.crt", "server/tls.key", "client/tls.crt", "client/tls.key", "jwt/signing.pem", "jwt/public.pem", "jwt/kid"];

function certsComplete(tlsDir: string): boolean {
  return CERT_FILES.every((file) => existsSync(join(tlsDir, file)));
}

/** Makes the gateway known to the openshell command in agent-fab's own config; false when it was already */
function writeCliRegistration(paths: BoxPaths, port: number): boolean {
  const metadata = { name: GATEWAY_NAME, gateway_endpoint: gatewayEndpoint(port), is_remote: false, gateway_port: 0, auth_mode: "mtls" };
  const copyCert = (from: string, mode: number) =>
    writeFileIfChanged(join(paths.metadataDir, "mtls", basename(from)), readFileSync(join(paths.tlsDir, from)), mode);
  return [
    copyCert("ca.crt", 0o644),
    copyCert("client/tls.crt", 0o644),
    copyCert("client/tls.key", 0o600),
    writeFileIfChanged(paths.metadataFile, `${JSON.stringify(metadata, null, 2)}\n`, 0o600),
    writeFileIfChanged(paths.activeGatewayFile, `${GATEWAY_NAME}\n`, 0o600),
  ].includes(true);
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
}

type Log = (line: string) => void;

/** Runs fn while this process holds the lock in dir; other calls wait, in this process and in others */
export async function withLock<T>(
  dir: string,
  messages: { waiting: string; busy: (pid: number) => string },
  log: Log,
  fn: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const deadline = Date.now() + LOCK_WAIT_MS;
  let lock: ReturnType<typeof acquireLock> | undefined;
  let waiting = false;
  while (!lock) {
    try {
      lock = acquireLock(dir);
    } catch (err) {
      if (!(err instanceof LockError)) throw err;
      if (Date.now() > deadline) throw new Error(messages.busy(err.holder.pid));
      if (!waiting) log(messages.waiting);
      waiting = true;
      await delay(100, undefined, { signal });
    }
  }
  try {
    return await fn();
  } finally {
    lock.release();
  }
}

function withBoxLock<T>(paths: BoxPaths, log: Log, fn: () => Promise<T>): Promise<T> {
  const messages = {
    waiting: "… Waiting for another agent-fab that is working on the box",
    busy: (pid: number) => `Another agent-fab (PID ${pid}) is still setting up, starting or stopping the box. Try again later.`,
  };
  return withLock(paths.root, messages, log, fn);
}

/** Finds the gateway by its config file: a recorded PID may belong to another process after a restart of the Mac */
async function gatewayPids(paths: BoxPaths): Promise<number[]> {
  const config = paths.gatewayConfig.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const result = await run("pgrep", ["-f", `openshell-gateway --config ${config}$`], 5_000);
  if (result.code !== 0 && (result.code !== 1 || result.missing)) throw new Error(failure("Could not look for the gateway's process", result));
  return result.stdout.split("\n").filter(Boolean).map(Number);
}

/** False when no gateway was running */
async function stopGateway(paths: BoxPaths): Promise<boolean> {
  const pids = await gatewayPids(paths);
  const gone = () => !pids.some(processGroupAlive);
  const signalAll = (signal: NodeJS.Signals) => pids.forEach((pid) => signalProcessGroup(pid, signal));
  signalAll("SIGTERM");
  if (!(await pollUntil(gone, KILL_GRACE_MS, 50))) {
    signalAll("SIGKILL");
    if (!(await pollUntil(gone, 2_000, 50))) throw new Error(`Could not stop the gateway (PID ${pids.join(", ")})`);
  }
  return pids.length > 0;
}

async function ensureGateway(paths: BoxPaths, port: number, log: Log): Promise<void> {
  const answers = () => gatewayAnswers(paths, port);
  if ((await answers()) || ((await gatewayPids(paths)).length > 0 && (await pollUntil(answers, BUSY_GATEWAY_MS, 500)))) {
    log("✓ Gateway already running; left alone");
    return;
  }
  log(`… Starting the gateway at ${gatewayEndpoint(port)}`);
  await stopGateway(paths);
  const pid = await spawnOpenshell("openshell-gateway", ["--config", paths.gatewayConfig], paths, port).catch((err: Error) => {
    throw new Error(`Could not start openshell-gateway: ${err.message}`);
  });
  let up = false;
  await pollUntil(async () => (up = await answers()) || !processGroupAlive(pid), 60_000, 100);
  if (!up) {
    const what = processGroupAlive(pid) ? `did not answer at ${gatewayEndpoint(port)}` : "ended right after its start";
    throw new Error(`The agent-fab gateway ${what} (${paths.logFile}): ${tail(readFileSync(paths.logFile, "utf8"))}`);
  }
  log(`✓ Gateway started (PID ${pid})`);
}

async function testSandbox(paths: BoxPaths, port: number): Promise<void> {
  const sandbox = (args: string[], timeoutMs: number) => runOpenshell("openshell", ["sandbox", ...args], paths, port, timeoutMs);
  const remove = () => sandbox(["delete", TEST_SANDBOX], 120_000);
  const tryIt = async () => {
    const created = await sandbox(["create", "--name", TEST_SANDBOX, "--detach", "--no-auto-providers", "--", "sleep", "infinity"], 300_000);
    if (created.code !== 0) throw new Error(failure("Could not create the test sandbox", created));
    let phase = "";
    await pollUntil(
      async () => {
        const found = await sandbox(["get", TEST_SANDBOX, "-o", "json"], 30_000);
        phase = String(parseObject(found.stdout)?.phase ?? "").toLowerCase();
        return phase === "ready" || phase === "error";
      },
      180_000,
      250,
    );
    if (phase !== "ready") throw new Error(`The test sandbox did not become ready (phase: ${phase || "unknown"})`);
    const echoed = await sandbox(["exec", "-n", TEST_SANDBOX, "--no-tty", "--no-login-shell", "--", "echo", "agent-fab-sandbox-ok"], 120_000);
    if (echoed.code !== 0 || !echoed.stdout.includes("agent-fab-sandbox-ok")) {
      throw new Error(failure("Could not run a command in the test sandbox", echoed));
    }
  };

  await remove(); // what an interrupted setup left; ends with 0 also when there is none
  try {
    await tryIt();
  } catch (err) {
    await remove(); // also after a failed create: the gateway may have made it all the same
    throw err;
  }
  const deleted = await remove();
  if (deleted.code !== 0) throw new Error(failure("Could not delete the test sandbox", deleted));
}

/** The commands on this computer: PID, parent and command line */
async function processes(): Promise<{ pid: number; parent: number; args: string }[]> {
  const listed = await run("ps", ["-axww", "-o", "pid=,ppid=,args="], 10_000);
  return listed.stdout.split("\n").flatMap((line) => {
    const [, pid, parent, args] = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line) ?? [];
    return args ? [{ pid: Number(pid), parent: Number(parent), args }] : [];
  });
}

/**
 * Ends the openshell commands for these boxes whose agent-fab died: the box is named in their command
 * line, and they have no parent any more. Those of a living agent-fab or of the person have one.
 */
export async function endLeftCommands(boxes: readonly string[]): Promise<void> {
  const names = (word: string) => boxes.some((box) => word === box || word.startsWith(`${box}-key`));
  for (const { pid, parent, args } of await processes()) {
    const [program, ...words] = args.split(/\s+/);
    if (parent === 1 && basename(program!) === "openshell" && words.some(names)) signalProcessGroup(pid, "SIGKILL");
  }
}

/**
 * When the VM of the profile was killed, the ssh connection Lima keeps open to it lives on, and the
 * next start waits for its answer for ever. The connection is named after its file in the profile's folder.
 */
async function endStaleConnection(paths: BoxPaths): Promise<void> {
  const socket = readFileSync(paths.gatewayConfig, "utf8").match(/socket_path\s*=\s*"([^"]+)"/)?.[1];
  if (!socket) return;
  const connection = `ssh: ${join(dirname(dirname(socket)), "_lima", `colima-${PROFILE}`, "ssh.sock")} [mux]`;
  for (const { pid, args } of await processes()) if (args.trim() === connection) signalProcessGroup(pid, "SIGKILL");
}

/** Starts the profile if it does not run and returns its Docker socket; only setup creates it */
async function ensureProfile(log: Log, create: boolean): Promise<string> {
  const before = await profileInfo();
  if (before.state === "unknown") throw new Error(`Cannot check the Colima profile ${PROFILE}: ${before.problem}`);
  if (before.state === "running") {
    log(`✓ Colima profile ${PROFILE} already running; left alone`);
    return before.socket;
  }
  const missing = before.state === "missing";
  if (missing && !create) throw new Error(`The Colima profile ${PROFILE} does not exist: ${SETUP_FIX}.`);
  log(`… ${missing ? "Creating" : "Starting"} Colima profile ${PROFILE}`);
  if (!missing && existsSync(boxPaths().gatewayConfig)) await endStaleConnection(boxPaths());
  const isolation = ["--mount", "none", "--port-forwarder", "none", "--cpu", "4", "--memory", "8"];
  const started = await run("colima", ["start", "--profile", PROFILE, "--activate=false", ...(missing ? isolation : [])], 900_000);
  if (started.code !== 0) throw new Error(failure(`Could not start the Colima profile ${PROFILE}`, started));
  const after = await profileInfo();
  if (after.state !== "running") throw new Error(`The Colima profile ${PROFILE} does not run after its start: ${after.state === "unknown" ? after.problem : after.state}`);
  log(`✓ Colima profile ${PROFILE} ${missing ? "created (4 CPUs, 8 GB of memory, no mounts, no port forwarder)" : "started"}`);
  return after.socket;
}

export interface BoxOptions {
  log?: Log;
}

/** Starts the Colima profile and agent-fab's gateway if they do not run and returns the Docker socket; called before a box is used */
export async function ensureBox({ log = () => {} }: BoxOptions = {}): Promise<string> {
  const paths = boxPaths();
  const configuredPort = () => {
    const port = readGatewayPort(paths);
    if (port === undefined) throw new Error(`The agent-fab box is not set up: ${SETUP_FIX}.`);
    return port;
  };
  const [profile, answers] = await Promise.all([profileInfo(), gatewayAnswers(paths, configuredPort())]);
  if (profile.state === "running" && answers && (await dockerAnswers(profile.socket))) return profile.socket;
  await requirePrograms(paths);
  return withBoxLock(paths, log, async () => {
    const port = configuredPort(); // a remove may have held the lock before
    const socket = await ensureProfile(log, false);
    if (!(await pollUntil(() => dockerAnswers(socket), DOCKER_WAIT_MS, 500))) throw new Error(describeFailed(await checkDocker(socket)));
    await ensureGateway(paths, port, log);
    return socket;
  });
}

/** What of the ground of all boxes does not answer now; undefined when all does. Starts nothing */
export async function missingGround(): Promise<string | undefined> {
  const paths = boxPaths();
  const port = readGatewayPort(paths);
  if (port === undefined) return "agent-fab's gateway is not set up";
  const [answers, profile] = await Promise.all([gatewayAnswers(paths, port), profileInfo()]);
  if (profile.state !== "running") return `the Colima profile ${PROFILE} does not run`;
  if (!(await dockerAnswers(profile.socket))) return `Docker in the Colima profile ${PROFILE} does not answer`;
  return answers ? undefined : "agent-fab's gateway does not answer";
}

/** Each check of the box with ✓ or ✗ and what to do */
export async function boxStatus(): Promise<BoxCheck[]> {
  const paths = boxPaths();
  const port = readGatewayPort(paths);
  const [programs, profile, gateway] = await Promise.all([checkPrograms(paths, port), profileInfo(), checkGateway(paths, port)]);

  const label = `Colima profile ${PROFILE}`;
  const inProfile =
    profile.state === "running"
      ? [passed("profile", `${label} is running`), ...(await Promise.all([checkDocker(profile.socket), checkMounts()]))]
      : [
          failed("profile", label, profile.state === "unknown" ? `cannot be checked: ${profile.problem}` : profile.state === "missing" ? "does not exist" : "is stopped", SETUP_FIX),
          failed("docker-answers", "Docker answers", "cannot be checked: the Colima profile does not run", SETUP_FIX),
          failed("mounts", MOUNTS_LABEL, "cannot be checked: the Colima profile does not run", SETUP_FIX),
        ];
  const config =
    port !== undefined
      ? passed("gateway-config", "Gateway configuration")
      : failed("gateway-config", "Gateway configuration", `is missing or has no port (${paths.gatewayConfig})`, SETUP_FIX);
  return [...programs, ...inProfile, config, gateway];
}

/** Why no run can start in a box, or undefined when Docker answers, the gateway answers and nothing is mounted */
export async function boxProblem(): Promise<string | undefined> {
  const first = (await boxStatus()).find((check) => !check.ok);
  return first && describeFailed(first);
}

export async function setupBox({ log = () => {} }: BoxOptions = {}): Promise<void> {
  const paths = boxPaths();
  log(`✓ Programs: ${await requirePrograms(paths)}`);

  await withBoxLock(paths, log, async () => {
    const socket = await ensureProfile(log, true);
    const existingPort = readGatewayPort(paths);
    const port = existingPort ?? (await freePort());
    if (existingPort === undefined) {
      writeFileSync(paths.gatewayConfig, gatewayToml(port, socket, dirname(findDriver()!)), { mode: 0o600 });
      log(`✓ Gateway configuration created at ${paths.gatewayConfig} (port ${port})`);
    } else {
      log(`✓ Gateway configuration already exists at ${paths.gatewayConfig}; left alone`);
    }

    const hadCerts = certsComplete(paths.tlsDir);
    if (hadCerts) {
      log("✓ Gateway certificates already exist; left alone");
    } else {
      const sans = ["--server-san", "host.docker.internal", "--server-san", "localhost"];
      const generated = await runOpenshell("openshell-gateway", ["generate-certs", "--output-dir", paths.tlsDir, ...sans], paths, port, 120_000);
      if (generated.code !== 0) throw new Error(failure("Could not generate the gateway's certificates", generated));
      if (!certsComplete(paths.tlsDir)) throw new Error(`openshell-gateway generate-certs did not write all certificates into ${paths.tlsDir}`);
      log(`✓ Gateway certificates generated in ${paths.tlsDir}`);
    }

    if (writeCliRegistration(paths, port)) log("✓ Gateway registration written into agent-fab's own config");
    else log("✓ Gateway registration already exists; left alone");

    // a gateway still running from before has the old port or certificates
    if (existingPort === undefined || !hadCerts) await stopGateway(paths);
    await ensureGateway(paths, port, log);
    log("… Creating, using and deleting one small test sandbox");
    await testSandbox(paths, port);
    log("✓ Test sandbox created, used and deleted");
  });
}

/** Taking the lock creates the folder; stop and remove leave no empty one behind */
function removeEmptyFolders(paths: BoxPaths): void {
  try {
    rmdirSync(paths.root);
    rmdirSync(dirname(paths.root));
  } catch {
    // not empty: the box is set up, or another agent-fab has the lock
  }
}

async function stopGatewayAndSay(paths: BoxPaths, log: Log): Promise<void> {
  log((await stopGateway(paths)) ? "✓ Gateway stopped" : "✓ Gateway is not running; left alone");
}

export async function stopBox({ log = () => {} }: BoxOptions = {}): Promise<void> {
  const paths = boxPaths();
  await withBoxLock(paths, log, async () => {
    await stopGatewayAndSay(paths, log);
    const profile = await profileInfo();
    if (profile.state === "missing" || profile.state === "stopped") {
      log(`✓ Colima profile ${PROFILE} is not running; left alone`);
      return;
    }
    log(`… Stopping Colima profile ${PROFILE}`);
    const stopped = await run("colima", ["stop", "--profile", PROFILE], 300_000);
    if (stopped.code !== 0) throw new Error(failure(`Could not stop the Colima profile ${PROFILE}`, stopped));
    log(`✓ Colima profile ${PROFILE} stopped`);
  }).finally(() => removeEmptyFolders(paths));
}

export async function removeBox({ log = () => {} }: BoxOptions = {}): Promise<void> {
  const paths = boxPaths();
  await withBoxLock(paths, log, async () => {
    await stopGatewayAndSay(paths, log);
    if ((await profileInfo()).state === "missing") {
      log(`✓ Colima profile ${PROFILE} does not exist; left alone`);
    } else {
      log(`… Deleting Colima profile ${PROFILE} with all its data`);
      const deleted = await run("colima", ["delete", "--profile", PROFILE, "--data", "--force"], 600_000);
      if (deleted.code !== 0) throw new Error(failure(`Could not delete the Colima profile ${PROFILE}`, deleted));
      log(`✓ Colima profile ${PROFILE} and its data deleted`);
    }
    const lock = lockPath(paths.root);
    const locks = [lock, takeoverGuardPath(lock)];
    const files = readdirSync(paths.root).map((name) => join(paths.root, name)).filter((path) => !locks.includes(path));
    for (const file of files) rmSync(file, { recursive: true, force: true });
    if (files.length > 0) log(`✓ Deleted ${paths.root} with the gateway's config, state and certificates`);
    else log(`✓ ${paths.root} does not exist; left alone`);
  }).finally(() => removeEmptyFolders(paths));
}

const SANDBOX_COMMANDS = ["setup", "status", "stop", "remove"] as const;
type SandboxCommandName = (typeof SANDBOX_COMMANDS)[number];

function parseSandboxArgs(args: readonly string[]): { command: SandboxCommandName; yes: boolean } {
  let yes = false;
  const words: string[] = [];
  for (const arg of args) {
    if (arg === "--yes" || arg === "-y") yes = true;
    else if (arg.startsWith("-")) throw new Error(`Unknown option for sandbox: ${arg}`);
    else words.push(arg);
  }
  if (words.length !== 1 || !(SANDBOX_COMMANDS as readonly string[]).includes(words[0]!)) {
    throw new Error("agent-fab sandbox takes one command: setup, status, stop or remove");
  }
  return { command: words[0] as SandboxCommandName, yes };
}

/** agent-fab sandbox setup|status|stop|remove; returns the exit code */
export async function runSandbox(args: readonly string[], io: CliIo): Promise<number> {
  let parsed: { command: SandboxCommandName; yes: boolean };
  try {
    parsed = parseSandboxArgs(args);
  } catch (err) {
    io.err(`${(err as Error).message} (see agent-fab --help)`);
    return 2;
  }
  try {
    if (parsed.command === "setup") {
      await setupBox({ log: io.out });
      return 0;
    }
    if (parsed.command === "status") {
      const checks = await boxStatus();
      for (const check of checks) io.out(formatCheck(check));
      return checks.every((check) => check.ok) ? 0 : 1;
    }
    if (parsed.command === "stop") {
      await stopBox({ log: io.out });
      return 0;
    }
    const question = "Remove agent-fab's gateway and Colima profile, with all their data?";
    if (!parsed.yes) {
      if (!io.ask) {
        io.err(`${question} Nothing done: there is no terminal to ask in. --yes does it without asking.`);
        return 2;
      }
      const agreed = await io.ask(question);
      if (!agreed) {
        io.err("Nothing done.");
        return 1;
      }
    }
    await removeBox({ log: io.out });
    return 0;
  } catch (err) {
    io.err((err as Error).message);
    return 1;
  }
}
