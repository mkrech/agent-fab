// agent-fab --ui opentui: choosing the board and finding its package (the board itself is tested
// with Bun, in opentui-board/).

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { chooseUi, findOpentui } from "../src/opentui.ts";
import { VERSION } from "../src/version.ts";

const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function installed(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "agent-fab-opentui-"));
  roots.push(root);
  for (const [path, text] of Object.entries({ "package.json": JSON.stringify({ version: "1.2.3" }), "dist/main.js": "", ...files })) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  // require.resolve resolves symlinks: on macOS /var is a link to /private/var
  return realpathSync(root);
}
const platform = `@oven/bun-${process.platform}-${process.arch === "arm64" ? "aarch64" : process.arch}`;

describe("agent-fab --ui", () => {
  it("takes the flag, then AGENT_FAB_UI, then the default board", () => {
    assert.equal(chooseUi(undefined, undefined), "default");
    assert.equal(chooseUi(undefined, ""), "default");
    assert.equal(chooseUi(undefined, "opentui"), "opentui");
    assert.equal(chooseUi("default", "opentui"), "default");
    assert.throws(() => chooseUi("ink", undefined), /Unknown board "ink" from --ui/);
    assert.throws(() => chooseUi(undefined, "ink"), /from AGENT_FAB_UI/);
  });

  it("finds Bun in the bun package, or in the platform's when install scripts did not run", () => {
    const bun = { "node_modules/bun/package.json": "{}", "node_modules/bun/bin/bun.exe": "" };
    const dir = installed(bun);
    assert.deepEqual(findOpentui(dir, "1.2.3"), { bun: join(dir, "node_modules/bun/bin/bun.exe"), entry: join(dir, "dist/main.js"), dir });
    const noScripts = installed({ ...bun, [`node_modules/${platform}/package.json`]: "{}", [`node_modules/${platform}/bin/bun`]: "" });
    assert.equal(findOpentui(noScripts, "1.2.3").bun, join(noScripts, `node_modules/${platform}/bin/bun`));
  });

  it("says what to install when the package, its version or Bun does not fit", () => {
    assert.throws(() => findOpentui(installed({}), "1.2.4"), /agent-fab-opentui is 1\.2\.3, agent-fab 1\.2\.4: npm install -g/);
    assert.throws(() => findOpentui(installed({}), "1.2.3"), /has no Bun for/);
    assert.throws(() => findOpentui(installed({ "main.ts": "" }), "1.2.3"), /npm ci --prefix/);
  });

  it("is released with agent-fab's version", () => {
    const pkg = JSON.parse(readFileSync(join(import.meta.dirname, "../opentui-board/package.json"), "utf8")) as { version: string };
    assert.equal(pkg.version, VERSION);
  });

  it("refuses to run without the daemon", () => {
    const bin = resolve(import.meta.dirname, "../bin/agent-fab.ts");
    const r = spawnSync(process.execPath, [bin, "--ui", "opentui", "--no-daemon"], { cwd: resolve(import.meta.dirname, ".."), encoding: "utf8" });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /needs the daemon/);
  });
});
