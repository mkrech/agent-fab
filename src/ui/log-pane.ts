// The live log of a run: one renderable per entry, so a new line does not lay out the old ones again.
// Agent text is Markdown, everything else one coloured line or block. It follows its end until
// someone scrolls up.

import { type CliRenderer, MarkdownRenderable, type Renderable, type SyntaxStyle, TextAttributes, TextRenderable } from "@opentui/core";
import { MAX_LOG } from "../board/board.ts";
import type { LogEntry } from "../engine/types.ts";
import { c, sanitize } from "../tui/draw.ts";
import { styled } from "./ansi.ts";
import { ScrollPane } from "./scroll-pane.ts";
import { C } from "./theme.ts";

/** A log entry, or the heading where another stage begins */
type Line = Omit<LogEntry, "kind"> & { kind: LogEntry["kind"] | "stage" };

interface Shown {
  entry: Line;
  text: string;
  node: Renderable & { content: unknown };
}

export class LogPane extends ScrollPane {
  private shown: Shown[] = [];
  private readonly style: SyntaxStyle;

  constructor(renderer: CliRenderer, style: SyntaxStyle) {
    super(renderer, { follow: true });
    this.style = style;
  }

  /** Show these entries; keeps what is on the screen already */
  update(log: readonly LogEntry[]): void {
    const entries: Line[] = [];
    for (const entry of log.length > 0 ? log.slice(-MAX_LOG) : LogPane.empty) {
      const last = entries.at(-1)?.nodeId;
      // none above the first of a cut log: it would be another one with each new entry
      if (entry.nodeId && entry.nodeId !== last && (last !== undefined || log.length <= MAX_LOG)) entries.push({ ...entry, kind: "stage", text: entry.nodeId });
      entries.push(entry);
    }
    const gone = this.shown.findIndex((s) => s.entry.t === entries[0]?.t && s.entry.kind === entries[0]?.kind && s.text.slice(0, 40) === this.textOf(entries[0]!).slice(0, 40));
    for (const s of this.shown.splice(0, gone < 0 ? this.shown.length : gone)) s.node.destroyRecursively();
    for (const [i, entry] of entries.entries()) {
      const text = this.textOf(entry);
      const old = this.shown[i];
      if (old && old.entry.kind === entry.kind) {
        if (old.text !== text) old.node.content = entry.kind === "command" ? this.commandText(text) : text;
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

  private static empty: readonly LogEntry[] = [{ t: 0, nodeId: "", kind: "info", text: "No output yet. It appears as soon as the agent is working." }];

  private textOf(entry: Line): string {
    const raw = sanitize(entry.text);
    if (entry.kind === "command") {
      // a split entry starts with the line break that ended the one above it, which is already
      // drawn as the break between them; keep indentation and blank lines otherwise
      return raw.replace(/^\n/, "").replace(/\n+$/, "");
    }
    const text = raw.trim();
    // a call may have a whole script in it: one line says which
    const line = text.replace(/\s*\n\s*/g, " ⏎ ");
    if (entry.kind === "thinking") {
      const lines = text.split("\n");
      return (lines.length > 4 ? [`… ${lines.length - 4} lines of thinking`, ...lines.slice(-4)] : lines).join("\n");
    }
    if (entry.kind === "tool") return `▸ ${line}`;
    if (entry.kind === "tool_end") return `  ${line}`;
    if (entry.kind === "stage") return `── ${text} ${"─".repeat(200)}`;
    if (entry.kind === "info") return `• ${text}`;
    return text;
  }

  private create(entry: Line, text: string): Shown["node"] {
    if (entry.kind === "text") {
      return new MarkdownRenderable(this.renderer, { content: text, syntaxStyle: this.style, fg: C.text, width: "100%", marginTop: 1, marginBottom: 1 });
    }
    if (entry.kind === "stage") return new TextRenderable(this.renderer, { content: text, fg: C.magenta, width: "100%", height: 1, marginTop: 1, wrapMode: "none" });
    // the prompt line of a command stands out from its output
    if (entry.kind === "command") return new TextRenderable(this.renderer, { content: this.commandText(text), width: "100%" });
    const fg = { thinking: C.dim, tool: C.accent, tool_end: text.trimStart().startsWith("✗") ? C.err : C.dim, user: C.magenta, error: C.err, info: C.dim }[entry.kind];
    if (entry.kind === "thinking") return new TextRenderable(this.renderer, { content: text, fg, attributes: TextAttributes.ITALIC | TextAttributes.DIM, width: "100%", paddingLeft: 2 });
    const oneLine = entry.kind === "tool" || entry.kind === "tool_end" ? ({ height: 1, wrapMode: "none", truncate: true } as const) : {};
    return new TextRenderable(this.renderer, { content: text, fg, width: "100%", ...oneLine });
  }

  private commandText(text: string) {
    return styled(text.split("\n").map((l) => (l.startsWith("$ ") ? c.yellow(l) : c.gray(l))));
  }
}
