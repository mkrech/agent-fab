// Workflows inside workflows, both expanded into the graph at load time:
//
// - import (Fabro: `validate [import="./validate.dot"]`): another workflow file as a building block.
//   Its nodes get the prefix "<placeholder>." and become ordinary nodes of the graph; edges into the
//   placeholder lead to the building block's first step, its exit leads back to the placeholder,
//   which passes the outcome of the last step on to its own edges. No boundary at run time.
// - the delivery as PR/MR (lib/deliver-pr.dot) and the update (lib/update.dot), which agent-fab
//   attaches to the workflow a run starts. Their nodes get the prefix "<house>/"; nothing leads into
//   them, the runner enters them for p, u and pull_request=true, and their end ends the run.
//
// Copied nodes keep their own graph's defaults (fidelity, threads, visit and retry limits,
// stylesheet, agent, pi resources). Embedding a workflow with its own run-time boundary
// (shape=house) is no longer supported since 0.8.0.

import type { Attrs } from "../dot/parse.ts";
import { labelNodes, renameLabelNodes } from "./condition.ts";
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
  ["agent", "agent"],
];

/** Node attributes that name another node of the same graph */
const NODE_REF_ATTRS = ["retry_target", "fallback_retry_target", "human.default_choice"];

const text = (value: string) => ({ text: value, quoted: true });

/** How a child's nodes are copied: their IDs, the node its exit leads to, defaults from that node */
interface CopyOptions {
  id: (childId: string) => string;
  /** Node the child's exit becomes */
  end: string;
  /** Attributes the copied LLM nodes take when they do not set them (import placeholder) */
  defaults?: Attrs;
  /** Classes added to every copied node */
  classes?: string[];
  /** House node of an attached delivery or update */
  scope?: string;
  /** Leave out the child's start and send references to it here (an import starts at the child's first step) */
  start?: string;
  /** Line for the copied nodes and edges in diagnostics (an import: the placeholder's line in the parent file) */
  line?: number;
}

/** Copy the nodes and edges of `child` into `parent` (without its exit) */
function copyChild(parent: Workflow, child: Workflow, opts: CopyOptions): void {
  const { id } = opts;
  const childExit = [...child.nodes.values()].find((n) => n.type === "exit")!;
  const childStart = [...child.nodes.values()].find((n) => n.type === "start")!;
  const skip = (node: WorkflowNode) => node === childExit || (opts.start !== undefined && node === childStart);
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
  const defaults = opts.defaults ?? {};

  for (const node of child.nodes.values()) {
    if (skip(node)) continue;
    const attrs: Attrs = { ...node.attrs };
    const llm = node.type === "agent" || node.type === "prompt";
    for (const [key, value] of Object.entries(defaults)) {
      // a thread is shared by agent nodes only; prompt nodes always run in a session of their own
      const applies = key === "thread_id" ? node.type === "agent" : llm;
      if (applies && attrs[key] === undefined) attrs[key] = value;
    }
    for (const [graphKey, nodeKey] of NODE_DEFAULTS) {
      const v = child.attrs[graphKey];
      if (v !== undefined && attrs[nodeKey] === undefined) attrs[nodeKey] = v;
    }
    const style = resolveStyle(sheet, { id: node.id, shape: node.shape, classes: node.classes });
    for (const key of ["model", "provider", "reasoning_effort"]) {
      if (attrs[key] === undefined && style[key] !== undefined) attrs[key] = text(style[key]!);
    }
    // Copied nodes keep their own fidelity and threads; they share a session with the parent only
    // through a thread_id the import placeholder gives them
    if (llm) {
      const fidelity = str(attrs, "fidelity") ?? childFidelity ?? "compact";
      attrs.fidelity = text(fidelity);
      if (node.type === "agent" && fidelity === "full" && str(node.attrs, "thread_id") === undefined && defaults.thread_id === undefined) {
        attrs.thread_id = text(id(childThread ?? "__run__"));
      } else if (str(node.attrs, "thread_id") !== undefined) {
        attrs.thread_id = text(id(str(node.attrs, "thread_id")!));
      }
    }
    for (const key of NODE_REF_ATTRS) {
      const ref = str(attrs, key);
      if (ref === undefined) continue;
      if (opts.start !== undefined && ref === childStart.id) {
        attrs[key] = text(opts.start);
        continue;
      }
      if (ref === childExit.id) {
        // a gate default to the exit ends the child; a retry target at the exit means no retry
        if (key === "human.default_choice") attrs[key] = text(opts.end);
        else delete attrs[key];
        continue;
      }
      attrs[key] = text(id(ref));
    }
    const copy: WorkflowNode = {
      ...node,
      id: id(node.id),
      attrs,
      classes: [...new Set([...node.classes, ...(opts.classes ?? [])])],
      localId: node.localId ?? node.id,
      ...(opts.line !== undefined ? { line: opts.line } : {}),
    };
    if (opts.scope) copy.scope = [opts.scope];
    parent.nodes.set(copy.id, copy);
  }

  for (const edge of child.edges) {
    const from = child.nodes.get(edge.from);
    if (!from || skip(from)) continue;
    const copy: WorkflowEdge = { ...edge, from: id(edge.from), to: edge.to === childExit.id ? opts.end : id(edge.to) };
    if (opts.line !== undefined) copy.line = opts.line;
    if (edge.threadId !== undefined) copy.threadId = id(edge.threadId);
    if (edge.condition && labelNodes(edge.condition).length > 0) {
      copy.condition = renameLabelNodes(edge.condition, id);
      copy.conditionText = edge.conditionText!.replace(/(\binternal\.label\.)([\w.-]+)/g, (_, prefix: string, node: string) => prefix + id(node));
    }
    parent.edges.push(copy);
  }
}

