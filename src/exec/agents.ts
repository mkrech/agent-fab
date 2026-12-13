// The agent backends agent-fab brings: pi (the default) and opencode over ACP.

import type { AgentBackend } from "../engine/types.ts";
import type { AgentInfo } from "../workflow/validate.ts";
import { createOpencodeBackend } from "./acp.ts";
import { PI_AGENT, createPiBackend } from "./pi-backend.ts";

/** The agents agent-fab brings, as the validation sees them (agent-fab check, which runs no board) */
export const BUILTIN_AGENTS: readonly AgentInfo[] = [PI_AGENT, { id: "opencode" }];

export interface BuiltinBackendOptions {
  /** Directory for pi's sessions */
  sessionDir: string;
  piCommand?: string;
  /** Agent of nodes without an agent attribute; default pi */
  defaultAgent?: string;
}

/** pi and opencode, the default agent first */
export function createBuiltinBackends(options: BuiltinBackendOptions): AgentBackend[] {
  const backends = [
    createPiBackend({ sessionDir: options.sessionDir, ...(options.piCommand ? { command: options.piCommand } : {}) }),
    createOpencodeBackend(),
  ];
  const first = backends.findIndex((b) => b.id === (options.defaultAgent ?? "pi"));
  if (first < 0) throw new Error(`Unknown agent "${options.defaultAgent}" (available: ${backends.map((b) => b.id).join(", ")})`);
  return [backends[first]!, ...backends.filter((_, i) => i !== first)];
}
