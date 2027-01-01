// Agent backends over the Agent Client Protocol (ACP, protocol version 1: JSON-RPC 2.0 as JSON
// lines over stdio, https://agentclientprotocol.com). One agent process per session, like pi.
// opencode (`opencode acp`, see createOpencodeBackend) and Claude Code (`claude-agent-acp`, see
// createClaudeBackend) are ACP agents.
//
// agent-fab offers the agent no file system or terminal (the agent uses its own tools in the
// worktree). Permission requests become questions on the board. ACP cannot add a message to a
// running turn, so steer cancels the turn and sends the text as the next prompt; followUp sends
// it after the turn.

import { appendFileSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { type AgentBackend, type LlmResult, type LlmSession, type LlmSessionOptions, ModelError, type RunStats } from "../engine/types.ts";
import type { ModelRef } from "../workflow/models.ts";
import { VERSION } from "../version.ts";
import { FAB_MARKER, fabEnv } from "../env.ts";
import { CLAUDE_ACP_PACKAGE, claudeSandboxNetwork, opencodeSandboxNetwork, prepareClaudeHome, prepareOpencodeHome } from "./agent-sandbox.ts";
import { noneProvider, type Sandbox, type SandboxNetworkRules, type SandboxProcess } from "./sandbox.ts";

const PROTOCOL_VERSION = 1;

/** AGENT_FAB_ACP_TRACE=<file>: every ACP message and the agent's stderr, with time, for debugging */
function trace(what: string, text: string): void {
  const file = fabEnv("ACP_TRACE");
  if (!file) return;
  try {
    appendFileSync(file, `${new Date().toISOString()} ${what} ${text.trimEnd()}\n`);
  } catch {
    // tracing must never break a run
  }
}

type Json = Record<string, unknown>;

export interface AcpAgentOptions {
  /** Name of the backend in workflows (agent="…") and messages, e.g. "opencode" */
  id: string;
  /** Command and arguments that start the agent in ACP mode, e.g. opencode acp */
  command: string;
  args: string[];
  /**
   * Set the agent's permission mode itself: `auto`, or `acceptEdits` where `auto` is not offered.
   * `bypassPermissions` is never set. The log names the mode.
   */
  permissionMode?: boolean;
  /** Variables of the agent in a sandbox */
  sandboxEnv?: Record<string, string>;
  /** Appended to a start error when the command was not found, e.g. how to install it */
  installHint?: string;
}

/** JSON-RPC error of the agent; data carries details such as opencode's errorName */
class RpcError extends Error {
  readonly code: number;
  readonly data: unknown;
  constructor(error: { code?: number; message?: string; data?: unknown }) {
    super(error.message ?? "error");
    this.code = error.code ?? 0;
    this.data = error.data;
  }
}

/** A running agent: JSON-RPC requests both ways and notifications */
class AcpConnection {
  private proc: SandboxProcess | undefined;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private nextId = 0;
  private stderr = "";
  private exitError: Error | undefined;
  /** The agent's process ended */
  get exited(): boolean {
    return this.exitError !== undefined;
  }
  onNotification: (method: string, params: Json) => void = () => {};
  onRequest: (method: string, params: Json) => Promise<unknown> = async (method) => {
    throw new RpcError({ code: -32601, message: `Method not found: ${method}` });
  };
  private readonly agent: AcpAgentOptions;
  private readonly sandbox: Sandbox;
  private readonly env: Record<string, string>;
  private readonly onRefusedHost: ((host: string, port: number) => void) | undefined;

  constructor(agent: AcpAgentOptions, sandbox: Sandbox, env: Record<string, string> = {}, onRefusedHost?: (host: string, port: number) => void) {
    this.agent = agent;
    this.sandbox = sandbox;
    this.env = env;
    this.onRefusedHost = onRefusedHost;
  }

  /** The run's working directory as the agent sees it */
  get cwd(): string {
    return this.sandbox.cwd;
  }

  start(): Promise<void> {
    const proc = this.sandbox.spawn(this.agent.command, this.agent.args, {
      // the marker last: it cannot be overridden (as for pi and commands)
      env: { ...this.env, ...FAB_MARKER },
      agent: this.agent.id,
      ...(this.onRefusedHost ? { onRefusedHost: this.onRefusedHost } : {}),
    });
    this.proc = proc;
    trace("spawn", `${this.agent.command} ${this.agent.args.join(" ")} (cwd ${this.cwd}, pid ${proc.pid ?? "?"})`);
    proc.stderr.on("data", (d: Buffer) => {
      this.stderr = (this.stderr + d.toString()).slice(-8000);
      trace("stderr", d.toString());
    });
    proc.stdin?.on("error", () => {});
    const decoder = new StringDecoder("utf8");
    let buffer = "";
    proc.stdout.on("data", (chunk: Buffer) => {
      buffer += decoder.write(chunk);
      let i: number;
      while ((i = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, i).trim();
        buffer = buffer.slice(i + 1);
        if (line) this.handleLine(line);
      }
    });
    return new Promise((resolve, reject) => {
      let settled = false;
      const rejectOnce = (err: Error) => {
        if (!settled) {
          settled = true;
          reject(err);
        }
      };
      void (proc.started ?? Promise.resolve<{ error?: Error }>({})).then(({ error }) => {
        if (error) {
          this.fail(this.startError(error));
          rejectOnce(this.exitError!);
        } else if (!settled) {
          settled = true;
          resolve();
        }
      });
      void (proc.exited ?? proc.exit).then(({ code, signal, error }) => {
        if (error) {
          if (!this.exitError) this.fail(this.startError(error));
          rejectOnce(this.exitError!);
          return;
        }
        const why = this.stderr.trim().slice(-500);
        trace("exit", `code ${code} signal ${signal}`);
        this.fail(new Error(`${this.agent.id} exited (code ${code ?? "–"}${signal ? `, ${signal}` : ""})${why ? `: ${why}` : ""}`));
        rejectOnce(this.exitError!);
      });
    });
  }

  private startError(error: Error): Error {
    const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
    const hint = missing && this.agent.installHint ? ` ${this.agent.installHint}` : "";
    return new Error(`${this.agent.id} could not be started (${this.agent.command}): ${error.message}${hint}`);
  }

  request(method: string, params: Json): Promise<unknown> {
    if (this.exitError) return Promise.reject(this.exitError);
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string, params: Json): void {
    if (!this.exitError) this.write({ jsonrpc: "2.0", method, params });
  }

  async stop(): Promise<void> {
    if (this.proc) await this.proc.stop();
  }

  private write(message: Json): void {
    const line = JSON.stringify(message);
    trace("→", line);
    this.proc?.stdin?.write(`${line}\n`);
  }

  private fail(err: Error): void {
    if (this.exitError) return;
    this.exitError = err;
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
  }

  private handleLine(line: string): void {
    trace("←", line);
    let msg: Json;
    try {
      msg = JSON.parse(line) as Json;
    } catch {
      return; // not ours (a log line on stdout)
    }
    const method = typeof msg.method === "string" ? msg.method : undefined;
    const params = (msg.params ?? {}) as Json;
    if (method && msg.id !== undefined) {
      // a request of the agent
      this.onRequest(method, params).then(
        (result) => this.write({ jsonrpc: "2.0", id: msg.id, result: result ?? null }),
        (err: Error) => this.write({ jsonrpc: "2.0", id: msg.id, error: { code: err instanceof RpcError ? err.code : -32603, message: err.message } }),
      );
    } else if (method) {
      this.onNotification(method, params);
    } else if (typeof msg.id === "number") {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new RpcError(msg.error as Json));
      else p.resolve(msg.result);
    }
  }
}

