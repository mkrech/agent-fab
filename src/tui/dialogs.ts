// Dialogs: human gate or pi question, starting a ticket, confirmation.

import { Input } from "./input.ts";
import { matchesKey } from "./keys.ts";
import { type AutoPreview, type SkipKind, someNumbers } from "../board/auto.ts";
import type { WorkflowInfo } from "../board/manager.ts";
import type { PendingQuestion, QuestionAnswer, RunState } from "../engine/types.ts";
import { outgoing, startNode } from "../workflow/model.ts";
import { box, c, fit, sanitize, wrapText } from "./draw.ts";
import { renderMarkdown } from "./markdown.ts";
import { SCROLL_HINT, scrollKey, scrollLines } from "./scroll.ts";
import { graphemeWidth, graphemes } from "./terminal-text.ts";

export interface Dialog {
  render(width: number, height: number): string[];
  handleInput(data: string): void;
  /** Pasted text; a dialog without a text field has none */
  paste?(text: string): void;
}

function dialogWidth(width: number, max: number): number {
  return Math.max(30, Math.min(max, width - 4));
}

const inputLine = (input: Input, width: number): string => input.render(Math.max(1, width));

function printable(data: string): boolean {
  return data.length === 1 && data >= " " && data !== "\u007f";
}

// ------------------------------------------------------------------ Gate / question

export class QuestionDialog implements Dialog {
  private readonly run: RunState;
  private readonly question: PendingQuestion;
  private readonly onSubmit: (answer: QuestionAnswer) => void;
  private readonly onClose: () => void;
  private readonly note = new Input();
  private selected = 0;
  private focus: "options" | "note";
  private detailScroll = 0;
  /** Lines of the details box at the last render: one page */
  private detailPage = 5;
  private readonly choices: { key?: string; text: string; value?: string; freeText?: boolean }[];

  constructor(run: RunState, question: PendingQuestion, onSubmit: (answer: QuestionAnswer) => void, onClose: () => void) {
    this.run = run;
    this.question = question;
    this.onSubmit = onSubmit;
    this.onClose = onClose;
    this.choices = question.options.map((o) => ({ ...(o.key ? { key: o.key } : {}), text: o.text, value: o.value }));
    if (question.freeform && this.choices.length > 0) this.choices.push({ text: "Send free text", freeText: true });
    this.focus = this.choices.length === 0 ? "note" : "options";
    if (question.kind === "extension" && question.method === "editor" && question.details) this.note.setValue(question.details);
  }

  private submit(): void {
    const note = this.note.getValue().trim();
    if (this.choices.length === 0) {
      this.onSubmit({ text: note });
      return;
    }
    const choice = this.choices[this.selected];
    if (!choice) return;
    if (choice.freeText) {
      if (!note) {
        this.focus = "note";
        return;
      }
      this.onSubmit({ text: note });
      return;
    }
    this.onSubmit({ value: choice.value!, ...(note ? { text: note } : {}) });
  }

  handleInput(data: string): void {
    if (matchesKey(data, "escape")) {
      if (this.focus === "note" && this.choices.length > 0) {
        this.focus = "options";
        return;
      }
      this.onClose();
      return;
    }
    // ctrl+u/ctrl+d edit the note while it has the focus
    const step = scrollKey(data, { ctrl: this.focus !== "note" });
    if (step) {
      this.detailScroll = Math.max(0, this.detailScroll + scrollLines(step, this.detailPage));
      return;
    }
    if (matchesKey(data, "tab") || matchesKey(data, "shift+tab")) {
      if (this.choices.length > 0) this.focus = this.focus === "options" ? "note" : "options";
      return;
    }
    if (matchesKey(data, "enter")) {
      this.submit();
      return;
    }
    if (this.focus === "note") {
      this.note.handleInput(data);
      return;
    }
    if (matchesKey(data, "up")) {
      this.selected = Math.max(0, this.selected - 1);
      return;
    }
    if (matchesKey(data, "down")) {
      this.selected = Math.min(this.choices.length - 1, this.selected + 1);
      return;
    }
    if (printable(data)) {
      const idx = this.choices.findIndex((ch) => ch.key === data.toUpperCase());
      if (idx !== -1) {
        this.selected = idx;
        return;
      }
      // Typing without a shortcut jumps to the note field
      this.focus = "note";
      this.note.handleInput(data);
    }
  }

  /** Into the note, wherever the focus is */
  paste(text: string): void {
    this.focus = "note";
    this.note.handleInput(text);
  }

