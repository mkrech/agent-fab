// The diff of a run, full screen: file after file, side by side or unified.

import { BoxRenderable, type CliRenderer, DiffRenderable, type KeyEvent, ScrollBoxRenderable, type SyntaxStyle, TextRenderable, pathToFiletype } from "@opentui/core";
import { type FileDiff, clean, splitDiff } from "./text.ts";
import { C } from "./theme.ts";

/** Longer files and diffs (lockfiles, generated code) are only named: laying them out would block the board */
const MAX_FILE_LINES = 2000;
const MAX_LINES = 12_000;
/** Below this width two columns have no room */
const SPLIT_WIDTH = 120;

export class DiffView {
  readonly box: BoxRenderable;
  private readonly scroll: ScrollBoxRenderable;
  private readonly parts: DiffRenderable[] = [];
  private readonly titles: TextRenderable[] = [];
  private view: "unified" | "split";
  private readonly renderer: CliRenderer;

  constructor(renderer: CliRenderer, style: SyntaxStyle, title: string, diff: string) {
    this.renderer = renderer;
    this.view = renderer.width >= SPLIT_WIDTH ? "split" : "unified";
    this.box = new BoxRenderable(renderer, { flexGrow: 1, flexBasis: 0, border: true, borderStyle: "rounded", borderColor: C.accent, title: ` Diff · ${title} ` });
    this.scroll = new ScrollBoxRenderable(renderer, { flexGrow: 1, flexBasis: 0 });
    this.box.add(this.scroll);
    const { head, files } = splitDiff(diff);
    if (files.length === 0) this.line(clean(head) || "(no changes)", C.dim);
    let total = 0;
    for (const file of files) {
      const lines = file.patch.split("\n").length;
      const skip = !file.hunks || lines > MAX_FILE_LINES || total + lines > MAX_LINES;
      this.titles.push(this.line(`${clean(file.path)}  +${file.added} −${file.removed}${!file.hunks ? "  (no lines to show)" : skip ? `  (${lines} lines, too long to show)` : ""}`, C.accent));
      if (skip) continue;
      total += lines;
      this.add(file, style);
    }
  }

  private line(content: string, fg: string): TextRenderable {
    const text = new TextRenderable(this.renderer, { content, fg, width: "100%", marginTop: 1, flexShrink: 0 });
    this.scroll.add(text);
    return text;
  }

  private add(file: FileDiff, style: SyntaxStyle): void {
    const filetype = pathToFiletype(file.path);
    const part = new DiffRenderable(this.renderer, {
      diff: clean(file.patch), view: this.view, wrapMode: "word", showLineNumbers: true, syntaxStyle: style, fg: C.text, width: "100%", flexShrink: 0,
      addedBg: C.addedBg, removedBg: C.removedBg, lineNumberFg: C.dim, ...(filetype ? { filetype } : {}),
    });
    this.parts.push(part);
    this.scroll.add(part);
  }

  get hint(): string {
    return `↑↓ scroll   space/b page   n/p file   g/G top/end   v ${this.view === "split" ? "unified" : "side by side"}   q back`;
  }

  /** true: the key was for the diff */
  handleKey(key: KeyEvent): boolean {
    const page = Math.max(1, this.scroll.viewport.height - 2);
    const step = { up: -1, k: -1, down: 1, j: 1, pageup: -page, b: -page, pagedown: page, space: page }[key.name];
    if (key.name === "v") {
      this.view = this.view === "split" ? "unified" : "split";
      for (const p of this.parts) p.view = this.view;
    } else if (key.name === "home" || (key.name === "g" && !key.shift)) this.scroll.scrollTo(0);
    else if (key.name === "end" || key.name === "g") this.scroll.scrollTo(this.scroll.scrollHeight);
    else if (key.name === "n" || key.name === "p") this.toFile(key.name === "n" ? 1 : -1);
    else if (step !== undefined) this.scroll.scrollBy(step);
    else return false;
    return true;
  }

  private toFile(direction: 1 | -1): void {
    const top = this.scroll.viewport.y;
    const at = this.titles.map((t) => t.y - top);
    const target = direction > 0 ? at.find((y) => y > 0) : at.findLast((y) => y < 0);
    if (target !== undefined) this.scroll.scrollBy(target);
  }
}