interface ConfigOption {
  id: string;
  category?: string | null;
  type?: string;
  currentValue?: string;
  options?: ({ value: string } | { options?: { value: string }[] })[];
}

/** The values a select option offers, groups flattened */
function optionValues(option: ConfigOption): string[] {
  return (option.options ?? []).flatMap((o) => ("value" in o ? [o.value] : (o.options ?? []).map((v) => v.value)));
}

function findOption(options: ConfigOption[], id: string, category: string): ConfigOption | undefined {
  return options.find((o) => o.id === id) ?? options.find((o) => o.category === category);
}

/**
 * The model as the agent names it: provider/model, or the only offered value ending in /model.
 * An agent that names its models without a provider (Claude Code: opus) accepts the model with
 * provider anthropic too.
 */
export function acpModelValue(ref: ModelRef, offered: string[]): string | undefined {
  if (!ref.model) return undefined;
  const matches = offered.filter((v) => v.endsWith(`/${ref.model}`));
  if (ref.provider) {
    const prefixed = `${ref.provider}/${ref.model}`;
    if (offered.length === 0) return prefixed;
    if (offered.includes(prefixed)) return prefixed;
    // an agent naming models without a provider (Claude Code: opus); never another provider's model
    if (offered.includes(ref.model)) return ref.model;
    return prefixed;
  }
  if (offered.includes(ref.model)) return ref.model;
  return matches.length === 1 ? matches[0]! : ref.model;
}

