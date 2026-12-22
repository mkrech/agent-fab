// agent-fab's environment variables: AGENT_FAB_<NAME>.

/** AGENT_FAB_<name> (undefined when not set) */
export function fabEnv(name: string): string | undefined {
  return process.env[`AGENT_FAB_${name}`];
}

/** Variables for the processes agent-fab starts */
export function fabVars(vars: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(vars)) out[`AGENT_FAB_${name}`] = value;
  return out;
}

/** The marker on every agent session and command agent-fab starts; last, so it cannot be overridden */
export const FAB_MARKER: Record<string, string> = { AGENT_FAB: "1" };

/** Started by agent-fab (an agent of a run): such sessions must not control the board */
export function startedByFab(): boolean {
  return process.env.AGENT_FAB === "1";
}

/** A copy of env without the old PI_FAB names from pi-fab times */
export function cleanEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (key === "PI_FAB" || key.startsWith("PI_FAB_")) continue;
    out[key] = value;
  }
  return out;
}
