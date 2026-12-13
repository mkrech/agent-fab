// pi as agent backend: sessions over `pi --mode rpc` (pi-rpc.ts) with pi's own node attributes
// (pi.extensions, pi.skills, pi.mcp, see workflow/pi-resources.ts), and the model check.

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { AgentBackend } from "../engine/types.ts";
import type { AgentInfo } from "../workflow/validate.ts";
import { PI_RESOURCE_ATTRS, describePiResources, piResourceArgs, resolvePiResources } from "../workflow/pi-resources.ts";
import { PiSession, checkModel } from "./pi-rpc.ts";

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
    async openSession(sessionOptions) {
      const dir = join(options.sessionDir, sessionOptions.runId);
      mkdirSync(dir, { recursive: true });
      const resources = resolvePiResources(sessionOptions.attrs?.node ?? {}, sessionOptions.attrs?.graph ?? {});
      const session = await PiSession.open(sessionOptions, dir, options.command, piResourceArgs(resources));
      session.settings = describePiResources(resources) || undefined;
      return session;
    },
    checkModel: (ref, cwd) => checkModel({ cwd, ...ref, ...(options.command ? { command: options.command } : {}) }),
  };
}
