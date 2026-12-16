// The board from the shell: agent-fab tickets, start and auto, for scripts, cron and agents without
// the plugin. A thin client of the repo's daemon, like the tools of the pi extension; it starts the
// daemon when none runs. What was asked for goes to stdout (with --json as JSON), the rest to stderr.
//
// The person typed the command, so nothing asks again. The agent of a run may not use it
// (startedByFab): it would steer the board it runs on.

import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { type AutoPass, type AutoStartOptions, describePlan, formatPass } from "./board/auto.ts";
import { formatTicket } from "./control/board-tools.ts";
import { BoardClient, NoAnswerError } from "./control/client.ts";
import type { BoardInfo, RunSummary } from "./control/protocol.ts";
import { startedByFab } from "./env.ts";

export const CLI_COMMANDS = ["tickets", "start", "auto"] as const;

export const EXIT = { ok: 0, failed: 1, usage: 2, question: 3 } as const;

export type CliCommand = { repo?: string; json: boolean } & (
  | { name: "tickets"; feature?: string }
  | { name: "start"; ticket: string; wait: boolean }
  | { name: "auto"; feature: string; limits: AutoStartOptions; wait: boolean; dryRun: boolean }
);

export interface CliIo {
  out: (text: string) => void;
  err: (text: string) => void;
}

/** The command in args (its name first); throws what is wrong with them */
export function parseCli(args: readonly string[]): CliCommand {
  const name = args[0] as (typeof CLI_COMMANDS)[number];
  const common = { repo: { type: "string" }, json: { type: "boolean", default: false } } as const;
  const wait = { type: "boolean", default: false } as const;
  const rest = args.slice(1);
  const one = (positionals: string[], what: string): string => {
    if (positionals.length !== 1 || !positionals[0]!.trim()) throw new Error(`${name} takes one ${what}${positionals.length > 1 ? `, got ${positionals.join(" ")}` : ""}`);
    return positionals[0]!.trim();
  };
  const base = (values: { repo?: string | undefined; json?: boolean | undefined }) => ({ json: values.json === true, ...(values.repo !== undefined ? { repo: values.repo } : {}) });
  if (name === "tickets") {
    const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: common });
    return { name, ...base(values), ...(positionals.length > 0 ? { feature: one(positionals, "feature") } : {}) };
  }
  if (name === "start") {
    const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { ...common, wait } });
    return { name, ...base(values), ticket: one(positionals, "ticket (e.g. calc/03)"), wait: values.wait };
  }
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: { ...common, wait, "dry-run": { type: "boolean", default: false }, only: { type: "string" }, max: { type: "string" }, hours: { type: "string" } },
  });
  const limits: AutoStartOptions = {};
  if (values.only !== undefined) {
    limits.tickets = values.only.split(",").map((t) => t.trim()).filter(Boolean);
    if (limits.tickets.length === 0) throw new Error("--only needs ticket numbers, e.g. --only 03,05");
  }
  if (values.max !== undefined) {
    limits.maxTickets = Number(values.max);
    if (!Number.isInteger(limits.maxTickets) || limits.maxTickets < 1) throw new Error("--max needs a whole number from 1");
  }
  if (values.hours !== undefined) {
    limits.hours = Number(values.hours);
    if (!Number.isFinite(limits.hours) || limits.hours <= 0) throw new Error("--hours needs a number above 0");
  }
  return { name, ...base(values), feature: one(positionals, "feature (a folder under .scratch)"), limits, wait: values.wait, dryRun: values["dry-run"] };
}

const runLine = (r: RunSummary) => `run ${r.id} ${r.title}: ${r.status}${r.error ? ` (${r.error})` : ""}`;

/** A daemon that does not answer this long is taken for hung */
const SILENCE_MS = 10 * 60_000;

/**
 * Watch the board until done returns an exit code; a daemon that stops ends it, too. One that is
 * busy for a while does not: a wait may last all night, and the machine may sleep in between.
 */
async function watch(client: BoardClient, pollMs: number, done: () => Promise<number | undefined>): Promise<number> {
  let silentSince: number | undefined;
  for (;;) {
    let code: number | undefined;
    try {
      code = await done();
      silentSince = undefined;
    } catch (err) {
      silentSince ??= Date.now();
      if (!client.isClosed && !(err instanceof NoAnswerError && Date.now() - silentSince < SILENCE_MS)) throw err;
    }
    if (client.isClosed) throw new Error("The agent-fab daemon of this repo stopped; what ran is saved as interrupted");
    if (code !== undefined) return code;
    await delay(pollMs);
  }
}

