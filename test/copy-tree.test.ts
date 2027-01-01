// Copies of the person's folders for a box: links, programs of the Mac, and what stays out.

import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, readFileSync, readdirSync, readlinkSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { copyTree } from "../src/exec/copy-tree.ts";
import { tempDir, writeFiles } from "./helpers.ts";

function folder(files: Record<string, string | Buffer>): string {
  const root = tempDir("af-tree-");
  writeFiles(root, files);
  return root;
}

describe("a copy of a settings folder", () => {
  it("has the content of links that lead out of it, and keeps those that stay in it", async () => {
    const elsewhere = folder({ "skill/SKILL.md": "elsewhere", "one.md": "one" });
    symlinkSync(join(elsewhere, "one.md"), join(elsewhere, "skill", "one.md"));
    symlinkSync(join(elsewhere, "skill"), join(elsewhere, "skill", "round"));
    const root = folder({ "own/file.md": "own", "node_modules/.bin/.keep": "" });
    symlinkSync(join(elsewhere, "skill"), join(root, "linked"));
    symlinkSync("../own/file.md", join(root, "own", "same.md"));
    symlinkSync("../../own/file.md", join(root, "node_modules", ".bin", "tool"));
    symlinkSync(join(root, "own"), join(root, "absolute"));
    symlinkSync(root, join(root, "round"));
    symlinkSync("/nowhere/at/all", join(root, "broken"));
    const to = join(tempDir("af-tree-to-"), "copy");
    await copyTree(root, to);
    assert.equal(readFileSync(join(to, "linked", "SKILL.md"), "utf8"), "elsewhere");
    assert.equal(readFileSync(join(to, "linked", "one.md"), "utf8"), "one");
    assert.equal(lstatSync(join(to, "linked")).isSymbolicLink(), false);
    assert.equal(lstatSync(join(to, "linked", "one.md")).isSymbolicLink(), false);
    assert.equal(readlinkSync(join(to, "node_modules", ".bin", "tool")), "../../own/file.md");
    assert.equal(readFileSync(join(to, "absolute", "file.md"), "utf8"), "own");
    assert.deepEqual([existsSync(join(to, "broken")), existsSync(join(to, "round")), existsSync(join(to, "linked", "round"))], [false, false, false]);
  });

  it("leaves out programs and packages for macOS, histories, and files made for keys", async () => {
    const machO = Buffer.from("cffaedfe0c000001", "hex");
    const root = folder({
      "node_modules/plain/index.js": "ok",
      "node_modules/plain/package.json": '{ "os": ["darwin", "linux"] }',
      "node_modules/not-windows/package.json": '{ "os": ["!win32"] }',
      "node_modules/@scope/core-darwin-arm64/package.json": '{ "os": ["darwin"] }',
      "node_modules/@scope/core-darwin-arm64/index.js": "mac",
      "bin/tool": machO,
      "bin/universal": Buffer.from("cafebabe00000002", "hex"),
      "bin/Java.class": Buffer.from("cafebabe00000041", "hex"),
      ".git/config": "history",
      ".env": "made-up",
      ".env.local": "made-up",
      "server.pem": "made-up",
      "environment.ts": "code",
      "credentials/index.ts": "code",
      "node_modules/plain/lib/credentials.json": "{}",
    });
    const to = join(tempDir("af-tree-to-"), "copy");
    const { foreign, keyFiles } = await copyTree(root, to);
    assert.deepEqual(foreign, ["bin/tool", "bin/universal", "node_modules/@scope/core-darwin-arm64"]);
    assert.deepEqual(keyFiles, [".env", ".env.local", "server.pem"]);
    assert.deepEqual(readdirSync(to).sort(), ["bin", "credentials", "environment.ts", "node_modules"]);
    assert.deepEqual(readdirSync(join(to, "bin")), ["Java.class"]);
    assert.ok(existsSync(join(to, "node_modules/plain/lib/credentials.json")), "a package is complete");
    assert.deepEqual(readdirSync(join(to, "node_modules")).sort(), ["@scope", "not-windows", "plain"]);
  });

  it("says when a folder is too large", async () => {
    const root = folder({ a: "x".repeat(600), b: "x".repeat(600) });
    assert.equal((await copyTree(root, join(tempDir("af-tree-to-"), "copy"), 1000)).tooLarge, true);
    assert.equal((await copyTree(root, join(tempDir("af-tree-to-"), "copy"), 2000)).tooLarge, undefined);
  });

  it("goes on without what the person may not read, and names it", { skip: process.getuid?.() === 0 && "root reads everything" }, async () => {
    const root = folder({ "a.md": "a", "secret.md": "no", "closed/b.md": "b", "z.md": "z" });
    chmodSync(join(root, "secret.md"), 0o000);
    chmodSync(join(root, "closed"), 0o000);
    try {
      const to = join(tempDir("af-tree-to-"), "copy");
      assert.deepEqual((await copyTree(root, to)).unreadable, ["closed", "secret.md"]);
      assert.deepEqual([existsSync(join(to, "a.md")), existsSync(join(to, "z.md"))], [true, true]);
    } finally {
      chmodSync(join(root, "closed"), 0o700);
    }
  });
});
