// The list of the default board (renderList in src/tui/list-view.ts), drawn line for line as there;
// the mouse selects and opens. The keys below it are the board's own.

import { type CliRenderer, TextRenderable } from "@opentui/core";
import { type ListModel, listHeader, renderList, rowWindow } from "../src/tui/list-view.ts";
import { styled } from "./ansi.ts";
import { C } from "./theme.ts";

export interface ListEvents {
  /** A click on a line */
  click: (index: number) => void;
  /** The wheel: lines to move the selection by */
  wheel: (step: 1 | -1) => void;
}

export class ListPane {
  readonly box: TextRenderable;
  private shown = "";
  /** Where the lines of the rows are, for the mouse */
  private top = 0;
  private range: [number, number] = [0, 0];

  constructor(renderer: CliRenderer, events: ListEvents) {
    this.box = new TextRenderable(renderer, {
      content: "", fg: C.text, wrapMode: "none", flexShrink: 0, height: "100%", selectable: false,
      onMouseDown: (event) => {
        const index = this.range[0] + event.y - this.box.y - this.top;
        if (index >= this.range[0] && index < this.range[1]) events.click(index);
      },
      onMouseScroll: (event) => {
        if (event.scroll?.direction === "up") events.wheel(-1);
        else if (event.scroll?.direction === "down") events.wheel(1);
      },
    });
  }

  update(model: Omit<ListModel, "keys">, width: number, height: number): void {
    this.box.width = width;
    // its last line is the keys', which are in the board's footer: a line more, and that one cut
    const lines = renderList({ ...model, keys: "" }, width, height + 1).slice(0, height);
    const text = lines.join("\n");
    if (text === this.shown) return;
    this.shown = text;
    const head = listHeader(model, width, height + 1).length + 1;
    this.range = rowWindow(model.rows.length, Math.max(0, model.selected), Math.max(1, height + 1 - head - 4));
    this.top = head + (this.range[0] > 0 ? 1 : 0);
    this.box.content = styled(lines);
  }

  /** Lines of the list that fit on the screen */
  get page(): number {
    return Math.max(1, this.range[1] - this.range[0] - 1);
  }
}
