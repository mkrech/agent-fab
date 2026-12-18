// The Node that agent-fab needs, as package.json's engines says (">=major.minor"). Plain JavaScript
// that an old Node still runs, so that it stops with a message instead of failing on the TypeScript
// or on the board's OpenTUI. bin/agent-fab.js and scripts/new-repo.sh check with it.

import { readFileSync } from "node:fs";

/** Whether `version` ("26.3.1", also with a v) is below the lowest one of `range` (">=26.4") */
export function tooOld(version, range) {
  const parts = (text) => text.replace(/^\D*/, "").split(".").map((n) => Number.parseInt(n, 10) || 0);
  const [major, minor = 0, patch = 0] = parts(version);
  const [lowMajor, lowMinor = 0, lowPatch = 0] = parts(range);
  if (major !== lowMajor) return major < lowMajor;
  if (minor !== lowMinor) return minor < lowMinor;
  return patch < lowPatch;
}

/** Stops with a message on a Node older than package.json's engines asks for */
export function checkNode() {
  const { engines } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  if (tooOld(process.versions.node, engines.node)) {
    console.error(`agent-fab needs Node ${engines.node}, this is ${process.version}`);
    process.exit(1);
  }
}