  render(width: number, height: number): string[] {
    const w = dialogWidth(width, 96);
    const inner = w - 4;
    const q = this.question;
    const lines: string[] = [];
    // run files up to 0.6.1 have no agent: their dialogs came from pi
    const who = q.kind === "extension" ? c.orange(`${q.agent ?? "pi"} asks`) : c.orange("Human gate");
    lines.push(`${who} ${c.gray(`· ${q.nodeId}`)}`);
    lines.push(...wrapText(c.bold(c.white(q.title)), inner));
    if (q.message) lines.push(...wrapText(q.message, inner));

    if (q.details && !(q.kind === "extension" && q.method === "editor")) {
      // an agent's response is Markdown (plans); command output and extension content stay plain
      const detailLines = q.detailsFormat === "markdown" ? renderMarkdown(q.details, inner - 2) : wrapText(sanitize(q.details.trim()), inner - 2);
      // as much of the window as the rest of the dialog leaves: plans are long
      const maxDetail = Math.max(3, Math.min(40, height - 16 - this.choices.length));
      this.detailPage = maxDetail;
      const maxScroll = Math.max(0, detailLines.length - maxDetail);
      this.detailScroll = Math.min(this.detailScroll, maxScroll);
      const shown = detailLines.slice(this.detailScroll, this.detailScroll + maxDetail);
      const label = q.kind === "gate" ? "Output of the previous stage" : "Content";
      lines.push("");
      lines.push(
        ...box(shown, inner, {
          border: c.darkGray,
          title: c.gray(label),
          ...(maxScroll > 0 ? { footer: c.gray(`${SCROLL_HINT} ${this.detailScroll + 1}-${this.detailScroll + shown.length}/${detailLines.length}`) } : {}),
        }),
      );
    }

    if (this.choices.length > 0) {
      lines.push("");
      this.choices.forEach((ch, i) => {
        const active = i === this.selected;
        const key = ch.key ? `${c.white(`[${ch.key}]`)} ` : ch.freeText ? c.gray("✎ ") : "    ";
        const text = active ? c.bold(c.white(ch.text)) : c.gray(ch.text);
        const marker = active ? (this.focus === "options" ? c.orange("▶ ") : c.gray("▶ ")) : "  ";
        lines.push(`${marker}${key}${text}`);
      });
    }

    lines.push("");
    const noteLabel = this.choices.length === 0 ? "Answer" : "Note";
    const field = this.focus === "note" ? inputLine(this.note, inner - noteLabel.length - 4) : c.gray(this.note.getValue() || "(optional, tab)");
    lines.push(`${this.focus === "note" ? c.orange("✎") : c.gray("✎")} ${c.gray(`${noteLabel}:`)} ${field}`);

    const footer = this.choices.length > 0 ? "shortcut/↑↓ select · tab note · ⏎ send · esc close" : "⏎ send · esc close";
    return box(lines.map((l) => ` ${l}`), w, { border: c.orange, title: c.white(`${this.run.repoName} · ${this.run.title}`), footer: c.gray(footer) });
  }
}

// ------------------------------------------------------------------ Start a ticket

export interface StartTicketRequest {
  workflowPath: string;
  title: string;
  inputs: Record<string, string>;
}

function pathPreview(info: WorkflowInfo): string {
  const wf = info.load.workflow;
  if (!wf) return "";
  const start = startNode(wf);
  const seen = new Set<string>();
  const path: string[] = [];
  let id = start?.id;
  while (id && !seen.has(id) && path.length < 9) {
    seen.add(id);
    path.push(id);
    const next = outgoing(wf, id).find((e) => !seen.has(e.to));
    id = next?.to;
  }
  return path.join(" → ") + (id ? " → …" : "");
}

export class StartTicketDialog implements Dialog {
  private readonly workflows: WorkflowInfo[];
  private readonly onSubmit: (req: StartTicketRequest) => void;
  private readonly onClose: () => void;
  private wfIndex = 0;
  private field = 0;
  private readonly task = new Input();
  private extraInputs = new Map<string, Input>();
  private error: string | undefined;
  /** Submitted, the run is being started (model check, worktree): further keys except esc are ignored */
  private starting = false;
  /** Values to fill in for inputs of whichever workflow is chosen (the ticket and its title) */
  private readonly preset: Record<string, string>;

  /**
   * `workflows`: the ones to choose from. `prefill`: start with this one (by name or path) and
   * these values: the ticket's title as the task and its path in the ticket field. The person can
   * still change all of it, also choose another workflow; the values then fill in its fields of the
   * same name.
   */
  constructor(workflows: WorkflowInfo[], onSubmit: (req: StartTicketRequest) => void, onClose: () => void, prefill?: { workflow?: string; inputs?: Record<string, string> }) {
    this.workflows = workflows;
    this.onSubmit = onSubmit;
    this.onClose = onClose;
    this.preset = { ...(prefill?.inputs ?? {}) };
    const valid = (w: WorkflowInfo) => !w.load.diagnostics.some((d) => d.level === "error");
    const wanted = prefill?.workflow ? workflows.findIndex((w) => valid(w) && (w.name === prefill.workflow || w.path === prefill.workflow)) : -1;
    this.wfIndex = wanted >= 0 ? wanted : Math.max(0, workflows.findIndex(valid));
    if (this.preset.task) this.task.setValue(this.preset.task);
    this.syncInputs();
    // with everything filled in, ⏎ starts: put the cursor on the last field
    if (this.preset.task) this.field = this.fieldCount - 1;
  }

  private get current(): WorkflowInfo | undefined {
    return this.workflows[this.wfIndex];
  }

  private syncInputs(): void {
    const names = (this.current?.inputs ?? []).filter((n) => n !== "task");
    const next = new Map<string, Input>();
    for (const name of names) {
      let input = this.extraInputs.get(name);
      if (!input) {
        input = new Input();
        const value = this.preset[name];
        if (value) input.setValue(value);
      }
      next.set(name, input);
    }
    this.extraInputs = next;
  }

  /** Fields: 0 = workflow, 1 = task, then further inputs */
  private get fieldCount(): number {
    return 2 + this.extraInputs.size;
  }

