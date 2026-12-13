// opencode plugin of agent-fab, TUI part without rendering (tui.tsx draws): the status line text and
// /board, which answers a waiting question through opencode's dialogs or shows the boards.

import { type Here, answerRun, answeredByPerson, optionList, overview } from "../src/control/board-tools.ts";
import type { BoardSummary, WaitingRun } from "../src/control/board-watch.ts";

/** The parts of opencode's TUI ui this plugin uses (see @opencode/plugin/tui, Context["ui"]) */
export interface TuiUi {
  readonly toast: { show(options: { title?: string; message: string; variant?: "info" | "success" | "warning" | "error"; duration?: number }): void };
  readonly dialog: {
    alert(options: { title: string; message: string }): Promise<void>;
    prompt(options: { title: string; description?: string; placeholder?: string }): Promise<string | undefined>;
    select<Value>(options: {
      title: string;
      placeholder?: string;
      options: readonly { title: string; value: Value; description?: string; category?: string }[];
    }): Promise<Value | undefined>;
  };
}

/** "app: 1 running · 1 waiting"; the status line puts the ◆ before it */
export function statusText(summary: BoardSummary): string {
  const parts = [`${summary.running} running`];
  if (summary.waiting > 0) parts.push(`${summary.waiting} waiting`);
  return `${summary.where}: ${parts.join(" · ")}`;
}

type Answer = { choice: string } | { text: true };

/** Ask the person for the answer to one waiting question and send it; the board's reply as toast */
export async function answerWaiting(ui: TuiUi, waiting: WaitingRun): Promise<void> {
  const { run, board } = waiting;
  const q = run.question;
  const options: { title: string; value: Answer; description?: string }[] = q.options.map((o) => ({
    title: o.key ? `[${o.key}] ${o.text}` : o.text,
    value: { choice: o.key ?? o.text },
  }));
  if (q.freeform) options.push({ title: q.options.length > 0 ? "Something else (free text) …" : "Answer in free text …", value: { text: true } });
  const answer = await ui.dialog.select<Answer>({ title: q.title, placeholder: `#${run.id} ${run.title}${q.message ? ` — ${q.message}` : ""}`, options });
  if (!answer) return;
  let params: { run: string; board: string; choice?: string; text?: string };
  if ("choice" in answer) {
    params = { run: run.id, board, choice: answer.choice };
  } else {
    const text = await ui.dialog.prompt({ title: q.title, ...(q.message ? { description: q.message } : {}), placeholder: "Your answer" });
    if (!text?.trim()) return;
    params = { run: run.id, board, text };
  }
  try {
    ui.toast.show({ title: "agent-fab", message: await answerRun(params, answeredByPerson), variant: "success" });
  } catch (err) {
    ui.toast.show({ title: "agent-fab", message: (err as Error).message, variant: "error" });
  }
}

const OVERVIEW = "overview" as const;

/** /board: pick a waiting question to answer, or see the boards (only that when nothing waits) */
export async function boardCommand(ui: TuiUi, waiting: WaitingRun[], here: Here): Promise<void> {
  const show = async () => ui.dialog.alert({ title: "agent-fab", message: await overview(undefined, undefined, true, here) });
  if (waiting.length === 0) return show();
  const picked = await ui.dialog.select<WaitingRun | typeof OVERVIEW>({
    title: "agent-fab: waiting for you",
    options: [
      ...waiting.map((w) => ({
        title: `#${w.run.id} ${w.run.question.title}`,
        description: `${w.run.title} · ${w.board} · ${optionList(w.run.question)}`,
        value: w,
      })),
      { title: "Show the boards", value: OVERVIEW, category: "agent-fab" },
    ],
  });
  if (picked === OVERVIEW) return show();
  if (picked) await answerWaiting(ui, picked);
}
