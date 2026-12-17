// The right side for what has no run yet: the plan of an autopilot pass, a pass, or a ticket's text.

import { type CliRenderer, MarkdownRenderable, ScrollBoxRenderable, StyledText, type SyntaxStyle, type TextChunk, TextRenderable, bold, fg } from "@opentui/core";
import { type AutoPass, DEFAULT_HOURS, DEFAULT_MAX_TICKETS, formatPass, heldTickets, planPass, someNumbers } from "../src/board/auto.ts";
import type { Ticket } from "../src/board/backlog.ts";
import type { RunState } from "../src/engine/types.ts";
import { clean } from "./text.ts";
import { C } from "./theme.ts";

/** A plan as it is drawn; AutoPreview (the daemon's word before a start) fits it, too */
export interface Plan {
  feature: string;
  maxTickets: number;
  hours: number;
  order: { number: string; title: string; workflow?: string }[];
  skipped: { number: string; title: string; reason: string }[];
  beyond: string[];
  from?: string;
  replaces?: { id: string; branch: string };
  only?: string[];
}

/** What a pass would run, worked out here so that it follows every check at once */
export function localPlan(tickets: readonly Ticket[], runs: readonly RunState[], passes: readonly AutoPass[], feature: string, checked: readonly string[]): Plan {
  const only = checked.length > 0 ? new Set(checked) : undefined;
  const { order, skipped } = planPass(tickets, feature, runs, Number.POSITIVE_INFINITY, heldTickets(passes), [], only);
  const maxTickets = only?.size ?? DEFAULT_MAX_TICKETS;
  return {
    feature, maxTickets, hours: DEFAULT_HOURS,
    order: order.slice(0, maxTickets),
    skipped: skipped.map((s) => ({ number: s.ticket.number, title: s.ticket.title, reason: s.reason })),
    beyond: order.slice(maxTickets).map((t) => t.number),
    ...(only ? { only: [...only] } : {}),
  };
}

export function planText(plan: Plan): StyledText {
  const out: TextChunk[] = [];
  const line = (...chunks: TextChunk[]) => out.push(...chunks, fg(C.text)("\n"));
  const n = plan.order.length;
  line(bold(fg(C.accent)(n === 0 ? "Nothing to run" : `${n} ticket${n === 1 ? "" : "s"}, one after another`)));
  line(fg(C.dim)(plan.only ? "only the checked ones" : "every ready ticket of the feature; space checks single ones"));
  line();
  for (const [i, t] of plan.order.entries()) {
    line(fg(C.accent)(`${String(i + 1).padStart(3)}  `), fg(C.dim)(`${t.number}  `), fg(C.text)(clean(t.title)), fg(C.dim)(t.workflow ? `  ${clean(t.workflow)}` : ""));
  }
  if (plan.skipped.length > 0) {
    line();
    line(fg(C.warn)("Not run"));
    for (const s of plan.skipped) line(fg(C.dim)(`     ${s.number}  ${clean(s.title)}: ${clean(s.reason)}`));
  }
  if (plan.beyond.length > 0) {
    line();
    line(fg(C.warn)(`Over the limit of ${plan.maxTickets}: ${someNumbers(plan.beyond)}`));
  }
  if (n > 0) {
    line();
    line(fg(C.dim)(`Onto a new branch auto/${clean(plan.feature)}-<date>${plan.from ? ` from ${clean(plan.from)}, which stays as it is` : ""}.`));
    line(fg(C.dim)(`Halts at the first failure, ends after ${plan.hours} h.`));
  }
  if (plan.replaces) line(fg(C.warn)(`Pass ${plan.replaces.id} merged no ticket: it is discarded first (its branch ${clean(plan.replaces.branch)} is deleted).`));
  return new StyledText(out);
}

export class PlanPane {
  readonly box: ScrollBoxRenderable;
  private readonly text: TextRenderable;
  private readonly markdown: MarkdownRenderable;
  private shown = "";

  constructor(renderer: CliRenderer, style: SyntaxStyle) {
    this.box = new ScrollBoxRenderable(renderer, { flexGrow: 1, flexBasis: 0, visible: false });
    this.text = new TextRenderable(renderer, { content: "", fg: C.text, width: "100%", marginTop: 1 });
    this.markdown = new MarkdownRenderable(renderer, { content: "", syntaxStyle: style, fg: C.text, width: "100%", marginTop: 1 });
    this.box.add(this.text);
    this.box.add(this.markdown);
  }

  /** key: what is shown; the same again changes nothing, another one starts at its top */
  private show(key: string, of: string, text: StyledText | string, markdown: string): void {
    if (key === this.shown) return;
    if (!this.shown.startsWith(`${of}\n`)) this.box.scrollTo(0);
    this.shown = key;
    this.text.visible = text !== "";
    this.text.content = text;
    this.markdown.visible = markdown !== "";
    this.markdown.content = markdown;
  }

  plan(plan: Plan): void {
    this.show(`plan ${plan.feature}\n${JSON.stringify(plan)}`, `plan ${plan.feature}`, planText(plan), "");
  }

  pass(pass: AutoPass): void {
    const text = clean(formatPass(pass).map((l) => l.replace(/^ {2}/, "")).join("\n"));
    this.show(`pass ${pass.id}\n${text}`, `pass ${pass.id}`, text, "");
  }

  ticket(ticket: Ticket): void {
    this.show(`ticket ${ticket.id}\n${ticket.text}`, `ticket ${ticket.id}`, "", clean(ticket.text));
  }
}
