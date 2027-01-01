// The board tools as a coding agent gets them: names, descriptions and parameters, for the pi extension
// and the opencode plugin. What they do is in agent-fab (src/control/board-tools.ts); the pi extension
// reaches it through the agent-fab command (agent-fab.ts here). Nothing here imports from src/.

import { type TSchema, Type } from "typebox";

export interface BoardToolSpec {
  name: string;
  label: string;
  description: string;
  /** One line for the agent's list of tools */
  snippet: string;
  guidelines: string[];
  /** TypeBox, which is JSON Schema */
  parameters: TSchema;
}

const boardParam = (needed: string) => Type.Optional(Type.String({ description: `Board name as shown (e.g. app, work/app, demo 2), repo name or path; ${needed}` }));

export const BOARD_TOOLS: readonly BoardToolSpec[] = [
  {
    name: "board_status",
    label: "Board status",
    description:
      "Show the running agent-fab boards (they run a repo's tickets and workflows with coding agents): their runs, where each stands " +
      "(Working, Pending, Verify, Merge), the open questions with the options to answer them, and the backlog " +
      "(open tickets: ready, blocked by other tickets, or waiting for a human). " +
      "For each run: its changes (files, ±lines), whether its base branch moved, why it cannot be merged yet, and " +
      "whether its worktree or box is gone. Pass run to see one run with its branch and its worktree or box (a box's " +
      "files are reached with agent-fab shell and agent-fab files), and the full context of its question, or ticket to read one ticket in full.",
    snippet: "Show agent-fab runs, the questions waiting for an answer and the backlog of tickets",
    guidelines: ["Use board_status when the user asks about agent-fab, its runs, gates, tickets or what waits for them."],
    parameters: Type.Object({
      board: boardParam("default: all running boards"),
      run: Type.Optional(Type.String({ description: "Run id (e.g. a3d7d8) to show one run in full" })),
      ticket: Type.Optional(Type.String({ description: "Ticket id (calc/03), number (03) or path to read one ticket in full" })),
    }),
  },
  {
    name: "board_answer",
    label: "Board answer",
    description:
      'Answer the open question of a agent-fab run: a human gate of the workflow (e.g. "Accept plan?") or a dialog of the ' +
      "run's agent. Give choice (shortcut key, option text) and/or text (free text, or a note along with the choice that " +
      "the run passes on).",
    snippet: "Answer a agent-fab run's open question (gate)",
    guidelines: [
      "Use board_answer only with the answer the user asked for; never decide a agent-fab gate on your own.",
      "Before board_answer, check the options with board_status unless the user named one exactly.",
      "Pass the user's note to board_answer verbatim in text: the run passes it on to the agent as written.",
    ],
    parameters: Type.Object({
      run: Type.String({ description: "Run id, e.g. a3d7d8" }),
      choice: Type.Optional(Type.String({ description: "Option: shortcut key (A) or text (Accept)" })),
      text: Type.Optional(
        Type.String({ description: "Free text, or a note along with the choice. Pass the user's words verbatim: same wording, case and language, no rephrasing" }),
      ),
      board: boardParam("needed when the run id exists on several boards"),
    }),
  },
  {
    name: "board_start_ticket",
    label: "Board start ticket",
    description:
      "Start a run for a ticket in a agent-fab's backlog: the workflow its Workflow: line names, else implement-ticket, which " +
      "implements it, runs the checks, reviews it against the acceptance criteria and marks it resolved; the user merges it on the board. " +
      "Asks the user first. Only tickets that are ready (not blocked, ready-for-agent, committed, no run yet) can start.",
    snippet: "Start a run for a agent-fab backlog ticket (asks the user first)",
    guidelines: [
      "Use board_start_ticket only when the user asks to start or work on a ticket; never start tickets on your own.",
      "Before board_start_ticket, check with board_status that the ticket is startable unless the user named it exactly.",
    ],
    parameters: Type.Object({
      ticket: Type.String({ description: "Ticket id (calc/03), number (03) or path" }),
      board: boardParam("needed when several boards have the ticket"),
    }),
  },
  {
    name: "board_create_ticket",
    label: "Board create ticket",
    description:
      "Add a ticket to a running agent-fab board's backlog, as the key n on the board does: agent-fab writes it in the backlog's " +
      "format (.scratch/<feature>/issues/<NN>-<title>.md: title, What to build, Blocked by, Status ready-for-agent, " +
      "acceptance criteria as checkboxes) at the next free number of its feature and commits only that file. " +
      "A ticket is one run of its workflow, by default implement-ticket: it implements the ticket, runs the checks and reviews the result " +
      "against the acceptance criteria. Asks the user first. Returns the new ticket's id (feature/NN).",
    snippet: "Add a ticket to a agent-fab board's backlog (asks the user first)",
    guidelines: [
      "Use board_create_ticket when the user asks to add, create or write tickets for the agent-fab backlog; never write ticket files under .scratch yourself.",
      "Keep each ticket small enough for one run: one behaviour or change, with acceptance criteria that a reviewer can check (observable behaviour, a command and its output, a test that passes).",
      "For several dependent tickets, create them in order and pass the numbers returned for earlier tickets in blockedBy.",
      "Leave workflow out unless the user names one, or the ticket is clearly trivial (a typo, a text, a constant: quick-ticket) or risky (data loss, security, money, a central interface: thorough-ticket). versions-ticket only when the user wants to see it grow step by step. research-ticket for a ticket that asks a question instead of building something; the tickets that build on the answer are blocked by it. audit-ticket only for the last ticket of a feature that has a spec.md (.scratch/<feature>/spec.md), blocked by all its others: it checks the whole feature against the spec.",
      "Do not start tickets after creating them unless the user asks; board_start_ticket does that.",
    ],
    parameters: Type.Object({
      title: Type.String({ description: 'Short title, e.g. "Power operation (x^y)"' }),
      what: Type.Optional(Type.String({ description: "What to build: the behaviour or change, in one to a few sentences; the title when missing" })),
      criteria: Type.Optional(Type.Array(Type.String(), { description: "Acceptance criteria, one checkable statement each" })),
      blockedBy: Type.Optional(Type.Array(Type.String(), { description: 'Numbers of tickets of the same feature that must be resolved first, e.g. ["02"]' })),
      workflow: Type.Optional(
        Type.String({
          description:
            "Workflow the ticket runs, when it is not the default implement-ticket (one review): quick-ticket (only the checks, no review) for trivial work, thorough-ticket (two reviews) where a mistake is expensive, versions-ticket (version by version within a time budget) for large or open-ended work, research-ticket (a document with sources, no code) to answer a question, audit-ticket (no code, a ticket for each gap) to compare a finished feature with its spec.md; or a ticket workflow of the repo",
        }),
      ),
      feature: Type.Optional(
        Type.String({ description: "Feature folder under .scratch (lowercase, hyphens), e.g. calc; default: the most recently changed one, else backlog" }),
      ),
      board: boardParam("needed when several boards run and the agent is in none of their repos"),
    }),
  },
  {
    name: "board_merge",
    label: "Board merge",
    description:
      "Merge a finished agent-fab run into its base branch, as m on the board does: --no-ff merge of the run's branch (or its " +
      "last published version), then its worktree or box and branch are removed. Asks the user first and shows what is merged. " +
      "A run whose base branch moved since it started is not merged: the result says to update it on the board first.",
    snippet: "Merge a finished agent-fab run into its base branch (asks the user first)",
    guidelines: [
      "Use board_merge only when the user asks to merge a run; never merge runs on your own, also not after a review that passed.",
      "Before board_merge, check with board_status that the run shows [Merge] unless the user named it exactly.",
    ],
    parameters: Type.Object({
      run: Type.String({ description: "Run id, e.g. a3d7d8" }),
      board: boardParam("needed when the run id exists on several boards"),
    }),
  },
  {
    name: "board_discard",
    label: "Board discard",
    description:
      "Discard a finished agent-fab run, as d on the board does: its worktree or box and branch are deleted and nothing is merged. " +
      'With as="delivered" it finishes a run whose pull/merge request was merged instead (the request and the pushed branch stay). ' +
      "Asks the user first. Active runs must be cancelled first (board_cancel).",
    snippet: "Discard a finished agent-fab run, or finish a delivered one (asks the user first)",
    guidelines: [
      "Use board_discard only when the user asks to discard, throw away or clean up a run; never discard runs on your own.",
      'Pass as="delivered" only when the user says the run\'s pull/merge request was merged.',
    ],
    parameters: Type.Object({
      run: Type.String({ description: "Run id, e.g. a3d7d8" }),
      as: Type.Optional(
        Type.Union([Type.Literal("discarded"), Type.Literal("delivered")], {
          description: 'discarded (default): the work is thrown away; delivered: its pull/merge request was merged',
        }),
      ),
      board: boardParam("needed when the run id exists on several boards"),
    }),
  },
  {
    name: "board_cancel",
    label: "Board cancel",
    description:
      "Cancel a running or waiting agent-fab run, as x on the board does: its agent stops right away, the worktree or box and its " +
      "changes are kept, and the run can be resumed on the board (r) or discarded. Asks the user first.",
    snippet: "Cancel an active agent-fab run, keeping its worktree or box (asks the user first)",
    guidelines: ["Use board_cancel only when the user asks to cancel or stop a run; never cancel runs on your own."],
    parameters: Type.Object({
      run: Type.String({ description: "Run id, e.g. a3d7d8" }),
      board: boardParam("needed when the run id exists on several boards"),
    }),
  },
  {
    name: "board_diff",
    label: "Board diff",
    description:
      "Show the changes of a agent-fab run against its base branch, as D on the board does: the diff of its worktree or box " +
      "(new files once the run committed them; cut after 20k characters). stat=true gives only the number " +
      "of files and lines. Read-only.",
    snippet: "Show a agent-fab run's changes against its base branch",
    guidelines: [
      "Use board_diff when the user asks what a run changed, or before they decide to merge or discard it.",
      "Use board_diff with stat=true first when only the size matters or the diff may be large.",
    ],
    parameters: Type.Object({
      run: Type.String({ description: "Run id, e.g. a3d7d8" }),
      stat: Type.Optional(Type.Boolean({ description: "Only the number of files and lines added and removed" })),
      board: boardParam("needed when the run id exists on several boards"),
    }),
  },
  {
    name: "board_log",
    label: "Board log",
    description:
      "Show how a agent-fab run went, as its detail view on the board does: every stage with outcome, duration, model and " +
      "route, the run's time, cost and versions, the last agent response and the last command output (their ends). Read-only.",
    snippet: "Show a agent-fab run's stages, last agent response and command output",
    guidelines: ["Use board_log when the user asks why a run failed, where it stands, or what its agent did or answered."],
    parameters: Type.Object({
      run: Type.String({ description: "Run id, e.g. a3d7d8" }),
      stages: Type.Optional(Type.Number({ description: "Show only the last N stages (default 30)" })),
      board: boardParam("needed when the run id exists on several boards"),
    }),
  },
  {
    name: "board_update",
    label: "Board update",
    description:
      "Bring a finished agent-fab run up to date with its base branch, as u on the board does: the base is merged into the " +
      "run's branch (an agent resolves conflicts), then its checks and review run again and it goes back to Verify. Needed " +
      "before board_merge when the base branch moved. Asks the user first.",
    snippet: "Bring a finished agent-fab run up to date with its base branch (asks the user first)",
    guidelines: ["Use board_update only when the user asks to update a run or agrees to it after board_merge said the base moved; never on your own."],
    parameters: Type.Object({
      run: Type.String({ description: "Run id, e.g. a3d7d8" }),
      board: boardParam("needed when the run id exists on several boards"),
    }),
  },
  {
    name: "board_resume",
    label: "Board resume",
    description:
      "Resume an interrupted or cancelled agent-fab run, or one that failed on a model error, where it stopped, as r on the " +
      "board does: its agent works again in the run's worktree or box, with the workflow file as it is now. Asks the user first.",
    snippet: "Resume an interrupted, cancelled or model-error agent-fab run (asks the user first)",
    guidelines: ["Use board_resume only when the user asks to resume or continue a run; never on your own."],
    parameters: Type.Object({
      run: Type.String({ description: "Run id, e.g. a3d7d8" }),
      board: boardParam("needed when the run id exists on several boards"),
    }),
  },
  {
    name: "board_return",
    label: "Board return",
    description:
      "Send a finished agent-fab run back with notes on what should be better, as R on the board does: the notes become a " +
      "stage of their own, changes made in the worktree or box by hand are committed first, and the agent continues in the same " +
      "worktree or box and session at the first agent stage (or return_to), with checks and reviews running again. Runs with " +
      "versions get a fresh time budget and keep their versions. Active runs, runs delivered as a PR/MR and runs whose " +
      "worktree or box is gone cannot be returned. Asks the user first.",
    snippet: "Send a finished agent-fab run back with notes on what should be better (asks the user first)",
    guidelines: [
      "Use board_return only when the user asks to send a finished run back with what should be better; never on your own.",
      "Pass the user's notes verbatim in notes: same wording, case and language, no rephrasing.",
    ],
    parameters: Type.Object({
      run: Type.String({ description: "Run id, e.g. a3d7d8" }),
      notes: Type.String({ description: "What should be better, verbatim from the user. Several lines are allowed." }),
      board: boardParam("needed when the run id exists on several boards"),
    }),
  },
  {
    name: "board_steer",
    label: "Board steer",
    description:
      "Send the agent of a running agent-fab run a message, as the watch view on the board does: mode steer (default) " +
      "reaches it right away and may change what it is doing, followUp once it finished its current turn. Only while an " +
      "agent stage runs. Asks the user first.",
    snippet: "Send a running agent-fab agent a message: steer now or follow up (asks the user first)",
    guidelines: [
      "Use board_steer only with a message the user asked to send; never steer a run on your own.",
      "Pass the user's message to board_steer verbatim in text: the agent reads it as written.",
      "A run waiting for an answer is answered with board_answer, not board_steer.",
    ],
    parameters: Type.Object({
      run: Type.String({ description: "Run id, e.g. a3d7d8" }),
      text: Type.String({ description: "The message for the agent. Pass the user's words verbatim: same wording, case and language, no rephrasing" }),
      mode: Type.Optional(Type.Union([Type.Literal("steer"), Type.Literal("followUp")], { description: "steer: now (default); followUp: after its current turn" })),
      board: boardParam("needed when the run id exists on several boards"),
    }),
  },
  {
    name: "board_deliver",
    label: "Board deliver",
    description:
      "Deliver a finished agent-fab run without a box as a pull/merge request, as p on the board does: push its branch, open the request " +
      "against its base branch (gh or glab), then wait for CI, where an agent fixes a red CI and pushes again. A sandboxed run cannot " +
      'be delivered (p and pull_request=true are refused): merge it locally or use "sandbox": "none". Asks the user first.',
    snippet: "Deliver a finished agent-fab run without a box as a pull/merge request (asks the user first)",
    guidelines: ["Use board_deliver only when the user asks to open a pull/merge request for a run; never push or open requests on your own."],
    parameters: Type.Object({
      run: Type.String({ description: "Run id, e.g. a3d7d8" }),
      board: boardParam("needed when the run id exists on several boards"),
    }),
  },
  {
    name: "board_auto_start",
    label: "Board autopilot start",
    description:
      "Start the agent-fab autopilot over one feature (a folder under .scratch, e.g. calc): it runs the feature's ready " +
      "tickets one after another, each with its workflow (implement-ticket unless it names another), merges each that succeeds into a new collection branch " +
      "auto/<feature>-<date> (the checked-out branch and the checkout stay as they are), retries a run that failed on a model error " +
      "(after 5, 15, 30 and then every 60 minutes, until its deadline), halts at another failure and " +
      "ends after maxTickets tickets or hours. With tickets, it runs only those (by number), and the limit is their count. " +
      "Shows the user the planned order first and asks.",
    snippet: "Run a feature's agent-fab tickets one after another on a collection branch (asks the user first)",
    guidelines: [
      "Use board_auto_start only when the user asks to work through a feature's tickets unattended (e.g. overnight); never start it on your own.",
      "Pass maxTickets and hours only when the user names a limit.",
      "Pass tickets only when the user names which tickets to run (e.g. 'only 13, 15 and 16'); tickets that are not ready-for-agent or not committed are refused.",
      "If it says a pass is not taken over yet, tell the user and let them decide: never merge, deliver or discard that pass on your own to make room.",
      "An open pass that merged no ticket does not stand in the way: the new pass discards it, and the plan the user confirms says so. If its run is still on the board, ask the user whether to discard that run or resume the pass; never discard the run on your own.",
    ],
    parameters: Type.Object({
      feature: Type.String({ description: "Feature folder under .scratch, e.g. calc" }),
      maxTickets: Type.Optional(Type.Integer({ minimum: 1, description: "Stop after this many merged tickets (default 10)" })),
      hours: Type.Optional(Type.Number({ exclusiveMinimum: 0, description: "Start no ticket after this many hours (default 8)" })),
      tickets: Type.Optional(
        Type.Array(Type.String(), { minItems: 1, description: "Run only these tickets of the feature, by number (e.g. 13, 15) or id (calc/03); default: every ready one" }),
      ),
      board: boardParam("needed when several boards are running"),
    }),
  },
  ...(["stop", "resume", "merge", "deliver", "discard"] as const).map((action) => {
    const about = {
      stop: ["Stop the running autopilot pass: its active run is cancelled and stays on the board; the pass can be resumed.", "Stop the agent-fab autopilot"],
      resume: [
        "Resume an autopilot pass that halted, was stopped or interrupted: a run that was interrupted, cancelled or failed on a model error continues where it stopped; after a failed run for another reason was discarded, its ticket runs afresh.",
        "Resume an agent-fab autopilot pass",
      ],
      merge: [
        "Take over a finished or halted autopilot pass: merge its collection branch into the branch it was made from (--no-ff) and delete it. Its last run must be off the board.",
        "Merge an agent-fab autopilot pass's branch",
      ],
      deliver: [
        "Deliver a finished or halted autopilot pass as a pull request (GitHub) or merge request (GitLab) instead of merging it locally: push its collection branch and open a request into the branch it was made from, listing its tickets; the local branch is deleted then. Its last run must be off the board.",
        "Deliver an agent-fab autopilot pass as a PR/MR",
      ],
      discard: ["Drop an autopilot pass's work: delete its collection branch without merging; its tickets stay open.", "Discard an agent-fab autopilot pass's branch"],
    }[action];
    return {
      name: `board_auto_${action}`,
      label: `Board autopilot ${action}`,
      description: `${about[0]} Asks the user first. See the passes with board_status.`,
      snippet: `${about[1]} (asks the user first)`,
      guidelines: [`Use board_auto_${action} only when the user asks for it; never decide on an autopilot pass on your own.`],
      parameters: Type.Object({
        pass: Type.Optional(Type.String({ description: "Pass id as board_status shows it; default: the only pass this applies to" })),
        board: boardParam("needed when the pass id exists on several boards"),
      }),
    };
  }),
];
