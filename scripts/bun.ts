// Runs the Bun that the board runs on: node scripts/bun.ts test ./test/ui
// The bun command in node_modules/.bin works only once bun's install script has run, and newer
// versions of npm block that script until someone allows it.

import { spawnSync } from "node:child_process";
import { findBun } from "../src/ui-process.ts";

const { status, error } = spawnSync(findBun(), process.argv.slice(2), { stdio: "inherit" });
if (error) throw error;
process.exit(status ?? 1);
