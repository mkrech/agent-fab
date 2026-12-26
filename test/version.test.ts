// The version number and the commit agent-fab was built from: reading them from sources or a build,
// writing the commit into a build, and comparing them between the board/commands and a daemon.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { VERSION, buildCommit, formatVersion, readVersionFrom, sourceCommit, versionsCompatible } from "../src/version.ts";
import { SHORT_TMP } from "./short-tmp.ts";

const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function temp(prefix = "agent-fab-version-"): string {
  const d = realpathSync(mkdtempSync(join(SHORT_TMP, prefix)));
  roots.push(d);
  return d;
}

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

function packageDir(version = "0.19.1"): string {
  const dir = temp();
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "agent-fab", version }));
  return dir;
}

function repo(version = "0.19.1"): string {
  const dir = packageDir(version);
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "t@t");
  git(dir, "config", "user.name", "t");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "init");
  return dir;
}

const head = (dir: string) => git(dir, "rev-parse", "--short=7", "HEAD");

describe("version and commit", () => {
  it("formats the number alone, with a commit, and marks dirty builds", () => {
    assert.equal(formatVersion("0.19.1"), "0.19.1");
    assert.equal(formatVersion("0.19.1", "af1455b"), "0.19.1 (af1455b)");
    assert.equal(formatVersion("0.19.1", "af1455b+"), "0.19.1 (af1455b+)");
    assert.equal(formatVersion(undefined), "(older)");
  });

  it("reads the version of an agent-fab package", () => {
    assert.equal(readVersionFrom(repo()), "0.19.1");
    const other = temp();
    writeFileSync(join(other, "package.json"), JSON.stringify({ name: "other", version: "1.0.0" }));
    assert.equal(readVersionFrom(other), undefined);
  });

  it("reads the checked-out commit from sources, with + for tracked changes", () => {
    const dir = repo();
    const hash = head(dir);
    assert.equal(sourceCommit(dir), hash);
    writeFileSync(join(dir, "untracked.txt"), "not tracked\n");
    assert.equal(sourceCommit(dir), hash, "untracked files do not count");
    writeFileSync(join(dir, "package.json"), `${readFileSync(join(dir, "package.json"), "utf8")}\n`);
    assert.equal(sourceCommit(dir), `${hash}+`);
    assert.equal(sourceCommit(temp()), undefined, "outside a checkout");
  });

  it("builds with the commit, but not from the clean release tag v<version>", () => {
    const dir = repo();
    const hash = head(dir);
    assert.equal(buildCommit(dir, "0.19.1"), hash);
    writeFileSync(join(dir, "package.json"), `${readFileSync(join(dir, "package.json"), "utf8")}\n`);
    assert.equal(buildCommit(dir, "0.19.1"), `${hash}+`);

    const released = repo();
    const releaseHash = head(released);
    git(released, "tag", "v0.19.1");
    assert.equal(buildCommit(released, "0.19.1"), undefined);
    assert.equal(buildCommit(released, "0.20.0"), releaseHash, "another version's tag is not a release");
    writeFileSync(join(released, "package.json"), `${readFileSync(join(released, "package.json"), "utf8")}\n`);
    assert.equal(buildCommit(released, "0.19.1"), `${releaseHash}+`, "a dirty tree is not a release");
    assert.equal(buildCommit(temp(), "0.19.1"), undefined, "outside a checkout");
  });

  it("compares numbers and commits: only numbers count without a commit or from sources", () => {
    const built = (commit?: string) => ({ version: "0.19.1", ...(commit ? { commit } : {}) });
    assert.equal(versionsCompatible(built("af1455b"), built("af1455b")), true);
    assert.equal(versionsCompatible(built("af1455b"), built("deadbee")), false);
    assert.equal(versionsCompatible(built("af1455b"), built("deadbee+")), false);
    assert.equal(versionsCompatible(built("af1455b"), built()), true, "a release has no commit");
    assert.equal(versionsCompatible(built(), built("deadbee")), true);
    assert.equal(versionsCompatible({ ...built("af1455b"), sources: true }, built("deadbee")), true, "sources accept any commit");
    assert.equal(versionsCompatible(built("af1455b"), { ...built("deadbee"), sources: true }), true);
    assert.equal(versionsCompatible(built("af1455b"), { version: "0.20.0", commit: "af1455b" }), false, "another version");
    assert.equal(versionsCompatible(built("af1455b"), { version: undefined }), false, "an older daemon without a version");
  });
});

describe("writing the build's version file", () => {
  const script = resolve(import.meta.dirname, "../scripts/build-version.ts");
  const marker = (dir: string) => JSON.parse(readFileSync(join(dir, "dist", "src", "version-build.json"), "utf8")) as { commit?: string };
  const run = (dir: string, env: NodeJS.ProcessEnv = process.env) => {
    const r = spawnSync(process.execPath, [script, dir], { cwd: dir, encoding: "utf8", env });
    assert.equal(r.status, 0, r.stderr);
  };

  it("writes the commit in a checkout, and omits it for the release tag", () => {
    const dir = repo();
    mkdirSync(join(dir, "dist"), { recursive: true });
    run(dir);
    assert.deepEqual(marker(dir), { commit: head(dir) });

    const released = repo();
    git(released, "tag", "v0.19.1");
    run(released);
    assert.deepEqual(marker(released), {});
  });

  it("writes no commit without git or outside a checkout, and the build still succeeds", () => {
    const outside = packageDir();
    run(outside);
    assert.deepEqual(marker(outside), {});
    const noGit = packageDir();
    // an empty PATH: git is not found, and the build still writes its version file
    run(noGit, { ...process.env, PATH: "" });
    assert.deepEqual(marker(noGit), {});
  });
});

describe("running from the sources", () => {
  const bin = resolve(import.meta.dirname, "../bin/agent-fab.ts");
  const repoRoot = resolve(import.meta.dirname, "..");

  it("uses the checked-out commit, and a missing git does not stop agent-fab", () => {
    const hash = execFileSync("git", ["rev-parse", "--short=7", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim();
    const dirty = execFileSync("git", ["status", "--porcelain", "--untracked-files=no"], { cwd: repoRoot, encoding: "utf8" }).trim() !== "";
    const expected = formatVersion(VERSION, `${hash}${dirty ? "+" : ""}`);
    const noRepo = temp();
    const version = spawnSync(process.execPath, [bin, "--version"], { cwd: noRepo, encoding: "utf8" });
    assert.equal(version.status, 0, version.stderr);
    assert.equal(version.stdout.trim(), expected);

    const noGit = spawnSync(process.execPath, [bin, "--version"], { cwd: noRepo, env: { ...process.env, PATH: "" }, encoding: "utf8" });
    assert.equal(noGit.status, 0, noGit.stderr);
    assert.equal(noGit.stdout.trim(), VERSION, "without git the commit is left out, and agent-fab still starts");
  });

  it("--help lists --version and -v", () => {
    for (const flag of ["--help", "-h"]) {
      const help = spawnSync(process.execPath, [bin, flag], { cwd: temp(), encoding: "utf8" });
      assert.equal(help.status, 0, help.stderr);
      assert.match(help.stdout, /--version/);
      assert.match(help.stdout, /(?:^|\s)-v(?:,|\s|$)/m);
    }
  });
});
