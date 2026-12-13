// Checks a real ACP agent (default: opencode) with a short prompt, step by step with times.
//   node scripts/acp-smoke.ts [dir] [provider/model]
// The agent runs in dir (default: a temporary directory), so the dir's opencode.json applies.
// Every ACP message and the agent's logs go to AGENT_FAB_ACP_TRACE (default: acp-trace.log in dir).

import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AcpSession } from "../src/exec/acp.ts";

const dir = resolve(process.argv[2] ?? mkdtempSync(join(tmpdir(), "agent-fab-acp-smoke-")));
const modelArg = process.argv[3];
const command = process.env.AGENT_FAB_OPENCODE || "opencode";
process.env.AGENT_FAB_ACP_TRACE ||= join(dir, "acp-trace.log");
const started = Date.now();
const at = () => `${((Date.now() - started) / 1000).toFixed(1)}s`;

try {
  console.log(`${command} --version: ${execFileSync(command, ["--version"], { encoding: "utf8" }).trim()}`);
} catch (err) {
  console.log(`${command} --version failed: ${(err as Error).message}`);
}
console.log(`dir ${dir}, trace ${process.env.AGENT_FAB_ACP_TRACE}`);
const [provider, ...rest] = modelArg ? modelArg.split("/") : [];
const session = await AcpSession.open(
  { id: "opencode", command, args: ["--print-logs", "acp"] },
  {
    runId: "smoke",
    nodeId: "smoke",
    kind: "prompt",
    cwd: dir,
    sessionName: "agent-fab acp smoke",
    ...(modelArg && rest.length > 0 ? { provider: provider!, model: rest.join("/") } : {}),
    onLog: (e) => {
      if (e.kind !== "text" && e.kind !== "thinking") console.log(`${at()} [${e.kind}] ${e.text}`);
    },
    onStats: (s) => console.log(`${at()} [stats] ${s.tokens} tok, $${s.cost.toFixed(4)}`),
    onUiRequest: async (r) => {
      console.log(`${at()} [asks] ${r.title}: ${(r.options ?? []).join(" | ")}`);
      return { cancelled: true };
    },
  },
);
console.log(`${at()} session ${session.resume} open`);
const result = await session.prompt("Reply with exactly: ok");
console.log(`${at()} answer (aborted=${result.aborted}): ${result.text}`);
await session.discard();
await session.close();
