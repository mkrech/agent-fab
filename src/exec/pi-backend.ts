// pi as agent backend: sessions over `pi --mode rpc` (pi-rpc.ts) with pi's own node attributes
// (pi.extensions, pi.skills, pi.mcp, see workflow/pi-resources.ts), and the model check.

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { fabEnv } from "../env.ts";
import type { AgentBackend } from "../engine/types.ts";
import type { AgentInfo } from "../workflow/validate.ts";
import { PI_RESOURCE_ATTRS, describePiResources, piResourceArgs, resolvePiResources } from "../workflow/pi-resources.ts";
import { piAgentDir, piSandboxNetwork, piSandboxRead, piSessionsDir, preparePiHome } from "./agent-sandbox.ts";
import { PiSession, checkModel } from "./pi-rpc.ts";
import type { Sandbox } from "./sandbox.ts";

/** pi as the validation sees it (agent-fab check, which runs no board) */
export const PI_AGENT: AgentInfo = { id: "pi", attrs: PI_RESOURCE_ATTRS };

export interface PiBackendOptions {
  /** Directory for pi's sessions, one subdirectory per run */
  sessionDir: string;
  /** pi command, default "pi" (override with AGENT_FAB_PI) */
  command?: string;
}

export function createPiBackend(options: PiBackendOptions): AgentBackend {
  return {
    ...PI_AGENT,
    sandboxRead: () => piSandboxRead({ home: "" }),
    sandboxTools: () => [options.command ?? fabEnv("PI") ?? "pi"],
    sandboxNetwork: () => piSandboxNetwork({ home: "" }),
    prepareSandbox: (home) => preparePiHome({ home }),
    async openSession(sessionOptions, sandbox?: Sandbox) {
      const home = sandbox?.home;
      // in a sandbox the sessions live in the run's private home (prepared when the sandbox
      // opened, before any process of the run started), so they survive a restart
      const dir = home ? piSessionsDir(home) : join(options.sessionDir, sessionOptions.runId);
      if (!home) mkdirSync(dir, { recursive: true });
      const resources = resolvePiResources(sessionOptions.attrs?.node ?? {}, sessionOptions.attrs?.graph ?? {});
      const env = {
        ...(sessionOptions.env ?? {}),
        ...(home ? { PI_CODING_AGENT_DIR: piAgentDir(home) } : {}),
      };
      const session = await PiSession.open({ ...sessionOptions, ...(Object.keys(env).length > 0 ? { env } : {}) }, dir, options.command, piResourceArgs(resources), sandbox);
      session.settings = describePiResources(resources) || undefined;
      return session;
    },
    checkModel: (ref, cwd) => checkModel({ cwd, ...ref, ...(options.command ? { command: options.command } : {}) }),
  };
}
