// The diff of a run: file after file, side by side or unified, in colours.

import { type CliRenderer, DiffRenderable, ScrollBoxRenderable, type SyntaxStyle, TextRenderable, pathToFiletype } from "@opentui/core";
import type { Pane } from "../tui/app.ts";
import { type FileDiff, clean, splitDiff } from "./text.ts";
import { C } from "./theme.ts";

/** Longer files (lockfiles, generated code) show without syntax colours, which would make scrolling slow */
const MAX_COLOURED = 10_000;
/** What goes beyond this is only named: it would take the board seconds to open */
const MAX_LINES = 100_000;
/** Below this width two columns have no room */
const SPLIT_WIDTH = 120;

export class DiffPane implements Pane {
  readonly box: ScrollBoxRenderable;
  private readonly parts: DiffRenderable[] = [];
  private readonly titles: TextRenderable[] = [];
  private view: "unified" | "split";
  private readonly renderer: CliRenderer;

  constructor(renderer: CliRenderer, style: SyntaxStyle, diff: string) {
    this.renderer = renderer;
    this.view = renderer.width >= SPLIT_WIDTH ? "split" : "unified";
    this.box = new ScrollBoxRenderable(renderer, { width: "100%", height: "100%" });
    const { head, files } = splitDiff(diff);
    // the overview of git: which files, and how much in each
    if (head || files.length === 0) this.line(clean(head) || "(no changes)", C.dim);
    let total = 0;
    for (const file of files) {
      const lines = file.patch.split("\n").length;
      const skip = !file.hunks || total + lines > MAX_LINES;
      this.titles.push(this.line(`${clean(file.path)}  +${file.added} −${file.removed}${!file.hunks ? "  (no lines to show)" : skip ? `  (${lines} lines, too long to show)` : ""}`, C.accent));
      if (skip) continue;
      total += lines;
      this.add(file, style, lines <= MAX_COLOURED);
    }
  }

  private line(content: string, fg: string): TextRenderable {
    const text = new TextRenderable(this.renderer, { content, fg, width: "100%", marginTop: 1, flexShrink: 0 });
    this.box.add(text);
    return text;
  }

  private add(file: FileDiff, style: SyntaxStyle, coloured: boolean): void {
    const filetype = coloured ? pathToFiletype(file.path) : undefined;
    const part = new DiffRenderable(this.renderer, {
      diff: clean(file.patch), view: this.view, wrapMode: "word", showLineNumbers: true, syntaxStyle: style, fg: C.text, width: "100%", flexShrink: 0,
      addedBg: C.addedBg, removedBg: C.removedBg, lineNumberFg: C.dim, ...(filetype ? { filetype } : {}),
    });
    this.parts.push(part);
    this.box.add(part);
  }

  get page(): number {
    return Math.max(1, this.box.viewport.height - 2);
  }

  get below(): number {
    return Math.max(0, this.box.scrollHeight - this.box.scrollTop - this.box.viewport.height);
  }

  scrollBy(lines: number): void {
    this.box.scrollBy(lines);
  }

  scrollTo(edge: "start" | "end"): void {
    this.box.scrollTo(edge === "start" ? 0 : this.box.scrollHeight);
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
  }
}
