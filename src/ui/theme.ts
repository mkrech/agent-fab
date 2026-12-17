import { type CliRenderer, SyntaxStyle } from "@opentui/core";

export const C = {
  text: "#d8dee9", dim: "#7b8494", accent: "#88c0d0", ok: "#a3be8c", warn: "#ebcb8b", err: "#e0707a", magenta: "#c895bf", line: "#4a5467", sel: "#2e3846",
  addedBg: "#1f3328", removedBg: "#3b2329",
};

/** Colours of Markdown and code, by tree-sitter capture name */
export function syntaxStyle(renderer: CliRenderer): SyntaxStyle {
  return SyntaxStyle.fromStyles(
    {
      default: { fg: C.text },
      keyword: { fg: "#81a1c1" },
      string: { fg: C.ok },
      number: { fg: C.magenta },
      boolean: { fg: C.magenta },
      constant: { fg: C.magenta },
      comment: { fg: C.dim, italic: true },
      function: { fg: C.accent },
      type: { fg: C.warn },
      property: { fg: "#9fc1e0" },
      "markup.heading": { fg: C.accent, bold: true },
      "markup.strong": { bold: true },
      "markup.italic": { italic: true },
      "markup.raw": { fg: C.ok },
      "markup.link": { fg: C.accent, underline: true },
      "markup.list": { fg: C.accent },
    },
    renderer.nativeScene,
  );
}