/** A run that waits for an answer: nobody else gives it, so waiting on would never end */
function waitsForAnswer(r: RunSummary, io: CliIo): number {
  io.err(`Run ${r.id} waits for an answer: ${r.question?.title ?? "see the board"}. Answer it on the board (agent-fab).`);
  return EXIT.question;
}

/** Carry out a command on the repo's daemon; returns the exit code */
export async function runCli(
  command: CliCommand,
  options: { connect: () => Promise<BoardClient>; io: CliIo; pollMs?: number; note?: (info: BoardInfo) => string | undefined },
): Promise<number> {
  const { io } = options;
  const pollMs = options.pollMs ?? 2000;
  if (startedByFab()) throw new Error("The agent of a run cannot use the board it runs on");
  const client = await options.connect();
  try {
    const note = options.note?.(await client.hello());
    if (note) io.err(`Note: ${note}`);
    const json = (value: unknown) => io.out(JSON.stringify(value, null, 2));

    if (command.name === "tickets") {
      const all = await client.backlog();
      const tickets = command.feature ? all.filter((t) => t.feature === command.feature) : all;
      if (command.json) json(tickets);
      else if (tickets.length > 0) for (const t of tickets) io.out(formatTicket(t).trim());
      else io.err(`No open tickets${command.feature ? ` in ${command.feature}` : ""}.`);
      return EXIT.ok;
    }

    if (command.name === "start") {
      const { run, ticket } = await client.startTicket(command.ticket);
      io.err(`Started run ${run.id} for ticket ${ticket.id} (${ticket.title})${command.wait ? "; ^C ends only the waiting" : ""}`);
      let last = run;
      let node: string | undefined;
      const code = command.wait
        ? await watch(client, pollMs, async () => {
            const now = (await client.list()).find((r) => r.id === run.id);
            if (!now) throw new Error(`Run ${run.id} is no longer on the board`);
            last = now;
            if (now.status === "waiting") return waitsForAnswer(now, io);
            if (now.status !== "running") return now.status === "succeeded" ? EXIT.ok : EXIT.failed;
            if (now.node && now.node !== node) io.err(`  ${now.node}`);
            node = now.node ?? node;
          })
        : EXIT.ok;
      if (command.json) json(last);
      else io.out(runLine(last));
      return code;
    }

    const plan = await client.autoPreview(command.feature, command.limits);
    if (command.dryRun && command.json) {
      json(plan);
      return EXIT.ok;
    }
    (command.dryRun ? io.out : io.err)(describePlan(plan).join("\n"));
    if (command.dryRun) return EXIT.ok;
    // no branch for nothing. No failure either, as a job that runs every night has such nights,
    // unless the tickets were named
    if (plan.order.length === 0) {
      io.err("No ticket to run.");
      if (command.json) json(null);
      return plan.only ? EXIT.failed : EXIT.ok;
    }
    let pass: AutoPass = await client.autoStart(command.feature, command.limits);
    io.err(`Started pass ${pass.id}${command.wait ? "; ^C ends only the waiting" : ""}`);
    const told = new Set<string>();
    const code = command.wait
      ? await watch(client, pollMs, async () => {
          // not autoList, which answers [] when it fails
          const now = (await client.request<AutoPass[]>("auto_list")).find((p) => p.id === pass.id);
          if (!now) throw new Error(`Pass ${pass.id} is gone`);
          pass = now;
          for (const t of now.tickets) {
            const line = `  ${t.number} ${t.title}: ${t.result}`;
            if (!told.has(line)) io.err(line);
            told.add(line);
          }
          if (now.status !== "running") {
            // a ticket that was named and did not run (e.g. blocked) is not what was asked for
            const merged = new Set(now.tickets.filter((t) => t.result === "merged").map((t) => t.id));
            return now.status === "finished" && (now.only ?? []).every((id) => merged.has(id)) ? EXIT.ok : EXIT.failed;
          }
          const run = now.current ? (await client.list()).find((r) => r.id === now.current) : undefined;
          return run?.status === "waiting" ? waitsForAnswer(run, io) : undefined;
        })
      : EXIT.ok;
    if (command.json) json(pass);
    else io.out(formatPass(pass).map((l) => l.replace(/^ {2}/, "")).join("\n"));
    return code;
  } finally {
    client.close();
  }
}