  private activeInput(): Input | undefined {
    if (this.field === 1) return this.task;
    if (this.field >= 2) return [...this.extraInputs.values()][this.field - 2];
    return undefined;
  }

  private submit(): void {
    const info = this.current;
    if (!info) return;
    if (info.load.diagnostics.some((d) => d.level === "error")) {
      this.error = "Workflow has errors (see above)";
      return;
    }
    const title = this.task.getValue().trim();
    if (!title) {
      this.error = "Please enter a task";
      this.field = 1;
      return;
    }
    const inputs: Record<string, string> = { task: title };
    for (const [name, input] of this.extraInputs) {
      const v = input.getValue().trim();
      if (!v) {
        this.error = `Please fill in ${name}`;
        this.field = 2 + [...this.extraInputs.keys()].indexOf(name);
        return;
      }
      inputs[name] = v;
    }
    // starting takes a few seconds (model check, worktree): a second ⏎ must not start a second run
    this.starting = true;
    this.error = undefined;
    this.onSubmit({ workflowPath: info.path, title, inputs });
  }

  /** The start failed: show why, and accept input again */
  setError(message: string): void {
    this.starting = false;
    this.error = message;
  }

  get isStarting(): boolean {
    return this.starting;
  }

  handleInput(data: string): void {
    if (matchesKey(data, "escape")) {
      this.onClose();
      return;
    }
    if (this.starting) return;
    if (matchesKey(data, "tab") || matchesKey(data, "down")) {
      this.field = (this.field + 1) % this.fieldCount;
      return;
    }
    if (matchesKey(data, "shift+tab") || matchesKey(data, "up")) {
      this.field = (this.field - 1 + this.fieldCount) % this.fieldCount;
      return;
    }
    if (matchesKey(data, "enter")) {
      if (this.field < this.fieldCount - 1) this.field++;
      else this.submit();
      return;
    }
    if (matchesKey(data, "ctrl+s")) {
      this.submit();
      return;
    }
    if (this.field === 0) {
      if (matchesKey(data, "left") || matchesKey(data, "right") || data === " ") {
        const dir = matchesKey(data, "left") ? -1 : 1;
        this.wfIndex = (this.wfIndex + dir + this.workflows.length) % Math.max(1, this.workflows.length);
        this.syncInputs();
        this.error = undefined;
      }
      return;
    }
    this.error = undefined;
    this.activeInput()?.handleInput(data);
  }

  paste(text: string): void {
    if (!this.starting) this.activeInput()?.handleInput(text);
  }

  render(width: number): string[] {
    const w = dialogWidth(width, 90);
    const inner = w - 4;
    const labelW = 11;
    const info = this.current;
    const lines: string[] = [];
    const mark = (i: number) => (i === this.field ? c.orange("▶ ") : "  ");
    const label = (i: number, text: string) => (i === this.field ? c.white(fit(text, labelW)) : c.gray(fit(text, labelW)));

    if (!info) {
      lines.push(c.red("No workflows found."), c.gray("Create .dot files in .board/workflows/ or use `agent-fab init`."));
    } else {
      const source = info.bundled ? c.darkGray(" (example)") : "";
      const wfText = `${c.gray("◀")} ${c.bold(c.white(info.name))}${source} ${c.gray("▶")}  ${c.darkGray(`${this.wfIndex + 1}/${this.workflows.length}`)}`;
      lines.push(`${mark(0)}${label(0, "Workflow")} ${wfText}`);
      lines.push(`  ${" ".repeat(labelW)} ${c.gray(fit(pathPreview(info), inner - labelW - 3))}`);
      const fieldWidth = inner - labelW - 3;
      const taskField = this.field === 1 ? inputLine(this.task, fieldWidth) : this.task.getValue() || c.darkGray("e.g. Add rate limiting to auth endpoints");
      lines.push(`${mark(1)}${label(1, "Task")} ${taskField}`);
      let i = 2;
      for (const [name, input] of this.extraInputs) {
        const value = this.field === i ? inputLine(input, fieldWidth) : input.getValue() || c.darkGray("(required)");
        lines.push(`${mark(i)}${label(i, name)} ${value}`);
        i++;
      }
      lines.push("");
      const errors = info.load.diagnostics.filter((d) => d.level === "error");
      const warnings = info.load.diagnostics.filter((d) => d.level === "warning");
      if (errors.length > 0) {
        lines.push(c.red(`✗ ${errors.length} error(s) in the workflow:`));
        for (const d of errors.slice(0, 5)) lines.push(...wrapText(c.red(`  ${d.line ? `L${d.line} ` : ""}${d.message}`), inner));
      } else {
        const wf = info.load.workflow!;
        const nodes = [...wf.nodes.values()];
        const gates = nodes.filter((n) => n.type === "human").length;
        const llm = nodes.filter((n) => n.type === "agent" || n.type === "prompt").length;
        lines.push(c.green(`✓ Graph valid · ${nodes.length} nodes · ${llm} LLM stages · ${gates} human gates`));
      }
      for (const d of warnings.slice(0, 3)) lines.push(...wrapText(c.yellow(`  ⚠ ${d.message}`), inner));
    }
    if (this.error) lines.push("", ...wrapText(c.red(this.error), inner));
    lines.push("");
    if (this.starting) lines.push(c.orange("Starting … (creating the worktree or box)"));
    lines.push(c.gray(this.starting ? "esc close (the run still starts)" : "←→ select workflow · tab/↑↓ field · ⏎ next/start · esc cancel"));
    return box(lines.map((l) => ` ${l}`), w, { border: c.lightBlue, title: c.white("Start ticket") });
  }
}

