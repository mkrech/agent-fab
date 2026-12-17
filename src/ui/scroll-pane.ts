// What the live log and the diff have in common: a box that scrolls.

import { type CliRenderer, ScrollBoxRenderable } from "@opentui/core";

export class ScrollPane {
  readonly box: ScrollBoxRenderable;
  protected readonly renderer: CliRenderer;

  constructor(renderer: CliRenderer, options: { follow: boolean }) {
    this.renderer = renderer;
    this.box = new ScrollBoxRenderable(renderer, { width: "100%", height: "100%", ...(options.follow ? { stickyScroll: true, stickyStart: "bottom" } : {}) });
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
}
