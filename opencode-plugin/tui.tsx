// opencode plugin of agent-fab, TUI part: the boards' state in the status line, a toast for every new
// question, and /board (also in the command palette) to answer a waiting question or see the
// boards. The logic is in tui-logic.ts; this file only draws. opencode compiles it (Solid JSX with
// OpenTUI elements), so agent-fab's own typecheck and tests leave it out.

import type { Plugin } from "@opencode/plugin/tui";
import { questionNotice, watchBoards } from "../src/control/board-watch.ts";
import { boardCommand, statusText } from "./tui-logic.ts";
import { startedByFab } from "../src/env.ts";

type Context = Parameters<Parameters<typeof Plugin.define>[0]["setup"]>[0];

export default {
  id: "agent-fab",
  setup(context: Context) {
    // opencode sessions started by agent-fab itself (the agents of a run) show nothing
    if (startedByFab()) return;
    const here = { cwd: context.location?.directory ?? process.cwd() };
    // reactive store: the status line redraws when it changes
    const [state, update] = context.storage.memory("agent-fab", { initial: { text: "", waiting: 0 } });

    const watch = watchBoards({
      onChange(summary) {
        update((draft) => {
          draft.text = summary ? statusText(summary) : "";
          draft.waiting = summary?.waiting ?? 0;
        });
      },
      onQuestions(board, runs) {
        context.ui.toast.show({ title: "agent-fab", message: `${questionNotice(board, runs)} — /board to answer`, variant: "warning", duration: 8000 });
      },
    });

    const theme = context.theme;
    const status = () =>
      state.text ? (
        <text fg={state.waiting > 0 ? theme.text.feedback.warning.base : theme.text.muted}>◆ {state.text}</text>
      ) : null;
    // the prompt's footer shows on the home screen and in sessions
    const unclaim = [context.ui.slot({ append: "prompt.footer.status", render: status })];

    // global: reachable from the command palette and the prompt's slash completion too
    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "agent-fab.board",
          title: "agent-fab: answer a waiting question or show the boards",
          group: "agent-fab",
          palette: true,
          slash: { name: "board" },
          run: () => boardCommand(context.ui, watch.waiting(), here),
        },
      ],
    }));

    return () => {
      watch.stop();
      for (const u of unclaim) u();
    };
  },
};
