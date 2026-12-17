// The screen of the board: shows what BoardApp draws, puts the live log and the diff in their place,
// and turns OpenTUI's keys, mouse and pasted text into the board's.

import { BoxRenderable, type CliRenderer, type KeyEvent, RGBA, TextRenderable } from "@opentui/core";
import { type AppOptions, BoardApp, type Body, type Pane } from "../tui/app.ts";
import { sanitize, visibleWidth } from "../tui/draw.ts";
import type { ProgramStatus } from "../tui/board-status.ts";
import { keyData } from "../tui/keys.ts";
import { styled } from "./ansi.ts";
import { DiffPane } from "./diff-pane.ts";
import { LogPane } from "./log-pane.ts";
import { C, syntaxStyle } from "./theme.ts";

/** OpenTUI's names of the keys whose name is another one here */
const NAMES: Record<string, string> = { return: "enter", linefeed: "enter", kpenter: "enter", esc: "escape", pageup: "pageUp", pagedown: "pageDown" };

/** A key as the board takes it: its text, or the sequence of a key without one; undefined if it knows none */
export function dataOf(key: Pick<KeyEvent, "name" | "ctrl" | "meta" | "option" | "shift" | "sequence">): string | undefined {
  const name = NAMES[key.name] ?? key.name;
  const alt = key.meta || key.option;
  if (key.ctrl) return keyData(`ctrl+${name}`);
  if (alt) return keyData(`alt+${name}`) ?? (name === "b" ? keyData("alt+left") : name === "f" ? keyData("alt+right") : undefined);
  const known = (key.shift ? keyData(`shift+${name}`) : undefined) ?? keyData(name);
  if (known) return known;
  // text: one character, whatever it takes to type it
  return key.sequence && !/\p{Control}/u.test(key.sequence) ? key.sequence : undefined;
}

const within = (box: BoxRenderable, at: { x: number; y: number }) => box.visible && at.x >= box.x && at.x < box.x + box.width && at.y >= box.y && at.y < box.y + box.height;

export interface ScreenOptions extends Omit<AppOptions, "tui" | "terminal" | "pane"> {
  /** Text was marked with the mouse: the terminal cannot copy it itself */
  onMark?: (text: string) => void;
  /** The board cannot be drawn: it would fail again with the next frame */
  onFail: (err: Error) => void;
}

