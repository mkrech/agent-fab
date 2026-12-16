// Which workflow a ticket's Workflow: line names (src/board/ticket-workflow.ts).

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { listWorkflowsOf } from "../src/board/manager.ts";
import { workflowFileName, workflowOf, workflowProblem } from "../src/board/ticket-workflow.ts";

const root = mkdtempSync(join(tmpdir(), "agent-fab-names-"));
after(() => rmSync(root, { recursive: true, force: true }));

const graph = (name: string, prompt: string) => `digraph ${name} { start [shape=Mdiamond] exit [shape=Msquare] a [prompt="${prompt}"] start -> a -> exit }`;
const TICKET = "{{ inputs.ticket }}";

/** A repo's own workflows, with the bundled ones behind them */
function workflows(name: string, files: Record<string, string>) {
  mkdirSync(join(root, name, "workflows"), { recursive: true });
  for (const [file, text] of Object.entries(files)) writeFileSync(join(root, name, "workflows", file), text);
  return listWorkflowsOf(join(root, name));
}

describe("the workflow a ticket names", () => {
  it("is found by its file or graph name; a copy with the graph name of its original does not take its place", () => {
    const list = workflows("copy", { "a-copy.dot": graph("ImplementTicket", TICKET), "mine.dot": graph("Special", TICKET) });
    assert.equal(workflowFileName(workflowOf({}, list)), "implement-ticket");
    assert.equal(workflowFileName(workflowOf({ workflow: "ImplementTicket" }, list)), "implement-ticket");
    assert.equal(workflowFileName(workflowOf({ workflow: "a-copy" }, list)), "a-copy");
    assert.equal(workflowFileName(workflowOf({ workflow: "special" }, list)), "mine");
  });

  it("says why one cannot run the ticket: not there, no ticket field, or an error in the file", () => {
    const list = workflows("bad", { "plain.dot": graph("Plain", "x"), "broken.dot": `digraph Broken { a [prompt="${TICKET}" a -> b`, "odd.dot": graph("Odd", TICKET).replace("a ->", "a -> nowhere ->") });
    assert.match(workflowProblem({ workflow: "nope" }, list)!, /^no workflow nope; there are .*implement-ticket/);
    assert.match(workflowProblem({ workflow: "plain" }, list)!, /^workflow plain takes no ticket; there are /);
    assert.match(workflowProblem({ workflow: "broken" }, list)!, /^workflow broken is invalid: .*line 1/);
    assert.match(workflowProblem({ workflow: "odd" }, list)!, /^workflow odd is invalid: .*nowhere/);
    assert.equal(workflowProblem({ workflow: "thorough-ticket" }, list), undefined);
  });
});
