// Runs the Bun that the board runs on: node scripts/bun.ts test ./test/ui

import { spawnSync } from "node:child_process";
import { findBun } from "../src/ui-process.ts";

const { status, error } = spawnSync(findBun(), process.argv.slice(2), { stdio: "inherit" });
if (error) throw error;
process.exit(status ?? 1);