export function mountScreen(renderer: CliRenderer, options: ScreenOptions): { app: BoardApp; close: () => void } {
  const style = syntaxStyle(renderer);
  let pressed: { x: number; y: number } | undefined;
  /** The press was one on the list, and the mouse has not moved since */
  let clicking = false;
  const root = new BoxRenderable(renderer, {
    width: "100%", height: "100%",
    // on release in the same place: a press may also start marking text
    onMouseDown: (event) => {
      pressed = event.button === 0 ? { x: event.x, y: event.y } : undefined;
      clicking = app.onList(event.x);
    },
    onMouseDrag: (event) => {
      if (pressed && (pressed.x !== event.x || pressed.y !== event.y)) clicking = false;
    },
    onMouseUp: (event) => {
      if (pressed && pressed.x === event.x && pressed.y === event.y) app.click(event.x, event.y);
      pressed = undefined;
    },
    onMouseScroll: (event) => {
      const direction = event.scroll?.direction;
      // over the log or the diff it has scrolled that already; what is around them says how far
      if (within(place, event) && !dialog.visible) requestRender();
      else if (direction === "up" || direction === "down") app.wheel(direction === "up" ? -1 : 1, event.x);
      event.stopPropagation();
    },
  });
  const layer = (zIndex: number) => new TextRenderable(renderer, { content: "", fg: C.text, position: "absolute", left: 0, top: 0, wrapMode: "none", selectable: true, zIndex });
  const lines = layer(0);
  const dialog = layer(20);
  // blanks let what is under them through, unless they have a background: the terminal's own
  dialog.bg = RGBA.defaultBackground();
  const place = new BoxRenderable(renderer, { position: "absolute", zIndex: 10, visible: false });
  for (const part of [lines, place, dialog]) root.add(part);
  renderer.root.add(root);

  // ---------------------------------------------------------------- The log and the diff

  let shown: ({ key: string } & ({ kind: "log"; pane: LogPane } | { kind: "diff"; pane: DiffPane })) | undefined;
  const pane: Pane = {
    scrollBy: (n) => shown?.pane.scrollBy(n),
    scrollTo: (edge) => shown?.pane.scrollTo(edge),
    toFile: (direction) => void (shown?.kind === "diff" && shown.pane.toFile(direction)),
    toggleSplit: () => void (shown?.kind === "diff" && shown.pane.toggleSplit()),
    get page() {
      return shown?.pane.page ?? 10;
    },
    get below() {
      return shown?.pane.below ?? 0;
    },
  };
  const drop = () => {
    shown?.pane.box.destroyRecursively();
    shown = undefined;
  };
  const showBody = (content: Body) => {
    const key = content.kind === "log" ? `log ${content.run.id}` : `diff ${content.text}`;
    if (shown?.key !== key) {
      drop();
      shown = content.kind === "log" ? { key, kind: "log", pane: new LogPane(renderer, style) } : { key, kind: "diff", pane: new DiffPane(renderer, style, content.text) };
      place.add(shown.pane.box);
    }
    if (content.kind === "log" && shown?.kind === "log") shown.pane.update(content.log);
  };

  // ---------------------------------------------------------------- Drawing

  const content = new WeakMap<TextRenderable, string>();
  const setLines = (to: TextRenderable, text: string[]) => {
    const key = text.join("\n");
    if (content.get(to) === key) return;
    content.set(to, key);
    to.content = styled(text);
  };
  const draw = () => {
    if (renderer.isDestroyed) return;
    terminal.rows = renderer.height;
    terminal.columns = renderer.width;
    const screen = app.screen(renderer.width);
    setLines(lines, screen.lines);
    const { body } = screen;
    place.visible = body !== undefined;
    if (body) {
      Object.assign(place, { left: body.left, top: body.top, width: body.width, height: body.height });
      showBody(body.content);
    } else drop();
    dialog.visible = screen.dialog !== undefined;
    if (screen.dialog) {
      const width = Math.max(...screen.dialog.map(visibleWidth));
      dialog.left = Math.max(0, Math.floor((renderer.width - width) / 2));
      dialog.top = Math.max(0, Math.floor((renderer.height - screen.dialog.length) / 2));
      setLines(dialog, screen.dialog);
    }
  };
  const tryDraw = () => {
    try {
      draw();
    } catch (err) {
      options.onFail(err as Error);
    }
  };
  let asked = false;
  const requestRender = () => {
    if (asked) return;
    asked = true;
    queueMicrotask(() => {
      asked = false;
      tryDraw();
    });
  };

  /** A title or status the terminal does not take is no reason to end the board */
  const report = (to: () => void) => {
    try {
      to();
    } catch {
      // not set up yet, or closing
    }
  };
  const oneLine = (text: string) => sanitize(text).replaceAll("\n", " ").trim().slice(0, 500);
  const terminal = {
    rows: renderer.height,
    columns: renderer.width,
    // Herdr shows it (src/tui/board-status.ts); 0 turns it off
    setProgramStatus: (status: ProgramStatus) => {
      if (process.env.PI_PROGRAM_STATUS !== "0") report(() => renderer.setProgramStatus({ ...status, ...(status.message ? { message: oneLine(status.message) } : {}) }));
    },
    setTitle: (title: string) => report(() => renderer.setTerminalTitle(oneLine(title))),
  };

  const app = new BoardApp({ ...options, tui: { requestRender }, terminal, pane });

  // ---------------------------------------------------------------- Input

  renderer.keyInput.on("keypress", (key: KeyEvent) => {
    const data = dataOf(key);
    // the panes scroll by the board's keys alone
    key.preventDefault();
    if (data !== undefined) app.handleInput(data);
  });
  renderer.keyInput.on("paste", (event) => {
    event.preventDefault();
    app.paste(new TextDecoder().decode(event.bytes));
  });
  // a second click marks a word by itself: on the list it opens the line instead
  renderer.on("selection", (selection) => {
    if (clicking) return renderer.clearSelection();
    const text = selection.getSelectedText();
    if (text) options.onMark?.(text);
  });
  renderer.on("resize", tryDraw);
  const stop = options.manager.subscribe(requestRender);
  // times, the spinner and the age of a message
  const timer = setInterval(requestRender, 200);
  draw();

  return {
    app,
    close: () => {
      clearInterval(timer);
      stop();
      report(() => renderer.setProgramStatus({ state: "clear" }));
    },
  };
}
