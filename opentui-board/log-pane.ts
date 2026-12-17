// The live log of a run: one renderable per entry, so a new line does not lay out the old ones again.
// Agent text is Markdown, everything else one coloured line or block.

import { type CliRenderer, MarkdownRenderable, type Renderable, ScrollBoxRenderable, type SyntaxStyle, TextRenderable } from "@opentui/core";
import type { LogEntry } from "../src/engine/types.ts";
import { clean } from "./text.ts";
import { C } from "./theme.ts";

/** The last entries only: each is laid out, and the watch view of a long run has thousands */
const MAX_SHOWN = 300;

/** A log entry, or the heading where another stage begins */
type Line = Omit<LogEntry, "kind"> & { kind: LogEntry["kind"] | "stage" };

interface Shown {
  entry: Line;
  text: string;
  node: Renderable & { content: unknown };
}

export class LogPane {
  readonly box: ScrollBoxRenderable;
  private shown: Shown[] = [];
  private readonly renderer: CliRenderer;
  private readonly style: SyntaxStyle;

  constructor(renderer: CliRenderer, style: SyntaxStyle) {
    this.renderer = renderer;
    this.style = style;
    this.box = new ScrollBoxRenderable(renderer, { flexGrow: 1, flexBasis: 0, stickyScroll: true, stickyStart: "bottom" });
  }

  /** Show these entries; keeps what is on the screen already */
  update(log: readonly LogEntry[]): void {
    const entries: Line[] = [];
    for (const entry of log.slice(-MAX_SHOWN)) {
      const last = entries.at(-1)?.nodeId;
      if (entry.nodeId && entry.nodeId !== last) entries.push({ ...entry, kind: "stage", text: entry.nodeId });
      entries.push(entry);
    }
    const gone = this.shown.findIndex((s) => s.entry.t === entries[0]?.t && s.entry.kind === entries[0]?.kind && s.text.slice(0, 40) === this.textOf(entries[0]!).slice(0, 40));
    for (const s of this.shown.splice(0, gone < 0 ? this.shown.length : gone)) s.node.destroyRecursively();
    for (const [i, entry] of entries.entries()) {
      const text = this.textOf(entry);
      const old = this.shown[i];
      if (old && old.entry.kind === entry.kind) {
        if (old.text !== text) old.node.content = text;
        this.shown[i] = { entry, text, node: old.node };
        continue;
      }
      for (const s of this.shown.splice(i)) s.node.destroyRecursively();
      const node = this.create(entry, text);
      this.shown.push({ entry, text, node });
      this.box.add(node);
    }
    for (const s of this.shown.splice(entries.length)) s.node.destroyRecursively();
  }

  clear(): void {
    this.update([]);
  }

  private textOf(entry: Line): string {
    const text = clean(entry.text).trim();
    if (entry.kind === "thinking") {
      const lines = text.split("\n");
      return (lines.length > 4 ? [`… ${lines.length - 4} lines of thinking`, ...lines.slice(-4)] : lines).join("\n");
    }
    if (entry.kind === "tool") return `▸ ${text}`;
    if (entry.kind === "tool_end") return `  ${text}`;
    if (entry.kind === "stage") return `── ${text} ${"─".repeat(200)}`;
    if (entry.kind === "info") return `• ${text}`;
    return text;
  }

  private create(entry: Line, text: string): Shown["node"] {
    if (entry.kind === "text") {
      return new MarkdownRenderable(this.renderer, { content: text, syntaxStyle: this.style, fg: C.text, width: "100%", marginTop: 1, marginBottom: 1 });
    }
    if (entry.kind === "stage") return new TextRenderable(this.renderer, { content: text, fg: C.magenta, width: "100%", height: 1, marginTop: 1, wrapMode: "none" });
    const fg = { thinking: C.dim, tool: C.accent, tool_end: text.trimStart().startsWith("✗") ? C.err : C.dim, command: C.dim, user: C.magenta, error: C.err, info: C.dim }[entry.kind];
    return new TextRenderable(this.renderer, { content: text, fg, width: "100%" });
  }
}
