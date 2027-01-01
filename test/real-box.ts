// For the tests that need the real box: the reason to skip them, and calls that look at it from
// outside. They work in agent-fab's own Colima profile and gateway, beside the person's own runs.

import { ensureBoxImage } from "../src/exec/box-image.ts";
import { boxDockerSocket, boxPaths, boxProblem, readGatewayPort, runDocker, runOpenshell } from "../src/exec/openshell.ts";
import { tempDir } from "./helpers.ts";
import { SKIP_IN_SANDBOX } from "./in-sandbox.ts";

const PATHS = boxPaths();
const PORT = readGatewayPort(PATHS);
/** boxProblem starts nothing; it throws when a program it needs is missing */
const PROBLEM = PORT === undefined ? "not set up (agent-fab sandbox setup)" : await boxProblem().catch((err: Error) => err.message);

/** Skip reason for tests that need the real box; false when it can be used, for node:test options */
export const SKIP_WITHOUT_BOX = PROBLEM ? `the agent-fab box cannot be used: ${PROBLEM}` : SKIP_IN_SANDBOX;

/** Builds the image of a repo without a setup.sh, so that no test waits for it: minutes when Docker has no layer of it yet */
export async function buildImage(): Promise<void> {
  if (!SKIP_WITHOUT_BOX) await ensureBoxImage({ repo: tempDir("af-box-image-") });
}

export const openshell = (args: readonly string[], timeoutMs = 120_000) => runOpenshell("openshell", args, PATHS, PORT!, timeoutMs);

let socket: Promise<string> | undefined;
export async function docker(...args: string[]) {
  return runDocker(await (socket ??= boxDockerSocket()), args);
}

export function execIn(name: string, command: readonly string[], timeoutMs = 60_000): ReturnType<typeof openshell> {
  return openshell(["sandbox", "exec", "-n", name, "--no-tty", "--no-login-shell", "--", ...command], timeoutMs);
}
