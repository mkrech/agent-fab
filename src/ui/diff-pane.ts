// The diff of a run: file after file, side by side or unified, in colours.

import { type CliRenderer, DiffRenderable, type SyntaxStyle, TextRenderable, pathToFiletype } from "@opentui/core";
import { sanitize } from "../tui/draw.ts";
import { ScrollPane } from "./scroll-pane.ts";
import { type FileDiff, splitDiff } from "./text.ts";
import { C } from "./theme.ts";

/** Longer files (lockfiles, generated code) show without syntax colours, which would make scrolling slow */
const MAX_COLOURED = 10_000;
/** What goes beyond this is only named: it would take the board seconds to open */
const MAX_LINES = 100_000;
/** Below this width two columns have no room */
const SPLIT_WIDTH = 120;

export class DiffPane extends ScrollPane {
  private readonly parts: DiffRenderable[] = [];
  private readonly titles: TextRenderable[] = [];
  private view: "unified" | "split";

  constructor(renderer: CliRenderer, style: SyntaxStyle, diff: string) {
    super(renderer, { follow: false });
    this.view = renderer.width >= SPLIT_WIDTH ? "split" : "unified";
    const { head, files } = splitDiff(diff);
    // the overview of git: which files, and how much in each
    if (head || files.length === 0) this.line(sanitize(head) || "(no changes)", C.dim);
    let total = 0;
    for (const file of files) {
      const lines = file.patch.split("\n").length;
      const skip = !file.hunks || total + lines > MAX_LINES;
      this.titles.push(this.line(`${sanitize(file.path)}  +${file.added} −${file.removed}${!file.hunks ? "  (no lines to show)" : skip ? `  (${lines} lines, too long to show)` : ""}`, C.accent));
      if (skip) continue;
      total += lines;
      this.add(file, style, lines <= MAX_COLOURED);
    }
  }

  private line(content: string, fg: string): TextRenderable {
    const text = new TextRenderable(this.renderer, { content, fg, width: "100%", marginTop: this.box.getChildren().length > 0 ? 1 : 0, flexShrink: 0 });
    this.box.add(text);
    return text;
  }

  private add(file: FileDiff, style: SyntaxStyle, coloured: boolean): void {
    const filetype = coloured ? pathToFiletype(file.path) : undefined;
    const part = new DiffRenderable(this.renderer, {
      diff: sanitize(file.patch), view: this.view, wrapMode: "word", showLineNumbers: true, syntaxStyle: style, fg: C.text, width: "100%", flexShrink: 0,
      addedBg: C.addedBg, removedBg: C.removedBg, lineNumberFg: C.dim, ...(filetype ? { filetype } : {}),
    });
    this.parts.push(part);
    this.box.add(part);
  }

  toggleSplit(): void {
    this.view = this.view === "split" ? "unified" : "split";
    for (const p of this.parts) p.view = this.view;
  }

  toFile(direction: 1 | -1): void {
    const top = this.box.viewport.y;
    const at = this.titles.map((t) => t.y - top);
    const target = direction > 0 ? at.find((y) => y > 0) : at.findLast((y) => y < 0);
    if (target !== undefined) this.box.scrollBy(target);
    // above the first file is the overview
    else if (direction < 0) this.box.scrollTo(0);
  }
}
