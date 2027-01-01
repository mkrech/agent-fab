// The Docker image of a box: an ordinary image of Debian with Node in the host's major version,
// the agents in the host's versions, the two helpers of agent-fab and the repo's setup.sh. The
// image is named agent-fab/box:<key>, where the key covers the Dockerfile, the versions and
// setup.sh. Docker's cache keeps the layers; old images that no box uses are removed with theirs.
//
// Each repo has an agent-fab of its own, and all of them share one Docker. So a file lock guards
// building and cleaning, and a file beside it says which image each repo needs.

import { type ChildProcess, execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { writeFileAtomic } from "../board/atomic.ts";
import { SetupError } from "../engine/types.ts";
import { formatDuration } from "../duration.ts";
import { fabEnv } from "../env.ts";
import { shellQuote } from "../workflow/template.ts";
import { CLAUDE_ACP_PACKAGE } from "./agent-sandbox.ts";
import { boxDockerSocket, boxPaths, parseObject, runDocker, withLock } from "./openshell.ts";
import { signalProcessGroup, stopProcessGroup } from "./process-group.ts";

const BOX_IMAGE_REPOSITORY = "agent-fab/box";
const BUILD_TIMEOUT_MS = 20 * 60_000;
const HELPER_DIR = "/usr/local/lib/agent-fab";
export const BOX_STOP_HELPER_PATH = `${HELPER_DIR}/stop.py`;

/** The agents a box can have: pi, opencode and Claude Code */
const BOX_AGENTS = ["pi", "opencode", "claude"] as const;
export type BoxAgent = (typeof BOX_AGENTS)[number];

/** The command of each agent in the box; on the host too, unless another one is named */
export const BOX_AGENT_COMMANDS: Readonly<Record<BoxAgent, string>> = {
  pi: "pi",
  opencode: "opencode",
  claude: "claude-agent-acp",
};

export interface HostAgent {
  id: BoxAgent;
  /** Package on npm, with the version the host has */
  spec: string;
  /** Host command that reported the version */
  command: string;
  version: string;
}

/** Host commands for the agents, with AGENT_FAB_PI, AGENT_FAB_OPENCODE and AGENT_FAB_CLAUDE naming others */
export function hostAgentCommands(): Record<BoxAgent, string> {
  return {
    pi: fabEnv("PI")?.trim() || BOX_AGENT_COMMANDS.pi,
    opencode: fabEnv("OPENCODE")?.trim() || BOX_AGENT_COMMANDS.opencode,
    claude: fabEnv("CLAUDE")?.trim() || BOX_AGENT_COMMANDS.claude,
  };
}

function packageSpec(agent: BoxAgent, version: string): string {
  if (agent === "pi") return `@earendil-works/pi-coding-agent@${version}`;
  if (agent === "claude") return `${CLAUDE_ACP_PACKAGE}@${version}`;
  return `${Number.parseInt(version, 10) >= 2 ? "@opencode/cli" : "opencode-ai"}@${version}`;
}

/**
 * The version a host command reports; undefined when it is not installed or names none. One failure
 * or timeout is tried again: without a version the agent would be left out of the image.
 */
function versionOfCommand(command: string, attempts = 2): Promise<string | undefined> {
  return new Promise((resolveVersion) => {
    const child = execFile(command, ["--version"], { encoding: "utf8", timeout: 10_000 }, (err, stdout, stderr) => {
      const version = err ? undefined : /\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?/.exec(`${stdout}\n${stderr}`)?.[0];
      const again = version === undefined && err?.code !== "ENOENT" && attempts > 1;
      resolveVersion(again ? versionOfCommand(command, attempts - 1) : version);
    });
    child.stdin?.end();
  });
}

/** The agents installed on the host, in the npm package and version the image gets */
export async function detectHostAgents(commands: Partial<Record<BoxAgent, string>> = {}): Promise<HostAgent[]> {
  const all = { ...hostAgentCommands(), ...commands };
  const found = await Promise.all(
    BOX_AGENTS.map(async (id) => {
      const command = all[id];
      const version = await versionOfCommand(command);
      return version ? [{ id, spec: packageSpec(id, version), command, version }] : [];
    }),
  );
  return found.flat();
}

/** What identifies an image: its hash is the key, and a changed part is the reason for a new image */
interface BoxImageRecipe {
  nodeMajor: string;
  agents: { id: BoxAgent; version: string; spec: string }[];
  setup: string | null;
  dockerfile: string;
  helpers: string;
}

export interface BoxImageInput {
  nodeMajor: string;
  agents: readonly HostAgent[];
  /** Content of the repo's setup.sh; undefined when the repo has none */
  setup?: string;
  dockerfile: string;
  stopHelper: string;
  groupSignals: string;
}

export interface BoxImageSpec {
  image: string;
  recipe: BoxImageRecipe;
  /** Files of the temporary Docker build context, by their name there */
  files: Record<string, string>;
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function boxImageSpec(input: BoxImageInput): BoxImageSpec {
  const recipe: BoxImageRecipe = {
    nodeMajor: input.nodeMajor,
    agents: input.agents.map(({ id, version, spec }) => ({ id, version, spec })),
    setup: input.setup === undefined ? null : sha256(input.setup),
    dockerfile: sha256(input.dockerfile),
    helpers: sha256(`${input.stopHelper}\0${input.groupSignals}`),
  };
  const installs = input.agents.map(
    (agent) => `install_agent ${[agent.id, agent.spec, BOX_AGENT_COMMANDS[agent.id], agent.command, agent.version].map(shellQuote).join(" ")}\n`,
  );
  return {
    image: `${BOX_IMAGE_REPOSITORY}:${sha256(JSON.stringify(recipe)).slice(0, 16)}`,
    recipe,
    files: {
      Dockerfile: input.dockerfile,
      "group-signals.c": input.groupSignals,
      "stop-helper.py": input.stopHelper,
      "agents.sh": installs.join(""),
      "setup.sh": input.setup ?? "",
    },
  };
}

const HERE = dirname(fileURLToPath(import.meta.url));
/** From src/exec and from dist/src/exec */
const ASSET_ROOTS = [resolve(HERE, "../.."), resolve(HERE, "../../..")];

function readAsset(relative: string): string {
  const path = ASSET_ROOTS.map((root) => join(root, relative)).find((candidate) => existsSync(candidate));
  if (!path) throw new Error(`Could not find ${relative} of the box image`);
  return readFileSync(path, "utf8");
}

function readSetupScript(repo: string): string | undefined {
  try {
    return readFileSync(join(repo, ".board", "sandbox", "setup.sh"), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

/** An agent npm has no version of; the image has a command in its place that says so */
export interface LeftOutAgent {
  id: BoxAgent;
  reason: string;
}

interface RepoImage {
  image: string;
  recipe: BoxImageRecipe;
  leftOut: LeftOutAgent[];
}

/** The lock and the list of the repos' images; `agent-fab sandbox remove` deletes them with the images */
function imagesDir(): string {
  return join(boxPaths().root, "images");
}

/** The image each repo needs, by the repo's path */
function readRepoImages(): Record<string, RepoImage> {
  try {
    const saved = parseObject(readFileSync(join(imagesDir(), "repos.json"), "utf8"));
    // raise v when RepoImage changes: an unknown list only costs a new build
    return saved?.v === 1 ? (saved.repos as Record<string, RepoImage>) : {};
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw err;
  }
}

function writeRepoImages(images: Record<string, RepoImage>): void {
  const repos = Object.fromEntries(Object.entries(images).filter(([repo]) => existsSync(repo)));
  writeFileAtomic(join(imagesDir(), "repos.json"), `${JSON.stringify({ v: 1, repos }, null, 2)}\n`);
}

function describeRecipeChange(old: BoxImageRecipe | undefined, next: BoxImageRecipe): string {
  if (!old) return "this repo has no earlier image";
  const reasons: string[] = [];
  if (old.nodeMajor !== next.nodeMajor) reasons.push(`Node changed from ${old.nodeMajor} to ${next.nodeMajor}`);
  for (const agent of next.agents) {
    const before = old.agents.find(({ id }) => id === agent.id);
    if (!before) reasons.push(`agent ${agent.id} was added (${agent.version})`);
    else if (before.version !== agent.version) reasons.push(`agent ${agent.id} changed from ${before.version} to ${agent.version}`);
  }
  for (const before of old.agents) {
    if (!next.agents.some(({ id }) => id === before.id)) reasons.push(`agent ${before.id} was removed (${before.version})`);
  }
  if (old.setup !== next.setup) {
    reasons.push(old.setup === null ? "setup.sh was added" : next.setup === null ? "setup.sh was removed" : "setup.sh changed");
  }
  if (old.dockerfile !== next.dockerfile) reasons.push("the Dockerfile changed");
  if (old.helpers !== next.helpers) reasons.push("the image helpers changed");
  return reasons.join(", ") || "its earlier image is gone";
}

function lastLines(lines: readonly string[]): string {
  return lines.slice(-40).join("\n").trimEnd();
}

/** The last lines of setup.sh when its layer failed, between the two lines the Dockerfile prints; otherwise the end of the build output */
function failureDetail(output: string): string {
  const lines = output.replace(/\r/g, "").trimEnd().split("\n");
  const start = lines.findLastIndex((line) => /setup\.sh failed \(exit \d+\); last lines:$/.test(line));
  if (start < 0) return lastLines(lines);
  const length = lines.slice(start).findIndex((line) => /end of the output of setup\.sh$/.test(line));
  return lines.slice(start, length < 0 ? undefined : start + length).join("\n").trimEnd();
}

interface BuildResult {
  code: number;
  output: string;
  /** Why agent-fab ended the build */
  stopped?: "timeout" | "cancelled";
  spawnError?: Error;
}

async function runBuild(socket: string, spec: BoxImageSpec, timeoutMs: number, signal: AbortSignal | undefined): Promise<BuildResult> {
  const contextDir = mkdtempSync(join(tmpdir(), "agent-fab-box-image-"));
  const removeContext = () => rmSync(contextDir, { recursive: true, force: true });
  let child: ChildProcess | undefined;
  // the build has a process group of its own and would go on without agent-fab and without a time limit
  const onExit = () => {
    signalProcessGroup(child?.pid, "SIGKILL");
    removeContext();
  };
  process.once("exit", onExit);
  let timer: NodeJS.Timeout | undefined;
  let onAbort = () => {};
  try {
    for (const [name, content] of Object.entries(spec.files)) writeFileSync(join(contextDir, name), content);
    // --force-rm: without it Docker's legacy builder keeps the container of a failed step
    const args = ["--host", `unix://${socket}`, "build", "--force-rm", "--tag", spec.image, "--build-arg", `NODE_MAJOR=${spec.recipe.nodeMajor}`, contextDir];
    const build = spawn("docker", args, { env: { ...process.env, NO_COLOR: "1" }, stdio: ["ignore", "pipe", "pipe"], detached: true });
    child = build;
    return await new Promise<BuildResult>((resolveResult) => {
      let output = "";
      let stopped: BuildResult["stopped"];
      const stop = (why: NonNullable<BuildResult["stopped"]>) => {
        if (stopped) return;
        stopped = why;
        void stopProcessGroup(build, 1_000).then(() => resolveResult({ code: 1, output, stopped: why }));
      };
      const append = (chunk: string) => {
        output += chunk;
      };
      build.stdout.setEncoding("utf8").on("data", append);
      build.stderr.setEncoding("utf8").on("data", append);
      build.once("error", (spawnError) => resolveResult({ code: 1, output, spawnError }));
      build.once("close", (code) => {
        if (!stopped) resolveResult({ code: code ?? 1, output });
      });
      timer = setTimeout(() => stop("timeout"), timeoutMs);
      onAbort = () => stop("cancelled");
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) onAbort();
    });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    process.off("exit", onExit);
    removeContext();
  }
}

/** Asks the image, not the build's output: a layer from Docker's cache prints nothing */
async function readLeftOut(socket: string, image: string): Promise<LeftOutAgent[]> {
  const script = `cd ${HELPER_DIR} && grep -s . left-out-* /dev/null || true`;
  const result = await runDocker(socket, ["run", "--rm", "--network", "none", "--entrypoint", "sh", image, "-c", script]);
  if (result.code !== 0) throw new Error(`Could not start the image ${image}: ${result.stderr.trim()}`);
  return BOX_AGENTS.flatMap((id) => {
    const reason = new RegExp(`^left-out-${id}:agent-fab (.+)$`, "m").exec(result.stdout)?.[1];
    return reason ? [{ id, reason }] : [];
  });
}

export interface BoxImageOptions {
  /** The main checkout of the repo; its .board/sandbox/setup.sh goes into the image */
  repo: string;
  log?: (line: string) => void;
  /** Ends the build, or the wait for another one */
  signal?: AbortSignal;
  /** Host commands of the agents that are not the usual ones */
  commands?: Partial<Record<BoxAgent, string>>;
  /** Agents to install (tests); default detected from the host */
  agents?: readonly HostAgent[];
  /** Agent ids the run needs: when the image had to leave one of them out, this fails; default none */
  required?: readonly string[];
  /** Socket of the profile's Docker (tests); default agent-fab's Colima profile */
  dockerSocket?: string;
  timeoutMs?: number;
  /**
   * Makes the box from the image, before another run may remove it: a run of the repo with a changed
   * setup.sh needs a new image, and until a box uses the old one it looks unused
   */
  use?: (image: string) => Promise<void>;
}

export interface BoxImageResult {
  image: string;
  agents: readonly HostAgent[];
  /** True when this call built the image; false when it was there already */
  built: boolean;
  leftOut: LeftOutAgent[];
}

/**
 * Makes sure the image of the repo's box exists in agent-fab's profile: uses the existing image
 * or builds it with Docker's cache, saying why it is new, and removes old images no box uses.
 */
export async function ensureBoxImage(options: BoxImageOptions): Promise<BoxImageResult> {
  const { log = () => {}, signal, timeoutMs = BUILD_TIMEOUT_MS } = options;
  const repo = resolve(options.repo);
  const agents = options.agents ?? (await detectHostAgents(options.commands));
  const spec = boxImageSpec({
    nodeMajor: process.versions.node.split(".")[0]!,
    agents,
    setup: readSetupScript(repo),
    dockerfile: readAsset("Dockerfile"),
    stopHelper: readAsset("src/exec/box-stop-helper.py"),
    groupSignals: readAsset("src/exec/box-group-signals.c"),
  });
  const { image, recipe } = spec;
  const socket = options.dockerSocket ?? (await boxDockerSocket());

  const ensure = async (): Promise<BoxImageResult> => {
    signal?.throwIfAborted();
    const repoImages = readRepoImages();
    const built = (await runDocker(socket, ["image", "inspect", image])).code !== 0;
    if (built) {
      log(`Sandbox: building the image ${image}: ${describeRecipeChange(repoImages[repo]?.recipe, recipe)}`);
      await buildImage(socket, spec, timeoutMs, signal);
      log(`✓ Image ${image} built`);
    } else {
      log(`✓ Image ${image} already exists; used again`);
    }
    const known = built ? undefined : Object.values(repoImages).find((other) => other.image === image);
    const leftOut = known?.leftOut ?? (await readLeftOut(socket, image));
    for (const { reason } of leftOut) log(`Sandbox: ${reason}`);
    repoImages[repo] = { image, recipe, leftOut };
    writeRepoImages(repoImages);
    await removeUnusedImages(socket, log);
    await removeUnusedLayers(socket, log);
    const missing = leftOut.filter(({ id }) => options.required?.includes(id));
    if (missing.length > 0) {
      throw new SetupError(
        `The box cannot be used for this run: ${missing.map(({ reason }) => reason).join("; ")}. ` +
          "What to do: install a released version on this computer, or use another agent.",
      );
    }
    await options.use?.(image);
    return { image, agents, built, leftOut };
  };
  const messages = {
    waiting: "… Waiting for another image of a box that is being built",
    busy: (pid: number) => `Another agent-fab (PID ${pid}) is still building the image of a box. Try again later.`,
  };
  return withLock(imagesDir(), messages, log, ensure, signal);
}

/** Builds the image, or throws why not and leaves none behind */
async function buildImage(socket: string, spec: BoxImageSpec, timeoutMs: number, signal: AbortSignal | undefined): Promise<void> {
  const build = await runBuild(socket, spec, timeoutMs, signal);
  if (build.spawnError) throw new SetupError(`Could not start docker to build ${spec.image}: ${build.spawnError.message}`);
  if (build.code === 0) return;
  await runDocker(socket, ["image", "rm", "--no-prune", spec.image]); // a build that ended just before it was stopped
  if (build.stopped === "cancelled") signal?.throwIfAborted();
  const timedOut = build.stopped === "timeout";
  const detail = timedOut ? lastLines(build.output.trimEnd().split("\n")) : failureDetail(build.output);
  const what = timedOut
    ? `The build of the image ${spec.image} hung: it was stopped after ${formatDuration(timeoutMs)}, and no image was kept`
    : `Could not build the image ${spec.image}`;
  throw new SetupError(
    `${detail ? `${what}:\n${detail}` : what}\n` +
      "What to do: put it right in the main checkout, commit it, discard the run and start it again.",
  );
}

/** Removes the agent-fab/box images that no repo needs and no container uses; when Docker cannot be asked, they stay */
async function removeUnusedImages(socket: string, log: (line: string) => void): Promise<void> {
  const needed = new Set(Object.values(readRepoImages()).map(({ image }) => image));
  const listed = await runDocker(socket, ["images", "--format", "{{.Repository}}:{{.Tag}}", BOX_IMAGE_REPOSITORY]);
  if (listed.code !== 0) return;
  for (const image of listed.stdout.split("\n")) {
    if (!image.startsWith(`${BOX_IMAGE_REPOSITORY}:`) || image.endsWith(":<none>") || needed.has(image)) continue;
    const used = await runDocker(socket, ["ps", "-a", "--filter", `ancestor=${image}`, "--format", "{{.ID}}"]);
    if (used.code !== 0 || used.stdout.trim() !== "") continue;
    // --no-prune: Docker would also delete the layers the current image shares, and build all of it again next time.
    // Those that nothing shares are left without a name and go in removeUnusedLayers
    if ((await runDocker(socket, ["image", "rm", "--no-prune", image])).code === 0) log(`✓ Removed old image ${image}`);
  }
}

/**
 * Removes the layers that no image is built on any more, from the last one down: Docker lists as
 * dangling only what has neither a name nor a layer on top of it, so what the images that are there
 * share stays in the cache. `docker image prune` and `image rm` without --no-prune delete that too
 * (Docker 29 with containerd's image store). A layer a container uses stays.
 */
async function removeUnusedLayers(socket: string, log: (line: string) => void): Promise<void> {
  let count = 0;
  for (;;) {
    const listed = await runDocker(socket, ["images", "--quiet", "--no-trunc", "--filter", "dangling=true"]);
    const layers = listed.code === 0 ? [...new Set(listed.stdout.split("\n").filter(Boolean))] : [];
    const removed = layers.length > 0 ? await runDocker(socket, ["image", "rm", "--no-prune", ...layers], 5 * 60_000) : undefined;
    const now = removed?.stdout.match(/^Deleted: /gm)?.length ?? 0;
    if (now === 0) break;
    count += now;
  }
  if (count > 0) log(`✓ Removed ${count} old image ${count === 1 ? "layer" : "layers"}`);
}
