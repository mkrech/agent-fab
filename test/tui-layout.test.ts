// The layout of src/tui/: a small core, a module per view, and the modules never import the core.

import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

const dir = join(import.meta.dirname, "../src/tui");
const files = readdirSync(dir).filter((file) => file.endsWith(".ts"));
const read = (file: string) => readFileSync(join(dir, file), "utf8");
const lines = (text: string) => text.replace(/\n$/, "").split("\n").length;

describe("the layout of the board's TUI", () => {
  it("keeps app.ts below 600 lines", () => {
    assert.ok(lines(read("app.ts")) < 600, `app.ts has ${lines(read("app.ts"))} lines`);
  });

  it("keeps every module below 601 lines (dialogs.ts predates the split)", () => {
    for (const file of files) {
      if (file === "dialogs.ts") continue;
      assert.ok(lines(read(file)) <= 600, `${file} has ${lines(read(file))} lines`);
    }
  });

  it("has no view module import app.ts", () => {
    for (const file of files) {
      if (file === "app.ts") continue;
      const text = read(file);
      assert.doesNotMatch(text, /(?:from|import\()\s*["'][^"']*app(?:\.ts)?["']/, `${file} imports app.ts`);
    }
  });
});
