// Helpers only sandbox tests need: a fake agent, term files and a double fork. General test helpers
// are in helpers.ts.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentBackend, LlmResult, LlmSessionOptions } from "../src/engine/types.ts";

/** A fake agent for sandbox tests; its prompt callback sees the session options */
export function fakeBackend(prompt: (options: LlmSessionOptions) => Promise<LlmResult> | LlmResult = async () => ({ text: "done", aborted: false })): AgentBackend {
  return {
    id: "fake",
    async openSession(options) {
      return {
        async prompt() {
          return await prompt(options);
        },
        async steer() {},
        async followUp() {},
        async abort() {},
        async close() {},
      };
    },
  };
}

/** The repo's .board/sandbox/setup.sh */
export function writeSetup(repo: string, text: string): void {
  mkdirSync(join(repo, ".board", "sandbox"), { recursive: true });
  writeFileSync(join(repo, ".board", "sandbox", "setup.sh"), text);
}

/** Path of the timestamp a SIGTERM-ignoring test process writes when SIGTERM arrives */
export function termFileOf(pidFile: string): string {
  return `${pidFile}.term`;
}

/**
 * A root process that spawns a detached intermediate process, which spawns a detached SIGTERM-
 * ignoring grandchild and exits. The grandchild is reparented away from the process tree.
 */
function doubleForkScript(pidFile: string, intermediatePidFile: string, exit: boolean, onSigterm: string): string {
  const grandchild = `const fs = require("node:fs"); process.on("SIGTERM", () => { ${onSigterm} }); fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`;
  const intermediate = `const { spawn } = require("node:child_process"); const fs = require("node:fs"); spawn(process.execPath, ["-e", ${JSON.stringify(grandchild)}], { stdio: "ignore", detached: true }).unref(); fs.writeFileSync(${JSON.stringify(intermediatePidFile)}, String(process.pid)); setTimeout(() => process.exit(0), 50);`;
  const finish = exit
    ? `const fs = require("node:fs"); const wait = () => { if (${JSON.stringify([pidFile, intermediatePidFile])}.every((file) => fs.existsSync(file))) process.exit(0); setTimeout(wait, 10); }; wait();`
    : "setInterval(() => {}, 1000);";
  return `const { spawn } = require("node:child_process"); spawn(process.execPath, ["-e", ${JSON.stringify(intermediate)}], { stdio: "ignore", detached: true }).unref(); ${finish}`;
}

export function doubleForkRootScript(pidFile: string, intermediatePidFile: string, exit = false): string {
  return doubleForkScript(pidFile, intermediatePidFile, exit, `fs.writeFileSync(${JSON.stringify(termFileOf(pidFile))}, String(Date.now()));`);
}