/** Text of a content block (text only; images and resources are not logged) */
function contentText(content: unknown): string {
  const c = content as { type?: string; text?: string } | undefined;
  return c?.type === "text" && typeof c.text === "string" ? c.text : "";
}

export class AcpSession implements LlmSession {
  resume: string | undefined;
  resumed = false;
  model: string | undefined;
  private sessionId = "";
  private running = false;
  private aborted = false;
  private turnText = "";
  /** The agent replays a loaded session's messages: not logged again */
  private loading = false;
  private readonly steers: string[] = [];
  private readonly followUps: string[] = [];
  private readonly stats: RunStats = { tokens: 0, cost: 0 };
  /** The last error the agent retries after (opencode reports it with its retries) */
  lastRetryError: string | undefined;
  private readonly agent: AcpAgentOptions;
  private readonly conn: AcpConnection;
  private readonly options: LlmSessionOptions;

  private constructor(agent: AcpAgentOptions, conn: AcpConnection, options: LlmSessionOptions) {
    this.agent = agent;
    this.conn = conn;
    this.options = options;
  }

  static async open(agent: AcpAgentOptions, options: LlmSessionOptions, sandbox?: Sandbox): Promise<AcpSession> {
    const resolved = sandbox ?? (await noneProvider.open({ id: options.runId, worktree: options.cwd }));
    const env = { ...options.env, ...(resolved.home ? agent.sandboxEnv : {}) };
    const conn = new AcpConnection(agent, resolved, env, options.onRefusedHost);
    const session = new AcpSession(agent, conn, options);
    conn.onNotification = (method, params) => session.handleNotification(method, params);
    conn.onRequest = (method, params) => session.handleRequest(method, params);
    await conn.start();
    try {
      await session.connect();
    } catch (err) {
      await conn.stop();
      throw err;
    }
    return session;
  }

