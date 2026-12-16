import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { BUNDLED_WORKFLOWS, listWorkflowsOf } from "../src/board/manager.ts";
import { isTicketWorkflow, workflowFileName } from "../src/board/ticket-workflow.ts";
import { loadWorkflowFile } from "../src/workflow/load.ts";

describe("bundled workflows", () => {
  // building blocks in lib/ are held to the same standard
  const files = [
    ...readdirSync(BUNDLED_WORKFLOWS).filter((f) => f.endsWith(".dot")),
    ...readdirSync(join(BUNDLED_WORKFLOWS, "lib")).filter((f) => f.endsWith(".dot")).map((f) => join("lib", f)),
  ];
  it("include lib/deliver-pr.dot", () => assert.ok(files.includes(join("lib", "deliver-pr.dot"))));
  it("are the ones a ticket can name", () => {
    const names = listWorkflowsOf(join(BUNDLED_WORKFLOWS, "none")).map((w) => [workflowFileName(w), isTicketWorkflow(w)]);
    assert.deepEqual(names.sort(), [["audit-ticket", true], ["implement-ticket", true], ["quick-ticket", true], ["research-ticket", true], ["thorough-ticket", true], ["versions-ticket", true]]);
  });
  for (const file of files) {
    it(`${file} is valid without errors or warnings`, () => {
      const { workflow, diagnostics } = loadWorkflowFile(join(BUNDLED_WORKFLOWS, file));
      assert.ok(workflow);
      assert.deepEqual(diagnostics, []);
    });
  }
});