// ------------------------------------------------------------------ Input

// ------------------------------------------------------------------ New ticket

export interface NewTicketRequest {
  feature: string;
  title: string;
  what: string;
  /** Acceptance criteria as typed: separated by ";" */
  criteria: string;
  /** Blockers as typed: "03, 04" */
  blockedBy: string;
  /** ctrl+s: start its run right after creating it */
  start: boolean;
}

/**
 * n on the board: a new backlog ticket. One line per field; criteria are separated by ";".
 * Feature: ←→ through the repo's ticket folders, or type a new name. ⏎ on the last field creates
 * it; ctrl+s, in any field, creates and starts it.
 */
export class NewTicketDialog implements Dialog {
  private readonly features: string[];
  private readonly onSubmit: (req: NewTicketRequest) => void;
  private readonly onClose: () => void;
  private readonly fields = {
    title: new Input(),
    what: new Input(),
    criteria: new Input(),
    blockedBy: new Input(),
    feature: new Input(),
  };
  private readonly order = ["title", "what", "criteria", "blockedBy", "feature"] as const;
  private field = 0;
  private featureIndex: number;
  private error: string | undefined;
  private busy = false;

  /** `features`: existing ticket folders, most recent first; `feature`: the one to start with */
  constructor(features: string[], feature: string, onSubmit: (req: NewTicketRequest) => void, onClose: () => void) {
    this.features = features.length > 0 ? features : [feature];
    this.featureIndex = Math.max(0, this.features.indexOf(feature));
    this.fields.feature.setValue(feature);
    this.onSubmit = onSubmit;
    this.onClose = onClose;
  }

  private get current(): (typeof this.order)[number] {
    return this.order[this.field]!;
  }

  private submit(start: boolean): void {
    const title = this.fields.title.getValue().trim();
    if (!title) {
      this.error = "Please enter a title";
      this.field = 0;
      return;
    }
    const feature = this.fields.feature.getValue().trim();
    if (!feature) {
      this.error = "Please enter a feature";
      this.field = this.order.indexOf("feature");
      return;
    }
    this.busy = true;
    this.error = undefined;
    this.onSubmit({
      feature,
      title,
      what: this.fields.what.getValue().trim(),
      criteria: this.fields.criteria.getValue(),
      blockedBy: this.fields.blockedBy.getValue(),
      start,
    });
  }

  /** Creating failed: show why, accept input again */
  setError(message: string): void {
    this.busy = false;
    this.error = message;
  }

  get isBusy(): boolean {
    return this.busy;
  }

  handleInput(data: string): void {
    if (matchesKey(data, "escape")) {
      this.onClose();
      return;
    }
    if (this.busy) return;
    if (matchesKey(data, "ctrl+s")) {
      this.submit(true);
      return;
    }
    if (matchesKey(data, "tab") || matchesKey(data, "down")) {
      this.field = (this.field + 1) % this.order.length;
      return;
    }
    if (matchesKey(data, "shift+tab") || matchesKey(data, "up")) {
      this.field = (this.field - 1 + this.order.length) % this.order.length;
      return;
    }
    if (matchesKey(data, "enter")) {
      if (this.field < this.order.length - 1) this.field++;
      else this.submit(false);
      return;
    }
    // feature: ←→ through the existing folders, typing a name makes a new one
    if (this.current === "feature" && (matchesKey(data, "left") || matchesKey(data, "right")) && this.features.length > 1) {
      const dir = matchesKey(data, "left") ? -1 : 1;
      this.featureIndex = (this.featureIndex + dir + this.features.length) % this.features.length;
      this.fields.feature.setValue(this.features[this.featureIndex]!);
      return;
    }
    this.error = undefined;
    this.fields[this.current].handleInput(data);
  }

  paste(text: string): void {
    if (!this.busy) this.fields[this.current].handleInput(text);
  }

  render(width: number): string[] {
    const w = dialogWidth(width, 90);
    const inner = w - 4;
    const labelW = 13;
    const fieldWidth = inner - labelW - 3;
    const labels: Record<(typeof this.order)[number], string> = {
      title: "Title",
      what: "What to build",
      criteria: "Criteria",
      blockedBy: "Blocked by",
      feature: "Feature",
    };
    const hints: Record<(typeof this.order)[number], string> = {
      title: "e.g. Power operation",
      what: "optional; the title if empty",
      criteria: "optional; separate with ;",
      blockedBy: "optional, e.g. 03, 04",
      feature: "",
    };
    const lines: string[] = [];
    this.order.forEach((key, i) => {
      const active = i === this.field;
      const mark = active ? c.orange("▶ ") : "  ";
      const label = active ? c.white(fit(labels[key], labelW)) : c.gray(fit(labels[key], labelW));
      const input = this.fields[key];
      let value: string;
      if (key === "feature") {
        // the name, the arrows to choose an existing one, and whether it exists
        const name = input.getValue().trim();
        const tag = name ? (this.features.includes(name) ? c.darkGray(" (existing)") : c.orange(" (new)")) : "";
        const arrows = active && this.features.length > 1;
        const room = Math.max(8, fieldWidth - (arrows ? 4 : 0) - 11);
        const shown = active ? inputLine(input, room) : name;
        value = arrows ? `${c.gray("◀")} ${shown} ${c.gray("▶")}${tag}` : `${shown}${tag}`;
      } else {
        value = active ? inputLine(input, fieldWidth) : input.getValue() || c.darkGray(hints[key]);
      }
      lines.push(`${mark}${label} ${value}`);
    });
    lines.push("");
    lines.push(c.gray(`Written as .scratch/${this.fields.feature.getValue().trim() || "…"}/issues/<NN>-<title>.md and committed, ready-for-agent.`));
    if (this.error) lines.push("", c.red(this.error));
    if (this.busy) lines.push("", c.orange("Creating the ticket …"));
    lines.push("");
    lines.push(c.gray(this.busy ? "esc close" : "tab/↑↓ field · ⏎ next/create · ctrl+s create and start · esc cancel"));
    return box(lines.map((l) => ` ${l}`), w, { border: c.lightBlue, title: c.white("New ticket") });
  }
}

