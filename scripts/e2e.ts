// End-to-end without the TUI: throwaway repo, a ticket with quick-ticket, real pi. Uses a few thousand tokens.
//   node scripts/e2e.ts

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUNDLED_WORKFLOWS, RunManager } from "../src/board/manager.ts";
import { ticketMarkdown } from "../src/board/new-ticket.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "agent-fab-e2e-")));
const repo = join(root, "demo-app");
mkdirSync(join(repo, ".board"), { recursive: true });
const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
git("init", "-q", "-b", "main");
git("config", "user.email", "e2e@example.com");
git("config", "user.name", "e2e");
writeFileSync(join(repo, "README.md"), "# demo-app\n");
writeFileSync(join(repo, ".board", "check.sh"), 'test "$(cat hello.txt)" = "hello world"\n');
const title = "Create hello.txt";
const ticket = ".scratch/demo/issues/01-create-hello-txt.md";
mkdirSync(join(repo, ".scratch", "demo", "issues"), { recursive: true });
writeFileSync(
  join(repo, ticket),
  ticketMarkdown("01", { feature: "demo", title, what: "Create hello.txt with the content 'hello world' (no trailing newline).", criteria: ["hello.txt holds exactly 'hello world'"], workflow: "quick-ticket" }),
);
git("add", "-A");
git("commit", "-q", "-m", "init");

const manager = new RunManager({ repo });
const state = await manager.createRun(join(BUNDLED_WORKFLOWS, "quick-ticket.dot"), `01: ${title}`, { task: `01: ${title}`, ticket });
console.log(`Run ${state.id} in ${state.worktree}`);
let lastLen = 0;
const timer = setInterval(() => {
  const log = manager.get(state.id)?.log ?? [];
  for (const entry of log.slice(lastLen)) if (entry.kind !== "text" && entry.kind !== "thinking") console.log(`  [${entry.nodeId}] ${entry.kind}: ${entry.text.trim().slice(0, 120)}`);
  lastLen = log.length;
}, 300);

while (state.status === "running" || state.status === "waiting") await new Promise((r) => setTimeout(r, 300));
clearInterval(timer);
console.log(`\nStatus: ${state.status}${state.error ? ` (${state.error})` : ""}`);
console.log(state.history.map((s) => `${s.nodeId}:${s.status}${s.summary ? `(${s.summary})` : ""}`).join(" → "));
console.log(`Tokens ${state.stats.tokens}, cost $${state.stats.cost.toFixed(4)}, Diff ${JSON.stringify(state.diff)}`);
console.log(execFileSync("git", ["log", "--oneline", "main..HEAD"], { cwd: state.worktree, encoding: "utf8" }));
if (state.status === "succeeded") {
  await manager.merge(state.id);
  console.log(`merged: ${git("log", "-1", "--format=%s").trim()}`);
  console.log(`ticket in main: ${/^\*\*Status:.*$/m.exec(readFileSync(join(repo, ticket), "utf8"))?.[0]}`);
  console.log(`hello.txt in main: ${JSON.stringify(execFileSync("cat", ["hello.txt"], { cwd: repo, encoding: "utf8" }))}`);
}
console.log(`Repo: ${repo}`);
process.exit(state.status === "succeeded" ? 0 : 1);