/** Expand `child` into `parent` at the (already added) house node of the delivery or update */
export function inlineSubflow(parent: Workflow, house: WorkflowNode, child: Workflow): void {
  parent.subflows ??= new Map();
  const childStart = [...child.nodes.values()].find((n) => n.type === "start");
  if (!childStart || ![...child.nodes.values()].some((n) => n.type === "exit")) return; // validate reported it
  const id = (childId: string) => `${house.id}/${childId}`;
  copyChild(parent, child, { id, end: house.id, scope: house.id });
  const inputs: Record<string, string> = {};
  for (const [key, value] of Object.entries(house.attrs)) {
    if (key.startsWith("inputs.")) inputs[key.slice("inputs.".length)] = value.text;
  }
  const goal = str(child.attrs, "goal");
  parent.subflows.set(house.id, {
    houseId: house.id,
    entry: id(childStart.id),
    name: child.name,
    ...(goal !== undefined ? { goal } : {}),
    inputs,
  });
}

/** Attributes of an import placeholder that the imported agent and prompt nodes take as defaults */
export const IMPORT_DEFAULTS = ["model", "provider", "reasoning_effort", "fidelity", "max_retries", "thread_id", "agent"];
/** All attributes an import placeholder may have */
export const IMPORT_ATTRS = new Set(["import", "label", "shape", "class", ...IMPORT_DEFAULTS]);

/**
 * Expand an imported workflow at `placeholder`: edges into it lead to the child's first step, the
 * child's exit leads back to it, and it passes the last step's outcome on (a conditional node
 * without conditions of its own). Returns an error message, or undefined.
 */
export function importWorkflow(parent: Workflow, placeholder: WorkflowNode, child: Workflow): string | undefined {
  const childStart = [...child.nodes.values()].find((n) => n.type === "start")!;
  const first = child.edges.filter((e) => e.from === childStart.id);
  if (first.length !== 1 || first[0]!.conditionText || child.nodes.get(first[0]!.to)?.type === "exit") {
    return "the imported workflow must lead from its start to its first step with one plain edge";
  }
  const id = (childId: string) => `${placeholder.id}.${childId}`;
  const clash = [...child.nodes.keys()].map(id).find((x) => parent.nodes.has(x));
  if (clash) return `node "${clash}" exists already`;
  const defaults: Attrs = {};
  for (const key of IMPORT_DEFAULTS) if (placeholder.attrs[key] !== undefined) defaults[key] = placeholder.attrs[key]!;
  const entry = id(first[0]!.to);
  // the parent's edges and references into the placeholder lead to the first step
  for (const edge of parent.edges) if (edge.to === placeholder.id) edge.to = entry;
  for (const node of parent.nodes.values()) {
    for (const key of NODE_REF_ATTRS) if (str(node.attrs, key) === placeholder.id) node.attrs[key] = text(entry);
  }
  for (const key of ["retry_target", "fallback_retry_target"]) if (str(parent.attrs, key) === placeholder.id) parent.attrs[key] = text(entry);
  copyChild(parent, child, {
    id, end: placeholder.id, defaults, classes: [...placeholder.classes, placeholder.id], start: entry, line: placeholder.line,
  });
  return undefined;
}

/** House node of the delivery or update a node belongs to, or undefined */
export function innermostHouse(node: WorkflowNode): string | undefined {
  return node.scope?.at(-1);
}
