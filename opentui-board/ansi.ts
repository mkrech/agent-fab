// The default board draws its lines as text with SGR colours (src/tui/draw.ts); this turns them into
// OpenTUI's styled text, so that both boards draw the same list. Every other sequence is dropped.

import { RGBA, StyledText, type TextChunk, createTextAttributes } from "@opentui/core";
import { clean } from "./text.ts";

const SGR = new RegExp(`${String.fromCharCode(27)}\\[([0-9;]*)m`);

interface Style {
  fg?: RGBA;
  bg?: RGBA;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  inverse?: boolean;
}

function apply(style: Style, codes: number[]): Style {
  let next = { ...style };
  for (let i = 0; i < codes.length; i++) {
    const code = codes[i];
    if (code === 0) next = {};
    else if (code === 1) next.bold = true;
    else if (code === 2) next.dim = true;
    else if (code === 3) next.italic = true;
    else if (code === 7) next.inverse = true;
    else if ((code === 38 || code === 48) && codes[i + 1] === 5) {
      next[code === 38 ? "fg" : "bg"] = RGBA.fromIndex(Math.min(255, codes[i + 2] ?? 0));
      i += 2;
    }
  }
  return next;
}

export function styled(lines: readonly string[]): StyledText {
  const chunks: TextChunk[] = [];
  for (const [n, line] of lines.entries()) {
    if (n > 0) chunks.push({ __isChunk: true, text: "\n" });
    let style: Style = {};
    // text, codes, text, codes, …
    for (const [i, part] of line.split(SGR).entries()) {
      if (i % 2 === 1) {
        style = apply(style, part.split(";").map(Number));
        continue;
      }
      const text = clean(part).replaceAll("\n", " ");
      if (!text) continue;
      const { fg, bg, ...attributes } = style;
      chunks.push({ __isChunk: true, text, ...(fg ? { fg } : {}), ...(bg ? { bg } : {}), attributes: createTextAttributes(attributes) });
    }
  }
  return new StyledText(chunks);
}
