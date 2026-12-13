// agent-fab's environment variables: AGENT_FAB_<NAME>, or PI_FAB_<NAME> as before the rename
// (agent-fab was called pi-fab up to 0.6). Both names are read, and both are set where agent-fab
// passes variables on, so scripts and setups written for pi-fab keep working.

/** AGENT_FAB_<name>, else PI_FAB_<name> (undefined when neither is set) */
export function fabEnv(name: string): string | undefined {
  return process.env[`AGENT_FAB_${name}`] ?? process.env[`PI_FAB_${name}`];
}

/** Variables for the processes agent-fab starts: each under both prefixes */
export function fabVars(vars: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(vars)) {
    out[`AGENT_FAB_${name}`] = value;
    out[`PI_FAB_${name}`] = value;
  }
  return out;
}

/** The marker on every agent session and command agent-fab starts; last, so it cannot be overridden */
export const FAB_MARKER: Record<string, string> = { AGENT_FAB: "1", PI_FAB: "1" };

/** Started by agent-fab (an agent of a run): such sessions must not control the board */
export function startedByFab(): boolean {
  return process.env.AGENT_FAB === "1" || process.env.PI_FAB === "1";
}
