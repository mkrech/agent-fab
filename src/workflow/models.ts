// Which models a workflow uses: the (agent, provider, model) triples of its agent and prompt nodes,
// resolved like WorkflowRunner.resolveModel does (node attributes before the stylesheet).
// Used by the model check before a run starts and by the sandbox's network rules.

import { type Workflow, agentOf, graphAttrs, str } from "./model.ts";
import { parseStylesheet, resolveStyle, type StyleRule } from "./stylesheet.ts";
import { render, type TemplateScope } from "./template.ts";

export interface ModelRef {
  /** Agent backend (agent attribute); undefined: the default */
  agent?: string;
  provider?: string;
  model?: string;
}

export function modelKey(ref: ModelRef): string {
  return `${ref.agent ?? ""}:${ref.provider ?? ""}/${ref.model ?? ""}`;
}

/** "kiro/claude-sonnet-5-5", "pi default model"; the agent is named when it is not the default */
export function describeModel(ref: ModelRef, defaultAgent?: string): string {
  const agent = ref.agent ?? defaultAgent;
  if (!ref.provider && !ref.model) return agent ? `${agent} default model` : "default model";
  const model = [ref.provider, ref.model].filter(Boolean).join("/");
  return ref.agent && ref.agent !== defaultAgent ? `${ref.agent}: ${model}` : model;
}

export interface WorkflowModelsOptions {
  /** Include the attached delivery and update too, not only the nodes a run reaches from its start */
  includeScoped?: boolean;
}

/**
 * Distinct models of the nodes a run reaches from its start. The attached delivery and update are
 * left out unless `includeScoped` is set (they only run later, on p/u or with pull_request=true).
 */
export function workflowModels(workflow: Workflow, scope: TemplateScope, options: WorkflowModelsOptions = {}): ModelRef[] {
  let sheet: StyleRule[] = [];
  const source = str(workflow.attrs, "model_stylesheet");
  if (source) {
    try {
      sheet = parseStylesheet(render(source, scope));
    } catch {
      // the runner reports a broken stylesheet; here the nodes count without it
    }
  }
  const seen = new Map<string, ModelRef>();
  for (const node of workflow.nodes.values()) {
    if (node.type !== "agent" && node.type !== "prompt") continue;
    if (node.scope && !options.includeScoped) continue;
    const style = node.scope ? {} : resolveStyle(sheet, { id: node.id, shape: node.shape, classes: node.classes });
    const model = str(node.attrs, "model") ?? style.model;
    const provider = str(node.attrs, "provider") ?? style.provider;
    const agent = agentOf(node.attrs, graphAttrs(workflow, node));
    const ref: ModelRef = { ...(agent ? { agent } : {}), ...(provider ? { provider } : {}), ...(model ? { model } : {}) };
    seen.set(modelKey(ref), ref);
  }
  return [...seen.values()];
}
