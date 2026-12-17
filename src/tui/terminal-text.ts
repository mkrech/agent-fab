// Text with SGR colours, as the views draw it: how wide it is, cut and wrapped to a width. Widths
// count terminal cells per grapheme: two for wide (East Asian) characters and emoji, none for
// combining marks.

import { eastAsianWidth } from "get-east-asian-width";

const ESC = "\u001b";
const BEL = "\u0007";
/** CSI sequences (colours, cursor) and OSC ones (titles, links) */
const SEQUENCE = `${ESC}\\[[0-9;?]*[ -/]*[@-~]|${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)`;
const SEQUENCES = new RegExp(SEQUENCE, "g");
const SPLIT = new RegExp(`(${SEQUENCE})`);
const RESET = `${ESC}[0m`;
const PRINTABLE_ASCII = /^[ -~]*$/;
const INVISIBLE = /^[\p{Mark}\p{Control}\p{Format}\p{Surrogate}]+$/v;
const EMOJI = /^\p{RGI_Emoji}$/v;

const segmenter = new Intl.Segmenter();
export const graphemes = (text: string): string[] => (PRINTABLE_ASCII.test(text) ? [...text] : Array.from(segmenter.segment(text), (s) => s.segment));

export function stripTerminalSequences(text: string): string {
  return text.replace(SEQUENCES, "");
}

export function graphemeWidth(grapheme: string): number {
  if (grapheme >= " " && grapheme <= "~") return 1;
  if (INVISIBLE.test(grapheme)) return 0;
  if (EMOJI.test(grapheme)) return 2;
  return eastAsianWidth(grapheme.codePointAt(0)!);
}

export function visibleWidth(text: string): number {
  const plain = text.includes(ESC) ? stripTerminalSequences(text) : text;
  if (PRINTABLE_ASCII.test(plain)) return plain.length;
  let width = 0;
  for (const g of graphemes(plain)) width += graphemeWidth(g);
  return width;
}

/** Text and sequences in turn: the odd parts are the sequences */
const parts = (text: string) => text.split(SPLIT);

/** The part of a line between two columns, with the colours that apply there */
export function sliceByColumn(text: string, start: number, length: number): string {
  const end = start + length;
  let out = "";
  let column = 0;
  let coloured = false;
  for (const [i, part] of parts(text).entries()) {
    if (i % 2 === 1) {
      // also the ones before the slice: they colour its start; after it only a reset matters
      if (column < end) {
        out += part;
        coloured = part !== RESET;
      }
      continue;
    }
    for (const g of graphemes(part)) {
      const width = graphemeWidth(g);
      // a wide character cut in half at an edge leaves a blank
      if (column >= start && column + width <= end) out += g;
      else if (column < end && column + width > start) out += " ".repeat(Math.min(end, column + width) - Math.max(start, column));
      column += width;
    }
  }
  return coloured ? out + RESET : out;
}

/** Cut to a width, with the ellipsis where something is missing; `pad`: fill up to the width */
export function truncateToWidth(text: string, width: number, ellipsis = "…", pad = false): string {
  const w = visibleWidth(text);
  if (w <= width) return pad ? text + " ".repeat(width - w) : text;
  const tail = visibleWidth(ellipsis) <= width ? ellipsis : "";
  const cut = sliceByColumn(text, 0, width - visibleWidth(tail));
  return `${cut}${tail}`;
}

/** The sequences in force after `part`, given the ones before it */
const carry = (active: string, part: string): string => (part === RESET || part === `${ESC}[m` ? "" : active + part);

/** Wrap one line at blanks (a longer word anywhere); the colours go on in the next line */
export function wrapTextWithAnsi(text: string, width: number): string[] {
  if (visibleWidth(text) <= width) return [text];
  const lines: string[] = [];
  let active = "";
  let line = "";
  let lineWidth = 0;
  // the word being read: it goes to the next line as a whole when it does not fit
  let word = "";
  let wordWidth = 0;
  let wordActive = "";
  let blanks = "";

  const endLine = () => {
    lines.push(line && wordActive ? line + RESET : line);
    line = wordActive;
    lineWidth = 0;
    blanks = "";
  };
  const endWord = () => {
    if (wordWidth === 0) {
      line += word;
    } else {
      if (lineWidth > 0 && lineWidth + blanks.length + wordWidth > width) endLine();
      line += blanks + word;
      lineWidth += blanks.length + wordWidth;
      blanks = "";
    }
    word = "";
    wordWidth = 0;
    wordActive = active;
  };

  for (const [i, part] of parts(text).entries()) {
    if (i % 2 === 1) {
      word += part;
      active = carry(active, part);
      if (wordWidth === 0) wordActive = active;
      continue;
    }
    for (const g of graphemes(part)) {
      if (g === " ") {
        endWord();
        blanks += " ";
        // blanks at a line's start are its indent, at its end they go
        if (lineWidth + blanks.length > width && lineWidth > 0) blanks = blanks.slice(0, Math.max(0, width - lineWidth));
        continue;
      }
      const w = graphemeWidth(g);
      if (wordWidth + w > width) endWord();
      if (lineWidth === 0 && blanks.length + wordWidth + w > width) {
        endWord();
        endLine();
      }
      word += g;
      wordWidth += w;
    }
  }
  endWord();
  lines.push(line);
  return lines;
}
