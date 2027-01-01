// The sandbox provider `openshell`: each run has a box of its own, a container that OpenShell starts
// and watches. No folder of the host is in it: the repo goes in as a bundle and commits come out as a
// pack (box-git.ts), the agent's settings go in with variables in place of keys (box-settings.ts).
//
// Everything goes through the `openshell` command, with agent-fab's own gateway (openshell.ts). A
// process of the run is an `openshell sandbox exec`, which runs the command under the stop helper of
// the image (box-stop-helper.py). While nothing works in a box it is stopped, and keeps its files.
//
// When a process fails, the box is asked whether it is still the same: OpenShell reports the end of
// a process in the same way when the box, the gateway or Docker went away under it.

import type { ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { SetupError } from "../engine/types.ts";
import { shellQuote } from "../workflow/template.ts";
import { preparedPaths } from "./agent-sandbox.ts";
import { bringIn } from "./box-git.ts";
import { BOX_AGENT_COMMANDS, BOX_STOP_HELPER_PATH, detectHostAgents, ensureBoxImage } from "./box-image.ts";
import { type BoxKey, type BoxSettings, HOST_IN_BOX, hasClaudeKey, prepareBoxSettings } from "./box-settings.ts";
import { attachLineReader } from "./lines.ts";
import { boxDockerSocket, boxPaths, boxProblem, endLeftCommands, ensureBox, failure, missingGround, parseObject, pollUntil, readGatewayPort, run as runProgram, runDocker, runOpenshell, startOpenshell, withLock } from "./openshell.ts";
import { KILL_GRACE_MS, SANDBOX_PROCESS_MARKER, stopProcessGroup } from "./process-group.ts";
import { sandboxEnvironment } from "./sandbox-env.ts";
import { isLoopbackHost, splitHostAndPort } from "./sandbox-hosts.ts";
import type { BoxProvider, Sandbox, SandboxExit, SandboxLimits, SandboxProcess, SandboxRun, SandboxSpawnOptions } from "./sandbox.ts";
import { wrapChild } from "./wrap-child.ts";

const WORK = "/sandbox/work";
const HOME = "/sandbox/home";
/** The image's, as OpenShell's exec sets it too */
const PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
const CLI_TIMEOUT_MS = 60_000;
const READY_TIMEOUT_MS = 120_000;
/** How long the stop helper may take after the grace period, before the whole box is stopped */
const STOP_MARGIN_MS = 3_000;
/** Exit code of the stop helper when it was told to stop, and everything its command started is gone */
const STOPPED = 143;
/** A refused host can reach OpenShell's log a moment after the process that asked has ended */
const LATE_LOG_MS = 1_500;
/** How long a box may take to say that it is there; with the VM gone, openshell waits for nothing */
const PROBE_TIMEOUT_MS = 10_000;
/** How often what the run writes goes to the disk of the VM: without it, a VM that was killed lost the last seconds */
const SYNC_SECONDS = 3;
/** The annotation of a box that says whose it is */
const REPO_MARK = "agent-fab.repo";

const GB = 1024 ** 3;
const MB = 1024 ** 2;
/** What Docker's VM needs for itself, and the supervisor beside each box (third trial, "Before a run") */
const VM_MEMORY = GB;
const SUPERVISOR_MEMORY = 64 * MB;

const gb = (bytes: number) => `${Number((bytes / GB).toFixed(1))} GB`;
const boxName = (id: string) => `af-${id}`;
const say = (run: SandboxRun, text: string) => run.log?.(`Sandbox: ${text}`);

// ---------------------------------------------------------------- the openshell command

/** Calls openshell with agent-fab's gateway */
async function openshell(args: readonly string[], { timeoutMs = CLI_TIMEOUT_MS, ...options }: { timeoutMs?: number; env?: NodeJS.ProcessEnv; signal?: AbortSignal | undefined } = {}) {
  const paths = boxPaths();
  return runOpenshell("openshell", args, paths, readGatewayPort(paths) ?? 0, timeoutMs, options);
}

/** Starts an openshell command that goes on */
function openshellProcess(args: readonly string[]) {
  const paths = boxPaths();
  return startOpenshell(args, paths, readGatewayPort(paths) ?? 0);
}

let ensuring: Promise<string> | undefined;
/** Starts what the boxes need and returns their Docker socket; who asks at the same time shares the answer, as all runs do when the daemon starts */
const ensureBoxOnce = () => (ensuring ??= ensureBox().finally(() => (ensuring = undefined)));

/** The same, and throws `what` with openshell's words when it fails */
async function must(what: string, args: readonly string[], options?: Parameters<typeof openshell>[1]): Promise<string> {
  const result = await openshell(args, options);
  if (result.code !== 0) throw new Error(failure(what, result));
  return result.stdout;
}

/** The phase of a box in small letters; undefined when there is none */
async function phaseOf(name: string, timeoutMs?: number): Promise<string | undefined> {
  const result = await openshell(["sandbox", "get", name, "-o", "json"], timeoutMs === undefined ? {} : { timeoutMs });
  if (result.code === 0) return String(parseObject(result.stdout)?.phase ?? "unknown").toLowerCase();
  if (/sandbox not found/.test(result.stderr)) return undefined; // only the text tells it from another error
  throw new Error(failure(`Could not ask for the box ${name}`, result));
}

async function waitReady(name: string, signal?: AbortSignal): Promise<void> {
  let phase: string | undefined;
  const settled = async () => {
    signal?.throwIfAborted();
    phase = await phaseOf(name);
    return phase === "ready" || phase === "error" || phase === undefined;
  };
  await pollUntil(settled, READY_TIMEOUT_MS, 100);
  if (phase !== "ready") throw new Error(`The box ${name} did not become ready (phase: ${phase ?? "gone"})`);
}

const execArgs = (name: string, command: readonly string[], workdir?: string) => [
  ...["sandbox", "exec", "-n", name, "--no-tty", "--no-login-shell"],
  ...(workdir ? ["--workdir", workdir] : []),
  "--",
  ...command,
];

/** Runs a command of agent-fab's own in a box; `input` goes to its standard input */
async function inBox(name: string, command: readonly string[], input = "", timeoutMs = CLI_TIMEOUT_MS): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const child = openshellProcess(execArgs(name, command));
  const output = { stdout: "", stderr: "" };
  for (const stream of ["stdout", "stderr"] as const) child[stream]!.setEncoding("utf8").on("data", (text: string) => (output[stream] += text));
  child.stdin!.on("error", () => {}); // it ended before it read everything; its exit says why
  child.stdin!.end(input);
  const timer = setTimeout(() => void stopProcessGroup(child), timeoutMs);
  const { code, error } = await wrapChild(child).exit;
  clearTimeout(timer);
  if (error) throw error;
  return { code, ...output };
}

