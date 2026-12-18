// The check of the Node version that bin/agent-fab.js makes before anything else.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { tooOld } from "../bin/node-version.js";

describe("tooOld", () => {
  it("compares with the lowest version of the range", () => {
    assert.equal(tooOld("22.24.0", ">=26.4"), true);
    assert.equal(tooOld("26.3.9", ">=26.4"), true);
    assert.equal(tooOld("26.4.0", ">=26.4"), false);
    assert.equal(tooOld("v26.13.0", ">=26.4"), false);
    assert.equal(tooOld("27.0.0-alpha.0", ">=26.4"), false);
    assert.equal(tooOld("26.4.0", ">=26.4.1"), true);
  });

  it("understands the range package.json's engines gives, and this Node passes it", () => {
    const { engines } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { engines: { node: string } };
    assert.match(engines.node, /^>=\d+(\.\d+){0,2}$/);
    assert.equal(tooOld(process.versions.node, engines.node), false);
  });
});
