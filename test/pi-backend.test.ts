import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createPiBackend } from "../src/exec/pi-backend.ts";
import type { PiAgentOptions } from "../src/exec/pi-rpc.ts";
import { loadWorkflowSource } from "../src/workflow/load.ts";

describe("pi backend", () => {
  const pi = createPiBackend({ sessionDir: "/tmp/unused" });
  const { workflow } = loadWorkflowSource(`digraph P { graph [pi.mcp=false]
    start [shape=Mdiamond] exit [shape=Msquare]
    a [prompt="a"]
    b [prompt="b", pi.extensions=all, pi.mcp=true]
    start -> a -> b -> exit }`);

  it("is called pi and declares its attributes", () => {
    assert.equal(pi.id, "pi");
    assert.deepEqual([...(pi.attrs ?? [])], ["pi.extensions", "pi.skills", "pi.mcp"]);
  });

  it("turns pi.* attributes into pi arguments and a description, node before graph", () => {
    const a = pi.prepare!(workflow!.nodes.get("a")!.attrs, workflow!.attrs);
    assert.deepEqual((a.options as PiAgentOptions).resourceArgs, ["--no-mcp"]);
    assert.equal(a.describe, "no MCP");
  });

  it("prepares nothing for pi's defaults", () => {
    assert.deepEqual(pi.prepare!(workflow!.nodes.get("b")!.attrs, workflow!.attrs), {});
  });
});