  /** initialize, a new or resumed session, model and effort */
  private async connect(): Promise<void> {
    const init = (await this.conn.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: "agent-fab", version: VERSION },
    })) as { protocolVersion?: number; agentCapabilities?: { loadSession?: boolean; sessionCapabilities?: { resume?: unknown } } };
    if (init.protocolVersion !== PROTOCOL_VERSION) {
      throw new Error(`${this.agent.id} speaks ACP version ${init.protocolVersion}, agent-fab needs ${PROTOCOL_VERSION}`);
    }
    const caps = init.agentCapabilities ?? {};
    const where = { cwd: this.conn.cwd, mcpServers: [] };
    let configOptions: ConfigOption[] | undefined;
    const token = this.options.resume;
    if (token && (caps.sessionCapabilities?.resume || caps.loadSession)) {
      // resume continues without replaying the messages; load replays them
      const method = caps.sessionCapabilities?.resume ? "session/resume" : "session/load";
      this.loading = method === "session/load";
      try {
        const res = (await this.conn.request(method, { sessionId: token, ...where })) as { configOptions?: ConfigOption[] } | null;
        this.sessionId = token;
        this.resumed = true;
        // the agent counts the tokens of each turn, not of the session
        Object.assign(this.stats, this.options.used);
        configOptions = res?.configOptions ?? undefined;
      } catch {
        // unknown session (or one of another agent): a new one
      } finally {
        this.loading = false;
      }
    }
    if (!this.resumed) {
      const res = (await this.conn.request("session/new", where)) as { sessionId: string; configOptions?: ConfigOption[] };
      this.sessionId = res.sessionId;
      configOptions = res.configOptions ?? undefined;
    }
    this.resume = this.sessionId;
    await this.configure(configOptions ?? []);
  }

  /** Remember the model the agent says it uses (currentValue of its model option) */
  private rememberModel(options: ConfigOption[]): void {
    const option = findOption(options, "model", "model");
    const value = option && typeof option.currentValue === "string" ? option.currentValue.trim() : "";
    this.model = value || undefined;
  }

  private async configure(initial: ConfigOption[]): Promise<void> {
    let options = initial;
    this.rememberModel(options);
    const set = async (option: ConfigOption, value: string) => {
      const res = (await this.conn.request("session/set_config_option", { sessionId: this.sessionId, configId: option.id, value })) as { configOptions?: ConfigOption[] } | null;
      // the effort values depend on the model
      if (res?.configOptions) {
        options = res.configOptions;
        this.rememberModel(options);
      } else {
        option.currentValue = value;
        this.rememberModel(options);
      }
    };
    const model = findOption(options, "model", "model");
    const ref = { ...(this.options.provider ? { provider: this.options.provider } : {}), ...(this.options.model ? { model: this.options.model } : {}) };
    if (ref.model) {
      const offered = model ? optionValues(model) : [];
      const value = acpModelValue(ref, offered);
      if (!model || !value) {
        this.options.onLog({ kind: "info", text: `${this.agent.id} offers no model choice, ${ref.model} ignored` });
      } else if (offered.length > 0 && !offered.includes(value)) {
        throw new ModelError(`${this.agent.id} does not know the model ${value} (offered: ${offered.join(", ")})`);
      } else if (model.currentValue !== value) {
        await set(model, value);
      }
    }
    if (this.options.thinking) {
      const effort = findOption(options, "effort", "thought_level");
      if (effort && optionValues(effort).includes(this.options.thinking)) {
        if (effort.currentValue !== this.options.thinking) await set(effort, this.options.thinking);
      } else {
        this.options.onLog({ kind: "info", text: `${this.agent.id}: reasoning effort ${this.options.thinking} not offered for this model, ignored` });
      }
    }
    if (this.agent.permissionMode) {
      const mode = findOption(options, "mode", "mode");
      if (!mode) {
        this.options.onLog({ kind: "info", text: `${this.agent.id}: offers no permission mode, questions appear on the board` });
      } else {
        const offered = optionValues(mode);
        const chosen = offered.includes("auto") ? "auto" : offered.includes("acceptEdits") ? "acceptEdits" : undefined;
        if (!chosen) {
          this.options.onLog({ kind: "info", text: `${this.agent.id}: offers neither auto nor acceptEdits as permission mode, left at ${mode.currentValue ?? "default"}` });
        } else {
          await set(mode, chosen);
          this.options.onLog({ kind: "info", text: `${this.agent.id}: permission mode ${chosen}` });
        }
      }
    }
  }

  async prompt(text: string): Promise<LlmResult> {
    if (this.running) throw new Error("Session is already busy");
    this.running = true;
    this.aborted = false;
    try {
      for (let next = text; ; ) {
        const stopReason = await this.turn(next);
        // a steer cancelled the turn: its text is the next prompt
        const steer = this.aborted ? undefined : this.steers.shift();
        if (steer !== undefined) next = steer;
        else if (this.aborted || stopReason === "cancelled") return { text: this.turnText, aborted: true };
        else {
          const followUp = this.followUps.shift();
          if (followUp === undefined) return { text: this.turnText, aborted: false };
          next = followUp;
        }
      }
    } finally {
      this.running = false;
      this.steers.length = 0;
      this.followUps.length = 0;
    }
  }

  /** One session/prompt; the stop reason */
  private async turn(text: string): Promise<string> {
    this.turnText = "";
    let response: { stopReason?: string; usage?: { totalTokens?: number } };
    try {
      response = (await this.conn.request("session/prompt", { sessionId: this.sessionId, prompt: [{ type: "text", text }] })) as typeof response;
    } catch (err) {
      if (this.conn.exited) throw new Error(`${this.agent.id} exited during the stage: ${(err as Error).message}`);
      const data = err instanceof RpcError ? (err.data as { errorName?: string } | undefined) : undefined;
      throw new ModelError(`Model call failed: ${(err as Error).message}${data?.errorName ? ` (${data.errorName})` : ""}`);
    }
    if (typeof response.usage?.totalTokens === "number") {
      this.stats.tokens += response.usage.totalTokens;
      this.options.onStats({ ...this.stats });
    }
    const stopReason = response.stopReason ?? "end_turn";
    if (stopReason !== "end_turn" && stopReason !== "cancelled") this.options.onLog({ kind: "info", text: `${this.agent.id} stopped: ${stopReason}` });
    return stopReason;
  }

  private handleNotification(method: string, params: Json): void {
    if (method !== "session/update" || params.sessionId !== this.sessionId || this.loading) return;
    const update = (params.update ?? {}) as Json;
    const log = this.options.onLog;
    switch (update.sessionUpdate) {
      case "agent_message_chunk": {
        const text = contentText(update.content);
        if (!text) break;
        if (!this.turnText) log({ kind: "text", text: "" });
        this.turnText += text;
        log({ kind: "text", text, append: true });
        break;
      }
      case "agent_thought_chunk": {
        const text = contentText(update.content);
        if (text) log({ kind: "thinking", text, append: true });
        break;
      }
      case "tool_call":
        log({ kind: "tool", text: String(update.title ?? update.name ?? "tool") });
        break;
      case "tool_call_update":
        if (update.status === "failed") log({ kind: "tool_end", text: `✗ ${String(update.title ?? "failed")}` });
        break;
      case "session_info_update": {
        // opencode: _meta["opencode/retry"] while it retries a failed model call, null when it goes on
        const retry = (update._meta as Json | undefined)?.["opencode/retry"] as { attempt?: number; error?: { message?: string } } | null | undefined;
        if (retry?.error?.message) {
          this.lastRetryError = retry.error.message;
          log({ kind: "error", text: `Model error, ${this.agent.id} retries${retry.attempt ? ` (attempt ${retry.attempt})` : ""}: ${retry.error.message}` });
        }
        break;
      }
      case "config_option_update": {
        const configOptions = update.configOptions;
        if (Array.isArray(configOptions)) this.rememberModel(configOptions as ConfigOption[]);
        break;
      }
      case "usage_update": {
        const cost = (update.cost as { amount?: number } | undefined)?.amount;
        if (typeof cost === "number") {
          // cumulative for the session (with its subagents)
          this.stats.cost = cost;
          this.options.onStats({ ...this.stats });
        }
        break;
      }
    }
  }

  /** Requests of the agent: permission requests become questions on the board */
  private async handleRequest(method: string, params: Json): Promise<unknown> {
    if (method !== "session/request_permission") throw new RpcError({ code: -32601, message: `Method not found: ${method}` });
    const options = (params.options ?? []) as { optionId: string; name: string }[];
    const tool = (params.toolCall ?? {}) as { title?: string };
    if (this.aborted || options.length === 0) return { outcome: { outcome: "cancelled" } };
    const answer = await this.options.onUiRequest({
      id: String(Math.random()).slice(2),
      method: "select",
      title: `Allow: ${tool.title ?? "tool call"}`,
      options: options.map((o) => o.name),
    });
    const picked = answer.cancelled ? undefined : options.find((o) => o.name === answer.value);
    return picked ? { outcome: { outcome: "selected", optionId: picked.optionId } } : { outcome: { outcome: "cancelled" } };
  }

  async steer(text: string): Promise<void> {
    if (!this.running) return;
    this.steers.push(text);
    this.conn.notify("session/cancel", { sessionId: this.sessionId });
  }

  async followUp(text: string): Promise<void> {
    if (this.running) this.followUps.push(text);
  }

  async abort(): Promise<void> {
    this.aborted = true;
    if (this.running) this.conn.notify("session/cancel", { sessionId: this.sessionId });
  }

  async close(): Promise<void> {
    await this.conn.stop();
  }

  /** For the model check: remove the session again, if the agent can */
  async discard(): Promise<void> {
    await this.conn.request("session/delete", { sessionId: this.sessionId }).catch(() => {});
  }
}

