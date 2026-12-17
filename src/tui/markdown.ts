// Markdown for agent responses (plans, reviews) in the board's colours. Only for text that is
// Markdown: command output stays plain, where * or _ would be read as emphasis.

import { type Token, type Tokens, lexer } from "marked";
import { c, fit, sanitize, visibleWidth, wrapText } from "./draw.ts";

type Style = (text: string) => string;

const ENTITIES: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'" };
const unescape = (text: string) => text.replace(/&(?:amp|lt|gt|quot|#39);/g, (e) => ENTITIES[e]!);

/** Each run of text gets its whole style: a reset inside would end the style around it */
function inline(tokens: readonly Token[], style: Style): string {
  return tokens
    .map((t) => {
      const inner = "tokens" in t && t.tokens ? t.tokens : undefined;
      switch (t.type) {
        case "strong":
          return inline(inner ?? [], (s) => c.bold(style(s)));
        case "em":
          return inline(inner ?? [], (s) => c.italic(style(s)));
        case "codespan":
          return c.orange(t.text as string);
        case "br":
          return "\n";
        case "link": {
          const { text, href } = t as Tokens.Link;
          return inline(inner ?? [], c.lightBlue) + (text === href || `mailto:${text}` === href ? "" : c.gray(` (${href})`));
        }
        case "image":
          return c.lightBlue(`[${(t as Tokens.Image).text || "image"}]`) + c.gray(` (${(t as Tokens.Image).href})`);
        case "checkbox":
          return "";
        default:
          return inner ? inline(inner, style) : style(unescape("text" in t ? String(t.text) : t.raw));
      }
    })
    .join("");
}

const plain: Style = (s) => s;
/** A line break in a paragraph is a blank, unless it is a hard one */
const flow = (tokens: readonly Token[] | undefined, width: number, style: Style = plain) =>
  inline(tokens ?? [], (s) => style(s.replaceAll("\n", " "))).split("\n").flatMap((l) => wrapText(l, width));

function list(token: Tokens.List, width: number): string[] {
  const out: string[] = [];
  token.items.forEach((item, i) => {
    const bullet = token.ordered ? `${(token.start === "" ? 1 : token.start) + i}. ` : "- ";
    const box = item.task ? (item.checked ? "[x] " : "[ ] ") : "";
    const indent = " ".repeat(bullet.length);
    const lines = blocks(item.tokens, Math.max(8, width - bullet.length - box.length), !item.loose);
    if (item.loose && i > 0) out.push("");
    (lines.length > 0 ? lines : [""]).forEach((l, n) => out.push(n === 0 ? c.gray(bullet) + c.gray(box) + l : l && indent + " ".repeat(box.length) + l));
  });
  return out;
}

function table(token: Tokens.Table, width: number): string[] {
  const head = token.header.map((h) => inline(h.tokens, (s) => c.bold(s)));
  const rows = token.rows.map((r) => r.map((cell) => inline(cell.tokens, plain).replaceAll("\n", " ")));
  const widths = head.map((h, i) => Math.max(3, visibleWidth(h), ...rows.map((r) => visibleWidth(r[i] ?? ""))));
  // too wide: the widest columns give way
  const room = Math.max(head.length * 3, width - 3 * (head.length - 1));
  while (widths.reduce((a, b) => a + b, 0) > room) widths[widths.indexOf(Math.max(...widths))]!--;
  const line = (cells: string[]) => widths.map((w, i) => fit(cells[i] ?? "", w)).join(c.darkGray(" │ "));
  return [line(head), c.darkGray(widths.map((w) => "─".repeat(w)).join("─┼─")), ...rows.map(line)];
}

/** `tight`: without blank lines between the blocks, as in a list item */
function blocks(tokens: readonly Token[], width: number, tight = false): string[] {
  const out: string[] = [];
  for (const t of tokens) {
    let lines: string[];
    switch (t.type) {
      case "space":
      case "checkbox":
      case "def":
        continue;
      case "heading":
        lines = flow((t as Tokens.Heading).tokens, width, (s) => c.bold(c.cyan(s)));
        break;
      case "code":
        lines = (t as Tokens.Code).text.split("\n").flatMap((l) => wrapText(l, width - 2)).map((l) => `  ${c.white(l)}`);
        break;
      case "blockquote":
        lines = blocks((t as Tokens.Blockquote).tokens, width - 2).map((l) => `${c.darkGray("│")} ${c.gray(l)}`);
        break;
      case "list":
        lines = list(t as Tokens.List, width);
        break;
      case "table":
        lines = table(t as Tokens.Table, width);
        break;
      case "hr":
        lines = [c.darkGray("─".repeat(width))];
        break;
      case "html":
        lines = wrapText(t.raw.trimEnd(), width);
        break;
      default:
        lines = flow("tokens" in t && t.tokens ? t.tokens : [{ type: "text", raw: t.raw, text: t.raw } as Token], width);
    }
    if (out.length > 0 && !tight) out.push("");
    out.push(...lines);
  }
  return out;
}

/** Rendered lines per text and width: the views render many times a second */
const cache = new Map<string, readonly string[]>();
const CACHE_MAX = 64;

/**
 * Lines of Markdown, wrapped to width (lists keep their indent). Escape sequences in the text are
 * removed first, as for any text from an agent.
 */
export function renderMarkdown(text: string, width: number): string[] {
  if (width <= 0) return [];
  const key = `${width}\u0000${text}`;
  let lines = cache.get(key);
  if (!lines) {
    try {
      lines = blocks(lexer(sanitize(text).trim()), width).map((l) => l.trimEnd());
    } catch {
      lines = wrapText(sanitize(text), width);
    }
    if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value!);
    cache.set(key, lines);
  }
  return [...lines];
}
