// What a plugin may import: the plugins reach agent-fab only through its command, so the command can
// change, or be another program, without them. And what the package may import once it is installed.

import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

/** Every module the sources of a directory import, also as types, with the file that does */
function imports(dir: string): { file: string; from: string }[] {
  return readdirSync(join(root, dir), { recursive: true, encoding: "utf8" })
    .filter((f) => /\.[cm]?[jt]sx?$/.test(f))
    .flatMap((f) => {
      const file = join(dir, f);
      const text = readFileSync(join(root, file), "utf8");
      return [...text.matchAll(/^(?:import|export)\s[^;"'`=]*?\bfrom\s*"([^"]+)"|^import\s+"([^"]+)"|\bimport\("([^"]+)"\)/gm)].map((m) => ({ file, from: (m[1] ?? m[2] ?? m[3])! }));
    });
}

describe("imports", () => {
  it("the plugins take nothing from agent-fab's sources", () => {
    const PLUGIN = ["extension", "opencode-plugin", "plugin-shared"];
    const found = PLUGIN.flatMap(imports);
    assert.ok(found.some((i) => i.from === "../plugin-shared/agent-fab.ts"), "the imports are found at all");
    const outside = found.filter((i) => i.from.startsWith(".") && !PLUGIN.includes(relative(root, resolve(root, dirname(i.file), i.from)).split(/[\\/]/)[0]!));
    assert.deepEqual(outside, []);
  });

  it("the command needs only what an installed package has: pi installs no peer dependencies", () => {
    const { dependencies } = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { dependencies: Record<string, string> };
    const missing = ["src", "bin"].flatMap(imports).filter(({ from }) => {
      const name = from.split("/").slice(0, from.startsWith("@") ? 2 : 1).join("/");
      return !from.startsWith(".") && !from.startsWith("node:") && !builtinModules.includes(name) && !(name in dependencies);
    });
    assert.deepEqual(missing, []);
  });

  it("the package installs only the command agent-fab", () => {
    const { bin } = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { bin: Record<string, string> };
    assert.deepEqual(bin, { "agent-fab": "./bin/agent-fab.js" });
  });
});
