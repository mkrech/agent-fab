// A text field of one line. It edits like a shell's: ctrl+a/e, ctrl+u/k/w, alt+←/→ by words,
// ctrl+y puts back what was cut last, ctrl+z undoes.

import { c } from "./draw.ts";
import { matchesKey } from "./keys.ts";
import { graphemeWidth, graphemes, visibleWidth } from "./terminal-text.ts";

interface State {
  chars: string[];
  cursor: number;
}

const MAX_UNDO = 200;
const blank = (ch: string | undefined) => ch !== undefined && /\s/.test(ch);

export class Input {
  private chars: string[] = [];
  private cursor = 0;
  private cut = "";
  private undo: State[] = [];
  /** Typing in a row is undone together */
  private typing = false;

  getValue(): string {
    return this.chars.join("");
  }

  /** Start over with this value, the cursor at its end: ctrl+z does not go back behind it */
  setValue(value: string): void {
    this.undo = [];
    this.typing = false;
    this.chars = graphemes(value);
    this.cursor = this.chars.length;
  }

  private remember(): void {
    this.undo.push({ chars: [...this.chars], cursor: this.cursor });
    if (this.undo.length > MAX_UNDO) this.undo.shift();
  }

  private wordLeft(): number {
    let at = this.cursor;
    while (at > 0 && blank(this.chars[at - 1])) at--;
    while (at > 0 && !blank(this.chars[at - 1])) at--;
    return at;
  }

  private wordRight(): number {
    let at = this.cursor;
    while (at < this.chars.length && blank(this.chars[at])) at++;
    while (at < this.chars.length && !blank(this.chars[at])) at++;
    return at;
  }

  private remove(from: number, to: number, keep: boolean): void {
    if (from === to) return;
    this.remember();
    const gone = this.chars.splice(from, to - from).join("");
    if (keep) this.cut = gone;
    this.cursor = from;
  }

  private insert(text: string): void {
    const added = graphemes(text);
    this.chars.splice(this.cursor, 0, ...added);
    this.cursor += added.length;
  }

  /** A key, or pasted text */
  handleInput(data: string): void {
    const typing = this.typing;
    this.typing = false;
    const end = this.chars.length;
    if (matchesKey(data, "left") || matchesKey(data, "ctrl+b")) this.cursor = Math.max(0, this.cursor - 1);
    else if (matchesKey(data, "right") || matchesKey(data, "ctrl+f")) this.cursor = Math.min(end, this.cursor + 1);
    else if (matchesKey(data, "home") || matchesKey(data, "ctrl+a")) this.cursor = 0;
    else if (matchesKey(data, "end") || matchesKey(data, "ctrl+e")) this.cursor = end;
    else if (matchesKey(data, "alt+left") || matchesKey(data, "ctrl+left")) this.cursor = this.wordLeft();
    else if (matchesKey(data, "alt+right") || matchesKey(data, "ctrl+right")) this.cursor = this.wordRight();
    else if (matchesKey(data, "backspace")) this.remove(Math.max(0, this.cursor - 1), this.cursor, false);
    else if (matchesKey(data, "delete") || matchesKey(data, "ctrl+d")) this.remove(this.cursor, Math.min(end, this.cursor + 1), false);
    else if (matchesKey(data, "ctrl+u")) this.remove(0, this.cursor, true);
    else if (matchesKey(data, "ctrl+k")) this.remove(this.cursor, end, true);
    else if (matchesKey(data, "ctrl+w") || matchesKey(data, "alt+backspace")) this.remove(this.wordLeft(), this.cursor, true);
    else if (matchesKey(data, "ctrl+y")) {
      this.remember();
      this.insert(this.cut);
    } else if (matchesKey(data, "ctrl+z")) {
      const before = this.undo.pop();
      if (before) Object.assign(this, before);
    } else {
      // other sequences are no text; line breaks in pasted text become blanks
      const text = data.startsWith("\u001b") ? "" : data.replace(/[\r\n\t]+/g, " ").replace(/\p{Control}/gu, "");
      if (!text) return;
      if (!typing) this.remember();
      this.insert(text);
      this.typing = true;
    }
  }

  /** The field in this width, scrolled so far that the cursor shows */
  render(width: number): string {
    const widths = this.chars.map(graphemeWidth);
    let start = this.cursor;
    // the cursor takes a cell of its own at the end
    let used = Math.max(1, widths[this.cursor] ?? 1);
    while (start > 0 && used + widths[start - 1]! <= width) used += widths[--start]!;
    let end = this.cursor + 1;
    while (end < this.chars.length && used + widths[end]! <= width) used += widths[end++]!;
    const text = (from: number, to: number) => this.chars.slice(from, to).join("");
    const line = `${text(start, this.cursor)}${c.inverse(this.chars[this.cursor] ?? " ")}${text(this.cursor + 1, end)}`;
    return line + " ".repeat(Math.max(0, width - visibleWidth(line)));
  }
}
