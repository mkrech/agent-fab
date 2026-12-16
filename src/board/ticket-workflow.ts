// Which workflow a ticket runs. A line "Workflow: quick-ticket" in the ticket names it, by the
// name of its file or of its graph; without one it is implement-ticket. Only workflows that take a
// ticket ({{ inputs.ticket }}) can be named, the repo's own in .board/workflows/ included.

import { basename } from "node:path";
import { TICKET_WORKFLOW, type Ticket } from "./backlog.ts";
import type { WorkflowInfo } from "./manager.ts";

/** Does the workflow take a ticket? One with errors counts if it names the field: it can be repaired */
export function isTicketWorkflow(info: WorkflowInfo): boolean {
  return info.inputs.includes("ticket");
}

/** The name a ticket uses for it: the file name without its extension, e.g. "quick-ticket" */
export function workflowFileName(info: WorkflowInfo): string {
  return basename(info.path).replace(/\.(fabro|dot)$/, "");
}

/** "quick-ticket", "QuickTicket" and "quick ticket" are the same name */
const key = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, "");

/** The ticket workflow of this name; throws with what there is instead */
export function findTicketWorkflow(name: string, workflows: readonly WorkflowInfo[]): WorkflowInfo {
  const byFile = workflows.filter((w) => key(workflowFileName(w)) === key(name));
  // a copy under another file name may still have the graph name of its original: the file name wins
  const named = byFile.length > 0 ? byFile : workflows.filter((w) => key(w.name) === key(name));
  // one that cannot be read shows no fields: its error says more than "takes no ticket"
  const found = named.find(isTicketWorkflow) ?? named.find((w) => !w.load.workflow);
  if (!found) {
    const all = [...new Set(workflows.filter(isTicketWorkflow).map(workflowFileName))].join(", ");
    throw new Error(named.length > 0 ? `workflow ${name} takes no ticket; there are ${all}` : `no workflow ${name}; there are ${all}`);
  }
  const error = found.load.diagnostics.find((d) => d.level === "error");
  if (error) throw new Error(`workflow ${workflowFileName(found)} is invalid: ${error.message}`);
  return found;
}

/** The workflow a ticket runs; throws if it names one that cannot run it */
export function workflowOf(ticket: Pick<Ticket, "workflow">, workflows: readonly WorkflowInfo[]): WorkflowInfo {
  return findTicketWorkflow(ticket.workflow ?? TICKET_WORKFLOW, workflows);
}

/** Why the workflow a ticket names cannot run it (undefined: it can) */
export function workflowProblem(ticket: Pick<Ticket, "workflow">, workflows: readonly WorkflowInfo[]): string | undefined {
  try {
    workflowOf(ticket, workflows);
    return undefined;
  } catch (err) {
    return (err as Error).message;
  }
}