/** A tiny prompt in a new session: does the model answer? */
export async function checkAcpModel(agent: AcpAgentOptions, ref: ModelRef, cwd: string, timeoutMs = 60_000, env?: Record<string, string>): Promise<void> {
  let session: AcpSession | undefined;
  let timer: NodeJS.Timeout | undefined;
  const work = (async () => {
    try {
      session = await AcpSession.open(agent, {
        runId: "model-check",
        nodeId: "model-check",
        kind: "prompt",
        cwd,
        ...(env ? { env } : {}),
        ...(ref.provider ? { provider: ref.provider } : {}),
        ...(ref.model ? { model: ref.model } : {}),
        sessionName: "agent-fab model check",
        onLog: () => {},
        onStats: () => {},
        onUiRequest: async () => ({ cancelled: true }),
      });
    } catch (err) {
      throw err instanceof ModelError ? err : new ModelError(`${agent.id} could not start the model: ${(err as Error).message}`);
    }
    await session.prompt("Reply with exactly: ok");
  })();
  try {
    await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const retrying = session?.lastRetryError ? ` (${agent.id} keeps retrying: ${session.lastRetryError})` : "";
          reject(new ModelError(`no answer within ${Math.round(timeoutMs / 1000)}s${retrying}`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    work.catch(() => {});
    if (session) {
      await session.discard();
      await session.close();
    }
  }
}

export function createAcpBackend(
  agent: AcpAgentOptions,
  sandbox?: {
    prepare?: (home: string, log?: (message: string) => void) => void;
    network?: (models?: readonly ModelRef[]) => SandboxNetworkRules;
  },
): AgentBackend {
  return {
    id: agent.id,
    ...(sandbox?.network ? { sandboxNetwork: sandbox.network } : {}),
    ...(sandbox?.prepare ? { prepareSandbox: sandbox.prepare } : {}),
    openSession: (options, resolved?: Sandbox) => AcpSession.open(agent, options, resolved),
    checkModel: (ref, cwd) => checkAcpModel(agent, ref, cwd),
  };
}

/** opencode over ACP (`opencode acp`); command: AGENT_FAB_OPENCODE, otherwise opencode */
export function createOpencodeBackend(command = fabEnv("OPENCODE") || "opencode"): AgentBackend {
  return createAcpBackend(
    { id: "opencode", command, args: ["acp"] },
    {
      prepare: (home, log) => prepareOpencodeHome({ home }, log),
      network: (models) => opencodeSandboxNetwork({ home: "" }, models),
    },
  );
}

/** Claude Code over ACP (`claude-agent-acp`); command: AGENT_FAB_CLAUDE, otherwise claude-agent-acp */
export function createClaudeBackend(command = fabEnv("CLAUDE") || "claude-agent-acp"): AgentBackend {
  return createAcpBackend(
    {
      id: "claude",
      command,
      args: [],
      permissionMode: true,
      // otherwise it asks hosts for statistics and updates, which would stand in the log as refused
      sandboxEnv: { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" },
      installHint: `Install it with npm install -g ${CLAUDE_ACP_PACKAGE}, or set AGENT_FAB_CLAUDE to another command.`,
    },
    {
      network: () => claudeSandboxNetwork(),
      prepare: (home, log) => prepareClaudeHome({ home }, log),
    },
  );
}
