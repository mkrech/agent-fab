// Drawing helpers: colors, widths, borders, overlays. Every line is exactly as wide as requested.

import { sliceByColumn, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "./terminal-text.ts";

const ESC = "\u001b[";
const wrap = (code: string) => (text: string) => `${ESC}${code}m${text}${ESC}0m`;

export const c = {
  bold: wrap("1"),
  dim: wrap("2"),
  italic: wrap("3"),
  inverse: wrap("7"),
  red: wrap("38;5;203"),
  green: wrap("38;5;78"),
  yellow: wrap("38;5;221"),
  orange: wrap("38;5;214"),
  blue: wrap("38;5;75"),
  lightBlue: wrap("38;5;117"),
  cyan: wrap("38;5;80"),
  magenta: wrap("38;5;177"),
  gray: wrap("38;5;245"),
  darkGray: wrap("38;5;240"),
  white: wrap("38;5;255"),
  selBg: wrap("48;5;236"),
};

export { visibleWidth };

/** Background colors for lines: every other line of the list (zebra), and the selected one */
export const STRIPE_BG = "48;5;235";
export const SELECTED_BG = "48;5;237";

/**
 * A line on a background color: set again after each reset inside the line, which would end it.
 * The line should already be as wide as the screen (fit), so the color reaches the edge.
 */
export function withBg(line: string, bg: string): string {
  const on = `${ESC}${bg}m`;
  return `${on}${line.replaceAll(`${ESC}0m`, `${ESC}0m${on}`)}${ESC}0m`;
}

/** Truncate or pad to exactly `width` columns */
export function fit(text: string, width: number): string {
  if (width <= 0) return "";
  const clean = text.replace(/[\r\n\t]/g, " ");
  const w = visibleWidth(clean);
  if (w === width) return clean;
  if (w < width) return clean + " ".repeat(width - w);
  return truncateToWidth(clean, width, "…", true);
}

/** Combine left- and right-aligned text in one line */
export function spread(left: string, right: string, width: number): string {
  const rw = visibleWidth(right);
  if (rw >= width) return fit(right, width);
  return fit(left, width - rw - 1) + " " + right;
}

export function wrapText(text: string, width: number): string[] {
  if (width <= 0) return [];
  const out: string[] = [];
  for (const line of text.replace(/\t/g, "  ").split("\n")) {
    if (line === "") {
      out.push("");
      continue;
    }
    out.push(...wrapTextWithAnsi(line, width));
  }
  return out;
}

export interface BoxStyle {
  border: (s: string) => string;
  title?: string;
  footer?: string;
}

/** Border around content lines; width includes the border */
export function box(content: string[], width: number, style: BoxStyle, height?: number): string[] {
  const inner = Math.max(0, width - 2);
  const b = style.border;
  const label = (text: string | undefined) => {
    if (!text || inner < 4) return "";
    const s = ` ${text} `;
    return fit(s, Math.min(visibleWidth(s), inner - 1));
  };
  const title = label(style.title);
  const footer = label(style.footer);
  const top = b("┌─") + title + b("─".repeat(Math.max(0, inner - 1 - visibleWidth(title)))) + b("┐");
  const bottom = b("└") + b("─".repeat(Math.max(0, inner - 1 - visibleWidth(footer)))) + footer + b("─┘");
  const rows = height !== undefined ? Math.max(0, height - 2) : content.length;
  const body: string[] = [];
  for (let i = 0; i < rows; i++) body.push(b("│") + fit(content[i] ?? "", inner) + b("│"));
  return [fit(top, width), ...body, fit(bottom, width)];
}

/** Lay a dialog centered over the background lines */
export function overlay(base: string[], dialog: string[], width: number): string[] {
  const dw = dialog.reduce((m, l) => Math.max(m, visibleWidth(l)), 0);
  const top = Math.max(0, Math.floor((base.length - dialog.length) / 2));
  const left = Math.max(0, Math.floor((width - dw) / 2));
  const out = [...base];
  for (let i = 0; i < dialog.length && top + i < out.length; i++) {
    const row = out[top + i] ?? "";
    const before = sliceByColumn(row, 0, left);
    const after = sliceByColumn(row, left + dw, Math.max(0, width - left - dw));
    out[top + i] = fit(`${fit(before, left)}${fit(dialog[i]!, dw)}${after}`, width);
  }
  return out;
}

export { formatDuration } from "../duration.ts";

export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1000) return `${Math.round(n / 1000)}k`;
  return String(n);
}

export function formatCost(cost: number): string {
  return `$${cost.toFixed(2)}`;
}

/** Tokens used but no cost reported: the provider supplies no prices (e.g. kiro) */
export function costUnknown(stats: { tokens: number; cost: number }): boolean {
  return stats.tokens > 0 && stats.cost === 0;
}

/** Cost of a run; "cost ?" instead of $0.00 if the provider reports no prices */
export function formatRunCost(stats: { tokens: number; cost: number }): string {
  return costUnknown(stats) ? "cost ?" : formatCost(stats.cost);
}

/** Total over several runs; "+?" marks runs without prices */
export function formatTotalCost(runs: { stats: { tokens: number; cost: number } }[]): string {
  const total = runs.reduce((s, r) => s + r.stats.cost, 0);
  return `${formatCost(total)}${runs.some((r) => costUnknown(r.stats)) ? " +?" : ""}`;
}

const SEQUENCES = /\u001b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\u001b\u0007\n]*(?:\u0007|\u001b\\))/g;
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

/** Logs, titles and diffs come from agents, commands and files: nothing in them may steer the terminal */
export function sanitize(text: string): string {
  return text.replaceAll(SEQUENCES, "").replaceAll(CONTROL, "").replaceAll("\t", "  ");
}