export class InputDialog implements Dialog {
  private readonly title: string;
  private readonly message: string;
  private readonly onSubmit: (value: string) => string | undefined;
  private readonly onClose: () => void;
  private readonly input = new Input();
  private error: string | undefined;

  /** onSubmit returns an error message if the input is invalid */
  constructor(title: string, message: string, initial: string, onSubmit: (value: string) => string | undefined, onClose: () => void) {
    this.title = title;
    this.message = message;
    this.onSubmit = onSubmit;
    this.onClose = onClose;
    this.input.setValue(initial);
  }

  handleInput(data: string): void {
    if (matchesKey(data, "escape")) {
      this.onClose();
      return;
    }
    if (matchesKey(data, "enter")) {
      this.error = this.onSubmit(this.input.getValue().trim());
      return;
    }
    this.error = undefined;
    this.input.handleInput(data);
  }

  paste(text: string): void {
    this.input.handleInput(text);
  }

  render(width: number): string[] {
    const w = dialogWidth(width, 70);
    const lines = [...wrapText(this.message, w - 4), "", `${c.orange("›")} ${inputLine(this.input, w - 8)}`];
    if (this.error) lines.push("", c.red(this.error));
    lines.push("", c.gray("⏎ apply · esc cancel"));
    return box(lines.map((l) => ` ${l}`), w, { border: c.lightBlue, title: c.white(this.title) });
  }
}

// ------------------------------------------------------------------ Notes for a returned run

interface NoteCell {
  g: string;
  cursor?: boolean;
}

function noteCellsWidth(cells: readonly NoteCell[]): number {
  let width = 0;
  for (const cell of cells) width += graphemeWidth(cell.g);
  return width;
}

/**
 * Wrap plain text cells to `width`, marking where the inverse cursor cell went. The wrapping is
 * the same word wrapping as the rest of the board, but the cursor cell is never dropped: when it
 * is on a space that would end a line or be dropped at a wrap, it stays in the result.
 */
function wrapNoteCells(cells: readonly NoteCell[], width: number): { rows: NoteCell[][]; cursorFound: boolean } {
  const rows: NoteCell[][] = [];
  let line: NoteCell[] = [];
  let lineWidth = 0;
  let word: NoteCell[] = [];
  let wordWidth = 0;
  let blanks: NoteCell[] = [];
  let droppedCursor: NoteCell | undefined;

  const endLine = () => {
    const cursorBlank = blanks.find((b) => b.cursor);
    if (cursorBlank) droppedCursor = cursorBlank;
    blanks = [];
    rows.push(line);
    line = [];
    lineWidth = 0;
  };

  const endWord = () => {
    if (wordWidth === 0) {
      line.push(...word);
    } else {
      if (lineWidth > 0 && lineWidth + blanks.length + wordWidth > width) endLine();
      if (droppedCursor) {
        const w = graphemeWidth(droppedCursor.g);
        if (lineWidth > 0 && lineWidth + w + blanks.length + wordWidth > width) {
          rows.push(line);
          line = [];
          lineWidth = 0;
        }
        if (lineWidth + w > width) {
          rows.push(line);
          line = [];
          lineWidth = 0;
        }
        line.push(droppedCursor);
        lineWidth += w;
        droppedCursor = undefined;
        if (lineWidth + blanks.length + wordWidth > width) {
          rows.push(line);
          line = [];
          lineWidth = 0;
        }
      }
      line.push(...blanks, ...word);
      lineWidth += blanks.length + wordWidth;
      blanks = [];
    }
    word = [];
    wordWidth = 0;
  };

  for (const cell of cells) {
    const g = cell.g;
    if (g === " ") {
      endWord();
      blanks.push(cell);
      if (lineWidth + blanks.length > width && lineWidth > 0) {
        const kept = blanks.slice(0, Math.max(0, width - lineWidth));
        const dropped = blanks.slice(kept.length);
        const cursorDropped = dropped.find((b) => b.cursor);
        if (cursorDropped) droppedCursor = cursorDropped;
        blanks = kept;
      }
      continue;
    }
    const w = graphemeWidth(g);
    if (wordWidth + w > width) endWord();
    if (lineWidth === 0 && blanks.length + wordWidth + w > width) {
      endWord();
      endLine();
    }
    word.push(cell);
    wordWidth += w;
  }
  endWord();
  if (blanks.some((b) => b.cursor)) droppedCursor = blanks.find((b) => b.cursor)!;
  if (droppedCursor) {
    const w = graphemeWidth(droppedCursor.g);
    if (lineWidth + w <= width) {
      line.push(droppedCursor);
      lineWidth += w;
    } else {
      rows.push(line);
      line = [droppedCursor];
      lineWidth = w;
    }
    droppedCursor = undefined;
  }
  rows.push(line);
  const cursorFound = rows.some((row) => row.some((c) => c.cursor));
  return { rows, cursorFound };
}