/** Prints which start of the box this is, and `works` when the stop helper whose file is $1 still does */
const PROBE = `cat /proc/sys/kernel/random/boot_id
sed 's/.*) //' /proc/1/stat | cut -d' ' -f20
if [ -f "$1" ] && kill -0 "$(cat "$1")" 2>/dev/null; then echo works; fi`;

/** What a box answers to PROBE; undefined when it does not answer */
async function probe(name: string, helperFile = ""): Promise<{ start: string; works: boolean } | undefined> {
  const result = await inBox(name, ["sh", "-c", PROBE, "sh", helperFile], "", PROBE_TIMEOUT_MS).catch(() => undefined);
  if (result?.code !== 0) return undefined;
  const [boot, start, works] = result.stdout.trim().split("\n");
  return { start: `${boot} ${start}`, works: works === "works" };
}

/** Where the stop helper of a process says its PID */
const helperFile = (marker: string) => `/tmp/fab-${marker}`;

/** Lets `use` work with a folder that is thrown away after it */
async function withTempDir<T>(use: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "agent-fab-openshell-"));
  try {
    return await use(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Calls openshell with a file that holds `value` */
const withJsonFile = <T>(value: unknown, use: (file: string) => Promise<T>): Promise<T> =>
  withTempDir((dir) => {
    writeFileSync(join(dir, "file.json"), JSON.stringify(value)); // JSON is YAML too
    return use(join(dir, "file.json"));
  });

// ---------------------------------------------------------------- network and keys

/** OpenShell's `*` stands for one part of a name, sandboxHosts means every subdomain */
const hostPattern = (host: string) => host.replace(/^\*\./, "**.");

/** Requests to a key's hosts are looked into, so that OpenShell can put the key in */
const INSPECTED = { protocol: "rest", access: "full", enforcement: "enforce" };

/** What the processes of a run may reach; the hosts of its keys come with their OpenShell providers */
export function boxPolicy(run: Pick<SandboxRun, "sandboxHosts" | "agentNetworks">, keys: readonly BoxKey[]): object {
  const keyHosts = keys.flatMap(({ hosts }) => hosts);
  const networks = Object.values(run.agentNetworks ?? {});
  // of this Mac, only the ports of model servers the person's settings name
  const local = networks.flatMap(({ localPorts }) => localPorts ?? []).map((port) => `${HOST_IN_BOX}:${port}`);
  const entries = new Set([...(run.sandboxHosts ?? []), ...networks.flatMap(({ hosts }) => hosts ?? []), ...local]);
  const portsOf = new Map<string, Set<number>>();
  for (const entry of entries) {
    const { host, port } = splitHostAndPort(entry.toLowerCase());
    if (isLoopbackHost(host)) continue; // the box itself
    const ports = portsOf.get(host) ?? new Set();
    // OpenShell wants ports: a host without one means the usual two
    for (const each of port ? [port] : [443, 80]) ports.add(each);
    portsOf.set(host, ports);
  }
  const endpoints = [...portsOf].flatMap(([host, ports]) =>
    [...ports].flatMap((port) => {
      // OpenShell refuses two rules for one address that differ
      if (keyHosts.some((key) => key.host === host && key.port === port)) return [];
      const coversKey = host.startsWith("*.") && keyHosts.some((key) => key.port === port && key.host.endsWith(host.slice(1)));
      // not looked into otherwise: OpenShell would refuse npm's packages with a scope (%2F in the path)
      return [{ host: hostPattern(host), ports: [port], ...(coversKey ? INSPECTED : { tls: "skip" }) }];
    }),
  );
  return {
    version: 1,
    filesystem_policy: {
      include_workdir: true,
      read_only: ["/usr", "/bin", "/lib", "/sbin", "/etc", "/opt", "/proc", "/var", "/dev/urandom", "/dev/zero"],
      read_write: ["/sandbox", "/tmp", "/dev/null"],
    },
    landlock: { compatibility: "best_effort" },
    network_policies: endpoints.length > 0 ? { hosts: { name: "hosts", endpoints, binaries: [{ path: "/**" }] } } : {},
  };
}

/** How a repo is named in the marks of its boxes and keys */
const markOf = (repo: string) => realpathSync(repo);
/** A profile has no annotations, so its description says whose key it is */
const keyMark = (repo: string) => `A key of a run of agent-fab in ${markOf(repo)}`;

const listProfiles = async () => JSON.parse(await must("Could not list the key profiles of the boxes", ["profile", "list", "-o", "json"])) as { id: string; description?: string }[];

/** The names of a box's OpenShell providers and profiles; a key has one of each, with the same name */
async function keysOf(name: string): Promise<{ providers: string[]; profiles: string[] }> {
  const all = ["-o", "json", "--page-size", "1000"];
  const [providers, profiles] = await Promise.all([
    must("Could not list the keys of the boxes", ["provider", "list", ...all]).then((text) => (parseObject(text)?.providers ?? []) as { name: string }[]),
    listProfiles(),
  ]);
  const mine = (key: string) => key.startsWith(`${name}-key`);
  return { providers: providers.map((provider) => provider.name).filter(mine), profiles: profiles.map(({ id }) => id).filter(mine) };
}

/** Deletes the keys of a box; one that has them must be stopped */
async function removeKeys(name: string, attached: boolean): Promise<void> {
  const { providers, profiles } = await keysOf(name);
  for (const key of attached ? providers : []) await must(`Could not take the key ${key} from the box`, ["sandbox", "provider", "detach", name, key]);
  if (providers.length > 0) await must("Could not delete the keys of the box", ["provider", "delete", ...providers]);
  if (profiles.length > 0) await must("Could not delete the key profiles of the box", ["profile", "delete", ...profiles]);
}

/** Makes an OpenShell provider for each key, bound to its hosts; returns their names */
async function addKeys(name: string, repo: string, keys: readonly BoxKey[]): Promise<string[]> {
  const names: string[] = [];
  for (const [index, key] of keys.entries()) {
    const id = `${name}-key${index + 1}`;
    const profile = {
      id,
      display_name: id,
      description: keyMark(repo),
      category: "other",
      credentials: [{ name: "key", env_vars: [key.envName], required: true, auth_style: key.bearer ? "bearer" : "header", header_name: key.header }],
      endpoints: key.hosts.map(({ host, port, plain }) => ({ host: hostPattern(host), port, ...INSPECTED, ...(plain ? { allow_plaintext_credentials: true } : {}) })),
      binaries: ["/**"],
    };
    await withJsonFile(profile, (file) => must("Could not make the profile of a key", ["profile", "import", "-f", file]));
    // the key goes over the environment: the process list shows command lines
    await must("Could not give OpenShell a key", ["provider", "create", "--name", id, "--type", id, "--credential", key.envName], { env: { [key.envName]: key.value } });
    names.push(id);
  }
  return names;
}

// ---------------------------------------------------------------- room and life of a box

/** The containers of open boxes, for `docker ps` */
const BOX_CONTAINER = ["--filter", "label=openshell.ai/isolation-role=sandbox"];

/** What the box's Docker has, and the memory limits of the boxes that are open */
export interface Room {
  memory: number;
  cpus: number;
  open: readonly number[];
}

/** Why a run with these limits does not fit in there, with the numbers; undefined when it does */
export function noRoom(limits: SandboxLimits, room: Room): string | undefined {
  const { memory, cpus, open } = room;
  const more = "give the Colima profile agent-fab more (docs/sandbox.md)";
  if (limits.cpus > cpus) return `A run may use ${limits.cpus} CPUs, but the box's Docker has only ${cpus}: lower sandboxCpus in .board/config.json, or ${more}`;
  const taken = open.reduce((sum, limit) => sum + limit + SUPERVISOR_MEMORY, 0);
  const free = Math.max(0, memory - VM_MEMORY - taken);
  const needed = limits.memory + SUPERVISOR_MEMORY;
  if (needed <= free) return undefined;
  return (
    `The box's Docker has no room for this run: it needs ${gb(needed)} of memory, and ${gb(free)} of ${gb(memory)} are free ` +
    `(${gb(VM_MEMORY)} for the VM itself, ${gb(taken)} for ${open.length} open ${open.length === 1 ? "box" : "boxes"}). ` +
    `Wait until a run has ended, lower sandboxMemory in .board/config.json, or ${more}`
  );
}

/** Asks the box's Docker; the box `name` itself does not count */
async function roomProblem(socket: string, limits: SandboxLimits, name?: string): Promise<string | undefined> {
  const [info, open] = await Promise.all([
    runDocker(socket, ["info", "--format", "{{.MemTotal}} {{.NCPU}}"]),
    runDocker(socket, ["ps", ...BOX_CONTAINER, "--format", '{{.ID}} {{.Label "openshell.ai/sandbox-name"}}']),
  ]);
  if (info.code !== 0 || open.code !== 0) throw new Error(failure("Could not ask the box's Docker for its memory", info.code !== 0 ? info : open));
  const others = open.stdout.split("\n").map((line) => line.trim().split(" ")).filter(([id, box]) => id && box !== name);
  // a box that ended since then is only missing in the output
  const inspected = others.length > 0 ? await runDocker(socket, ["inspect", "--format", "{{.HostConfig.Memory}}", ...others.map(([id]) => id!)]) : undefined;
  const [memory = 0, cpus = 0] = info.stdout.trim().split(" ").map(Number);
  return noRoom(limits, { memory, cpus, open: inspected?.stdout.split("\n").filter(Boolean).map(Number) ?? [] });
}

/** Looks for room and starts a box in it, one after the other: of runs that start together each counts */
function inRoom(socket: string, run: SandboxRun, start: () => Promise<void>): Promise<void> {
  const messages = { waiting: "… Waiting for another box that is being started", busy: (pid: number) => `Another agent-fab (PID ${pid}) is still starting a box. Try again later.` };
  const checked = async () => {
    // git alone needs little, and a diff should not wait for a run to end
    const problem = run.gitOnly ? undefined : await roomProblem(socket, run.limits, boxName(run.id));
    if (problem) throw new SetupError(problem);
    await start();
  };
  return withLock(join(boxPaths().root, "boxes"), messages, run.log ?? (() => {}), checked, run.signal);
}

const stopBox = (name: string) => must(`Could not stop the box ${name}`, ["sandbox", "stop", name]);
const startBox = (name: string) => must(`Could not start the box ${name}`, ["sandbox", "start", name]);

async function createBox(run: SandboxRun, socket: string, settings: BoxSettings | undefined): Promise<void> {
  const name = boxName(run.id);
  const { memory, cpus } = run.limits;
  const keys = settings?.keys ?? [];
  const create = async (image: string) => {
    // keys and profiles of a start that stopped here before are in the way of making them again
    await removeKeys(name, false);
    const providers = await addKeys(name, run.repo, keys);
    await withJsonFile(boxPolicy(run, keys), (policy) =>
      must("Could not create the box", [
        ...["sandbox", "create", "--name", name, "--from", image, "--policy", policy],
        ...["--annotation", `${REPO_MARK}=${markOf(run.repo)}`],
        ...["--memory", `${Math.ceil(memory / MB)}Mi`, "--cpu", String(cpus)],
        ...["--restart-policy", "always", "--no-auto-providers", "--detach"],
        ...providers.flatMap((provider) => ["--provider", provider]),
        ...["--", "sleep", "infinity"],
      ], { timeoutMs: READY_TIMEOUT_MS }).then(() => {}),
    );
  };
  await ensureBoxImage({
    repo: run.repo,
    dockerSocket: socket,
    ...(run.agents ? { required: run.agents } : {}),
    ...(run.log ? { log: run.log } : {}),
    ...(run.signal ? { signal: run.signal } : {}),
    use: (image) => inRoom(socket, run, () => create(image)),
  });
}

/** Starts a box that is there, with today's keys and hosts: the person may have added a host that was refused */
async function reopenBox(run: SandboxRun, socket: string, phase: string, settings: BoxSettings | undefined): Promise<void> {
  const name = boxName(run.id);
  await endLeftCommands([name]);
  // one that a daemon left working, or in the phase `error` after the gateway or Docker died: the
  // supervisor from before holds it until it is stopped
  if (phase !== "stopped") await stopBox(name);
  if (settings) {
    await removeKeys(name, true);
    await withJsonFile(boxPolicy(run, settings.keys), (policy) => must("Could not set the network rules of the box", ["policy", "set", "--policy", policy, name]));
    for (const key of await addKeys(name, run.repo, settings.keys)) await must("Could not give the box a key", ["sandbox", "provider", "attach", name, key]);
  }
  await inRoom(socket, run, async () => void (await startBox(name)));
}

async function removeBoxOf(id: string): Promise<void> {
  const name = boxName(id);
  await must(`Could not delete the box ${name}`, ["sandbox", "delete", name]); // ends with 0 also when there is none
  if (!(await pollUntil(async () => (await phaseOf(name)) === undefined, CLI_TIMEOUT_MS, 100))) throw new Error(`The box ${name} is still being deleted`);
  await removeKeys(name, false);
}

/** Sends a file of the host into a box, under a name of its own in /tmp; `exec` takes at most 4 MiB of input */
async function upload(name: string, file: string, what: string, signal?: AbortSignal): Promise<string> {
  const inside = `/tmp/agent-fab-${randomBytes(8).toString("hex")}`;
  await must(`Could not send ${what} into the box`, ["sandbox", "upload", "--no-git-ignore", name, file, inside], { timeoutMs: 30 * 60_000, signal });
  return inside;
}

/** Makes the run's folders; $1 is the archive with the new settings, the rest the paths of the old ones */
const WRITE_SETTINGS = `set -e
umask 077
archive=$1; shift
mkdir -p ${WORK} ${HOME}
cd ${HOME}
if [ -n "$archive" ]; then
  rm -rf -- "$@"
  tar -xf "$archive" --no-same-owner
  rm -f "$archive"
fi`;

/** The agents' own files in the home, such as their sessions, stay */
async function writeSettings(name: string, settings: BoxSettings | undefined, signal?: AbortSignal): Promise<void> {
  const send = (home: string) =>
    withTempDir(async (dir) => {
      const file = join(dir, "settings.tar");
      // without what only macOS knows of a file
      const packed = await runProgram("tar", ["-cf", file, "--no-xattrs", "-C", home, "."], CLI_TIMEOUT_MS, { env: { ...process.env, COPYFILE_DISABLE: "1" } });
      if (packed.code !== 0) throw new Error(failure("Could not pack the settings for the box", packed));
      return upload(name, file, "the settings", signal);
    });
  const old = settings ? preparedPaths(settings.home) : [];
  const written = await inBox(name, ["sh", "-c", WRITE_SETTINGS, "sh", settings ? await send(settings.home) : "", ...old]);
  if (written.code !== 0) throw new Error(failure("Could not write the settings into the box", written));
}

// ---------------------------------------------------------------- an open box

/** The time and the refused host of a line in OpenShell's log; undefined for a line without a time */
export function readLogLine(line: string): { time: number; host?: string; port?: number } | undefined {
  const time = Number(/^\[(\d+\.\d+)\]/.exec(line)?.[1]);
  if (!time) return undefined;
  const refused = / NET:\w+ .*\bDENIED .*-> (\S+:\d+) \[/.exec(line)?.[1];
  return { time, ...(refused ? splitHostAndPort(refused) : {}) };
}

type Refused = NonNullable<SandboxSpawnOptions["onRefusedHost"]>;

/** Tells the processes of a box which hosts OpenShell refused; its log does not say which of them asked */
class RefusedHosts {
  private readonly listeners = new Set<Refused>();
  private readonly args: string[];
  /** Lines up to this time are from before this opening */
  private since: number | undefined;
  /** Lines read since then: the log is read more than once, and does not come in the order of its times */
  private readonly read = new Set<string>();
  private child: ReturnType<typeof startOpenshell> | undefined;

  constructor(name: string) {
    this.args = ["logs", name, "--source", "sandbox"];
  }

  async watch(): Promise<void> {
    await this.unwatch();
    this.since ??= Math.max(0, ...(await this.lines()).map((line) => readLogLine(line)?.time ?? 0));
    this.child = openshellProcess([...this.args, "--tail"]);
    this.child.on("error", () => {});
    this.child.stderr!.resume();
    attachLineReader(this.child.stdout!, (line) => this.tell(line));
  }

  /** Reads what the log has got since then, unless the box is `lost`, and ends */
  async close(lost: boolean): Promise<void> {
    if (!this.child) return; // opened only for git
    if (!lost) for (const line of await this.lines()) this.tell(line);
    await this.unwatch();
  }

  add(listener: Refused, ended: Promise<unknown>): void {
    this.listeners.add(listener);
    void ended.then(() => setTimeout(() => this.listeners.delete(listener), LATE_LOG_MS).unref());
  }

  private tell(line: string): void {
    const { time = 0, host, port } = readLogLine(line) ?? {};
    if (!host || time <= this.since! || this.read.has(line)) return;
    this.read.add(line);
    for (const listener of this.listeners) listener(host, port!);
  }

  private async lines(): Promise<string[]> {
    return (await openshell(this.args)).stdout.split("\n");
  }

  private async unwatch(): Promise<void> {
    if (this.child) await stopProcessGroup(this.child, 1_000);
    this.child = undefined;
  }
}

/** The most that OpenShell's exec takes on standard input, for as long as the process lives */
const INPUT_LIMIT = 4 * MB;

/** Passes on what is written, up to `limit` bytes; what would go beyond is not sent, and `exceeded` is called once */
export function limitedInput(to: Writable, limit: number, exceeded: () => void): Writable {
  let left = limit;
  return new Writable({
    write(chunk: Buffer, _encoding, done) {
      if (left >= 0 && (left -= chunk.length) < 0) exceeded();
      if (left < 0) done();
      else to.write(chunk, () => done());
    },
    final(done) {
      to.end(() => done());
    },
  });
}

/**
 * Signals the stop helper whose file is $1. It fails when the helper has just ended by itself: a
 * process that has ended still takes a signal for a moment, but its file is gone by then.
 */
export const SIGNAL_HELPER = '[ -f "$1" ] && kill -TERM "$(cat "$1")" && [ -f "$1" ]';

class OpenBox implements Sandbox {
  readonly cwd = WORK;
  readonly home = HOME;
  private readonly run: SandboxRun;
  private readonly socket: string;
  private readonly name: string;
  private readonly refused: RefusedHosts;
  private readonly live = new Set<SandboxProcess>();
  private kills = 0;
  /** The ID of the box's container, once it was needed */
  private container: string | undefined;
  private restarting: Promise<void> | undefined;
  private closing: Promise<void> | undefined;
  /** The box is not there any more, or not the one that was opened */
  private lost = false;
  /** Which start of the box this is; undefined until watch() */
  private start: string | undefined;
  /** The command that writes the box's files to the disk */
  private syncing: SandboxProcess | undefined;
  /** Host variables for every process; those OpenShell has a placeholder for are not among them */
  private readonly envNames: readonly string[];

  constructor(run: SandboxRun, socket: string, keys: readonly BoxKey[] = []) {
    this.run = run;
    this.envNames = (run.sandboxEnv ?? []).filter((name) => !keys.some(({ envName }) => envName === name));
    this.socket = socket;
    this.name = boxName(run.id);
    this.refused = new RefusedHosts(this.name);
  }

  async watch(): Promise<void> {
    // a busy Mac can make one call fail; without the answer a later start of the box could not be told from this one
    const answer = (await probe(this.name)) ?? (await probe(this.name));
    if (!answer) throw new Error(`The box ${this.name} does not answer`);
    this.start = answer.start;
    await this.refused.watch();
    if (!this.syncing) void this.keepSynced();
  }

  /** Writes what the run has done to the disk every few seconds, and notices also between two processes when the box is lost */
  private async keepSynced(): Promise<void> {
    while (!this.closing && !this.lost) {
      const child = openshellProcess(execArgs(this.name, ["sh", "-c", `while sleep ${SYNC_SECONDS}; do sync; done`]));
      child.stdin!.on("error", () => {}).end();
      child.stdout!.resume();
      child.stderr!.resume();
      this.syncing = wrapChild(child);
      await this.syncing.exit;
      await this.loseIfGone();
      if (this.closing || this.lost) break;
      await delay(SYNC_SECONDS * 1000, undefined, { ref: false }); // the run can end it, too
    }
  }

  /** Looks whether the box is still the one the run works in, after a process ended by itself; `marker` is that of the process */
  private async loseIfGone(marker?: string): Promise<void> {
    const { start } = this;
    const settled = () => this.lost || this.closing || this.restarting || this.start !== start;
    if (settled() || !this.run.onLost) return;
    const ask = () => probe(this.name, marker && helperFile(marker));
    let answer = await ask();
    let missing: string | undefined;
    if (!answer) {
      missing = await missingGround();
      if (!missing) answer = await ask(); // a busy Mac can make one call fail
    }
    if (settled()) return;
    if (!answer) this.lose(missing ?? "the box does not answer");
    else if (start && answer.start !== start) this.lose("the box was started again");
    else if (answer.works) this.lose("the connection to it broke off");
  }

  /** Nothing that worked in the box has a result any more */
  private lose(why: string): void {
    if (this.lost || this.closing) return;
    this.lost = true;
    this.run.onLost?.(why);
    for (const proc of this.live) void proc.stop();
  }

  spawn(command: string, args: string[], options: SandboxSpawnOptions = {}): SandboxProcess {
    if (this.closing) throw new Error("The sandbox was stopped");
    if (this.lost) throw new Error("The sandbox is lost");
    const marker = randomBytes(8).toString("hex");
    const graceMs = this.run.killGraceMs ?? KILL_GRACE_MS;
    // the host may name another command for an agent; in the image it has its own
    const program = (BOX_AGENT_COMMANDS as Record<string, string>)[options.agent ?? ""] ?? command;
    const helper = ["python3", "-I", BOX_STOP_HELPER_PATH, marker, String(graceMs / 1000)];
    // the helper reads the variables from standard input, so /dev/null can only come after it
    const noInput = options.stdin === "none" ? ["sh", "-c", 'exec "$@" </dev/null', "sh"] : [];
    const child = openshellProcess(execArgs(this.name, [...helper, ...noInput, program, ...args], WORK));
    child.stdin!.on("error", () => {}); // the process ended; its exit says so
    const variables = Buffer.from(JSON.stringify({
      ...sandboxEnvironment({ home: HOME, tmpdir: "/tmp", names: this.envNames, env: options.env ?? {} }),
      PATH,
      SHELL: "/bin/bash",
      [SANDBOX_PROCESS_MARKER]: marker,
    }));
    const first = Buffer.concat([Buffer.from(String(variables.length).padStart(8, "0")), variables]);
    child.stdin!.write(first);
    if (options.stdin === "none") child.stdin!.end();
    const stdin = limitedInput(child.stdin!, INPUT_LIMIT - first.length, () => {
      stderr.write(`\nSandbox: this session has got ${INPUT_LIMIT / MB} MiB of messages, the most OpenShell takes for one process, so it was ended. What it has done is kept: send the run back (R on the board) to go on in a new session\n`);
      void proc.stop();
    });

    const local = wrapChild(child);
    const stderr = new PassThrough();
    child.stderr!.pipe(stderr, { end: false });
    // git often says something with its exit code alone, and a connection that breaks off never does
    let complained = command !== "git";
    child.stderr!.once("data", () => (complained = true));
    let ended = false;
    let stopping: Promise<void> | undefined;
    const killsBefore = this.kills;
    const exit = local.exit.then(async (result): Promise<SandboxExit> => {
      ended = true;
      if (!result.error && result.code !== 0 && !stopping && complained) await this.loseIfGone(marker);
      // git is agent-fab's own, or small
      if (command !== "git" && !result.error && !this.closing && !this.restarting && !this.lost && (await this.ranOutOfMemory(killsBefore))) {
        const limit = gb(this.run.limits.memory);
        const text = `a process was ended because the run used more than its ${limit} of memory (sandboxMemory in .board/config.json)`;
        // the output of an agent that lived on until it was stopped is no longer read
        if (result.code === 0 || stopping) say(this.run, text);
        else stderr.write(`\nSandbox: ${text}\n`);
      }
      const read = stderr.readableFlowing ? once(stderr, "end") : undefined;
      stderr.end();
      await read;
      this.live.delete(proc);
      return stopping ? { code: null, signal: "SIGTERM" } : result;
    });
    if (options.onRefusedHost) this.refused.add(options.onRefusedHost, exit);
    const proc: SandboxProcess = {
      stdin: options.stdin === "none" ? null : stdin,
      stdout: child.stdout!,
      stderr,
      ...(local.started ? { started: local.started } : {}),
      // openshell tells the end of the process only when nothing holds its streams open any more
      exited: exit,
      exit,
      stop: () => {
        // in a box that is lost nothing can be told to stop; it is stopped before the run goes on
        if (!ended) stopping ??= (this.lost ? stopProcessGroup(child) : this.stopProcess(child, marker, graceMs, local.exit))
          .catch(async (err: Error) => {
            // nobody waits for ever for a box that does not answer; closing it tries again
            say(this.run, `could not stop the box: ${err.message}`);
            if (!this.closing) this.lose((await missingGround()) ?? "the box does not answer");
            return stopProcessGroup(child);
          })
          .then(() => (this.closing ? undefined : exit)).then(() => {});
        return stopping ?? exit.then(() => {});
      },
    };
    this.live.add(proc);
    return proc;
  }

  /**
   * Ends a process and everything it started, by a second exec: to end the local command is not
   * enough. The run could tamper with the helper or its file, so when not all is gone in time, or the
   * helper ended in another way, the whole box is stopped.
   */
  private async stopProcess(child: ChildProcess, marker: string, graceMs: number, exit: Promise<SandboxExit>): Promise<void> {
    const deadline = Date.now() + graceMs + STOP_MARGIN_MS;
    const wait = (ms: number) => Promise.race([exit, delay(Math.max(0, ms), undefined, { ref: false })]);
    let told = false;
    let result: SandboxExit | undefined;
    while (!result && !this.lost && Date.now() < deadline) {
      // the file is not there yet while the process starts, nor any more when it has just ended
      told ||= (await inBox(this.name, ["sh", "-c", SIGNAL_HELPER, "sh", helperFile(marker)], "", PROBE_TIMEOUT_MS).catch(() => undefined))?.code === 0;
      result = (await wait(told ? deadline - Date.now() : 50)) ?? undefined;
    }
    if (this.lost) return stopProcessGroup(child);
    if (this.closing || (result && (!told || result.code === STOPPED))) return;
    say(this.run, "something of a stopped process was still there after the grace period, so the whole box was stopped");
    await (this.restarting ??= this.restart().finally(() => (this.restarting = undefined)));
  }

  /** The files stay; everything that works in the box ends */
  private async restart(): Promise<void> {
    await stopBox(this.name);
    this.kills = 0;
    this.container = undefined;
    if (this.closing) return;
    await startBox(this.name);
    await waitReady(this.name);
    await this.watch();
  }

  private async ranOutOfMemory(before: number): Promise<boolean> {
    const kills = await this.memoryKills();
    this.kills = Math.max(this.kills, kills);
    return kills > before;
  }

  /** How often the kernel ended a process of the box for want of memory since it was started; 0 also when Docker does not say */
  private async memoryKills(): Promise<number> {
    this.container ||= (await runDocker(this.socket, ["ps", "-q", ...BOX_CONTAINER, "--filter", `label=openshell.ai/sandbox-name=${this.name}`])).stdout.trim();
    if (!this.container) return 0;
    const events = await runDocker(this.socket, ["exec", this.container, "cat", "/sys/fs/cgroup/memory.events"]);
    return Number(/^oom_kill (\d+)$/m.exec(events.stdout)?.[1] ?? 0);
  }

  stopAll(): Promise<void> {
    this.closing ??= (async () => {
      const processes = [...this.live];
      await Promise.all(processes.map((proc) => proc.stop()));
      await this.restarting?.catch(() => {});
      await Promise.all([this.refused.close(this.lost).catch(() => {}), this.syncing?.stop()]);
      // one that is lost may not answer; opening it again stops it, too
      if (this.lost) await openshell(["sandbox", "stop", this.name], { timeoutMs: PROBE_TIMEOUT_MS });
      else await stopBox(this.name);
      await Promise.all(processes.map((proc) => proc.exit));
    })();
    return this.closing;
  }
}

async function openBox(run: SandboxRun): Promise<Sandbox> {
  try {
    return await openNow(run);
  } catch (err) {
    const missing = run.onLost && !run.signal?.aborted ? await missingGround() : undefined;
    if (missing) {
      say(run, (err as Error).message);
      run.onLost!(missing);
    }
    throw err;
  }
}

async function openNow(run: SandboxRun): Promise<Sandbox> {
  const name = boxName(run.id);
  const socket = await ensureBoxOnce();
  const phase = await phaseOf(name);
  run.signal?.throwIfAborted();
  // git needs neither the agents' settings nor their keys
  const settings = run.gitOnly ? undefined : await prepareBoxSettings(run);
  try {
    run.signal?.throwIfAborted();
    if (phase === undefined) await createBox(run, socket, settings);
    else await reopenBox(run, socket, phase, settings);
    await waitReady(name, run.signal);
    await writeSettings(name, settings, run.signal);
    const box = new OpenBox(run, socket, settings?.keys);
    let bundle: string | undefined;
    await bringIn(box, run, async (file) => {
      run.signal?.throwIfAborted();
      return (bundle = await upload(name, file, "the commits", run.signal));
    });
    if (bundle) await inBox(name, ["rm", "-f", bundle]);
    run.signal?.throwIfAborted();
    // the last step: from here on only stopAll() ends what the box started on the host
    if (!run.gitOnly) await box.watch();
    return box;
  } catch (err) {
    // a box that never opened holds nothing of the run; one from before keeps its files
    const clean = phase === undefined ? removeBoxOf(run.id) : stopBox(name);
    await clean.catch((why: Error) => say(run, `could not clean up after that: ${why.message}`));
    throw err;
  } finally {
    await settings?.remove();
  }
}

// ---------------------------------------------------------------- what was left behind

/** The box of a run that is gone, with its keys; those that died with their daemon still work in it */
async function removeLeftBox(id: string, log: (message: string) => void): Promise<void> {
  try {
    await endLeftCommands([boxName(id)]);
    await removeBoxOf(id);
    log(`removed the box of run ${id}, which is gone`);
  } catch (err) {
    log(`could not remove the box of run ${id}, which is gone: ${(err as Error).message}`);
  }
}

/** The command that deletes a box and its keys, for the person's own shell */
async function deleteCommand(name: string): Promise<string> {
  const { providers, profiles } = await keysOf(name);
  const commands = [
    ["sandbox", [name]],
    ["provider", providers],
    ["profile", profiles],
  ] as const;
  const calls = commands.filter(([, names]) => names.length > 0).map(([kind, names]) => `openshell ${kind} delete ${names.join(" ")}`);
  return `(export XDG_CONFIG_HOME=${shellQuote(boxPaths().configHome)}; ${calls.join("; ")})`;
}

const removeLeft: NonNullable<BoxProvider["removeLeft"]> = async ({ repo, isKnown, log }) => {
  if (!isSetUp() || (await missingGround())) return false;
  const mark = markOf(repo);
  const [list, profiles] = await Promise.all([must("Could not list the boxes", ["sandbox", "list", "-o", "json", "--page-size", "1000"]), listProfiles()]);
  const boxes = ((parseObject(list)?.sandboxes ?? []) as { name: string; annotations?: Record<string, string> }[])
    .filter(({ name }) => name.startsWith(boxName("")))
    .map(({ name, annotations }) => ({ name, id: name.slice(boxName("").length), mark: annotations?.[REPO_MARK] }));
  const gone = new Set(boxes.filter((box) => box.mark === mark).map(({ id }) => id));
  // a start that stopped before it made the box left only its keys
  for (const { id, description } of profiles) {
    const run = /^af-(.+)-key\d+$/.exec(id)?.[1];
    if (run && description === keyMark(repo) && !boxes.some((box) => box.id === run)) gone.add(run);
  }
  for (const id of gone) if (!isKnown(id)) await removeLeftBox(id, log);
  for (const { id, name } of boxes.filter((box) => !box.mark && !isKnown(box.id))) {
    log(`the box ${name} does not say which repo it belongs to, so it stays. If no repo has a run ${id}, delete it with \`${await deleteCommand(name)}\``);
  }
  return true;
};

/** Nothing of a box is left when agent-fab's gateway was removed: its boxes went with it */
const isSetUp = () => readGatewayPort(boxPaths()) !== undefined;

export const openshellProvider: BoxProvider = {
  id: "openshell",
  keepsFiles: true,
  singleNetworkForAllProcesses: true,

  async unavailable({ start = false } = {}) {
    if (!isSetUp()) return "its box is not set up: run `agent-fab sandbox setup`";
    if (!start) return undefined;
    await ensureBoxOnce();
    return boxProblem();
  },

  async roomBlocker(limits, id) {
    return roomProblem(await boxDockerSocket(), limits, id && boxName(id));
  },

  hostsBlocker(hosts) {
    return hosts.includes("*") ? 'OpenShell has no rule for every host ("*"): name the hosts' : undefined;
  },

  async agentBlocker(agents) {
    const none = 'or set "sandbox" to "none" in .board/config.json';
    if (agents.includes("claude") && !hasClaudeKey()) {
      return `Claude Code in a box needs CLAUDE_CODE_OAUTH_TOKEN (from \`claude setup-token\`) or ANTHROPIC_API_KEY in the environment of the daemon: set one and restart it (agent-fab stop, then agent-fab), use another agent, ${none}`;
    }
    const known = agents.filter((agent) => agent in BOX_AGENT_COMMANDS);
    const installed = new Set<string>(known.length > 0 ? (await detectHostAgents()).map(({ id }) => id) : []);
    const missing = known.filter((agent) => !installed.has(agent));
    return missing.length > 0 ? `A box has the agents that are installed on this computer, and ${missing.join(", ")} was not found: install it, use another agent, ${none}` : undefined;
  },

  open: openBox,

  async exists({ id }) {
    if (!isSetUp()) return false;
    await ensureBoxOnce();
    return (await phaseOf(boxName(id))) !== undefined;
  },

  async remove({ id }) {
    if (!isSetUp()) return;
    await ensureBoxOnce();
    await removeBoxOf(id);
  },

  async stopLeft({ id }) {
    const name = boxName(id);
    await endLeftCommands([name]);
    const phase = await phaseOf(name, PROBE_TIMEOUT_MS); // a gateway that hangs must not hold up the run
    if (phase !== undefined && phase !== "stopped") await stopBox(name);
  },

  removeLeft,
};
