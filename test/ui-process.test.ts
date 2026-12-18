// How the board's process is started: on this Node, with FFI for OpenTUI.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { uiCommand } from "../src/ui-process.ts";

const setup = { socket: "/tmp/board.sock", daemon: true, demo: false };

describe("uiCommand", () => {
  it("starts the board on this Node, with FFI and without the warning about it", () => {
    const { command, args } = uiCommand("/x/ui/main.ts", setup, {}, () => false);
    assert.equal(command, process.execPath);
    assert.deepEqual(args, ["--experimental-ffi", "--disable-warning=ExperimentalWarning", "/x/ui/main.ts", JSON.stringify(setup)]);
  });

  it("takes OpenTUI's library for musl where there is no glibc, unless one is named", () => {
    assert.equal(uiCommand("main", setup, {}, () => true).env.OPENTUI_LIBC, "musl");
    assert.equal(uiCommand("main", setup, {}, () => false).env.OPENTUI_LIBC, undefined);
    assert.equal(uiCommand("main", setup, { OPENTUI_LIBC: "glibc" }, () => true).env.OPENTUI_LIBC, "glibc");
  });

  it("passes the environment on", () => {
    assert.equal(uiCommand("main", setup, { AGENT_FAB_MOUSE: "0" }, () => false).env.AGENT_FAB_MOUSE, "0");
  });
});
