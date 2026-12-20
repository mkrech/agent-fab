// agent-fab tool <name>: one call of a board tool, for the plugins, which reach agent-fab only through
// its command (plugin-shared/agent-fab.ts). JSON on stdin, so no text of the person or the model is in
// the process list, and one JSON object on stdout.
//
// What changes something takes two calls, because the plugin asks the person, in its own dialog: the
// first gives the question and does nothing, the second brings it back as agreed. Only exactly what
// the person agreed to is done: if the question is another one by then (the run moved on, a newer
// gate), the second call gives that instead.

import { startedByFab } from "../env.ts";
import { type Confirm, runBoardTool } from "./board-tools.ts";

/** Counts up when a plugin from before could not read the answer, or its call would mean something else */
export const TOOL_FORMAT = 1;

export interface ToolQuestion {
  title: string;
  message: string;
  about?: string;
}

/** On stdin */
export interface ToolInput {
  params?: object;
  /** Where the agent runs: the daemon of its repo is started when needed */
  cwd?: string;
  /** Somebody can be asked; without it, what needs a yes is refused */
  canAsk?: boolean;
  /** The question the person said yes to */
  agreed?: ToolQuestion;
}

/** On stdout: the result, a question to ask first (with what to tell the model after a no), or an error */
export type ToolOutput = { format: number; notes?: string[] } & ({ result: string } | { question: ToolQuestion; declined: string } | { error: string });

/** Whether the person said yes to this question: told by about where it has one, else by its text */
const isAgreed = (question: ToolQuestion, agreed: ToolQuestion | undefined) =>
  agreed !== undefined && question.title === agreed.title && (question.about ?? question.message) === (agreed.about ?? agreed.message);

export async function toolCall(args: readonly string[], input: string): Promise<{ output: string; code: number }> {
  const notes: string[] = [];
  const answer = (out: { result: string } | { question: ToolQuestion; declined: string } | { error: string }) => ({
    output: JSON.stringify({ format: TOOL_FORMAT, ...(notes.length > 0 ? { notes } : {}), ...out } satisfies ToolOutput),
    code: "error" in out ? 1 : 0,
  });
  try {
    if (args.length !== 1) throw new Error("tool takes the name of one board tool, and its call as JSON on stdin");
    if (startedByFab()) throw new Error("The agent of a run cannot use the board it runs on");
    const { params = {}, cwd, canAsk, agreed } = (input.trim() ? JSON.parse(input) : {}) as ToolInput;
    let unanswered: ToolQuestion | undefined;
    const confirm: Confirm = async (title, message, about) => {
      const question = { title, message, ...(about !== undefined ? { about } : {}) };
      if (isAgreed(question, agreed)) return true;
      unanswered = question;
      return false;
    };
    const text = await runBoardTool(args[0]!, params, cwd === undefined ? undefined : { cwd, notify: (note) => void notes.push(note) }, canAsk ? confirm : undefined);
    return answer(unanswered ? { question: unanswered, declined: text } : { result: text });
  } catch (err) {
    return answer({ error: (err as Error).message });
  }
}
