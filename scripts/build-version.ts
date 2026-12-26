// Write the commit of this checkout into the build (dist/src/version-build.json), after tsc has
// written dist/. Without git or outside a checkout it writes no commit; a clean commit tagged
// v<version> is the release and leaves it out too.

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { buildCommit, readVersionFrom } from "../src/version.ts";

const root = resolve(process.argv[2] ?? process.cwd());
const version = readVersionFrom(root) ?? "unknown";
const commit = buildCommit(root, version);
const file = resolve(root, "dist", "src", "version-build.json");
mkdirSync(dirname(file), { recursive: true });
writeFileSync(file, `${JSON.stringify(commit ? { commit } : {}, null, 2)}\n`);
