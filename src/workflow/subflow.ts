// Attached sub-workflows: the delivery as PR/MR (lib/deliver-pr.dot) and the update (lib/update.dot).
//
// Since 0.8.0 workflows cannot embed other workflows (shape=house); agent-fab itself attaches these
// two to the workflow a run starts. The child is expanded into the graph at load time: its nodes get
// the prefix "<house>/" and keep their own graph defaults (fidelity, threads, visit and retry limits,
// stylesheet, pi resources). Nothing leads into it; the runner enters it at the child's start (p, u,
// pull_request=true). The child's exit leads to the house node, which ends the run.

import type { Attrs } from "../dot/parse.ts";
import { type Workflow, type WorkflowEdge, type WorkflowNode, str } from "./model.ts";
import { parseStylesheet, resolveStyle } from "./stylesheet.ts";

export interface Subflow {
  /** ID of the house node */
  houseId: string;
  /** ID of the child's start node in the expanded graph */
  entry: string;
  /** Name of the child graph */
  name: string;
  /** goal attribute of the child graph (template, rendered with the child's inputs) */
  goal?: string;
  /** inputs.NAME attributes of the house node (templates, rendered with the run's context) */
  inputs: Record<string, string>;
}

/** Graph attributes of the child that become node attributes (if the node does not set them itself) */
const NODE_DEFAULTS: Array<[graphKey: string, nodeKey: string]> = [
  ["max_node_visits", "max_visits"],
  ["default_max_retries", "max_retries"],
  ["retry_target", "retry_target"],
  ["fallback_retry_target", "fallback_retry_target"],
  ["on_failure", "on_failure"],
  ["pi.extensions", "pi.extensions"],
  ["pi.skills", "pi.skills"],
  ["pi.mcp", "pi.mcp"],
];

/** Node attributes that name another node of the same graph */
const NODE_REF_ATTRS = ["retry_target", "fallback_retry_target", "human.default_choice"];

const text = (value: string) => ({ text: value, quoted: true });

/** Expand `child` into `parent` at the (already added) house node */
export function inlineSubflow(parent: Workflow, house: WorkflowNode, child: Workflow): void {
  parent.subflows ??= new Map();
  const prefix = `${house.id}/`;
  const id = (childId: string) => `${prefix}${childId}`;
  const childStart = [...child.nodes.values()].find((n) => n.type === "start");
  const childExit = [...child.nodes.values()].find((n) => n.type === "exit");
  if (!childStart || !childExit) return; // validate reported it

  // Child stylesheet applied at load time (node attributes win); one with placeholders is ignored
  const sheetText = str(child.attrs, "model_stylesheet");
  let sheet: ReturnType<typeof parseStylesheet> = [];
  if (sheetText && !sheetText.includes("{{")) {
    try {
      sheet = parseStylesheet(sheetText);
    } catch {
      sheet = [];
    }
  }
  const childFidelity = str(child.attrs, "default_fidelity");
  const childThread = str(child.attrs, "default_thread");

  for (const node of child.nodes.values()) {
    if (node === childExit) continue;
    const attrs: Attrs = { ...node.attrs };
    for (const [graphKey, nodeKey] of NODE_DEFAULTS) {
      const v = child.attrs[graphKey];
      if (v !== undefined && attrs[nodeKey] === undefined) attrs[nodeKey] = v;
    }
    const style = resolveStyle(sheet, { id: node.id, shape: node.shape, classes: node.classes });
    for (const key of ["model", "provider", "reasoning_effort"]) {
      if (attrs[key] === undefined && style[key] !== undefined) attrs[key] = text(style[key]!);
    }
    // Child nodes keep their own fidelity and threads; they never share a session with the parent
    if (node.type === "agent" || node.type === "prompt") {
      const fidelity = str(attrs, "fidelity") ?? childFidelity ?? "compact";
      attrs.fidelity = text(fidelity);
      if (node.type === "agent" && fidelity === "full") attrs.thread_id = text(id(str(attrs, "thread_id") ?? childThread ?? "__run__"));
    }
    for (const key of NODE_REF_ATTRS) {
      const ref = str(attrs, key);
      if (ref === undefined) continue;
      if (ref === childExit.id) {
        // a gate default to the exit ends the child; a retry target at the exit means no retry
        if (key === "human.default_choice") attrs[key] = text(house.id);
        else delete attrs[key];
        continue;
      }
      attrs[key] = text(id(ref));
    }
    parent.nodes.set(id(node.id), { ...node, id: id(node.id), attrs, scope: [house.id], localId: node.id });
  }

  for (const edge of child.edges) {
    if (!child.nodes.has(edge.from)) continue;
    const copy: WorkflowEdge = { ...edge, from: id(edge.from), to: edge.to === childExit.id ? house.id : id(edge.to) };
    if (edge.threadId !== undefined) copy.threadId = id(edge.threadId);
    parent.edges.push(copy);
  }

  const inputs: Record<string, string> = {};
  for (const [key, value] of Object.entries(house.attrs)) {
    if (key.startsWith("inputs.")) inputs[key.slice("inputs.".length)] = value.text;
  }
  const goal = str(child.attrs, "goal");
  parent.subflows!.set(house.id, {
    houseId: house.id,
    entry: id(childStart.id),
    name: child.name,
    ...(goal !== undefined ? { goal } : {}),
    inputs,
  });
}

/** House node of the delivery or update a node belongs to, or undefined */
export function innermostHouse(node: WorkflowNode): string | undefined {
  return node.scope?.at(-1);
}
