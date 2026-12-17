// Finding the Bun the board runs on.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { findBun } from "../src/ui-process.ts";

const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

/** A file whose node_modules has these files */
function beside(...files: string[]): string {
  const root = mkdtempSync(join(tmpdir(), "agent-fab-bun-"));
  roots.push(root);
  for (const path of files) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), "{}");
  }
  return join(root, "x.js");
}
const platform = `node_modules/@oven/bun-${process.platform}-${process.arch === "arm64" ? "aarch64" : process.arch}`;
const bun = ["node_modules/bun/package.json", "node_modules/bun/bin/bun.exe"];

describe("findBun", () => {
  it("finds agent-fab's own", () => {
    assert.ok(existsSync(findBun()));
  });

  it("takes the platform's package when install scripts did not run, where bun's own is a stub", () => {
    assert.match(findBun(beside(...bun)), /bun\/bin\/bun\.exe$/);
    assert.ok(findBun(beside(...bun, `${platform}/package.json`, `${platform}/bin/bun`)).endsWith(`${platform}/bin/bun`));
  });

  it("says what to do when there is none, and takes the one AGENT_FAB_BUN names", () => {
    assert.throws(() => findBun(beside()), /needs Bun.*AGENT_FAB_BUN/);
    try {
      for (const own of ["bun", process.execPath]) {
        process.env.AGENT_FAB_BUN = own;
        assert.equal(findBun(beside()), own);
      }
      process.env.AGENT_FAB_BUN = "/not/there/bun";
      assert.throws(() => findBun(), /not\/there\/bun, which is not there/);
    } finally {
      delete process.env.AGENT_FAB_BUN;
    }
  });
});