/** A small multiline text field: Enter makes a new line, ctrl+s sends in the dialog */
class NoteArea {
  private chars: string[] = [];
  private cursor = 0;

  getValue(): string {
    return this.chars.join("");
  }

  setValue(text: string): void {
    this.chars = graphemes(text);
    this.cursor = this.chars.length;
  }

  private lineStart(at = this.cursor): number {
    if (at <= 0) return 0;
    return this.chars.lastIndexOf("\n", at - 1) + 1;
  }

  private lineEnd(at = this.cursor): number {
    const next = this.chars.indexOf("\n", at);
    return next === -1 ? this.chars.length : next;
  }

  handleInput(data: string): void {
    if (matchesKey(data, "left")) this.cursor = Math.max(0, this.cursor - 1);
    else if (matchesKey(data, "right")) this.cursor = Math.min(this.chars.length, this.cursor + 1);
    else if (matchesKey(data, "home")) this.cursor = this.lineStart();
    else if (matchesKey(data, "end")) this.cursor = this.lineEnd();
    else if (matchesKey(data, "up")) {
      const start = this.lineStart();
      if (start === 0) return;
      const col = this.cursor - start;
      const prevEnd = start - 1;
      const prevStart = this.lineStart(prevEnd);
      this.cursor = Math.max(0, Math.min(prevStart + col, prevEnd));
    } else if (matchesKey(data, "down")) {
      const end = this.lineEnd();
      if (end === this.chars.length) return;
      const col = this.cursor - this.lineStart();
      const nextStart = end + 1;
      this.cursor = Math.min(nextStart + col, this.lineEnd(nextStart));
    } else if (matchesKey(data, "backspace")) {
      if (this.cursor > 0) this.chars.splice(--this.cursor, 1);
    } else if (matchesKey(data, "delete")) {
      if (this.cursor < this.chars.length) this.chars.splice(this.cursor, 1);
    } else if (matchesKey(data, "enter")) {
      this.chars.splice(this.cursor++, 0, "\n");
    } else {
      // other sequences are no text (mouse wheel, PageUp/Down, alt/ctrl arrows)
      if (data.startsWith("\u001b")) return;
      const text = data.replace(/\r\n?/g, "\n").replace(/\t/g, "  ").replace(/\p{Control}/gu, (ch) => (ch === "\n" ? "\n" : ""));
      if (!text) return;
      const added = graphemes(text);
      // no spread into splice: a large paste would exceed the call stack
      this.chars = this.chars.slice(0, this.cursor).concat(added, this.chars.slice(this.cursor));
      this.cursor += added.length;
    }
  }

  /** The wrapped lines and which of them holds the inverse cursor */
  render(width: number): { lines: string[]; cursorLine: number } {
    const w = Math.max(1, width);
    const logical: NoteCell[][] = [[]];
    let cursorLogical = 0;
    for (let i = 0; i < this.chars.length; i++) {
      const g = this.chars[i]!;
      if (i === this.cursor) {
        cursorLogical = logical.length - 1;
        if (g !== "\n") {
          logical[logical.length - 1]!.push({ g, cursor: true });
          continue;
        }
      }
      if (g === "\n") logical.push([]);
      else logical[logical.length - 1]!.push({ g });
    }
    if (this.cursor === this.chars.length) cursorLogical = logical.length - 1;

    const lines: string[] = [];
    let cursorLine = 0;
    let found = false;
    for (const [index, cells] of logical.entries()) {
      const wrapped = wrapNoteCells(cells, w);
      // the cursor at the end of a line (or on a newline) is a cell after the last character
      if (index === cursorLogical && !wrapped.cursorFound) {
        const last = wrapped.rows.at(-1)!;
        if (noteCellsWidth(last) + 1 <= w) last.push({ g: " ", cursor: true });
        else wrapped.rows.push([{ g: " ", cursor: true }]);
      }
      for (const row of wrapped.rows) {
        let hasCursor = false;
        const text = row
          .map((cell) => {
            if (cell.cursor) {
              hasCursor = true;
              return c.inverse(cell.g);
            }
            return cell.g;
          })
          .join("");
        if (hasCursor && !found) {
          cursorLine = lines.length;
          found = true;
        }
        lines.push(text);
      }
    }
    if (!found) cursorLine = Math.max(0, lines.length - 1);
    return { lines, cursorLine };
  }
}

/** R on a finished run: write what should be better, several lines allowed; ctrl+s sends it */
export class NotesDialog implements Dialog {
  private readonly title: string;
  private readonly message: string;
  private readonly onSubmit: (notes: string) => void;
  private readonly onClose: () => void;
  private readonly note = new NoteArea();
  private error: string | undefined;
  /** First line of the notes shown: it follows the cursor */
  private scroll = 0;

