// agent-fab's board in OpenTUI. The list of the default board over the full width; enter opens what is
// behind the selected line on the full screen: the live log or the open question of its run, the
// ticket, or the autopilot's pass or plan. v puts both side by side. D shows a run's diff. It only
// knows the Board interface (src/board/board.ts) and the backlog, as the board in src/tui/ does.
// What it has no key for yet (start one ticket, merge, deliver, stop or take over a pass) is there.

import { BoxRenderable, type CliRenderer, InputRenderable, type KeyEvent, TextRenderable } from "@opentui/core";
import { type AutoPreview, type AutoStartOptions, choiceBlocker } from "../src/board/auto.ts";
import type { Backlog } from "../src/board/backlog.ts";
import type { Board } from "../src/board/board.ts";
import type { SavedRuns } from "../src/board/saved-runs.ts";
import { type ListRow, buildRows, featureId, findRow, heldByPass, nextWanting, rowFeature, rowRun, selectable, stepRow } from "../src/board/list-rows.ts";
import type { PendingQuestion, QuestionAnswer } from "../src/engine/types.ts";
import { c } from "../src/tui/draw.ts";
import { lastEvent } from "../src/tui/list-view.ts";
import { DiffView } from "./diff-view.ts";
import { ListPane } from "./list-pane.ts";
import { LogPane } from "./log-pane.ts";
import { PlanPane, localPlan } from "./plan-pane.ts";
import { clean } from "./text.ts";
import { C, syntaxStyle } from "./theme.ts";

/** Below this width a list beside the details has no room for its titles */
const SPLIT_MIN_WIDTH = 110;

type Mode =
  /** The list, or the details of its selected line (see `open`) */
  | { kind: "list" }
  | { kind: "search" }
  /** The answer to a question: an option, the note field, or both */
  | { kind: "answer"; run: string; question: PendingQuestion; option: number; note: boolean }
  | { kind: "steer"; run: string; how: "steer" | "followUp" }
  | { kind: "diff"; view: DiffView }
  /** The daemon's plan of a pass, which y starts */
  | { kind: "confirm"; plan: AutoPreview; options: AutoStartOptions };

export interface BoardOptions {
  onQuit: () => void;
  warning?: string;
  /** The repo's tickets; without it the board shows the runs alone */
  backlog?: Pick<Backlog, "all" | "refreshIfStale">;
  /** When the runs that left the board ran, and what they used */
  saved?: Pick<SavedRuns, "past">;
  /** The repo as the header names it */
  label?: string;
  demo?: boolean;
  zebra?: boolean;
}

