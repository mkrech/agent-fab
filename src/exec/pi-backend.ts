// pi as agent backend: sessions over `pi --mode rpc` (pi-rpc.ts), pi's own node attributes
// (pi.extensions, pi.skills, pi.mcp, see workflow/pi-resources.ts) and the model check.

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { AgentBackend } from "../engine/types.ts";
import { PI_RESOURCE_ATTRS, describePiResources, piResourceArgs, resolvePiResources } from "../workflow/pi-resources.ts";
import { PiSession, type PiAgentOptions, checkModel } from "./pi-rpc.ts";

export interface PiBackendOptions {
  /** Directory for pi's sessions, one subdirectory per run */
  sessionDir: string;
  /** pi command, default "pi" (override with PI_FAB_PI) */
  command?: string;
}

export function createPiBackend(options: PiBackendOptions): AgentBackend {
  const command = options.command ? { command: options.command } : {};
  return {
    id: "pi",
    attrs: PI_RESOURCE_ATTRS,
    prepare(node, graph) {
      const resources = resolvePiResources(node, graph);
      const resourceArgs = piResourceArgs(resources);
      const describe = describePiResources(resources);
      const agentOptions: PiAgentOptions = { resourceArgs };
      return { ...(resourceArgs.length > 0 ? { options: agentOptions } : {}), ...(describe ? { describe } : {}) };
    },
    async openSession(sessionOptions) {
      const dir = join(options.sessionDir, sessionOptions.runId);
      mkdirSync(dir, { recursive: true });
      return PiSession.open(sessionOptions, dir, options.command);
    },
    checkModel: (ref, cwd) => checkModel({ cwd, ...ref, ...command }),
  };
}