  constructor(title: string, message: string, onSubmit: (notes: string) => void, onClose: () => void, initial: { notes?: string; error?: string } = {}) {
    this.title = title;
    this.message = message;
    this.onSubmit = onSubmit;
    this.onClose = onClose;
    if (initial.notes) this.note.setValue(initial.notes);
    this.error = initial.error;
  }

  private submit(): void {
    const notes = this.note.getValue().trim();
    if (!notes) {
      this.error = "Please write what should be better.";
      return;
    }
    this.error = undefined;
    this.onSubmit(notes);
  }

  handleInput(data: string): void {
    if (matchesKey(data, "escape")) {
      this.onClose();
      return;
    }
    if (matchesKey(data, "ctrl+s")) {
      this.submit();
      return;
    }
    this.error = undefined;
    this.note.handleInput(data);
  }

  paste(text: string): void {
    this.error = undefined;
    this.note.handleInput(text);
  }

  render(width: number, height = 24): string[] {
    const w = dialogWidth(width, 80);
    const inner = w - 4;
    // The border takes two rows; everything below has to fit into the rest
    const maxRows = Math.max(1, height - 2);
    let message = wrapText(this.message, inner);
    let error = this.error ? wrapText(c.red(this.error), inner) : [];
    const keys = wrapText(c.gray("ctrl+s return · ⏎ new line · esc cancel"), inner);
    const gaps = { afterMessage: true, beforeError: true, beforeKeys: true };
    const gapCount = () => Number(gaps.afterMessage) + Number(gaps.beforeError && error.length > 0) + Number(gaps.beforeKeys);
    // Always keep the keys and one row of the notes; give up gaps first, then the message, then the reason
    while (message.length + error.length + keys.length + gapCount() + 1 > maxRows) {
      if (gaps.afterMessage) gaps.afterMessage = false;
      else if (gaps.beforeError && error.length > 0) gaps.beforeError = false;
      else if (gaps.beforeKeys) gaps.beforeKeys = false;
      else if (message.length > 0) message = message.slice(0, -1);
      else if (error.length > 0) error = error.slice(0, -1);
      else break;
    }
    const maxNote = Math.max(1, maxRows - message.length - error.length - keys.length - gapCount());
    const area = this.note.render(Math.max(1, inner - 2));
    const rows = Math.min(area.lines.length, maxNote);
    const maxScroll = Math.max(0, area.lines.length - rows);
    if (area.cursorLine < this.scroll) this.scroll = area.cursorLine;
    else if (area.cursorLine >= this.scroll + rows) this.scroll = area.cursorLine - rows + 1;
    this.scroll = Math.max(0, Math.min(this.scroll, maxScroll));
    const shown = area.lines.slice(this.scroll, this.scroll + rows);

    const lines: string[] = [];
    lines.push(...message);
    if (gaps.afterMessage && message.length > 0) lines.push("");
    for (const line of shown) lines.push(`  ${line}`);
    if (error.length > 0) {
      if (gaps.beforeError) lines.push("");
      lines.push(...error);
    }
    if (gaps.beforeKeys) lines.push("");
    lines.push(...keys);
    return box(lines.slice(0, maxRows).map((l) => ` ${l}`), w, { border: c.lightBlue, title: c.white(this.title) });
  }
}

// ------------------------------------------------------------------ Confirmation

export class ConfirmDialog implements Dialog {
  private readonly title: string;
  private readonly message: string;
  private readonly onYes: () => void;
  private readonly onNo: () => void;
  private readonly danger: boolean;

  constructor(title: string, message: string, onYes: () => void, onNo: () => void, danger = false) {
    this.title = title;
    this.message = message;
    this.onYes = onYes;
    this.onNo = onNo;
    this.danger = danger;
  }

  handleInput(data: string): void {
    if (data === "y" || data === "Y" || data === "j" || data === "J") this.onYes();
    else if (data === "n" || data === "N" || matchesKey(data, "escape")) this.onNo();
  }

  render(width: number): string[] {
    const w = dialogWidth(width, 70);
    const lines = [...wrapText(this.message, w - 4), "", c.gray("y yes · n no")];
    return box(lines.map((l) => ` ${l}`), w, { border: this.danger ? c.red : c.lightBlue, title: c.white(this.title) });
  }
}

// ------------------------------------------------------------------ Start the autopilot

const SKIP_LABEL: Record<SkipKind, string> = {
  "own run": "with its own run",
  blocked: "blocked",
  "not ready": "not ready-for-agent",
  "not committed": "not committed",
  elsewhere: "for another reason",
};

/** "37 with its own run · 12 tickets blocked · 48 over the limit of 10" */
function leftOut(plan: AutoPreview): string {
  const groups = new Map<string, string[]>();
  const add = (label: string, number: string) => groups.set(label, [...(groups.get(label) ?? []), number]);
  for (const s of plan.skipped) add(SKIP_LABEL[s.kind], s.number);
  for (const number of plan.beyond) add(`over the limit of ${plan.maxTickets}`, number);
  return [...groups].map(([label, numbers]) => `${numbers.length > 4 ? `${numbers.length} tickets` : numbers.join(", ")} ${label}`).join(" · ");
}