export function mountBoard(renderer: CliRenderer, board: Board, options: BoardOptions): void {
  const style = syntaxStyle(renderer);
  const root = new BoxRenderable(renderer, { width: "100%", height: "100%", flexDirection: "column" });
  const main = new BoxRenderable(renderer, { flexGrow: 1, flexBasis: 0, flexDirection: "row" });
  const list = new ListPane(renderer, {
    click: (at) => {
      if (mode.kind !== "list") return;
      message = undefined;
      if (at === index && !split) openDetail(true);
      else choose(at);
    },
    wheel: (step) => {
      if (mode.kind === "list") choose(stepRow(rows, index, step));
    },
  });
  const right = new BoxRenderable(renderer, { flexGrow: 1, flexBasis: 0, flexDirection: "column", border: true, borderStyle: "rounded", titleColor: C.text, paddingLeft: 1, paddingRight: 1 });
  const log = new LogPane(renderer, style);
  const plan = new PlanPane(renderer, style);
  const question = new TextRenderable(renderer, { content: "", fg: C.warn, flexShrink: 0, width: "100%" });
  const entry = new BoxRenderable(renderer, { flexDirection: "row", height: 1, flexShrink: 0, visible: false });
  const entryLabel = new TextRenderable(renderer, { content: "", fg: C.magenta, flexShrink: 0 });
  const input = new InputRenderable(renderer, { flexGrow: 1, textColor: C.text, focusedTextColor: C.text, backgroundColor: "transparent", focusedBackgroundColor: "transparent" });
  const footer = new TextRenderable(renderer, { content: "", height: 1, flexShrink: 0, paddingLeft: 1, truncate: true });

  entry.add(entryLabel);
  entry.add(input);
  for (const part of [log.box, plan.box, question, entry]) right.add(part);
  main.add(list.box);
  main.add(right);
  for (const part of [main, footer]) root.add(part);
  renderer.root.add(root);

  let mode: Mode = { kind: "list" };
  let message: { text: string; error: boolean } | undefined = options.warning ? { text: options.warning, error: true } : undefined;

  // ---------------------------------------------------------------- The list and its selection

  /** The details of the selected line have the whole screen */
  let open = false;
  /** v: the list and the details side by side */
  let split = false;
  let filter = "";
  let rows: ListRow[] = [];
  let index = -1;
  /** The selected line's id; none until a key chose one: runs show before the tickets are read, and the top stays the top */
  let chosen: string | undefined;
  /** The run on the selected line, whose log is watched */
  let selected: string | undefined;
  let unwatch: (() => void) | undefined;
  let allDone = false;
  const checks = new Set<string>();
  const folds = new Map<string, boolean>();

  const tickets = () => options.backlog?.all() ?? [];
  const passes = () => board.autopilot?.passes() ?? [];

  const syncList = () => {
    const input = { tickets: tickets(), runs: board.list(), passes: passes(), allDone, filter, folds, pastRun: (path: string, run?: string) => options.saved?.past(path, run) };
    // a check lasts while a pass could still run the ticket
    const checkable = new Set(buildRows({ ...input, filter: "", folds: new Map(input.tickets.map((t) => [t.feature, false])) }).flatMap((r) => (r.kind === "ticket" && r.checkable ? [r.id] : [])));
    for (const id of checks) if (!checkable.has(id)) checks.delete(id);
    rows = buildRows({ ...input, checked: checks });
    const found = findRow(rows, chosen);
    index = found >= 0 ? found : chosen === undefined ? 0 : Math.min(index, rows.length - 1);
    if (rows[index] && !selectable(rows[index]!)) index = stepRow(rows, index, index === rows.length - 1 ? -1 : 1);
    if (chosen !== undefined) chosen = rows[index]?.id;
    const run = rowRun(rows[index])?.id;
    if (run === selected) return;
    unwatch?.();
    log.clear();
    selected = run;
    unwatch = run ? board.watch(run) : undefined;
  };

  function choose(at: number): void {
    const row = rows[at];
    if (!row || !selectable(row)) return;
    chosen = row.id;
    draw();
  }

  const say = (text: string, error = false) => {
    message = { text: clean(text).replaceAll("\n", " "), error };
    draw();
  };
  const attempt = (action: () => unknown) => {
    Promise.resolve().then(action).catch((err: Error) => say(err.message, true));
  };

  const openDetail = (value: boolean) => {
    open = value;
    draw();
  };

  const setMode = (next: Mode) => {
    if (mode.kind === "diff") {
      root.remove(mode.view.box);
      mode.view.box.destroyRecursively();
      main.visible = true;
    }
    mode = next;
    if (next.kind === "diff") {
      main.visible = false;
      root.insertBefore(next.view.box, footer);
    }
    const typing = next.kind === "steer" || (next.kind === "answer" && next.note);
    if (next.kind === "list") input.value = "";
    if (typing) input.focus();
    else input.blur();
    draw();
  };

  // ---------------------------------------------------------------- Drawing

  const drawQuestion = (q: PendingQuestion) => {
    const option = mode.kind === "answer" ? mode.option : -1;
    const choices = q.options.map((o, i) => `${i === option ? "▶" : " "} ${o.key ? `[${o.key}] ` : ""}${clean(o.text)}`);
    return ["", clean(q.title), ...(q.message ? [clean(q.message)] : []), ...choices].join("\n");
  };

  /** The right side of a line without a run; returns its title */
  function drawPlan(): string | undefined {
    const row = rows[index];
    if (mode.kind === "confirm") {
      plan.plan(mode.plan);
      return ` Start autopilot · ${clean(mode.plan.feature)} `;
    }
    if (!row || rowRun(row)) return undefined;
    const feature = checkedFeature() ?? rowFeature(row);
    if (row.kind === "feature" && row.pass && checks.size === 0) {
      plan.pass(row.pass);
      return ` Autopilot · ${clean(row.feature)} `;
    }
    if (row.kind === "ticket" && checks.size === 0) {
      plan.ticket(row.ticket);
      return ` ${row.ticket.number} ${clean(row.ticket.title)} `;
    }
    if (!feature) return undefined;
    plan.plan(localPlan(tickets(), board.list(), passes(), feature, [...checks].filter((id) => id.startsWith(`${feature}/`))));
    return ` Autopilot would run · ${clean(feature)} `;
  }

  const listKeys = () => {
    const row = rows[index];
    const run = rowRun(row);
    const own = [
      run?.pending ? "a answer" : run && board.canSteer(run.id) ? "s steer" : "",
      open ? "" : row?.kind === "done" ? "t show/hide done" : run ? "⏎ log" : row?.kind === "feature" ? (row.pass ? "⏎ pass log" : "⏎ plan") : "⏎ ticket",
      run ? "D diff" : "",
      !open && row?.kind === "ticket" && row.checkable ? (row.checked ? "space uncheck" : "space check") : "",
      !open && row?.kind === "feature" ? `space ${row.folded ? "unfold" : "fold"}` : "",
      checks.size > 0 ? `s autopilot over ${checks.size} checked` : row?.kind === "feature" && !row.pass ? "s autopilot" : "",
      !open && checks.size > 0 ? "esc clear checks" : "",
    ];
    const all = open ? ["↑↓ scroll", "tab next for you", "esc back"] : [split ? "v list only" : "v split", rowFeature(row) && checks.size === 0 ? "* check all ready" : "", "tab next for you", "/ search", "q quit"];
    return [...own, ...all].filter(Boolean).join("  ");
  };

  /** The line above the keys: the plan for the checked tickets, else the last event */
  const ticker = (now: number): string => {
    const feature = checkedFeature();
    if (!feature) return lastEvent(board.list(), passes(), now);
    const { order, skipped } = localPlan(tickets(), board.list(), passes(), feature, [...checks]);
    const runs = order.length > 0 ? c.white(order.map((t) => t.number).join(" → ")) : c.orange("nothing to run");
    return `${c.cyan("autopilot would run")} ${runs}${skipped.length > 0 ? c.orange(`   not ${skipped.map((s) => `${s.number} (${s.reason})`).join(", ")}`) : ""}`;
  };

  function draw(): void {
    syncList();
    const now = Date.now();
    const { width, height } = renderer;
    const detail = open || split || mode.kind === "confirm" || mode.kind === "answer" || mode.kind === "steer";
    const beside = split && width >= SPLIT_MIN_WIDTH && !open;
    list.box.visible = !detail || beside;
    right.visible = detail;
    if (list.box.visible) {
      list.update(
        { rows, selected: index, now, runs: board.list(), repoLabel: options.label ?? board.repo, demo: options.demo ?? false, models: board.models, filter, filterActive: mode.kind === "search", ticker: ticker(now), zebra: options.zebra ?? true },
        beside ? Math.floor(width * 0.55) : width,
        height - 1,
      );
    }

    const run = selected ? board.get(selected) : undefined;
    const pending = run?.state.pending;
    right.title = drawPlan() ?? (run ? ` ${clean(run.state.title)} ` : "");
    right.borderColor = pending || mode.kind === "confirm" ? C.warn : C.line;
    plan.box.visible = !run || mode.kind === "confirm";
    log.box.visible = !plan.box.visible;
    const entries = run?.log ?? [];
    // the output a question is about (a plan, a review) belongs right above it
    log.update(
      pending?.details
        ? [...entries, { t: pending.createdAt, nodeId: pending.nodeId, kind: pending.detailsFormat === "markdown" ? "text" : "command", text: pending.details }]
        : run?.state.error ? [...entries, { t: run.state.updatedAt, nodeId: "", kind: "error", text: run.state.error }] : entries,
    );
    question.content = mode.kind === "confirm" ? "\nStart the autopilot?" : pending ? drawQuestion(pending) : "";
    entry.visible = mode.kind === "steer" || mode.kind === "answer";
    entryLabel.content = mode.kind === "steer" ? (mode.how === "steer" ? "steer › " : "follow-up › ") : "✎ note › ";

    const keys = {
      list: listKeys,
      search: () => "type to search   ⏎ keep   esc clear",
      confirm: () => "y start   n cancel   PgUp/PgDn scroll",
      answer: () => "shortcut/↑↓ select   tab note   ⏎ send   esc back",
      steer: () => "⏎ send   tab steer/follow-up   esc back",
      diff: () => (mode.kind === "diff" ? mode.view.hint : ""),
    }[mode.kind]();
    footer.content = message?.text ?? keys;
    footer.fg = message ? (message.error ? C.err : C.ok) : C.dim;
    renderer.requestRender();
  }

  // ---------------------------------------------------------------- Keys

  /** The feature of the checked tickets; a pass goes over one */
  const checkedFeature = () => {
    const [id] = checks;
    return id?.slice(0, id.lastIndexOf("/"));
  };

  /** space on a ticket: check it for a pass, or say why a pass could not run it */
  const toggleCheck = (row: Extract<ListRow, { kind: "ticket" }>) => {
    const t = row.ticket;
    if (checks.delete(t.id)) return;
    if (!row.checkable) {
      const held = heldByPass(passes()).get(t.id);
      const why = row.run ? `Ticket ${t.number} has a run of its own: a pass would skip it` : held ? `Ticket ${t.number} is merged in pass ${held} already` : row.plan ? `The running pass takes ticket ${t.number} in turn` : choiceBlocker(t);
      return say(why ?? `A pass could not run ticket ${t.number}`, true);
    }
    const feature = checkedFeature();
    if (feature && feature !== t.feature) return say(`A pass goes over one feature, and tickets of ${feature} are checked: esc clears them`, true);
    checks.add(t.id);
    const missing = t.openBlockers.filter((n) => !checks.has(`${t.feature}/${n}`));
    if (missing.length > 0) say(`Ticket ${t.number} waits for ${missing.join(", ")}: check ${missing.length > 1 ? "those" : "it"} too, or the pass skips ${t.number}`);
  };

  /** a: check every ticket of the feature a pass would run, or none */
  const checkAll = (feature: string) => {
    const ready = localPlan(tickets(), board.list(), passes(), feature, []);
    const ids = new Set([...ready.order.map((t) => t.number), ...ready.beyond].map((n) => `${feature}/${n}`));
    const all = ids.size > 0 && [...ids].every((id) => checks.has(id)) && checks.size === ids.size;
    checks.clear();
    if (ids.size === 0) return say(`No ticket of ${feature} is ready`, true);
    if (!all) for (const id of ids) checks.add(id);
  };

  /** s: the daemon's plan of a pass over the checked tickets, or the feature; y starts it */
  const planAutopilot = () => {
    const row = rows[index];
    const feature = checkedFeature() ?? (row?.kind === "feature" ? row.feature : undefined);
    if (!feature) return say("Check tickets with space, or select a feature's line", true);
    const { autopilot } = board;
    if (!autopilot) return say("The autopilot runs in the repo's daemon; this board has none", true);
    const start: AutoStartOptions = checks.size > 0 ? { tickets: [...checks] } : {};
    attempt(async () => {
      const preview = await autopilot.preview(feature, start);
      if (preview.order.length === 0) return say(`Nothing for the autopilot in ${feature}: ${preview.skipped.map((s) => `${s.number} ${s.reason}`).join("; ") || "no ready ticket"}`, true);
      if (mode.kind === "list") setMode({ kind: "confirm", plan: preview, options: start });
    });
  };

  const startAutopilot = (m: Extract<Mode, { kind: "confirm" }>) => {
    setMode({ kind: "list" });
    attempt(async () => {
      const pass = await board.autopilot!.start(m.plan.feature, m.options);
      checks.clear();
      chosen = featureId(m.plan.feature);
      say(`Autopilot pass ${pass.id} started on ${pass.branch}`);
    });
  };

  /** What the details show: scrolled by the keys */
  const pane = () => (plan.box.visible ? plan.box : log.box);

  /** The search, typed into the list's header */
  const searchKey = (key: KeyEvent): void => {
    if (key.name === "return") return setMode({ kind: "list" });
    if (key.name === "escape") {
      filter = "";
      return setMode({ kind: "list" });
    }
    if (key.name === "up" || key.name === "down") choose(stepRow(rows, index, key.name === "up" ? -1 : 1));
    else if (key.name === "backspace") filter = [...filter].slice(0, -1).join("");
    else if (!key.ctrl && !key.meta && clean(key.sequence) === key.sequence && [...key.sequence].length === 1) filter += key.sequence;
  };

  /** Keys of the list and of the details; false: not one of them */
  const listKey = (key: KeyEvent): boolean => {
    const row = rows[index];
    const feature = rowFeature(row);
    const up = key.name === "up" || key.name === "k";
    const running = selected !== undefined && board.canSteer(selected);
    if (up || key.name === "down" || key.name === "j") {
      if (open) pane().scrollBy(up ? -1 : 1);
      else choose(stepRow(rows, index, up ? -1 : 1));
    }
    else if (key.name === "tab") choose(nextWanting(rows, index));
    else if (open && (key.name === "escape" || key.name === "q")) open = false;
    else if (key.name === "a" && rowRun(row)?.pending) openRun();
    else if (key.name === "s" && running && checks.size === 0) openRun();
    else if (key.name === "s") planAutopilot();
    else if (key.name === "d" && key.shift) openDiff();
    else if (key.name === "return" && open) openRun();
    else if (open) return false;
    else if (key.name === "space" && row?.kind === "ticket") toggleCheck(row);
    else if (key.name === "space" && row?.kind === "feature") folds.set(row.feature, !row.folded);
    else if (key.sequence === "*" && feature) checkAll(feature);
    else if (key.sequence === "/") setMode({ kind: "search" });
    else if (key.name === "c" && board.models.state === "failed") attempt(() => board.checkAllModels());
    else if (key.name === "v") {
      if (!split && renderer.width < SPLIT_MIN_WIDTH) say(`Side by side needs ${SPLIT_MIN_WIDTH} columns, this terminal has ${renderer.width}: enter opens the details`, true);
      else split = !split;
    }
    else if (key.name === "t" || (key.name === "return" && row?.kind === "done")) allDone = !allDone;
    else if (key.name === "escape") {
      if (checks.size > 0) checks.clear();
      else filter = "";
    } else if (key.name === "return" && row) open = true;
    else return false;
    return true;
  };

  const openRun = () => {
    const id = selected;
    const pending = id ? board.get(id)?.state.pending : undefined;
    if (!id) return;
    if (pending) {
      const editor = pending.kind === "extension" && pending.method === "editor";
      input.value = editor ? (pending.details ?? "") : "";
      setMode({ kind: "answer", run: id, question: pending, option: pending.options.length > 0 ? 0 : -1, note: pending.options.length === 0 });
    } else if (board.canSteer(id)) setMode({ kind: "steer", run: id, how: "steer" });
    else say("Nothing to answer, and steering only works during agent and prompt stages");
  };

  const openDiff = () => {
    const run = selected ? board.get(selected)?.state : undefined;
    if (!run) return;
    attempt(async () => {
      const text = await board.diff(run.id);
      // meanwhile another key may have opened something
      if (mode.kind === "list") setMode({ kind: "diff", view: new DiffView(renderer, style, clean(run.title), text) });
    });
  };

  const sendAnswer = (m: Extract<Mode, { kind: "answer" }>) => {
    const text = input.value.trim();
    const option = m.question.options[m.option];
    if (!option && !text && m.question.options.length > 0) return;
    // the daemon answers whatever question is open: not a newer one than the one on the screen
    if (board.get(m.run)?.state.pending?.id !== m.question.id) {
      setMode({ kind: "list" });
      return say("This question is no longer open", true);
    }
    const answer: QuestionAnswer = option ? { value: option.value, ...(text ? { text } : {}) } : { text };
    setMode({ kind: "list" });
    attempt(async () => {
      if (!(await board.answer(m.run, answer))) say("This question is no longer open", true);
    });
  };

  const sendSteer = (m: Extract<Mode, { kind: "steer" }>) => {
    const text = input.value.trim();
    if (!text) return;
    setMode({ kind: "list" });
    attempt(async () => say((await board.steer(m.run, text, m.how)) ? "Sent" : "The stage has ended, nothing was sent", false));
  };

  /** true: handled here, the focused element does not get the key */
  const answerKey = (m: Extract<Mode, { kind: "answer" }>, key: KeyEvent): boolean => {
    const count = m.question.options.length;
    if (key.name === "escape") setMode(m.note && count > 0 ? { ...m, note: false } : { kind: "list" });
    else if (key.name === "return") sendAnswer(m);
    else if (key.name === "tab" && count > 0) setMode({ ...m, note: !m.note });
    else if (m.note) return false;
    else if (key.name === "up" || key.name === "down") {
      // one past the last option: none, for free text alone
      const last = m.question.freeform ? count : count - 1;
      setMode({ ...m, option: Math.min(last, Math.max(0, m.option + (key.name === "up" ? -1 : 1))) });
    } else {
      const index = m.question.options.findIndex((o) => o.key !== undefined && o.key.toLowerCase() === key.name.toLowerCase());
      if (index >= 0) setMode({ ...m, option: index });
    }
    return true;
  };

  renderer.keyInput.on("keypress", (key: KeyEvent) => {
    message = undefined;
    const done = () => {
      key.preventDefault();
      draw();
    };
    if (key.ctrl && key.name === "c") return options.onQuit();
    if (key.name === "pageup" || key.name === "pagedown") {
      if (mode.kind === "diff") mode.view.handleKey(key);
      else {
        const step = key.name === "pageup" ? -1 : 1;
        if (right.visible) pane().scrollBy(step * Math.max(1, pane().viewport.height - 2));
        else {
          let at = index;
          for (let n = 0; n < list.page; n++) at = stepRow(rows, at, step);
          choose(at);
        }
      }
      return done();
    }
    if (mode.kind === "diff") {
      if (key.name === "q" || key.name === "escape") setMode({ kind: "list" });
      else mode.view.handleKey(key);
      return done();
    }
    if (mode.kind === "search") {
      searchKey(key);
      return done();
    }
    if (mode.kind === "confirm") {
      if (key.name === "y") startAutopilot(mode);
      else if (key.name === "n" || key.name === "escape") setMode({ kind: "list" });
      return done();
    }
    if (mode.kind === "answer") {
      if (answerKey(mode, key)) done();
      return;
    }
    if (mode.kind === "steer") {
      if (key.name === "escape") setMode({ kind: "list" });
      else if (key.name === "tab") setMode({ ...mode, how: mode.how === "steer" ? "followUp" : "steer" });
      else if (key.name === "return") sendSteer(mode);
      else return;
      return done();
    }
    if (key.name === "q" && !open) return options.onQuit();
    if (listKey(key)) done();
    else draw();
  });

  board.subscribe(() => {
    // the question was answered elsewhere, or the run moved on
    if (mode.kind === "answer" && board.get(mode.run)?.state.pending?.id !== mode.question.id) {
      setMode({ kind: "list" });
      say("This question is no longer open", true);
    } else draw();
  });
  const { backlog } = options;
  backlog?.refreshIfStale(draw);
  // the times and the spinner of what runs; a board where nothing runs stays still
  let ticks = 0;
  const timer = setInterval(() => {
    if (++ticks % 5 === 0) backlog?.refreshIfStale(draw);
    if (list.box.visible && (board.list().some((r) => r.status === "running") || board.models.state === "checking")) draw();
  }, 200);
  renderer.once("destroy", () => clearInterval(timer));
  renderer.on("resize", draw);
  setMode({ kind: "list" });
}
