import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { before, describe, it } from "node:test";
import type { LlmSessionOptions } from "../src/engine/types.ts";
import { createPiBackend } from "../src/exec/pi-backend.ts";
import { loadWorkflowSource } from "../src/workflow/load.ts";

// A fake pi that writes its arguments to ARGS_FILE and answers every command with success
const FAKE_PI = `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
writeFileSync(process.env.ARGS_FILE, JSON.stringify(process.argv.slice(2)));
createInterface({ input: process.stdin }).on("line", (line) => {
  const cmd = JSON.parse(line);
  process.stdout.write(JSON.stringify({ type: "response", id: cmd.id, success: true, data: {} }) + "\\n");
});
`;

const T = { skip: process.platform === "win32" };
let dir: string;
let fakePi: string;

before(() => {
  dir = mkdtempSync(join(tmpdir(), "agent-fab-backend-"));
  fakePi = join(dir, "fake-pi.mjs");
  writeFileSync(fakePi, FAKE_PI);
  chmodSync(fakePi, 0o755);
});

describe("pi backend", () => {
  const { workflow } = loadWorkflowSource(`digraph P { graph [pi.mcp=false]
    start [shape=Mdiamond] exit [shape=Msquare]
    a [prompt="a"]
    b [prompt="b", pi.extensions=all, pi.mcp=true]
    start -> a -> b -> exit }`);

  /** Opens a session for a node and returns pi's arguments and the session's settings */
  async function open(nodeId: string): Promise<{ args: string[]; settings: string | undefined }> {
    const argsFile = join(dir, `${nodeId}.json`);
    const pi = createPiBackend({ sessionDir: join(dir, "sessions"), command: fakePi });
    const options: LlmSessionOptions = {
      runId: "r1",
      nodeId,
      kind: "agent",
      attrs: { node: workflow!.nodes.get(nodeId)!.attrs, graph: workflow!.attrs },
      cwd: dir,
      env: { ARGS_FILE: argsFile },
      sessionName: "test",
      onLog: () => {},
      onStats: () => {},
      onUiRequest: async () => ({ cancelled: true }),
    };
    const session = await pi.openSession(options);
    await session.close();
    return { args: JSON.parse(readFileSync(argsFile, "utf8")) as string[], settings: session.settings };
  }

  it("is called pi and declares its attributes", () => {
    const pi = createPiBackend({ sessionDir: dir });
    assert.equal(pi.id, "pi");
    assert.deepEqual([...(pi.attrs ?? [])], ["pi.extensions", "pi.skills", "pi.mcp"]);
  });

  it("turns pi.* attributes into pi arguments and settings for the log, node before graph", T, async () => {
    const { args, settings } = await open("a");
    assert.ok(args.includes("--no-mcp"), args.join(" "));
    assert.equal(settings, "no MCP");
  });

  it("adds nothing for pi's defaults", T, async () => {
    const { args, settings } = await open("b");
    assert.ok(!args.some((a) => a.startsWith("--no-")), args.join(" "));
    assert.equal(settings, undefined);
  });
});