/** What a pass would do: its limits on top, a line per ticket that scrolls if there are many, and the keys always in sight */
export class AutopilotDialog implements Dialog {
  private readonly plan: AutoPreview;
  private readonly onYes: () => void;
  private readonly onNo: () => void;
  private scroll = 0;
  private page = 1;

  constructor(plan: AutoPreview, onYes: () => void, onNo: () => void) {
    this.plan = plan;
    this.onYes = onYes;
    this.onNo = onNo;
  }

  handleInput(data: string): void {
    const step = scrollKey(data);
    if (step) this.scroll += scrollLines(step, this.page);
    // j moves down as everywhere on the board, so here it is not a "ja"
    else if (matchesKey(data, "down") || data === "j") this.scroll += 1;
    else if (matchesKey(data, "up") || data === "k") this.scroll -= 1;
    else if (data === "y" || data === "Y") this.onYes();
    else if (data === "n" || data === "N" || matchesKey(data, "escape")) this.onNo();
    this.scroll = Math.max(0, this.scroll);
  }

  /** The tickets in the order they would run, then those left out with why */
  private list(width: number): string[] {
    const { order, skipped, beyond, maxTickets } = this.plan;
    const number = Math.max(...[...order, ...skipped].map((t) => t.number.length)) + 2;
    const workflows = order.map((t) => sanitize(t.workflow ?? ""));
    const workflow = Math.min(Math.floor(width / 3), Math.max(...workflows.map((name) => name.length)));
    const title = Math.max(8, width - number - (workflow > 0 ? workflow + 2 : 0));
    const lines = order.map((t, i) => `${c.gray(fit(t.number, number))}${c.white(fit(sanitize(t.title), title))}${workflow > 0 ? `  ${c.gray(fit(workflows[i]!, workflow))}` : ""}`);
    if (skipped.length > 0) {
      lines.push("", c.gray("Not run:"));
      for (const s of skipped) {
        wrapText(sanitize(s.reason), Math.max(8, width - number)).forEach((l, i) => lines.push(`${c.gray(fit(i === 0 ? s.number : "", number))}${c.gray(l)}`));
      }
    }
    if (beyond.length > 0) lines.push("", ...wrapText(`Over the limit of ${maxTickets}: ${someNumbers(beyond)}`, width).map((l) => c.gray(l)));
    return lines;
  }

  render(width: number, height: number): string[] {
    const { plan } = this;
    const w = dialogWidth(width, 84);
    const inner = w - 4;
    const gray = (text: string) => wrapText(text, inner).map((l) => c.gray(l));
    const n = plan.order.length;
    const chosen = plan.only?.length;
    const count = chosen === undefined ? `${n}` : chosen > n ? `${n} of ${chosen} chosen` : `${n} chosen`;
    const head = [
      ...wrapText(c.bold(c.white(`${count} ticket${(chosen ?? n) === 1 ? "" : "s"}, one after another · at most ${plan.hours} h`)), inner),
      ...gray(`onto a new branch auto/${plan.feature}-<date> from ${plan.from}; ${plan.from} stays as it is`),
    ];
    const list = this.list(inner);
    const discards = plan.replaces ? wrapText(`Pass ${plan.replaces.id} merged no ticket: it is discarded first (its branch ${plan.replaces.branch} is deleted).`, inner).map((l) => c.orange(l)) : [];
    const foot = [
      ...discards,
      ...gray(
        `Retries a run that fails on a model error or lost its box (5, 15, 30 and then every 60 minutes, until its deadline), halts at another failure; afterwards merge the branch into ${plan.from} or drop it.`,
      ),
    ];
    const keys = "y start · n cancel";
    // the frame and the blank lines around the list and above the keys
    const around = 2 + 3 + 1;
    if (head.length + list.length + foot.length + around <= height) {
      this.scroll = 0;
      return this.frame([...head, "", ...list, "", ...foot, "", c.gray(keys)], w);
    }
    // the end of the list, with the tickets left out, may be out of sight: name them in short
    const out = leftOut(plan);
    // after the discarded pass, which matters most if the window has room for little
    if (out) foot.splice(discards.length, 0, ...gray(`Not run: ${out}`));
    const tight = height < head.length + foot.length + around + 6;
    const gap = tight ? [] : [""];
    // on a very small window the words around the list go first, then the list; the keys stay
    const rows = height - 2 - 1 - gap.length * 3;
    const room = Math.max(0, rows - 3);
    const top = head.slice(0, room);
    const bottom = foot.slice(0, Math.max(0, room - top.length));
    const page = Math.max(1, rows - top.length - bottom.length - 1);
    this.page = page;
    this.scroll = Math.min(this.scroll, Math.max(0, list.length - page));
    const below = list.length - this.scroll - page;
    const more = [this.scroll > 0 ? `↑ ${this.scroll}` : "", below > 0 ? `↓ ${below}` : ""].filter(Boolean).join(" · ");
    const shown = [...list.slice(this.scroll, this.scroll + page), ...(more ? [c.darkGray(`${more} more`)] : [])];
    return this.frame([...top, ...gap, ...shown, ...gap, ...bottom, ...gap, c.gray(more ? `${keys} · ↑↓ scroll` : keys)], w);
  }

  private frame(lines: string[], width: number): string[] {
    return box(lines.map((l) => ` ${l}`), width, { border: c.lightBlue, title: c.white(`Start autopilot · ${this.plan.feature}`) });
  }
}
