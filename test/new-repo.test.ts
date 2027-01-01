import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { git, tempDir } from "./helpers.ts";

const SCRIPT = resolve(import.meta.dirname, "../scripts/new-repo.sh");
const root = tempDir("agent-fab-new-repo-");

function run(...args: string[]) {
  const r = spawnSync("bash", [SCRIPT, ...args], { encoding: "utf8" });
  return { code: r.status, out: r.stdout + r.stderr };
}

describe("scripts/new-repo.sh", () => {
  it("creates a Python repo with the project file, agent-fab's workflows and two commits", () => {
    const dir = join(root, "calc");
    const r = run(dir, "--python", "--description", "Calculator CLI");
    assert.equal(r.code, 0, r.out);
    assert.match(readFileSync(join(dir, "pyproject.toml"), "utf8"), /name = "calc"/);
    assert.match(readFileSync(join(dir, "README.md"), "utf8"), /Calculator CLI/);
    assert.ok(existsSync(join(dir, ".board", "workflows", "implement-ticket.dot")));
    assert.match(readFileSync(join(dir, ".board", "check.sh"), "utf8"), /unittest/);
    assert.equal(git(dir, "log", "--format=%s"), "agent-fab setup\ninit");
    assert.equal(git(dir, "status", "--porcelain"), "");
    assert.equal(git(dir, "branch", "--show-current"), "main");
    assert.match(r.out, /pi -e .*extension\/agent-fab\.ts/);
  });

  it("adds only .board/ to an existing repo and is idempotent", () => {
    const dir = join(root, "existing");
    mkdirSync(dir);
    git(dir, "init", "-q", "-b", "main");
    writeFileSync(join(dir, "a.txt"), "hi\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "first");

    assert.equal(run(dir).code, 0);
    assert.equal(git(dir, "log", "--format=%s"), "agent-fab setup\nfirst");
    assert.ok(!existsSync(join(dir, "README.md")));

    const again = run(dir);
    assert.equal(again.code, 0);
    assert.match(again.out, /Nothing new in \.board\//);
    assert.equal(git(dir, "rev-list", "--count", "HEAD"), "2");
  });

  it("refuses a dirty repo, a subdirectory of a repo and a non-empty directory", () => {
    const dir = join(root, "dirty");
    assert.equal(run(dir, "--plain").code, 0);
    writeFileSync(join(dir, "x.txt"), "");
    assert.match(run(dir).out, /uncommitted changes/);
    mkdirSync(join(dir, "sub"));
    assert.match(run(join(dir, "sub")).out, /inside the repo/);
    const stuff = join(root, "stuff");
    mkdirSync(stuff);
    writeFileSync(join(stuff, "a"), "");
    const r = run(stuff);
    assert.equal(r.code, 1);
    assert.match(r.out, /not empty/);
  });
});
