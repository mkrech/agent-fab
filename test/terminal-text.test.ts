// Text on the terminal without a terminal library: widths, cutting and wrapping with colours, the
// text field, the keys.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { c, sanitize } from "../src/tui/draw.ts";
import { Input } from "../src/tui/input.ts";
import { keyData, matchesKey } from "../src/tui/keys.ts";
import { sliceByColumn, stripTerminalSequences, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "../src/tui/terminal-text.ts";

describe("visibleWidth", () => {
  it("counts cells, not characters", () => {
    for (const [text, width] of [["abc", 3], ["日本", 4], ["é", 1], ["e\u0301", 1], ["👍🏽", 2], ["👩‍💻", 2], ["⏎ ↑ ▶ ●", 7], ["✓✗", 2], ["", 0]] as const) assert.equal(visibleWidth(text), width, text);
    assert.equal(visibleWidth(`${c.red("ab")}\u001b]8;;https://x.test\u0007link\u001b]8;;\u0007`), 6);
  });
});

describe("cutting", () => {
  it("cuts to the width with an ellipsis and keeps the colours", () => {
    assert.equal(truncateToWidth("abcdef", 4), "abc…");
    assert.equal(truncateToWidth("ab", 4, "…", true), "ab  ");
    assert.equal(truncateToWidth(c.red("abcdef"), 4), `${c.red("abc")}…`);
    assert.equal(truncateToWidth("日本語", 4), "日 …", "half a wide character is a blank");
  });

  it("slices by columns, coloured as in the whole line", () => {
    const line = `${c.red("abc")}${c.green("def")}`;
    assert.equal(stripTerminalSequences(sliceByColumn(line, 2, 2)), "cd");
    assert.match(sliceByColumn(line, 4, 2), /78m.*ef/);
    assert.equal(sliceByColumn("日本語", 1, 4), " 本 ");
  });
});

describe("wrapping", () => {
  const plain = (text: string, width: number) => wrapTextWithAnsi(text, width).map((l) => stripTerminalSequences(l).trimEnd());

  it("breaks at blanks, and a word that is too long anywhere", () => {
    assert.deepEqual(plain("one two three four", 9), ["one two", "three", "four"]);
    assert.deepEqual(plain("a verylongword b", 6), ["a", "verylo", "ngword", "b"]);
    assert.deepEqual(plain("  indented text here", 12), ["  indented", "text here"]);
    assert.deepEqual(plain("日本語 日本", 6), ["日本語", "日本"]);
  });

  it("goes on with the colour in the next line, and ends it in each", () => {
    const lines = wrapTextWithAnsi(c.red("one two three"), 7);
    assert.equal(lines.length, 2);
    for (const l of lines) assert.match(l, /^\u001b\[38;5;203m.*\u001b\[0m$/);
    assert.deepEqual(wrapTextWithAnsi(`${c.red("one")} two three`, 7), [`${c.red("one")} two`, "three"]);
  });

  it("never makes a line wider than asked, nor loses text", () => {
    const words = "Lorem ipsum 日本語 dolor 👩‍💻 sit amet, consectetur_adipiscing_elit sed do";
    for (let width = 2; width < 40; width++) {
      const lines = wrapTextWithAnsi(c.red(words), width);
      for (const l of lines) assert.ok(visibleWidth(l) <= width, `${width}: ${JSON.stringify(l)}`);
      assert.equal(lines.map(stripTerminalSequences).join("").replaceAll(" ", ""), words.replaceAll(" ", ""), String(width));
    }
  });
});

describe("Input", () => {
  const typed = (...keys: string[]) => {
    const input = new Input();
    for (const k of keys) input.handleInput(keyData(k) ?? k);
    return input;
  };

  it("edits as a shell does", () => {
    assert.equal(typed("a", "b", "c", "left", "x", "backspace", "delete").getValue(), "ab");
    assert.equal(typed("one two three", "alt+left", "ctrl+w").getValue(), "one three");
    assert.equal(typed("one two", "home", "ctrl+k", "x").getValue(), "x");
    assert.equal(typed("one two", "ctrl+left", "ctrl+u", "end", " ", "ctrl+y").getValue(), "two one ");
    assert.equal(typed("日本", "👩‍💻", "backspace", "backspace").getValue(), "日");
  });

  it("undoes what was typed in one go, and takes pasted lines as one", () => {
    assert.equal(typed("a", "b", "ctrl+u", "ctrl+z").getValue(), "ab");
    assert.equal(typed("a", "b", "ctrl+z").getValue(), "");
    assert.equal(typed("one\ntwo\tthree").getValue(), "one two three");
    assert.equal(typed("a", "up", "\u001b[99~", "ctrl+s").getValue(), "a", "no text in other keys");
  });

  it("does not bring back the text of before with a new value", () => {
    const input = typed("sent to another run");
    input.setValue("");
    input.handleInput(keyData("ctrl+z")!);
    assert.equal(input.getValue(), "");
  });

  it("shows the part around the cursor in its width", () => {
    const input = new Input();
    input.setValue("abcdefghij");
    assert.equal(stripTerminalSequences(input.render(5)), "ghij ");
    for (let i = 0; i < 8; i++) input.handleInput(keyData("left")!);
    const line = input.render(5);
    assert.equal(visibleWidth(line), 5);
    assert.ok(line.includes(c.inverse("c")), "the cursor is in sight");
  });
});

describe("keys", () => {
  it("knows a key by each of its sequences", () => {
    for (const [data, key] of [["\r", "enter"], ["\u001b[A", "up"], ["\u001bOA", "up"], ["\u001b[Z", "shift+tab"], ["\u0003", "ctrl+c"], ["\u007f", "backspace"]] as const) assert.ok(matchesKey(data, key), key);
    assert.ok(!matchesKey("a", "up"));
    assert.equal(keyData("ctrl+x"), "\u0018");
    assert.equal(keyData("f5"), undefined);
  });
});

describe("sanitize", () => {
  it("leaves nothing that steers the terminal, in either ending of a sequence", () => {
    assert.equal(sanitize("a\u001b[31mred\u001b[0m\tb\r\nc"), "ared  b\nc");
    assert.equal(sanitize("\u001b]0;title\u0007x\u001b]8;;https://x.test\u001b\\link\u001b]8;;\u001b\\"), "xlink");
    assert.equal(sanitize("a\u009b31mb\u001b"), "a31mb", "C1 codes, too");
    assert.equal(sanitize("\u001b]never ended\nnext line"), "]never ended\nnext line", "keeps what follows");
  });
});
